(function initAirBridgeClipboardClient(root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else if (root && typeof root === 'object') {
    root.AirBridgeClipboardClient = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : null, () => {
  const DEFAULT_API_BASE = 'http://localhost:5050';
  const API_BASE = DEFAULT_API_BASE;
  const NATIVE_HOST_NAME = 'com.airbridge.host';
  const MAX_CLIPBOARD_BYTES = 256 * 1024;
  const CUSTOM_SERVER_URL_KEY = 'airbridge_custom_server_url';
  const DISCOVERED_SERVER_URL_KEY = 'airbridge_discovered_server_url';

  function getExtensionApi(override) {
    if (override !== undefined) return override;
    if (typeof browser !== 'undefined' && browser && browser.runtime) {
      return browser;
    }
    if (typeof chrome !== 'undefined' && chrome) {
      return chrome;
    }
    return null;
  }

  function isLoopbackHostname(hostname) {
    const clean = String(hostname || '')
      .trim()
      .toLowerCase()
      .replace(/^\[|\]$/g, '');
    return clean === 'localhost' || clean === '127.0.0.1' || clean === '::1';
  }

  function normalizeServerOrigin(rawInput) {
    if (typeof rawInput !== 'string') {
      return {
        valid: false,
        error: 'Enter a valid http:// or https:// server URL.',
      };
    }
    const trimmed = rawInput.trim();
    if (!trimmed) {
      return {
        valid: false,
        error: 'Enter a server URL (for example, http://192.168.1.42:5050).',
      };
    }

    const schemeMatch = /^([a-z][a-z0-9+.-]*):/i.exec(trimmed);
    let candidate = trimmed;
    if (schemeMatch) {
      const scheme = schemeMatch[1].toLowerCase();
      if (scheme !== 'http' && scheme !== 'https') {
        return {
          valid: false,
          error: 'Only http:// and https:// server URLs are supported.',
        };
      }
      if (!/^https?:\/\//i.test(trimmed)) {
        return {
          valid: false,
          error: 'Enter a valid http:// or https:// server URL.',
        };
      }
    } else {
      candidate = `http://${trimmed}`;
    }

    let parsed;
    try {
      parsed = new URL(candidate);
    } catch {
      return {
        valid: false,
        error:
          'Enter a valid server URL (for example, http://192.168.1.42:5050).',
      };
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return {
        valid: false,
        error: 'Only http:// and https:// server URLs are supported.',
      };
    }

    if (parsed.username || parsed.password) {
      return {
        valid: false,
        error: 'Server URL must not include embedded credentials.',
      };
    }

    if (!parsed.hostname) {
      return {
        valid: false,
        error: 'Enter a valid host IP address or hostname.',
      };
    }

    // Check explicit port in raw authority (catches :0 which URL may normalize or keep)
    const authorityMatch = /^https?:\/\/([^/?#]+)/i.exec(candidate);
    const authority = authorityMatch ? authorityMatch[1] : '';
    const explicitPortMatch = /:(\d+)$/.exec(
      authority.startsWith('[')
        ? authority.slice(authority.indexOf(']') + 1)
        : authority,
    );
    if (explicitPortMatch) {
      const explicitPort = Number(explicitPortMatch[1]);
      if (
        !Number.isInteger(explicitPort) ||
        explicitPort < 1 ||
        explicitPort > 65535
      ) {
        return {
          valid: false,
          error: 'Port must be a number between 1 and 65535.',
        };
      }
    }

    const effectivePort = parsed.port
      ? Number(parsed.port)
      : parsed.protocol === 'https:'
        ? 443
        : 80;
    if (
      !Number.isInteger(effectivePort) ||
      effectivePort < 1 ||
      effectivePort > 65535
    ) {
      return {
        valid: false,
        error: 'Port must be a number between 1 and 65535.',
      };
    }

    const isLoopback = isLoopbackHostname(parsed.hostname);
    return {
      valid: true,
      origin: parsed.origin,
      protocol: parsed.protocol,
      hostname: parsed.hostname,
      port: effectivePort,
      isLoopback,
      permissionPattern: `${parsed.origin}/*`,
      error: '',
    };
  }

  async function readStorageValue(key, options = {}) {
    const extApi = getExtensionApi(options.chromeApi);
    if (
      !extApi ||
      !extApi.storage ||
      !extApi.storage.local ||
      typeof extApi.storage.local.get !== 'function'
    ) {
      return '';
    }
    try {
      const stored = await extApi.storage.local.get(key);
      const val = stored && typeof stored[key] === 'string' ? stored[key] : '';
      return val.trim();
    } catch {
      return '';
    }
  }

  async function writeStorageValue(key, value, options = {}) {
    const extApi = getExtensionApi(options.chromeApi);
    if (!extApi || !extApi.storage || !extApi.storage.local) {
      return;
    }
    try {
      if (!value) {
        if (typeof extApi.storage.local.remove === 'function') {
          await extApi.storage.local.remove(key);
        }
      } else if (typeof extApi.storage.local.set === 'function') {
        await extApi.storage.local.set({ [key]: value });
      }
    } catch {
      // Best-effort storage persistence.
    }
  }

  async function getStoredServerUrl(options = {}) {
    const raw = await readStorageValue(CUSTOM_SERVER_URL_KEY, options);
    if (!raw) return '';
    const parsed = normalizeServerOrigin(raw);
    return parsed.valid ? parsed.origin : '';
  }

  async function setStoredServerUrl(rawUrl, options = {}) {
    if (!rawUrl || !String(rawUrl).trim()) {
      await writeStorageValue(CUSTOM_SERVER_URL_KEY, '', options);
      return '';
    }
    const parsed = normalizeServerOrigin(rawUrl);
    if (!parsed.valid) {
      throw new Error(parsed.error);
    }
    await writeStorageValue(CUSTOM_SERVER_URL_KEY, parsed.origin, options);
    return parsed.origin;
  }

  async function hasHostPermission(origin, options = {}) {
    const parsed = normalizeServerOrigin(origin);
    if (!parsed.valid) return false;
    if (
      parsed.protocol === 'http:' &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')
    ) {
      return true;
    }
    const extApi = getExtensionApi(options.chromeApi);
    if (
      !extApi ||
      !extApi.permissions ||
      typeof extApi.permissions.contains !== 'function'
    ) {
      return true;
    }
    try {
      return Boolean(
        await extApi.permissions.contains({
          origins: [parsed.permissionPattern],
        }),
      );
    } catch {
      return false;
    }
  }

  async function requestHostPermission(origin, options = {}) {
    const parsed = normalizeServerOrigin(origin);
    if (!parsed.valid) {
      return { granted: false, error: parsed.error };
    }
    if (
      parsed.protocol === 'http:' &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')
    ) {
      return { granted: true, error: '' };
    }
    const extApi = getExtensionApi(options.chromeApi);
    if (
      !extApi ||
      !extApi.permissions ||
      typeof extApi.permissions.request !== 'function'
    ) {
      return { granted: true, error: '' };
    }
    try {
      const granted = Boolean(
        await extApi.permissions.request({
          origins: [parsed.permissionPattern],
        }),
      );
      return {
        granted,
        error: granted
          ? ''
          : `Permission was not granted for ${parsed.origin}.`,
      };
    } catch (error) {
      return {
        granted: false,
        error:
          error instanceof Error
            ? error.message
            : `Unable to request permission for ${parsed.origin}.`,
      };
    }
  }

  function extractNativeStatusOrigin(response) {
    if (!response || typeof response !== 'object') return '';
    if (typeof response.url === 'string' && response.url.trim()) {
      const parsed = normalizeServerOrigin(response.url);
      if (parsed.valid) return parsed.origin;
    }
    const port = Number(response.port);
    if (Number.isInteger(port) && port >= 1 && port <= 65535) {
      return `http://localhost:${port}`;
    }
    return '';
  }

  async function resolveServerOrigin(options = {}) {
    if (typeof options.apiBase === 'string' && options.apiBase.trim()) {
      const clean = options.apiBase.trim().replace(/\/+$/, '');
      const parsed = normalizeServerOrigin(clean);
      return {
        origin: parsed.valid ? parsed.origin : clean,
        mode: 'explicit',
        isLoopback: parsed.valid ? parsed.isLoopback : true,
      };
    }

    const customUrl = await getStoredServerUrl(options);
    if (customUrl) {
      const parsed = normalizeServerOrigin(customUrl);
      if (parsed.valid) {
        return {
          origin: parsed.origin,
          mode: 'custom',
          isLoopback: parsed.isLoopback,
        };
      }
    }

    if (!options.skipNativeDiscovery) {
      try {
        const status = await sendNativeHostMessage('getStatus', {
          chromeApi: options.chromeApi,
          hostName: options.hostName,
        });
        const discovered = extractNativeStatusOrigin(status);
        if (discovered) {
          await writeStorageValue(
            DISCOVERED_SERVER_URL_KEY,
            discovered,
            options,
          );
          return {
            origin: discovered,
            mode: 'local',
            isLoopback: true,
            status,
          };
        }
      } catch {
        // Fall through to cached discovery or default port.
      }
    }

    const cachedRaw = await readStorageValue(
      DISCOVERED_SERVER_URL_KEY,
      options,
    );
    if (cachedRaw) {
      const parsed = normalizeServerOrigin(cachedRaw);
      if (parsed.valid) {
        return {
          origin: parsed.origin,
          mode: 'local',
          isLoopback: parsed.isLoopback,
        };
      }
    }

    return {
      origin: DEFAULT_API_BASE,
      mode: 'local',
      isLoopback: true,
    };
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
    let apiBase = options.apiBase;
    if (!apiBase) {
      const resolved = await resolveServerOrigin(options);
      apiBase = resolved.origin;
    }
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
    const chromeApi = getExtensionApi(options.chromeApi);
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

    const resolved = options.apiBase
      ? { origin: options.apiBase, mode: 'explicit', isLoopback: true }
      : await resolveServerOrigin(options);
    const targetOptions = { ...options, apiBase: resolved.origin };

    try {
      const data = await postClipboardText(text, targetOptions);
      return { data, startedServer: false };
    } catch (error) {
      if (error && typeof error.status === 'number') {
        throw error;
      }
      if (resolved.mode === 'custom' && !resolved.isLoopback) {
        throw new Error(
          `Could not reach AirBridge at ${resolved.origin}. Check that the remote host is running.`,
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
      const postStartOrigin =
        extractNativeStatusOrigin(ensureResult) || resolved.origin;
      if (postStartOrigin && postStartOrigin !== resolved.origin) {
        await writeStorageValue(
          DISCOVERED_SERVER_URL_KEY,
          postStartOrigin,
          options,
        );
      }
      const data = await postClipboardText(text, {
        ...options,
        apiBase: postStartOrigin,
      });
      return { data, startedServer: true };
    }
  }

  return {
    API_BASE,
    DEFAULT_API_BASE,
    NATIVE_HOST_NAME,
    MAX_CLIPBOARD_BYTES,
    CUSTOM_SERVER_URL_KEY,
    DISCOVERED_SERVER_URL_KEY,
    getExtensionApi,
    isLoopbackHostname,
    normalizeServerOrigin,
    getStoredServerUrl,
    setStoredServerUrl,
    hasHostPermission,
    requestHostPermission,
    extractNativeStatusOrigin,
    resolveServerOrigin,
    getUtf8ByteLength,
    validateClipboardText,
    postClipboardText,
    sendNativeHostMessage,
    sendClipboardWithAutoStart,
  };
});
