import { getAuthHeaders } from './device.ts';
import { serverOrigin, serverUrl } from './serverUrl.ts';

export interface PairingNetworkIp {
  interface: string;
  address: string;
  isWifi?: boolean;
  isEthernet?: boolean;
  isHotspot?: boolean;
}

export interface PairingServerInfo {
  primaryIp: string;
  allIps?: PairingNetworkIp[];
  port: number;
  httpsPort?: number | null;
}

export interface BuildPairingBaseUrlOptions {
  selectedIp?: string;
  useHttps?: boolean;
  fallbackOrigin?: string;
}

export async function mintJoinTicket(signal?: AbortSignal): Promise<string> {
  try {
    const res = await fetch(serverUrl('/api/office/join-ticket'), {
      method: 'POST',
      headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
      signal,
    });
    if (!res.ok) return '';
    const data = await res.json().catch(() => null);
    return typeof data?.ticket === 'string' ? data.ticket : '';
  } catch {
    return '';
  }
}

export function resolveActiveIp(
  serverInfo: Pick<PairingServerInfo, 'primaryIp' | 'allIps'> | null | undefined,
  selectedIp?: string
): string | undefined {
  if (selectedIp && serverInfo?.allIps?.some((ip) => ip.address === selectedIp)) {
    return selectedIp;
  }
  return serverInfo?.primaryIp;
}

export function buildPairingBaseUrl(
  serverInfo: PairingServerInfo | null | undefined,
  options: BuildPairingBaseUrlOptions = {}
): string {
  const { selectedIp, useHttps = false, fallbackOrigin } = options;
  const activeIp = resolveActiveIp(serverInfo, selectedIp);
  if (serverInfo && activeIp) {
    if (useHttps && serverInfo.httpsPort) {
      return `https://${activeIp}:${serverInfo.httpsPort}`;
    }
    return `http://${activeIp}:${serverInfo.port}`;
  }
  if (fallbackOrigin !== undefined) {
    return fallbackOrigin;
  }
  return typeof window !== 'undefined' ? serverOrigin() : '';
}

export function appendJoinTicket(baseUrl: string, ticket?: string): string {
  if (!baseUrl || !ticket) return baseUrl;
  const normalizedBase = baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl;
  return `${normalizedBase}/?ticket=${encodeURIComponent(ticket)}`;
}

export function formatPairingQrLabel(url?: string): string {
  return url
    ? `QR code to connect to AirBridge at ${url}`
    : 'QR code to connect to AirBridge';
}

export function formatNetworkIpOptionLabel(ip: PairingNetworkIp): string {
  const kind = ip.isHotspot
    ? 'Hotspot'
    : ip.isWifi
      ? 'Wi-Fi'
      : ip.isEthernet
        ? 'USB/LAN'
        : '';
  return kind ? `${ip.address} (${ip.interface}) ${kind}` : `${ip.address} (${ip.interface})`;
}
