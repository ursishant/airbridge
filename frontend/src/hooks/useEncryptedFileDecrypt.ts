import { useCallback, useEffect, useRef, useState } from 'react';
import { isAbortError } from '../utils/abortError';
import {
  buildHttpsSwitchUrl,
  decryptBufferAesGcm,
  detectAbencFormat,
  isWebCryptoAvailable,
  openAbenc2DecryptStream,
  parseAndAuthenticateAbenc2Prefix,
  readResponseWithProgress,
  readStreamWithProgress,
  stripEncryptedExtension,
  type DecryptedPayload,
  type DownloadProgress,
} from '../utils/e2ee';

export type DecryptStage = 'idle' | 'downloading' | 'decrypting';
export type DecryptDeliveryMode = 'direct_disk' | 'service_worker' | 'blob';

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
export const DECRYPT_HEADER_UNSUPPORTED = Symbol('DECRYPT_HEADER_UNSUPPORTED');
export type DecryptFetchResult = Response | typeof DECRYPT_FETCH_ABORT;
export type DecryptHeaderPrefixResult =
  | Uint8Array<ArrayBuffer>
  | typeof DECRYPT_FETCH_ABORT
  | typeof DECRYPT_HEADER_UNSUPPORTED;

export interface DecryptAndSaveOptions {
  cacheKey: string;
  fallbackName: string;
  fallbackTotalBytes?: number;
  passphrase?: string;
  clearPassphraseOnSuccess?: boolean;
  fileHandle?: FileSystemFileHandle | null;
  acquireSaveHandleInGesture?: boolean;
  fetchHeaderPrefix?: () => Promise<DecryptHeaderPrefixResult>;
  fetchCiphertext: () => Promise<DecryptFetchResult>;
  revokeAfterMs?: number;
  onSuccess?: (result: DecryptAndSaveSuccess) => void;
  emptyPassphraseError?: string;
  fallbackDecryptError?: string;
}

export type AcquireSaveFileHandleResult =
  | { status: 'acquired'; handle: FileSystemFileHandle }
  | { status: 'aborted'; handle: null }
  | { status: 'unavailable' | 'fallback'; handle: null };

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
  getHeaderPrefixCache?: () => DecryptCacheEntry | null;
  setHeaderPrefixCache?: (entry: DecryptCacheEntry | null) => void;
  setIsDecrypting: (value: boolean) => void;
  setDecryptStage: (stage: DecryptStage) => void;
  setDecryptProgress: (progress: DownloadProgress | null) => void;
  setDecryptError: (error: string) => void;
  clearPassphrase: () => void;
}

export interface ExecuteEncryptedFileDecryptOptions extends DecryptAndSaveOptions {
  passphrase: string;
}

const WEB_CRYPTO_REQUIRED_ERROR = 'Private decryption requires a secure HTTPS connection.';
const DEFAULT_EMPTY_PASSPHRASE_ERROR = 'Enter the passphrase to unlock this file.';
const DEFAULT_FALLBACK_DECRYPT_ERROR = 'Decryption failed';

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

/**
 * Invokes `window.showSaveFilePicker` synchronously within an active user gesture
 * (before any async network fetch or PBKDF2 key derivation) so transient user
 * activation does not expire on desktop Chromium.
 */
