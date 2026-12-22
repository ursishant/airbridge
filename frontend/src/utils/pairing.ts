import { translate } from '../i18n/locale.ts';
import type { SupportedLocale } from '../i18n/types.ts';
import { getAuthHeaders } from './device.ts';
import { serverOrigin, serverUrl } from './serverUrl.ts';

export type PairingProtocol = 'http' | 'https';
export type PairingAddressMode = 'mdns' | 'ip';

export const DEFAULT_JOIN_TICKET_TTL_MS = 5 * 60 * 1000;
export const TICKET_AUTO_REFRESH_LEAD_MS = 30 * 1000;
export const TICKET_EXPIRING_THRESHOLD_SECONDS = 30;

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
  localHostname?: string;
  mdnsUrl?: string;
  mdnsHttpsUrl?: string;
  mdnsActive?: boolean;
}

export function resolveDefaultAddressMode(
  serverInfo: PairingServerInfo | null | undefined
): PairingAddressMode {
  return serverInfo?.mdnsActive && serverInfo?.localHostname ? 'mdns' : 'ip';
}

export async function mintJoinTicket(
  signal?: AbortSignal,
  now: number = Date.now()
): Promise<MintJoinTicketResult> {
  try {
    const res = await fetch(serverUrl('/api/office/join-ticket'), {
      method: 'POST',
      headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
      ...(signal ? { signal } : {}),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      const serverError =
        typeof data?.error === 'string' && data.error.trim().length > 0
          ? data.error.trim()
          : `HTTP ${res.status}`;
      return {
        ok: false,
        ticket: '',
        expiresInMs: 0,
        expiresAt: null,
        error: serverError,
      };
    }
    if (typeof data?.ticket !== 'string' || data.ticket.trim().length === 0) {
      return {
        ok: false,
        ticket: '',
        expiresInMs: 0,
        expiresAt: null,
        error: 'Invalid join ticket response',
      };
    }
    const expiresInMs =
      typeof data.expiresInMs === 'number' &&
      Number.isFinite(data.expiresInMs) &&
      data.expiresInMs > 0
        ? data.expiresInMs
        : DEFAULT_JOIN_TICKET_TTL_MS;
    const timestamp = Number.isFinite(now) ? now : Date.now();
    return {
      ok: true,
      ticket: data.ticket,
      expiresInMs,
      expiresAt: timestamp + expiresInMs,
    };
  } catch (err) {
    const isAbort =
      Boolean(signal?.aborted) ||
      (err instanceof Error && err.name === 'AbortError');
    return {
      ok: false,
      ticket: '',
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
    const useHttps = protocol === 'https' && Boolean(serverInfo.httpsPort);
    const effectiveMode: PairingAddressMode = addressMode ?? resolveDefaultAddressMode(serverInfo);
    const localHostname = serverInfo.localHostname?.trim() || '';

    if (effectiveMode === 'mdns' && localHostname) {
      if (useHttps) {
        return serverInfo.mdnsHttpsUrl || `https://${localHostname}:${serverInfo.httpsPort}`;
      }
      return serverInfo.mdnsUrl || `http://${localHostname}:${serverInfo.port}`;
    }

    const activeIp = resolveActiveIp(serverInfo, selectedIp);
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

export const RECENT_MANUAL_HOSTS_STORAGE_KEY = 'airbridge_recent_manual_hosts';
export const MAX_RECENT_MANUAL_HOSTS = 5;
const DEFAULT_HTTP_PORT = 5050;
const IPV4_PATTERN =
  /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

export interface RecentManualHost {
  origin: string;
  lastUsedAt: number;
}

export type ManualConnectErrorCode =
  | 'empty'
  | 'invalidOctet'
  | 'invalidAddress'
  | 'noSubnet';

export type ManualConnectParseResult =
  | {
      ok: true;
      mode: 'shorthand';
      octet: number;
      candidates: string[];
    }
  | {
      ok: true;
      mode: 'direct';
      candidates: [string];
    }
  | {
      ok: false;
      errorCode: ManualConnectErrorCode;
    };

export function isValidIpv4(value: string | null | undefined): boolean {
  if (typeof value !== 'string') return false;
  return IPV4_PATTERN.test(value.trim());
}

export function deriveIpv4Shorthand(ip: string | null | undefined): string | null {
  if (!isValidIpv4(ip)) return null;
  const parts = ip!.trim().split('.');
  return `#${parts[3]}`;
}

export function extractIpv4SubnetPrefix(ip: string | null | undefined): string | null {
  if (!isValidIpv4(ip)) return null;
  const parts = ip!.trim().split('.');
  return `${parts[0]}.${parts[1]}.${parts[2]}`;
}

export function extractLocalIpv4Subnets(
  serverInfo: PairingServerInfo | null | undefined,
  activeIp?: string,
  currentOrigin?: string
): string[] {
  const prefixes: string[] = [];
  const pushIp = (candidate: string | null | undefined) => {
    const prefix = extractIpv4SubnetPrefix(candidate);
    if (prefix && !prefixes.includes(prefix)) {
      prefixes.push(prefix);
    }
  };

  pushIp(activeIp);
  pushIp(serverInfo?.primaryIp);

  const allIps = serverInfo?.allIps ?? [];
  for (const entry of allIps) {
    if (!entry.isVirtual && !entry.isVpn) {
      pushIp(entry.address);
    }
  }
  for (const entry of allIps) {
    if (entry.isVirtual || entry.isVpn) {
      pushIp(entry.address);
    }
  }

  if (prefixes.length === 0) {
    const originToInspect =
      currentOrigin ??
      (typeof window !== 'undefined' ? window.location?.origin : undefined);
    if (originToInspect) {
      try {
        const parsed = new URL(originToInspect);
        pushIp(parsed.hostname);
      } catch {}
    }
  }

  return prefixes;
}

function parsePortNumber(rawPort: string): number | null {
  if (!/^\d{1,5}$/.test(rawPort)) return null;
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return port;
}

function isValidHostname(host: string): boolean {
  if (!host || host.length > 253) return false;
  const labels = host.split('.');
  for (const label of labels) {
    if (
      label.length === 0 ||
      label.length > 63 ||
      label.startsWith('-') ||
      label.endsWith('-') ||
      !/^[a-zA-Z0-9-]+$/.test(label)
    ) {
      return false;
    }
  }
  return true;
}

export function parseManualConnectInput(
  rawInput: string,
  options: {
    serverInfo?: PairingServerInfo | null;
    activeIp?: string;
    useHttps?: boolean;
    currentOrigin?: string;
  } = {}
): ManualConnectParseResult {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return { ok: false, errorCode: 'empty' };
  }

  const { serverInfo, activeIp, useHttps = false, currentOrigin } = options;
  const effectiveHttps =
    useHttps && Boolean(serverInfo?.httpsPort)
      ? true
      : useHttps && !serverInfo
        ? true
        : false;
  const defaultProtocol = effectiveHttps ? 'https' : 'http';
  const defaultPort = effectiveHttps
    ? (serverInfo?.httpsPort ?? DEFAULT_HTTP_PORT)
    : (serverInfo?.port ?? DEFAULT_HTTP_PORT);

  if (trimmed.startsWith('#')) {
    const match = /^#(\d{1,3})(?::(\d{1,5}))?$/.exec(trimmed);
    if (!match) {
      return { ok: false, errorCode: 'invalidOctet' };
    }
    const octet = Number(match[1]);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) {
      return { ok: false, errorCode: 'invalidOctet' };
    }
    let port = defaultPort;
    if (match[2] !== undefined) {
      const parsedPort = parsePortNumber(match[2]);
      if (parsedPort === null) {
        return { ok: false, errorCode: 'invalidAddress' };
      }
      port = parsedPort;
    }

    const subnets = extractLocalIpv4Subnets(serverInfo, activeIp, currentOrigin);
    if (subnets.length === 0) {
      return { ok: false, errorCode: 'noSubnet' };
    }

    const candidates = subnets.map((prefix) => `${defaultProtocol}://${prefix}.${octet}:${port}`);
    return {
      ok: true,
      mode: 'shorthand',
      octet,
      candidates,
    };
  }

  if (/\s/.test(trimmed)) {
    return { ok: false, errorCode: 'invalidAddress' };
  }

  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//.exec(trimmed);
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase();
    if (scheme !== 'http' && scheme !== 'https') {
      return { ok: false, errorCode: 'invalidAddress' };
    }
    try {
      const parsed = new URL(trimmed);
      if (!parsed.hostname) {
        return { ok: false, errorCode: 'invalidAddress' };
      }
      if (/^[\d.]+$/.test(parsed.hostname) && !isValidIpv4(parsed.hostname)) {
        return { ok: false, errorCode: 'invalidAddress' };
      }
      return {
        ok: true,
        mode: 'direct',
        candidates: [parsed.origin],
      };
    } catch {
      return { ok: false, errorCode: 'invalidAddress' };
    }
  }

  if (trimmed.includes('/') || trimmed.includes('?') || trimmed.includes('#')) {
    return { ok: false, errorCode: 'invalidAddress' };
  }

  let hostPart = trimmed;
  let explicitPort: number | null = null;
  const colonIdx = trimmed.lastIndexOf(':');
  if (colonIdx > 0 && !trimmed.includes(']')) {
    const maybePort = trimmed.slice(colonIdx + 1);
    const parsedPort = parsePortNumber(maybePort);
    if (parsedPort === null) {
      return { ok: false, errorCode: 'invalidAddress' };
    }
    explicitPort = parsedPort;
    hostPart = trimmed.slice(0, colonIdx);
  }

  if (!hostPart) {
    return { ok: false, errorCode: 'invalidAddress' };
  }

  if (/^[\d.]+$/.test(hostPart)) {
    if (!isValidIpv4(hostPart)) {
      return { ok: false, errorCode: 'invalidAddress' };
    }
  } else if (!isValidHostname(hostPart)) {
    return { ok: false, errorCode: 'invalidAddress' };
  }

  const finalPort = explicitPort ?? defaultPort;
  try {
    const parsed = new URL(`${defaultProtocol}://${hostPart}:${finalPort}`);
    return {
      ok: true,
      mode: 'direct',
      candidates: [parsed.origin],
    };
  } catch {
    return { ok: false, errorCode: 'invalidAddress' };
  }
}

export async function probeManualConnectCandidates(
  candidates: string[],
  options: {
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
  } = {}
): Promise<string | null> {
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0];

  const { timeoutMs = 1200, fetchImpl = globalThis.fetch } = options;
  if (typeof fetchImpl !== 'function') {
    return candidates[0];
  }

  const controllers = candidates.map(() => new AbortController());
  const timers = controllers.map((controller) =>
    setTimeout(() => controller.abort(), timeoutMs)
  );

  try {
    const winner = await Promise.any(
      candidates.map(async (origin, index) => {
        const res = await fetchImpl(`${origin}/api/info`, {
          method: 'GET',
          signal: controllers[index].signal,
        });
        if (!res.ok && res.status !== 401 && res.status !== 403) {
          throw new Error(`HTTP ${res.status}`);
        }
        return origin;
      })
    );
    return winner;
  } catch {
    return candidates[0];
  } finally {
    for (const timer of timers) {
      clearTimeout(timer);
    }
    for (const controller of controllers) {
      controller.abort();
    }
  }
}

