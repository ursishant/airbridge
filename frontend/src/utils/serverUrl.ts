export type ExtensionServerMode = 'local' | 'custom';

export const DEFAULT_LOCAL_SERVER_ORIGIN = 'http://localhost:5050';
export const SERVER_MODE_STORAGE_KEY = 'airbridge_server_mode';
export const CUSTOM_SERVER_URL_STORAGE_KEY = 'airbridge_custom_server_url';
export const DISCOVERED_SERVER_URL_STORAGE_KEY = 'airbridge_discovered_server_url';
const NATIVE_HOST_NAME = 'com.airbridge.host';

type ChromeStorageLocalLike = {
  get?: (keys: string | string[]) => Promise<Record<string, unknown>>;
  set?: (items: Record<string, unknown>) => Promise<void>;
};

type ChromeRuntimeLike = {
  sendNativeMessage?: (host: string, message: { action: string }) => Promise<unknown>;
};

export type ExtensionChromeLike = {
  storage?: { local?: ChromeStorageLocalLike };
  runtime?: ChromeRuntimeLike;
};

let resolvedExtensionOrigin = DEFAULT_LOCAL_SERVER_ORIGIN;
let resolvedServerMode: ExtensionServerMode = 'local';

export function normalizeServerOrigin(
  rawInput: string,
): { ok: true; origin: string; port: number } | { ok: false; error: string } {
  if (typeof rawInput !== 'string' || !rawInput.trim()) {
    return { ok: false, error: 'Server URL is required.' };
  }
  let parsed: URL;
  try {
    parsed = new URL(rawInput.trim());
  } catch {
    return { ok: false, error: 'Invalid server URL.' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'Only http:// and https:// URLs are supported.' };
  }
  if (parsed.username || parsed.password || !parsed.hostname) {
    return { ok: false, error: 'Invalid server URL.' };
  }
  let effectivePort: number;
  if (parsed.port !== '') {
    const portNum = Number(parsed.port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      return { ok: false, error: 'Port must be between 1 and 65535.' };
    }
    effectivePort = portNum;
  } else {
    effectivePort = parsed.protocol === 'https:' ? 443 : 80;
  }
  return { ok: true, origin: parsed.origin, port: effectivePort };
}

export function extractOriginFromNativeResponse(response: unknown): string | null {
  if (!response || typeof response !== 'object') return null;
  const record = response as Record<string, unknown>;
  if (typeof record.url === 'string' && record.url.trim()) {
    const normalized = normalizeServerOrigin(record.url);
    if (normalized.ok) return normalized.origin;
  }
  if (record.port !== undefined && record.port !== null && record.port !== '') {
    const portNum = Number(record.port);
    if (Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535) {
      return `http://localhost:${portNum}`;
    }
  }
  return null;
}

export function setResolvedServerOrigin(
  origin: string,
  mode: ExtensionServerMode = 'local',
): void {
  const normalized = normalizeServerOrigin(origin);
  if (normalized.ok) {
    resolvedExtensionOrigin = normalized.origin;
    resolvedServerMode = mode;
  }
}

export function resetResolvedServerOrigin(): void {
  resolvedExtensionOrigin = DEFAULT_LOCAL_SERVER_ORIGIN;
  resolvedServerMode = 'local';
}

export function getResolvedServerMode(): ExtensionServerMode {
  return resolvedServerMode;
}

export async function resolveServerOrigin(options?: {
  chromeApi?: ExtensionChromeLike | null;
  isExtensionContext?: boolean;
  timeoutMs?: number;
}): Promise<string> {
  const isExtension =
    options?.isExtensionContext ??
    (typeof window !== 'undefined' && window.location.protocol === 'chrome-extension:');

  if (!isExtension) {
    return typeof window !== 'undefined' ? window.location.origin : DEFAULT_LOCAL_SERVER_ORIGIN;
  }

  const chromeApi =
    options?.chromeApi !== undefined
      ? options.chromeApi
      : (globalThis as typeof globalThis & { chrome?: ExtensionChromeLike }).chrome ?? null;

  let mode: ExtensionServerMode = 'local';
  let customUrl = '';
  let discoveredUrl = '';

  if (chromeApi?.storage?.local?.get) {
    try {
      const stored = await chromeApi.storage.local.get([
        SERVER_MODE_STORAGE_KEY,
        CUSTOM_SERVER_URL_STORAGE_KEY,
        DISCOVERED_SERVER_URL_STORAGE_KEY,
      ]);
      if (stored[SERVER_MODE_STORAGE_KEY] === 'custom') {
        mode = 'custom';
      }
      if (typeof stored[CUSTOM_SERVER_URL_STORAGE_KEY] === 'string') {
        customUrl = stored[CUSTOM_SERVER_URL_STORAGE_KEY].trim();
      }
      if (typeof stored[DISCOVERED_SERVER_URL_STORAGE_KEY] === 'string') {
        discoveredUrl = stored[DISCOVERED_SERVER_URL_STORAGE_KEY].trim();
      }
    } catch {
      // Ignore storage read errors and fall back to discovery/default.
    }
  }

  if (mode === 'custom' && customUrl) {
    const normalized = normalizeServerOrigin(customUrl);
    if (normalized.ok) {
      resolvedExtensionOrigin = normalized.origin;
      resolvedServerMode = 'custom';
      return resolvedExtensionOrigin;
    }
  }

  resolvedServerMode = 'local';

  if (chromeApi?.runtime?.sendNativeMessage) {
    const timeoutMs = options?.timeoutMs ?? 2000;
    let timerId: ReturnType<typeof setTimeout> | undefined;
    try {
      const response = await Promise.race([
        chromeApi.runtime.sendNativeMessage(NATIVE_HOST_NAME, { action: 'getStatus' }),
        new Promise<null>((resolve) => {
          timerId = setTimeout(() => resolve(null), Math.max(1, timeoutMs));
        }),
      ]);
      const nativeOrigin = extractOriginFromNativeResponse(response);
      if (nativeOrigin) {
        resolvedExtensionOrigin = nativeOrigin;
        if (chromeApi.storage?.local?.set) {
          void chromeApi.storage.local
            .set({ [DISCOVERED_SERVER_URL_STORAGE_KEY]: nativeOrigin })
            .catch(() => {});
        }
        return resolvedExtensionOrigin;
      }
    } catch {
      // Native host unavailable; fall through to cached or default origin.
    } finally {
      if (timerId !== undefined) clearTimeout(timerId);
    }
  }

  if (discoveredUrl) {
    const normalized = normalizeServerOrigin(discoveredUrl);
    if (normalized.ok) {
      resolvedExtensionOrigin = normalized.origin;
      return resolvedExtensionOrigin;
    }
  }

  resolvedExtensionOrigin = DEFAULT_LOCAL_SERVER_ORIGIN;
  return resolvedExtensionOrigin;
}

// The packaged dashboard connects to the resolved AirBridge service origin.
export function serverOrigin(): string {
  return typeof window !== 'undefined' && window.location.protocol === 'chrome-extension:'
    ? resolvedExtensionOrigin
    : typeof window !== 'undefined'
      ? window.location.origin
      : DEFAULT_LOCAL_SERVER_ORIGIN;
}

export function serverUrl(path: string): string {
  const origin = serverOrigin();
  const url = new URL(path, origin);
  if (url.origin !== origin) throw new Error('Invalid AirBridge server URL');
  return url.href;
}

export function isLoopbackServer(): boolean {
  return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(serverOrigin()).hostname);
}
