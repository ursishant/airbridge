import { translate } from '../i18n/locale.ts';
import type { SupportedLocale } from '../i18n/types.ts';
import { getAuthHeaders } from './device.ts';
import { serverOrigin, serverUrl } from './serverUrl.ts';

export type PairingProtocol = 'http' | 'https';
export type PairingAddressMode = 'mdns' | 'ip';

export const DEFAULT_JOIN_TICKET_TTL_MS = 5 * 60 * 1000;
export const TICKET_AUTO_REFRESH_LEAD_MS = 30 * 1000;
export const TICKET_EXPIRING_THRESHOLD_SECONDS = 30;
export const TRUSTED_HTTPS_PROBE_TIMEOUT_MS = 2500;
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

export interface PairingTrustedHttpsStatus {
  status?: string;
  active?: boolean;
  hostname?: string | null;
  wildcardDomain?: string | null;
  issuer?: string | null;
  validTo?: string | null;
  dnsReachable?: boolean | null;
  dnsRebindingBlocked?: boolean;
  fallbackReason?: string | null;
}

export interface PairingServerInfo {
  primaryIp: string;
  allIps?: PairingNetworkIp[];
  port: number;
  httpsPort?: number | null;
  trustedHostname?: string;
  trustedHttpsUrl?: string;
  trustedHttpsActive?: boolean;
  tls?: {
    trustedHttps?: PairingTrustedHttpsStatus;
  };
  localHostname?: string;
  mdnsUrl?: string;
  mdnsHttpsUrl?: string;
  mdnsActive?: boolean;
}

export function isPrivateLanIpv4(ip: string | null | undefined): boolean {
  if (typeof ip !== 'string') return false;
  const parts = ip.trim().split('.');
  if (parts.length !== 4) return false;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return false;
    if (part.length > 1 && part.startsWith('0')) return false;
    const num = Number(part);
    if (!Number.isInteger(num) || num < 0 || num > 255) return false;
    octets.push(num);
  }
  if (octets[0] === 10) return true;
  if (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) return true;
  if (octets[0] === 192 && octets[1] === 168) return true;
  return false;
}

export function hasActiveTrustedHttps(
  serverInfo: PairingServerInfo | null | undefined
): boolean {
  return Boolean(
    serverInfo?.httpsPort &&
      serverInfo?.trustedHttpsActive &&
      serverInfo?.trustedHttpsUrl
  );
}

export function resolveDefaultProtocol(
  serverInfo: PairingServerInfo | null | undefined
): PairingProtocol {
  return hasActiveTrustedHttps(serverInfo) ? 'https' : 'http';
}

export function buildTrustedLanHttpsUrlForIp(
  serverInfo: PairingServerInfo | null | undefined,
  ip?: string
): string | null {
  if (!hasActiveTrustedHttps(serverInfo) || !serverInfo?.httpsPort) {
    return null;
  }
  const targetIp = ip || serverInfo.primaryIp;
  const wildcard = serverInfo.tls?.trustedHttps?.wildcardDomain?.trim().toLowerCase();
  if (targetIp && isPrivateLanIpv4(targetIp) && wildcard && wildcard.startsWith('*.')) {
    const ipLabel = targetIp.trim().replace(/\./g, '-');
    return `https://${ipLabel}.${wildcard.slice(2)}:${serverInfo.httpsPort}`;
  }
  if (serverInfo.trustedHttpsUrl && (!ip || ip === serverInfo.primaryIp)) {
    return serverInfo.trustedHttpsUrl;
  }
  return null;
}

export async function probeTrustedHttpsReachable(
  origin: string,
  options: {
    timeoutMs?: number;
    signal?: AbortSignal;
    fetchImpl?: typeof fetch;
  } = {}
): Promise<boolean> {
  if (!origin) return false;
  const {
    timeoutMs = TRUSTED_HTTPS_PROBE_TIMEOUT_MS,
    signal,
    fetchImpl = fetch,
  } = options;
  const controller = new AbortController();
  const handleExternalAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) return false;
    signal.addEventListener('abort', handleExternalAbort, { once: true });
  }
  const timer = globalThis.setTimeout(
    () => controller.abort(),
    Math.max(100, timeoutMs)
  );
  try {
    const normalized = origin.replace(/\/+$/, '');
    await fetchImpl(`${normalized}/api/info`, {
      mode: 'no-cors',
      cache: 'no-store',
      signal: controller.signal,
    });
    return true;
  } catch {
    return false;
  } finally {
    globalThis.clearTimeout(timer);
    if (signal) {
      signal.removeEventListener('abort', handleExternalAbort);
    }
  }
}

export function resolveDefaultAddressMode(
  serverInfo: PairingServerInfo | null | undefined
): PairingAddressMode {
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
      (err instanceof Error && err.name === 'AbortError');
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
    useTrustedHttps?: boolean;
    fallbackOrigin?: string;
  } = {}
): string {
  const {
    selectedIp,
    protocol,
    addressMode,
    useTrustedHttps,
    fallbackOrigin,
  } = options;
  if (serverInfo) {
    const effectiveProtocol: PairingProtocol =
      protocol ?? resolveDefaultProtocol(serverInfo);
    const useHttps = effectiveProtocol === 'https' && Boolean(serverInfo.httpsPort);
    const activeIp = resolveActiveIp(serverInfo, selectedIp);
    const shouldUseTrustedHttps =
      useHttps &&
      (useTrustedHttps ?? (addressMode === undefined && hasActiveTrustedHttps(serverInfo)));

    if (shouldUseTrustedHttps) {
      const trustedUrl = buildTrustedLanHttpsUrlForIp(serverInfo, activeIp);
      if (trustedUrl) {
        return trustedUrl;
      }
    }

    const effectiveMode: PairingAddressMode = addressMode ?? resolveDefaultAddressMode(serverInfo);
    const localHostname = serverInfo.localHostname?.trim() || '';

    if (effectiveMode === 'mdns' && localHostname) {
      if (useHttps) {
        return serverInfo.mdnsHttpsUrl || `https://${localHostname}:${serverInfo.httpsPort}`;
      }
      return serverInfo.mdnsUrl || `http://${localHostname}:${serverInfo.port}`;
    }

    if (activeIp) {
      return useHttps
        ? `https://${activeIp}:${serverInfo.httpsPort}`
        : `http://${activeIp}:${serverInfo.port}`;
    }
  }
  if (fallbackOrigin !== undefined) {
    return fallbackOrigin;
  }
  return typeof window !== 'undefined' ? serverOrigin() : '';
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
