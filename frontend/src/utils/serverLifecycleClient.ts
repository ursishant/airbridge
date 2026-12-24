import { serverOrigin } from './serverUrl.ts';

export interface ServerRuntimeTarget {
  httpPort: number;
  httpsPort: number | null;
  httpsEnabled: boolean;
}

export interface LocationLike {
  protocol: string;
  hostname: string;
  origin: string;
  pathname: string;
  search: string;
  hash: string;
}

export interface ServerRedirectTarget {
  currentOrigin: string;
  nextOrigin: string;
  nextUrl: string;
  nextProtocol: 'http:' | 'https:';
  nextPort: number;
  isSameOrigin: boolean;
  isExtension: boolean;
}

export interface ServerMigrationState {
  status: 'probing' | 'manual_required';
  targetOrigin: string;
  targetUrl: string;
  httpPort: number;
  httpsPort: number | null;
  httpsEnabled: boolean;
}

export interface ProbeOriginOptions {
  isSameOrigin?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

export interface WaitForOriginOptions {
  isSameOrigin?: boolean;
  initialDelayMs?: number;
  backoffMs?: readonly number[];
  maxDurationMs?: number;
  probeTimeoutMs?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  delayImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
  nowImpl?: () => number;
}

export type HostRestartVerificationResult =
  | { status: 'target_reachable'; target: ServerRedirectTarget }
  | { status: 'rolled_back'; target: ServerRedirectTarget }
  | { status: 'unreachable'; target: ServerRedirectTarget }
  | { status: 'aborted'; target: ServerRedirectTarget };

export const HOST_RESTART_PROBE_BACKOFF_MS = [180, 220, 300, 400, 500] as const;
export const PEER_MIGRATION_PROBE_BACKOFF_MS = [250, 500, 1000, 1500, 2000] as const;

export function formatHostnameForUrl(hostname: string): string {
  const clean = String(hostname || '').trim() || 'localhost';
  const unwrapped = clean.replace(/^\[|\]$/g, '');
  return unwrapped.includes(':') ? `[${unwrapped}]` : unwrapped;
}

export function buildServerRedirectTarget(
  targetRuntime: ServerRuntimeTarget,
  locationLike?: LocationLike,
  extensionFallbackOrigin?: string
): ServerRedirectTarget {
  const loc: LocationLike =
    locationLike ??
    (typeof window !== 'undefined'
      ? {
          protocol: window.location.protocol,
          hostname: window.location.hostname,
          origin: window.location.origin,
          pathname: window.location.pathname,
          search: window.location.search,
          hash: window.location.hash,
        }
      : {
          protocol: 'http:',
          hostname: 'localhost',
          origin: 'http://localhost:5050',
          pathname: '/',
          search: '',
          hash: '',
        });

  const isExtension = loc.protocol === 'chrome-extension:';
  let currentOrigin = loc.origin;
  let baseProtocol = loc.protocol;
  let baseHostname = loc.hostname || 'localhost';

  if (isExtension) {
    const resolvedFallback =
      extensionFallbackOrigin ??
      (typeof window !== 'undefined' ? serverOrigin() : 'http://localhost:5050');
    const parsed = new URL(resolvedFallback);
    currentOrigin = parsed.origin;
    baseProtocol = parsed.protocol;
    baseHostname = parsed.hostname || 'localhost';
  }

  const safeHttpPort =
    Number.isInteger(targetRuntime.httpPort) && targetRuntime.httpPort > 0 && targetRuntime.httpPort <= 65535
      ? targetRuntime.httpPort
      : 5050;
  const safeHttpsPort =
    targetRuntime.httpsEnabled &&
    typeof targetRuntime.httpsPort === 'number' &&
    Number.isInteger(targetRuntime.httpsPort) &&
    targetRuntime.httpsPort > 0 &&
    targetRuntime.httpsPort <= 65535
      ? targetRuntime.httpsPort
      : null;

  const isCurrentHttps = baseProtocol === 'https:';
  const useHttps = Boolean(isCurrentHttps && targetRuntime.httpsEnabled && safeHttpsPort);
  const nextProtocol: 'http:' | 'https:' = useHttps ? 'https:' : 'http:';
  const nextPort = useHttps && safeHttpsPort ? safeHttpsPort : safeHttpPort;
  const formattedHost = formatHostnameForUrl(baseHostname);
  const nextOrigin = `${nextProtocol}//${formattedHost}:${nextPort}`;
  const pathSuffix = isExtension
    ? '/'
    : `${loc.pathname || '/'}${loc.search || ''}${loc.hash || ''}`;
  const nextUrl = `${nextOrigin}${pathSuffix}`;

  return {
    currentOrigin,
    nextOrigin,
    nextUrl,
    nextProtocol,
    nextPort,
    isSameOrigin: currentOrigin === nextOrigin,
    isExtension,
  };
}

export function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, Math.max(0, ms));
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function probeServerOrigin(
  origin: string,
  options: ProbeOriginOptions = {}
): Promise<boolean> {
  const {
    isSameOrigin = false,
    timeoutMs = 1500,
    signal,
    fetchImpl = fetch,
  } = options;

  if (signal?.aborted) return false;

  const controller = new AbortController();
  const onOuterAbort = () => controller.abort();
  signal?.addEventListener('abort', onOuterAbort, { once: true });

  const timer = setTimeout(() => controller.abort(), Math.max(100, timeoutMs));
  try {
    const res = await fetchImpl(`${origin}/api/info`, {
      mode: isSameOrigin ? 'same-origin' : 'no-cors',
      cache: 'no-store',
      signal: controller.signal,
    });
    if (isSameOrigin) {
      return Boolean(res && res.ok);
    }
    return Boolean(res);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onOuterAbort);
  }
}

