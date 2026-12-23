if (
  typeof globalThis.AirBridgeClipboardClient === 'undefined' &&
  typeof importScripts === 'function'
) {
  importScripts('clipboard-client.js');
}

const clipboardClient =
  typeof module !== 'undefined' &&
  module.exports &&
  typeof require === 'function'
    ? require('./clipboard-client.js')
    : globalThis.AirBridgeClipboardClient;

const { API_BASE, MAX_CLIPBOARD_BYTES } = clipboardClient;
const BADGE_DURATION_MS = 2500;
const LAST_CONTEXT_MENU_ERROR_KEY = 'airbridge_last_context_menu_error';
const DEFAULT_ACTION_TITLE = 'AirBridge controls';

const MENU_IDS = {
  LINK: 'airbridge-send-link',
  SELECTION: 'airbridge-send-selection',
  PAGE: 'airbridge-send-page',
  IMAGE: 'airbridge-send-image',
};

const COMMAND_IDS = {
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

function isShareableUrl(url) {
  return typeof url === 'string' && /^https?:\/\//i.test(url.trim());
}

function inferImageFilename(srcUrl, contentType = '') {
  const extFromMime = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/webp': 'webp',
    'image/gif': 'gif',
  };
  const baseMime =
    typeof contentType === 'string'
      ? contentType.split(';')[0].trim().toLowerCase()
      : '';
  const fallbackExt = extFromMime[baseMime] || 'png';
  if (typeof srcUrl === 'string' && /^https?:\/\//i.test(srcUrl.trim())) {
    try {
      const parsed = new URL(srcUrl.trim());
      const lastSegment = parsed.pathname.split('/').filter(Boolean).pop();
      if (lastSegment) {
        const decoded = decodeURIComponent(lastSegment).replace(
          /[^\w.\-() ]+/g,
          '_',
        );
        if (decoded && decoded.length <= 120) {
          return decoded.includes('.') ? decoded : `${decoded}.${fallbackExt}`;
        }
      }
    } catch {
      // Fall back to default filename.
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

async function sendTextToAirBridge(text, options = {}) {
  const chromeApi =
    options.chromeApi || (typeof chrome !== 'undefined' ? chrome : null);
  const { data } = await clipboardClient.sendClipboardWithAutoStart(text, {
    ...options,
    ensureServer:
      typeof options.ensureServer === 'function'
        ? options.ensureServer
        : () =>
            clipboardClient.sendNativeHostMessage('ensureServer', {
              chromeApi,
              unavailableMessage: 'Native host unavailable.',
              fallbackErrorMessage: 'Could not start AirBridge server.',
            }),
  });
  return data;
}

async function sendImageToAirBridge(bytes, options = {}) {
  const chromeApi =
    options.chromeApi || (typeof chrome !== 'undefined' ? chrome : null);
  const { data } = await clipboardClient.sendClipboardImageWithAutoStart(
    bytes,
    {
      ...options,
      from: options.from || 'Chrome Extension',
      ensureServer:
        typeof options.ensureServer === 'function'
          ? options.ensureServer
          : () =>
              clipboardClient.sendNativeHostMessage('ensureServer', {
                chromeApi,
                unavailableMessage: 'Native host unavailable.',
                fallbackErrorMessage: 'Could not start AirBridge server.',
              }),
    },
  );
  return data;
}

async function sendWebpageImage(srcUrl, options = {}) {
  const imageFetchImpl = options.imageFetchImpl || options.fetchImpl || fetch;
  let imageBytes = null;
  let contentType = '';

  try {
    const response = await imageFetchImpl(srcUrl);
    if (response && response.ok) {
      contentType =
        (response.headers &&
          typeof response.headers.get === 'function' &&
          response.headers.get('content-type')) ||
        '';
      const baseMime = contentType.split(';')[0].trim().toLowerCase();
      if (!baseMime || baseMime.startsWith('image/')) {
        const buffer = await response.arrayBuffer();
        if (
          buffer &&
          buffer.byteLength > 0 &&
          buffer.byteLength <= clipboardClient.MAX_CLIPBOARD_IMAGE_BYTES
        ) {
          imageBytes = buffer;
        }
      }
    }
  } catch {
    // Cross-origin or network fetch restrictions fall back to sending the image URL.
    imageBytes = null;
  }

  if (imageBytes) {
    try {
      const filename = inferImageFilename(srcUrl, contentType);
      const result = await sendImageToAirBridge(imageBytes, {
        ...options,
        mimeType: contentType,
        filename,
      });
      return { mode: 'image', result };
    } catch (error) {
      // Only fall back to URL text if the image format/size was rejected by the server (400/413/415).
      const status =
        error && typeof error.status === 'number' ? error.status : 0;
      if (status !== 400 && status !== 413 && status !== 415) {
        throw error;
      }
    }
  }

  const result = await sendTextToAirBridge(srcUrl, options);
  return { mode: 'url-fallback', result };
}

async function persistContextMenuError(
  errorMessage,
  chromeApi = typeof chrome !== 'undefined' ? chrome : null,
) {
  if (!chromeApi) return;
  if (
    chromeApi.storage &&
    chromeApi.storage.local &&
    typeof chromeApi.storage.local.set === 'function'
  ) {
    try {
      await chromeApi.storage.local.set({
        [LAST_CONTEXT_MENU_ERROR_KEY]: {
          message: errorMessage,
          timestamp: Date.now(),
        },
      });
    } catch {
      // Best-effort error persistence.
    }
  }
  if (chromeApi.action && typeof chromeApi.action.setTitle === 'function') {
    try {
      await chromeApi.action.setTitle({
        title: `AirBridge: ${errorMessage}`,
      });
    } catch {
      // Best-effort tooltip update.
    }
  }
}

async function clearContextMenuError(
  chromeApi = typeof chrome !== 'undefined' ? chrome : null,
) {
  if (!chromeApi) return;
  if (
    chromeApi.storage &&
    chromeApi.storage.local &&
    typeof chromeApi.storage.local.remove === 'function'
  ) {
    try {
      await chromeApi.storage.local.remove(LAST_CONTEXT_MENU_ERROR_KEY);
    } catch {
      // Best-effort error cleanup.
    }
  }
  if (chromeApi.action && typeof chromeApi.action.setTitle === 'function') {
    try {
      await chromeApi.action.setTitle({ title: DEFAULT_ACTION_TITLE });
    } catch {
      // Best-effort tooltip reset.
    }
  }
}

async function handleContextMenuClick(info, tab, options = {}) {
  const chromeApi =
    options.chromeApi || (typeof chrome !== 'undefined' ? chrome : null);
  const badgeDurationMs =
    typeof options.badgeDurationMs === 'number'
      ? options.badgeDurationMs
      : BADGE_DURATION_MS;
  const payload = extractContextMenuPayload(info, tab);
  if (!payload || payload.trim().length === 0) {
    const errorMessage = 'Nothing to send.';
    flashBadge('error', chromeApi, badgeDurationMs);
    await persistContextMenuError(errorMessage, chromeApi);
    return { ok: false, error: errorMessage };
  }

  try {
    if (info && info.menuItemId === MENU_IDS.IMAGE) {
      const outcome = await sendWebpageImage(payload, options);
      flashBadge('success', chromeApi, badgeDurationMs);
      await clearContextMenuError(chromeApi);
      return { ok: true, mode: outcome.mode, result: outcome.result };
    }

    const result = await sendTextToAirBridge(payload, options);
    flashBadge('success', chromeApi, badgeDurationMs);
    await clearContextMenuError(chromeApi);
    return { ok: true, result };
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : 'Failed to send to AirBridge.';
    flashBadge('error', chromeApi, badgeDurationMs);
    await persistContextMenuError(errorMessage, chromeApi);
    return {
      ok: false,
      error: errorMessage,
    };
  }
}

async function handleCommand(command, options = {}) {
  if (command !== COMMAND_IDS.SEND_CURRENT_TAB) {
    return { ok: false, ignored: true };
  }

  const chromeApi =
    options.chromeApi || (typeof chrome !== 'undefined' ? chrome : null);
  const badgeDurationMs =
    typeof options.badgeDurationMs === 'number'
      ? options.badgeDurationMs
      : BADGE_DURATION_MS;

  if (
    !chromeApi ||
    !chromeApi.tabs ||
    typeof chromeApi.tabs.query !== 'function'
  ) {
    const errorMessage = 'Active tab URL unavailable.';
    flashBadge('error', chromeApi, badgeDurationMs);
    await persistContextMenuError(errorMessage, chromeApi);
    return { ok: false, error: errorMessage };
  }

  try {
    const [tab] = await chromeApi.tabs.query({
      active: true,
      currentWindow: true,
    });
    const url = tab && typeof tab.url === 'string' ? tab.url.trim() : '';
    if (!isShareableUrl(url)) {
      const errorMessage = 'Open a webpage to send its URL.';
      flashBadge('error', chromeApi, badgeDurationMs);
      await persistContextMenuError(errorMessage, chromeApi);
      return { ok: false, error: errorMessage };
    }

    const result = await sendTextToAirBridge(url, options);
    flashBadge('success', chromeApi, badgeDurationMs);
    await clearContextMenuError(chromeApi);
    return { ok: true, url, result };
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : 'Failed to send to AirBridge.';
    flashBadge('error', chromeApi, badgeDurationMs);
    await persistContextMenuError(errorMessage, chromeApi);
    return { ok: false, error: errorMessage };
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
    LAST_CONTEXT_MENU_ERROR_KEY,
    DEFAULT_ACTION_TITLE,
    MENU_IDS,
    COMMAND_IDS,
    CONTEXT_MENU_ITEMS,
    isShareableUrl,
    inferImageFilename,
    extractContextMenuPayload,
    registerContextMenus,
    flashBadge,
    persistContextMenuError,
    clearContextMenuError,
    sendTextToAirBridge,
    sendImageToAirBridge,
    sendWebpageImage,
    handleContextMenuClick,
    handleCommand,
  };
}
