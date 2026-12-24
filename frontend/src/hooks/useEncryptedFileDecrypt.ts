import { useCallback, useEffect, useRef, useState } from 'react';
import {
  buildHttpsSwitchUrl,
  getSafeBlobDecryptLimitBytes,
  isWebCryptoAvailable,
  supportsFileSystemWritableStream,
  type DecryptedPayload,
  type DownloadProgress,
} from '../utils/e2ee';

export type DecryptStage = 'idle' | 'downloading' | 'decrypting';

export interface DecryptCacheEntry {
  key: string;
  bytes: Uint8Array<ArrayBuffer>;
}

export interface DecryptSizeCapInfo {
  fileSize: number;
  limitBytes: number;
}

export interface DecryptAndSaveSuccess {
  decrypted: DecryptedPayload;
  blobUrl: string;
  durationMs: number;
  totalBytes: number;
  savedToDisk: boolean;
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
      savedToDisk: boolean;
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

export async function executeEncryptedFileDecrypt(
  options: ExecuteEncryptedFileDecryptOptions,
  callbacks: ExecuteEncryptedFileDecryptCallbacks
): Promise<DecryptAndSaveResult> {
  const { runEncryptedFileDecrypt } = await import('../utils/e2eeDecryptRunner');
  return runEncryptedFileDecrypt(options, callbacks, DECRYPT_FETCH_ABORT);
}

export interface UseEncryptedFileDecryptOptions {
  httpsPort?: number | null;
  resetKey?: string | null;
  safeBlobDecryptLimitBytes?: number;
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
  safeBlobDecryptLimitBytes: customSafeLimit,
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

  const resolvedSafeLimit = getSafeBlobDecryptLimitBytes(customSafeLimit);

  const decryptAndSave = useCallback(
    (options: DecryptAndSaveOptions) => {
      const activePassphrase =
        options.passphrase !== undefined ? options.passphrase : passphraseRef.current;

      return executeEncryptedFileDecrypt(
        {
          ...options,
          safeBlobDecryptLimitBytes: options.safeBlobDecryptLimitBytes ?? resolvedSafeLimit,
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
    },
    [resolvedSafeLimit]
  );

  const webCryptoReady = isWebCryptoAvailable();
  const httpsSwitchUrl = buildHttpsSwitchUrl(httpsPort);
  const supportsDirectDiskDecrypt = supportsFileSystemWritableStream();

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
    safeBlobDecryptLimitBytes: resolvedSafeLimit,
    webCryptoReady,
    httpsSwitchUrl,
    hasCachedCiphertext,
    clearCache,
    reset,
    decryptAndSave,
  };
}
