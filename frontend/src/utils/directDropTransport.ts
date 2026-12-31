import { createAbortError } from './abortError.ts';
import type { ReceiverStagingEntry } from './directDropStaging.ts';

export const READ_SLAB_BYTES = 1024 * 1024;
export const DEFAULT_CHUNK_BYTES = 64 * 1024;
export const MAX_CHUNK_BYTES = 128 * 1024;
export const HIGH_WATER_BYTES = 4 * 1024 * 1024;
export const LOW_WATER_BYTES = 1024 * 1024;
export const PROGRESS_THROTTLE_MS = 100;

export type DirectDropControlFrame =
  | { kind: 'pause'; fileId?: string; reason?: 'user' | 'offline' }
  | { kind: 'resume'; fileId?: string; reconnect?: boolean }
  | { kind: 'resume_ack'; fileId?: string; receivedBytes: number };

export function serializeControlFrame(frame: DirectDropControlFrame): string {
  return JSON.stringify(frame);
}

export function parseControlFrame(raw: unknown): DirectDropControlFrame | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const kind = obj.kind;
  const fileId = typeof obj.fileId === 'string' && obj.fileId.length > 0 ? obj.fileId : undefined;
  if (kind === 'pause') {
    const reason = obj.reason === 'offline' ? 'offline' : obj.reason === 'user' ? 'user' : undefined;
    return { kind: 'pause', ...(fileId ? { fileId } : {}), ...(reason ? { reason } : {}) };
  }
  if (kind === 'resume') {
    const reconnect = typeof obj.reconnect === 'boolean' ? obj.reconnect : undefined;
    return {
      kind: 'resume',
      ...(fileId ? { fileId } : {}),
      ...(reconnect !== undefined ? { reconnect } : {}),
    };
  }
  if (kind === 'resume_ack') {
    const receivedBytes =
      typeof obj.receivedBytes === 'number' && Number.isFinite(obj.receivedBytes)
        ? Math.max(0, Math.floor(obj.receivedBytes))
        : 0;
    return { kind: 'resume_ack', ...(fileId ? { fileId } : {}), receivedBytes };
  }
  return null;
}

export interface PauseGateLike {
  readonly isPaused: boolean;
  pause: () => void;
  resume: () => void;
  waitUntilResumed: (signal?: AbortSignal) => Promise<void>;
}

/**
 * Cooperative pause gate awaited by `streamFileOverDataChannel` before sending each chunk.
 */
export class PauseGate implements PauseGateLike {
  private paused = false;
  private waiters = new Set<() => void>();

  get isPaused(): boolean {
    return this.paused;
  }

  pause(): void {
    this.paused = true;
  }

  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    const pending = [...this.waiters];
    this.waiters.clear();
    for (const resolve of pending) {
      resolve();
    }
  }

  waitUntilResumed(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(createAbortError('P2P transfer aborted'));
    }
    if (!this.paused) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const onResume = () => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      };
      const onAbort = () => {
        this.waiters.delete(onResume);
        reject(createAbortError('P2P transfer aborted'));
      };
      this.waiters.add(onResume);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
}

export function waitForPauseGate(
  pauseGate: PauseGateLike,
  dc: Pick<DataChannelLike, 'readyState' | 'addEventListener' | 'removeEventListener'>,
  signal?: AbortSignal,
  channelClosedMessage: string = 'P2P channel closed during transfer'
): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError('P2P transfer aborted'));
  }
  if (dc.readyState !== 'open') {
    return Promise.reject(new Error(channelClosedMessage));
  }
  if (!pauseGate.isPaused) {
    return Promise.resolve();
  }

  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const localAbort = new AbortController();
    const cleanup = () => {
      dc.removeEventListener('close', onClose);
      dc.removeEventListener('error', onError);
      signal?.removeEventListener('abort', onAbort);
    };
    const settleResolve = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const settleReject = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (!localAbort.signal.aborted) {
        localAbort.abort();
      }
      reject(err);
    };
    const onClose = () => settleReject(new Error(channelClosedMessage));
    const onError = () => settleReject(new Error('P2P channel error during transfer'));
    const onAbort = () => settleReject(createAbortError('P2P transfer aborted'));

    dc.addEventListener('close', onClose);
    dc.addEventListener('error', onError);
    signal?.addEventListener('abort', onAbort, { once: true });

    pauseGate.waitUntilResumed(localAbort.signal).then(settleResolve, (err) => {
      if (!settled) {
        settleReject(err);
      }
    });
  });
}

