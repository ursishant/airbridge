(function initAirBridgeClipboardClient(root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else if (root && typeof root === 'object') {
    root.AirBridgeClipboardClient = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : null, () => {
  const API_BASE = 'http://localhost:5050';
  const NATIVE_HOST_NAME = 'com.airbridge.host';
  const MAX_CLIPBOARD_BYTES = 256 * 1024;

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

  function normalizeDashboardUrl(rawUrl) {
    if (typeof rawUrl === 'string' && rawUrl.trim()) {
      try {
        const parsed = new URL(rawUrl.trim());
        if (
          parsed.protocol === 'http:' &&
          (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')
        ) {
          return parsed.origin;
        }
      } catch {
        // Fall through to default API_BASE.
      }
    }
    return API_BASE;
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

    const message =
      options.payload &&
      typeof options.payload === 'object' &&
      !Array.isArray(options.payload)
        ? { ...options.payload, action }
        : { action };

    let response;
    try {
      response = await chromeApi.runtime.sendNativeMessage(hostName, message);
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
      let errorMessage = response?.error;
      if (
        !errorMessage &&
        typeof response?.status === 'number' &&
        typeof options.formatFallbackError === 'function'
      ) {
        errorMessage = options.formatFallbackError(response.status);
      }
      const err = new Error(errorMessage || fallbackErrorMessage);
      if (typeof response?.status === 'number') {
        err.status = response.status;
      }
      if (response?.offline === true) {
        err.offline = true;
      }
      throw err;
    }

    return response;
  }

  async function getServerInfo(options = {}) {
    const response = await sendNativeHostMessage('getInfo', {
      ...options,
      fallbackErrorMessage:
        options.fallbackErrorMessage || 'Unable to read server info.',
    });
    if (!response.info || typeof response.info !== 'object') {
      throw new Error(
        options.fallbackErrorMessage || 'Unable to read server info.',
      );
    }
    return response.info;
  }

  async function postClipboardText(text, options = {}) {
    const formatFallbackError =
      typeof options.formatFallbackError === 'function'
        ? options.formatFallbackError
        : (status) => `Failed to send (${status})`;

    const response = await sendNativeHostMessage('postClipboard', {
      ...options,
      payload: { text },
      formatFallbackError,
      fallbackErrorMessage:
        options.fallbackErrorMessage || 'Failed to send to AirBridge.',
    });

    return response.data !== undefined ? response.data : response;
  }

  async function sendClipboardWithAutoStart(text, options = {}) {
    const validation = validateClipboardText(text, options);
    if (!validation.valid) {
      throw new Error(validation.error);
    }

    try {
      const data = await postClipboardText(text, options);
      return { data, startedServer: false };
    } catch (error) {
      if (error && typeof error.status === 'number') {
        throw error;
      }
      if (!error || error.offline !== true) {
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
      await options.ensureServer();
      const data = await postClipboardText(text, options);
      return { data, startedServer: true };
    }
  }

  return {
    API_BASE,
    NATIVE_HOST_NAME,
    MAX_CLIPBOARD_BYTES,
    getUtf8ByteLength,
    validateClipboardText,
    normalizeDashboardUrl,
    getServerInfo,
    postClipboardText,
    sendNativeHostMessage,
    sendClipboardWithAutoStart,
  };
});
