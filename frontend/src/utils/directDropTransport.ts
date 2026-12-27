import { createAbortError, isAbortError } from './abortError.ts';

export const DIRECT_READ_SLAB_BYTES = 1024 * 1024;
export const DIRECT_DEFAULT_CHUNK_BYTES = 64 * 1024;
export const DIRECT_MAX_CHUNK_BYTES = 128 * 1024;
export const DIRECT_HIGH_WATER_BYTES = 4 * 1024 * 1024;
export const DIRECT_LOW_WATER_BYTES = 1024 * 1024;

export interface DirectDataChannelLike {
  readyState: RTCDataChannelState;
  bufferedAmount: number;
  bufferedAmountLowThreshold: number;
  binaryType: BinaryType;
  onopen: ((ev: Event) => unknown) | null;
  onmessage: ((ev: MessageEvent) => unknown) | null;
  onclose: ((ev: Event) => unknown) | null;
  onerror: ((ev: never) => unknown) | null;
  send(data: string | ArrayBuffer | ArrayBufferView): void;
  close(): void;
  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void;
  removeEventListener(type: string, listener: EventListenerOrEventListenerObject): void;
}

export interface DirectPeerConnectionLike {
  iceConnectionState: RTCIceConnectionState;
  sctp?: { maxMessageSize?: number } | null;
  oniceconnectionstatechange: ((ev: Event) => unknown) | null;
}

export interface DirectFileLike {
  name: string;
  size: number;
  type: string;
  slice(start?: number, end?: number): { arrayBuffer(): Promise<ArrayBuffer> };
}

export function shouldTriggerPipeFallback(signal?: AbortSignal | null, err?: unknown): boolean {
  if (signal?.aborted) return false;
  if (isAbortError(err)) return false;
  return true;
}

export async function waitForDataChannelDrain(
  dc: Pick<
    DirectDataChannelLike,
    'readyState' | 'bufferedAmount' | 'addEventListener' | 'removeEventListener'
  >,
  signal?: AbortSignal,
  highWaterBytes = DIRECT_HIGH_WATER_BYTES
): Promise<void> {
  if (signal?.aborted) {
    throw createAbortError('Transfer canceled');
  }
  if (dc.readyState !== 'open') {
    throw new Error('P2P channel closed during transfer');
  }
  if (dc.bufferedAmount <= highWaterBytes) {
    return;
  }

  let onLow: (() => void) | null = null;
  let onClose: (() => void) | null = null;
  let onError: (() => void) | null = null;
  let onAbort: (() => void) | null = null;

  try {
    await new Promise<void>((resolve, reject) => {
      onLow = () => resolve();
      onClose = () => reject(new Error('P2P channel closed during transfer'));
      onError = () => reject(new Error('P2P channel error during transfer'));
      onAbort = () => reject(createAbortError('Transfer canceled'));

      dc.addEventListener('bufferedamountlow', onLow);
      dc.addEventListener('close', onClose);
      dc.addEventListener('error', onError);
      signal?.addEventListener('abort', onAbort, { once: true });

      if (signal?.aborted) {
        onAbort();
      } else if (dc.readyState !== 'open') {
        onClose();
      } else if (dc.bufferedAmount <= highWaterBytes) {
        onLow();
      }
    });
  } finally {
    if (onLow) dc.removeEventListener('bufferedamountlow', onLow);
    if (onClose) dc.removeEventListener('close', onClose);
    if (onError) dc.removeEventListener('error', onError);
    if (onAbort) signal?.removeEventListener('abort', onAbort);
  }
}

export interface StreamFileOverDataChannelOptions {
  pc: Pick<DirectPeerConnectionLike, 'sctp'>;
  dc: Pick<
    DirectDataChannelLike,
    | 'readyState'
    | 'bufferedAmount'
    | 'bufferedAmountLowThreshold'
    | 'send'
    | 'addEventListener'
    | 'removeEventListener'
  >;
  file: DirectFileLike;
  signal?: AbortSignal;
  onProgress?: (transferred: number) => void;
  readSlabBytes?: number;
  defaultChunkBytes?: number;
  maxChunkBytes?: number;
  highWaterBytes?: number;
  lowWaterBytes?: number;
  channelClosedMessage?: string;
}