export interface DataChannelLike {
  readyState: RTCDataChannelState;
  bufferedAmount: number;
  bufferedAmountLowThreshold: number;
  binaryType: BinaryType;
  send: {
    (data: string): void;
    (data: ArrayBufferView<ArrayBuffer>): void;
  };
  close: () => void;
  addEventListener: (type: string, listener: EventListenerOrEventListenerObject) => void;
  removeEventListener: (type: string, listener: EventListenerOrEventListenerObject) => void;
  onopen: ((ev: Event) => unknown) | null;
  onmessage: ((ev: MessageEvent) => unknown) | null;
  onclose: ((ev: Event) => unknown) | null;
  onerror: ((ev: RTCErrorEvent) => unknown) | null;
}

export interface PeerConnectionLike {
  iceConnectionState: RTCIceConnectionState;
  sctp?: { maxMessageSize?: number } | null;
  close: () => void;
  onicecandidate: ((ev: RTCPeerConnectionIceEvent) => unknown) | null;
  oniceconnectionstatechange: ((ev: Event) => unknown) | null;
  ondatachannel: ((ev: RTCDataChannelEvent) => unknown) | null;
}

export interface FileLike {
  name: string;
  size: number;
  type: string;
  slice: (start?: number, end?: number) => { arrayBuffer: () => Promise<ArrayBuffer> };
}

export function calcEta(total: number, transferred: number, speedBps: number): number {
  if (speedBps <= 0 || total <= transferred) return 0;
  return (total - transferred) / speedBps;
}

/**
 * Awaits `bufferedamountlow` while racing against `dc` `close`, `dc` `error`,
 * and `signal` `abort` so wrapped `withTransferGuard` tasks always settle.
 */
export function waitForDataChannelDrain(
  dc: Pick<DataChannelLike, 'readyState' | 'bufferedAmount' | 'addEventListener' | 'removeEventListener'>,
  highWaterBytes: number = HIGH_WATER_BYTES,
  signal?: AbortSignal,
  channelClosedMessage: string = 'P2P channel closed during transfer'
): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError('P2P transfer aborted'));
  }
  if (dc.readyState !== 'open') {
    return Promise.reject(new Error(channelClosedMessage));
  }
  if (dc.bufferedAmount <= highWaterBytes) {
    return Promise.resolve();
  }

  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      dc.removeEventListener('bufferedamountlow', onLow);
      dc.removeEventListener('close', onClose);
      dc.removeEventListener('error', onError);
      signal?.removeEventListener('abort', onAbort);
    };
    const onLow = () => {
      cleanup();
      resolve();
    };
    const onClose = () => {
      cleanup();
      reject(new Error(channelClosedMessage));
    };
    const onError = () => {
      cleanup();
      reject(new Error('P2P channel error during transfer'));
    };
    const onAbort = () => {
      cleanup();
      reject(createAbortError('P2P transfer aborted'));
    };

    dc.addEventListener('bufferedamountlow', onLow);
    dc.addEventListener('close', onClose);
    dc.addEventListener('error', onError);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export interface StreamFileOptions {
  pc: Pick<PeerConnectionLike, 'sctp'>;
  dc: DataChannelLike;
  file: FileLike;
  signal: AbortSignal;
  fileId?: string;
  relativePath?: string;
  startOffset?: number;
  pauseGate?: PauseGateLike;
  highWaterBytes?: number;
  lowWaterBytes?: number;
  channelClosedMessage?: string;
  onProgress?: (progress: { transferred: number; speedBps: number; etaSecs: number }) => void;
  now?: () => number;
}

