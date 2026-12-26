import { useCallback, useEffect, useRef, useState } from 'react';
import { createAbortError, isAbortError } from '../utils/abortError';
import {
  buildHttpsSwitchUrl,
  decryptBufferAesGcm,
  detectAbencFormat,
  isWebCryptoAvailable,
  openAbenc2DecryptStream,
  parseAndAuthenticateAbenc2Prefix,
  readResponseWithProgress,
  readStreamWithProgress,
  type DecryptedPayload,
  type DownloadProgress,
} from '../utils/e2ee';

export type DecryptStage = 'idle' | 'downloading' | 'streaming_decrypt' | 'decrypting';
export type DecryptDeliveryMode = 'direct_disk' | 'opfs_staged' | 'service_worker' | 'blob';

/**
 * Matches DESKTOP_DISK_MIN_SIZE (64 MiB) in utils/download.ts without pulling
 * download.ts into the static import graph of encrypted decrypt views.
 */
export const OPFS_DECRYPT_STAGE_MIN_SIZE = 64 * 1024 * 1024;

export interface StagedDecryptedFile {
  opfsFileName: string;
  name: string;
  mimeType: string;
  totalBytes: number;
  durationMs: number;
  cacheKey: string;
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
  stagedFile?: StagedDecryptedFile;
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
  opfsStageMinSize?: number;
  fetchHeaderPrefix?: (signal?: AbortSignal) => Promise<DecryptHeaderPrefixResult>;
  fetchCiphertext: (signal?: AbortSignal) => Promise<DecryptFetchResult>;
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
      stagedFile?: StagedDecryptedFile;
    }
  | { status: 'aborted' }
  | { status: 'error'; error: string };

export interface ExecuteEncryptedFileDecryptCallbacks {
  getCache: () => DecryptCacheEntry | null;
  setCache: (entry: DecryptCacheEntry | null) => void;
  getHeaderPrefixCache?: () => DecryptCacheEntry | null;
  setHeaderPrefixCache?: (entry: DecryptCacheEntry | null) => void;
  setStagedFile?: (file: StagedDecryptedFile | null) => void;
  setIsDecrypting: (value: boolean) => void;
  setDecryptStage: (stage: DecryptStage) => void;
  setDecryptProgress: (progress: DownloadProgress | null) => void;
  setDecryptError: (error: string) => void;
  clearPassphrase: () => void;
}

export interface ExecuteEncryptedFileDecryptOptions extends DecryptAndSaveOptions {
  passphrase: string;
  signal?: AbortSignal;
}

const WEB_CRYPTO_REQUIRED_ERROR = 'Private decryption requires a secure HTTPS connection.';
const DEFAULT_EMPTY_PASSPHRASE_ERROR = 'Enter the passphrase to unlock this file.';
const DEFAULT_FALLBACK_DECRYPT_ERROR = 'Decryption failed';

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw createAbortError('Aborted');
  }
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

/**
 * Invokes `window.showSaveFilePicker` in a fresh user click gesture (such as
 * clicking "Save decrypted file" after verified OPFS staging completes).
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

export interface SaveStagedDecryptedFileOptions {
  signal?: AbortSignal;
  revokeAfterMs?: number;
}

/**
 * Saves a verified OPFS-staged plaintext file in a fresh user gesture.
 * Opens `showSaveFilePicker`, streams the OPFS file into `createWritable()`,
 * closes the stream, and deletes the temporary OPFS entry.
 * If the user cancels the picker, the staged OPFS entry is preserved so they
 * can retry saving or explicitly cancel.
 */
