(function initAirBridgeClipboardClient(root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else if (root && typeof root === 'object') {
    root.AirBridgeClipboardClient = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : null, () => {
  const API_BASE = 'http://localhost:5050';
  const SERVER_BASE_URL_STORAGE_KEY = 'airbridge_server_base_url';
  const NATIVE_HOST_NAME = 'com.airbridge.host';
  const MAX_CLIPBOARD_BYTES = 256 * 1024;
  const MIN_PORT = 1024;
  const MAX_PORT = 65535;
  const LOOPBACK_HOSTNAMES = new Set([
    'localhost',
    '127.0.0.1',
    '[::1]',
    '::1',
  ]);

  function isValidPort(value) {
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

  function normalizeLoopbackBaseUrl(value) {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    if (!trimmed || typeof URL !== 'function') return null;
    let parsed;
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

  function resolveBaseUrlFromNativeResponse(response) {
    if (!response || typeof response !== 'object') return null;
    const direct = normalizeLoopbackBaseUrl(response.baseUrl);
    if (direct) return direct;
    if (isValidPort(response.port)) {
      return `http://localhost:${Number(response.port)}`;
    }
    return null;
  }

  async function readCachedApiBase(options = {}) {
    const chromeApi =
      options.chromeApi !== undefined
        ? options.chromeApi
        : typeof chrome !== 'undefined'
          ? chrome
          : null;
    if (
      chromeApi &&
      chromeApi.storage &&
      chromeApi.storage.local &&
      typeof chromeApi.storage.local.get === 'function'
    ) {
      try {
        const stored = await chromeApi.storage.local.get(
          SERVER_BASE_URL_STORAGE_KEY,
        );
        const normalized = normalizeLoopbackBaseUrl(
          stored ? stored[SERVER_BASE_URL_STORAGE_KEY] : null,
        );
        if (normalized) return normalized;
      } catch {
        // Best-effort storage read.
      }
    }
    if (typeof localStorage !== 'undefined' && localStorage) {
      try {
        const normalized = normalizeLoopbackBaseUrl(
          localStorage.getItem(SERVER_BASE_URL_STORAGE_KEY),
        );
        if (normalized) return normalized;
      } catch {
        // Best-effort localStorage read.
      }
    }
    return null;
  }

  async function cacheApiBase(baseUrl, options = {}) {
    const normalized = normalizeLoopbackBaseUrl(baseUrl);
    if (!normalized) return null;
    const chromeApi =
      options.chromeApi !== undefined
        ? options.chromeApi
        : typeof chrome !== 'undefined'
          ? chrome
          : null;
    if (
      chromeApi &&
      chromeApi.storage &&
      chromeApi.storage.local &&
      typeof chromeApi.storage.local.set === 'function'
    ) {
      try {
        await chromeApi.storage.local.set({
          [SERVER_BASE_URL_STORAGE_KEY]: normalized,
        });
      } catch {
        // Best-effort storage write.
      }
    }
    if (typeof localStorage !== 'undefined' && localStorage) {
      try {
        localStorage.setItem(SERVER_BASE_URL_STORAGE_KEY, normalized);
      } catch {
        // Best-effort localStorage write.
      }
    }
    return normalized;
  }

  async function resolveApiBase(options = {}) {
    if (typeof options.apiBase === 'string' && options.apiBase.trim()) {
      return normalizeLoopbackBaseUrl(options.apiBase) || options.apiBase;
    }
    const cached = await readCachedApiBase(options);
    return cached || API_BASE;
  }

  function getUtf8ByteLength(text) {
    return new TextEncoder().encode(text).length;
  }

  function validateClipboardText(text, options = {}) {
    const emptyMessage = options.emptyMessage || 'Clipboard text is required.';
    const tooLongMessage =
      options.tooLongMessage || 'Clipboard text exceeds the 256 KiB limit.';
    const maxBytes =
      typeof options.maxBytes === 'number'
        ? options.maxBytes
        : MAX_CLIPBOARD_BYTES;

    if (typeof text !== 'string' || text.trim().length === 0) {
      return { valid: false, error: emptyMessage };
    }
    if (getUtf8ByteLength(text) > maxBytes) {
      return { valid: false, error: tooLongMessage };
    }
    return { valid: true, error: '' };
  }

  async function postClipboardText(text, options = {}) {
    const apiBase = options.apiBase || API_BASE;
    const fetchImpl = options.fetchImpl || fetch;
    const formatFallbackError =
      typeof options.formatFallbackError === 'function'
        ? options.formatFallbackError
        : (status) => `Failed to send (${status})`;

    const response = await fetchImpl(`${apiBase}/api/clipboard`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
    });

    if (!response.ok) {
      let errorMessage = formatFallbackError(response.status);
      try {
        const data = await response.json();
        if (data && typeof data.error === 'string' && data.error) {
          errorMessage = data.error;
        }
      } catch {
        // Ignore non-JSON error bodies.
      }
      const err = new Error(errorMessage);
      err.status = response.status;
      throw err;
    }

    return response.json();
  }

  async function sendNativeHostMessage(action, options = {}) {
    const chromeApi =
      options.chromeApi !== undefined
        ? options.chromeApi
        : typeof chrome !== 'undefined'
          ? chrome
          : null;
    const hostName = options.hostName || NATIVE_HOST_NAME;
    const unavailableMessage =
      options.unavailableMessage || 'Native host unavailable.';
    const fallbackErrorMessage =
      options.fallbackErrorMessage ||
      'AirBridge could not complete that action.';

    if (
      !chromeApi ||
      !chromeApi.runtime ||
      typeof chromeApi.runtime.sendNativeMessage !== 'function'
    ) {
      throw new Error(unavailableMessage);
    }

    let response;
    try {
      response = await chromeApi.runtime.sendNativeMessage(hostName, {
        action,
      });
    } catch (error) {
      if (typeof options.formatTransportError === 'function') {
        throw new Error(options.formatTransportError(error, chromeApi));
      }
      if (typeof options.transportErrorMessage === 'string') {
        throw new Error(options.transportErrorMessage);
      }
      throw error;
    }

    if (!response || response.ok !== true) {
      throw new Error(response?.error || fallbackErrorMessage);
    }

    const discoveredBaseUrl = resolveBaseUrlFromNativeResponse(response);
    if (discoveredBaseUrl) {
      await cacheApiBase(discoveredBaseUrl, { chromeApi });
    }

    return response;
  }

  async function sendClipboardWithAutoStart(text, options = {}) {
    const validation = validateClipboardText(text, options);
    if (!validation.valid) {
      throw new Error(validation.error);
    }

    const initialApiBase = await resolveApiBase(options);

    try {
      const data = await postClipboardText(text, {
        ...options,
        apiBase: initialApiBase,
      });
      return { data, startedServer: false };
    } catch (error) {
      if (error && typeof error.status === 'number') {
        throw error;
      }
      if (typeof options.onStartingServer === 'function') {
        options.onStartingServer();
      }
      if (typeof options.ensureServer !== 'function') {
        throw new Error(
          options.missingEnsureServerMessage ||
            'AirBridge server is offline. Turn on Local network sharing and try again.',
        );
      }
      const ensureResult = await options.ensureServer();
      const discoveredApiBase =
        resolveBaseUrlFromNativeResponse(ensureResult) ||
        (options.apiBase ? initialApiBase : await resolveApiBase(options));
      const data = await postClipboardText(text, {
        ...options,
        apiBase: discoveredApiBase,
      });
      return { data, startedServer: true };
    }
  }

  return {
    API_BASE,
    SERVER_BASE_URL_STORAGE_KEY,
    NATIVE_HOST_NAME,
    MAX_CLIPBOARD_BYTES,
    normalizeLoopbackBaseUrl,
    resolveBaseUrlFromNativeResponse,
    readCachedApiBase,
    cacheApiBase,
    resolveApiBase,
    getUtf8ByteLength,
    validateClipboardText,
    postClipboardText,
    sendNativeHostMessage,
    sendClipboardWithAutoStart,
  };
});
