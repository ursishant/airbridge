export const WS_CLOSE_SERVER_RESTARTING = 4005;
export const WS_CLOSE_SERVER_STOPPING = 4006;

export interface RestartLocationLike {
  protocol: string;
  hostname: string;
  origin?: string;
  pathname: string;
  search: string;
  hash: string;
}

export interface ServerRestartPayload {
  httpPort?: number | string | null;
  httpsPort?: number | string | null;
  httpsEnabled?: boolean;
}

export interface ResolvedRestartTarget {
  httpPort: number;
  httpsPort: number | null;
  httpsEnabled: boolean;
  targetOrigin: string;
  targetUrl: string;
  fallbackHttpOrigin: string;
  fallbackHttpUrl: string;
  isHttpsTarget: boolean;
  isSameOrigin: boolean;
}

function normalizePort(value: number | string | null | undefined): number | null {
  const num = Number(value);
  if (!Number.isInteger(num) || num < 1 || num > 65535) return null;
  return num;
}

function formatHostForUrl(hostname: string): string {
  const host = hostname || 'localhost';
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

export function resolveRestartTarget(
  location: RestartLocationLike,
  payload: ServerRestartPayload
): ResolvedRestartTarget {
  const httpPort = normalizePort(payload.httpPort) ?? 5050;
  const parsedHttpsPort = normalizePort(payload.httpsPort);
  const httpsEnabled = Boolean(payload.httpsEnabled && parsedHttpsPort);
  const httpsPort = httpsEnabled ? parsedHttpsPort : null;

  const formattedHost = formatHostForUrl(location.hostname);
  const pathSuffix = `${location.pathname || ''}${location.search || ''}${location.hash || ''}`;

  const fallbackHttpOrigin = `http://${formattedHost}:${httpPort}`;
  const fallbackHttpUrl = `${fallbackHttpOrigin}${pathSuffix}`;

  const isCurrentHttps = location.protocol === 'https:';
  const isHttpsTarget = Boolean(isCurrentHttps && httpsEnabled && httpsPort);
  const targetOrigin = isHttpsTarget ? `https://${formattedHost}:${httpsPort}` : fallbackHttpOrigin;
  const targetUrl = `${targetOrigin}${pathSuffix}`;

  const currentOrigin =
    location.origin ||
    `${location.protocol}//${formattedHost}`;

  return {
    httpPort,
    httpsPort,
    httpsEnabled,
    targetOrigin,
    targetUrl,
    fallbackHttpOrigin,
    fallbackHttpUrl,
    isHttpsTarget,
    isSameOrigin: currentOrigin === targetOrigin,
  };
}

export interface ProbeOriginOptions {
  timeoutMs?: number;
  intervalMs?: number;
  initialDelayMs?: number;
  fetchImpl?: typeof fetch;
}

export async function probeTargetOriginReachable(
  origin: string,
  options: ProbeOriginOptions = {}
): Promise<boolean> {
  const {
    timeoutMs = 4500,
    intervalMs = 180,
    initialDelayMs = 0,
    fetchImpl = fetch,
  } = options;

  const deadline = Date.now() + Math.max(100, timeoutMs);
  if (initialDelayMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, initialDelayMs));
  }

  while (Date.now() < deadline) {
    const remaining = Math.max(100, deadline - Date.now());
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(1500, remaining));
    try {
      await fetchImpl(`${origin}/api/info`, {
        mode: 'no-cors',
        cache: 'no-store',
        signal: controller.signal,
      });
      clearTimeout(timer);
      return true;
    } catch {
      clearTimeout(timer);
      if (Date.now() + intervalMs >= deadline) {
        return false;
      }
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }

  return false;
}

export interface ServerRestartState extends ResolvedRestartTarget {
  manualFallback: boolean;
  timestamp: number;
}

export type RestartMigrationSource = 'http' | 'ws' | 'ws_close';

export type RestartMigrationOutcome =
  | 'redirecting'
  | 'manual_fallback'
  | 'unreachable'
  | 'same_origin_waiting';

export interface RestartMigrationResult {
  outcome: RestartMigrationOutcome;
  resolved: ResolvedRestartTarget;
  info: ServerRestartState;
}

export interface RestartRedirectToastSpec {
  key: 'networkSettings.restartRedirecting' | 'networkSettings.restartRedirectingHttps';
  params: { httpPort: number } | { httpsPort: number; httpPort: number };
}

export function getRestartRedirectToastSpec(
  resolved: Pick<ResolvedRestartTarget, 'isHttpsTarget' | 'httpPort' | 'httpsPort'>
): RestartRedirectToastSpec {
  if (resolved.isHttpsTarget && resolved.httpsPort) {
    return {
      key: 'networkSettings.restartRedirectingHttps',
      params: {
        httpsPort: resolved.httpsPort,
        httpPort: resolved.httpPort,
      },
    };
  }
  return {
    key: 'networkSettings.restartRedirecting',
    params: {
      httpPort: resolved.httpPort,
    },
  };
}

