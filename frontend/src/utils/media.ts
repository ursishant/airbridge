import { useState, useEffect, useCallback } from 'react';
import { serverUrl } from './serverUrl';
import { getDeviceId, getOfficePin, getAuthHeaders } from './device';

export const IMAGE_EXTS = new Set([
  'jpg',
  'jpeg',
  'png',
  'gif',
  'webp',
  'bmp',
  'avif',
  'heic',
  'heif',
  'svg',
]);

export const HEIC_EXTS = new Set(['heic', 'heif']);

export function getFileExtension(name: string): string {
  const dotIdx = name.lastIndexOf('.');
  return dotIdx > 0 ? name.slice(dotIdx + 1).toLowerCase() : '';
}

export function isImageExtension(name: string): boolean {
  return IMAGE_EXTS.has(getFileExtension(name));
}

export function isHeicFile(name: string): boolean {
  return HEIC_EXTS.has(getFileExtension(name));
}

export function isSvgFile(name: string): boolean {
  return getFileExtension(name) === 'svg';
}

export function buildRawMediaUrl(filePath: string): string {
  const rawPath = serverUrl(filePath.replace('/api/files/', '/api/files-raw/'));
  try {
    const pin = getOfficePin();
    const devId = getDeviceId();
    const params = new URLSearchParams();
    if (pin) params.set('pin', pin);
    if (devId) params.set('deviceId', devId);
    const qs = params.toString();
    return qs ? `${rawPath}${rawPath.includes('?') ? '&' : '?'}${qs}` : rawPath;
  } catch {
    return rawPath;
  }
}

export interface ResolvedImagePreview {
  src: string | null;
  loading: boolean;
  convertingHeic: boolean;
  error: string | null;
  onNativeError: () => void;
}

interface AsyncPreviewState {
  key: string;
  src: string | null;
  error: string | null;
}

/**
 * Resolves an authenticated inline image preview URL:
 * - Standard raster formats use `buildRawMediaUrl` directly.
 * - SVG files are fetched as `image/svg+xml` Blobs and rendered safely via `<img>` object URLs
 *   so server-side `UNSAFE_INLINE_EXTS` protections stay intact.
 * - HEIC/HEIF files attempt native browser decoding first (e.g. Safari) and lazy-load `heic2any`
 *   only if native decoding fails. Generated object URLs are always revoked on cleanup.
 */
export function useResolvedImagePreview(
  file: { name: string; path: string } | null
): ResolvedImagePreview {
  const fileName = file?.name ?? null;
  const filePath = file?.path ?? null;
  const fileKey = fileName && filePath ? `${fileName}\0${filePath}` : null;
  const isSvg = fileName ? isSvgFile(fileName) : false;
  const isHeic = fileName ? isHeicFile(fileName) : false;

  const [heicRequestedKey, setHeicRequestedKey] = useState<string | null>(null);
  const [nativeErrorKey, setNativeErrorKey] = useState<string | null>(null);
  const [asyncState, setAsyncState] = useState<AsyncPreviewState | null>(null);

  const needsHeicDecode = Boolean(fileKey && isHeic && heicRequestedKey === fileKey);
  const needsAsyncFetch = Boolean(fileKey && (isSvg || needsHeicDecode));

  useEffect(() => {
    if (!fileKey || !filePath || (!isSvg && !needsHeicDecode)) {
      return;
    }

    let cancelled = false;
    let objectUrl: string | null = null;
    const rawUrl = buildRawMediaUrl(filePath);

    const run = async () => {
      const res = await fetch(rawUrl, { headers: getAuthHeaders() });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);

      let nextBlob: Blob;
      if (isSvg) {
        const buf = await res.arrayBuffer();
        nextBlob = new Blob([buf], { type: 'image/svg+xml' });
      } else {
        const rawBlob = await res.blob();
        const mod = await import('heic2any');
        const heic2any =
          typeof mod.default === 'function'
            ? mod.default
            : (mod as unknown as typeof mod.default);
        const converted = await heic2any({
          blob: rawBlob,
          toType: 'image/jpeg',
          quality: 0.88,
        });
        const convertedBlob = Array.isArray(converted) ? converted[0] : converted;
        if (!convertedBlob) {
          throw new Error('Unable to decode HEIC image');
        }
        nextBlob = convertedBlob;
      }

      const nextUrl = URL.createObjectURL(nextBlob);
      if (cancelled) {
        URL.revokeObjectURL(nextUrl);
        return;
      }
      objectUrl = nextUrl;
      setAsyncState({ key: fileKey, src: nextUrl, error: null });
    };

    run().catch((err) => {
      if (!cancelled) {
        setAsyncState({
          key: fileKey,
          src: null,
          error:
            err instanceof Error
              ? err.message
              : isSvg
                ? 'Unable to load SVG preview'
                : 'Unable to decode HEIC image',
        });
      }
    });

    return () => {
      cancelled = true;
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl);
      }
    };
  }, [fileKey, filePath, isSvg, needsHeicDecode]);

  const onNativeError = useCallback(() => {
    if (!fileKey) return;
    if (isHeic && heicRequestedKey !== fileKey) {
      setHeicRequestedKey(fileKey);
      return;
    }
    setNativeErrorKey(fileKey);
  }, [fileKey, isHeic, heicRequestedKey]);

  if (!fileKey || !filePath) {
    return {
      src: null,
      loading: false,
      convertingHeic: false,
      error: null,
      onNativeError,
    };
  }

  if (needsAsyncFetch) {
    const settled = asyncState?.key === fileKey ? asyncState : null;
    if (!settled) {
      return {
        src: null,
        loading: true,
        convertingHeic: needsHeicDecode,
        error: null,
        onNativeError,
      };
    }
    const imgError = settled.error || (nativeErrorKey === fileKey ? 'Unable to load image preview' : null);
    return {
      src: imgError ? null : settled.src,
      loading: false,
      convertingHeic: false,
      error: imgError,
      onNativeError,
    };
  }

  const nativeFailed = nativeErrorKey === fileKey;
  return {
    src: nativeFailed ? null : buildRawMediaUrl(filePath),
    loading: false,
    convertingHeic: false,
    error: nativeFailed ? 'Unable to load image preview' : null,
    onNativeError,
  };
}
