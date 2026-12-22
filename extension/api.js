(function initAirBridgeApi(rootScope) {
  const DISABLED_KEY = 'airbridge_server_enabled';
  const API_BASE = 'http://localhost:5050';
  const WS_URL = 'ws://localhost:5050/ws';
  const NATIVE_HOST_NAME = 'com.airbridge.host';
  const MAX_CLIPBOARD_BYTES = 256 * 1024;
  const MAX_CLIPBOARD_IMAGE_BYTES = 15 * 1024 * 1024;
  const SUPPORTED_IMAGE_MIME_TYPES = new Set([
    'image/png',
    'image/jpeg',
    'image/webp',
    'image/gif',
  ]);

  function getUtf8ByteLength(text) {
    return new TextEncoder().encode(text).length;
  }

  function validateClipboardText(text) {
    if (typeof text !== 'string' || text.trim().length === 0) {
      return { valid: false, error: 'Enter a link or note to send.' };
    }
    if (getUtf8ByteLength(text) > MAX_CLIPBOARD_BYTES) {
      return { valid: false, error: 'Text exceeds the 256 KiB limit.' };
    }
    return { valid: true, error: '' };
  }

  function formatRoomAddress(info) {
    if (!info || typeof info !== 'object') return '';
    if (typeof info.url === 'string' && info.url.trim()) {
      return info.url.trim().replace(/^https?:\/\//i, '');
    }
    if (
      typeof info.primaryIp === 'string' &&
      info.primaryIp.trim() &&
      info.port
    ) {
      return `${info.primaryIp.trim()}:${info.port}`;
    }
    return '';
  }

  function formatPeerStatus(info) {
    if (!info || typeof info !== 'object') {
      return {
        text: 'Available to devices on your local network',
        isMono: false,
      };
    }
    const count = Number.isFinite(Number(info.connectedCount))
      ? Math.max(0, Math.floor(Number(info.connectedCount)))
      : 0;
    const deviceLabel =
      count === 1 ? '1 device connected' : `${count} devices connected`;
    const address = formatRoomAddress(info);
    return {
      text: address ? `${deviceLabel} · ${address}` : deviceLabel,
      isMono: true,
      connectedCount: count,
    };
  }

  function formatTabPreview(url) {
    if (typeof url !== 'string' || !url.trim()) return '';
    return url.trim().replace(/^https?:\/\//i, '');
  }

  function isShareableTabUrl(url) {
    return typeof url === 'string' && /^https?:\/\//i.test(url.trim());
  }

  function formatSentConfirmation(connectedCount) {
    if (
      typeof connectedCount === 'number' &&
      Number.isFinite(connectedCount) &&
      connectedCount > 0
    ) {
      return connectedCount === 1
        ? 'Sent to 1 device'
        : `Sent to ${connectedCount} devices`;
    }
    return 'Sent to AirBridge clipboard';
  }

  function formatBytes(bytes) {
    const value = Number(bytes);
    if (!Number.isFinite(value) || value < 0) return '0 B';
    if (value < 1024) return `${Math.round(value)} B`;
    if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
    if (value < 1024 * 1024 * 1024) {
      return `${(value / (1024 * 1024)).toFixed(1)} MB`;
    }
    return `${(value / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }

  function formatRelativeTime(timestamp, nowMs = Date.now()) {
    const ts = Number(timestamp);
    if (!Number.isFinite(ts) || ts <= 0) return 'Just now';
    const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
    if (diffSec < 45) return 'Just now';
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `${diffMin}m ago`;
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return `${diffHr}h ago`;
    const diffDay = Math.floor(diffHr / 24);
    return `${diffDay}d ago`;
  }

  function extractFilenameFromUrl(url, fallback = 'image.png') {
    if (typeof url !== 'string' || !url.trim()) return fallback;
    try {
      const parsed = new URL(url);
      const segments = parsed.pathname.split('/').filter(Boolean);
      const last = segments[segments.length - 1] || '';
      const decoded = decodeURIComponent(last).trim();
      if (decoded && decoded.length <= 120) {
        return decoded;
      }
    } catch {
      // Ignore unparseable URLs and use fallback.
    }
    return fallback;
  }

  function resolveServerUrl(relativePath, apiBase = API_BASE) {
    if (typeof relativePath !== 'string' || !relativePath.startsWith('/')) {
      return '';
    }
    return `${apiBase.replace(/\/+$/, '')}${relativePath}`;
  }

  function normalizeMimeType(rawType) {
    if (typeof rawType !== 'string') return '';
    const base = rawType.split(';')[0].trim().toLowerCase();
    return base === 'image/jpg' ? 'image/jpeg' : base;
  }

  async function readErrorMessage(response, fallbackMessage) {
    let errorMessage = fallbackMessage;
    try {
      const data = await response.json();
      if (data && typeof data.error === 'string' && data.error) {
        errorMessage = data.error;
      }
    } catch {
      // Ignore non-JSON error responses.
    }
    const err = new Error(errorMessage);
    err.status = response.status;
    return err;
  }

  async function sendNativeMessage(
    action,
    chromeApi = typeof chrome !== 'undefined' ? chrome : null,
  ) {
    if (
      !chromeApi ||
      !chromeApi.runtime ||
      typeof chromeApi.runtime.sendNativeMessage !== 'function'
    ) {
      throw new Error('Native host unavailable.');
    }
    let response;
    try {
      response = await chromeApi.runtime.sendNativeMessage(NATIVE_HOST_NAME, {
        action,
      });
    } catch {
      const extId = chromeApi.runtime.id || '<extension-id>';
      throw new Error(
        `Host setup required. Run node native-host/install.cjs ${extId} from the AirBridge folder.`,
      );
    }
    if (!response || response.ok !== true) {
      throw new Error(
        response?.error || 'AirBridge could not complete that action.',
      );
    }
    return response;
  }

  async function ensureServerRunning(
    chromeApi = typeof chrome !== 'undefined' ? chrome : null,
  ) {
    return sendNativeMessage('ensureServer', chromeApi);
  }

  async function withAutoStartRetry(requestFn, options = {}) {
    try {
      const data = await requestFn();
      return { data, startedServer: false };
    } catch (error) {
      if (error && typeof error.status === 'number') {
        throw error;
      }
      if (typeof options.onStartingServer === 'function') {
        options.onStartingServer();
      }
      const ensureServer =
        typeof options.ensureServer === 'function'
          ? options.ensureServer
          : options.chromeApi
            ? () => ensureServerRunning(options.chromeApi)
            : null;
      if (typeof ensureServer !== 'function') {
        throw new Error(
          'AirBridge server is offline. Turn on Local network sharing and try again.',
        );
      }
      await ensureServer();
      const data = await requestFn();
      return { data, startedServer: true };
    }
  }

  async function fetchServerInfo(options = {}) {
    const apiBase = options.apiBase || API_BASE;
    const fetchImpl = options.fetchImpl || fetch;
    const response = await fetchImpl(`${apiBase}/api/info`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });
    if (!response.ok) {
      throw await readErrorMessage(
        response,
        `Unable to read server info (${response.status}).`,
      );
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
      throw await readErrorMessage(
        response,
        `Unable to read clipboard history (${response.status}).`,
      );
    }
    const data = await response.json();
    return Array.isArray(data?.items) ? data.items : [];
  }

  async function postClipboardPayload(text, options = {}) {
    const apiBase = options.apiBase || API_BASE;
    const fetchImpl = options.fetchImpl || fetch;
    const response = await fetchImpl(`${apiBase}/api/clipboard`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
    });

    if (!response.ok) {
      throw await readErrorMessage(
        response,
        `Could not send (${response.status}).`,
      );
    }

    return response.json();
  }

  async function postClipboardWithAutoStart(text, options = {}) {
    const validation = validateClipboardText(text);
    if (!validation.valid) {
      throw new Error(validation.error);
    }
    return withAutoStartRetry(
      () => postClipboardPayload(text, options),
      options,
    );
  }

  async function postClipboardImage(imageBody, options = {}) {
    const apiBase = options.apiBase || API_BASE;
    const fetchImpl = options.fetchImpl || fetch;
    const contentType =
      normalizeMimeType(options.contentType || imageBody?.type) ||
      'application/octet-stream';
    const headers = {
      'Content-Type': contentType,
    };
    if (typeof options.filename === 'string' && options.filename.trim()) {
      headers['X-Clipboard-Filename'] = encodeURIComponent(
        options.filename.trim().slice(0, 120),
      );
    }
    if (typeof options.from === 'string' && options.from.trim()) {
      headers['X-Clipboard-From'] = encodeURIComponent(
        options.from.trim().slice(0, 80),
      );
    }

    const byteLength =
      typeof imageBody?.byteLength === 'number'
        ? imageBody.byteLength
        : typeof imageBody?.size === 'number'
          ? imageBody.size
          : 0;
    if (byteLength <= 0) {
      throw new Error('Image data is required.');
    }
    if (byteLength > MAX_CLIPBOARD_IMAGE_BYTES) {
      throw new Error('Image exceeds the 15 MB clipboard limit.');
    }

    const response = await fetchImpl(`${apiBase}/api/clipboard/image`, {
      method: 'POST',
      headers,
      body: imageBody,
    });

    if (!response.ok) {
      throw await readErrorMessage(
        response,
        `Could not send image (${response.status}).`,
      );
    }

    return response.json();
  }

  async function postClipboardImageWithAutoStart(imageBody, options = {}) {
    return withAutoStartRetry(
      () => postClipboardImage(imageBody, options),
      options,
    );
  }

  function buildUploadFormData(files) {
    const fileList = Array.from(files || []).filter(Boolean);
    if (fileList.length === 0) {
      throw new Error('Select at least one file to upload.');
    }
    const formData = new FormData();
    for (const file of fileList) {
      const filename =
        typeof file.name === 'string' && file.name.trim()
          ? file.name.trim()
          : 'file';
      formData.append('files', file, filename);
    }
    return formData;
  }

  async function uploadFiles(files, options = {}) {
    const apiBase = options.apiBase || API_BASE;
    const formData = buildUploadFormData(files);

    if (
      !options.fetchImpl &&
      typeof options.onProgress === 'function' &&
      typeof XMLHttpRequest !== 'undefined'
    ) {
      return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('POST', `${apiBase}/api/upload`, true);
        xhr.upload.addEventListener('progress', (event) => {
          if (event.lengthComputable && event.total > 0) {
            options.onProgress({
              loaded: event.loaded,
              total: event.total,
              percent: Math.min(
                100,
                Math.round((event.loaded / event.total) * 100),
              ),
            });
          }
        });
        xhr.addEventListener('load', () => {
          let payload = null;
          try {
            payload = JSON.parse(xhr.responseText || '{}');
          } catch {
            payload = null;
          }
          if (xhr.status >= 200 && xhr.status < 300) {
            options.onProgress({ loaded: 1, total: 1, percent: 100 });
            resolve(payload || { success: true });
            return;
          }
          const err = new Error(
            (payload && typeof payload.error === 'string' && payload.error) ||
              `Upload failed (${xhr.status}).`,
          );
          err.status = xhr.status;
          reject(err);
        });
        xhr.addEventListener('error', () => {
          reject(new TypeError('Upload network error'));
        });
        xhr.addEventListener('abort', () => {
          const err = new Error('Upload canceled.');
          err.status = 499;
          reject(err);
        });
        xhr.send(formData);
      });
    }

    const fetchImpl = options.fetchImpl || fetch;
    const response = await fetchImpl(`${apiBase}/api/upload`, {
      method: 'POST',
      body: formData,
    });
    if (!response.ok) {
      throw await readErrorMessage(
        response,
        `Upload failed (${response.status}).`,
      );
    }
    return response.json();
  }

  async function uploadFilesWithAutoStart(files, options = {}) {
    const fileList = Array.from(files || []).filter(Boolean);
    if (fileList.length === 0) {
      throw new Error('Select at least one file to upload.');
    }
    return withAutoStartRetry(() => uploadFiles(fileList, options), options);
  }

  const api = {
    DISABLED_KEY,
    API_BASE,
    WS_URL,
    NATIVE_HOST_NAME,
    MAX_CLIPBOARD_BYTES,
    MAX_CLIPBOARD_IMAGE_BYTES,
    SUPPORTED_IMAGE_MIME_TYPES,
    getUtf8ByteLength,
    validateClipboardText,
    formatRoomAddress,
    formatPeerStatus,
    formatTabPreview,
    isShareableTabUrl,
    formatSentConfirmation,
    formatBytes,
    formatRelativeTime,
    extractFilenameFromUrl,
    resolveServerUrl,
    normalizeMimeType,
    sendNativeMessage,
    ensureServerRunning,
    fetchServerInfo,
    fetchClipboardItems,
    postClipboardPayload,
    postClipboardWithAutoStart,
    postClipboardImage,
    postClipboardImageWithAutoStart,
    uploadFiles,
    uploadFilesWithAutoStart,
  };

  if (rootScope && typeof rootScope === 'object') {
    rootScope.AirBridgeApi = api;
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : self);
