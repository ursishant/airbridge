const API_BASE = 'http://localhost:5050';
const NATIVE_HOST_NAME = 'com.airbridge.host';
const MAX_CLIPBOARD_BYTES = 256 * 1024;
const MAX_CLIPBOARD_IMAGE_BYTES = 10 * 1024 * 1024;
const BADGE_DURATION_MS = 2500;
const DEFAULT_SENDER_NAME = 'Chrome Extension';

const SUPPORTED_IMAGE_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

const MIME_TO_EXT = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

const MENU_IDS = {
  LINK: 'airbridge-send-link',
  SELECTION: 'airbridge-send-selection',
  PAGE: 'airbridge-send-page',
  IMAGE: 'airbridge-send-image',
};

const COMMANDS = {
  SEND_CURRENT_TAB: 'send-current-tab',
};

const CONTEXT_MENU_ITEMS = [
  {
    id: MENU_IDS.LINK,
    title: 'Send link to AirBridge',
    contexts: ['link'],
  },
  {
    id: MENU_IDS.SELECTION,
    title: 'Send selection to AirBridge',
    contexts: ['selection'],
  },
  {
    id: MENU_IDS.PAGE,
    title: 'Send page URL to AirBridge',
    contexts: ['page'],
  },
  {
    id: MENU_IDS.IMAGE,
    title: 'Send image to AirBridge',
    contexts: ['image'],
  },
];

let badgeClearTimer = null;

async function openDashboard() {
  const [dashboard] = await chrome.runtime.getContexts({
    contextTypes: ['TAB'],
  });
  if (dashboard) {
    try {
      await chrome.tabs.update(dashboard.tabId, { active: true });
      await chrome.windows.update(dashboard.windowId, { focused: true });
      return;
    } catch {
      // A tab or window can close between lookup and activation.
    }
  }
  await chrome.tabs.create({ url: chrome.runtime.getURL('index.html') });
}

function getUtf8ByteLength(text) {
  return new TextEncoder().encode(text).length;
}

function isShareableTabUrl(url) {
  return typeof url === 'string' && /^https?:\/\//i.test(url.trim());
}

function normalizeImageMimeType(contentType) {
  if (typeof contentType !== 'string') return '';
  const base = contentType.split(';')[0].trim().toLowerCase();
  if (base === 'image/jpg') return 'image/jpeg';
  return base;
}

function deriveImageFilename(srcUrl, contentType) {
  const mime = normalizeImageMimeType(contentType);
  const fallbackExt = MIME_TO_EXT[mime] || 'png';
  if (typeof srcUrl === 'string' && /^https?:\/\//i.test(srcUrl.trim())) {
    try {
      const parsed = new URL(srcUrl.trim());
      const rawName = parsed.pathname.split('/').filter(Boolean).pop() || '';
      const decoded = decodeURIComponent(rawName).replace(/[^\w.\-() ]+/g, '_');
      if (decoded && /\.[a-z0-9]{2,5}$/i.test(decoded)) {
        return decoded.slice(0, 120);
      }
      if (decoded) {
        return `${decoded.slice(0, 100)}.${fallbackExt}`;
      }
    } catch {
      // Fall through to default filename.
    }
  }
  return `webpage-image.${fallbackExt}`;
}

function extractContextMenuPayload(info, tab) {
  if (!info || typeof info !== 'object') return '';
  switch (info.menuItemId) {
    case MENU_IDS.LINK:
      return typeof info.linkUrl === 'string' ? info.linkUrl.trim() : '';
    case MENU_IDS.SELECTION:
      return typeof info.selectionText === 'string' ? info.selectionText : '';
    case MENU_IDS.PAGE: {
      const pageUrl =
        typeof info.pageUrl === 'string' && info.pageUrl.trim()
          ? info.pageUrl.trim()
          : tab && typeof tab.url === 'string'
            ? tab.url.trim()
            : '';
      return pageUrl;
    }
    case MENU_IDS.IMAGE:
      return typeof info.srcUrl === 'string' ? info.srcUrl.trim() : '';
    default:
      return '';
  }
}

