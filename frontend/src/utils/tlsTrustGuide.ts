export type TrustGuideOs = 'ios' | 'android' | 'macos' | 'windows';

export const TRUST_GUIDE_OS_TABS: readonly TrustGuideOs[] = [
  'ios',
  'android',
  'macos',
  'windows',
];

/**
 * Detect the most relevant OS tab for TLS certificate trust instructions
 * based on browser userAgent and touch capabilities (including iPadOS Safari).
 */
export function detectTrustGuideOs(
  userAgent?: string,
  maxTouchPoints?: number
): TrustGuideOs {
  const ua = (
    userAgent !== undefined
      ? userAgent
      : typeof navigator !== 'undefined'
        ? navigator.userAgent || ''
        : ''
  ).toLowerCase();
  const touchPoints =
    maxTouchPoints !== undefined
      ? maxTouchPoints
      : typeof navigator !== 'undefined'
        ? navigator.maxTouchPoints || 0
        : 0;

  if (
    ua.includes('iphone') ||
    ua.includes('ipad') ||
    ua.includes('ipod') ||
    ((ua.includes('macintosh') || ua.includes('mac os x')) && touchPoints > 1)
  ) {
    return 'ios';
  }
  if (ua.includes('android')) {
    return 'android';
  }
  if (ua.includes('win')) {
    return 'windows';
  }
  if (ua.includes('mac') || ua.includes('darwin')) {
    return 'macos';
  }
  return 'ios';
}

/**
 * Append `download=1` to a `/api/office/tls-cert` URL so users or scripts
 * that need a saved `.crt` file receive `Content-Disposition: attachment`.
 */
export function buildTlsCertDownloadHref(baseHref: string): string {
  const trimmed = baseHref.trim();
  if (!trimmed) return '/api/office/tls-cert?download=1';
  if (/[?&]download=1(?:&|$)/.test(trimmed)) return trimmed;
  return `${trimmed}${trimmed.includes('?') ? '&' : '?'}download=1`;
}
