import {
  getAuthHeaders,
  getDeviceAuthToken,
  getDeviceId,
  getHostToken,
  getSessionAuthToken,
  setDeviceAuthToken,
  setDeviceId,
  setDeviceName,
  setHostToken,
  setSessionAuthToken,
} from './device.ts';
import {
  DIRECT_AUTO_ACCEPT_STORAGE_KEY,
  DIRECT_PREFS_CHANGED_EVENT,
  LEGACY_DIRECT_TRUST_STORAGE_KEY,
} from './directPrefs.ts';
import { serverUrl } from './serverUrl.ts';
import { getActiveTransferCount } from './transferGuard.ts';

export const SESSION_HANDOFF_HASH_KEY = 'ab_handoff';

export interface SessionHandoffPayload {
  sessionToken?: string;
  deviceToken?: string;
  hostToken?: string;
  deviceId?: string;
  deviceName?: string;
  directAutoAccept?: string;
  directTrust?: string;
}

function readLocalStorage(key: string): string {
  try {
    if (typeof localStorage === 'undefined') return '';
    return localStorage.getItem(key) || '';
  } catch {
    return '';
  }
}

function writeLocalStorage(key: string, value: string): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(key, value);
  } catch {
    // Ignore storage quota or private-mode errors
  }
}

/**
 * Packages origin-scoped auth tokens, device identity, and Direct Drop peer
 * auto-accept/trust preferences for a one-time server-side session handoff.
 */
export function collectHandoffPayload(): SessionHandoffPayload {
  return {
    sessionToken: getSessionAuthToken(),
    deviceToken: getDeviceAuthToken(),
    hostToken: getHostToken(),
    deviceId: getDeviceId(),
    deviceName: readLocalStorage('airbridge_device_name'),
    directAutoAccept: readLocalStorage(DIRECT_AUTO_ACCEPT_STORAGE_KEY),
    directTrust: readLocalStorage(LEGACY_DIRECT_TRUST_STORAGE_KEY),
  };
}

/**
 * Restores a redeemed session handoff payload into origin-scoped browser storage.
 */
export function applyHandoffPayload(payload: SessionHandoffPayload | null | undefined): void {
  if (!payload || typeof payload !== 'object') return;

  if (typeof payload.sessionToken === 'string' && payload.sessionToken.trim()) {
    setSessionAuthToken(payload.sessionToken);
  }
  if (typeof payload.deviceToken === 'string' && payload.deviceToken.trim()) {
    setDeviceAuthToken(payload.deviceToken);
  }
  if (typeof payload.hostToken === 'string' && payload.hostToken.trim()) {
    setHostToken(payload.hostToken);
  }
  if (typeof payload.deviceId === 'string' && payload.deviceId.trim()) {
    setDeviceId(payload.deviceId);
  }
  if (typeof payload.deviceName === 'string' && payload.deviceName.trim()) {
    setDeviceName(payload.deviceName);
  }
  if (typeof payload.directAutoAccept === 'string' && payload.directAutoAccept.trim()) {
    writeLocalStorage(DIRECT_AUTO_ACCEPT_STORAGE_KEY, payload.directAutoAccept);
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      window.dispatchEvent(new CustomEvent(DIRECT_PREFS_CHANGED_EVENT));
    }
  }
  if (typeof payload.directTrust === 'string' && payload.directTrust.trim()) {
    writeLocalStorage(LEGACY_DIRECT_TRUST_STORAGE_KEY, payload.directTrust);
  }
}

/**
 * Attaches an opaque one-time handoff code strictly to the URL hash fragment,
 * never to query parameters.
 */
export function buildHandoffTargetUrl(targetUrl: string, code: string): string {
  const cleanCode = code.trim();
  if (!cleanCode) return targetUrl;
  const parsed = new URL(targetUrl);
  const existingHash = parsed.hash.startsWith('#') ? parsed.hash.slice(1) : parsed.hash;
  const remainingParts = existingHash
    ? existingHash
        .split('&')
        .filter((part) => part && !part.startsWith(`${SESSION_HANDOFF_HASH_KEY}=`))
    : [];
  remainingParts.push(`${SESSION_HANDOFF_HASH_KEY}=${encodeURIComponent(cleanCode)}`);
  parsed.hash = `#${remainingParts.join('&')}`;
  return parsed.toString();
}