export async function waitForServerOrigin(
  origin: string,
  options: WaitForOriginOptions = {}
): Promise<{ reachable: boolean; aborted: boolean }> {
  const {
    isSameOrigin = false,
    initialDelayMs = 180,
    backoffMs = HOST_RESTART_PROBE_BACKOFF_MS,
    maxDurationMs = 4500,
    probeTimeoutMs = 1200,
    signal,
    fetchImpl = fetch,
    delayImpl = abortableDelay,
    nowImpl = () => Date.now(),
  } = options;

  if (signal?.aborted) {
    return { reachable: false, aborted: true };
  }

  const deadline = nowImpl() + Math.max(200, maxDurationMs);

  if (initialDelayMs > 0) {
    await delayImpl(initialDelayMs, signal);
    if (signal?.aborted) {
      return { reachable: false, aborted: true };
    }
  }

  let attempt = 0;
  while (nowImpl() < deadline) {
    if (signal?.aborted) {
      return { reachable: false, aborted: true };
    }
    const remainingMs = Math.max(100, deadline - nowImpl());
    const ok = await probeServerOrigin(origin, {
      isSameOrigin,
      timeoutMs: Math.min(probeTimeoutMs, remainingMs),
      signal,
      fetchImpl,
    });
    if (signal?.aborted) {
      return { reachable: false, aborted: true };
    }
    if (ok) {
      return { reachable: true, aborted: false };
    }

    const waitMs = backoffMs[Math.min(attempt, backoffMs.length - 1)] ?? 250;
    attempt += 1;
    const sleepMs = Math.min(waitMs, Math.max(0, deadline - nowImpl()));
    if (sleepMs <= 0) break;
    await delayImpl(sleepMs, signal);
  }

  return { reachable: false, aborted: Boolean(signal?.aborted) };
}

export async function verifyHostRestartTransition(
  target: ServerRedirectTarget,
  options: Omit<WaitForOriginOptions, 'isSameOrigin'> & {
    rollbackProbeTimeoutMs?: number;
  } = {}
): Promise<HostRestartVerificationResult> {
  const {
    rollbackProbeTimeoutMs = 1500,
    signal,
    fetchImpl = fetch,
    ...waitOptions
  } = options;

  const targetResult = await waitForServerOrigin(target.nextOrigin, {
    ...waitOptions,
    isSameOrigin: target.isSameOrigin,
    signal,
    fetchImpl,
  });

  if (targetResult.aborted) {
    return { status: 'aborted', target };
  }

  if (targetResult.reachable) {
    return { status: 'target_reachable', target };
  }

  if (!target.isSameOrigin) {
    const currentReachable = await probeServerOrigin(target.currentOrigin, {
      isSameOrigin: true,
      timeoutMs: rollbackProbeTimeoutMs,
      signal,
      fetchImpl,
    });
    if (signal?.aborted) {
      return { status: 'aborted', target };
    }
    if (currentReachable) {
      return { status: 'rolled_back', target };
    }
  }

  return { status: 'unreachable', target };
}

export async function runPeerServerMigration(
  targetRuntime: ServerRuntimeTarget,
  options: {
    signal?: AbortSignal;
    onStateChange: (state: ServerMigrationState) => void;
    onSameOriginReady: () => void;
    onRolledBack: () => void;
    onRedirect?: (nextUrl: string) => void;
  }
): Promise<void> {
  const { signal, onStateChange, onSameOriginReady, onRolledBack, onRedirect } = options;
  const target = buildServerRedirectTarget(targetRuntime);
  const probingState: ServerMigrationState = {
    status: 'probing',
    targetOrigin: target.nextOrigin,
    targetUrl: target.nextUrl,
    httpPort: targetRuntime.httpPort,
    httpsPort: targetRuntime.httpsPort,
    httpsEnabled: targetRuntime.httpsEnabled,
  };
  onStateChange(probingState);

  const verification = await verifyHostRestartTransition(target, {
    initialDelayMs: 250,
    backoffMs: PEER_MIGRATION_PROBE_BACKOFF_MS,
    maxDurationMs: 7500,
    probeTimeoutMs: 1500,
    rollbackProbeTimeoutMs: 1500,
    signal,
  });

  if (verification.status === 'aborted' || signal?.aborted) {
    return;
  }

  if (verification.status === 'target_reachable') {
    if (target.isSameOrigin) {
      onSameOriginReady();
    } else if (onRedirect) {
      onRedirect(target.nextUrl);
    } else if (typeof window !== 'undefined') {
      window.location.assign(target.nextUrl);
    }
    return;
  }

  if (verification.status === 'rolled_back') {
    onRolledBack();
    return;
  }

  onStateChange({ ...probingState, status: 'manual_required' });
}
