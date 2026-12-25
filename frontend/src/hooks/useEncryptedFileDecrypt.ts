import { useCallback, useEffect, useRef, useState } from 'react';
import {
  buildHttpsSwitchUrl,
  decryptBufferAesGcm,
  detectAbencFormat,
  isWebCryptoAvailable,
  openAbenc2DecryptStream,
  readResponseWithProgress,
  readStreamWithProgress,
  type DecryptedPayload,
  type DownloadProgress,
} from '../utils/e2ee';

export type DecryptStage = 'idle' | 'downloading' | 'decrypting';
export type DecryptDeliveryMode = 'direct_disk' | 'service_worker' | 'blob';

export interface DecryptCacheEntry {
  key: string;
  bytes: Uint8Array<ArrayBuffer>;
  format?: 'ABENC1' | 'ABENC2';
  opfsFileName?: string;
  totalBytes?: number;
  getBlob?: () => Promise<Blob>;
  cleanup?: () => Promise<void>;
}

export interface DecryptAndSaveSuccess {
  decrypted: DecryptedPayload;
  blobUrl: string;
  durationMs: number;
  totalBytes: number;
  deliveryMode: DecryptDeliveryMode;
}

export const DECRYPT_FETCH_ABORT = Symbol('DECRYPT_FETCH_ABORT');
export type DecryptFetchResult = Response | typeof DECRYPT_FETCH_ABORT;

export const ABENC2_MEMORY_CACHE_MAX_BYTES = 64 * 1024 * 1024; // 64 MiB safe in-memory fallback cap
export const ABENC2_STORAGE_FALLBACK_WARNING =
  'Browser storage is unavailable or too small to cache this file locally. Streaming directly — if the passphrase is wrong, you may need a new share link.';

export interface DecryptAndSaveOptions {
  cacheKey: string;
  fallbackName: string;
  fallbackTotalBytes?: number;
  passphrase?: string;
  fetchCiphertext: () => Promise<DecryptFetchResult>;
  revokeAfterMs?: number;
  cacheAbenc2Ciphertext?: boolean;
  maxMemoryCacheBytes?: number;
  onSuccess?: (result: DecryptAndSaveSuccess) => void;
  emptyPassphraseError?: string;
  fallbackDecryptError?: string;
}

export type DecryptAndSaveResult =
  | {
      status: 'success';
      decrypted: DecryptedPayload;
      blobUrl: string;
      durationMs: number;
      totalBytes: number;
      deliveryMode: DecryptDeliveryMode;
    }
  | { status: 'aborted' }
  | { status: 'error'; error: string };

export interface ExecuteEncryptedFileDecryptCallbacks {
  getCache: () => DecryptCacheEntry | null;
  setCache: (entry: DecryptCacheEntry | null) => void;
  setIsDecrypting: (value: boolean) => void;
  setDecryptStage: (stage: DecryptStage) => void;
  setDecryptProgress: (progress: DownloadProgress | null) => void;
  setDecryptError: (error: string) => void;
  setStorageWarning?: (warning: string) => void;
  clearPassphrase: () => void;
}

export interface ExecuteEncryptedFileDecryptOptions extends DecryptAndSaveOptions {
  passphrase: string;
}

const WEB_CRYPTO_REQUIRED_ERROR = 'Private decryption requires a secure HTTPS connection.';
const DEFAULT_EMPTY_PASSPHRASE_ERROR = 'Enter the passphrase to unlock this file.';
const DEFAULT_FALLBACK_DECRYPT_ERROR = 'Decryption failed';

function isAbortError(err: unknown): boolean {
  return Boolean(
    err &&
      typeof err === 'object' &&
      'name' in err &&
      (err as { name?: string }).name === 'AbortError'
  );
}

function getNowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

