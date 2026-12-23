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

  const PLAIN_LANGUAGE_ERRORS = {
    SETUP_REQUIRED_CONTROL:
      'Open the AirBridge app on this computer, or finish one-time helper setup to control sharing from Chrome.',
    SETUP_REQUIRED_SEND:
      'Start the AirBridge app or finish helper setup to send links.',
    TRANSPORT_FAILURE_CONTROL:
      'Could not reach the AirBridge helper. Open the AirBridge app or finish one-time helper setup, then try again.',
    SERVER_OFFLINE_CONTROL:
      'AirBridge is not running on this computer. Start the AirBridge app or turn on Local network sharing.',
    FALLBACK: 'AirBridge could not complete that action.',
  };

  function extractErrorMessage(error) {
    if (typeof error === 'string') return error.trim();
    if (error && typeof error.message === 'string') return error.message.trim();
    return '';
  }

  function classifyAirBridgeError(error) {
    const message = extractErrorMessage(error);
    const lower = message.toLowerCase();

    if (
      lower.includes('specified native messaging host not found') ||
      lower.includes(
        'access to the specified native messaging host is forbidden',
      ) ||
      lower.includes('native host unavailable') ||
      lower.includes('host setup required') ||
      /node\s+native-host\/install\.cjs/i.test(message)
    ) {
      return 'native_host_missing';
    }

    if (
      lower.includes('native host has exited') ||
      lower.includes('native host disconnected') ||
      lower.includes(
        'error when communicating with the native messaging host',
      ) ||
      lower.includes('native messaging')
    ) {
      return 'native_host_transport';
    }

    if (
      (error instanceof TypeError && /fetch|network/i.test(message)) ||
      lower.includes('failed to fetch') ||
      lower.includes('fetch failed') ||
      lower.includes('networkerror') ||
      lower.includes('econnrefused') ||
      lower.includes('err_connection_refused') ||
      lower.includes('server is offline') ||
      lower.includes('unable to read server info')
    ) {
      return 'server_offline';
    }

    return 'unknown';
  }

  function translateAirBridgeError(error, options = {}) {
    const context = options.context === 'send' ? 'send' : 'control';
    const fallbackMessage =
      typeof options.fallbackMessage === 'string' &&
      options.fallbackMessage.trim()
        ? options.fallbackMessage.trim()
        : PLAIN_LANGUAGE_ERRORS.FALLBACK;
    const kind = classifyAirBridgeError(error);

    if (kind === 'native_host_missing') {
      return context === 'send'
        ? PLAIN_LANGUAGE_ERRORS.SETUP_REQUIRED_SEND
        : PLAIN_LANGUAGE_ERRORS.SETUP_REQUIRED_CONTROL;
    }

    if (kind === 'native_host_transport') {
      return context === 'send'
        ? PLAIN_LANGUAGE_ERRORS.SETUP_REQUIRED_SEND
        : PLAIN_LANGUAGE_ERRORS.TRANSPORT_FAILURE_CONTROL;
    }

    if (kind === 'server_offline') {
      return context === 'send'
        ? PLAIN_LANGUAGE_ERRORS.SETUP_REQUIRED_SEND
        : PLAIN_LANGUAGE_ERRORS.SERVER_OFFLINE_CONTROL;
    }

    const message = extractErrorMessage(error);
    return message || fallbackMessage;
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

    return response;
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
    PLAIN_LANGUAGE_ERRORS,
    classifyAirBridgeError,
    translateAirBridgeError,
    getUtf8ByteLength,
    validateClipboardText,
    postClipboardText,
    sendNativeHostMessage,
    sendClipboardWithAutoStart,
  };
});
