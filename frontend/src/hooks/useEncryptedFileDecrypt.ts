import { useCallback, useEffect, useRef, useState } from 'react';
import { createAbortError, isAbortError } from '../utils/abortError';
import { DESKTOP_DISK_MIN_SIZE } from '../utils/downloadCapabilities';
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
  type OpenedAbenc2DecryptStream,
} from '../utils/e2ee';

export type DecryptStage = 'idle' | 'downloading' | 'streaming_decrypt' | 'decrypting';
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

export interface PendingDecryptedSaveInfo {
  name: string;
  mimeType: string;
  totalBytes: number;
}

export type PendingDecryptedSaveSession =
  | {
      kind: 'abenc2';
      name: string;
      mimeType: string;
      totalBytes: number;
      opened: OpenedAbenc2DecryptStream;
      startedAt: number;
      clearPassphraseOnSuccess: boolean;
      revokeAfterMs?: number;
      onSuccess?: (result: DecryptAndSaveSuccess) => void;
      fallbackDecryptError: string;
    }
  | {
      kind: 'abenc1';
      name: string;
      mimeType: string;
      totalBytes: number;
      decrypted: DecryptedPayload;
      startedAt: number;
      clearPassphraseOnSuccess: boolean;
      revokeAfterMs?: number;
      onSuccess?: (result: DecryptAndSaveSuccess) => void;
      fallbackDecryptError: string;
    };

export interface DecryptAndSaveOptions {
  cacheKey: string;
  fallbackName: string;
  fallbackTotalBytes?: number;
  passphrase?: string;
  clearPassphraseOnSuccess?: boolean;
  fileHandle?: FileSystemFileHandle | null;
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
    }
  | {
      status: 'awaiting_save';
      name: string;
      mimeType: string;
      totalBytes: number;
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
  setPendingSave?: (session: PendingDecryptedSaveSession | null) => void;
}