export async function saveStagedDecryptedFile(
  stagedFile: StagedDecryptedFile,
  options: SaveStagedDecryptedFileOptions = {}
): Promise<DecryptAndSaveResult> {
  const { signal, revokeAfterMs } = options;
  try {
    throwIfAborted(signal);
    const pickerResult = await acquireSaveFileHandle(stagedFile.name);
    if (pickerResult.status === 'aborted') {
      return { status: 'aborted' };
    }
    throwIfAborted(signal);

    const { deleteOpfsStagingFile, getOpfsStagingFile, writeBlobToFileHandle } = await import(
      '../utils/opfsStaging'
    );
    const blob = await getOpfsStagingFile(stagedFile.opfsFileName);
    throwIfAborted(signal);

    if (pickerResult.status === 'acquired') {
      const writtenBytes = await writeBlobToFileHandle(blob, pickerResult.handle, signal);
      await deleteOpfsStagingFile(stagedFile.opfsFileName).catch(() => {});
      return {
        status: 'success',
        decrypted: {
          name: stagedFile.name,
          mimeType: stagedFile.mimeType,
          bytes: new Uint8Array(0),
        },
        blobUrl: '',
        durationMs: stagedFile.durationMs,
        totalBytes: writtenBytes,
        deliveryMode: 'direct_disk',
      };
    }

    // Fallback when showSaveFilePicker is unavailable or disallowed
    try {
      const { streamReadableViaServiceWorker } = await import('../utils/download');
      const swResult = await streamReadableViaServiceWorker(
        blob.stream() as ReadableStream<Uint8Array>,
        stagedFile.name,
        stagedFile.mimeType,
        stagedFile.totalBytes,
        signal
      );
      if (swResult.ok) {
        await deleteOpfsStagingFile(stagedFile.opfsFileName).catch(() => {});
        return {
          status: 'success',
          decrypted: {
            name: stagedFile.name,
            mimeType: stagedFile.mimeType,
            bytes: new Uint8Array(0),
          },
          blobUrl: '',
          durationMs: stagedFile.durationMs,
          totalBytes: swResult.bytesWritten,
          deliveryMode: 'service_worker',
        };
      }
    } catch (swErr) {
      if (signal?.aborted || isAbortError(swErr)) {
        return { status: 'aborted' };
      }
      // Fall through to Blob anchor download
    }

    throwIfAborted(signal);
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const blobUrl = triggerBlobAnchorDownload(
      bytes,
      stagedFile.name,
      stagedFile.mimeType,
      revokeAfterMs
    );
    await deleteOpfsStagingFile(stagedFile.opfsFileName).catch(() => {});
    return {
      status: 'success',
      decrypted: {
        name: stagedFile.name,
        mimeType: stagedFile.mimeType,
        bytes,
      },
      blobUrl,
      durationMs: stagedFile.durationMs,
      totalBytes: bytes.byteLength,
      deliveryMode: 'blob',
    };
  } catch (err) {
    if (signal?.aborted || isAbortError(err)) {
      return { status: 'aborted' };
    }
    const message =
      err instanceof Error && err.message ? err.message : 'Failed to save decrypted file';
    return { status: 'error', error: message };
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
    signal,
    clearPassphraseOnSuccess = true,
    opfsStageMinSize = OPFS_DECRYPT_STAGE_MIN_SIZE,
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

  callbacks.setIsDecrypting(true);
  callbacks.setDecryptError('');

  try {
    const startedAt = getNowMs();
    const finishSuccess = (
      decrypted: DecryptedPayload,
      blobUrl: string,
      totalBytes: number,
      deliveryMode: DecryptDeliveryMode,
      stagedFile?: StagedDecryptedFile
    ): DecryptAndSaveResult => {
      const result: DecryptAndSaveSuccess = {
        decrypted,
        blobUrl,
        durationMs: Math.max(1, Math.round(getNowMs() - startedAt)),
        totalBytes,
        deliveryMode,
        ...(stagedFile ? { stagedFile } : {}),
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
        throwIfAborted(signal);
        const prefixResult = await fetchHeaderPrefix(signal);
        throwIfAborted(signal);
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
        throwIfAborted(signal);
        await parseAndAuthenticateAbenc2Prefix(headerPrefixBytes, passphrase, fallbackName);
        throwIfAborted(signal);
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

      throwIfAborted(signal);
      const response = await fetchCiphertext(signal);
      throwIfAborted(signal);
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
        const onAbortReader = () => {
          void reader.cancel().catch(() => {});
        };
        signal?.addEventListener('abort', onAbortReader, { once: true });

        try {
          throwIfAborted(signal);
          const { prefix, eof } = await peekStreamMagicPrefix(reader, 6);
          throwIfAborted(signal);
          const format = detectAbencFormat(prefix);

          if (format === 'ABENC2') {
            callbacks.setDecryptStage('streaming_decrypt');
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
            if (signal?.aborted) {
              await opened.cancel().catch(() => {});
              throw createAbortError();
            }

            const estimatedPlaintextSize =
              typeof opened.expectedPlaintextSize === 'number' &&
              Number.isFinite(opened.expectedPlaintextSize) &&
              opened.expectedPlaintextSize > 0
                ? opened.expectedPlaintextSize
                : resolvedTotal;

            if (estimatedPlaintextSize >= opfsStageMinSize) {
              let opfsWriter: import('../utils/opfsStaging').OpfsStagingWriter | null = null;
              try {
                const { canStageDownloadInOpfs, openOpfsStagingWriter } = await import(
                  '../utils/opfsStaging'
                );
                if (await canStageDownloadInOpfs(estimatedPlaintextSize)) {
                  if (signal?.aborted) {
                    await opened.cancel().catch(() => {});
                    throw createAbortError();
                  }
                  opfsWriter = await openOpfsStagingWriter({ keepExistingData: false });
                }
              } catch (opfsInitErr) {
                if (signal?.aborted || isAbortError(opfsInitErr)) {
                  await opened.cancel().catch(() => {});
                  throw createAbortError();
                }
                console.warn(
                  'OPFS staging unavailable, falling back to Service Worker streaming:',
                  opfsInitErr
                );
                opfsWriter = null;
              }

              if (opfsWriter) {
                if (signal?.aborted) {
                  await opened.cancel().catch(() => {});
                  await opfsWriter.deleteFile().catch(() => {});
                  throw createAbortError();
                }

                const plainReader = opened.plaintextStream.getReader();
                const onAbortOpfs = () => {
                  void plainReader.cancel().catch(() => {});
                  void opened.cancel().catch(() => {});
                };
                signal?.addEventListener('abort', onAbortOpfs, { once: true });
                let writtenBytes = 0;
                try {
                  while (true) {
                    throwIfAborted(signal);
                    const { done, value } = await plainReader.read();
                    throwIfAborted(signal);
                    if (done) break;
                    if (value && value.byteLength > 0) {
                      const chunkBuffer =
                        value.byteOffset === 0 && value.byteLength === value.buffer.byteLength
                          ? value.buffer
                          : value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
                      await opfsWriter.write(writtenBytes, chunkBuffer);
                      writtenBytes += value.byteLength;
                    }
                  }
                  throwIfAborted(signal);
                  await opfsWriter.close();
                } catch (streamErr) {
                  await plainReader.cancel().catch(() => {});
                  await opened.cancel().catch(() => {});
                  await opfsWriter.deleteFile().catch(() => {});
                  throw streamErr;
                } finally {
                  signal?.removeEventListener('abort', onAbortOpfs);
                }

                const stagedFile: StagedDecryptedFile = {
                  opfsFileName: opfsWriter.fileName,
                  name: opened.name,
                  mimeType: opened.mimeType,
                  totalBytes: writtenBytes,
                  durationMs: Math.max(1, Math.round(getNowMs() - startedAt)),
                  cacheKey,
                };
                callbacks.setStagedFile?.(stagedFile);

                return finishSuccess(
                  { name: opened.name, mimeType: opened.mimeType, bytes: new Uint8Array(0) },
                  '',
                  writtenBytes,
                  'opfs_staged',
                  stagedFile
                );
              }
            }

            let swResult: { ok: boolean; bytesWritten: number };
            try {
              const { streamReadableViaServiceWorker } = await import('../utils/download');
              swResult = await streamReadableViaServiceWorker(
                opened.plaintextStream,
                opened.name,
                opened.mimeType,
                opened.expectedPlaintextSize,
                signal
              );
            } catch (swErr) {
              await opened.cancel().catch(() => {});
              throw swErr;
            }
            if (signal?.aborted) {
              await opened.cancel().catch(() => {});
              throw createAbortError();
            }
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
            const onAbortBlob = () => {
              void plainReader.cancel().catch(() => {});
              void opened.cancel().catch(() => {});
            };
            signal?.addEventListener('abort', onAbortBlob, { once: true });
            const plainChunks: Uint8Array<ArrayBuffer>[] = [];
            let totalPlainBytes = 0;
            try {
              while (true) {
                throwIfAborted(signal);
                const { done, value } = await plainReader.read();
                throwIfAborted(signal);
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
            } finally {
              signal?.removeEventListener('abort', onAbortBlob);
            }

            throwIfAborted(signal);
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
          throwIfAborted(signal);
          callbacks.setCache({ key: cacheKey, bytes: cipherBytes });
        } finally {
          signal?.removeEventListener('abort', onAbortReader);
        }
      } else {
        cipherBytes = await readResponseWithProgress(response, fallbackTotalBytes, (progress) => {
          callbacks.setDecryptProgress(progress);
        });
        throwIfAborted(signal);
        if (detectAbencFormat(cipherBytes) !== 'ABENC2') {
          callbacks.setCache({ key: cacheKey, bytes: cipherBytes });
        }
      }
    }

    throwIfAborted(signal);
    callbacks.setDecryptStage('decrypting');
    await new Promise((resolve) => setTimeout(resolve, 0));
    throwIfAborted(signal);

    const decrypted = await decryptBufferAesGcm(cipherBytes, passphrase, fallbackName);
    throwIfAborted(signal);

    const blobUrl = triggerBlobAnchorDownload(
      decrypted.bytes,
      decrypted.name,
      decrypted.mimeType,
      revokeAfterMs
    );

    return finishSuccess(decrypted, blobUrl, decrypted.bytes.byteLength, 'blob');
  } catch (err) {
    if (signal?.aborted || isAbortError(err)) {
      return { status: 'aborted' };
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
  stagedFile: StagedDecryptedFile | null;
  isSavingStaged: boolean;
  webCryptoReady: boolean;
  httpsSwitchUrl: string | null;
  hasCachedCiphertext: (cacheKey: string) => boolean;
  clearCache: () => void;
  cancelDecrypt: () => void;
  discardStagedFile: () => Promise<void>;
  saveStagedFile: (options?: SaveStagedDecryptedFileOptions) => Promise<DecryptAndSaveResult>;
  reset: () => void;
  decryptAndSave: (options: DecryptAndSaveOptions) => Promise<DecryptAndSaveResult>;
}

function cleanupStagedOpfsFile(fileName?: string | null): Promise<boolean> {
  if (!fileName) return Promise.resolve(false);
  return import('../utils/opfsStaging')
    .then((mod) => mod.deleteOpfsStagingFile(fileName))
    .catch(() => false);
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
  const [stagedFile, setStagedFileState] = useState<StagedDecryptedFile | null>(null);
  const [isSavingStaged, setIsSavingStaged] = useState(false);
  const [prevResetKey, setPrevResetKey] = useState(resetKey);

  const cacheRef = useRef<DecryptCacheEntry | null>(null);
  const headerPrefixCacheRef = useRef<DecryptCacheEntry | null>(null);
  const passphraseRef = useRef('');
  const stagedFileRef = useRef<StagedDecryptedFile | null>(null);
  const isSavingStagedRef = useRef(false);
  const abortControllerRef = useRef<AbortController | null>(null);
  const runIdRef = useRef(0);

  if (resetKey !== prevResetKey) {
    setPrevResetKey(resetKey);
    setPassphraseState('');
    setIsDecrypting(false);
    setDecryptStage('idle');
    setDecryptProgress(null);
    setDecryptError('');
    setStagedFileState(null);
    setIsSavingStaged(false);
  }

  useEffect(() => {
    runIdRef.current += 1;
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    const previousStaged = stagedFileRef.current;
    stagedFileRef.current = null;
    isSavingStagedRef.current = false;
    if (previousStaged) {
      void cleanupStagedOpfsFile(previousStaged.opfsFileName);
    }
    cacheRef.current = null;
    headerPrefixCacheRef.current = null;
    passphraseRef.current = '';
    return () => {
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
        abortControllerRef.current = null;
      }
      const activeStaged = stagedFileRef.current;
      stagedFileRef.current = null;
      if (activeStaged) {
        void cleanupStagedOpfsFile(activeStaged.opfsFileName);
      }
    };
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

  const cancelDecrypt = useCallback(() => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
  }, []);

  const discardStagedFile = useCallback(async () => {
    const active = stagedFileRef.current;
    stagedFileRef.current = null;
    isSavingStagedRef.current = false;
    setStagedFileState(null);
    setIsSavingStaged(false);
    setDecryptError('');
    if (active) {
      await cleanupStagedOpfsFile(active.opfsFileName);
    }
  }, []);

  const saveStagedFile = useCallback(
    async (options: SaveStagedDecryptedFileOptions = {}): Promise<DecryptAndSaveResult> => {
      const active = stagedFileRef.current;
      if (!active || isSavingStagedRef.current) {
        return { status: 'aborted' };
      }
      isSavingStagedRef.current = true;
      setIsSavingStaged(true);
      setDecryptError('');
      const runId = runIdRef.current;
      const isCurrentRun = () => runIdRef.current === runId;

      try {
        const result = await saveStagedDecryptedFile(active, options);
        if (result.status === 'success') {
          if (stagedFileRef.current?.opfsFileName === active.opfsFileName) {
            stagedFileRef.current = null;
            if (isCurrentRun()) {
              setStagedFileState(null);
            }
          }
        } else if (result.status === 'error' && isCurrentRun()) {
          setDecryptError(result.error);
        }
        return result;
      } finally {
        isSavingStagedRef.current = false;
        if (isCurrentRun()) {
          setIsSavingStaged(false);
        }
      }
    },
    []
  );

  const reset = useCallback(() => {
    runIdRef.current += 1;
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    const activeStaged = stagedFileRef.current;
    stagedFileRef.current = null;
    isSavingStagedRef.current = false;
    if (activeStaged) {
      void cleanupStagedOpfsFile(activeStaged.opfsFileName);
    }
    cacheRef.current = null;
    headerPrefixCacheRef.current = null;
    passphraseRef.current = '';
    setPassphraseState('');
    setIsDecrypting(false);
    setDecryptStage('idle');
    setDecryptProgress(null);
    setDecryptError('');
    setStagedFileState(null);
    setIsSavingStaged(false);
  }, []);

  const decryptAndSave = useCallback((options: DecryptAndSaveOptions) => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
    }
    const previousStaged = stagedFileRef.current;
    if (previousStaged) {
      stagedFileRef.current = null;
      setStagedFileState(null);
      void cleanupStagedOpfsFile(previousStaged.opfsFileName);
    }
    const controller = new AbortController();
    abortControllerRef.current = controller;
    const runId = ++runIdRef.current;
    const isCurrentRun = () => runIdRef.current === runId;

    const activePassphrase =
      options.passphrase !== undefined ? options.passphrase : passphraseRef.current;

    return executeEncryptedFileDecrypt(
      {
        ...options,
        passphrase: activePassphrase,
        signal: controller.signal,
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
        setStagedFile: (entry) => {
          if (isCurrentRun()) {
            stagedFileRef.current = entry;
            setStagedFileState(entry);
          } else if (entry) {
            void cleanupStagedOpfsFile(entry.opfsFileName);
          }
        },
        setIsDecrypting: (value) => {
          if (isCurrentRun()) setIsDecrypting(value);
        },
        setDecryptStage: (stage) => {
          if (isCurrentRun()) setDecryptStage(stage);
        },
        setDecryptProgress: (progress) => {
          if (isCurrentRun()) setDecryptProgress(progress);
        },
        setDecryptError: (error) => {
          if (isCurrentRun()) setDecryptError(error);
        },
        clearPassphrase: () => {
          if (isCurrentRun()) {
            passphraseRef.current = '';
            setPassphraseState('');
          }
        },
      }
    ).finally(() => {
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
      }
    });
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
    stagedFile,
    isSavingStaged,
    webCryptoReady,
    httpsSwitchUrl,
    hasCachedCiphertext,
    clearCache,
    cancelDecrypt,
    discardStagedFile,
    saveStagedFile,
    reset,
    decryptAndSave,
  };
}
