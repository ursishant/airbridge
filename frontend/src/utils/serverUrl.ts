const DEFAULT_EXTENSION_ORIGIN = 'http://localhost:5050';
export const SERVER_BASE_URL_STORAGE_KEY = 'airbridge_server_base_url';
const MIN_PORT = 1024;
const MAX_PORT = 65535;
const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

type ExtensionStorageLike = {
  get?: (key: string) => Promise<Record<string, unknown>> | Record<string, unknown>;
  set?: (items: Record<string, unknown>) => Promise<void> | void;
};

type GlobalChromeStorage = typeof globalThis & {
  chrome?: {
    storage?: {
      local?: ExtensionStorageLike;
    };
  };
};

let cachedExtensionOrigin: string | null = null;

function isValidPort(value: unknown): boolean {
  if (
    typeof value === 'boolean' ||
    value === null ||
    value === undefined ||
    value === ''
  ) {
    return false;
  }
  const num = Number(value);
  return Number.isInteger(num) && num >= MIN_PORT && num <= MAX_PORT;
}

export function normalizeLoopbackOrigin(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:') return null;
  if (parsed.username || parsed.password) return null;
  if (!LOOPBACK_HOSTNAMES.has(parsed.hostname.toLowerCase())) return null;
  if (!/^\d+$/.test(parsed.port) || !isValidPort(parsed.port)) return null;
  return parsed.origin;
}

export function setExtensionServerOrigin(value: unknown): string | null {
  const normalized = normalizeLoopbackOrigin(value);
  if (!normalized) return null;
  cachedExtensionOrigin = normalized;
  try {
    window.localStorage?.setItem(SERVER_BASE_URL_STORAGE_KEY, normalized);
  } catch {
    // Ignore localStorage access failures.
  }
  const storageLocal = (globalThis as GlobalChromeStorage).chrome?.storage?.local;
  if (storageLocal?.set) {
    try {
      void Promise.resolve(
        storageLocal.set({ [SERVER_BASE_URL_STORAGE_KEY]: normalized }),
      ).catch(() => {});
    } catch {
      // Ignore chrome.storage access failures.
    }
  }
  return normalized;
}

export function setExtensionServerOriginFromNativeResponse(response: unknown): string | null {
  if (!response || typeof response !== 'object') return null;
  const payload = response as Record<string, unknown>;
  const direct = setExtensionServerOrigin(payload.baseUrl);
  if (direct) return direct;
  if (isValidPort(payload.port)) {
    return setExtensionServerOrigin(`http://localhost:${Number(payload.port)}`);
  }
  return null;
}

export async function hydrateExtensionServerOrigin(): Promise<string> {
  if (window.location.protocol !== 'chrome-extension:') {
    return window.location.origin;
  }
  const storageLocal = (globalThis as GlobalChromeStorage).chrome?.storage?.local;
  if (storageLocal?.get) {
    try {
      const stored = await Promise.resolve(
        storageLocal.get(SERVER_BASE_URL_STORAGE_KEY),
      );
      const normalized = normalizeLoopbackOrigin(
        stored ? stored[SERVER_BASE_URL_STORAGE_KEY] : null,
      );
      if (normalized) {
        cachedExtensionOrigin = normalized;
        try {
          window.localStorage?.setItem(SERVER_BASE_URL_STORAGE_KEY, normalized);
        } catch {
          // Ignore localStorage access failures.
        }
        return normalized;
      }
    } catch {
      // Ignore chrome.storage access failures.
    }
  }
  return serverOrigin();
}

export function resetExtensionServerOriginCache(): void {
  cachedExtensionOrigin = null;
}

// The packaged dashboard connects to the AirBridge service on this computer.
export function serverOrigin(): string {
  if (window.location.protocol !== 'chrome-extension:') {
    return window.location.origin;
  }
  if (cachedExtensionOrigin) {
    return cachedExtensionOrigin;
  }
  try {
    const stored = window.localStorage?.getItem(SERVER_BASE_URL_STORAGE_KEY);
    const normalized = normalizeLoopbackOrigin(stored);
    if (normalized) {
      cachedExtensionOrigin = normalized;
      return normalized;
    }
  } catch {
    // Ignore localStorage access failures.
  }
  return DEFAULT_EXTENSION_ORIGIN;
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
