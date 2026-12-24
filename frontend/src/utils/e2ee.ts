import type { E2eeWorkerRequest, E2eeWorkerResponse } from './e2ee.worker';

export const ABENC1_MAGIC = new Uint8Array([0x41, 0x42, 0x45, 0x4e, 0x43, 0x31]); // "ABENC1"
export const ABENC2_MAGIC = new Uint8Array([0x41, 0x42, 0x45, 0x4e, 0x43, 0x32]); // "ABENC2"
export const SALT_BYTES = 16;
export const IV_BYTES = 12;
export const ABENC1_HEADER_BYTES = ABENC1_MAGIC.length + SALT_BYTES + IV_BYTES; // 34 bytes
export const ABENC2_CHUNK_SIZE_FIELD_BYTES = 4;
export const ABENC2_HEADER_BYTES =
  ABENC2_MAGIC.length + SALT_BYTES + IV_BYTES + ABENC2_CHUNK_SIZE_FIELD_BYTES; // 38 bytes
export const ABENC2_META_LEN_BYTES = 4;
export const ABENC2_AAD_BYTES = ABENC2_HEADER_BYTES + 8 + 1; // 47 bytes
export const GCM_TAG_BYTES = 16;
export const PBKDF2_ITERATIONS = 310000;
const PROGRESS_THROTTLE_MS = 100;
const MAX_METADATA_BYTES = 64 * 1024;

export const ABENC2_MIN_CHUNK_SIZE = 1024;
export const ABENC2_MAX_CHUNK_SIZE = 64 * 1024 * 1024;
export const ABENC2_DEFAULT_CHUNK_SIZE = 4 * 1024 * 1024; // 4 MiB plaintext per chunk
export const STREAMING_E2EE_THRESHOLD = 16 * 1024 * 1024; // Matches LARGE_FILE_THRESHOLD

export const DEFAULT_SAFE_BLOB_DECRYPT_LIMIT_BYTES = 256 * 1024 * 1024; // 256 MiB desktop
export const MOBILE_SAFE_BLOB_DECRYPT_LIMIT_BYTES = 64 * 1024 * 1024; // 64 MiB mobile

export interface DownloadProgress {
  loaded: number;
  total: number;
  percent: number | null;
}

export interface DecryptedPayload {
  name: string;
  mimeType: string;
  bytes: Uint8Array<ArrayBuffer>;
  size?: number;
}

export interface Abenc2FileMetadata {
  name: string;
  mimeType: string;
  size: number | null;
}

export interface ParsedAbenc2Header {
  salt: Uint8Array<ArrayBuffer>;
  baseNonce: Uint8Array<ArrayBuffer>;
  chunkSize: number;
}

interface WindowWithSavePicker {
  showSaveFilePicker?: (options?: {
    suggestedName?: string;
    types?: Array<{ description?: string; accept: Record<string, string[]> }>;
  }) => Promise<FileSystemFileHandleLike>;
}

export interface FileSystemWritableFileStreamLike {
  write: (data: Uint8Array<ArrayBuffer> | ArrayBuffer | Blob) => Promise<void>;
  close: () => Promise<void>;
  abort?: () => Promise<void>;
}

export interface FileSystemFileHandleLike {
  createWritable: () => Promise<FileSystemWritableFileStreamLike>;
}

export function isWebCryptoAvailable(): boolean {
  return Boolean(
    typeof crypto !== 'undefined' &&
      crypto.subtle &&
      typeof crypto.getRandomValues === 'function'
  );
}

export function supportsFileSystemWritableStream(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof (window as unknown as WindowWithSavePicker).showSaveFilePicker === 'function'
  );
}

export function getSafeBlobDecryptLimitBytes(overrideLimit?: number): number {
  if (typeof overrideLimit === 'number' && Number.isFinite(overrideLimit) && overrideLimit > 0) {
    return Math.floor(overrideLimit);
  }
  const isMobile =
    typeof navigator !== 'undefined' && /android|iphone|ipad|ipod|mobile/i.test(navigator.userAgent);
  return isMobile ? MOBILE_SAFE_BLOB_DECRYPT_LIMIT_BYTES : DEFAULT_SAFE_BLOB_DECRYPT_LIMIT_BYTES;
}

export function isFileAboveSafeBlobDecryptLimit(
  fileSize: number | undefined | null,
  overrideLimit?: number
): boolean {
  if (supportsFileSystemWritableStream()) return false;
  if (typeof fileSize !== 'number' || !Number.isFinite(fileSize) || fileSize <= 0) return false;
  return fileSize > getSafeBlobDecryptLimitBytes(overrideLimit);
}

export function isEncryptedPayloadFilename(filename: string): boolean {
  return String(filename || '').trim().toLowerCase().endsWith('.abenc');
}

export function hasMagicBytes(bytes: Uint8Array, magic: Uint8Array): boolean {
  if (bytes.byteLength < magic.length) return false;
  for (let i = 0; i < magic.length; i++) {
    if (bytes[i] !== magic[i]) return false;
  }
  return true;
}

function encodeAbenc1Metadata(file: File): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(
    JSON.stringify({
      name: file.name || 'file',
      mimeType: file.type || 'application/octet-stream',
    })
  );
}

export function encodeAbenc2Metadata(file: File): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(
    JSON.stringify({
      name: file.name || 'file',
      mimeType: file.type || 'application/octet-stream',
      size: file.size || 0,
    })
  );
}

export function getAbenc1EncryptedFileSize(file: File): number {
  if (isEncryptedPayloadFilename(file.name)) {
    return file.size || 0;
  }
  const metaBytes = encodeAbenc1Metadata(file);
  return ABENC1_HEADER_BYTES + 4 + metaBytes.byteLength + (file.size || 0) + GCM_TAG_BYTES;
}