export async function streamFileOverDataChannel({
  pc,
  dc,
  file,
  signal,
  fileId,
  relativePath,
  startOffset = 0,
  pauseGate,
  highWaterBytes = HIGH_WATER_BYTES,
  lowWaterBytes = LOW_WATER_BYTES,
  channelClosedMessage = 'P2P channel closed during transfer',
  onProgress,
  now = () => performance.now(),
}: StreamFileOptions): Promise<{ speedBps: number; bytesSent: number }> {
  if (signal.aborted) {
    throw createAbortError('P2P transfer aborted');
  }
  if (dc.readyState !== 'open') {
    throw new Error(channelClosedMessage);
  }

  const clampedStartOffset = Math.max(
    0,
    Math.min(file.size, Number.isFinite(startOffset) ? Math.floor(startOffset) : 0)
  );
  const sctpMax = pc.sctp?.maxMessageSize ?? DEFAULT_CHUNK_BYTES;
  const chunkBytes = sctpMax >= MAX_CHUNK_BYTES ? MAX_CHUNK_BYTES : DEFAULT_CHUNK_BYTES;
  const startedAt = now();
  let pausedMs = 0;
  let lastUiTick = 0;

  const awaitIfPaused = async () => {
    if (!pauseGate?.isPaused) return;
    const pauseStart = now();
    await waitForPauseGate(pauseGate, dc, signal, channelClosedMessage);
    pausedMs += Math.max(0, now() - pauseStart);
  };

  dc.bufferedAmountLowThreshold = lowWaterBytes;
  dc.send(
    JSON.stringify({
      kind: 'meta',
      name: file.name,
      ...(relativePath ? { relativePath } : {}),
      ...(fileId ? { fileId } : {}),
      ...(clampedStartOffset > 0 ? { startOffset: clampedStartOffset } : {}),
      size: file.size,
      mime: file.type || 'application/octet-stream',
    })
  );

  let offset = clampedStartOffset;
  let bytesSentThisRun = 0;
  while (offset < file.size) {
    if (signal.aborted) {
      throw createAbortError('P2P transfer aborted');
    }
    await awaitIfPaused();
    const slabEnd = Math.min(file.size, offset + READ_SLAB_BYTES);
    const slab = new Uint8Array(await file.slice(offset, slabEnd).arrayBuffer());
    for (let pos = 0; pos < slab.byteLength; pos += chunkBytes) {
      if (signal.aborted) {
        throw createAbortError('P2P transfer aborted');
      }
      await awaitIfPaused();
      if (signal.aborted) {
        throw createAbortError('P2P transfer aborted');
      }
      if (dc.readyState !== 'open') {
        throw new Error(channelClosedMessage);
      }
      if (dc.bufferedAmount > highWaterBytes) {
        await waitForDataChannelDrain(dc, highWaterBytes, signal, channelClosedMessage);
      }
      await awaitIfPaused();
      if (signal.aborted) {
        throw createAbortError('P2P transfer aborted');
      }
      if (dc.readyState !== 'open') {
        throw new Error(channelClosedMessage);
      }
      const sliceEnd = Math.min(slab.byteLength, pos + chunkBytes);
      dc.send(slab.subarray(pos, sliceEnd));
      const sentLen = sliceEnd - pos;
      offset += sentLen;
      bytesSentThisRun += sentLen;

      const tick = now();
      if (onProgress && (tick - lastUiTick >= PROGRESS_THROTTLE_MS || offset >= file.size)) {
        lastUiTick = tick;
        const elapsedSec = Math.max(0.001, (tick - startedAt - pausedMs) / 1000);
        const speedBps = bytesSentThisRun / elapsedSec;
        onProgress({
          transferred: offset,
          speedBps,
          etaSecs: calcEta(file.size, offset, speedBps),
        });
      }
    }
  }

  await awaitIfPaused();
  if (signal.aborted) {
    throw createAbortError('P2P transfer aborted');
  }
  if (dc.readyState !== 'open') {
    throw new Error(channelClosedMessage);
  }

  dc.send(JSON.stringify(fileId ? { kind: 'eof', fileId } : { kind: 'eof' }));
  const totalSec = Math.max(0.001, (now() - startedAt - pausedMs) / 1000);
  const speedBasis = bytesSentThisRun > 0 ? bytesSentThisRun : file.size;
  return { speedBps: speedBasis / totalSec, bytesSent: offset };
}