function registerContextMenus(
  chromeApi = typeof chrome !== 'undefined' ? chrome : null,
) {
  if (!chromeApi || !chromeApi.contextMenus) return Promise.resolve();
  return new Promise((resolve) => {
    const createAll = () => {
      for (const item of CONTEXT_MENU_ITEMS) {
        try {
          chromeApi.contextMenus.create(item, () => {
            if (chromeApi.runtime) {
              void chromeApi.runtime.lastError;
            }
          });
        } catch {
          // Ignore duplicate creation errors during concurrent startup/install.
        }
      }
      resolve();
    };

    try {
      const maybePromise = chromeApi.contextMenus.removeAll(() => {
        if (chromeApi.runtime) {
          void chromeApi.runtime.lastError;
        }
        createAll();
      });
      if (maybePromise && typeof maybePromise.then === 'function') {
        // Callback already invoked createAll; swallow any unhandled rejection.
        maybePromise.catch(() => {});
      }
    } catch {
      createAll();
    }
  });
}

function flashBadge(
  kind,
  chromeApi = typeof chrome !== 'undefined' ? chrome : null,
  durationMs = BADGE_DURATION_MS,
) {
  if (!chromeApi || !chromeApi.action) return;
  const isSuccess = kind === 'success';
  const text = isSuccess ? '✓' : '!';
  const color = isSuccess ? '#10b981' : '#ef4444';

  if (badgeClearTimer !== null) {
    clearTimeout(badgeClearTimer);
    badgeClearTimer = null;
  }

  try {
    Promise.resolve(chromeApi.action.setBadgeBackgroundColor({ color })).catch(
      () => {},
    );
    if (typeof chromeApi.action.setBadgeTextColor === 'function') {
      Promise.resolve(
        chromeApi.action.setBadgeTextColor({ color: '#ffffff' }),
      ).catch(() => {});
    }
    Promise.resolve(chromeApi.action.setBadgeText({ text })).catch(() => {});
  } catch {
    // Badge updates are best-effort.
  }

  badgeClearTimer = setTimeout(() => {
    badgeClearTimer = null;
    try {
      Promise.resolve(chromeApi.action.setBadgeText({ text: '' })).catch(
        () => {},
      );
    } catch {
      // Ignore badge clear failures.
    }
  }, durationMs);
}

async function ensureServerRunning(
  chromeApi = typeof chrome !== 'undefined' ? chrome : null,
) {
  if (
    !chromeApi ||
    !chromeApi.runtime ||
    typeof chromeApi.runtime.sendNativeMessage !== 'function'
  ) {
    throw new Error('Native host unavailable.');
  }
  const response = await chromeApi.runtime.sendNativeMessage(NATIVE_HOST_NAME, {
    action: 'ensureServer',
  });
  if (!response || response.ok !== true) {
    throw new Error(response?.error || 'Could not start AirBridge server.');
  }
  return response;
}