function triggerBlobAnchorDownload(
  bytes: Uint8Array<ArrayBuffer> | Uint8Array<ArrayBuffer>[],
  name: string,
  mimeType: string,
  revokeAfterMs?: number
): string {
  const parts = Array.isArray(bytes) ? bytes : [bytes];
  const blob = new Blob(parts, { type: mimeType });
  const blobUrl = URL.createObjectURL(blob);

  const anchor = document.createElement('a');
  anchor.href = blobUrl;
  anchor.download = name;
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);

  if (typeof revokeAfterMs === 'number') {
    setTimeout(() => URL.revokeObjectURL(blobUrl), revokeAfterMs);
  }
  return blobUrl;
}

async function peekStreamMagicPrefix(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  minBytes = 6
): Promise<{ prefix: Uint8Array<ArrayBuffer>; eof: boolean }> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  let eof = false;

  while (total < minBytes) {
    const { done, value } = await reader.read();
    if (done) {
      eof = true;
      break;
    }
    if (value && value.byteLength > 0) {
      chunks.push(value);
      total += value.byteLength;
    }
  }

  const prefix = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    prefix.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { prefix, eof };
}

function hasInactiveUserActivation(): boolean {
  if (typeof navigator === 'undefined') return false;
  const activation = (
    navigator as Navigator & { userActivation?: { isActive?: boolean } }
  ).userActivation;
  return activation?.isActive === false;
}

function getShowSaveFilePicker():
  | ((options?: { suggestedName?: string }) => Promise<FileSystemFileHandle>)
  | null {
  if (
    typeof window !== 'undefined' &&
    typeof (window as unknown as { showSaveFilePicker?: unknown }).showSaveFilePicker === 'function'
  ) {
    return (
      window as unknown as {
        showSaveFilePicker: (options?: { suggestedName?: string }) => Promise<FileSystemFileHandle>;
      }
    ).showSaveFilePicker.bind(window);
  }
  return null;
}

const STREAM_READ_CHUNK_BYTES = 1024 * 1024; // 1 MiB chunk slices when reopening cached blobs/buffers
const PROGRESS_THROTTLE_MS = 100;

function disposeCacheEntry(entry: DecryptCacheEntry | null | undefined): void {
  if (!entry?.cleanup) return;
  void entry.cleanup().catch(() => {});
}

async function disposeCacheEntryAsync(entry: DecryptCacheEntry | null | undefined): Promise<void> {
  if (!entry?.cleanup) return;
  try {
    await entry.cleanup();
  } catch {
    // Ignore cleanup errors on already-removed OPFS files
  }
}

function createReadableStreamFromBlob(blob: Blob): ReadableStream<Uint8Array> {
  if (typeof blob.stream === 'function') {
    return blob.stream() as ReadableStream<Uint8Array>;
  }
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (offset >= blob.size) {
        controller.close();
        return;
      }
      const end = Math.min(blob.size, offset + STREAM_READ_CHUNK_BYTES);
      const buf = await blob.slice(offset, end).arrayBuffer();
      offset = end;
      controller.enqueue(new Uint8Array(buf));
    },
  });
}

function createReadableStreamFromBytes(bytes: Uint8Array): ReadableStream<Uint8Array> {
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.byteLength) {
        controller.close();
        return;
      }
      const end = Math.min(bytes.byteLength, offset + STREAM_READ_CHUNK_BYTES);
      controller.enqueue(bytes.subarray(offset, end));
      offset = end;
    },
  });
}

function createCombinedStreamReader(
  bufferedChunks: Uint8Array[],
  tailReader: ReadableStreamDefaultReader<Uint8Array>,
  tailEof: boolean
): ReadableStreamDefaultReader<Uint8Array> {
  let idx = 0;
  const combined = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (idx < bufferedChunks.length) {
        controller.enqueue(bufferedChunks[idx++]);
        return;
      }
      if (tailEof) {
        controller.close();
        return;
      }
      const { done, value } = await tailReader.read();
      if (done) {
        controller.close();
        return;
      }
      if (value && value.byteLength > 0) {
        controller.enqueue(value);
      }
    },
    async cancel(reason) {
      if (!tailEof) {
        await tailReader.cancel(reason).catch(() => {});
      }
    },
  });
  return combined.getReader();
}

