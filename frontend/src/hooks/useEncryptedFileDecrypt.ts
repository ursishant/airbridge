import { useCallback, useEffect, useRef, useState } from 'react';
import {
  buildHttpsSwitchUrl,
  decryptBufferAesGcm,
  isWebCryptoAvailable,
  readResponseWithProgress,
  type DownloadProgress,
} from '../utils/e2ee';

export type DecryptStage = 'idle' | 'downloading' | 'decrypting';

export interface DecryptedFilePayload {
  name: string;
  mimeType: string;
  bytes: Uint8Array<ArrayBuffer>;
}

export interface DecryptSuccessPayload {
  decrypted: DecryptedFilePayload;
  blobUrl: string;
  durationMs: number;
}

export interface DecryptRunOptions {
  /** Override passphrase instead of reading current hook state (e.g. deferred post-approval decrypt). */
  passphrase?: string;
  /** Original encrypted filename used as fallback metadata name. */
  filename: string;
  /** Expected ciphertext byte length for initial/fallback progress calculation. */
  expectedSize?: number;
  /** Surface-specific fetch function returning the encrypted ciphertext Response. */
  fetchCiphertext: () => Promise<Response>;
  /**
   * Optional response interceptor invoked before checking `res.ok`.
   * Return `'abort'` to exit early without setting `decryptError` (e.g. HTTP 401/403/404/410 handling).
   */
  onResponse?: (response: Response) => Promise<'continue' | 'abort'> | 'continue' | 'abort';
  /** Custom error message builder when `!response.ok`. */
  formatFetchError?: (status: number) => string;
  /** Surface-specific callback invoked after the hidden anchor download is triggered. */
  onSuccess?: (payload: DecryptSuccessPayload) => void;
}

export interface UseEncryptedFileDecryptOptions {
  /** Cache key identifying the current encrypted file or share token. Changing it resets state and cache. */
  cacheKey: string | null;
  /** Optional HTTPS port from server/share metadata for building the HTTPS switch URL. */
  httpsPort?: number | null;
  /** Error message shown when submitting an empty passphrase. */
  emptyPassphraseError?: string;
  /** Fallback error message when a non-Error value is thrown during decryption. */
  fallbackErrorMessage?: string;
  /** Optional delay in milliseconds before revoking the generated object URL. Omit to retain blobUrl. */
  revokeObjectUrlDelayMs?: number;
  /** Whether to clear the ciphertext cache and progress state after a successful decrypt. */
  clearCacheOnSuccess?: boolean;
}

export interface UseEncryptedFileDecryptResult {
  passphrase: string;
  setPassphrase: (value: string) => void;
  decryptStage: DecryptStage;
  isDecrypting: boolean;
  decryptProgress: DownloadProgress | null;
  decryptError: string;
  setDecryptError: (message: string) => void;
  webCryptoReady: boolean;
  httpsSwitchUrl: string | null;
  hasCachedCiphertext: () => boolean;
  validateBeforeDecrypt: (passphraseOverride?: string) => boolean;
  decryptAndSave: (options: DecryptRunOptions) => Promise<boolean>;
  reset: () => void;
}

const DEFAULT_EMPTY_PASSPHRASE_ERROR = 'Enter the passphrase to unlock this file.';
const DEFAULT_FALLBACK_ERROR = 'Decryption failed';
const WEBCRYPTO_REQUIRED_ERROR = 'Private decryption requires a secure HTTPS connection.';

