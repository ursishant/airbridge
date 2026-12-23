(function initAirBridgeClipboardClient(root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else if (root && typeof root === 'object') {
    root.AirBridgeClipboardClient = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : null, () => {
  const DEFAULT_API_BASE = 'http://localhost:5050';
  const NATIVE_HOST_NAME = 'com.airbridge.host';
  const MAX_CLIPBOARD_BYTES = 256 * 1024;
  const SERVER_MODE_STORAGE_KEY = 'airbridge_server_mode';
  const CUSTOM_SERVER_URL_STORAGE_KEY = 'airbridge_custom_server_url';
  const DISCOVERED_SERVER_URL_STORAGE_KEY = 'airbridge_discovered_server_url';
  const SERVER_MODES = Object.freeze({
    LOCAL: 'local',
    CUSTOM: 'custom',
  });

  function getChromeApi(options = {}) {
    if (options.chromeApi !== undefined) return options.chromeApi;
    return typeof chrome !== 'undefined' ? chrome : null;
  }

  function getUtf8ByteLength(text) {
    return new TextEncoder().encode(text).length;
  }

  function validateCustomServerUrl(rawInput) {
    if (typeof rawInput !== 'string' || !rawInput.trim()) {
      return {
        valid: false,
        origin: '',
        permissionOrigin: '',
        port: null,
        error: 'Enter a server URL (for example, http://192.168.1.42:5050).',
      };
    }

    const trimmed = rawInput.trim();
    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch {
      return {
        valid: false,
        origin: '',
        permissionOrigin: '',
        port: null,
        error:
          'Enter a valid http:// or https:// URL with a port from 1 to 65535.',
      };
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return {
        valid: false,
        origin: '',
        permissionOrigin: '',
        port: null,
        error: 'Only http:// and https:// server URLs are supported.',
      };
    }

    if (parsed.username || parsed.password) {
      return {
        valid: false,
        origin: '',
        permissionOrigin: '',
        port: null,
        error: 'Server URL must not include a username or password.',
      };
    }

    if (!parsed.hostname) {
      return {
        valid: false,
        origin: '',
        permissionOrigin: '',
        port: null,
        error: 'Enter a valid host IP address or hostname.',
      };
    }

    let effectivePort;
    if (parsed.port !== '') {
      const portNum = Number(parsed.port);
      if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
        return {
          valid: false,
          origin: '',
          permissionOrigin: '',
          port: null,
          error: 'Port must be a number between 1 and 65535.',
        };
      }
      effectivePort = portNum;
    } else {
      effectivePort = parsed.protocol === 'https:' ? 443 : 80;
    }

    return {
      valid: true,
      origin: parsed.origin,
      permissionOrigin: `${parsed.protocol}//${parsed.hostname}/*`,
      port: effectivePort,
      error: '',
    };
  }

  async function readServerSettings(chromeApi = getChromeApi()) {
    const defaults = {
      mode: SERVER_MODES.LOCAL,
      customUrl: '',
      discoveredUrl: '',
    };
    if (
      !chromeApi ||
      !chromeApi.storage ||
      !chromeApi.storage.local ||
      typeof chromeApi.storage.local.get !== 'function'
    ) {
      return defaults;
    }
    try {
      const stored = await chromeApi.storage.local.get([
        SERVER_MODE_STORAGE_KEY,
        CUSTOM_SERVER_URL_STORAGE_KEY,
        DISCOVERED_SERVER_URL_STORAGE_KEY,
      ]);
      const rawMode = stored ? stored[SERVER_MODE_STORAGE_KEY] : null;
      const mode =
        rawMode === SERVER_MODES.CUSTOM
          ? SERVER_MODES.CUSTOM
          : SERVER_MODES.LOCAL;
      const rawCustom = stored ? stored[CUSTOM_SERVER_URL_STORAGE_KEY] : '';
      const rawDiscovered = stored
        ? stored[DISCOVERED_SERVER_URL_STORAGE_KEY]
        : '';
      return {
        mode,
        customUrl: typeof rawCustom === 'string' ? rawCustom.trim() : '',
        discoveredUrl:
          typeof rawDiscovered === 'string' ? rawDiscovered.trim() : '',
      };
    } catch {
      return defaults;
    }
  }

  async function saveServerSettings(settings = {}, chromeApi = getChromeApi()) {
    if (
      !chromeApi ||
      !chromeApi.storage ||
      !chromeApi.storage.local ||
      typeof chromeApi.storage.local.set !== 'function'
    ) {
      return;
    }
    const payload = {};
    if (
      settings.mode === SERVER_MODES.LOCAL ||
      settings.mode === SERVER_MODES.CUSTOM
    ) {
      payload[SERVER_MODE_STORAGE_KEY] = settings.mode;
    }
    if (typeof settings.customUrl === 'string') {
      payload[CUSTOM_SERVER_URL_STORAGE_KEY] = settings.customUrl;
    }
    if (typeof settings.discoveredUrl === 'string') {
      payload[DISCOVERED_SERVER_URL_STORAGE_KEY] = settings.discoveredUrl;
    }
    if (Object.keys(payload).length > 0) {
      await chromeApi.storage.local.set(payload);
    }
  }

  function extractOriginFromNativeStatus(status) {
    if (!status || typeof status !== 'object') return null;
    if (typeof status.url === 'string' && status.url.trim()) {
      const parsed = validateCustomServerUrl(status.url);
      if (parsed.valid) return parsed.origin;
    }
    if (
      status.port !== undefined &&
      status.port !== null &&
      status.port !== ''
    ) {
      const portNum = Number(status.port);
      if (Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535) {
        return `http://localhost:${portNum}`;
      }
    }
    return null;
  }

  async function cacheDiscoveredServerUrl(url, chromeApi = getChromeApi()) {
    const parsed = validateCustomServerUrl(url);
    if (!parsed.valid) return;
    try {
      await saveServerSettings({ discoveredUrl: parsed.origin }, chromeApi);
    } catch {
      // Best-effort cache write.
    }
  }

  async function resolveServerConfig(options = {}) {
    if (typeof options.apiBase === 'string' && options.apiBase.trim()) {
      const mode =
        options.mode === SERVER_MODES.CUSTOM
          ? SERVER_MODES.CUSTOM
          : SERVER_MODES.LOCAL;
      return {
        apiBase: options.apiBase.trim().replace(/\/+$/, ''),
        mode,
        isCustom: mode === SERVER_MODES.CUSTOM,
      };
    }

    const chromeApi = getChromeApi(options);
    const settings = await readServerSettings(chromeApi);

    if (settings.mode === SERVER_MODES.CUSTOM && settings.customUrl) {
      const parsedCustom = validateCustomServerUrl(settings.customUrl);
      if (parsedCustom.valid) {
        return {
          apiBase: parsedCustom.origin,
          mode: SERVER_MODES.CUSTOM,
          isCustom: true,
          permissionOrigin: parsedCustom.permissionOrigin,
        };
      }
    }

    if (
      options.queryNativeHost !== false &&
      chromeApi &&
      chromeApi.runtime &&
      typeof chromeApi.runtime.sendNativeMessage === 'function'
    ) {
      try {
        const status = await sendNativeHostMessage('getStatus', {
          chromeApi,
          hostName: options.hostName,
        });
        const discoveredOrigin = extractOriginFromNativeStatus(status);
        if (discoveredOrigin) {
          await cacheDiscoveredServerUrl(discoveredOrigin, chromeApi);
          return {
            apiBase: discoveredOrigin,
            mode: SERVER_MODES.LOCAL,
            isCustom: false,
            nativeStatus: status,
          };
        }
      } catch {
        // Native host unavailable; fall back to cached or default local origin.
      }
    }

    if (settings.discoveredUrl) {
      const parsedDiscovered = validateCustomServerUrl(settings.discoveredUrl);
      if (parsedDiscovered.valid) {
        return {
          apiBase: parsedDiscovered.origin,
          mode: SERVER_MODES.LOCAL,
          isCustom: false,
        };
      }
    }

    return {
      apiBase: DEFAULT_API_BASE,
      mode: SERVER_MODES.LOCAL,
      isCustom: false,
    };
  }

  async function resolveApiBase(options = {}) {
    const resolved = await resolveServerConfig(options);
    return resolved.apiBase;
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
    const apiBase = options.apiBase || (await resolveApiBase(options));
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
    const chromeApi = getChromeApi(options);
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

    return response;
  }

  async function sendClipboardWithAutoStart(text, options = {}) {
    const validation = validateClipboardText(text, options);
    if (!validation.valid) {
      throw new Error(validation.error);
    }

    const resolved = await resolveServerConfig(options);
    const activeApiBase = resolved.apiBase;

    try {
      const data = await postClipboardText(text, {
        ...options,
        apiBase: activeApiBase,
      });
      return { data, startedServer: false };
    } catch (error) {
      if (error && typeof error.status === 'number') {
        throw error;
      }
      if (resolved.isCustom) {
        throw new Error(
          `Could not reach AirBridge at ${activeApiBase}. Check that the remote host is running on your LAN.`,
        );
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
      const startedOrigin = extractOriginFromNativeStatus(ensureResult);
      const retryApiBase = startedOrigin || activeApiBase;
      if (startedOrigin) {
        await cacheDiscoveredServerUrl(startedOrigin, getChromeApi(options));
      }
      const data = await postClipboardText(text, {
        ...options,
        apiBase: retryApiBase,
      });
      return { data, startedServer: true };
    }
  }

  return {
    DEFAULT_API_BASE,
    API_BASE: DEFAULT_API_BASE,
    NATIVE_HOST_NAME,
    MAX_CLIPBOARD_BYTES,
    SERVER_MODE_STORAGE_KEY,
    CUSTOM_SERVER_URL_STORAGE_KEY,
    DISCOVERED_SERVER_URL_STORAGE_KEY,
    SERVER_MODES,
    getUtf8ByteLength,
    validateCustomServerUrl,
    readServerSettings,
    saveServerSettings,
    extractOriginFromNativeStatus,
    cacheDiscoveredServerUrl,
    resolveServerConfig,
    resolveApiBase,
    validateClipboardText,
    postClipboardText,
    sendNativeHostMessage,
    sendClipboardWithAutoStart,
  };
});