function toExactArrayBuffer(chunk: Uint8Array): ArrayBuffer {
  if (
    chunk.buffer instanceof ArrayBuffer &&
    chunk.byteOffset === 0 &&
    chunk.byteLength === chunk.buffer.byteLength
  ) {
    return chunk.buffer;
  }
  const copy = new Uint8Array(chunk.byteLength);
  copy.set(chunk);
  return copy.buffer;
}

async function openCachedAbenc2Stream(
  entry: DecryptCacheEntry
): Promise<{ reader: ReadableStreamDefaultReader<Uint8Array>; totalBytes: number }> {
  if (entry.getBlob) {
    const blob = await entry.getBlob();
    const totalBytes = blob.size || entry.totalBytes || 0;
    return {
      reader: createReadableStreamFromBlob(blob).getReader(),
      totalBytes,
    };
  }
  return {
    reader: createReadableStreamFromBytes(entry.bytes).getReader(),
    totalBytes: entry.totalBytes ?? entry.bytes.byteLength,
  };
}

async function persistAbenc2StreamToOpfs(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  prefix: Uint8Array<ArrayBuffer>,
  eof: boolean,
  resolvedTotal: number,
  cacheKey: string,
  onProgress?: (progress: DownloadProgress) => void
): Promise<DecryptCacheEntry | null> {
  const { canStageDownloadInOpfs, openOpfsStagingWriter } = await import('../utils/opfsStaging');
  const probeSize = resolvedTotal > 0 ? resolvedTotal : Math.max(1, prefix.byteLength);
  const canStage = await canStageDownloadInOpfs(probeSize);
  if (!canStage) {
    return null;
  }

  let writer: Awaited<ReturnType<typeof openOpfsStagingWriter>> | null = null;
  try {
    writer = await openOpfsStagingWriter({ keepExistingData: false });
  } catch {
    return null;
  }

  let offset = 0;
  const total = Number.isFinite(resolvedTotal) && resolvedTotal > 0 ? resolvedTotal : 0;
  let lastEmitAt = getNowMs();
  let lastPercent: number | null = total > 0 ? Math.min(100, Math.round((prefix.byteLength / total) * 100)) : null;

  const emitProgress = (force = false) => {
    if (!onProgress) return;
    const now = getNowMs();
    const effectiveTotal = force ? total || offset : total;
    const percent =
      effectiveTotal > 0 ? Math.min(100, Math.round((offset / effectiveTotal) * 100)) : null;
    if (force) {
      lastEmitAt = now;
      lastPercent = percent;
      onProgress({ loaded: offset, total: effectiveTotal, percent: effectiveTotal > 0 ? 100 : null });
      return;
    }
    if (now - lastEmitAt < PROGRESS_THROTTLE_MS) return;
    if (percent === null || lastPercent === null || percent !== lastPercent) {
      lastEmitAt = now;
      lastPercent = percent;
      onProgress({ loaded: offset, total, percent });
    }
  };

  try {
    if (prefix.byteLength > 0) {
      await writer.write(offset, toExactArrayBuffer(prefix));
      offset += prefix.byteLength;
      onProgress?.({ loaded: offset, total, percent: lastPercent });
    }

    if (!eof) {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          await writer.write(offset, toExactArrayBuffer(value));
          offset += value.byteLength;
          emitProgress(false);
        }
      }
    }

    await writer.close();
    emitProgress(true);

    const activeWriter = writer;
    return {
      key: cacheKey,
      bytes: new Uint8Array(0),
      format: 'ABENC2',
      opfsFileName: activeWriter.fileName,
      totalBytes: offset,
      getBlob: () => activeWriter.getFile(),
      cleanup: () => activeWriter.deleteFile(),
    };
  } catch (err) {
    await reader.cancel().catch(() => {});
    if (writer) {
      await writer.deleteFile().catch(() => {});
    }
    throw err;
  }
}

async function readStreamWithMemoryCap(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  prefix: Uint8Array<ArrayBuffer>,
  eof: boolean,
  resolvedTotal: number,
  maxBytes: number,
  onProgress?: (progress: DownloadProgress) => void
): Promise<
  | { exceeded: false; bytes: Uint8Array<ArrayBuffer> }
  | { exceeded: true; bufferedChunks: Uint8Array[]; eof: boolean }
