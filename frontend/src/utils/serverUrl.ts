const DEFAULT_EXTENSION_ORIGIN = 'http://localhost:5050';
const CUSTOM_SERVER_URL_KEY = 'airbridge_custom_server_url';
const DISCOVERED_SERVER_URL_KEY = 'airbridge_discovered_server_url';
const NATIVE_HOST_NAME = 'com.airbridge.host';

type ExtensionStorageLocal = {
  get?: (key: string) => Promise<Record<string, unknown>>;
};
type ExtensionRuntime = {
  sendNativeMessage?: (host: string, message: { action: string }) => Promise<unknown>;
};
type ExtensionApi = {
  storage?: { local?: ExtensionStorageLocal };
  runtime?: ExtensionRuntime;
};

let resolvedExtensionOrigin = DEFAULT_EXTENSION_ORIGIN;

function getExtensionApi(): ExtensionApi | null {
  const g = globalThis as typeof globalThis & {
    browser?: ExtensionApi;
    chrome?: ExtensionApi;
  };
  if (g.browser?.runtime || g.browser?.storage) return g.browser;
  if (g.chrome?.runtime || g.chrome?.storage) return g.chrome;
  return null;
}

export function isExtensionProtocol(protocol?: string): boolean {
  const value =
    protocol ??
    (typeof window !== 'undefined' && window.location ? window.location.protocol : '');
  return value === 'chrome-extension:' || value === 'moz-extension:';
}

export function normalizeServerOrigin(rawInput: string): string | null {
  if (typeof rawInput !== 'string') return null;
  const trimmed = rawInput.trim();
  if (!trimmed) return null;

  const schemeMatch = /^([a-z][a-z0-9+.-]*):/i.exec(trimmed);
  let candidate = trimmed;
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase();
    if (scheme !== 'http' && scheme !== 'https') return null;
    if (!/^https?:\/\//i.test(trimmed)) return null;
  } else {
    candidate = `http://${trimmed}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password || !parsed.hostname) return null;

  const authorityMatch = /^https?:\/\/([^/?#]+)/i.exec(candidate);
  const authority = authorityMatch ? authorityMatch[1] : '';
  const portTail = authority.startsWith('[')
    ? authority.slice(authority.indexOf(']') + 1)
    : authority;
  const explicitPortMatch = /:(\d+)$/.exec(portTail);
  if (explicitPortMatch) {
    const explicitPort = Number(explicitPortMatch[1]);
    if (!Number.isInteger(explicitPort) || explicitPort < 1 || explicitPort > 65535) {
      return null;
    }
  }

  const effectivePort = parsed.port
    ? Number(parsed.port)
    : parsed.protocol === 'https:'
      ? 443
      : 80;
  if (!Number.isInteger(effectivePort) || effectivePort < 1 || effectivePort > 65535) {
    return null;
  }

  return parsed.origin;
}

export function setResolvedServerOrigin(origin: string | null | undefined): string {
  const normalized = origin ? normalizeServerOrigin(origin) : null;
  resolvedExtensionOrigin = normalized || DEFAULT_EXTENSION_ORIGIN;
  return resolvedExtensionOrigin;
}

export async function resolveServerOrigin(): Promise<string> {
  if (!isExtensionProtocol()) {
    return window.location.origin;
  }

  const extApi = getExtensionApi();
  if (extApi?.storage?.local?.get) {
    try {
      const stored = await extApi.storage.local.get(CUSTOM_SERVER_URL_KEY);
      const custom = stored?.[CUSTOM_SERVER_URL_KEY];
      if (typeof custom === 'string') {
        const normalized = normalizeServerOrigin(custom);
        if (normalized) {
          resolvedExtensionOrigin = normalized;
          return normalized;
        }
      }
    } catch {
      // Fall through to native host discovery.
    }
  }

  if (extApi?.runtime?.sendNativeMessage) {
    try {
      const response = await extApi.runtime.sendNativeMessage(NATIVE_HOST_NAME, {
        action: 'getStatus',
      });
      if (response && typeof response === 'object') {
        const record = response as Record<string, unknown>;
        if (typeof record.url === 'string') {
          const normalized = normalizeServerOrigin(record.url);
          if (normalized) {
            resolvedExtensionOrigin = normalized;
            return normalized;
          }
        }
        const port = Number(record.port);
        if (Number.isInteger(port) && port >= 1 && port <= 65535) {
          resolvedExtensionOrigin = `http://localhost:${port}`;
          return resolvedExtensionOrigin;
        }
      }
    } catch {
      // Fall through to cached discovery or default.
    }
  }

  if (extApi?.storage?.local?.get) {
    try {
      const stored = await extApi.storage.local.get(DISCOVERED_SERVER_URL_KEY);
      const discovered = stored?.[DISCOVERED_SERVER_URL_KEY];
      if (typeof discovered === 'string') {
        const normalized = normalizeServerOrigin(discovered);
        if (normalized) {
          resolvedExtensionOrigin = normalized;
          return normalized;
        }
      }
    } catch {
      // Ignore storage fallback error.
    }
  }

  resolvedExtensionOrigin = DEFAULT_EXTENSION_ORIGIN;
  return resolvedExtensionOrigin;
}

// The packaged dashboard connects to the resolved AirBridge service (local or configured LAN host).
export function serverOrigin(): string {
  return isExtensionProtocol()
    ? resolvedExtensionOrigin
    : window.location.origin;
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