export function getAbenc2EncryptedFileSize(
  file: File,
  chunkSize = ABENC2_DEFAULT_CHUNK_SIZE
): number {
  if (isEncryptedPayloadFilename(file.name)) {
    return file.size || 0;
  }
  const plainSize = file.size || 0;
  const metaBytes = encodeAbenc2Metadata(file);
  const frame0Bytes = ABENC2_META_LEN_BYTES + metaBytes.byteLength + GCM_TAG_BYTES;
  if (plainSize === 0) {
    return ABENC2_HEADER_BYTES + frame0Bytes;
  }
  const numDataChunks = Math.ceil(plainSize / chunkSize);
  return ABENC2_HEADER_BYTES + frame0Bytes + plainSize + numDataChunks * GCM_TAG_BYTES;
}

export function shouldUseAbenc2ForFile(file: File): boolean {
  if (isEncryptedPayloadFilename(file.name)) return false;
  return getAbenc1EncryptedFileSize(file) >= STREAMING_E2EE_THRESHOLD;
}

/**
 * Returns the exact byte length of a file after AES-256-GCM encryption.
 * - Files < 16MB use ABENC1 (34-byte header + 4-byte metadata len + JSON metadata + plaintext + 16-byte GCM tag).
 * - Files >= 16MB stream as ABENC2 (38-byte header + Frame 0 metadata + chunked AES-256-GCM frames).
 * - Files already ending in `.abenc` are not re-encrypted.
 */
export function getEncryptedFileSize(file: File, chunkSize = ABENC2_DEFAULT_CHUNK_SIZE): number {
  if (isEncryptedPayloadFilename(file.name)) {
    return file.size || 0;
  }
  if (shouldUseAbenc2ForFile(file)) {
    return getAbenc2EncryptedFileSize(file, chunkSize);
  }
  return getAbenc1EncryptedFileSize(file);
}

export function buildAbenc2Header(
  salt: Uint8Array,
  baseNonce: Uint8Array,
  chunkSize: number
): Uint8Array<ArrayBuffer> {
  const header = new Uint8Array(ABENC2_HEADER_BYTES);
  header.set(ABENC2_MAGIC, 0);
  header.set(salt, ABENC2_MAGIC.length);
  header.set(baseNonce, ABENC2_MAGIC.length + SALT_BYTES);
  new DataView(header.buffer).setUint32(
    ABENC2_MAGIC.length + SALT_BYTES + IV_BYTES,
    chunkSize,
    false
  );
  return header;
}

export function parseAbenc2Header(header: Uint8Array): ParsedAbenc2Header {
  if (header.byteLength < ABENC2_HEADER_BYTES) {
    throw new Error('Invalid or truncated ABENC2 header');
  }
  if (!hasMagicBytes(header, ABENC2_MAGIC)) {
    throw new Error('Unsupported encrypted file format');
  }
  const salt = new Uint8Array(SALT_BYTES);
  salt.set(header.subarray(ABENC2_MAGIC.length, ABENC2_MAGIC.length + SALT_BYTES));
  const baseNonce = new Uint8Array(IV_BYTES);
  baseNonce.set(
    header.subarray(ABENC2_MAGIC.length + SALT_BYTES, ABENC2_MAGIC.length + SALT_BYTES + IV_BYTES)
  );
  const chunkSize = new DataView(header.buffer, header.byteOffset, header.byteLength).getUint32(
    ABENC2_MAGIC.length + SALT_BYTES + IV_BYTES,
    false
  );
  if (chunkSize < ABENC2_MIN_CHUNK_SIZE || chunkSize > ABENC2_MAX_CHUNK_SIZE) {
    throw new Error('Invalid ABENC2 chunk size');
  }
  return { salt, baseNonce, chunkSize };
}

/**
 * Derives a deterministic 12-byte per-frame nonce by XORing the 64-bit big-endian
 * frameIndex into bytes 4..11 of baseNonce.
 */
export function deriveAbenc2ChunkNonce(
  baseNonce: Uint8Array,
  frameIndex: number
): Uint8Array<ArrayBuffer> {
  const iv = new Uint8Array(IV_BYTES);
  iv.set(baseNonce);
  const hi = Math.floor(frameIndex / 0x100000000) >>> 0;
  const lo = frameIndex >>> 0;
  iv[4] ^= (hi >>> 24) & 0xff;
  iv[5] ^= (hi >>> 16) & 0xff;
  iv[6] ^= (hi >>> 8) & 0xff;
  iv[7] ^= hi & 0xff;
  iv[8] ^= (lo >>> 24) & 0xff;
  iv[9] ^= (lo >>> 16) & 0xff;
  iv[10] ^= (lo >>> 8) & 0xff;
  iv[11] ^= lo & 0xff;
  return iv;
}

/**
 * Builds AAD binding the 38-byte ABENC2 header, 64-bit big-endian frameIndex, and 1-byte final flag.
 */
export function buildAbenc2ChunkAad(
  header: Uint8Array,
  frameIndex: number,
  isFinal: boolean
): Uint8Array<ArrayBuffer> {
  const aad = new Uint8Array(ABENC2_AAD_BYTES);
  aad.set(header, 0);
  const view = new DataView(aad.buffer);
  const hi = Math.floor(frameIndex / 0x100000000) >>> 0;
  const lo = frameIndex >>> 0;
  view.setUint32(ABENC2_HEADER_BYTES, hi, false);
  view.setUint32(ABENC2_HEADER_BYTES + 4, lo, false);
  aad[ABENC2_HEADER_BYTES + 8] = isFinal ? 1 : 0;
  return aad;
}

async function buildPlaintextFrame(
  file: File,
  metaBytes: Uint8Array
): Promise<Uint8Array<ArrayBuffer>> {
  const fileBytes = new Uint8Array(await file.arrayBuffer());
  const plaintextFrame = new Uint8Array(4 + metaBytes.length + fileBytes.length);
  const view = new DataView(plaintextFrame.buffer);
  view.setUint32(0, metaBytes.length, false);
  plaintextFrame.set(metaBytes, 4);
  plaintextFrame.set(fileBytes, 4 + metaBytes.length);
  return plaintextFrame;
}

export function stripEncryptedExtension(filename: string): string {
  const trimmed = String(filename || '').trim();
  if (trimmed.toLowerCase().endsWith('.abenc') && trimmed.length > 6) {
    return trimmed.slice(0, -6);
  }
  return trimmed;
}