export interface ExecutePendingSaveCallbacks {
  setIsDecrypting: (value: boolean) => void;
  setDecryptStage: (stage: DecryptStage) => void;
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
 * Invokes `window.showSaveFilePicker` with the suggested filename.
 * Callers must only invoke this after ciphertext fetch and passphrase
 * authentication succeed (or in the "Save decrypted file" click gesture).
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

async function writeAbenc2StreamToHandle(
  opened: OpenedAbenc2DecryptStream,
  fileHandle: FileSystemFileHandle,
  signal?: AbortSignal
): Promise<number> {
  let writable: FileSystemWritableFileStream;
  try {
    writable = await fileHandle.createWritable();
  } catch (writableErr) {
    await opened.cancel().catch(() => {});
    throw writableErr;
  }
  if (signal?.aborted) {
    await opened.cancel().catch(() => {});
    try {
      await writable.abort?.();
    } catch {}
    throw createAbortError();
  }

  const plainReader = opened.plaintextStream.getReader();
  const onAbortDirectDisk = () => {
    void plainReader.cancel().catch(() => {});
    void opened.cancel().catch(() => {});
  };
  signal?.addEventListener('abort', onAbortDirectDisk, { once: true });
  let writtenBytes = 0;
  try {
    while (true) {
      throwIfAborted(signal);
      const { done, value } = await plainReader.read();
      throwIfAborted(signal);
      if (done) break;
      if (value && value.byteLength > 0) {
        await writable.write(value);
        writtenBytes += value.byteLength;
      }
    }
    throwIfAborted(signal);
    await writable.close();
    return writtenBytes;
  } catch (streamErr) {
    await plainReader.cancel().catch(() => {});
    await opened.cancel().catch(() => {});
    try {
      await writable.abort?.();
    } catch {}
    throw streamErr;
  } finally {
    signal?.removeEventListener('abort', onAbortDirectDisk);
  }
}

async function writeAbenc1BytesToHandle(
  bytes: Uint8Array<ArrayBuffer>,
  fileHandle: FileSystemFileHandle,
  signal?: AbortSignal
): Promise<void> {
  const writable = await fileHandle.createWritable();
  try {
    throwIfAborted(signal);
    if (bytes.byteLength > 0) {
      await writable.write(bytes);
    }
    throwIfAborted(signal);
    await writable.close();
  } catch (writeErr) {
    try {
      await writable.abort?.();
    } catch {}
    throw writeErr;
  }
}

async function deliverAbenc2ViaFallback(
  opened: OpenedAbenc2DecryptStream,
  signal?: AbortSignal,
  revokeAfterMs?: number
): Promise<{
  decrypted: DecryptedPayload;
  blobUrl: string;
  totalBytes: number;
  deliveryMode: 'service_worker' | 'blob';
}> {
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
    return {
      decrypted: { name: opened.name, mimeType: opened.mimeType, bytes: new Uint8Array(0) },
      blobUrl: '',
      totalBytes: swResult.bytesWritten,
      deliveryMode: 'service_worker',
    };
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
  return {
    decrypted: { name: opened.name, mimeType: opened.mimeType, bytes: mergedPlain },
    blobUrl,
    totalBytes: totalPlainBytes,
    deliveryMode: 'blob',
  };
}

export async function executePendingDecryptedSave(
  session: PendingDecryptedSaveSession,
  callbacks: ExecutePendingSaveCallbacks,
  signal?: AbortSignal
): Promise<DecryptAndSaveResult> {
  const pickerResult = await acquireSaveFileHandle(session.name);
  if (pickerResult.status === 'aborted') {
    if (session.kind === 'abenc2') {
      await session.opened.cancel().catch(() => {});
    }
    return { status: 'aborted' };
  }

  callbacks.setIsDecrypting(true);
  callbacks.setDecryptError('');

  const finishSuccess = (
    decrypted: DecryptedPayload,
    blobUrl: string,
    totalBytes: number,
    deliveryMode: DecryptDeliveryMode
  ): DecryptAndSaveResult => {
    const result: DecryptAndSaveSuccess = {
      decrypted,
      blobUrl,
      durationMs: Math.max(1, Math.round(getNowMs() - session.startedAt)),
      totalBytes,
      deliveryMode,
    };
    if (session.clearPassphraseOnSuccess) {
      callbacks.clearPassphrase();
    }
    session.onSuccess?.(result);
    return { status: 'success', ...result };
  };

  try {
    throwIfAborted(signal);
    if (session.kind === 'abenc2') {
      callbacks.setDecryptStage('streaming_decrypt');
      if (pickerResult.handle) {
        const writtenBytes = await writeAbenc2StreamToHandle(
          session.opened,
          pickerResult.handle,
          signal
        );
        return finishSuccess(
          { name: session.name, mimeType: session.mimeType, bytes: new Uint8Array(0) },
          '',
          writtenBytes,
          'direct_disk'
        );
      }
      const fallbackResult = await deliverAbenc2ViaFallback(
        session.opened,
        signal,
        session.revokeAfterMs
      );
      return finishSuccess(
        fallbackResult.decrypted,
        fallbackResult.blobUrl,
        fallbackResult.totalBytes,
        fallbackResult.deliveryMode
      );
    }

    callbacks.setDecryptStage('decrypting');
    if (pickerResult.handle) {
      await writeAbenc1BytesToHandle(session.decrypted.bytes, pickerResult.handle, signal);
      return finishSuccess(
        session.decrypted,
        '',
        session.decrypted.bytes.byteLength,
        'direct_disk'
      );
    }

    const blobUrl = triggerBlobAnchorDownload(
      session.decrypted.bytes,
      session.decrypted.name,
      session.decrypted.mimeType,
      session.revokeAfterMs
    );
    return finishSuccess(
      session.decrypted,
      blobUrl,
      session.decrypted.bytes.byteLength,
      'blob'
    );
  } catch (err) {
    if (session.kind === 'abenc2') {
      await session.opened.cancel().catch(() => {});
    }
    if (signal?.aborted || isAbortError(err)) {
      return { status: 'aborted' };
    }
    const message =
      err instanceof Error && err.message ? err.message : session.fallbackDecryptError;
    callbacks.setDecryptError(message);
    return { status: 'error', error: message };
  } finally {
    callbacks.setIsDecrypting(false);
    callbacks.setDecryptStage('idle');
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
    fileHandle: preAcquiredFileHandle,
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
    let resolvedTotal =
      typeof fallbackTotalBytes === 'number' && fallbackTotalBytes > 0 ? fallbackTotalBytes : 0;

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
      const totalBytes = resolvedTotal;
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
      resolvedTotal =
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

            let resolvedFileHandle: FileSystemFileHandle | null = preAcquiredFileHandle ?? null;
            const meetsDirectDiskThreshold = resolvedTotal >= DESKTOP_DISK_MIN_SIZE;

            if (preAcquiredFileHandle === undefined && meetsDirectDiskThreshold) {
              const saveFilePicker = getShowSaveFilePicker();
              if (saveFilePicker) {
                if (hasInactiveUserActivation()) {
                  if (callbacks.setPendingSave) {
                    const pendingTotal =
                      typeof opened.expectedPlaintextSize === 'number' &&
                      opened.expectedPlaintextSize > 0
                        ? opened.expectedPlaintextSize
                        : resolvedTotal;
                    callbacks.setPendingSave({
                      kind: 'abenc2',
                      name: opened.name,
                      mimeType: opened.mimeType,
                      totalBytes: pendingTotal,
                      opened,
                      startedAt,
                      clearPassphraseOnSuccess,
                      revokeAfterMs,
                      onSuccess,
                      fallbackDecryptError,
                    });
                    return {
                      status: 'awaiting_save',
                      name: opened.name,
                      mimeType: opened.mimeType,
                      totalBytes: pendingTotal,
                    };
                  }
                } else {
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
            }

            if (signal?.aborted) {
              await opened.cancel().catch(() => {});
              throw createAbortError();
            }

            if (resolvedFileHandle) {
              const writtenBytes = await writeAbenc2StreamToHandle(
                opened,
                resolvedFileHandle,
                signal
              );
              return finishSuccess(
                { name: opened.name, mimeType: opened.mimeType, bytes: new Uint8Array(0) },
                '',
                writtenBytes,
                'direct_disk'
              );
            }

            const fallbackResult = await deliverAbenc2ViaFallback(opened, signal, revokeAfterMs);
            return finishSuccess(
              fallbackResult.decrypted,
              fallbackResult.blobUrl,
              fallbackResult.totalBytes,
              fallbackResult.deliveryMode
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

    let resolvedAbenc1Handle: FileSystemFileHandle | null = preAcquiredFileHandle ?? null;
    const abenc1MeetsDirectDiskThreshold =
      Math.max(resolvedTotal, decrypted.bytes.byteLength, cipherBytes.byteLength) >=
      DESKTOP_DISK_MIN_SIZE;

    if (preAcquiredFileHandle === undefined && abenc1MeetsDirectDiskThreshold) {
      const saveFilePicker = getShowSaveFilePicker();
      if (saveFilePicker) {
        if (hasInactiveUserActivation()) {
          if (callbacks.setPendingSave) {
            callbacks.setPendingSave({
              kind: 'abenc1',
              name: decrypted.name,
              mimeType: decrypted.mimeType,
              totalBytes: decrypted.bytes.byteLength,
              decrypted,
              startedAt,
              clearPassphraseOnSuccess,
              revokeAfterMs,
              onSuccess,
              fallbackDecryptError,
            });
            return {
              status: 'awaiting_save',
              name: decrypted.name,
              mimeType: decrypted.mimeType,
              totalBytes: decrypted.bytes.byteLength,
            };
          }
        } else {
          try {
            resolvedAbenc1Handle = await saveFilePicker({ suggestedName: decrypted.name });
          } catch (pickerErr) {
            if (isAbortError(pickerErr)) {
              return { status: 'aborted' };
            }
            console.warn(
              'Save file picker unavailable, falling back to Blob delivery:',
              pickerErr
            );
            resolvedAbenc1Handle = null;
          }
        }
      }
    }

    throwIfAborted(signal);

    if (resolvedAbenc1Handle) {
      await writeAbenc1BytesToHandle(decrypted.bytes, resolvedAbenc1Handle, signal);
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
  pendingSave: PendingDecryptedSaveInfo | null;
  webCryptoReady: boolean;
  httpsSwitchUrl: string | null;
  hasCachedCiphertext: (cacheKey: string) => boolean;
  clearCache: () => void;
  cancelDecrypt: () => void;
  discardPendingSave: () => void;
  savePendingDecryptedFile: () => Promise<DecryptAndSaveResult>;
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
  const [pendingSave, setPendingSaveState] = useState<PendingDecryptedSaveInfo | null>(null);
  const [prevResetKey, setPrevResetKey] = useState(resetKey);

  const cacheRef = useRef<DecryptCacheEntry | null>(null);
  const headerPrefixCacheRef = useRef<DecryptCacheEntry | null>(null);
  const passphraseRef = useRef('');
  const abortControllerRef = useRef<AbortController | null>(null);
  const pendingSaveRef = useRef<PendingDecryptedSaveSession | null>(null);
  const runIdRef = useRef(0);

  if (resetKey !== prevResetKey) {
    setPrevResetKey(resetKey);
    setPassphraseState('');
    setIsDecrypting(false);
    setDecryptStage('idle');
    setDecryptProgress(null);
    setDecryptError('');
    setPendingSaveState(null);
  }

  const cancelPendingSaveRefOnly = useCallback(() => {
    const held = pendingSaveRef.current;
    pendingSaveRef.current = null;
    if (held && held.kind === 'abenc2') {
      void held.opened.cancel().catch(() => {});
    }
  }, []);

  useEffect(() => {
    runIdRef.current += 1;
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    cancelPendingSaveRefOnly();
    cacheRef.current = null;
    headerPrefixCacheRef.current = null;
    passphraseRef.current = '';
    return () => {
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
        abortControllerRef.current = null;
      }
      cancelPendingSaveRefOnly();
    };
  }, [resetKey, cancelPendingSaveRefOnly]);

  const discardPendingSave = useCallback(() => {
    if (pendingSaveRef.current) {
      cancelPendingSaveRefOnly();
      setPendingSaveState(null);
    }
  }, [cancelPendingSaveRefOnly]);

  const setPassphrase = useCallback(
    (value: string) => {
      discardPendingSave();
      passphraseRef.current = value;
      setPassphraseState(value);
    },
    [discardPendingSave]
  );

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
    discardPendingSave();
  }, [discardPendingSave]);

  const reset = useCallback(() => {
    runIdRef.current += 1;
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    cancelPendingSaveRefOnly();
    cacheRef.current = null;
    headerPrefixCacheRef.current = null;
    passphraseRef.current = '';
    setPassphraseState('');
    setIsDecrypting(false);
    setDecryptStage('idle');
    setDecryptProgress(null);
    setDecryptError('');
    setPendingSaveState(null);
  }, [cancelPendingSaveRefOnly]);

  const savePendingDecryptedFile = useCallback((): Promise<DecryptAndSaveResult> => {
    const held = pendingSaveRef.current;
    if (!held) {
      return Promise.resolve({ status: 'aborted' });
    }
    pendingSaveRef.current = null;
    setPendingSaveState(null);

    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
    }
    const controller = new AbortController();
    abortControllerRef.current = controller;
    // Keep the current runId so progress callbacks attached to the held ABENC2 stream stay active.
    const runId = runIdRef.current;
    const isCurrentRun = () => runIdRef.current === runId;

    return executePendingDecryptedSave(
      held,
      {
        setIsDecrypting: (value) => {
          if (isCurrentRun()) setIsDecrypting(value);
        },
        setDecryptStage: (stage) => {
          if (isCurrentRun()) setDecryptStage(stage);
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
      },
      controller.signal
    ).finally(() => {
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
      }
    });
  }, []);

  const decryptAndSave = useCallback(
    (options: DecryptAndSaveOptions) => {
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
      discardPendingSave();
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
          setPendingSave: (session) => {
            if (!isCurrentRun()) {
              if (session && session.kind === 'abenc2') {
                void session.opened.cancel().catch(() => {});
              }
              return;
            }
            cancelPendingSaveRefOnly();
            pendingSaveRef.current = session;
            setPendingSaveState(
              session
                ? { name: session.name, mimeType: session.mimeType, totalBytes: session.totalBytes }
                : null
            );
          },
        }
      ).finally(() => {
        if (abortControllerRef.current === controller) {
          abortControllerRef.current = null;
        }
      });
    },
    [cancelPendingSaveRefOnly, discardPendingSave]
  );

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
    pendingSave,
    webCryptoReady,
    httpsSwitchUrl,
    hasCachedCiphertext,
    clearCache,
    cancelDecrypt,
    discardPendingSave,
    savePendingDecryptedFile,
    reset,
    decryptAndSave,
  };
}