export async function streamFileOverDataChannelCore({
  pc,
  dc,
  file,
  signal,
  onProgress,
  readSlabBytes = DIRECT_READ_SLAB_BYTES,
  defaultChunkBytes = DIRECT_DEFAULT_CHUNK_BYTES,
  maxChunkBytes = DIRECT_MAX_CHUNK_BYTES,
  highWaterBytes = DIRECT_HIGH_WATER_BYTES,
  lowWaterBytes = DIRECT_LOW_WATER_BYTES,
  channelClosedMessage = 'P2P channel closed during transfer',
}: StreamFileOverDataChannelOptions): Promise<void> {
  if (signal?.aborted) {
    throw createAbortError('Transfer canceled');
  }
  if (dc.readyState !== 'open') {
    throw new Error(channelClosedMessage);
  }

  const sctpMax = pc.sctp?.maxMessageSize ?? defaultChunkBytes;
  const chunkBytes = sctpMax >= maxChunkBytes ? maxChunkBytes : defaultChunkBytes;

  dc.bufferedAmountLowThreshold = lowWaterBytes;
  dc.send(
    JSON.stringify({
      kind: 'meta',
      name: file.name,
      size: file.size,
      mime: file.type || 'application/octet-stream',
    })
  );

  let offset = 0;
  while (offset < file.size) {
    if (signal?.aborted) {
      throw createAbortError('Transfer canceled');
    }
    const slabEnd = Math.min(file.size, offset + readSlabBytes);
    const slab = new Uint8Array(await file.slice(offset, slabEnd).arrayBuffer());
    if (signal?.aborted) {
      throw createAbortError('Transfer canceled');
    }
    for (let pos = 0; pos < slab.byteLength; pos += chunkBytes) {
      if (signal?.aborted) {
        throw createAbortError('Transfer canceled');
      }
      if (dc.readyState !== 'open') {
        throw new Error(channelClosedMessage);
      }
      if (dc.bufferedAmount > highWaterBytes) {
        await waitForDataChannelDrain(dc, signal, highWaterBytes);
      }
      if (signal?.aborted) {
        throw createAbortError('Transfer canceled');
      }
      if (dc.readyState !== 'open') {
        throw new Error(channelClosedMessage);
      }
      const sliceEnd = Math.min(slab.byteLength, pos + chunkBytes);
      dc.send(slab.subarray(pos, sliceEnd));
      offset += sliceEnd - pos;
      onProgress?.(offset);
    }
  }

  if (signal?.aborted) {
    throw createAbortError('Transfer canceled');
  }
  if (dc.readyState !== 'open') {
    throw new Error('P2P channel closed during transfer');
  }
  dc.send(JSON.stringify({ kind: 'eof' }));
}

export interface ReceiverMeta {
  name: string;
  size: number;
  mime: string;
}

export interface ReceiverSessionLifecycle {
  isSettled: () => boolean;
  markSettled: () => void;
  notifyDisconnect: (reason: string) => void;
}

export function createReceiverSessionLifecycle(options: {
  sessionId: string;
  signal?: AbortSignal;
  getActiveSessionId: () => string;
  onDisconnect: (reason: string) => void;
}): ReceiverSessionLifecycle {
  let settled = false;
  return {
    isSettled: () => settled,
    markSettled: () => {
      settled = true;
    },
    notifyDisconnect: (reason: string) => {
      if (settled || options.signal?.aborted) return;
      if (options.getActiveSessionId() !== options.sessionId) return;
      settled = true;
      options.onDisconnect(reason);
    },
  };
}

export function attachReceiverIceDisconnectHandler(
  pc: Pick<DirectPeerConnectionLike, 'iceConnectionState' | 'oniceconnectionstatechange'>,
  lifecycle: ReceiverSessionLifecycle
): void {
  pc.oniceconnectionstatechange = () => {
    if (
      pc.iceConnectionState === 'failed' ||
      pc.iceConnectionState === 'disconnected' ||
      pc.iceConnectionState === 'closed'
    ) {
      lifecycle.notifyDisconnect('Connection lost during transfer');
    }
  };
}

export interface AttachReceiverChannelOptions {
  dc: Pick<
    DirectDataChannelLike,
    'binaryType' | 'onopen' | 'onmessage' | 'onclose' | 'onerror'
  >;
  lifecycle: ReceiverSessionLifecycle;
  signal?: AbortSignal;
  onOpen: () => void;
  onMeta: (meta: ReceiverMeta) => void;
  onChunk: (chunk: ArrayBuffer) => void;
  onEof: () => void;
}

export function attachReceiverChannelHandlers({
  dc,
  lifecycle,
  signal,
  onOpen,
  onMeta,
  onChunk,
  onEof,
}: AttachReceiverChannelOptions): void {
  dc.binaryType = 'arraybuffer';
  dc.onopen = () => {
    if (lifecycle.isSettled() || signal?.aborted) return;
    onOpen();
  };
  dc.onmessage = (ev) => {
    if (lifecycle.isSettled() || signal?.aborted) return;
    if (typeof ev.data === 'string') {
      try {
        const msg = JSON.parse(ev.data) as {
          kind?: string;
          name?: string;
          size?: number;
          mime?: string;
        };
        if (msg.kind === 'meta') {
          onMeta({
            name: msg.name || 'download.bin',
            size: msg.size || 0,
            mime: msg.mime || 'application/octet-stream',
          });
        } else if (msg.kind === 'eof') {
          lifecycle.markSettled();
          onEof();
        }
      } catch {
        // ignore malformed control frames
      }
      return;
    }
    if (ev.data instanceof ArrayBuffer) {
      onChunk(ev.data);
    }
  };
  dc.onclose = () => {
    lifecycle.notifyDisconnect('Transfer interrupted: peer disconnected');
  };
  dc.onerror = () => {
    lifecycle.notifyDisconnect('P2P connection error during transfer');
  };
}