> {
  const chunks: Uint8Array[] = prefix.byteLength > 0 ? [prefix] : [];
  let loaded = prefix.byteLength;
  const total = Number.isFinite(resolvedTotal) && resolvedTotal > 0 ? resolvedTotal : 0;

  if (loaded > maxBytes) {
    return { exceeded: true, bufferedChunks: chunks, eof };
  }

  let lastEmitAt = getNowMs();
  let lastPercent: number | null = total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : null;
  onProgress?.({ loaded, total, percent: lastPercent });

  if (!eof) {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        eof = true;
        break;
      }
      if (value && value.byteLength > 0) {
        chunks.push(value);
        loaded += value.byteLength;
        if (loaded > maxBytes) {
          return { exceeded: true, bufferedChunks: chunks, eof: false };
        }
        if (onProgress) {
          const now = getNowMs();
          const percent = total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : null;
          if (
            now - lastEmitAt >= PROGRESS_THROTTLE_MS &&
            (percent === null || lastPercent === null || percent !== lastPercent)
          ) {
            lastEmitAt = now;
            lastPercent = percent;
            onProgress({ loaded, total, percent });
          }
        }
      }
    }
  }

  const merged = new Uint8Array(loaded);
  let writeOffset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, writeOffset);
    writeOffset += chunk.byteLength;
  }
  const finalTotal = total || loaded;
  onProgress?.({ loaded, total: finalTotal, percent: finalTotal > 0 ? 100 : null });
  return { exceeded: false, bytes: merged };
}

async function deliverOpenedAbenc2Stream(
  opened: Awaited<ReturnType<typeof openAbenc2DecryptStream>>,
  startedAt: number,
  revokeAfterMs: number | undefined,
  callbacks: ExecuteEncryptedFileDecryptCallbacks,
  onSuccess?: (result: DecryptAndSaveSuccess) => void
): Promise<DecryptAndSaveResult> {
  const saveFilePicker = hasInactiveUserActivation() ? null : getShowSaveFilePicker();
  if (saveFilePicker) {
    let fileHandle: FileSystemFileHandle | null = null;
    try {
      fileHandle = await saveFilePicker({ suggestedName: opened.name });
    } catch (pickerErr) {
      if (isAbortError(pickerErr)) {
        await opened.cancel().catch(() => {});
        return { status: 'aborted' };
      }
      console.warn(
        'Save file picker unavailable, falling back to streaming delivery:',
        pickerErr
      );
    }

    if (fileHandle) {
      const writable = await fileHandle.createWritable();
      const plainReader = opened.plaintextStream.getReader();
      let writtenBytes = 0;
      try {
        while (true) {
          const { done, value } = await plainReader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            await writable.write(value);
            writtenBytes += value.byteLength;
          }
        }
        await writable.close();
      } catch (streamErr) {
        await plainReader.cancel().catch(() => {});
        await opened.cancel().catch(() => {});
        try {
          await writable.abort?.();
        } catch {}
        throw streamErr;
      }

      const decrypted: DecryptedPayload = {
        name: opened.name,
        mimeType: opened.mimeType,
        bytes: new Uint8Array(0),
      };
      const durationMs = Math.max(1, Math.round(getNowMs() - startedAt));
      callbacks.clearPassphrase();
      onSuccess?.({
        decrypted,
        blobUrl: '',
        durationMs,
        totalBytes: writtenBytes,
        deliveryMode: 'direct_disk',
      });
      return {
        status: 'success',
        decrypted,
        blobUrl: '',
        durationMs,
        totalBytes: writtenBytes,
        deliveryMode: 'direct_disk',
      };
    }
  }

  const { streamReadableViaServiceWorker } = await import('../utils/download');
  const swResult = await streamReadableViaServiceWorker(
    opened.plaintextStream,
    opened.name,
    opened.mimeType,
    opened.expectedPlaintextSize
  );
  if (swResult.ok) {
    const decrypted: DecryptedPayload = {
      name: opened.name,
      mimeType: opened.mimeType,
      bytes: new Uint8Array(0),
    };
    const durationMs = Math.max(1, Math.round(getNowMs() - startedAt));
    callbacks.clearPassphrase();
    onSuccess?.({
      decrypted,
      blobUrl: '',
      durationMs,
      totalBytes: swResult.bytesWritten,
      deliveryMode: 'service_worker',
    });
    return {
      status: 'success',
      decrypted,
      blobUrl: '',
      durationMs,
      totalBytes: swResult.bytesWritten,
      deliveryMode: 'service_worker',
    };
  }

  // Fallback when neither File System Access API nor Service Worker is active
  const plainReader = opened.plaintextStream.getReader();
  const plainChunks: Uint8Array<ArrayBuffer>[] = [];
  let totalPlainBytes = 0;
  try {
    while (true) {
      const { done, value } = await plainReader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        plainChunks.push(value);
        totalPlainBytes += value.byteLength;
      }
    }
  } catch (streamErr) {
    await plainReader.cancel().catch(() => {});
    await opened.cancel().catch(() => {});
    throw streamErr;
  }

  const mergedPlain =
    plainChunks.length === 1
      ? plainChunks[0]
      : (() => {
          const out = new Uint8Array(totalPlainBytes);
          let offset = 0;
          for (const chunk of plainChunks) {
            out.set(chunk, offset);
            offset += chunk.byteLength;
          }
          return out;
        })();

  const decrypted: DecryptedPayload = {
    name: opened.name,
    mimeType: opened.mimeType,
    bytes: mergedPlain,
  };
  const blobUrl = triggerBlobAnchorDownload(
    plainChunks,
    opened.name,
    opened.mimeType,
    revokeAfterMs
  );
  const durationMs = Math.max(1, Math.round(getNowMs() - startedAt));
  callbacks.clearPassphrase();
  onSuccess?.({
    decrypted,
    blobUrl,
    durationMs,
    totalBytes: totalPlainBytes,
    deliveryMode: 'blob',
  });
  return {
    status: 'success',
    decrypted,
    blobUrl,
    durationMs,
    totalBytes: totalPlainBytes,
    deliveryMode: 'blob',
  };
}

