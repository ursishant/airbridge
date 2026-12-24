import {
  ABENC2_MAGIC,
  decryptAbenc1BufferInWorker,
  decryptAbenc2Stream,
  decryptBufferAesGcm,
  getSafeBlobDecryptLimitBytes,
  hasMagicBytes,
  isWebCryptoAvailable,
  readResponseWithProgress,
  supportsFileSystemWritableStream,
  type DecryptedPayload,
  type DownloadProgress,
  type FileSystemFileHandleLike,
  type FileSystemWritableFileStreamLike,
} from './e2ee';
import type {
  DecryptAndSaveResult,
  ExecuteEncryptedFileDecryptCallbacks,
  ExecuteEncryptedFileDecryptOptions,
} from '../hooks/useEncryptedFileDecrypt';

interface WindowWithSavePicker {
  showSaveFilePicker?: (options?: {
    suggestedName?: string;
  }) => Promise<FileSystemFileHandleLike>;
}

const WEB_CRYPTO_REQUIRED_ERROR = 'Private decryption requires a secure HTTPS connection.';
const DEFAULT_EMPTY_PASSPHRASE_ERROR = 'Enter the passphrase to unlock this file.';
const DEFAULT_FALLBACK_DECRYPT_ERROR = 'Decryption failed';

class SizeCapExceededError extends Error {
  readonly fileSize: number;
  readonly limitBytes: number;

  constructor(fileSize: number, limitBytes: number) {
    super(formatSizeCapMessage(fileSize, limitBytes));
    this.name = 'SizeCapExceededError';
    this.fileSize = fileSize;
    this.limitBytes = limitBytes;
  }
}

class PickerAbortError extends Error {
  constructor() {
    super('Save picker cancelled');
    this.name = 'PickerAbortError';
  }
}

function getNowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

function formatSizeLabel(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }
  if (bytes >= 1024 * 1024) {
    return `${Math.round(bytes / (1024 * 1024))} MB`;
  }
  if (bytes >= 1024) {
    return `${Math.round(bytes / 1024)} KB`;
  }
  return `${bytes} B`;
}

export function formatSizeCapMessage(fileSize: number, limitBytes: number): string {
  return `This file (${formatSizeLabel(fileSize)}) exceeds the ${formatSizeLabel(limitBytes)} safe in-browser decryption limit on browsers without direct-to-disk saving. Download the raw .abenc file instead or use a Chromium browser.`;
}

function triggerBlobAnchorDownload(
  blob: Blob,
  filename: string,
  revokeAfterMs?: number
): string {
  const blobUrl = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = blobUrl;
  anchor.download = filename;
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);

  if (typeof revokeAfterMs === 'number') {
    setTimeout(() => URL.revokeObjectURL(blobUrl), revokeAfterMs);
  }
  return blobUrl;
}

async function readRemainingStreamWithInitial(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  initialBytes: Uint8Array,
  total: number,
  onProgress?: (progress: DownloadProgress) => void
): Promise<Uint8Array<ArrayBuffer>> {
  const chunks: Uint8Array[] = initialBytes.byteLength > 0 ? [initialBytes] : [];
  let loaded = initialBytes.byteLength;

  if (loaded > 0) {
    onProgress?.({
      loaded,
      total: total || loaded,
      percent: total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : null,
    });
  }

  let lastEmitAt = getNowMs();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value && value.byteLength > 0) {
      chunks.push(value);
      loaded += value.byteLength;
      const now = getNowMs();
      if (now - lastEmitAt >= 100) {
        lastEmitAt = now;
        onProgress?.({
          loaded,
          total: total || loaded,
          percent: total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : null,
        });
      }
    }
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