export function useEncryptedFileDecrypt({
  cacheKey,
  httpsPort,
  emptyPassphraseError = DEFAULT_EMPTY_PASSPHRASE_ERROR,
  fallbackErrorMessage = DEFAULT_FALLBACK_ERROR,
  revokeObjectUrlDelayMs,
  clearCacheOnSuccess = false,
}: UseEncryptedFileDecryptOptions): UseEncryptedFileDecryptResult {
  const [passphrase, setPassphraseState] = useState('');
  const [decryptStage, setDecryptStage] = useState<DecryptStage>('idle');
  const [decryptProgress, setDecryptProgress] = useState<DownloadProgress | null>(null);
  const [decryptError, setDecryptError] = useState('');

  const passphraseRef = useRef(passphrase);
  const cacheRef = useRef<{ key: string; bytes: Uint8Array<ArrayBuffer> } | null>(null);

  const [prevCacheKey, setPrevCacheKey] = useState(cacheKey);
  if (cacheKey !== prevCacheKey) {
    setPrevCacheKey(cacheKey);
    setPassphraseState('');
    setDecryptError('');
    setDecryptStage('idle');
    setDecryptProgress(null);
  }

  useEffect(() => {
    passphraseRef.current = passphrase;
  }, [passphrase]);

  useEffect(() => {
    cacheRef.current = null;
  }, [cacheKey]);

  const setPassphrase = useCallback((value: string) => {
    passphraseRef.current = value;
    setPassphraseState(value);
    setDecryptError((prev) => (prev ? '' : prev));
  }, []);

  const reset = useCallback(() => {
    passphraseRef.current = '';
    cacheRef.current = null;
    setPassphraseState('');
    setDecryptError('');
    setDecryptStage('idle');
    setDecryptProgress(null);
  }, []);

  const hasCachedCiphertext = useCallback((): boolean => {
    return Boolean(cacheKey && cacheRef.current && cacheRef.current.key === cacheKey);
  }, [cacheKey]);

  const validateBeforeDecrypt = useCallback(
    (passphraseOverride?: string): boolean => {
      if (!isWebCryptoAvailable()) {
        setDecryptError(WEBCRYPTO_REQUIRED_ERROR);
        return false;
      }
      const activePassphrase = passphraseOverride ?? passphraseRef.current;
      if (!activePassphrase) {
        setDecryptError(emptyPassphraseError);
        return false;
      }
      return true;
    },
    [emptyPassphraseError]
  );

  const decryptAndSave = useCallback(
    async ({
      passphrase: passphraseOverride,
      filename,
      expectedSize,
      fetchCiphertext,
      onResponse,
      formatFetchError,
      onSuccess,
    }: DecryptRunOptions): Promise<boolean> => {
      const activePassphrase = passphraseOverride ?? passphraseRef.current;
      if (!validateBeforeDecrypt(activePassphrase)) {
        return false;
      }

      setDecryptError('');
      try {
        const startedAt = performance.now();
        let cipherBytes =
          cacheKey && cacheRef.current?.key === cacheKey ? cacheRef.current.bytes : null;

        if (!cipherBytes) {
          setDecryptStage('downloading');
          setDecryptProgress({
            loaded: 0,
            total: expectedSize || 0,
            percent: expectedSize && expectedSize > 0 ? 0 : null,
          });

          const res = await fetchCiphertext();
          if (onResponse) {
            const decision = await onResponse(res);
            if (decision === 'abort') {
              return false;
            }
          }

          if (!res.ok) {
            throw new Error(
              formatFetchError
                ? formatFetchError(res.status)
                : `Failed to fetch encrypted file (${res.status})`
            );
          }

          cipherBytes = await readResponseWithProgress(res, expectedSize, (progress) => {
            setDecryptProgress(progress);
          });
          if (cacheKey) {
            cacheRef.current = { key: cacheKey, bytes: cipherBytes };
          }
        }

        setDecryptStage('decrypting');
        await new Promise((resolve) => setTimeout(resolve, 0));

        const decrypted = await decryptBufferAesGcm(cipherBytes, activePassphrase, filename);
        const blob = new Blob([decrypted.bytes], { type: decrypted.mimeType });
        const blobUrl = URL.createObjectURL(blob);

        const anchor = document.createElement('a');
        anchor.href = blobUrl;
        anchor.download = decrypted.name;
        anchor.style.display = 'none';
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();

        if (typeof revokeObjectUrlDelayMs === 'number' && revokeObjectUrlDelayMs >= 0) {
          setTimeout(() => URL.revokeObjectURL(blobUrl), revokeObjectUrlDelayMs);
        }

        const durationMs = Math.max(1, Math.round(performance.now() - startedAt));
        onSuccess?.({ decrypted, blobUrl, durationMs });

        passphraseRef.current = '';
        setPassphraseState('');
        if (clearCacheOnSuccess) {
          cacheRef.current = null;
          setDecryptProgress(null);
        }
        return true;
      } catch (err) {
        setDecryptError(err instanceof Error && err.message ? err.message : fallbackErrorMessage);
        return false;
      } finally {
        setDecryptStage('idle');
      }
    },
    [
      cacheKey,
      clearCacheOnSuccess,
      fallbackErrorMessage,
      revokeObjectUrlDelayMs,
      validateBeforeDecrypt,
    ]
  );

  const webCryptoReady = isWebCryptoAvailable();
  const httpsSwitchUrl = buildHttpsSwitchUrl(httpsPort);
  const isDecrypting = decryptStage !== 'idle';

  return {
    passphrase,
    setPassphrase,
    decryptStage,
    isDecrypting,
    decryptProgress,
    decryptError,
    setDecryptError,
    webCryptoReady,
    httpsSwitchUrl,
    hasCachedCiphertext,
    validateBeforeDecrypt,
    decryptAndSave,
    reset,
  };
}
