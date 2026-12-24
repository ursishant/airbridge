import { useCallback, useEffect, useRef, useState } from 'react';
import {
  buildHttpsSwitchUrl,
  decryptBufferAesGcm,
  detectAbencFormat,
  getSafeBlobDecryptLimitBytes,
  isWebCryptoAvailable,
  openAbenc2DecryptStream,
  readResponseWithProgress,
  readStreamWithProgress,
  supportsStreamingDecrypt,
  type DecryptedPayload,
  type DownloadProgress,
} from '../utils/e2ee';

export type DecryptStage = 'idle' | 'downloading' | 'decrypting';
export type DecryptDeliveryMode = 'direct_disk' | 'service_worker' | 'blob';

export interface DecryptSizeCapInfo {
  fileSize: number;
  limitBytes: number;
}

export interface DecryptCacheEntry {
  key: string;
  bytes: Uint8Array<ArrayBuffer>;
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

export interface DecryptAndSaveOptions {
  cacheKey: string;
  fallbackName: string;
  fallbackTotalBytes?: number;
  passphrase?: string;
  fetchCiphertext: () => Promise<DecryptFetchResult>;
  revokeAfterMs?: number;
  safeBlobDecryptLimitBytes?: number;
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
  | { status: 'size_cap_exceeded'; fileSize: number; limitBytes: number; error: string }
  | { status: 'error'; error: string };

export interface ExecuteEncryptedFileDecryptCallbacks {
  getCache: () => DecryptCacheEntry | null;
  setCache: (entry: DecryptCacheEntry | null) => void;
  setIsDecrypting: (value: boolean) => void;
  setDecryptStage: (stage: DecryptStage) => void;
  setDecryptProgress: (progress: DownloadProgress | null) => void;
  setDecryptError: (error: string) => void;
  setSizeCapExceeded?: (info: DecryptSizeCapInfo | null) => void;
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
    safeBlobDecryptLimitBytes: safeLimitOverride,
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

  const safeBlobLimit = getSafeBlobDecryptLimitBytes(safeLimitOverride);
  const canStreamDecrypt = supportsStreamingDecrypt();
  const buildSizeCapError = (fileSize: number): string =>
    `This file (${Math.round(fileSize / (1024 * 1024))} MiB) exceeds the ${Math.round(safeBlobLimit / (1024 * 1024))} MiB safe in-browser decryption limit on this browser. Download the raw .abenc file instead.`;

  callbacks.setSizeCapExceeded?.(null);

  if (
    !canStreamDecrypt &&
    typeof fallbackTotalBytes === 'number' &&
    fallbackTotalBytes > safeBlobLimit
  ) {
    const error = buildSizeCapError(fallbackTotalBytes);
    callbacks.setSizeCapExceeded?.({ fileSize: fallbackTotalBytes, limitBytes: safeBlobLimit });
    callbacks.setDecryptError(error);
    return {
      status: 'size_cap_exceeded',
      fileSize: fallbackTotalBytes,
      limitBytes: safeBlobLimit,
      error,
    };
  }

  callbacks.setIsDecrypting(true);
  callbacks.setDecryptError('');