export interface ReceiverMeta {
  name: string;
  size: number;
  mime: string;
  fileId?: string;
  relativePath?: string;
  startOffset?: number;
}

export interface AttachReceiverChannelOptions {
  dc: DataChannelLike;
  pc?: PeerConnectionLike | null;
  signal: AbortSignal;
  recvChunksRef: { current: ArrayBuffer[] };
  staging?: ReceiverStagingEntry | null;
  initialMeta?: ReceiverMeta | null;
  onOpen: () => void;
  onMeta: (meta: ReceiverMeta) => void;
  onProgress: (progress: { transferred: number; speedBps: number; etaSecs: number }) => void;
  onComplete: (result: {
    chunks: ArrayBuffer[];
    staging?: ReceiverStagingEntry;
    meta: ReceiverMeta;
    speedBps: number;
  }) => void;
  onTransportError: (error: string) => void;
  onChannelDrop?: (info: { error: string; receivedBytes: number }) => void;
  onPause?: (reason?: 'user' | 'offline') => void;
  onResume?: (receivedBytes: number) => void;
  now?: () => number;
}

export function attachReceiverChannelHandlers({
  dc,
  pc,
  signal,
  recvChunksRef,
  staging = null,
  initialMeta = null,
  onOpen,
  onMeta,
  onProgress,
  onComplete,
  onTransportError,
  onChannelDrop,
  onPause,
  onResume,
  now = () => performance.now(),
}: AttachReceiverChannelOptions): void {
  dc.binaryType = 'arraybuffer';
  if (!staging) {
    recvChunksRef.current = [];
  }
  let recvBytes = staging ? staging.receivedBytes : 0;
  let bytesReceivedThisRun = 0;
  let recvStart = now();
  let lastUiTick = 0;
  let settled = false;
  let meta: ReceiverMeta = initialMeta
    ? { ...initialMeta }
    : {
        name: 'download.bin',
        size: 0,
        mime: 'application/octet-stream',
      };

  const failOrDropIfActive = (error: string) => {
    if (settled || signal.aborted) return;
    settled = true;
    if (staging && staging.isPersistent && onChannelDrop) {
      void staging
        .flush()
        .catch(() => {})
        .finally(() => {
          if (signal.aborted) return;
          if (!staging.isPersistent) {
            recvChunksRef.current = [];
            recvBytes = 0;
            onTransportError(error);
            return;
          }
          onChannelDrop({ error, receivedBytes: staging.receivedBytes });
        });
      return;
    }
    recvChunksRef.current = [];
    recvBytes = 0;
    onTransportError(error);
  };

  dc.onopen = () => {
    if (settled || signal.aborted) return;
    recvStart = now();
    bytesReceivedThisRun = 0;
    onOpen();
  };

  dc.onclose = () => {
    failOrDropIfActive('Connection closed before transfer finished');
  };

  dc.onerror = () => {
    failOrDropIfActive('P2P connection error during transfer');
  };

  if (pc) {
    pc.oniceconnectionstatechange = () => {
      if (
        pc.iceConnectionState === 'failed' ||
        pc.iceConnectionState === 'disconnected' ||
        pc.iceConnectionState === 'closed'
      ) {
        failOrDropIfActive('Peer disconnected during transfer');
      }
    };
  }

  dc.onmessage = (ev: MessageEvent) => {
    if (settled || signal.aborted) return;
    if (typeof ev.data === 'string') {
      try {
        const raw = JSON.parse(ev.data) as {
          kind?: string;
          name?: string;
          size?: number;
          mime?: string;
          fileId?: string;
          relativePath?: string;
          startOffset?: number;
          reason?: 'user' | 'offline';
        };
        if (raw.kind === 'meta') {
          recvStart = now();
          bytesReceivedThisRun = 0;
          const startOffset =
            typeof raw.startOffset === 'number' && Number.isFinite(raw.startOffset)
              ? Math.max(0, Math.floor(raw.startOffset))
              : 0;
          meta = {
            name: raw.name || 'download.bin',
            size: raw.size || 0,
            mime: raw.mime || 'application/octet-stream',
            fileId: raw.fileId,
            relativePath: raw.relativePath,
            startOffset,
          };
          if (staging) {
            if (startOffset === 0 && staging.receivedBytes > 0) {
              void staging.resetToZero();
              recvBytes = 0;
            } else {
              recvBytes = staging.receivedBytes;
            }
          } else {
            recvChunksRef.current = [];
            recvBytes = 0;
          }
          onMeta(meta);
        } else if (raw.kind === 'pause') {
          onPause?.(raw.reason);
        } else if (raw.kind === 'resume') {
          const targetFileId = raw.fileId || meta.fileId;
          const sendResumeAck = (confirmedBytes: number) => {
            if (settled || signal.aborted) return;
            if (dc.readyState === 'open') {
              try {
                dc.send(
                  serializeControlFrame({
                    kind: 'resume_ack',
                    ...(targetFileId ? { fileId: targetFileId } : {}),
                    receivedBytes: confirmedBytes,
                  })
                );
              } catch {
                // ignore send errors if channel closed concurrently
              }
            }
            onResume?.(confirmedBytes);
          };
          if (staging) {
            void staging
              .flush()
              .catch(() => {})
              .finally(() => {
                sendResumeAck(staging.receivedBytes);
              });
          } else {
            sendResumeAck(recvBytes);
          }
        } else if (raw.kind === 'eof') {
          settled = true;
          const totalSec = Math.max(0.001, (now() - recvStart) / 1000);
          const completedMeta = raw.fileId ? { ...meta, fileId: raw.fileId } : meta;
          const speedBasis = bytesReceivedThisRun > 0 ? bytesReceivedThisRun : meta.size;
          const speedBps = speedBasis / totalSec;
          if (staging) {
            void staging
              .flush()
              .then(() => {
                if (signal.aborted) return;
                if (completedMeta.size > 0 && staging.receivedBytes !== completedMeta.size) {
                  onTransportError(
                    `Incomplete transfer: received ${staging.receivedBytes} of ${completedMeta.size} bytes`
                  );
                  return;
                }
                onComplete({
                  chunks: [],
                  staging,
                  meta: completedMeta,
                  speedBps,
                });
              })
              .catch(() => {
                if (!signal.aborted) {
                  onTransportError('Failed to finalize staged transfer');
                }
              });
          } else {
            const chunks = recvChunksRef.current;
            recvChunksRef.current = [];
            recvBytes = 0;
            onComplete({
              chunks,
              meta: completedMeta,
              speedBps,
            });
          }
        }
      } catch {
        // ignore malformed control frames
      }
      return;
    }

    if (ev.data instanceof ArrayBuffer) {
      if (staging) {
        void staging.appendChunk(ev.data).catch(() => {
          failOrDropIfActive('Failed to stage incoming P2P chunk');
        });
      } else {
        recvChunksRef.current.push(ev.data);
      }
      recvBytes += ev.data.byteLength;
      bytesReceivedThisRun += ev.data.byteLength;
      const tick = now();
      if (tick - lastUiTick >= PROGRESS_THROTTLE_MS || (meta.size > 0 && recvBytes >= meta.size)) {
        lastUiTick = tick;
        const elapsedSec = Math.max(0.001, (tick - recvStart) / 1000);
        const speedBps = bytesReceivedThisRun / elapsedSec;
        onProgress({
          transferred: recvBytes,
          speedBps,
          etaSecs: calcEta(meta.size, recvBytes, speedBps),
        });
      }
    }
  };
}