export async function executeEncryptedFileDecrypt(
  options: ExecuteEncryptedFileDecryptOptions,
  callbacks: ExecuteEncryptedFileDecryptCallbacks
): Promise<DecryptAndSaveResult> {
  const {
    cacheKey,
    fallbackName,
    fallbackTotalBytes,
    passphrase,
    fetchCiphertext,
    revokeAfterMs,
    cacheAbenc2Ciphertext = false,
    maxMemoryCacheBytes = ABENC2_MEMORY_CACHE_MAX_BYTES,
    onSuccess,
    emptyPassphraseError = DEFAULT_EMPTY_PASSPHRASE_ERROR,
    fallbackDecryptError = DEFAULT_FALLBACK_DECRYPT_ERROR,
  } = options;

  if (!isWebCryptoAvailable()) {
    callbacks.setDecryptError(WEB_CRYPTO_REQUIRED_ERROR);
    return { status: 'error', error: WEB_CRYPTO_REQUIRED_ERROR };
  }
  if (!passphrase) {
    callbacks.setDecryptError(emptyPassphraseError);
    return { status: 'error', error: emptyPassphraseError };
  }

  callbacks.setIsDecrypting(true);
  callbacks.setDecryptError('');
  callbacks.setStorageWarning?.('');

  try {
    const startedAt = getNowMs();
    const existingCache = callbacks.getCache();
    let activeCache = existingCache && existingCache.key === cacheKey ? existingCache : null;

    // Clean up stale cache for a different key before starting a new fetch
    if (existingCache && existingCache.key !== cacheKey) {
      callbacks.setCache(null);
      await disposeCacheEntryAsync(existingCache);
    }

    // Fast path: retry from cached ABENC2 payload (OPFS file or in-memory buffer) without re-fetching
    if (activeCache && activeCache.format === 'ABENC2') {
      callbacks.setDecryptStage('decrypting');
      const { reader, totalBytes } = await openCachedAbenc2Stream(activeCache);
      const opened = await openAbenc2DecryptStream(
        reader,
        new Uint8Array(0),
        passphrase,
        fallbackName,
        totalBytes,
        (progress) => {
          callbacks.setDecryptProgress(progress);
        }
      );
      const result = await deliverOpenedAbenc2Stream(
        opened,
        startedAt,
        revokeAfterMs,
        callbacks,
        onSuccess
      );
      if (result.status === 'success') {
        callbacks.setCache(null);
        await disposeCacheEntryAsync(activeCache);
      }
      return result;
    }

    let cipherBytes = activeCache ? activeCache.bytes : null;

    if (!cipherBytes) {
      const totalBytes =
        typeof fallbackTotalBytes === 'number' && fallbackTotalBytes > 0 ? fallbackTotalBytes : 0;
      callbacks.setDecryptStage('downloading');
      callbacks.setDecryptProgress({
        loaded: 0,
        total: totalBytes,
        percent: totalBytes > 0 ? 0 : null,
      });

      const response = await fetchCiphertext();
      if (response === DECRYPT_FETCH_ABORT) {
        return { status: 'aborted' };
      }

      const headerLen = Number(response.headers.get('content-length'));
      const resolvedTotal =
        Number.isFinite(headerLen) && headerLen > 0
          ? headerLen
          : totalBytes;

      if (response.body && typeof response.body.getReader === 'function') {
        const reader = response.body.getReader();
        const { prefix, eof } = await peekStreamMagicPrefix(reader, 6);
        const format = detectAbencFormat(prefix);

        if (format === 'ABENC2') {
          let decryptReader: ReadableStreamDefaultReader<Uint8Array> = reader;
          let decryptInitialBytes: Uint8Array = prefix;
          let decryptTotal = resolvedTotal;
          let cachedEntry: DecryptCacheEntry | null = null;

          if (cacheAbenc2Ciphertext) {
            // 1. Prefer OPFS temporary file so large files stay off the JS heap
            cachedEntry = await persistAbenc2StreamToOpfs(
              reader,
              prefix,
              eof,
              resolvedTotal,
              cacheKey,
              (progress) => {
                callbacks.setDecryptProgress(progress);
              }
            );

            // 2. Fall back to bounded in-memory Uint8Array when OPFS is unavailable
            if (!cachedEntry) {
              if (resolvedTotal > 0 && resolvedTotal > maxMemoryCacheBytes) {
                callbacks.setStorageWarning?.(ABENC2_STORAGE_FALLBACK_WARNING);
              } else {
                const memResult = await readStreamWithMemoryCap(
                  reader,
                  prefix,
                  eof,
                  resolvedTotal,
                  maxMemoryCacheBytes,
                  (progress) => {
                    callbacks.setDecryptProgress(progress);
                  }
                );
                if (memResult.exceeded) {
                  callbacks.setStorageWarning?.(ABENC2_STORAGE_FALLBACK_WARNING);
                  decryptReader = createCombinedStreamReader(
                    memResult.bufferedChunks,
                    reader,
                    memResult.eof
                  );
                  decryptInitialBytes = new Uint8Array(0);
                } else {
                  cachedEntry = {
                    key: cacheKey,
                    bytes: memResult.bytes,
                    format: 'ABENC2',
                    totalBytes: memResult.bytes.byteLength,
                  };
                }
              }
            }

            if (cachedEntry) {
              callbacks.setCache(cachedEntry);
              activeCache = cachedEntry;
              const reopened = await openCachedAbenc2Stream(cachedEntry);
              decryptReader = reopened.reader;
              decryptInitialBytes = new Uint8Array(0);
              decryptTotal = reopened.totalBytes;
            }
          }

          callbacks.setDecryptStage('decrypting');
          const opened = await openAbenc2DecryptStream(
            decryptReader,
            decryptInitialBytes,
            passphrase,
            fallbackName,
            decryptTotal,
            (progress) => {
              callbacks.setDecryptProgress(progress);
            }
          );

          const result = await deliverOpenedAbenc2Stream(
            opened,
            startedAt,
            revokeAfterMs,
            callbacks,
            onSuccess
          );
          if (result.status === 'success' && cachedEntry) {
            callbacks.setCache(null);
            await disposeCacheEntryAsync(cachedEntry);
          }
          return result;
        }

        // Legacy ABENC1 (or unknown format): collect full buffer and cache for passphrase retry
        if (eof) {
          cipherBytes = prefix;
          const finalTotal = resolvedTotal || prefix.byteLength;
          callbacks.setDecryptProgress({
            loaded: prefix.byteLength,
            total: finalTotal,
            percent: finalTotal > 0 ? 100 : null,
          });
        } else {
          cipherBytes = await readStreamWithProgress(
            reader,
            resolvedTotal,
            [prefix],
            (progress) => {
              callbacks.setDecryptProgress(progress);
            }
          );
        }
        activeCache = { key: cacheKey, bytes: cipherBytes, format: 'ABENC1', totalBytes: cipherBytes.byteLength };
        callbacks.setCache(activeCache);
      } else {
        cipherBytes = await readResponseWithProgress(response, fallbackTotalBytes, (progress) => {
          callbacks.setDecryptProgress(progress);
        });
        const detected = detectAbencFormat(cipherBytes);
        if (detected !== 'ABENC2') {
          activeCache = { key: cacheKey, bytes: cipherBytes, format: 'ABENC1', totalBytes: cipherBytes.byteLength };
          callbacks.setCache(activeCache);
        } else if (cacheAbenc2Ciphertext) {
          if (cipherBytes.byteLength <= maxMemoryCacheBytes) {
            activeCache = { key: cacheKey, bytes: cipherBytes, format: 'ABENC2', totalBytes: cipherBytes.byteLength };
            callbacks.setCache(activeCache);
          } else {
            callbacks.setStorageWarning?.(ABENC2_STORAGE_FALLBACK_WARNING);
          }
        }
      }
    }

    callbacks.setDecryptStage('decrypting');
    await new Promise((resolve) => setTimeout(resolve, 0));

    const decrypted = await decryptBufferAesGcm(cipherBytes, passphrase, fallbackName);
    const blobUrl = triggerBlobAnchorDownload(
      decrypted.bytes,
      decrypted.name,
      decrypted.mimeType,
      revokeAfterMs
    );

    const durationMs = Math.max(1, Math.round(getNowMs() - startedAt));
    const totalBytes = decrypted.bytes.byteLength;
    if (cacheAbenc2Ciphertext && activeCache) {
      callbacks.setCache(null);
      await disposeCacheEntryAsync(activeCache);
    }
    callbacks.clearPassphrase();
    onSuccess?.({
      decrypted,
      blobUrl,
      durationMs,
      totalBytes,
      deliveryMode: 'blob',
    });

    return {
      status: 'success',
      decrypted,
      blobUrl,
      durationMs,
      totalBytes,
      deliveryMode: 'blob',
    };
  } catch (err) {
    const message =
      err instanceof Error && err.message ? err.message : fallbackDecryptError;
    callbacks.setDecryptError(message);
    return { status: 'error', error: message };
  } finally {
    callbacks.setIsDecrypting(false);
    callbacks.setDecryptStage('idle');
  }
}