/**
 * Extracts the opaque handoff code from the URL hash fragment and immediately
 * strips it from browser history via `history.replaceState`.
 */
export function extractAndStripHandoffCode(
  win: Pick<Window, 'location' | 'history'> | undefined = typeof window !== 'undefined'
    ? window
    : undefined
): string | null {
  if (!win || !win.location) return null;
  const rawHash = win.location.hash || '';
  if (!rawHash || rawHash === '#') return null;

  const hashBody = rawHash.startsWith('#') ? rawHash.slice(1) : rawHash;
  const parts = hashBody.split('&').filter(Boolean);
  let extracted: string | null = null;
  const remaining: string[] = [];

  for (const part of parts) {
    if (extracted === null && part.startsWith(`${SESSION_HANDOFF_HASH_KEY}=`)) {
      const rawValue = part.slice(SESSION_HANDOFF_HASH_KEY.length + 1);
      try {
        extracted = decodeURIComponent(rawValue).trim() || null;
      } catch {
        extracted = rawValue.trim() || null;
      }
    } else {
      remaining.push(part);
    }
  }

  if (extracted === null) return null;

  if (win.history && typeof win.history.replaceState === 'function') {
    const cleanHash = remaining.length > 0 ? `#${remaining.join('&')}` : '';
    const cleanUrl = `${win.location.pathname || '/'}${win.location.search || ''}${cleanHash}`;
    try {
      win.history.replaceState(null, '', cleanUrl);
    } catch {
      // Ignore history replaceState restrictions
    }
  }

  return extracted;
}

/**
 * Redeems any pending one-time handoff code from the URL hash on startup and
 * restores the session before the application mounts.
 */
export async function redeemPendingSessionHandoff(
  options?: {
    fetchImpl?: typeof fetch;
    win?: Pick<Window, 'location' | 'history'>;
  }
): Promise<boolean> {
  const code = extractAndStripHandoffCode(options?.win);
  if (!code) return false;

  const fetchFn = options?.fetchImpl ?? (typeof fetch === 'function' ? fetch : null);
  if (!fetchFn) return false;

  try {
    const res = await fetchFn(serverUrl('/api/office/session-handoff/redeem'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
    });
    if (!res.ok) return false;
    const data = (await res.json().catch(() => null)) as { payload?: SessionHandoffPayload } | null;
    if (!data?.payload) return false;
    applyHandoffPayload(data.payload);
    return true;
  } catch {
    return false;
  }
}

/**
 * Verifies no active transfers are running, requests a one-time handoff code
 * from the backend, and navigates to the target origin with the code in the
 * URL hash fragment.
 */
export async function initiateProtocolSwitch(
  targetUrl: string,
  options?: {
    fetchImpl?: typeof fetch;
    navigate?: (url: string) => void;
  }
): Promise<string> {
  if (getActiveTransferCount() > 0) {
    throw new Error('Finish active transfers before switching protocols.');
  }

  const fetchFn = options?.fetchImpl ?? fetch;
  const payload = collectHandoffPayload();
  const res = await fetchFn(serverUrl('/api/office/session-handoff'), {
    method: 'POST',
    headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const errBody = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(errBody?.error || 'Could not prepare session handoff.');
  }

  const data = (await res.json().catch(() => null)) as { code?: string } | null;
  const code = typeof data?.code === 'string' ? data.code.trim() : '';
  if (!code) {
    throw new Error('Server returned an invalid session handoff code.');
  }

  // Re-check right before navigation in case a transfer started while the request was in flight.
  if (getActiveTransferCount() > 0) {
    throw new Error('Finish active transfers before switching protocols.');
  }

  const handoffUrl = buildHandoffTargetUrl(targetUrl, code);
  if (options?.navigate) {
    options.navigate(handoffUrl);
  } else if (typeof window !== 'undefined') {
    window.location.assign(handoffUrl);
  }
  return handoffUrl;
}
