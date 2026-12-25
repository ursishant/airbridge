/**
 * Zero-dependency Service Worker MessageChannel download streaming protocol.
 *
 * Shared leaf module used by parallel range downloads, OPFS staging export,
 * and streaming encrypted file decryption so all three workflows share a single
 * registration, backpressure, cancellation, and error-delivery state machine
 * without introducing circular imports across lazy chunk boundaries.
 */

export const SW_STREAM_REGISTER_TIMEOUT_MS = 500;
export const SW_STREAM_START_TIMEOUT_MS = 6000;
const SW_STREAM_DONE_TIMEOUT_MS = 3000;

export function generateStreamId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().replace(/-/g, '');
  }
  return `sw_${Date.now()}_${Math.random().toString(36).slice(2, 12)}`;
}

export function createAbortError(message = 'Transfer cancelled'): Error {
  try {
    if (typeof DOMException !== 'undefined') {
      return new DOMException(message, 'AbortError');
    }
  } catch {}
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

export function isAbortError(err: unknown): boolean {
  return Boolean(
    err &&
      typeof err === 'object' &&
      'name' in err &&
      (err as { name?: string }).name === 'AbortError'
  );
}

export function concatUint8Arrays(chunks: Uint8Array[], totalLength: number): ArrayBuffer {
  if (chunks.length === 1 && chunks[0].byteOffset === 0 && chunks[0].byteLength === chunks[0].buffer.byteLength) {
    return chunks[0].buffer as ArrayBuffer;
  }
  const merged = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged.buffer;
}

/**
 * Navigates a hidden same-origin iframe (never `<a download>`, which Chromium
 * routes past Service Worker `fetch` interception) so the Service Worker responds
 * with `Content-Disposition: attachment` directly into the OS Download Manager.
 */
export function triggerServiceWorkerDownload(swUrl: string): () => void {
  const iframe = document.createElement('iframe');
  if (iframe.style) {
    iframe.style.display = 'none';
  }
  if (typeof iframe.setAttribute === 'function') {
    iframe.setAttribute('aria-hidden', 'true');
  }
  iframe.tabIndex = -1;
  iframe.src = swUrl;
  document.body.appendChild(iframe);
  let cleaned = false;
  return () => {
    if (cleaned) return;
    cleaned = true;
    try {
      iframe.src = 'about:blank';
    } catch {}
    try {
      if (typeof iframe.remove === 'function') {
        iframe.remove();
      } else {
        document.body.removeChild(iframe);
      }
    } catch {}
  };
}

export interface ServiceWorkerDownloadStreamOptions {
  filename: string;
  mimeType: string;
  size?: number | null;
  signal?: AbortSignal;
  triggerDownload?: (swUrl: string) => () => void;
  registerTimeoutMs?: number;
  startTimeoutMs?: number;
  doneTimeoutMs?: number;
}

export interface ServiceWorkerDownloadStreamSession {
  readonly streamId: string;
  readonly signal: AbortSignal;
  waitUntil: (predicate: () => boolean, timeoutMs?: number) => Promise<void>;
  notifyWaiters: () => void;
  waitForCredit: (timeoutMs?: number) => Promise<void>;
  sendChunk: (chunk: ArrayBuffer, timeoutMs?: number) => Promise<void>;
}

export type ServiceWorkerDownloadStreamResult<T> =
  | { ok: false }
  | { ok: true; value: T };

/**
 * Opens and manages a Service Worker `/sw-download/` MessageChannel stream session.
 * Returns `{ ok: false }` before invoking `run` when the Service Worker controller
 * or MessageChannel is unavailable or registration times out.
 */
export async function runServiceWorkerDownloadStream<T>(
  options: ServiceWorkerDownloadStreamOptions,
  run: (session: ServiceWorkerDownloadStreamSession) => Promise<T>
): Promise<ServiceWorkerDownloadStreamResult<T>> {
  const {
    filename,
    mimeType,
    size,
    signal,
    triggerDownload = triggerServiceWorkerDownload,
    registerTimeoutMs = SW_STREAM_REGISTER_TIMEOUT_MS,
    startTimeoutMs = SW_STREAM_START_TIMEOUT_MS,
    doneTimeoutMs = SW_STREAM_DONE_TIMEOUT_MS,
  } = options;

  if (signal?.aborted) {
    throw createAbortError();
  }

  const controller = typeof navigator !== 'undefined' ? navigator.serviceWorker?.controller : null;
  if (!controller || typeof MessageChannel === 'undefined') {
    return { ok: false };
  }

  const streamId = generateStreamId();
  const channel = new MessageChannel();
  const port = channel.port1;

  const internalAbort = new AbortController();
  const onExternalAbort = () => {
    internalAbort.abort();
  };
  signal?.addEventListener('abort', onExternalAbort, { once: true });
  const combinedSignal = internalAbort.signal;

  let readyReceived = false;
  let swStarted = false;
  let swCancelled = false;
  let swDone = false;
  let swCredits = 0;
  let cleanupStreamFrame: (() => void) | null = null;
  const waiters = new Set<() => void>();

  const notifyWaiters = () => {
    for (const wake of Array.from(waiters)) {
      wake();
    }
  };

  const waitUntil = (predicate: () => boolean, timeoutMs?: number): Promise<void> => {
    if (predicate()) return Promise.resolve();
    if (combinedSignal.aborted) return Promise.reject(createAbortError());
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        combinedSignal.removeEventListener('abort', onAbort);
        waiters.delete(check);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(createAbortError());
      };
      const check = () => {
        if (settled) return;
        if (combinedSignal.aborted) {
          onAbort();
          return;
        }
        if (predicate()) {
          settled = true;
          cleanup();
          resolve();
        }
      };
      if (timeoutMs) {
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(new Error('Service worker download stream timed out'));
        }, timeoutMs);
      }
      combinedSignal.addEventListener('abort', onAbort, { once: true });
      waiters.add(check);
    });
  };

  const waitForCredit = (timeoutMs = startTimeoutMs): Promise<void> =>
    waitUntil(() => swStarted && swCredits > 0, timeoutMs);

  const sendChunk = async (chunk: ArrayBuffer, timeoutMs = startTimeoutMs): Promise<void> => {
    while (!swStarted || swCredits <= 0) {
      await waitForCredit(timeoutMs);
      if (combinedSignal.aborted) {
        throw createAbortError();
      }
    }
    if (combinedSignal.aborted) {
      throw createAbortError();
    }
    swCredits--;
    port.postMessage({ type: 'chunk', data: chunk }, [chunk]);
    notifyWaiters();
  };

  port.onmessage = (msgEvent) => {
    const msg = msgEvent.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'ready') {
      readyReceived = true;
      notifyWaiters();
      return;
    }
    if (msg.type === 'start') {
      swStarted = true;
      swCredits += 2;
      notifyWaiters();
      return;
    }
    if (msg.type === 'pull') {
      swCredits = Math.min(2, swCredits + 1);
      notifyWaiters();
      return;
    }
    if (msg.type === 'done') {
      swDone = true;
      notifyWaiters();
      return;
    }
    if (msg.type === 'cancel') {
      swCancelled = true;
      internalAbort.abort();
      notifyWaiters();
    }
  };

  const normalizedSize =
    typeof size === 'number' && Number.isFinite(size) && size > 0 ? size : null;

  try {
    controller.postMessage(
      {
        type: 'AIRBRIDGE_SW_DOWNLOAD_REGISTER',
        id: streamId,
        filename,
        size: normalizedSize,
        mimeType,
      },
      [channel.port2]
    );

    try {
      await waitUntil(() => readyReceived, registerTimeoutMs);
    } catch (err) {
      if (swCancelled || signal?.aborted || isAbortError(err)) {
        throw createAbortError();
      }
      return { ok: false };
    }

    const swStreamUrl = `/sw-download/${streamId}/${encodeURIComponent(filename)}`;
    cleanupStreamFrame = triggerDownload(swStreamUrl);

    const session: ServiceWorkerDownloadStreamSession = {
      streamId,
      signal: combinedSignal,
      waitUntil,
      notifyWaiters,
      waitForCredit,
      sendChunk,
    };

    const value = await run(session);

    if (combinedSignal.aborted) {
      throw createAbortError();
    }
    port.postMessage({ type: 'end' });
    await waitUntil(() => swDone, doneTimeoutMs).catch(() => {});
    return { ok: true, value };
  } catch (err) {
    if (swCancelled || signal?.aborted || isAbortError(err)) {
      throw createAbortError();
    }
    if (swStarted) {
      try {
        port.postMessage({
          type: 'error',
          message: err instanceof Error ? err.message : 'Download failed',
        });
        await new Promise((resolve) => setTimeout(resolve, 0));
      } catch {}
    }
    throw err;
  } finally {
    signal?.removeEventListener('abort', onExternalAbort);
    waiters.clear();
    try { cleanupStreamFrame?.(); } catch {}
    try { port.onmessage = null; } catch {}
    try { port.close(); } catch {}
  }
}