export interface TransferTransportHandle {
  transferId: string;
  controller: AbortController;
  signal: AbortSignal;
  pauseGate: PauseGate;
  pc: PeerConnectionLike | null;
  dc: DataChannelLike | null;
  xhr: XMLHttpRequest | null;
  inviteTimer: ReturnType<typeof setTimeout> | null;
  fallbackTimer: ReturnType<typeof setTimeout> | null;
}

/**
 * Keyed by `transferId`, owns all imperative transport handles for a transfer so
 * leaving an active phase or switching transfers deterministically tears down every resource.
 */
export class DirectDropTransportRegistry {
  private readonly handles = new Map<string, TransferTransportHandle>();
  private readonly recvChunksRef: { current: ArrayBuffer[] };

  constructor(recvChunksRef: { current: ArrayBuffer[] }) {
    this.recvChunksRef = recvChunksRef;
  }

  get(transferId: string): TransferTransportHandle | undefined {
    return this.handles.get(transferId);
  }

  getOrCreate(transferId: string): TransferTransportHandle {
    const existing = this.handles.get(transferId);
    if (existing && !existing.signal.aborted) {
      return existing;
    }
    const controller = new AbortController();
    const handle: TransferTransportHandle = {
      transferId,
      controller,
      signal: controller.signal,
      pauseGate: new PauseGate(),
      pc: null,
      dc: null,
      xhr: null,
      inviteTimer: null,
      fallbackTimer: null,
    };
    this.handles.set(transferId, handle);
    return handle;
  }