export function buildHttpsSwitchUrl(
  httpsPort?: number | null,
  loc?: Pick<Location, 'hostname' | 'pathname' | 'search' | 'hash'>
): string | null {
  const port = Number(httpsPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return null;
  }
  const targetLoc = loc || (typeof window !== 'undefined' ? window.location : null);
  if (!targetLoc || !targetLoc.hostname) {
    return null;
  }
  const rawHost = targetLoc.hostname;
  const formattedHost =
    rawHost.includes(':') && !rawHost.startsWith('[') ? `[${rawHost}]` : rawHost;
  const pathname = targetLoc.pathname || '/';
  const search = targetLoc.search || '';
  const hash = targetLoc.hash || '';
  return `https://${formattedHost}:${port}${pathname}${search}${hash}`;
}

export async function readResponseWithProgress(
  response: Response,
  fallbackTotalBytes?: number,
  onProgress?: (progress: DownloadProgress) => void
): Promise<Uint8Array<ArrayBuffer>> {
  const headerLen = Number(response.headers.get('content-length'));
  const total =
    Number.isFinite(headerLen) && headerLen > 0
      ? headerLen
      : Number.isFinite(fallbackTotalBytes) && (fallbackTotalBytes as number) > 0
        ? (fallbackTotalBytes as number)
        : 0;

  if (!response.body || typeof response.body.getReader !== 'function') {
    const buf = new Uint8Array(await response.arrayBuffer());
    const finalTotal = total || buf.byteLength;
    onProgress?.({
      loaded: buf.byteLength,
      total: finalTotal,
      percent: finalTotal > 0 ? 100 : null,
    });
    return buf;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let loaded = 0;

  const nowMs = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
  const initialPercent = total > 0 ? 0 : null;
  let lastEmitAt = nowMs();
  let lastEmittedPercent: number | null = initialPercent;
  let pendingTimer: ReturnType<typeof globalThis.setTimeout> | null = null;

  const clearPendingTimer = () => {
    if (pendingTimer !== null) {
      globalThis.clearTimeout(pendingTimer);
      pendingTimer = null;
    }
  };

  const emitProgressIfChanged = (now: number) => {
    if (!onProgress) return;
    const percent = total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : null;
    if (percent === null || lastEmittedPercent === null || percent !== lastEmittedPercent) {
      lastEmitAt = now;
      lastEmittedPercent = percent;
      onProgress({
        loaded,
        total,
        percent,
      });
    }
  };

  onProgress?.({
    loaded: 0,
    total,
    percent: initialPercent,
  });

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        chunks.push(value);
        loaded += value.byteLength;
        if (onProgress) {
          const now = nowMs();
          const elapsed = now - lastEmitAt;
          if (elapsed >= PROGRESS_THROTTLE_MS) {
            clearPendingTimer();
            emitProgressIfChanged(now);
          } else if (pendingTimer === null) {
            const delayMs = Math.min(PROGRESS_THROTTLE_MS, Math.max(0, PROGRESS_THROTTLE_MS - elapsed));
            pendingTimer = globalThis.setTimeout(() => {
              pendingTimer = null;
              emitProgressIfChanged(nowMs());
            }, delayMs);
          }
        }
      }
    }
  } finally {
    clearPendingTimer();
  }

  const merged = new Uint8Array(loaded);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  const finalTotal = total || loaded;
  onProgress?.({
    loaded,
    total: finalTotal,
    percent: finalTotal > 0 ? 100 : null,
  });

  return merged;
}

export async function deriveAesGcmKey(
  passphrase: string,
  salt: Uint8Array,
  usage: KeyUsage[]
): Promise<CryptoKey> {
  if (!isWebCryptoAvailable()) {
    throw new Error('Private encryption requires HTTPS or localhost');
  }
  const encoder = new TextEncoder();
  const baseKey = await crypto.subtle.importKey(
    'raw',
    encoder.encode(passphrase),
    'PBKDF2',
    false,
    ['deriveKey']
  );
  const saltView = new Uint8Array(salt);
  return crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: saltView,
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256',
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    usage
  );
}

export function parseAbenc1PlaintextFrame(
  plainBytes: Uint8Array<ArrayBuffer>,
  fallbackName = 'decrypted-file'
): DecryptedPayload {
  if (plainBytes.byteLength < 4) {
    throw new Error('Corrupted encrypted metadata');
  }

  const metaLen = new DataView(plainBytes.buffer, plainBytes.byteOffset, 4).getUint32(0, false);
  if (metaLen > plainBytes.byteLength - 4 || metaLen > MAX_METADATA_BYTES) {
    throw new Error('Corrupted encrypted metadata length');
  }

  let parsedName = fallbackName.replace(/\.abenc$/i, '') || 'decrypted-file';
  let parsedMime = 'application/octet-stream';
  try {
    const metaStr = new TextDecoder().decode(plainBytes.subarray(4, 4 + metaLen));
    const meta = JSON.parse(metaStr);
    if (typeof meta?.name === 'string' && meta.name.trim()) {
      parsedName = meta.name.trim();
    }
    if (typeof meta?.mimeType === 'string' && meta.mimeType.trim()) {
      parsedMime = meta.mimeType.trim();
    }
  } catch {
    // Keep sanitized fallback metadata if JSON parse fails
  }

  const payload = plainBytes.subarray(4 + metaLen);
  return {
    name: parsedName,
    mimeType: parsedMime,
    bytes: payload,
    size: payload.byteLength,
  };
}

export function parseAbenc2MetadataFrame(
  plainBytes: Uint8Array,
  fallbackName = 'decrypted-file'
): Abenc2FileMetadata {
  if (plainBytes.byteLength > MAX_METADATA_BYTES) {
    throw new Error('Corrupted encrypted metadata length');
  }
  let parsedName = fallbackName.replace(/\.abenc$/i, '') || 'decrypted-file';
  let parsedMime = 'application/octet-stream';
  let parsedSize: number | null = null;
  try {
    const metaStr = new TextDecoder().decode(plainBytes);
    const meta = JSON.parse(metaStr);
    if (typeof meta?.name === 'string' && meta.name.trim()) {
      parsedName = meta.name.trim();
    }
    if (typeof meta?.mimeType === 'string' && meta.mimeType.trim()) {
      parsedMime = meta.mimeType.trim();
    }
    if (typeof meta?.size === 'number' && Number.isSafeInteger(meta.size) && meta.size >= 0) {
      parsedSize = meta.size;
    }
  } catch {
    throw new Error('Corrupted encrypted metadata');
  }
  return {
    name: parsedName,
    mimeType: parsedMime,
    size: parsedSize,
  };
}