async function peekMagicBytes(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  minBytes: number
): Promise<{ initialBytes: Uint8Array; eof: boolean }> {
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

  if (chunks.length === 0) {
    return { initialBytes: new Uint8Array(0), eof };
  }
  if (chunks.length === 1) {
    return { initialBytes: chunks[0], eof };
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { initialBytes: merged, eof };
}

export async function runEncryptedFileDecrypt(
  options: ExecuteEncryptedFileDecryptOptions,
  callbacks: ExecuteEncryptedFileDecryptCallbacks,
  abortSymbol: symbol
): Promise<DecryptAndSaveResult> {
  const {
    cacheKey,
    fallbackName,
    fallbackTotalBytes,
    passphrase,
    fetchCiphertext,
    revokeAfterMs,
    safeBlobDecryptLimitBytes,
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

  const canStreamToDisk = supportsFileSystemWritableStream();
  const safeLimit = getSafeBlobDecryptLimitBytes(safeBlobDecryptLimitBytes);

  if (
    !canStreamToDisk &&
    typeof fallbackTotalBytes === 'number' &&
    Number.isFinite(fallbackTotalBytes) &&
    fallbackTotalBytes > safeLimit
  ) {
    const message = formatSizeCapMessage(fallbackTotalBytes, safeLimit);
    callbacks.setSizeCapExceeded?.({ fileSize: fallbackTotalBytes, limitBytes: safeLimit });
    callbacks.setDecryptError(message);
    return {
      status: 'size_cap_exceeded',
      fileSize: fallbackTotalBytes,
      limitBytes: safeLimit,
      error: message,
    };
  }

  callbacks.setSizeCapExceeded?.(null);
  callbacks.setIsDecrypting(true);
  callbacks.setDecryptError('');

  try {
    const startedAt = getNowMs();
    const cached = callbacks.getCache();
    const cachedCipherBytes = cached && cached.key === cacheKey ? cached.bytes : null;

    if (cachedCipherBytes) {
      callbacks.setDecryptStage('decrypting');
      await new Promise((resolve) => setTimeout(resolve, 0));

      const decrypted = hasMagicBytes(cachedCipherBytes, ABENC2_MAGIC)
        ? await decryptBufferAesGcm(cachedCipherBytes, passphrase, fallbackName)
        : await decryptAbenc1BufferInWorker(cachedCipherBytes, passphrase, fallbackName);
      const blob = new Blob([decrypted.bytes], { type: decrypted.mimeType });
      const blobUrl = triggerBlobAnchorDownload(blob, decrypted.name, revokeAfterMs);

      const durationMs = Math.max(1, Math.round(getNowMs() - startedAt));
      const totalBytes = decrypted.size ?? decrypted.bytes.byteLength;
      callbacks.clearPassphrase();
      onSuccess?.({ decrypted, blobUrl, durationMs, totalBytes, savedToDisk: false });

      return {
        status: 'success',
        decrypted,
        blobUrl,
        durationMs,
        totalBytes,
        savedToDisk: false,
      };
    }

    const totalBytes =
      typeof fallbackTotalBytes === 'number' && fallbackTotalBytes > 0 ? fallbackTotalBytes : 0;
    callbacks.setDecryptStage('downloading');
    callbacks.setDecryptProgress({
      loaded: 0,
      total: totalBytes,
      percent: totalBytes > 0 ? 0 : null,
    });

    const response = await fetchCiphertext();
    if (response === abortSymbol || typeof response === 'symbol') {
      return { status: 'aborted' };
    }

    const headerLen = Number(response.headers?.get?.('content-length'));
    const effectiveTotal =
      Number.isFinite(headerLen) && headerLen > 0 ? headerLen : totalBytes;

    if (!canStreamToDisk && effectiveTotal > safeLimit) {
      await response.body?.cancel?.().catch(() => {});
      throw new SizeCapExceededError(effectiveTotal, safeLimit);
    }

    if (response.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader();
      const { initialBytes } = await peekMagicBytes(reader, ABENC2_MAGIC.length);

      if (hasMagicBytes(initialBytes, ABENC2_MAGIC)) {
        let writable: FileSystemWritableFileStreamLike | null = null;
        const blobParts: Uint8Array<ArrayBuffer>[] = [];

        try {
          callbacks.setDecryptStage('decrypting');
          const streamResult = await decryptAbenc2Stream(reader, passphrase, {
            fallbackName,
            initialBytes,
            totalEncryptedBytes: effectiveTotal,
            onProgress: (progress) => {
              callbacks.setDecryptProgress(progress);
            },
            onHeaderVerified: async (meta) => {
              const estimatedPlainSize = meta.size ?? effectiveTotal;
              if (canStreamToDisk) {
                const picker = (window as unknown as WindowWithSavePicker).showSaveFilePicker;
                if (typeof picker === 'function') {
                  try {
                    const fileHandle = await picker({ suggestedName: meta.name });
                    writable = await fileHandle.createWritable();
                    callbacks.setDecryptStage('downloading');
                    return;
                  } catch (pickerErr) {
                    if (pickerErr instanceof Error && pickerErr.name === 'AbortError') {
                      throw new PickerAbortError();
                    }
                    if (estimatedPlainSize > safeLimit) {
                      throw new SizeCapExceededError(estimatedPlainSize, safeLimit);
                    }
                  }
                }
              }

              if (estimatedPlainSize > safeLimit) {
                throw new SizeCapExceededError(estimatedPlainSize, safeLimit);
              }
              callbacks.setDecryptStage('downloading');
            },
            onChunk: async (plainChunk) => {
              if (writable) {
                await writable.write(plainChunk);
              } else {
                blobParts.push(plainChunk);
              }
            },
          });

          const durationMs = Math.max(1, Math.round(getNowMs() - startedAt));
          const decrypted: DecryptedPayload = {
            name: streamResult.name,
            mimeType: streamResult.mimeType,
            bytes: new Uint8Array(0),
            size: streamResult.totalPlainBytes,
          };

          if (writable) {
            const activeWritable = writable as FileSystemWritableFileStreamLike;
            await activeWritable.close();
            writable = null;
            callbacks.clearPassphrase();
            onSuccess?.({
              decrypted,
              blobUrl: '',
              durationMs,
              totalBytes: streamResult.totalPlainBytes,
              savedToDisk: true,
            });
            return {
              status: 'success',
              decrypted,
              blobUrl: '',
              durationMs,
              totalBytes: streamResult.totalPlainBytes,
              savedToDisk: true,
            };
          }

          const blob = new Blob(blobParts, { type: streamResult.mimeType });
          blobParts.length = 0;
          const blobUrl = triggerBlobAnchorDownload(blob, streamResult.name, revokeAfterMs);
          callbacks.clearPassphrase();
          onSuccess?.({
            decrypted,
            blobUrl,
            durationMs,
            totalBytes: streamResult.totalPlainBytes,
            savedToDisk: false,
          });
          return {
            status: 'success',
            decrypted,
            blobUrl,
            durationMs,
            totalBytes: streamResult.totalPlainBytes,
            savedToDisk: false,
          };
        } catch (streamErr) {
          if (writable) {
            const activeWritable = writable as FileSystemWritableFileStreamLike;
            await activeWritable.abort?.().catch(() => {});
            writable = null;
          }
          throw streamErr;
        }
      }

      const cipherBytes = await readRemainingStreamWithInitial(
        reader,
        initialBytes,
        effectiveTotal,
        (progress) => {
          callbacks.setDecryptProgress(progress);
        }
      );
      if (!canStreamToDisk && cipherBytes.byteLength > safeLimit) {
        throw new SizeCapExceededError(cipherBytes.byteLength, safeLimit);
      }
      callbacks.setCache({ key: cacheKey, bytes: cipherBytes });
      callbacks.setDecryptStage('decrypting');
      await new Promise((resolve) => setTimeout(resolve, 0));

      const decrypted = await decryptAbenc1BufferInWorker(cipherBytes, passphrase, fallbackName);
      const blob = new Blob([decrypted.bytes], { type: decrypted.mimeType });
      const blobUrl = triggerBlobAnchorDownload(blob, decrypted.name, revokeAfterMs);

      const durationMs = Math.max(1, Math.round(getNowMs() - startedAt));
      const decryptedBytesLen = decrypted.size ?? decrypted.bytes.byteLength;
      callbacks.clearPassphrase();
      onSuccess?.({
        decrypted,
        blobUrl,
        durationMs,
        totalBytes: decryptedBytesLen,
        savedToDisk: false,
      });

      return {
        status: 'success',
        decrypted,
        blobUrl,
        durationMs,
        totalBytes: decryptedBytesLen,
        savedToDisk: false,
      };
    }

    const cipherBytes = await readResponseWithProgress(response, fallbackTotalBytes, (progress) => {
      callbacks.setDecryptProgress(progress);
    });
    if (!canStreamToDisk && cipherBytes.byteLength > safeLimit) {
      throw new SizeCapExceededError(cipherBytes.byteLength, safeLimit);
    }
    if (!hasMagicBytes(cipherBytes, ABENC2_MAGIC)) {
      callbacks.setCache({ key: cacheKey, bytes: cipherBytes });
    }

    callbacks.setDecryptStage('decrypting');
    await new Promise((resolve) => setTimeout(resolve, 0));

    const decrypted = hasMagicBytes(cipherBytes, ABENC2_MAGIC)
      ? await decryptBufferAesGcm(cipherBytes, passphrase, fallbackName)
      : await decryptAbenc1BufferInWorker(cipherBytes, passphrase, fallbackName);
    const blob = new Blob([decrypted.bytes], { type: decrypted.mimeType });
    const blobUrl = triggerBlobAnchorDownload(blob, decrypted.name, revokeAfterMs);

    const durationMs = Math.max(1, Math.round(getNowMs() - startedAt));
    const decryptedBytesLen = decrypted.size ?? decrypted.bytes.byteLength;
    callbacks.clearPassphrase();
    onSuccess?.({
      decrypted,
      blobUrl,
      durationMs,
      totalBytes: decryptedBytesLen,
      savedToDisk: false,
    });

    return {
      status: 'success',
      decrypted,
      blobUrl,
      durationMs,
      totalBytes: decryptedBytesLen,
      savedToDisk: false,
    };
  } catch (err) {
    if (err instanceof PickerAbortError) {
      return { status: 'aborted' };
    }
    if (err instanceof SizeCapExceededError) {
      callbacks.setSizeCapExceeded?.({
        fileSize: err.fileSize,
        limitBytes: err.limitBytes,
      });
      callbacks.setDecryptError(err.message);
      return {
        status: 'size_cap_exceeded',
        fileSize: err.fileSize,
        limitBytes: err.limitBytes,
        error: err.message,
      };
    }
    const message =
      err instanceof Error && err.message ? err.message : fallbackDecryptError;
    callbacks.setDecryptError(message);
    return { status: 'error', error: message };
  } finally {
    callbacks.setIsDecrypting(false);
    callbacks.setDecryptStage('idle');
  }
}