  try {
    const startedAt = getNowMs();
    const cached = callbacks.getCache();
    let cipherBytes = cached && cached.key === cacheKey ? cached.bytes : null;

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
          callbacks.setDecryptStage('decrypting');
          const opened = await openAbenc2DecryptStream(
            reader,
            prefix,
            passphrase,
            fallbackName,
            resolvedTotal,
            (progress) => {
              callbacks.setDecryptProgress(progress);
            }
          );

          const saveFilePicker = getShowSaveFilePicker();
          if (saveFilePicker) {
            let fileHandle: FileSystemFileHandle;
            try {
              fileHandle = await saveFilePicker({ suggestedName: opened.name });
            } catch (pickerErr) {
              await opened.cancel().catch(() => {});
              if (isAbortError(pickerErr)) {
                return { status: 'aborted' };
              }
              throw pickerErr;
            }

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

          // Fallback when neither File System Access API nor Service Worker is active:
          // enforce safe RAM cap before buffering plaintext chunks in memory.
          const estimatedPlainBytes = opened.expectedPlaintextSize ?? resolvedTotal;
          if (estimatedPlainBytes > safeBlobLimit) {
            await opened.cancel().catch(() => {});
            const error = buildSizeCapError(estimatedPlainBytes);
            callbacks.setSizeCapExceeded?.({
              fileSize: estimatedPlainBytes,
              limitBytes: safeBlobLimit,
            });
            callbacks.setDecryptError(error);
            return {
              status: 'size_cap_exceeded',
              fileSize: estimatedPlainBytes,
              limitBytes: safeBlobLimit,
              error,
            };
          }

          const plainReader = opened.plaintextStream.getReader();
          const plainChunks: Uint8Array<ArrayBuffer>[] = [];
          let totalPlainBytes = 0;
          try {
            while (true) {
              const { done, value } = await plainReader.read();
              if (done) break;
              if (value && value.byteLength > 0) {
                totalPlainBytes += value.byteLength;
                if (totalPlainBytes > safeBlobLimit) {
                  await plainReader.cancel().catch(() => {});
                  await opened.cancel().catch(() => {});
                  const error = buildSizeCapError(totalPlainBytes);
                  callbacks.setSizeCapExceeded?.({
                    fileSize: totalPlainBytes,
                    limitBytes: safeBlobLimit,
                  });
                  callbacks.setDecryptError(error);
                  return {
                    status: 'size_cap_exceeded',
                    fileSize: totalPlainBytes,
                    limitBytes: safeBlobLimit,
                    error,
                  };
                }
                plainChunks.push(value);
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

        // Legacy ABENC1 (or unknown format): collect full buffer and cache for passphrase retry
        if (!canStreamDecrypt && resolvedTotal > safeBlobLimit) {
          await reader.cancel().catch(() => {});
          const error = buildSizeCapError(resolvedTotal);
          callbacks.setSizeCapExceeded?.({ fileSize: resolvedTotal, limitBytes: safeBlobLimit });
          callbacks.setDecryptError(error);
          return {
            status: 'size_cap_exceeded',
            fileSize: resolvedTotal,
            limitBytes: safeBlobLimit,
            error,
          };
        }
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
        callbacks.setCache({ key: cacheKey, bytes: cipherBytes });
      } else {
        cipherBytes = await readResponseWithProgress(response, fallbackTotalBytes, (progress) => {
          callbacks.setDecryptProgress(progress);
        });
        if (detectAbencFormat(cipherBytes) !== 'ABENC2') {
          callbacks.setCache({ key: cacheKey, bytes: cipherBytes });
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
  sizeCapExceeded: DecryptSizeCapInfo | null;
  supportsDirectDiskDecrypt: boolean;
  safeBlobDecryptLimitBytes: number;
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
  const [sizeCapExceeded, setSizeCapExceeded] = useState<DecryptSizeCapInfo | null>(null);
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
    setSizeCapExceeded(null);
  }

  useEffect(() => {
    cacheRef.current = null;
    passphraseRef.current = '';
  }, [resetKey]);

  const setPassphrase = useCallback((value: string) => {
    passphraseRef.current = value;
    setPassphraseState(value);
  }, []);

  const clearCache = useCallback(() => {
    cacheRef.current = null;
  }, []);

  const hasCachedCiphertext = useCallback((cacheKey: string) => {
    return Boolean(cacheRef.current && cacheRef.current.key === cacheKey);
  }, []);

  const reset = useCallback(() => {
    cacheRef.current = null;
    passphraseRef.current = '';
    setPassphraseState('');
    setIsDecrypting(false);
    setDecryptStage('idle');
    setDecryptProgress(null);
    setDecryptError('');
    setSizeCapExceeded(null);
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
          cacheRef.current = entry;
        },
        setIsDecrypting,
        setDecryptStage,
        setDecryptProgress,
        setDecryptError,
        setSizeCapExceeded,
        clearPassphrase: () => {
          passphraseRef.current = '';
          setPassphraseState('');
        },
      }
    );
  }, []);

  const webCryptoReady = isWebCryptoAvailable();
  const httpsSwitchUrl = buildHttpsSwitchUrl(httpsPort);
  const supportsDirectDiskDecrypt = supportsStreamingDecrypt();
  const safeBlobDecryptLimitBytes = getSafeBlobDecryptLimitBytes();

  return {
    passphrase,
    setPassphrase,
    isDecrypting,
    decryptStage,
    decryptProgress,
    decryptError,
    setDecryptError,
    sizeCapExceeded,
    supportsDirectDiskDecrypt,
    safeBlobDecryptLimitBytes,
    webCryptoReady,
    httpsSwitchUrl,
    hasCachedCiphertext,
    clearCache,
    reset,
    decryptAndSave,
  };
}