// ---------------------------------------------------------------------------
// Dedicated E2EE Web Worker Manager (following sha256.ts:L307 pattern)
// ---------------------------------------------------------------------------

interface PendingWorkerRequest {
  resolve: (msg: E2eeWorkerResponse) => void;
  reject: (err: Error) => void;
}

interface E2eeWorkerSlot {
  worker: Worker;
  pending: Map<string, PendingWorkerRequest>;
  activeSessions: Set<number>;
}

let e2eeWorkerSlot: E2eeWorkerSlot | null = null;
let e2eeWorkerDisabled = false;
let e2eeWorkerVerified = false;
let nextE2eeSessionId = 1;

function requestKey(id: number, seq?: number): string {
  return seq !== undefined ? `${id}:${seq}` : `${id}:init`;
}

function toTransferableBuffer(bytes: Uint8Array<ArrayBuffer>): ArrayBuffer {
  if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
    return bytes.buffer;
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function getOrSpawnE2eeWorkerSlot(): E2eeWorkerSlot | null {
  if (e2eeWorkerDisabled || typeof Worker !== 'function') {
    return null;
  }
  if (e2eeWorkerSlot) {
    return e2eeWorkerSlot;
  }

  let worker: Worker;
  try {
    worker = new Worker(new URL('./e2ee.worker.ts', import.meta.url), {
      type: 'module',
    });
  } catch {
    e2eeWorkerDisabled = true;
    return null;
  }

  const slot: E2eeWorkerSlot = {
    worker,
    pending: new Map(),
    activeSessions: new Set(),
  };

  worker.addEventListener('message', (event: MessageEvent<E2eeWorkerResponse>) => {
    const data = event.data;
    if (!data) return;
    e2eeWorkerVerified = true;

    const key =
      data.type === 'frame-ok'
        ? requestKey(data.id, data.seq)
        : data.type === 'error' && data.seq !== undefined
          ? requestKey(data.id, data.seq)
          : requestKey(data.id);

    const req = slot.pending.get(key);
    if (!req) return;
    slot.pending.delete(key);

    if (data.type === 'error') {
      const err = new Error(data.message || 'E2EE worker error');
      err.name = data.name || 'Error';
      req.reject(err);
    } else {
      req.resolve(data);
    }
  });

  worker.addEventListener('error', () => {
    const wasUnverified = !e2eeWorkerVerified;
    if (e2eeWorkerSlot === slot) {
      e2eeWorkerSlot = null;
    }
    if (wasUnverified) {
      e2eeWorkerDisabled = true;
    }
    const err = new Error('E2EE worker crashed');
    for (const req of slot.pending.values()) {
      req.reject(err);
    }
    slot.pending.clear();
    slot.activeSessions.clear();
    try {
      slot.worker.terminate();
    } catch {
      // Ignore worker termination errors
    }
  });

  e2eeWorkerSlot = slot;
  return slot;
}

function sendWorkerRequest(
  slot: E2eeWorkerSlot,
  message: E2eeWorkerRequest,
  transfer: Transferable[] = []
): Promise<E2eeWorkerResponse> {
  const seq = 'seq' in message ? message.seq : undefined;
  const key = requestKey(message.id, seq);
  return new Promise<E2eeWorkerResponse>((resolve, reject) => {
    slot.pending.set(key, { resolve, reject });
    try {
      slot.worker.postMessage(message, transfer);
    } catch (err) {
      slot.pending.delete(key);
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

export function resetE2eeWorkerForTests(): void {
  if (e2eeWorkerSlot) {
    try {
      e2eeWorkerSlot.worker.terminate();
    } catch {
      // Ignore termination errors
    }
    e2eeWorkerSlot = null;
  }
  e2eeWorkerDisabled = false;
  e2eeWorkerVerified = false;
}

// ---------------------------------------------------------------------------
// ABENC2 Streaming Encrypt Session (with 1-in-flight worker backpressure)
// ---------------------------------------------------------------------------

interface LowLevelAbenc2EncryptEngine {
  header: Uint8Array<ArrayBuffer>;
  chunkSize: number;
  encryptFrame: (
    frameIndex: number,
    isFinal: boolean,
    plaintext: Uint8Array<ArrayBuffer>
  ) => Promise<Uint8Array<ArrayBuffer>>;
  close: () => void;
}

async function createLowLevelAbenc2EncryptEngine(
  passphrase: string,
  chunkSize: number
): Promise<LowLevelAbenc2EncryptEngine> {
  if (!passphrase) {
    throw new Error('Enter a passphrase to encrypt this file');
  }
  if (!isWebCryptoAvailable()) {
    throw new Error('Private encryption requires HTTPS or localhost');
  }
  if (
    !Number.isInteger(chunkSize) ||
    chunkSize < ABENC2_MIN_CHUNK_SIZE ||
    chunkSize > ABENC2_MAX_CHUNK_SIZE
  ) {
    throw new Error('Invalid ABENC2 chunk size');
  }

  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const baseNonce = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const slot = getOrSpawnE2eeWorkerSlot();

  if (slot) {
    const id = nextE2eeSessionId++;
    const saltCopy = new Uint8Array(salt);
    const nonceCopy = new Uint8Array(baseNonce);
    try {
      const resp = await sendWorkerRequest(
        slot,
        {
          type: 'init-encrypt',
          id,
          passphrase,
          salt: saltCopy.buffer,
          baseNonce: nonceCopy.buffer,
          chunkSize,
        },
        [saltCopy.buffer, nonceCopy.buffer]
      );
      if (resp.type !== 'init-ok' || !resp.header) {
        throw new Error('Unexpected E2EE worker init response');
      }
      slot.activeSessions.add(id);
      const header = new Uint8Array(resp.header);
      let seq = 1;
      let closed = false;
      let inFlight: Promise<unknown> = Promise.resolve();

      return {
        header,
        chunkSize,
        encryptFrame(frameIndex, isFinal, plaintext) {
          if (closed) {
            return Promise.reject(new Error('E2EE encrypt session is closed'));
          }
          const currentSeq = seq++;
          const run = async (): Promise<Uint8Array<ArrayBuffer>> => {
            const buf = toTransferableBuffer(plaintext);
            const frameResp = await sendWorkerRequest(
              slot,
              {
                type: 'encrypt-frame',
                id,
                seq: currentSeq,
                frameIndex,
                isFinal,
                data: buf,
              },
              [buf]
            );
            if (frameResp.type !== 'frame-ok') {
              throw new Error('Unexpected E2EE worker encrypt response');
            }
            return new Uint8Array(frameResp.data);
          };
          // Strict 1-in-flight backpressure per session
          const next = inFlight.then(run, run);
          inFlight = next.catch(() => {});
          return next;
        },
        close() {
          if (closed) return;
          closed = true;
          slot.activeSessions.delete(id);
          try {
            slot.worker.postMessage({ type: 'close', id } satisfies E2eeWorkerRequest);
          } catch {
            // Ignore close errors
          }
        },
      };
    } catch (err) {
      if (!e2eeWorkerVerified) {
        // Worker failed to initialize before verification; fall back to main thread
        e2eeWorkerDisabled = true;
      } else {
        throw err;
      }
    }
  }

  // Main-thread fallback (used in Node.js tests or when Web Workers are unavailable)
  const key = await deriveAesGcmKey(passphrase, salt, ['encrypt']);
  const header = buildAbenc2Header(salt, baseNonce, chunkSize);
  let closed = false;

  return {
    header,
    chunkSize,
    async encryptFrame(frameIndex, isFinal, plaintext) {
      if (closed) {
        throw new Error('E2EE encrypt session is closed');
      }
      const iv = deriveAbenc2ChunkNonce(baseNonce, frameIndex);
      const aad = buildAbenc2ChunkAad(header, frameIndex, isFinal);
      const ciphertext = await crypto.subtle.encrypt(
        {
          name: 'AES-GCM',
          iv,
          additionalData: aad,
          tagLength: 128,
        },
        key,
        plaintext
      );
      return new Uint8Array(ciphertext);
    },
    close() {
      closed = true;
    },
  };
}

export interface Abenc2EncryptStreamSession {
  readonly encryptedSize: number;
  readonly chunkSize: number;
  readonly encryptedName: string;
  readNextChunkParts: (targetBytes: number) => Promise<Uint8Array<ArrayBuffer>[]>;
  isFinished: () => boolean;
  close: () => void;
}

export interface CreateAbenc2EncryptSessionOptions {
  chunkSize?: number;
  signal?: AbortSignal;
}

function createAbortError(): Error {
  const err = new Error('Transfer aborted');
  err.name = 'AbortError';
  return err;
}

/**
 * Creates a streaming ABENC2 encryption session over a File.
 * Encrypts one chunk at a time on demand through the E2EE Web Worker without
 * ever calling full-file `file.arrayBuffer()`.
 */
export async function createAbenc2EncryptSession(
  file: File,
  passphrase: string,
  options: CreateAbenc2EncryptSessionOptions = {}
): Promise<Abenc2EncryptStreamSession> {
  const chunkSize = options.chunkSize ?? ABENC2_DEFAULT_CHUNK_SIZE;
  const signal = options.signal;
  if (signal?.aborted) throw createAbortError();

  const engine = await createLowLevelAbenc2EncryptEngine(passphrase, chunkSize);
  if (signal?.aborted) {
    engine.close();
    throw createAbortError();
  }

  const plainSize = file.size || 0;
  const metaBytes = encodeAbenc2Metadata(file);
  const frame0Cipher = await engine.encryptFrame(0, plainSize === 0, metaBytes);
  if (signal?.aborted) {
    engine.close();
    throw createAbortError();
  }

  const metaLenBuf = new Uint8Array(ABENC2_META_LEN_BYTES);
  new DataView(metaLenBuf.buffer).setUint32(0, frame0Cipher.byteLength, false);

  const encryptedSize = getAbenc2EncryptedFileSize(file, chunkSize);
  const encryptedName = isEncryptedPayloadFilename(file.name)
    ? file.name
    : `${file.name || 'file'}.abenc`;

  // Small FIFO queue of already-encrypted byte slices awaiting consumption (bounded to <= 1 frame)
  const pendingBuffers: Uint8Array<ArrayBuffer>[] = [engine.header, metaLenBuf, frame0Cipher];
  let plainOffset = 0;
  let nextFrameIndex = 1;
  const totalDataFrames = plainSize === 0 ? 0 : Math.ceil(plainSize / chunkSize);

  const produceNextDataFrame = async (): Promise<boolean> => {
    if (plainOffset >= plainSize) {
      return false;
    }
    if (signal?.aborted) throw createAbortError();
    const sliceEnd = Math.min(plainSize, plainOffset + chunkSize);
    const sliceBuf = await file.slice(plainOffset, sliceEnd).arrayBuffer();
    if (signal?.aborted) throw createAbortError();
    const frameIndex = nextFrameIndex++;
    const isFinal = frameIndex === totalDataFrames;
    plainOffset = sliceEnd;
    const cipherFrame = await engine.encryptFrame(frameIndex, isFinal, new Uint8Array(sliceBuf));
    pendingBuffers.push(cipherFrame);
    return true;
  };

  return {
    encryptedSize,
    chunkSize,
    encryptedName,
    async readNextChunkParts(targetBytes: number): Promise<Uint8Array<ArrayBuffer>[]> {
      const parts: Uint8Array<ArrayBuffer>[] = [];
      let remaining = targetBytes;

      while (remaining > 0) {
        if (signal?.aborted) throw createAbortError();
        if (pendingBuffers.length === 0) {
          const produced = await produceNextDataFrame();
          if (!produced) break;
        }
        const head = pendingBuffers[0];
        if (!head) break;
        if (head.byteLength <= remaining) {
          pendingBuffers.shift();
          parts.push(head);
          remaining -= head.byteLength;
        } else {
          // Split head without copying the backing buffer
          parts.push(head.subarray(0, remaining));
          pendingBuffers[0] = head.subarray(remaining);
          remaining = 0;
        }
      }

      return parts;
    },
    isFinished() {
      return plainOffset >= plainSize && pendingBuffers.length === 0;
    },
    close() {
      pendingBuffers.length = 0;
      engine.close();
    },
  };
}

// ---------------------------------------------------------------------------
// ABENC2 Streaming Decrypt Session (with 1-in-flight worker backpressure)
// ---------------------------------------------------------------------------

export interface Abenc2DecryptEngine {
  chunkSize: number;
  decryptFrame: (
    frameIndex: number,
    isFinal: boolean,
    ciphertext: Uint8Array<ArrayBuffer>
  ) => Promise<Uint8Array<ArrayBuffer>>;
  close: () => void;
}

export async function createAbenc2DecryptEngine(
  header: Uint8Array<ArrayBuffer>,
  passphrase: string
): Promise<Abenc2DecryptEngine> {
  if (!passphrase) {
    throw new Error('Passphrase is required to decrypt');
  }
  if (!isWebCryptoAvailable()) {
    throw new Error('Client-side decryption requires HTTPS or localhost');
  }
  const parsed = parseAbenc2Header(header);
  const slot = getOrSpawnE2eeWorkerSlot();

  if (slot) {
    const id = nextE2eeSessionId++;
    const headerCopy = new Uint8Array(header);
    try {
      const resp = await sendWorkerRequest(
        slot,
        {
          type: 'init-decrypt',
          id,
          passphrase,
          header: headerCopy.buffer,
        },
        [headerCopy.buffer]
      );
      if (resp.type !== 'init-ok') {
        throw new Error('Unexpected E2EE worker decrypt init response');
      }
      slot.activeSessions.add(id);
      let seq = 1;
      let closed = false;
      let inFlight: Promise<unknown> = Promise.resolve();

      return {
        chunkSize: parsed.chunkSize,
        decryptFrame(frameIndex, isFinal, ciphertext) {
          if (closed) {
            return Promise.reject(new Error('E2EE decrypt session is closed'));
          }
          const currentSeq = seq++;
          const run = async (): Promise<Uint8Array<ArrayBuffer>> => {
            const buf = toTransferableBuffer(ciphertext);
            const frameResp = await sendWorkerRequest(
              slot,
              {
                type: 'decrypt-frame',
                id,
                seq: currentSeq,
                frameIndex,
                isFinal,
                data: buf,
              },
              [buf]
            );
            if (frameResp.type !== 'frame-ok') {
              throw new Error('Unexpected E2EE worker decrypt response');
            }
            return new Uint8Array(frameResp.data);
          };
          const next = inFlight.then(run, run);
          inFlight = next.catch(() => {});
          return next;
        },
        close() {
          if (closed) return;
          closed = true;
          slot.activeSessions.delete(id);
          try {
            slot.worker.postMessage({ type: 'close', id } satisfies E2eeWorkerRequest);
          } catch {
            // Ignore close errors
          }
        },
      };
    } catch (err) {
      if (!e2eeWorkerVerified) {
        e2eeWorkerDisabled = true;
      } else {
        throw err;
      }
    }
  }

  // Main-thread fallback
  const key = await deriveAesGcmKey(passphrase, parsed.salt, ['decrypt']);
  let closed = false;

  return {
    chunkSize: parsed.chunkSize,
    async decryptFrame(frameIndex, isFinal, ciphertext) {
      if (closed) {
        throw new Error('E2EE decrypt session is closed');
      }
      const iv = deriveAbenc2ChunkNonce(parsed.baseNonce, frameIndex);
      const aad = buildAbenc2ChunkAad(header, frameIndex, isFinal);
      try {
        const plaintext = await crypto.subtle.decrypt(
          {
            name: 'AES-GCM',
            iv,
            additionalData: aad,
            tagLength: 128,
          },
          key,
          ciphertext
        );
        return new Uint8Array(plaintext);
      } catch {
        throw new Error('Incorrect passphrase or tampered encrypted file');
      }
    },
    close() {
      closed = true;
    },
  };
}

/**
 * Buffered byte puller over a ReadableStreamDefaultReader<Uint8Array> with optional
 * pre-read initial bytes (used after peeking the 6-byte magic header).
 */
export class ByteStreamPuller {
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private chunks: Uint8Array[] = [];
  private headOffset = 0;
  private bufferedBytes = 0;
  private eof = false;
  private totalReadBytes = 0;
  private onBytesRead?: (totalLoaded: number) => void;

  constructor(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    initialChunk?: Uint8Array,
    onBytesRead?: (totalLoaded: number) => void
  ) {
    this.reader = reader;
    this.onBytesRead = onBytesRead;
    if (initialChunk && initialChunk.byteLength > 0) {
      this.chunks.push(initialChunk);
      this.bufferedBytes = initialChunk.byteLength;
      this.totalReadBytes = initialChunk.byteLength;
    }
  }

  get bytesRead(): number {
    return this.totalReadBytes;
  }

  get availableBytes(): number {
    return this.bufferedBytes;
  }

  get isEof(): boolean {
    return this.eof;
  }

  async ensureAvailable(minBytes: number): Promise<number> {
    while (!this.eof && this.bufferedBytes < minBytes) {
      const { done, value } = await this.reader.read();
      if (done) {
        this.eof = true;
        break;
      }
      if (value && value.byteLength > 0) {
        this.chunks.push(value);
        this.bufferedBytes += value.byteLength;
        this.totalReadBytes += value.byteLength;
        this.onBytesRead?.(this.totalReadBytes);
      }
    }
    return this.bufferedBytes;
  }

  take(byteCount: number): Uint8Array<ArrayBuffer> {
    const count = Math.min(byteCount, this.bufferedBytes);
    const out = new Uint8Array(count);
    let written = 0;

    while (written < count && this.chunks.length > 0) {
      const head = this.chunks[0];
      const availInHead = head.byteLength - this.headOffset;
      const toCopy = Math.min(count - written, availInHead);
      out.set(head.subarray(this.headOffset, this.headOffset + toCopy), written);
      written += toCopy;
      this.headOffset += toCopy;
      this.bufferedBytes -= toCopy;
      if (this.headOffset >= head.byteLength) {
        this.chunks.shift();
        this.headOffset = 0;
      }
    }

    return out;
  }

  async cancel(): Promise<void> {
    this.chunks.length = 0;
    this.headOffset = 0;
    this.bufferedBytes = 0;
    try {
      await this.reader.cancel();
    } catch {
      // Ignore stream cancel errors
    }
  }
}

export interface DecryptAbenc2StreamOptions {
  fallbackName?: string;
  initialBytes?: Uint8Array;
  totalEncryptedBytes?: number;
  onProgress?: (progress: DownloadProgress) => void;
  onHeaderVerified?: (meta: Abenc2FileMetadata) => Promise<void> | void;
  onChunk: (plainChunk: Uint8Array<ArrayBuffer>) => Promise<void> | void;
}

export interface DecryptAbenc2StreamResult {
  name: string;
  mimeType: string;
  totalPlainBytes: number;
}

/**
 * Streams and decrypts an ABENC2 payload from a ReadableStream reader.
 * - Validates passphrase and header immediately on Frame 0 before reading the rest of the stream.
 * - Authenticates every chunk with deterministic nonce + AAD (header, frameIndex, isFinal).
 * - Rejects tampered, reordered, or truncated streams.
 */
export async function decryptAbenc2Stream(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  passphrase: string,
  options: DecryptAbenc2StreamOptions
): Promise<DecryptAbenc2StreamResult> {
  const total =
    typeof options.totalEncryptedBytes === 'number' && options.totalEncryptedBytes > 0
      ? options.totalEncryptedBytes
      : 0;
  const nowMs = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
  let lastEmitAt = 0;
  let lastPercent: number | null = null;

  const emitProgress = (loaded: number, force = false) => {
    if (!options.onProgress) return;
    const now = nowMs();
    const percent = total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : null;
    if (
      force ||
      now - lastEmitAt >= PROGRESS_THROTTLE_MS ||
      (percent !== null && percent === 100 && lastPercent !== 100)
    ) {
      lastEmitAt = now;
      lastPercent = percent;
      options.onProgress({ loaded, total: total || loaded, percent });
    }
  };

  const puller = new ByteStreamPuller(reader, options.initialBytes, (loaded) => {
    emitProgress(loaded);
  });

  let engine: Abenc2DecryptEngine | null = null;
  try {
    // 1. Read 38-byte ABENC2 header + 4-byte Frame 0 ciphertext length
    const headerAvail = await puller.ensureAvailable(ABENC2_HEADER_BYTES + ABENC2_META_LEN_BYTES);
    if (headerAvail < ABENC2_HEADER_BYTES + ABENC2_META_LEN_BYTES) {
      throw new Error('Invalid or truncated encrypted payload');
    }
    const header = puller.take(ABENC2_HEADER_BYTES);
    const metaLenBytes = puller.take(ABENC2_META_LEN_BYTES);
    const metaCipherLen = new DataView(metaLenBytes.buffer).getUint32(0, false);

    if (metaCipherLen < GCM_TAG_BYTES || metaCipherLen > MAX_METADATA_BYTES + GCM_TAG_BYTES) {
      throw new Error('Corrupted encrypted metadata length');
    }

    // Read Frame 0 ciphertext + 1-byte lookahead to know whether Frame 0 is the final frame (0-byte file)
    const frame0Avail = await puller.ensureAvailable(metaCipherLen + 1);
    if (frame0Avail < metaCipherLen) {
      throw new Error('Invalid or truncated encrypted payload');
    }
    const frame0Cipher = puller.take(metaCipherLen);
    const frame0IsFinal = puller.availableBytes === 0 && puller.isEof;

    // 2. Derive key and verify passphrase immediately on Frame 0
    engine = await createAbenc2DecryptEngine(header, passphrase);
    const frame0Plain = await engine.decryptFrame(0, frame0IsFinal, frame0Cipher);
    const meta = parseAbenc2MetadataFrame(frame0Plain, options.fallbackName);

    // Notify caller (e.g. open showSaveFilePicker or check safe RAM cap) BEFORE reading the rest of the stream
    await options.onHeaderVerified?.(meta);

    if (frame0IsFinal) {
      if (meta.size !== null && meta.size !== 0) {
        throw new Error('Truncated encrypted payload');
      }
      emitProgress(puller.bytesRead, true);
      return {
        name: meta.name,
        mimeType: meta.mimeType,
        totalPlainBytes: 0,
      };
    }

    // 3. Stream data frames 1..N with 1-byte lookahead for authenticated EOF detection
    const maxCipherFrameBytes = engine.chunkSize + GCM_TAG_BYTES;
    let frameIndex = 1;
    let totalPlainBytes = 0;

    while (true) {
      const avail = await puller.ensureAvailable(maxCipherFrameBytes + 1);
      if (avail === 0) {
        throw new Error('Truncated encrypted payload');
      }

      const isFinal = puller.isEof && avail <= maxCipherFrameBytes;
      const frameLen = isFinal ? avail : maxCipherFrameBytes;
      if (frameLen < GCM_TAG_BYTES) {
        throw new Error('Invalid or truncated encrypted payload');
      }

      const cipherFrame = puller.take(frameLen);
      const plainChunk = await engine.decryptFrame(frameIndex, isFinal, cipherFrame);
      totalPlainBytes += plainChunk.byteLength;
      await options.onChunk(plainChunk);

      if (isFinal) {
        break;
      }
      frameIndex++;
    }

    if (meta.size !== null && totalPlainBytes !== meta.size) {
      throw new Error('Encrypted payload size mismatch');
    }

    emitProgress(puller.bytesRead, true);
    return {
      name: meta.name,
      mimeType: meta.mimeType,
      totalPlainBytes,
    };
  } catch (err) {
    await puller.cancel();
    throw err;
  } finally {
    engine?.close();
  }
}

/**
 * Encrypts a File locally in the browser using PBKDF2-SHA256 + AES-256-GCM (ABENC1 format).
 * Original filename and MIME type are packed inside the authenticated ciphertext
 * so zero plaintext bytes or metadata leave the browser.
 */
export async function encryptFileAesGcm(file: File, passphrase: string): Promise<File> {
  const cleanPass = passphrase;
  if (!cleanPass) {
    throw new Error('Enter a passphrase to encrypt this file');
  }
  if (!isWebCryptoAvailable()) {
    throw new Error('Private encryption requires HTTPS or localhost');
  }

  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const header = new Uint8Array(ABENC1_HEADER_BYTES);
  header.set(ABENC1_MAGIC, 0);
  header.set(salt, ABENC1_MAGIC.length);
  header.set(iv, ABENC1_MAGIC.length + SALT_BYTES);

  const key = await deriveAesGcmKey(cleanPass, salt, ['encrypt']);
  const metaBytes = encodeAbenc1Metadata(file);
  const plaintextFrame = await buildPlaintextFrame(file, metaBytes);

  const ciphertext = await crypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv: new Uint8Array(iv),
      additionalData: header,
      tagLength: 128,
    },
    key,
    plaintextFrame
  );

  const encryptedName = isEncryptedPayloadFilename(file.name)
    ? file.name
    : `${file.name || 'file'}.abenc`;

  return new File([header, ciphertext], encryptedName, {
    type: 'application/octet-stream',
    lastModified: Date.now(),
  });
}

/**
 * Decrypts a legacy ABENC1 payload (preferring the E2EE worker when available so PBKDF2
 * runs off the main thread).
 */
async function decryptAbenc1Buffer(
  raw: Uint8Array<ArrayBuffer>,
  passphrase: string,
  fallbackName: string,
  useWorker: boolean
): Promise<DecryptedPayload> {
  if (raw.byteLength < ABENC1_HEADER_BYTES + GCM_TAG_BYTES) {
    throw new Error('Invalid or truncated encrypted payload');
  }
  if (!hasMagicBytes(raw, ABENC1_MAGIC)) {
    throw new Error('Unsupported encrypted file format');
  }

  if (useWorker) {
    const slot = getOrSpawnE2eeWorkerSlot();
    if (slot) {
      const id = nextE2eeSessionId++;
      // Copy so caller's cached Uint8Array (e.g. for wrong-passphrase retries) is not detached
      const copy = new Uint8Array(raw.byteLength);
      copy.set(raw);
      try {
        const resp = await sendWorkerRequest(
          slot,
          {
            type: 'decrypt-abenc1',
            id,
            passphrase,
            data: copy.buffer,
            fallbackName,
          },
          [copy.buffer]
        );
        if (resp.type === 'abenc1-ok') {
          const bytes = new Uint8Array(resp.data);
          return {
            name: resp.name,
            mimeType: resp.mimeType,
            bytes,
            size: bytes.byteLength,
          };
        }
      } catch (err) {
        if (e2eeWorkerVerified) {
          throw err;
        }
        e2eeWorkerDisabled = true;
      }
    }
  }

  const header = raw.subarray(0, ABENC1_HEADER_BYTES);
  const salt = raw.subarray(ABENC1_MAGIC.length, ABENC1_MAGIC.length + SALT_BYTES);
  const iv = raw.subarray(ABENC1_MAGIC.length + SALT_BYTES, ABENC1_HEADER_BYTES);
  const ciphertext = raw.subarray(ABENC1_HEADER_BYTES);

  let decrypted: ArrayBuffer;
  try {
    const key = await deriveAesGcmKey(passphrase, salt, ['decrypt']);
    decrypted = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv,
        additionalData: header,
        tagLength: 128,
      },
      key,
      ciphertext
    );
  } catch {
    throw new Error('Incorrect passphrase or tampered encrypted file');
  }

  return parseAbenc1PlaintextFrame(new Uint8Array(decrypted), fallbackName);
}

/**
 * Decrypts an ABENC1 or ABENC2 AES-256-GCM payload buffer and returns original filename,
 * MIME type, and bytes. Preserves backwards-compatible ABENC1 decryption and zero-copy views.
 */
export async function decryptBufferAesGcm(
  encryptedInput: ArrayBuffer | Uint8Array<ArrayBuffer>,
  passphrase: string,
  fallbackName = 'decrypted-file'
): Promise<DecryptedPayload> {
  if (!passphrase) {
    throw new Error('Passphrase is required to decrypt');
  }
  if (!isWebCryptoAvailable()) {
    throw new Error('Client-side decryption requires HTTPS or localhost');
  }

  const raw =
    encryptedInput instanceof Uint8Array ? encryptedInput : new Uint8Array(encryptedInput);

  if (hasMagicBytes(raw, ABENC2_MAGIC)) {
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(raw);
        controller.close();
      },
    });
    const result = await decryptAbenc2Stream(stream.getReader(), passphrase, {
      fallbackName,
      totalEncryptedBytes: raw.byteLength,
      onChunk(plainChunk) {
        chunks.push(plainChunk);
      },
    });
    const merged = new Uint8Array(result.totalPlainBytes);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return {
      name: result.name,
      mimeType: result.mimeType,
      bytes: merged,
      size: result.totalPlainBytes,
    };
  }

  return decryptAbenc1Buffer(raw, passphrase, fallbackName, false);
}

/**
 * Decrypts a legacy ABENC1 buffer using the E2EE Web Worker when available
 * (falls back to main thread when Worker is unavailable).
 */
export async function decryptAbenc1BufferInWorker(
  encryptedInput: ArrayBuffer | Uint8Array<ArrayBuffer>,
  passphrase: string,
  fallbackName = 'decrypted-file'
): Promise<DecryptedPayload> {
  if (!passphrase) {
    throw new Error('Passphrase is required to decrypt');
  }
  if (!isWebCryptoAvailable()) {
    throw new Error('Client-side decryption requires HTTPS or localhost');
  }
  const raw =
    encryptedInput instanceof Uint8Array ? encryptedInput : new Uint8Array(encryptedInput);
  return decryptAbenc1Buffer(raw, passphrase, fallbackName, true);
}
