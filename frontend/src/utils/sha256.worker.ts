import { Sha256Hasher, STREAM_SHA256_CHUNK_SIZE } from './sha256';
import type { IncrementalSha256Hasher } from './sha256Wasm';

export type Sha256WorkerRequest =
  | {
      type: 'hash';
      id: number;
      file: Blob;
      chunkSize?: number;
    }
  | {
      type: 'hash-buffer';
      id: number;
      data: ArrayBuffer | Uint8Array;
    }
  | {
      type: 'stream-init';
      id: number;
    }
  | {
      type: 'stream-update';
      id: number;
      seq?: number;
      chunk: ArrayBuffer | Uint8Array;
    }
  | {
      type: 'stream-digest';
      id: number;
    }
  | {
      type: 'stream-abort';
      id: number;
    }
  | {
      type: 'abort';
      id: number;
    };

export type Sha256WorkerResponse =
  | {
      type: 'stream-ready';
      id: number;
      engine: 'wasm' | 'js';
    }
  | {
      type: 'stream-ack';
      id: number;
      seq?: number;
    }
  | {
      type: 'result';
      id: number;
      digest: string;
    }
  | {
      type: 'error';
      id: number;
      name: string;
      message: string;
    };

interface WorkerGlobalLike {
  location?: { origin: string };
  addEventListener: (type: 'message', listener: (event: MessageEvent<Sha256WorkerRequest>) => void) => void;
  postMessage: (message: Sha256WorkerResponse) => void;
}

interface StreamSession {
  hasher: IncrementalSha256Hasher | null;
  chain: Promise<void>;
  aborted: boolean;
}

const workerScope = self as unknown as WorkerGlobalLike;
const abortedIds = new Set<number>();
const streamSessions = new Map<number, StreamSession>();
let activeTaskId: number | null = null;
let wasmModulePromise: Promise<typeof import('./sha256Wasm') | null> | null = null;

function loadWasmModule(): Promise<typeof import('./sha256Wasm') | null> {
  if (!wasmModulePromise) {
    wasmModulePromise = import('./sha256Wasm').catch(() => null);
  }
  return wasmModulePromise;
}

async function createPreferredHasher(): Promise<{ hasher: IncrementalSha256Hasher; engine: 'wasm' | 'js' }> {
  try {
    const mod = await loadWasmModule();
    if (mod) {
      const wasmHasher = await mod.createWasmSha256Hasher();
      if (wasmHasher) {
        return { hasher: wasmHasher, engine: 'wasm' };
      }
    }
  } catch {
    // Fall back to pure-JS worker hashing when WASM is unavailable or blocked by CSP
  }
  return { hasher: new Sha256Hasher(), engine: 'js' };
}

function toUint8Array(data: ArrayBuffer | Uint8Array): Uint8Array {
  return data instanceof Uint8Array ? data : new Uint8Array(data);
}

async function handleHashRequest(id: number, file: Blob, rawChunkSize?: number): Promise<void> {
  const chunkSize = rawChunkSize ? Math.max(64 * 1024, rawChunkSize) : STREAM_SHA256_CHUNK_SIZE;
  activeTaskId = id;

  try {
    const { hasher } = await createPreferredHasher();
    for (let offset = 0; offset < file.size; offset += chunkSize) {
      if (abortedIds.has(id)) {
        workerScope.postMessage({
          type: 'error',
          id,
          name: 'AbortError',
          message: 'Transfer aborted',
        });
        return;
      }
      const slice = file.slice(offset, Math.min(file.size, offset + chunkSize));
      const buffer = await slice.arrayBuffer();
      if (abortedIds.has(id)) {
        workerScope.postMessage({
          type: 'error',
          id,
          name: 'AbortError',
          message: 'Transfer aborted',
        });
        return;
      }
      hasher.update(new Uint8Array(buffer));
    }

    if (abortedIds.has(id)) {
      workerScope.postMessage({
        type: 'error',
        id,
        name: 'AbortError',
        message: 'Transfer aborted',
      });
      return;
    }

    workerScope.postMessage({
      type: 'result',
      id,
      digest: hasher.digestHex(),
    });
  } catch (err) {
    const name = err instanceof Error ? err.name : 'Error';
    const message = err instanceof Error ? err.message : String(err);
    workerScope.postMessage({
      type: 'error',
      id,
      name,
      message,
    });
  } finally {
    if (activeTaskId === id) {
      activeTaskId = null;
    }
    abortedIds.delete(id);
  }
}

