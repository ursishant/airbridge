import { serverUrl } from './serverUrl.ts';

export interface NearbyHost {
  displayName: string;
  roomName: string;
  hostname: string | null;
  ip: string | null;
  httpPort: number;
  httpsPort: number | null;
  url: string;
  mdnsUrl: string | null;
  httpsUrl: string | null;
  platform: string | null;
  os: string | null;
  reachable: boolean;
}

export interface NearbyScanResponse {
  ok: boolean;
  hosts: NearbyHost[];
  scannedAt: number;
  durationMs: number;
  cached: boolean;
  cooldownRemainingMs: number;
  warning: string | null;
  errorCode: string | null;
  error?: string;
}

export interface NearbyProbeResponse {
  ok: boolean;
  host?: NearbyHost;
  status?: string;
  code?: string;
  error?: string;
}

function getAuthHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
  try {
    const pin = sessionStorage.getItem('airbridge_office_pin');
    if (pin) {
      headers['X-AirBridge-Pin'] = pin;
    }
    const hostToken = sessionStorage.getItem('airbridge_host_token');
    if (hostToken) {
      headers['X-AirBridge-Host-Token'] = hostToken;
    }
  } catch {
    // Ignore storage access errors in restricted contexts
  }
  return headers;
}

export async function scanNearbyHosts(signal?: AbortSignal): Promise<NearbyScanResponse> {
  const res = await fetch(serverUrl('/api/nearby-hosts/scan'), {
    method: 'POST',
    headers: getAuthHeaders(),
    signal,
  });

  const data = (await res.json().catch(() => ({}))) as Partial<NearbyScanResponse>;
  if (!res.ok) {
    throw new Error(data.error || `Network scan failed (HTTP ${res.status})`);
  }

  return {
    ok: true,
    hosts: Array.isArray(data.hosts) ? data.hosts : [],
    scannedAt: typeof data.scannedAt === 'number' ? data.scannedAt : Date.now(),
    durationMs: typeof data.durationMs === 'number' ? data.durationMs : 0,
    cached: Boolean(data.cached),
    cooldownRemainingMs:
      typeof data.cooldownRemainingMs === 'number' ? data.cooldownRemainingMs : 0,
    warning: typeof data.warning === 'string' ? data.warning : null,
    errorCode: typeof data.errorCode === 'string' ? data.errorCode : null,
  };
}

export async function probeNearbyHost(
  address: string,
  signal?: AbortSignal
): Promise<NearbyProbeResponse> {
  const res = await fetch(serverUrl('/api/nearby-hosts/probe'), {
    method: 'POST',
    headers: getAuthHeaders(),
    body: JSON.stringify({ address: address.trim() }),
    signal,
  });

  const data = (await res.json().catch(() => ({}))) as Partial<NearbyProbeResponse>;
  if (!res.ok || !data.ok || !data.host) {
    return {
      ok: false,
      status: data.status,
      code: data.code,
      error: data.error || `Could not connect to ${address.trim()} (HTTP ${res.status})`,
    };
  }

  return {
    ok: true,
    host: data.host,
  };
}

export function getHostDisplayAddress(host: NearbyHost): string {
  if (host.hostname && host.httpPort) {
    return `${host.hostname}:${host.httpPort}`;
  }
  if (host.ip && host.httpPort) {
    return `${host.ip}:${host.httpPort}`;
  }
  return host.url.replace(/^https?:\/\//i, '');
}

export function resolveHostNavigationUrl(
  host: NearbyHost,
  currentProtocol: string = typeof window !== 'undefined' ? window.location.protocol : 'http:'
): string {
  if (currentProtocol === 'https:' && host.httpsUrl) {
    return host.httpsUrl;
  }
  return host.url;
}