export interface UseEncryptedFileDecryptOptions {
  httpsPort?: number | null;
  resetKey?: string | null;
}

export interface UseEncryptedFileDecryptResult {
  passphrase: string;
  setPassphrase: (value: string) => void;
  isDecrypting: boolean;
  decryptStage: DecryptStage;
  decryptProgress: DownloadProgress | null;
  decryptError: string;
  setDecryptError: (value: string) => void;
  storageWarning: string;
  setStorageWarning: (value: string) => void;
  webCryptoReady: boolean;
  httpsSwitchUrl: string | null;
  hasCachedCiphertext: (cacheKey: string) => boolean;
  clearCache: () => void;
  reset: () => void;
  decryptAndSave: (options: DecryptAndSaveOptions) => Promise<DecryptAndSaveResult>;
}

export function useEncryptedFileDecrypt({
  httpsPort,
  resetKey,
}: UseEncryptedFileDecryptOptions = {}): UseEncryptedFileDecryptResult {
  const [passphrase, setPassphraseState] = useState('');
  const [isDecrypting, setIsDecrypting] = useState(false);
  const [decryptStage, setDecryptStage] = useState<DecryptStage>('idle');
  const [decryptProgress, setDecryptProgress] = useState<DownloadProgress | null>(null);
  const [decryptError, setDecryptError] = useState('');
  const [storageWarning, setStorageWarning] = useState('');
  const [prevResetKey, setPrevResetKey] = useState(resetKey);

  const cacheRef = useRef<DecryptCacheEntry | null>(null);
  const passphraseRef = useRef('');

  if (resetKey !== prevResetKey) {
    setPrevResetKey(resetKey);
    setPassphraseState('');
    setIsDecrypting(false);
    setDecryptStage('idle');
    setDecryptProgress(null);
    setDecryptError('');
    setStorageWarning('');
  }

  useEffect(() => {
    const prev = cacheRef.current;
    cacheRef.current = null;
    passphraseRef.current = '';
    disposeCacheEntry(prev);

    return () => {
      const current = cacheRef.current;
      cacheRef.current = null;
      disposeCacheEntry(current);
    };
  }, [resetKey]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleUnload = () => {
      const current = cacheRef.current;
      cacheRef.current = null;
      disposeCacheEntry(current);
    };
    window.addEventListener('pagehide', handleUnload);
    window.addEventListener('beforeunload', handleUnload);
    return () => {
      window.removeEventListener('pagehide', handleUnload);
      window.removeEventListener('beforeunload', handleUnload);
    };
  }, []);

  const setPassphrase = useCallback((value: string) => {
    passphraseRef.current = value;
    setPassphraseState(value);
  }, []);

  const clearCache = useCallback(() => {
    const prev = cacheRef.current;
    cacheRef.current = null;
    disposeCacheEntry(prev);
  }, []);

  const hasCachedCiphertext = useCallback((cacheKey: string) => {
    return Boolean(cacheRef.current && cacheRef.current.key === cacheKey);
  }, []);

  const reset = useCallback(() => {
    const prev = cacheRef.current;
    cacheRef.current = null;
    disposeCacheEntry(prev);
    passphraseRef.current = '';
    setPassphraseState('');
    setIsDecrypting(false);
    setDecryptStage('idle');
    setDecryptProgress(null);
    setDecryptError('');
    setStorageWarning('');
  }, []);

  const decryptAndSave = useCallback((options: DecryptAndSaveOptions) => {
    const activePassphrase =
      options.passphrase !== undefined ? options.passphrase : passphraseRef.current;

    return executeEncryptedFileDecrypt(
      {
        ...options,
        passphrase: activePassphrase,
      },
      {
        getCache: () => cacheRef.current,
        setCache: (entry) => {
          const prev = cacheRef.current;
          if (prev && prev !== entry && prev.opfsFileName !== entry?.opfsFileName) {
            disposeCacheEntry(prev);
          }
          cacheRef.current = entry;
        },
        setIsDecrypting,
        setDecryptStage,
        setDecryptProgress,
        setDecryptError,
        setStorageWarning,
        clearPassphrase: () => {
          passphraseRef.current = '';
          setPassphraseState('');
        },
      }
    );
  }, []);

  const webCryptoReady = isWebCryptoAvailable();
  const httpsSwitchUrl = buildHttpsSwitchUrl(httpsPort);

  return {
    passphrase,
    setPassphrase,
    isDecrypting,
    decryptStage,
    decryptProgress,
    decryptError,
    setDecryptError,
    storageWarning,
    setStorageWarning,
    webCryptoReady,
    httpsSwitchUrl,
    hasCachedCiphertext,
    clearCache,
    reset,
    decryptAndSave,
  };
}