  clearInviteTimer(transferId: string): void {
    const handle = this.handles.get(transferId);
    if (!handle || handle.inviteTimer === null) return;
    clearTimeout(handle.inviteTimer);
    handle.inviteTimer = null;
  }

  clearFallbackTimer(transferId: string): void {
    const handle = this.handles.get(transferId);
    if (!handle || handle.fallbackTimer === null) return;
    clearTimeout(handle.fallbackTimer);
    handle.fallbackTimer = null;
  }

  private teardownP2PHandle(handle: TransferTransportHandle): void {
    if (handle.fallbackTimer !== null) {
      clearTimeout(handle.fallbackTimer);
      handle.fallbackTimer = null;
    }
    if (handle.dc) {
      handle.dc.onopen = null;
      handle.dc.onmessage = null;
      handle.dc.onclose = null;
      handle.dc.onerror = null;
      try {
        handle.dc.close();
      } catch {
        // ignore close errors
      }
      handle.dc = null;
    }
    if (handle.pc) {
      handle.pc.onicecandidate = null;
      handle.pc.oniceconnectionstatechange = null;
      handle.pc.ondatachannel = null;
      try {
        handle.pc.close();
      } catch {
        // ignore close errors
      }
      handle.pc = null;
    }
    this.recvChunksRef.current = [];
  }

  teardownP2P(transferId: string): void {
    const handle = this.handles.get(transferId);
    if (!handle) return;
    this.teardownP2PHandle(handle);
  }

  teardown(transferId: string): void {
    const handle = this.handles.get(transferId);
    if (!handle) return;
    this.handles.delete(transferId);
    if (!handle.controller.signal.aborted) {
      handle.controller.abort();
    }
    if (handle.inviteTimer !== null) {
      clearTimeout(handle.inviteTimer);
      handle.inviteTimer = null;
    }
    this.teardownP2PHandle(handle);
    if (handle.xhr) {
      try {
        handle.xhr.abort();
      } catch {
        // ignore abort errors
      }
      handle.xhr = null;
    }
  }

  teardownAll(): void {
    for (const id of [...this.handles.keys()]) {
      this.teardown(id);
    }
    this.recvChunksRef.current = [];
  }
}
