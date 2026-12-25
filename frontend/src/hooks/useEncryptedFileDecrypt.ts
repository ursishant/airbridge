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
  type OpenedAbenc2DecryptStream,
} from '../utils/e2ee';
import type {
  TransferCompletedDownloadInput,
  TransferEncryptedDownloadInput,
  TransferEncryptedDownloadProgress,
  TransferEncryptedDownloadResult,
  TransferEncryptedSource,
} from '../utils/transferManager';

export type DecryptStage = 'idle' | 'downloading' | 'decrypting';
export type DecryptDeliveryMode = 'direct_disk' | 'service_worker' | 'blob';

export interface DecryptProgress extends DownloadProgress {
  speedMBs?: number;
  elapsedSecs?: number;
  etaSecs?: number;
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

export interface Abenc2StreamHandoff {
  name: string;
  mimeType: string;
  totalBytes: number;
  initialProgress: DecryptProgress;
  run: (
    signal: AbortSignal,
    onProgress: (progress: TransferEncryptedDownloadProgress) => void
  ) => Promise<TransferEncryptedDownloadResult>;
}

export const DECRYPT_FETCH_ABORT = Symbol('DECRYPT_FETCH_ABORT');
export type DecryptFetchResult = Response | typeof DECRYPT_FETCH_ABORT;

export interface DecryptAndSaveOptions {
  cacheKey: string;
  fallbackName: string;
  fallbackTotalBytes?: number;
  passphrase?: string;
  signal?: AbortSignal;
  fetchCiphertext: (signal?: AbortSignal) => Promise<DecryptFetchResult>;
  revokeAfterMs?: number;
  onSuccess?: (result: DecryptAndSaveSuccess) => void;
  onAbenc2Handoff?: (handoff: Abenc2StreamHandoff) => string | void;
  saveHintForDisk?: string;
  saveHintForBrowser?: string;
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
  | { status: 'handed_off'; jobId?: string }
  | { status: 'aborted' }
  | { status: 'error'; error: string };

export interface ExecuteEncryptedFileDecryptCallbacks {
  getCache: () => DecryptCacheEntry | null;
  setCache: (entry: DecryptCacheEntry | null) => void;
  setIsDecrypting: (value: boolean) => void;
  setDecryptStage: (stage: DecryptStage) => void;
  setDecryptProgress: (progress: DecryptProgress | null) => void;
  setDecryptError: (error: string) => void;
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

function createAbortError(): Error {
  if (typeof DOMException !== 'undefined') {
    return new DOMException('The operation was aborted.', 'AbortError');
  }
  const err = new Error('The operation was aborted.');
  err.name = 'AbortError';
  return err;
}

function getNowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

function enrichProgressWithSpeed(
  progress: DownloadProgress,
  startedAtMs: number
): DecryptProgress {
  const elapsedSecs = Math.max(0.001, (getNowMs() - startedAtMs) / 1000);
  const speedMBs =
    elapsedSecs >= 0.15 && progress.loaded > 0
      ? Math.round((progress.loaded / elapsedSecs / (1024 * 1024)) * 10) / 10
      : undefined;
  let etaSecs: number | undefined;
  if (
    progress.total > 0 &&
    progress.loaded > 0 &&
    progress.loaded < progress.total &&
    elapsedSecs >= 0.15
  ) {
    const bytesPerSec = progress.loaded / elapsedSecs;
    if (bytesPerSec > 0) {
      etaSecs = (progress.total - progress.loaded) / bytesPerSec;
    }
  }
  return {
    ...progress,
    speedMBs,
    elapsedSecs,
    etaSecs,
  };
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
  minBytes = 6,
  signal?: AbortSignal
): Promise<{ prefix: Uint8Array<ArrayBuffer>; eof: boolean }> {
  if (signal?.aborted) {
    await reader.cancel().catch(() => {});
    throw createAbortError();
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  let eof = false;

  while (total < minBytes) {
    if (signal?.aborted) {
      await reader.cancel().catch(() => {});
      throw createAbortError();
    }
    const { done, value } = await reader.read();
    if (signal?.aborted) {
      await reader.cancel().catch(() => {});
      throw createAbortError();
    }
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

async function deliverAbenc2Stream(params: {
  opened: OpenedAbenc2DecryptStream;
  fileHandle: FileSystemFileHandle | null;
  startedAt: number;
  revokeAfterMs?: number;
  signal?: AbortSignal;
}): Promise<
  | {
      status: 'success';
      decrypted: DecryptedPayload;
      blobUrl: string;
      durationMs: number;
      totalBytes: number;
      deliveryMode: DecryptDeliveryMode;
    }
  | { status: 'aborted' }
> {
  const { opened, fileHandle, startedAt, revokeAfterMs, signal } = params;

  if (signal?.aborted) {
    await opened.cancel().catch(() => {});
    return { status: 'aborted' };
  }

  if (fileHandle) {
    const writable = await fileHandle.createWritable();
    const plainReader = opened.plaintextStream.getReader();
    const onAbort = () => {
      void plainReader.cancel().catch(() => {});
      void opened.cancel().catch(() => {});
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    let writtenBytes = 0;
    try {
      while (true) {
        if (signal?.aborted) {
          throw createAbortError();
        }
        const { done, value } = await plainReader.read();
        if (signal?.aborted) {
          throw createAbortError();
        }
        if (done) break;
        if (value && value.byteLength > 0) {
          await writable.write(value);
          writtenBytes += value.byteLength;
        }
      }
      if (signal?.aborted) {
        throw createAbortError();
      }
      await writable.close();
    } catch (streamErr) {
      await plainReader.cancel().catch(() => {});
      await opened.cancel().catch(() => {});
      try {
        await writable.abort?.();
      } catch {}
      if (isAbortError(streamErr) || signal?.aborted) {
        return { status: 'aborted' };
      }
      throw streamErr;
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }

    const decrypted: DecryptedPayload = {
      name: opened.name,
      mimeType: opened.mimeType,
      bytes: new Uint8Array(0),
    };
    const durationMs = Math.max(1, Math.round(getNowMs() - startedAt));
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
  let swResult: { ok: boolean; bytesWritten: number };
  try {
    swResult = await streamReadableViaServiceWorker(
      opened.plaintextStream,
      opened.name,
      opened.mimeType,
      opened.expectedPlaintextSize,
      signal
    );
  } catch (swErr) {
    await opened.cancel().catch(() => {});
    if (isAbortError(swErr) || signal?.aborted) {
      return { status: 'aborted' };
    }
    throw swErr;
  }

  if (swResult.ok) {
    const decrypted: DecryptedPayload = {
      name: opened.name,
      mimeType: opened.mimeType,
      bytes: new Uint8Array(0),
    };
    const durationMs = Math.max(1, Math.round(getNowMs() - startedAt));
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
  const onAbort = () => {
    void plainReader.cancel().catch(() => {});
    void opened.cancel().catch(() => {});
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  const plainChunks: Uint8Array<ArrayBuffer>[] = [];
  let totalPlainBytes = 0;
  try {
    while (true) {
      if (signal?.aborted) {
        throw createAbortError();
      }
      const { done, value } = await plainReader.read();
      if (signal?.aborted) {
        throw createAbortError();
      }
      if (done) break;
      if (value && value.byteLength > 0) {
        plainChunks.push(value);
        totalPlainBytes += value.byteLength;
      }
    }
  } catch (streamErr) {
    await plainReader.cancel().catch(() => {});
    await opened.cancel().catch(() => {});
    if (isAbortError(streamErr) || signal?.aborted) {
      return { status: 'aborted' };
    }
    throw streamErr;
  } finally {
    signal?.removeEventListener('abort', onAbort);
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
    signal: externalSignal,
    fetchCiphertext,
    revokeAfterMs,
    onSuccess,
    onAbenc2Handoff,
    saveHintForDisk = 'Saved to chosen location',
    saveHintForBrowser,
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
  if (externalSignal?.aborted) {
    return { status: 'aborted' };
  }

  callbacks.setIsDecrypting(true);
  callbacks.setDecryptError('');

  const streamController = new AbortController();
  const onExternalAbort = () => {
    streamController.abort('cancel');
  };
  externalSignal?.addEventListener('abort', onExternalAbort, { once: true });
  let handedOff = false;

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

      const response = await fetchCiphertext(streamController.signal);
      if (response === DECRYPT_FETCH_ABORT || streamController.signal.aborted) {
        return { status: 'aborted' };
      }

      const headerLen = Number(response.headers.get('content-length'));
      const resolvedTotal =
        Number.isFinite(headerLen) && headerLen > 0
          ? headerLen
          : totalBytes;

      if (response.body && typeof response.body.getReader === 'function') {
        const reader = response.body.getReader();
        const { prefix, eof } = await peekStreamMagicPrefix(reader, 6, streamController.signal);
        const format = detectAbencFormat(prefix);

        if (format === 'ABENC2') {
          callbacks.setDecryptStage('decrypting');
          let latestProgress: DecryptProgress = {
            loaded: prefix.byteLength,
            total: resolvedTotal,
            percent: resolvedTotal > 0 ? Math.min(100, Math.round((prefix.byteLength / resolvedTotal) * 100)) : null,
          };
          let progressSink: (progress: DecryptProgress) => void = (progress) => {
            callbacks.setDecryptProgress(progress);
          };

          const opened = await openAbenc2DecryptStream(
            reader,
            prefix,
            passphrase,
            fallbackName,
            resolvedTotal,
            (progress) => {
              const enriched = enrichProgressWithSpeed(progress, startedAt);
              latestProgress = enriched;
              progressSink(enriched);
            },
            streamController.signal
          );

          if (streamController.signal.aborted) {
            await opened.cancel().catch(() => {});
            return { status: 'aborted' };
          }

          let fileHandle: FileSystemFileHandle | null = null;
          const saveFilePicker = hasInactiveUserActivation() ? null : getShowSaveFilePicker();
          if (saveFilePicker) {
            try {
              fileHandle = await saveFilePicker({ suggestedName: opened.name });
            } catch (pickerErr) {
              if (isAbortError(pickerErr) || streamController.signal.aborted) {
                await opened.cancel().catch(() => {});
                return { status: 'aborted' };
              }
              console.warn(
                'Save file picker unavailable, falling back to streaming delivery:',
                pickerErr
              );
            }
            if (streamController.signal.aborted) {
              await opened.cancel().catch(() => {});
              return { status: 'aborted' };
            }
          }

          // Frame 0 authenticated and delivery target resolved — clear plaintext passphrase immediately
          callbacks.clearPassphrase();

          if (onAbenc2Handoff) {
            handedOff = true;
            externalSignal?.removeEventListener('abort', onExternalAbort);

            const run: Abenc2StreamHandoff['run'] = async (jobSignal, onJobProgress) => {
              const onJobAbort = () => {
                streamController.abort('cancel');
                void opened.cancel().catch(() => {});
              };
              if (jobSignal.aborted) {
                onJobAbort();
                return { status: 'cancelled' };
              }
              jobSignal.addEventListener('abort', onJobAbort, { once: true });

              progressSink = (progress) => {
                if (jobSignal.aborted) return;
                onJobProgress({
                  loadedBytes: progress.loaded,
                  totalBytes: progress.total > 0 ? progress.total : undefined,
                  percent: progress.percent,
                  speedMBs: progress.speedMBs,
                  elapsedSecs: progress.elapsedSecs,
                  etaSecs: progress.etaSecs,
                });
              };

              try {
                const outcome = await deliverAbenc2Stream({
                  opened,
                  fileHandle,
                  startedAt,
                  revokeAfterMs,
                  signal: jobSignal,
                });
                if (outcome.status === 'aborted' || jobSignal.aborted) {
                  return { status: 'cancelled' };
                }
                const durationMs = outcome.durationMs;
                const avgSpeedMBs =
                  outcome.totalBytes > 0 && durationMs > 0
                    ? Math.round((outcome.totalBytes / (durationMs / 1000) / (1024 * 1024)) * 10) / 10
                    : undefined;
                return {
                  status: 'completed',
                  filename: outcome.decrypted.name,
                  totalBytes: outcome.totalBytes,
                  durationMs,
                  avgSpeedMBs,
                  mode: outcome.deliveryMode === 'direct_disk' ? 'disk' : 'parallel',
                  saveHint:
                    outcome.deliveryMode === 'direct_disk'
                      ? saveHintForDisk
                      : saveHintForBrowser,
                  blobUrl: outcome.blobUrl || undefined,
                  mimeType: outcome.decrypted.mimeType,
                };
              } catch (err) {
                if (isAbortError(err) || jobSignal.aborted) {
                  return { status: 'cancelled' };
                }
                const message =
                  err instanceof Error && err.message ? err.message : fallbackDecryptError;
                return { status: 'failed', error: message };
              } finally {
                jobSignal.removeEventListener('abort', onJobAbort);
              }
            };

            const jobId = onAbenc2Handoff({
              name: opened.name,
              mimeType: opened.mimeType,
              totalBytes: resolvedTotal || opened.expectedPlaintextSize || 0,
              initialProgress: latestProgress,
              run,
            });

            return {
              status: 'handed_off',
              jobId: typeof jobId === 'string' ? jobId : undefined,
            };
          }

          const outcome = await deliverAbenc2Stream({
            opened,
            fileHandle,
            startedAt,
            revokeAfterMs,
            signal: streamController.signal,
          });
          if (outcome.status === 'aborted') {
            return { status: 'aborted' };
          }

          onSuccess?.({
            decrypted: outcome.decrypted,
            blobUrl: outcome.blobUrl,
            durationMs: outcome.durationMs,
            totalBytes: outcome.totalBytes,
            deliveryMode: outcome.deliveryMode,
          });
          return outcome;
        }

        // Legacy ABENC1 (or unknown format): collect full buffer and cache for passphrase retry
        if (eof) {
          cipherBytes = prefix;
          const finalTotal = resolvedTotal || prefix.byteLength;
          callbacks.setDecryptProgress(
            enrichProgressWithSpeed(
              {
                loaded: prefix.byteLength,
                total: finalTotal,
                percent: finalTotal > 0 ? 100 : null,
              },
              startedAt
            )
          );
        } else {
          cipherBytes = await readStreamWithProgress(
            reader,
            resolvedTotal,
            [prefix],
            (progress) => {
              callbacks.setDecryptProgress(enrichProgressWithSpeed(progress, startedAt));
            },
            streamController.signal
          );
        }
        callbacks.setCache({ key: cacheKey, bytes: cipherBytes });
      } else {
        cipherBytes = await readResponseWithProgress(
          response,
          fallbackTotalBytes,
          (progress) => {
            callbacks.setDecryptProgress(enrichProgressWithSpeed(progress, startedAt));
          },
          streamController.signal
        );
        if (detectAbencFormat(cipherBytes) !== 'ABENC2') {
          callbacks.setCache({ key: cacheKey, bytes: cipherBytes });
        }
      }
    }

    if (streamController.signal.aborted) {
      return { status: 'aborted' };
    }

    callbacks.setDecryptStage('decrypting');
    await new Promise((resolve) => setTimeout(resolve, 0));

    if (streamController.signal.aborted) {
      return { status: 'aborted' };
    }

    const decrypted = await decryptBufferAesGcm(cipherBytes, passphrase, fallbackName);
    if (streamController.signal.aborted) {
      return { status: 'aborted' };
    }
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
    if (isAbortError(err) || streamController.signal.aborted) {
      return { status: 'aborted' };
    }
    const message =
      err instanceof Error && err.message ? err.message : fallbackDecryptError;
    callbacks.setDecryptError(message);
    return { status: 'error', error: message };
  } finally {
    if (!handedOff) {
      externalSignal?.removeEventListener('abort', onExternalAbort);
    }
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
  decryptProgress: DecryptProgress | null;
  decryptError: string;
  setDecryptError: (value: string) => void;
  webCryptoReady: boolean;
  httpsSwitchUrl: string | null;
  hasCachedCiphertext: (cacheKey: string) => boolean;
  clearCache: () => void;
  cancelDecrypt: () => void;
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
  const [decryptProgress, setDecryptProgress] = useState<DecryptProgress | null>(null);
  const [decryptError, setDecryptError] = useState('');
  const [prevResetKey, setPrevResetKey] = useState(resetKey);

  const cacheRef = useRef<DecryptCacheEntry | null>(null);
  const passphraseRef = useRef('');
  const activeAbortRef = useRef<AbortController | null>(null);

  if (resetKey !== prevResetKey) {
    setPrevResetKey(resetKey);
    setPassphraseState('');
    setIsDecrypting(false);
    setDecryptStage('idle');
    setDecryptProgress(null);
    setDecryptError('');
  }

  useEffect(() => {
    if (activeAbortRef.current) {
      activeAbortRef.current.abort('reset');
      activeAbortRef.current = null;
    }
    cacheRef.current = null;
    passphraseRef.current = '';
    return () => {
      if (activeAbortRef.current) {
        activeAbortRef.current.abort('unmount');
        activeAbortRef.current = null;
      }
    };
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

  const cancelDecrypt = useCallback(() => {
    if (activeAbortRef.current) {
      activeAbortRef.current.abort('cancel');
      activeAbortRef.current = null;
    }
    setIsDecrypting(false);
    setDecryptStage('idle');
    setDecryptProgress(null);
    setDecryptError('');
  }, []);

  const reset = useCallback(() => {
    if (activeAbortRef.current) {
      activeAbortRef.current.abort('reset');
      activeAbortRef.current = null;
    }
    cacheRef.current = null;
    passphraseRef.current = '';
    setPassphraseState('');
    setIsDecrypting(false);
    setDecryptStage('idle');
    setDecryptProgress(null);
    setDecryptError('');
  }, []);

  const decryptAndSave = useCallback((options: DecryptAndSaveOptions) => {
    if (activeAbortRef.current) {
      activeAbortRef.current.abort('superseded');
    }
    const controller = new AbortController();
    activeAbortRef.current = controller;

    const activePassphrase =
      options.passphrase !== undefined ? options.passphrase : passphraseRef.current;

    const externalSignal = options.signal;
    const onExternalAbort = () => controller.abort('cancel');
    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort('cancel');
      } else {
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    return executeEncryptedFileDecrypt(
      {
        ...options,
        passphrase: activePassphrase,
        signal: controller.signal,
        onAbenc2Handoff: options.onAbenc2Handoff
          ? (handoff) => {
              if (activeAbortRef.current === controller) {
                activeAbortRef.current = null;
              }
              return options.onAbenc2Handoff!(handoff);
            }
          : undefined,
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
        clearPassphrase: () => {
          passphraseRef.current = '';
          setPassphraseState('');
        },
      }
    ).finally(() => {
      externalSignal?.removeEventListener('abort', onExternalAbort);
      if (activeAbortRef.current === controller) {
        activeAbortRef.current = null;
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
    webCryptoReady,
    httpsSwitchUrl,
    hasCachedCiphertext,
    clearCache,
    cancelDecrypt,
    reset,
    decryptAndSave,
  };
}

export interface CreateVaultDecryptArgsParams {
  target: TransferEncryptedSource;
  saveHintForBrowser: string;
  ensureDownloadToken: () => Promise<string>;
  serverUrl: (path: string) => string;
  getAuthHeaders: () => Record<string, string>;
  enqueueEncryptedDownload: (options: TransferEncryptedDownloadInput) => unknown;
  recordCompletedDownload: (options: TransferCompletedDownloadInput) => unknown;
  showToast: (message: string) => void;
  onFinished: () => void;
}

export function createVaultDecryptArgs({
  target,
  saveHintForBrowser,
  ensureDownloadToken,
  serverUrl,
  getAuthHeaders,
  enqueueEncryptedDownload,
  recordCompletedDownload,
  showToast,
  onFinished,
}: CreateVaultDecryptArgsParams): DecryptAndSaveOptions {
  const encryptedSource: TransferEncryptedSource = {
    path: target.path,
    name: target.name,
    size: target.size,
  };
  return {
    cacheKey: target.path,
    fallbackName: target.name,
    fallbackTotalBytes: target.size,
    emptyPassphraseError: 'Enter the passphrase used to encrypt this file.',
    fallbackDecryptError: 'Decryption failed',
    saveHintForBrowser,
    fetchCiphertext: async (signal) => {
      const dlToken = await ensureDownloadToken().catch(() => '');
      const separator = target.path.includes('?') ? '&' : '?';
      const fetchPath = dlToken
        ? `${target.path}${separator}dlToken=${encodeURIComponent(dlToken)}`
        : target.path;
      const res = await fetch(serverUrl(fetchPath), { headers: getAuthHeaders(), signal });
      if (!res.ok) {
        throw new Error(`Failed to fetch encrypted file (${res.status})`);
      }
      return res;
    },
    onAbenc2Handoff: (handoff) => {
      enqueueEncryptedDownload({
        filename: handoff.name,
        label: target.name,
        trackingKey: target.path,
        totalBytes: handoff.totalBytes,
        encryptedSource,
        initialProgress: {
          loadedBytes: handoff.initialProgress.loaded,
          percent: handoff.initialProgress.percent ?? 0,
        },
        run: handoff.run,
      });
      onFinished();
    },
    onSuccess: ({ decrypted, blobUrl, durationMs, totalBytes, deliveryMode }) => {
      recordCompletedDownload({
        filename: decrypted.name,
        totalBytes: totalBytes ?? decrypted.bytes.byteLength,
        durationMs,
        mode: deliveryMode === 'direct_disk' ? 'disk' : 'parallel',
        blobUrl: blobUrl || undefined,
        mimeType: decrypted.mimeType,
        saveHint: deliveryMode === 'direct_disk' ? 'Saved to chosen location' : saveHintForBrowser,
        isEncryptedSource: true,
        encryptedSource,
      });
      showToast(`Unlocked & saved ${decrypted.name}`);
      onFinished();
    },
  };
}
