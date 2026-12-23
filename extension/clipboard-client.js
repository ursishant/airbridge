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
  const MAX_CLIPBOARD_IMAGE_BYTES = 10 * 1024 * 1024;
  const SUPPORTED_IMAGE_MIME_TYPES = new Set([
    'image/png',
    'image/jpeg',
    'image/webp',
    'image/gif',
  ]);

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

  async function parseResponseError(response, formatFallbackError) {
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
    return err;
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
      throw await parseResponseError(response, formatFallbackError);
    }

    return response.json();
  }

  async function fetchClipboardItems(options = {}) {
    const apiBase = options.apiBase || API_BASE;
    const fetchImpl = options.fetchImpl || fetch;
    const response = await fetchImpl(`${apiBase}/api/clipboard`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });
    if (!response.ok) {
      throw await parseResponseError(
        response,
        (status) => `Unable to load clipboard (${status}).`,
      );
    }
    const data = await response.json();
    return Array.isArray(data?.items) ? data.items : [];
  }

  function normalizeImageMimeType(mimeType) {
    if (typeof mimeType !== 'string') return 'application/octet-stream';
    const base = mimeType.split(';')[0].trim().toLowerCase();
    return SUPPORTED_IMAGE_MIME_TYPES.has(base)
      ? base
      : 'application/octet-stream';
  }

  async function postClipboardImage(bytes, options = {}) {
    const apiBase = options.apiBase || API_BASE;
    const fetchImpl = options.fetchImpl || fetch;
    const formatFallbackError =
      typeof options.formatFallbackError === 'function'
        ? options.formatFallbackError
        : (status) => `Failed to send image (${status})`;

    const contentType = normalizeImageMimeType(options.mimeType);
    const headers = {
      'Content-Type': contentType,
    };
    if (typeof options.filename === 'string' && options.filename.trim()) {
      headers['x-clipboard-filename'] = encodeURIComponent(
        options.filename.trim(),
      );
    }
    if (typeof options.from === 'string' && options.from.trim()) {
      headers['x-clipboard-from'] = encodeURIComponent(options.from.trim());
    }

    const response = await fetchImpl(`${apiBase}/api/clipboard/image`, {
      method: 'POST',
      headers,
      body: bytes,
    });

    if (!response.ok) {
      throw await parseResponseError(response, formatFallbackError);
    }

    return response.json();
  }

  function uploadFilesWithXhr(url, formData, onProgress) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', url, true);
      if (xhr.upload && typeof onProgress === 'function') {
        xhr.upload.addEventListener('progress', (event) => {
          if (event.lengthComputable && event.total > 0) {
            const percent = Math.min(
              100,
              Math.round((event.loaded / event.total) * 100),
            );
            onProgress(percent, event.loaded, event.total);
          }
        });
      }
      xhr.onload = () => {
        let parsed = null;
        try {
          parsed = xhr.responseText ? JSON.parse(xhr.responseText) : null;
        } catch {
          parsed = null;
        }
        if (xhr.status >= 200 && xhr.status < 300) {
          if (typeof onProgress === 'function') {
            onProgress(100, 1, 1);
          }
          resolve(parsed || { success: true });
          return;
        }
        const err = new Error(
          (parsed && typeof parsed.error === 'string' && parsed.error) ||
            `Upload failed (${xhr.status})`,
        );
        err.status = xhr.status;
        reject(err);
      };
      xhr.onerror = () => {
        reject(new TypeError('Upload network request failed'));
      };
      xhr.onabort = () => {
        reject(new Error('Upload canceled.'));
      };
      xhr.send(formData);
    });
  }

  async function uploadFiles(files, options = {}) {
    const fileList = Array.from(files || []).filter(Boolean);
    if (fileList.length === 0) {
      throw new Error('Select at least one file to upload.');
    }

    const apiBase = options.apiBase || API_BASE;
    const formatFallbackError =
      typeof options.formatFallbackError === 'function'
        ? options.formatFallbackError
        : (status) => `Upload failed (${status})`;

    const formData = new FormData();
    for (const file of fileList) {
      if (typeof file.name === 'string' && file.name) {
        formData.append('files', file, file.name);
      } else {
        formData.append('files', file);
      }
    }

    const url = `${apiBase}/api/upload`;
    if (
      !options.fetchImpl &&
      typeof XMLHttpRequest === 'function' &&
      typeof options.onProgress === 'function'
    ) {
      return uploadFilesWithXhr(url, formData, options.onProgress);
    }

    const fetchImpl = options.fetchImpl || fetch;
    const response = await fetchImpl(url, {
      method: 'POST',
      body: formData,
    });

    if (!response.ok) {
      throw await parseResponseError(response, formatFallbackError);
    }

    if (typeof options.onProgress === 'function') {
      options.onProgress(100, 1, 1);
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

  async function withAutoStartRetry(operation, options = {}) {
    try {
      const data = await operation();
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
      const data = await operation();
      return { data, startedServer: true };
    }
  }

  async function sendClipboardWithAutoStart(text, options = {}) {
    const validation = validateClipboardText(text, options);
    if (!validation.valid) {
      throw new Error(validation.error);
    }

    return withAutoStartRetry(() => postClipboardText(text, options), options);
  }

  async function sendClipboardImageWithAutoStart(bytes, options = {}) {
    const byteLength =
      bytes && typeof bytes.byteLength === 'number'
        ? bytes.byteLength
        : bytes && typeof bytes.size === 'number'
          ? bytes.size
          : 0;
    if (!bytes || byteLength === 0) {
      throw new Error('Clipboard image is empty.');
    }
    if (byteLength > MAX_CLIPBOARD_IMAGE_BYTES) {
      throw new Error('Clipboard image exceeds the 10 MiB limit.');
    }

    return withAutoStartRetry(
      () => postClipboardImage(bytes, options),
      options,
    );
  }

  async function uploadFilesWithAutoStart(files, options = {}) {
    const fileList = Array.from(files || []).filter(Boolean);
    if (fileList.length === 0) {
      throw new Error('Select at least one file to upload.');
    }

    return withAutoStartRetry(() => uploadFiles(fileList, options), options);
  }

  function toWebSocketUrl(apiBase = API_BASE, clientName = 'Chrome Extension') {
    const base = String(apiBase || API_BASE).replace(/\/+$/, '');
    const wsBase = base.replace(/^http(s?):\/\//i, 'ws$1://');
    const query = clientName ? `?name=${encodeURIComponent(clientName)}` : '';
    return `${wsBase}/ws${query}`;
  }

  return {
    API_BASE,
    NATIVE_HOST_NAME,
    MAX_CLIPBOARD_BYTES,
    MAX_CLIPBOARD_IMAGE_BYTES,
    getUtf8ByteLength,
    validateClipboardText,
    fetchClipboardItems,
    postClipboardText,
    postClipboardImage,
    uploadFiles,
    sendNativeHostMessage,
    withAutoStartRetry,
    sendClipboardWithAutoStart,
    sendClipboardImageWithAutoStart,
    uploadFilesWithAutoStart,
    toWebSocketUrl,
  };
});
