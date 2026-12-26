import { translate } from '../i18n/locale.ts';
import type { SupportedLocale } from '../i18n/types.ts';
import { isAbortError } from './abortError.ts';
import { getAuthHeaders } from './device.ts';
import { serverOrigin, serverUrl } from './serverUrl.ts';

export type PairingProtocol = 'http' | 'https';
export type PairingAddressMode = 'mdns' | 'ip';

export const DEFAULT_JOIN_TICKET_TTL_MS = 5 * 60 * 1000;
export const TICKET_AUTO_REFRESH_LEAD_MS = 30 * 1000;
export const TICKET_EXPIRING_THRESHOLD_SECONDS = 30;
export const PAIRING_CREDENTIAL_CONSUMED_EVENT = 'airbridge_pairing_credential_consumed';

export interface PairingCredentialConsumedDetail {
  kind: 'code' | 'ticket';
  deviceName?: string;
  consumedAt?: number;
}

export type PairingTicketStatus = 'idle' | 'loading' | 'ready' | 'expiring' | 'expired' | 'error';

export interface MintJoinTicketSuccess {
  ok: true;
  ticket: string;
  expiresInMs: number;
  expiresAt: number;
}

export interface MintJoinTicketFailure {
  ok: false;
  ticket: '';
  expiresInMs: 0;
  expiresAt: null;
  error: string;
  aborted?: boolean;
}

export type MintJoinTicketResult = MintJoinTicketSuccess | MintJoinTicketFailure;

export interface MintPairingCodeSuccess {
  ok: true;
  code: string;
  expiresInMs: number;
  expiresAt: number;
}

export interface MintPairingCodeFailure {
  ok: false;
  code: '';
  expiresInMs: 0;
  expiresAt: null;
  error: string;
  aborted?: boolean;
}

export type MintPairingCodeResult = MintPairingCodeSuccess | MintPairingCodeFailure;

export interface PairingNetworkIp {
  interface: string;
  address: string;
  isWifi: boolean;
  isEthernet?: boolean;
  isHotspot?: boolean;
  isVirtual?: boolean;
  isVpn?: boolean;
}

export interface PairingServerInfo {
  primaryIp: string;
  allIps?: PairingNetworkIp[];
  port: number;
  httpsPort?: number | null;
  url?: string;
  httpsUrl?: string;
  localHostname?: string;
  mdnsUrl?: string;
  mdnsHttpsUrl?: string;
  mdnsActive?: boolean;
}

function normalizePublicOrigin(raw?: string): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return '';
    }
    return parsed.origin;
  } catch {
    return '';
  }
}

function resolvePublicOrigins(serverInfo: PairingServerInfo | null | undefined): {
  publicUrl: string;
  publicHttpsUrl: string;
} {
  if (!serverInfo) {
    return { publicUrl: '', publicHttpsUrl: '' };
  }
  const localHttpFallback =
    serverInfo.primaryIp && serverInfo.port
      ? normalizePublicOrigin(`http://${serverInfo.primaryIp}:${serverInfo.port}`)
      : '';
  const localHttpsFallback =
    serverInfo.primaryIp && serverInfo.httpsPort
      ? normalizePublicOrigin(`https://${serverInfo.primaryIp}:${serverInfo.httpsPort}`)
      : '';
  const normalizedUrl = normalizePublicOrigin(serverInfo.url);
  const normalizedHttpsUrl = normalizePublicOrigin(serverInfo.httpsUrl);
  return {
    publicUrl: normalizedUrl && normalizedUrl !== localHttpFallback ? normalizedUrl : '',
    publicHttpsUrl:
      normalizedHttpsUrl && normalizedHttpsUrl !== localHttpsFallback ? normalizedHttpsUrl : '',
  };
}

export function hasPairingHttps(serverInfo: PairingServerInfo | null | undefined): boolean {
  return Boolean(serverInfo?.httpsPort || normalizePublicOrigin(serverInfo?.httpsUrl));
}

export function resolveDefaultProtocol(
  serverInfo: PairingServerInfo | null | undefined
): PairingProtocol {
  if (!serverInfo) return 'http';
  const { publicUrl, publicHttpsUrl } = resolvePublicOrigins(serverInfo);
  if (publicUrl.startsWith('https://')) {
    return 'https';
  }
  if (publicHttpsUrl && !publicUrl.startsWith('http://')) {
    return 'https';
  }
  return 'http';
}