export interface RestartMigrationOptions {
  source?: RestartMigrationSource;
  bound?: boolean;
}

export interface RestartMigrationCoordinatorDeps {
  getLocation: () => RestartLocationLike | null;
  navigate: (url: string) => void;
  probeReachable?: typeof probeTargetOriginReachable;
  onRestartStateChange: (info: ServerRestartState | null) => void;
  onRedirectToast: (spec: RestartRedirectToastSpec, resolved: ResolvedRestartTarget) => void;
  onWsRestartingToast?: (resolved: ResolvedRestartTarget) => void;
  onEnterRestarting?: () => void;
}

export interface RestartMigrationCoordinator {
  getPending: () => ServerRestartState | null;
  reset: () => void;
  migrate: (
    payload: ServerRestartPayload,
    options?: RestartMigrationOptions
  ) => Promise<RestartMigrationResult | null>;
}

export function createRestartMigrationCoordinator(
  deps: RestartMigrationCoordinatorDeps
): RestartMigrationCoordinator {
  let pending: ServerRestartState | null = null;
  let inFlight: { targetOrigin: string; promise: Promise<RestartMigrationResult> } | null = null;
  let redirectedOrigin: string | null = null;

  const reset = () => {
    pending = null;
    inFlight = null;
    redirectedOrigin = null;
    deps.onRestartStateChange(null);
  };

  const migrate = async (
    payload: ServerRestartPayload,
    options: RestartMigrationOptions = {}
  ): Promise<RestartMigrationResult | null> => {
    const location = deps.getLocation();
    if (!location) return null;

    const source: RestartMigrationSource = options.source ?? 'http';
    const bound = Boolean(options.bound);
    const resolved = resolveRestartTarget(location, payload);

    if (inFlight && inFlight.targetOrigin === resolved.targetOrigin) {
      return inFlight.promise;
    }

    if (
      redirectedOrigin === resolved.targetOrigin &&
      pending &&
      pending.targetOrigin === resolved.targetOrigin
    ) {
      return { outcome: 'redirecting', resolved, info: pending };
    }

    if (
      pending &&
      pending.targetOrigin === resolved.targetOrigin &&
      pending.manualFallback
    ) {
      return { outcome: 'manual_fallback', resolved, info: pending };
    }

    const info: ServerRestartState = {
      ...resolved,
      manualFallback: false,
      timestamp: Date.now(),
    };
    pending = info;
    deps.onRestartStateChange(info);
    deps.onEnterRestarting?.();

    if (source === 'ws') {
      deps.onWsRestartingToast?.(resolved);
    }

    if (resolved.isSameOrigin && source !== 'http') {
      return { outcome: 'same_origin_waiting', resolved, info };
    }

    if (!resolved.isHttpsTarget && (bound || source === 'ws' || source === 'ws_close')) {
      redirectedOrigin = resolved.targetOrigin;
      if (source === 'http') {
        deps.onRedirectToast(getRestartRedirectToastSpec(resolved), resolved);
      }
      deps.navigate(resolved.targetUrl);
      return { outcome: 'redirecting', resolved, info };
    }

    const probeOptions: ProbeOriginOptions =
      source === 'http' && !bound
        ? { timeoutMs: 4500, intervalMs: 180, initialDelayMs: 180 }
        : { timeoutMs: 1800, intervalMs: 250, initialDelayMs: 0 };

    const probe = deps.probeReachable ?? probeTargetOriginReachable;
    const promise = probe(resolved.targetOrigin, probeOptions).then(
      (reachable): RestartMigrationResult => {
        if (inFlight?.promise !== promise) {
          return {
            outcome: reachable
              ? 'redirecting'
              : resolved.isHttpsTarget
                ? 'manual_fallback'
                : 'unreachable',
            resolved,
            info,
          };
        }
        inFlight = null;

        if (reachable) {
          redirectedOrigin = resolved.targetOrigin;
          deps.onRedirectToast(getRestartRedirectToastSpec(resolved), resolved);
          deps.navigate(resolved.targetUrl);
          return { outcome: 'redirecting', resolved, info };
        }

        if (resolved.isHttpsTarget) {
          const fallbackInfo: ServerRestartState = {
            ...info,
            manualFallback: true,
          };
          pending = fallbackInfo;
          deps.onRestartStateChange(fallbackInfo);
          return { outcome: 'manual_fallback', resolved, info: fallbackInfo };
        }

        return { outcome: 'unreachable', resolved, info };
      }
    );

    inFlight = { targetOrigin: resolved.targetOrigin, promise };
    return promise;
  };

  return {
    getPending: () => pending,
    reset,
    migrate,
  };
}