async function postClipboardText(text, options = {}) {
  const apiBase = options.apiBase || API_BASE;
  const fetchImpl = options.fetchImpl || fetch;
  const response = await fetchImpl(`${apiBase}/api/clipboard`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
  });

  if (!response.ok) {
    let errorMessage = `Failed to send (${response.status})`;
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

async function sendTextToAirBridge(text, options = {}) {
  const chromeApi =
    options.chromeApi || (typeof chrome !== 'undefined' ? chrome : null);
  if (typeof text !== 'string' || text.trim().length === 0) {
    throw new Error('Clipboard text is required.');
  }
  if (getUtf8ByteLength(text) > MAX_CLIPBOARD_BYTES) {
    throw new Error('Clipboard text exceeds the 256 KiB limit.');
  }

  try {
    return await postClipboardText(text, options);
  } catch (error) {
    if (error && typeof error.status === 'number') {
      throw error;
    }
    await ensureServerRunning(chromeApi);
    return postClipboardText(text, options);
  }
}

async function postClipboardImage(bytes, options = {}) {
  const apiBase = options.apiBase || API_BASE;
  const fetchImpl = options.fetchImpl || fetch;
  const mime = normalizeImageMimeType(options.contentType);
  const contentType = SUPPORTED_IMAGE_MIME_TYPES.has(mime)
    ? mime
    : 'application/octet-stream';
  const filename = options.filename || deriveImageFilename('', contentType);
  const from = options.from || DEFAULT_SENDER_NAME;

  const response = await fetchImpl(`${apiBase}/api/clipboard/image`, {
    method: 'POST',
    headers: {
      'Content-Type': contentType,
      'x-clipboard-filename': encodeURIComponent(filename),
      'x-clipboard-from': encodeURIComponent(from),
    },
    body: bytes,
  });

  if (!response.ok) {
    let errorMessage = `Failed to send image (${response.status})`;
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

async function sendImageToAirBridge(bytes, options = {}) {
  const chromeApi =
    options.chromeApi || (typeof chrome !== 'undefined' ? chrome : null);
  const byteLength =
    bytes instanceof ArrayBuffer
      ? bytes.byteLength
      : ArrayBuffer.isView(bytes)
        ? bytes.byteLength
        : typeof bytes?.size === 'number'
          ? bytes.size
          : 0;
  if (byteLength === 0) {
    throw new Error('Image bytes are required.');
  }
  if (byteLength > MAX_CLIPBOARD_IMAGE_BYTES) {
    throw new Error('Image exceeds the 10 MiB limit.');
  }

  try {
    return await postClipboardImage(bytes, options);
  } catch (error) {
    if (error && typeof error.status === 'number') {
      throw error;
    }
    await ensureServerRunning(chromeApi);
    return postClipboardImage(bytes, options);
  }
}

async function sendImageUrlToAirBridge(srcUrl, options = {}) {
  const cleanUrl = typeof srcUrl === 'string' ? srcUrl.trim() : '';
  if (!cleanUrl) {
    throw new Error('Image URL is required.');
  }

  const imageFetchImpl = options.imageFetchImpl || options.fetchImpl || fetch;
  let fetchedBytes = null;
  let fetchedMime = '';

  try {
    const response = await imageFetchImpl(cleanUrl, { method: 'GET' });
    if (response && response.ok) {
      const headerMime = normalizeImageMimeType(
        response.headers && typeof response.headers.get === 'function'
          ? response.headers.get('content-type')
          : '',
      );
      const isAcceptableType =
        !headerMime ||
        headerMime === 'application/octet-stream' ||
        SUPPORTED_IMAGE_MIME_TYPES.has(headerMime);

      if (isAcceptableType) {
        const arrayBuffer = await response.arrayBuffer();
        if (
          arrayBuffer &&
          arrayBuffer.byteLength > 0 &&
          arrayBuffer.byteLength <= MAX_CLIPBOARD_IMAGE_BYTES
        ) {
          fetchedBytes = new Uint8Array(arrayBuffer);
          fetchedMime = headerMime;
        }
      }
    }
  } catch {
    // Cross-origin or network error fetching image bytes: fall back to URL below.
  }

  if (fetchedBytes) {
    try {
      const filename = deriveImageFilename(cleanUrl, fetchedMime);
      const result = await sendImageToAirBridge(fetchedBytes, {
        ...options,
        contentType: fetchedMime,
        filename,
      });
      return { mode: 'image', result };
    } catch (error) {
      // If the server rejected the image format (e.g. unsupported MIME/magic bytes),
      // fall back to sharing the image URL when it is a shareable HTTP(S) URL.
      if (
        !(error && typeof error.status === 'number') ||
        !isShareableTabUrl(cleanUrl)
      ) {
        throw error;
      }
    }
  }

  if (!isShareableTabUrl(cleanUrl)) {
    throw new Error('Could not read image bytes.');
  }

  const result = await sendTextToAirBridge(cleanUrl, options);
  return { mode: 'url-fallback', result };
}

async function handleContextMenuClick(info, tab, options = {}) {
  const chromeApi =
    options.chromeApi || (typeof chrome !== 'undefined' ? chrome : null);
  const badgeDurationMs =
    typeof options.badgeDurationMs === 'number'
      ? options.badgeDurationMs
      : BADGE_DURATION_MS;

  if (info && info.menuItemId === MENU_IDS.IMAGE) {
    const srcUrl = extractContextMenuPayload(info, tab);
    if (!srcUrl) {
      flashBadge('error', chromeApi, badgeDurationMs);
      return { ok: false, error: 'Nothing to send.' };
    }
    try {
      const { mode, result } = await sendImageUrlToAirBridge(srcUrl, options);
      flashBadge('success', chromeApi, badgeDurationMs);
      return { ok: true, mode, result };
    } catch (error) {
      flashBadge('error', chromeApi, badgeDurationMs);
      return {
        ok: false,
        error:
          error instanceof Error
            ? error.message
            : 'Failed to send image to AirBridge.',
      };
    }
  }

  const text = extractContextMenuPayload(info, tab);
  if (!text || text.trim().length === 0) {
    flashBadge('error', chromeApi, badgeDurationMs);
    return { ok: false, error: 'Nothing to send.' };
  }

  try {
    const result = await sendTextToAirBridge(text, options);
    flashBadge('success', chromeApi, badgeDurationMs);
    return { ok: true, result };
  } catch (error) {
    flashBadge('error', chromeApi, badgeDurationMs);
    return {
      ok: false,
      error:
        error instanceof Error ? error.message : 'Failed to send to AirBridge.',
    };
  }
}

async function handleCommand(command, options = {}) {
  if (command !== COMMANDS.SEND_CURRENT_TAB) {
    return { ok: false, ignored: true };
  }

  const chromeApi =
    options.chromeApi || (typeof chrome !== 'undefined' ? chrome : null);
  const badgeDurationMs =
    typeof options.badgeDurationMs === 'number'
      ? options.badgeDurationMs
      : BADGE_DURATION_MS;

  try {
    if (!chromeApi || !chromeApi.tabs || !chromeApi.tabs.query) {
      throw new Error('Tabs API unavailable.');
    }
    const [tab] = await chromeApi.tabs.query({
      active: true,
      currentWindow: true,
    });
    const url = tab && typeof tab.url === 'string' ? tab.url.trim() : '';
    if (!isShareableTabUrl(url)) {
      flashBadge('error', chromeApi, badgeDurationMs);
      return { ok: false, error: 'No shareable active tab URL.' };
    }
    const result = await sendTextToAirBridge(url, options);
    flashBadge('success', chromeApi, badgeDurationMs);
    return { ok: true, url, result };
  } catch (error) {
    flashBadge('error', chromeApi, badgeDurationMs);
    return {
      ok: false,
      error:
        error instanceof Error
          ? error.message
          : 'Failed to send active tab to AirBridge.',
    };
  }
}

if (typeof chrome !== 'undefined' && chrome.runtime) {
  chrome.runtime.onInstalled.addListener(({ reason }) => {
    void registerContextMenus();
    if (reason === 'install') {
      void openDashboard();
    }
  });

  if (chrome.runtime.onStartup) {
    chrome.runtime.onStartup.addListener(() => {
      void registerContextMenus();
    });
  }

  if (chrome.contextMenus && chrome.contextMenus.onClicked) {
    chrome.contextMenus.onClicked.addListener((info, tab) => {
      void handleContextMenuClick(info, tab);
    });
  }

  if (chrome.commands && chrome.commands.onCommand) {
    chrome.commands.onCommand.addListener((command) => {
      void handleCommand(command);
    });
  }
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    API_BASE,
    MAX_CLIPBOARD_BYTES,
    MAX_CLIPBOARD_IMAGE_BYTES,
    MENU_IDS,
    COMMANDS,
    CONTEXT_MENU_ITEMS,
    isShareableTabUrl,
    deriveImageFilename,
    extractContextMenuPayload,
    registerContextMenus,
    flashBadge,
    sendTextToAirBridge,
    postClipboardImage,
    sendImageToAirBridge,
    sendImageUrlToAirBridge,
    handleContextMenuClick,
    handleCommand,
  };
}