export function resolveDefaultAddressMode(
  serverInfo: PairingServerInfo | null | undefined
): PairingAddressMode {
  const { publicUrl, publicHttpsUrl } = resolvePublicOrigins(serverInfo);
  if (publicUrl || publicHttpsUrl) {
    return 'ip';
  }
  return serverInfo?.mdnsActive && serverInfo?.localHostname ? 'mdns' : 'ip';
}

interface MintPairingRequestOptions {
  path: string;
  body?: string;
  signal?: AbortSignal;
  now?: number;
  extractValue: (data: Record<string, unknown> | null) => string | null;
  invalidPayloadError: string;
  preferServerExpiresAt?: boolean;
}

type MintPairingRequestResult =
  | {
      ok: true;
      value: string;
      expiresInMs: number;
      expiresAt: number;
    }
  | {
      ok: false;
      expiresInMs: 0;
      expiresAt: null;
      error: string;
      aborted?: boolean;
    };

async function requestPairingMint(
  options: MintPairingRequestOptions
): Promise<MintPairingRequestResult> {
  const {
    path,
    body,
    signal,
    now = Date.now(),
    extractValue,
    invalidPayloadError,
    preferServerExpiresAt = false,
  } = options;

  try {
    const res = await fetch(serverUrl(path), {
      method: 'POST',
      headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
      ...(body !== undefined ? { body } : {}),
      ...(signal ? { signal } : {}),
    });
    const parsed: unknown = await res.json().catch(() => null);
    const data =
      parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;

    if (!res.ok) {
      const serverError =
        typeof data?.error === 'string' && data.error.trim().length > 0
          ? data.error.trim()
          : `HTTP ${res.status}`;
      return {
        ok: false,
        expiresInMs: 0,
        expiresAt: null,
        error: serverError,
      };
    }

    const value = extractValue(data);
    if (value === null) {
      return {
        ok: false,
        expiresInMs: 0,
        expiresAt: null,
        error: invalidPayloadError,
      };
    }

    const expiresInMs =
      typeof data?.expiresInMs === 'number' &&
      Number.isFinite(data.expiresInMs) &&
      data.expiresInMs > 0
        ? data.expiresInMs
        : DEFAULT_JOIN_TICKET_TTL_MS;
    const timestamp = Number.isFinite(now) ? now : Date.now();
    const expiresAt =
      preferServerExpiresAt &&
      typeof data?.expiresAt === 'number' &&
      Number.isFinite(data.expiresAt) &&
      data.expiresAt > timestamp
        ? data.expiresAt
        : timestamp + expiresInMs;

    return {
      ok: true,
      value,
      expiresInMs,
      expiresAt,
    };
  } catch (err) {
    const isAbort =
      Boolean(signal?.aborted) ||
      isAbortError(err);
    return {
      ok: false,
      expiresInMs: 0,
      expiresAt: null,
      error: isAbort
        ? 'Request aborted'
        : err instanceof Error && err.message
          ? err.message
          : 'Network error',
      ...(isAbort ? { aborted: true } : {}),
    };
  }
}

export async function mintJoinTicket(
  signal?: AbortSignal,
  now: number = Date.now()
): Promise<MintJoinTicketResult> {
  const result = await requestPairingMint({
    path: '/api/office/join-ticket',
    signal,
    now,
    extractValue: (data) =>
      typeof data?.ticket === 'string' && data.ticket.trim().length > 0
        ? data.ticket
        : null,
    invalidPayloadError: 'Invalid join ticket response',
  });

  if (!result.ok) {
    return {
      ok: false,
      ticket: '',
      expiresInMs: 0,
      expiresAt: null,
      error: result.error,
      ...(result.aborted ? { aborted: true } : {}),
    };
  }

  return {
    ok: true,
    ticket: result.value,
    expiresInMs: result.expiresInMs,
    expiresAt: result.expiresAt,
  };
}