function getDefaultStorage(storage?: Storage | null): Storage | null {
  if (storage !== undefined) return storage;
  try {
    return typeof globalThis !== 'undefined' && 'localStorage' in globalThis
      ? globalThis.localStorage
      : null;
  } catch {
    return null;
  }
}

function normalizeHttpOrigin(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export function loadRecentManualHosts(storage?: Storage | null): RecentManualHost[] {
  const store = getDefaultStorage(storage);
  if (!store) return [];
  try {
    const raw = store.getItem(RECENT_MANUAL_HOSTS_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];

    const deduped = new Map<string, RecentManualHost>();
    for (const entry of parsed) {
      if (!entry || typeof entry !== 'object') continue;
      const record = entry as Record<string, unknown>;
      const origin = normalizeHttpOrigin(record.origin);
      const lastUsedAt =
        typeof record.lastUsedAt === 'number' && Number.isFinite(record.lastUsedAt)
          ? record.lastUsedAt
          : 0;
      if (!origin) continue;
      const key = origin.toLowerCase();
      const existing = deduped.get(key);
      if (!existing || lastUsedAt > existing.lastUsedAt) {
        deduped.set(key, { origin, lastUsedAt });
      }
    }

    return Array.from(deduped.values())
      .sort((a, b) => b.lastUsedAt - a.lastUsedAt)
      .slice(0, MAX_RECENT_MANUAL_HOSTS);
  } catch {
    return [];
  }
}

export function saveRecentManualHost(
  originInput: string,
  now: number = Date.now(),
  storage?: Storage | null
): RecentManualHost[] {
  const origin = normalizeHttpOrigin(originInput);
  const existing = loadRecentManualHosts(storage);
  if (!origin) return existing;

  const timestamp = Number.isFinite(now) ? now : Date.now();
  const next: RecentManualHost[] = [
    { origin, lastUsedAt: timestamp },
    ...existing.filter((item) => item.origin.toLowerCase() !== origin.toLowerCase()),
  ].slice(0, MAX_RECENT_MANUAL_HOSTS);

  const store = getDefaultStorage(storage);
  if (store) {
    try {
      store.setItem(RECENT_MANUAL_HOSTS_STORAGE_KEY, JSON.stringify(next));
    } catch {}
  }

  return next;
}

export function formatRecentHostLabel(origin: string): string {
  try {
    const parsed = new URL(origin);
    const shorthand = deriveIpv4Shorthand(parsed.hostname);
    return shorthand ? `${parsed.host} · ${shorthand}` : parsed.host;
  } catch {
    return origin.replace(/^https?:\/\//, '');
  }
}

