export type NearbyHostsStatus = 'active' | 'disabled' | 'unavailable';

export interface NearbyHost {
  id: string;
  displayName: string;
  roomName: string;
  hostname: string | null;
  ip: string | null;
  httpPort: number;
  httpsPort: number | null;
  url: string;
  httpsUrl: string | null;
  platform: string | null;
  reachable: boolean;
  lastSeenAt: number;
}

export interface NearbyHostsState {
  hosts: NearbyHost[];
  lastScanAt: number | null;
  mdnsActive: boolean;
  mdnsAvailable: boolean;
  mdnsDisabled: boolean;
  status: NearbyHostsStatus;
  isRefreshing?: boolean;
  rateLimitedUntil?: number | null;
}

export const DEFAULT_NEARBY_HOSTS_STATE: NearbyHostsState = {
  hosts: [],
  lastScanAt: null,
  mdnsActive: false,
  mdnsAvailable: false,
  mdnsDisabled: false,
  status: 'active',
  isRefreshing: false,
  rateLimitedUntil: null,
};

export type HostPlatformKind = 'macos' | 'windows' | 'linux' | 'unknown';

export function resolveHostPlatformKind(platform: string | null | undefined): HostPlatformKind {
  const normalized = String(platform || '').trim().toLowerCase();
  if (normalized === 'darwin' || normalized.includes('mac')) return 'macos';
  if (normalized === 'win32' || normalized.includes('win')) return 'windows';
  if (normalized === 'linux') return 'linux';
  return 'unknown';
}

export function formatNearbyHostAddress(host: Pick<NearbyHost, 'hostname' | 'ip' | 'httpPort'>): string {
  const port = Number.isInteger(host.httpPort) && host.httpPort > 0 ? host.httpPort : 5050;
  if (host.hostname && host.hostname.trim()) {
    return `${host.hostname.trim()}:${port}`;
  }
  if (host.ip && host.ip.trim()) {
    return `${host.ip.trim()}:${port}`;
  }
  return `localhost:${port}`;
}

export function isSafeHttpUrl(rawUrl: string | null | undefined): boolean {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function resolveNearbyHostUrl(host: Pick<NearbyHost, 'url' | 'httpsUrl' | 'ip' | 'hostname' | 'httpPort'>): string | null {
  if (isSafeHttpUrl(host.httpsUrl)) {
    return host.httpsUrl!.trim();
  }
  if (isSafeHttpUrl(host.url)) {
    return host.url.trim();
  }
  const fallbackHost = host.ip || host.hostname;
  const port = Number.isInteger(host.httpPort) && host.httpPort > 0 ? host.httpPort : 5050;
  if (fallbackHost) {
    const candidate = `http://${fallbackHost}:${port}`;
    return isSafeHttpUrl(candidate) ? candidate : null;
  }
  return null;
}

export interface NormalizedManualAddress {
  ok: true;
  url: string;
}

export interface InvalidManualAddress {
  ok: false;
  reason: 'empty' | 'unsafe_protocol' | 'invalid';
}

/**
 * Normalizes a manual LAN host address (e.g. `192.168.1.42`, `192.168.1.42:5050`,
 * `studio-mac.local:5050`, `https://192.168.1.42:5443`) into a safe HTTP/HTTPS URL.
 * Defaults to `http://` and port `5050` when omitted.
 */
export function normalizeManualHostAddress(
  rawInput: string,
  defaultPort = 5050
): NormalizedManualAddress | InvalidManualAddress {
  const trimmed = String(rawInput || '').trim();
  if (!trimmed) {
    return { ok: false, reason: 'empty' };
  }

  // Reject explicit non-HTTP(S) schemes like javascript:, file:, data:
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//.exec(trimmed);
  const colonSchemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):(?!\d)/.exec(trimmed);
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase();
    if (scheme !== 'http' && scheme !== 'https') {
      return { ok: false, reason: 'unsafe_protocol' };
    }
  } else if (colonSchemeMatch) {
    return { ok: false, reason: 'unsafe_protocol' };
  }

  const withScheme = schemeMatch ? trimmed : `http://${trimmed}`;

  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    return { ok: false, reason: 'invalid' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: 'unsafe_protocol' };
  }

  const host = parsed.hostname.trim();
  if (!host || /\s/.test(host) || host.startsWith('.') || host.endsWith('..')) {
    return { ok: false, reason: 'invalid' };
  }

  // Only allow valid IPv4, IPv6 literal, or DNS hostname labels
  const isIpv4 = /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/.test(host);
  const isHostname = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/.test(host);
  if (!isIpv4 && !isHostname) {
    return { ok: false, reason: 'invalid' };
  }

  if (!parsed.port && !schemeMatch) {
    parsed.port = String(defaultPort);
  }

  return { ok: true, url: parsed.origin };
}

export function sanitizeNearbyHostsPayload(raw: unknown): NearbyHostsState {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_NEARBY_HOSTS_STATE };
  }
  const obj = raw as Record<string, unknown>;
  const rawHosts = Array.isArray(obj.hosts) ? obj.hosts : [];
  const hosts: NearbyHost[] = [];
  for (const item of rawHosts) {
    if (!item || typeof item !== 'object') continue;
    const h = item as Record<string, unknown>;
    const id = typeof h.id === 'string' && h.id ? h.id : '';
    const displayName = typeof h.displayName === 'string' && h.displayName ? h.displayName : 'AirBridge';
    const roomName = typeof h.roomName === 'string' && h.roomName.trim() ? h.roomName.trim() : displayName;
    const hostname = typeof h.hostname === 'string' && h.hostname.trim() ? h.hostname.trim() : null;
    const ip = typeof h.ip === 'string' && h.ip.trim() ? h.ip.trim() : null;
    const httpPort = typeof h.httpPort === 'number' && Number.isInteger(h.httpPort) ? h.httpPort : 5050;
    const httpsPort = typeof h.httpsPort === 'number' && Number.isInteger(h.httpsPort) ? h.httpsPort : null;
    const url = typeof h.url === 'string' && isSafeHttpUrl(h.url) ? h.url : (ip ? `http://${ip}:${httpPort}` : '');
    const httpsUrl = typeof h.httpsUrl === 'string' && isSafeHttpUrl(h.httpsUrl) ? h.httpsUrl : null;
    if (!id || (!url && !httpsUrl)) continue;
    hosts.push({
      id,
      displayName,
      roomName,
      hostname,
      ip,
      httpPort,
      httpsPort,
      url: url || httpsUrl || '',
      httpsUrl,
      platform: typeof h.platform === 'string' ? h.platform : null,
      reachable: h.reachable !== false,
      lastSeenAt: typeof h.lastSeenAt === 'number' ? h.lastSeenAt : Date.now(),
    });
  }

  const statusRaw = obj.status;
  const status: NearbyHostsStatus =
    statusRaw === 'disabled' || statusRaw === 'unavailable' || statusRaw === 'active'
      ? statusRaw
      : obj.mdnsDisabled === true
        ? 'disabled'
        : obj.mdnsActive === true
          ? 'active'
          : 'unavailable';

  return {
    hosts,
    lastScanAt: typeof obj.lastScanAt === 'number' ? obj.lastScanAt : null,
    mdnsActive: Boolean(obj.mdnsActive),
    mdnsAvailable: Boolean(obj.mdnsAvailable ?? obj.mdnsActive),
    mdnsDisabled: Boolean(obj.mdnsDisabled),
    status,
  };
}