export async function mintPairingCode(
  options: {
    force?: boolean;
    signal?: AbortSignal;
    now?: number;
  } = {}
): Promise<MintPairingCodeResult> {
  const { force = false, signal, now = Date.now() } = options;
  const result = await requestPairingMint({
    path: '/api/office/pairing-code',
    body: JSON.stringify(force ? { force: true } : {}),
    signal,
    now,
    extractValue: (data) => {
      const rawCode = typeof data?.code === 'string' ? data.code.replace(/\D/g, '') : '';
      return /^\d{6}$/.test(rawCode) ? rawCode : null;
    },
    invalidPayloadError: 'Invalid pairing code response',
    preferServerExpiresAt: true,
  });

  if (!result.ok) {
    return {
      ok: false,
      code: '',
      expiresInMs: 0,
      expiresAt: null,
      error: result.error,
      ...(result.aborted ? { aborted: true } : {}),
    };
  }

  return {
    ok: true,
    code: result.value,
    expiresInMs: result.expiresInMs,
    expiresAt: result.expiresAt,
  };
}

export function formatPairingCode(code: string): string {
  const digits = String(code || '').replace(/\D/g, '');
  if (digits.length !== 6) return digits;
  return `${digits.slice(0, 3)} ${digits.slice(3)}`;
}

export function buildJoinPathUrl(baseUrl: string): string {
  if (!baseUrl) return '';
  return `${baseUrl.replace(/\/+$/, '')}/join`;
}

export function computeRemainingSeconds(
  expiresAt: number | null,
  now: number = Date.now()
): number {
  if (expiresAt === null || !Number.isFinite(expiresAt)) return 0;
  const remainingMs = expiresAt - now;
  if (remainingMs <= 0) return 0;
  return Math.ceil(remainingMs / 1000);
}

export function computeAutoRefreshDelayMs(
  expiresAt: number | null,
  now: number = Date.now(),
  leadMs: number = TICKET_AUTO_REFRESH_LEAD_MS,
  ttlMs?: number
): number | null {
  if (expiresAt === null || !Number.isFinite(expiresAt)) return null;
  const effectiveLeadMs =
    typeof ttlMs === 'number' && Number.isFinite(ttlMs) && ttlMs > 0 && ttlMs <= leadMs
      ? Math.floor(ttlMs / 2)
      : leadMs;
  return Math.max(0, expiresAt - effectiveLeadMs - now);
}

export function derivePairingTicketStatus(params: {
  enabled: boolean;
  loading: boolean;
  ticket: string;
  expiresAt: number | null;
  remainingSeconds: number;
  error: string | null;
}): PairingTicketStatus {
  const { enabled, loading, ticket, expiresAt, remainingSeconds, error } = params;
  if (!enabled) return 'idle';
  if (error) return 'error';
  if (!ticket || expiresAt === null) {
    return loading ? 'loading' : 'expired';
  }
  if (remainingSeconds <= 0) return 'expired';
  if (remainingSeconds <= TICKET_EXPIRING_THRESHOLD_SECONDS) return 'expiring';
  return 'ready';
}

