import { serverUrl } from './serverUrl';
import { getDeviceId, getOfficePin } from './device';

/**
 * Builds an authenticated `/api/files-raw/` URL with Office Security `pin`
 * and `deviceId` query parameters for media elements (`<img>`, `<video>`,
 * `<audio>`, `<iframe>`) that cannot attach custom auth headers.
 */
export function buildRawMediaUrl(filePath: string, retryNonce?: number): string {
  const rawPath = serverUrl(filePath.replace('/api/files/', '/api/files-raw/'));
  try {
    const pin = getOfficePin();
    const devId = getDeviceId();
    const params = new URLSearchParams();
    if (pin) params.set('pin', pin);
    if (devId) params.set('deviceId', devId);
    if (retryNonce && retryNonce > 0) params.set('_retry', String(retryNonce));
    const qs = params.toString();
    if (!qs) return rawPath;
    const sep = rawPath.includes('?') ? '&' : '?';
    return `${rawPath}${sep}${qs}`;
  } catch {
    return rawPath;
  }
}