export async function acquireSaveFileHandle(
  suggestedName: string
): Promise<AcquireSaveFileHandleResult> {
  const saveFilePicker = getShowSaveFilePicker();
  if (!saveFilePicker) {
    return { status: 'unavailable', handle: null };
  }
  try {
    const handle = await saveFilePicker({ suggestedName });
    return { status: 'acquired', handle };
  } catch (pickerErr) {
    if (isAbortError(pickerErr)) {
      return { status: 'aborted', handle: null };
    }
    return { status: 'fallback', handle: null };
  }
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
    clearPassphraseOnSuccess = true,
    fileHandle: preAcquiredFileHandle,
    acquireSaveHandleInGesture,
    fetchHeaderPrefix,
    fetchCiphertext,
    revokeAfterMs,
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

  let effectivePreAcquiredHandle = preAcquiredFileHandle;
  if (acquireSaveHandleInGesture && effectivePreAcquiredHandle === undefined) {
    const pickerResult = await acquireSaveFileHandle(stripEncryptedExtension(fallbackName));
    if (pickerResult.status === 'aborted') {
      return { status: 'aborted' };
    }
    effectivePreAcquiredHandle = pickerResult.handle;
  }

  callbacks.setIsDecrypting(true);
  callbacks.setDecryptError('');

  try {
    const startedAt = getNowMs();
    const finishSuccess = (
      decrypted: DecryptedPayload,
      blobUrl: string,
      totalBytes: number,
      deliveryMode: DecryptDeliveryMode
    ): DecryptAndSaveResult => {
      const result: DecryptAndSaveSuccess = {
        decrypted,
        blobUrl,
        durationMs: Math.max(1, Math.round(getNowMs() - startedAt)),
        totalBytes,
        deliveryMode,
      };
      if (clearPassphraseOnSuccess) {
        callbacks.clearPassphrase();
      }
      onSuccess?.(result);
      return { status: 'success', ...result };
    };
    const cached = callbacks.getCache();
    let cipherBytes = cached && cached.key === cacheKey ? cached.bytes : null;

    if (!cipherBytes && fetchHeaderPrefix) {
      const cachedHeader = callbacks.getHeaderPrefixCache?.() ?? null;
      let headerPrefixBytes =
        cachedHeader && cachedHeader.key === cacheKey ? cachedHeader.bytes : null;

      if (!headerPrefixBytes) {
        callbacks.setDecryptStage('decrypting');
        const prefixResult = await fetchHeaderPrefix();
        if (prefixResult === DECRYPT_FETCH_ABORT) {
          return { status: 'aborted' };
        }
        if (prefixResult !== DECRYPT_HEADER_UNSUPPORTED) {
          headerPrefixBytes = prefixResult;
          callbacks.setHeaderPrefixCache?.({ key: cacheKey, bytes: headerPrefixBytes });
        }
      }

      if (headerPrefixBytes && detectAbencFormat(headerPrefixBytes) === 'ABENC2') {
        callbacks.setDecryptStage('decrypting');
        await parseAndAuthenticateAbenc2Prefix(headerPrefixBytes, passphrase, fallbackName);
      }
    }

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

          let resolvedFileHandle: FileSystemFileHandle | null = effectivePreAcquiredHandle ?? null;
          if (effectivePreAcquiredHandle === undefined) {
            const saveFilePicker = hasInactiveUserActivation() ? null : getShowSaveFilePicker();
            if (saveFilePicker) {
              try {
                resolvedFileHandle = await saveFilePicker({ suggestedName: opened.name });
              } catch (pickerErr) {
                if (isAbortError(pickerErr)) {
                  await opened.cancel().catch(() => {});
                  return { status: 'aborted' };
                }
                console.warn(
                  'Save file picker unavailable, falling back to streaming delivery:',
                  pickerErr
                );
                resolvedFileHandle = null;
              }
            }
          }

          if (resolvedFileHandle) {
            let writable: FileSystemWritableFileStream;
            try {
              writable = await resolvedFileHandle.createWritable();
            } catch (writableErr) {
              await opened.cancel().catch(() => {});
              throw writableErr;
            }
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

            return finishSuccess(
              { name: opened.name, mimeType: opened.mimeType, bytes: new Uint8Array(0) },
              '',
              writtenBytes,
              'direct_disk'
            );
          }

          const { streamReadableViaServiceWorker } = await import('../utils/download');
          const swResult = await streamReadableViaServiceWorker(
            opened.plaintextStream,
            opened.name,
            opened.mimeType,
            opened.expectedPlaintextSize
          );
          if (swResult.ok) {
            return finishSuccess(
              { name: opened.name, mimeType: opened.mimeType, bytes: new Uint8Array(0) },
              '',
              swResult.bytesWritten,
              'service_worker'
            );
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

          const blobUrl = triggerBlobAnchorDownload(
            plainChunks,
            opened.name,
            opened.mimeType,
            revokeAfterMs
          );
          return finishSuccess(
            { name: opened.name, mimeType: opened.mimeType, bytes: mergedPlain },
            blobUrl,
            totalPlainBytes,
            'blob'
          );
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

    if (effectivePreAcquiredHandle) {
      const writable = await effectivePreAcquiredHandle.createWritable();
      try {
        if (decrypted.bytes.byteLength > 0) {
          await writable.write(decrypted.bytes);
        }
        await writable.close();
      } catch (writeErr) {
        try {
          await writable.abort?.();
        } catch {}
        throw writeErr;
      }

      return finishSuccess(decrypted, '', decrypted.bytes.byteLength, 'direct_disk');
    }

    const blobUrl = triggerBlobAnchorDownload(
      decrypted.bytes,
      decrypted.name,
      decrypted.mimeType,
      revokeAfterMs
    );

    return finishSuccess(decrypted, blobUrl, decrypted.bytes.byteLength, 'blob');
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
  const [prevResetKey, setPrevResetKey] = useState(resetKey);

  const cacheRef = useRef<DecryptCacheEntry | null>(null);
  const headerPrefixCacheRef = useRef<DecryptCacheEntry | null>(null);
  const passphraseRef = useRef('');

  if (resetKey !== prevResetKey) {
    setPrevResetKey(resetKey);
    setPassphraseState('');
    setIsDecrypting(false);
    setDecryptStage('idle');
    setDecryptProgress(null);
    setDecryptError('');
  }

  useEffect(() => {
    cacheRef.current = null;
    headerPrefixCacheRef.current = null;
    passphraseRef.current = '';
  }, [resetKey]);

  const setPassphrase = useCallback((value: string) => {
    passphraseRef.current = value;
    setPassphraseState(value);
  }, []);

  const clearCache = useCallback(() => {
    cacheRef.current = null;
    headerPrefixCacheRef.current = null;
  }, []);

  const hasCachedCiphertext = useCallback((cacheKey: string) => {
    return Boolean(cacheRef.current && cacheRef.current.key === cacheKey);
  }, []);

  const reset = useCallback(() => {
    cacheRef.current = null;
    headerPrefixCacheRef.current = null;
    passphraseRef.current = '';
    setPassphraseState('');
    setIsDecrypting(false);
    setDecryptStage('idle');
    setDecryptProgress(null);
    setDecryptError('');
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
        getHeaderPrefixCache: () => headerPrefixCacheRef.current,
        setHeaderPrefixCache: (entry) => {
          headerPrefixCacheRef.current = entry;
        },
        setIsDecrypting,
        setDecryptStage,
        setDecryptProgress,
        setDecryptError,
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
    webCryptoReady,
    httpsSwitchUrl,
    hasCachedCiphertext,
    clearCache,
    reset,
    decryptAndSave,
  };
}