export function formatTicketCountdown(remainingSeconds: number): string {
  const clamped = Number.isFinite(remainingSeconds)
    ? Math.max(0, Math.floor(remainingSeconds))
    : 0;
  const minutes = Math.floor(clamped / 60);
  const seconds = clamped % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

export function resolvePairingUrl(
  baseUrl: string,
  options: {
    requiresTicket: boolean;
    ticket?: string | null;
  }
): string {
  if (!baseUrl) return '';
  if (options.requiresTicket) {
    const cleanTicket = typeof options.ticket === 'string' ? options.ticket.trim() : '';
    if (!cleanTicket) return '';
    return appendJoinTicket(baseUrl, cleanTicket);
  }
  return appendJoinTicket(baseUrl, options.ticket);
}

export function resolveActiveIp(
  serverInfo: PairingServerInfo | null | undefined,
  selectedIp?: string
): string {
  if (!serverInfo) return '';
  if (selectedIp && serverInfo.allIps?.some((ip) => ip.address === selectedIp)) {
    return selectedIp;
  }
  return serverInfo.primaryIp || '';
}

export function buildPairingBaseUrl(
  serverInfo: PairingServerInfo | null | undefined,
  options: {
    selectedIp?: string;
    protocol?: PairingProtocol;
    addressMode?: PairingAddressMode;
    fallbackOrigin?: string;
  } = {}
): string {
  const { selectedIp, protocol = 'http', addressMode, fallbackOrigin } = options;
  if (serverInfo) {
    const useHttps = protocol === 'https' && hasPairingHttps(serverInfo);
    const effectiveMode: PairingAddressMode = addressMode ?? resolveDefaultAddressMode(serverInfo);
    const localHostname = serverInfo.localHostname?.trim() || '';
    const hasManualIpOverride = Boolean(
      selectedIp && serverInfo.allIps?.some((ip) => ip.address === selectedIp)
    );
    const { publicUrl, publicHttpsUrl } = resolvePublicOrigins(serverInfo);

    if (!hasManualIpOverride && effectiveMode !== 'mdns') {
      if (useHttps) {
        if (publicHttpsUrl) return publicHttpsUrl;
        if (publicUrl.startsWith('https://')) return publicUrl;
      } else if (publicUrl) {
        return publicUrl;
      } else if (publicHttpsUrl) {
        return publicHttpsUrl;
      }
    }

    if (effectiveMode === 'mdns' && localHostname) {
      if (useHttps) {
        if (serverInfo.mdnsHttpsUrl) return serverInfo.mdnsHttpsUrl;
        if (serverInfo.httpsPort) return `https://${localHostname}:${serverInfo.httpsPort}`;
      }
      return serverInfo.mdnsUrl || `http://${localHostname}:${serverInfo.port}`;
    }

    const activeIp = resolveActiveIp(serverInfo, selectedIp);
    if (activeIp) {
      return useHttps && serverInfo.httpsPort
        ? `https://${activeIp}:${serverInfo.httpsPort}`
        : `http://${activeIp}:${serverInfo.port}`;
    }
  }
  if (fallbackOrigin !== undefined) {
    return fallbackOrigin;
  }
  return typeof window !== 'undefined' ? serverOrigin() : '';
}

export function derivePairingConnectionState(
  serverInfo: PairingServerInfo | null | undefined,
  options: {
    selectedIp?: string;
    protocolOverride?: PairingProtocol | null;
    addressModeOverride?: PairingAddressMode | null;
    fallbackOrigin?: string;
  } = {}
): {
  hasHttps: boolean;
  protocol: PairingProtocol;
  useHttps: boolean;
  hasMdns: boolean;
  addressMode: PairingAddressMode;
  useMdns: boolean;
  activeIp: string;
  fallbackIpPort: string;
  baseUrl: string;
  joinUrl: string;
} {
  const { selectedIp = '', protocolOverride = null, addressModeOverride = null, fallbackOrigin } =
    options;
  const hasHttps = hasPairingHttps(serverInfo);
  const defaultProtocol = resolveDefaultProtocol(serverInfo);
  const protocol: PairingProtocol = hasHttps ? (protocolOverride ?? defaultProtocol) : 'http';
  const useHttps = hasHttps && protocol === 'https';
  const hasMdns = Boolean(serverInfo?.mdnsActive && serverInfo?.localHostname);
  const defaultAddressMode = resolveDefaultAddressMode(serverInfo);
  const addressMode: PairingAddressMode = hasMdns
    ? (addressModeOverride ?? defaultAddressMode)
    : 'ip';
  const useMdns = hasMdns && addressMode === 'mdns';
  const activeIp = resolveActiveIp(serverInfo, selectedIp);
  const activePort = useHttps ? serverInfo?.httpsPort : serverInfo?.port;
  const fallbackIpPort = activeIp && activePort ? `${activeIp}:${activePort}` : '';
  const baseUrl = buildPairingBaseUrl(serverInfo, {
    selectedIp,
    protocol,
    addressMode,
    ...(fallbackOrigin !== undefined ? { fallbackOrigin } : {}),
  });
  const joinUrl = buildJoinPathUrl(baseUrl);
  return {
    hasHttps,
    protocol,
    useHttps,
    hasMdns,
    addressMode,
    useMdns,
    activeIp,
    fallbackIpPort,
    baseUrl,
    joinUrl,
  };
}

export function appendJoinTicket(baseUrl: string, ticket?: string | null): string {
  if (!baseUrl || !ticket) return baseUrl;
  const normalizedBase = baseUrl.replace(/\/+$/, '');
  return `${normalizedBase}/?ticket=${encodeURIComponent(ticket)}`;
}

export function formatPairingQrLabel(
  url?: string,
  locale: SupportedLocale = 'en'
): string {
  return url
    ? translate(locale, 'pairing.qrConnectAt', { url })
    : translate(locale, 'pairing.qrConnect');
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