async function handleHashBufferRequest(id: number, data: ArrayBuffer | Uint8Array): Promise<void> {
  try {
    const { hasher } = await createPreferredHasher();
    hasher.update(toUint8Array(data));
    workerScope.postMessage({
      type: 'result',
      id,
      digest: hasher.digestHex(),
    });
  } catch (err) {
    const name = err instanceof Error ? err.name : 'Error';
    const message = err instanceof Error ? err.message : String(err);
    workerScope.postMessage({
      type: 'error',
      id,
      name,
      message,
    });
  }
}

function handleStreamInit(id: number): void {
  const session: StreamSession = {
    hasher: null,
    chain: Promise.resolve(),
    aborted: false,
  };
  streamSessions.set(id, session);
  session.chain = session.chain.then(async () => {
    if (session.aborted) return;
    try {
      const { hasher, engine } = await createPreferredHasher();
      if (session.aborted) return;
      session.hasher = hasher;
      workerScope.postMessage({ type: 'stream-ready', id, engine });
    } catch (err) {
      streamSessions.delete(id);
      const name = err instanceof Error ? err.name : 'Error';
      const message = err instanceof Error ? err.message : String(err);
      workerScope.postMessage({ type: 'error', id, name, message });
    }
  });
}

function handleStreamUpdate(id: number, chunk: ArrayBuffer | Uint8Array, seq?: number): void {
  const session = streamSessions.get(id);
  if (!session || session.aborted) return;
  const bytes = toUint8Array(chunk);
  session.chain = session.chain.then(() => {
    if (session.aborted || !session.hasher) return;
    try {
      if (bytes.byteLength > 0) {
        session.hasher.update(bytes);
      }
      workerScope.postMessage({ type: 'stream-ack', id, seq });
    } catch (err) {
      session.aborted = true;
      streamSessions.delete(id);
      const name = err instanceof Error ? err.name : 'Error';
      const message = err instanceof Error ? err.message : String(err);
      workerScope.postMessage({ type: 'error', id, name, message });
    }
  });
}

function handleStreamDigest(id: number): void {
  const session = streamSessions.get(id);
  if (!session || session.aborted) {
    workerScope.postMessage({
      type: 'error',
      id,
      name: 'AbortError',
      message: 'Verification stream aborted',
    });
    return;
  }
  session.chain = session.chain.then(() => {
    streamSessions.delete(id);
    if (session.aborted || !session.hasher) {
      workerScope.postMessage({
        type: 'error',
        id,
        name: 'AbortError',
        message: 'Verification stream aborted',
      });
      return;
    }
    try {
      workerScope.postMessage({
        type: 'result',
        id,
        digest: session.hasher.digestHex(),
      });
    } catch (err) {
      const name = err instanceof Error ? err.name : 'Error';
      const message = err instanceof Error ? err.message : String(err);
      workerScope.postMessage({ type: 'error', id, name, message });
    }
  });
}

function handleStreamAbort(id: number): void {
  const session = streamSessions.get(id);
  if (!session) return;
  session.aborted = true;
  session.hasher = null;
  streamSessions.delete(id);
}

workerScope.addEventListener('message', (event: MessageEvent<Sha256WorkerRequest>) => {
  // Dedicated Workers receive empty origin from their owning context per HTML spec
  if (event.origin && workerScope.location && event.origin !== workerScope.location.origin) return;
  const data = event.data;
  if (!data) return;

  if (data.type === 'abort') {
    if (activeTaskId === data.id) {
      abortedIds.add(data.id);
    }
    handleStreamAbort(data.id);
    return;
  }

  if (data.type === 'hash') {
    void handleHashRequest(data.id, data.file, data.chunkSize);
    return;
  }

  if (data.type === 'hash-buffer') {
    void handleHashBufferRequest(data.id, data.data);
    return;
  }

  if (data.type === 'stream-init') {
    handleStreamInit(data.id);
    return;
  }

  if (data.type === 'stream-update') {
    handleStreamUpdate(data.id, data.chunk, data.seq);
    return;
  }

  if (data.type === 'stream-digest') {
    handleStreamDigest(data.id);
    return;
  }

  if (data.type === 'stream-abort') {
    handleStreamAbort(data.id);
  }
});
