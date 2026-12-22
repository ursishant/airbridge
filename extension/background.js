if (
  typeof importScripts === 'function' &&
  typeof globalThis !== 'undefined' &&
  !globalThis.AirBridgeApi
) {
  importScripts('api.js');
}

const api =
  (typeof globalThis !== 'undefined' && globalThis.AirBridgeApi) ||
  (typeof require === 'function' ? require('./api.js') : null);

const {
  API_BASE,
  MAX_CLIPBOARD_BYTES,
  MAX_CLIPBOARD_IMAGE_BYTES,
  SUPPORTED_IMAGE_MIME_TYPES,
  isShareableTabUrl,
  extractFilenameFromUrl,
  normalizeMimeType,
  postClipboardWithAutoStart,
  postClipboardImageWithAutoStart,
} = api;

const BADGE_DURATION_MS = 2500;

const MENU_IDS = {
  LINK: 'airbridge-send-link',
  SELECTION: 'airbridge-send-selection',
  PAGE: 'airbridge-send-page',
  IMAGE: 'airbridge-send-image',
};

const COMMAND_NAMES = {
  OPEN_SIDE_PANEL: 'open-side-panel',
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
  const { data } = await postClipboardWithAutoStart(text, {
    ...options,
    chromeApi,
  });
  return data;
}

async function sendImageUrlToAirBridge(srcUrl, options = {}) {
  const trimmedUrl = typeof srcUrl === 'string' ? srcUrl.trim() : '';
  if (!trimmedUrl) {
    throw new Error('No image URL to send.');
  }
  const chromeApi =
    options.chromeApi || (typeof chrome !== 'undefined' ? chrome : null);
  const imageFetchImpl = options.imageFetchImpl || options.fetchImpl || fetch;

  let imageFetchError = null;
  try {
    const response = await imageFetchImpl(trimmedUrl, { method: 'GET' });
    if (!response || !response.ok) {
      throw new Error(`Image fetch failed (${response?.status || 'network'}).`);
    }
    const contentType = normalizeMimeType(
      response.headers?.get?.('content-type') || '',
    );
    const arrayBuffer = await response.arrayBuffer();
    if (!arrayBuffer || arrayBuffer.byteLength === 0) {
      throw new Error('Image response was empty.');
    }
    if (arrayBuffer.byteLength > MAX_CLIPBOARD_IMAGE_BYTES) {
      throw new Error('Image exceeds the 15 MB clipboard limit.');
    }
    const effectiveMime = SUPPORTED_IMAGE_MIME_TYPES.has(contentType)
      ? contentType
      : 'application/octet-stream';
    const filename = extractFilenameFromUrl(trimmedUrl, 'webpage-image.png');
    const { data } = await postClipboardImageWithAutoStart(arrayBuffer, {
      ...options,
      chromeApi,
      contentType: effectiveMime,
      filename,
    });
    return { mode: 'image', result: data };
  } catch (error) {
    imageFetchError = error;
  }

  // Fallback to sending the image URL as text if fetching image bytes failed (e.g. CORS/cross-origin).
  if (isShareableTabUrl(trimmedUrl)) {
    const result = await sendTextToAirBridge(trimmedUrl, {
      ...options,
      chromeApi,
    });
    return { mode: 'url-fallback', result };
  }

  throw imageFetchError || new Error('Could not send image to AirBridge.');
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
      const outcome = await sendImageUrlToAirBridge(srcUrl, options);
      flashBadge('success', chromeApi, badgeDurationMs);
      return { ok: true, mode: outcome.mode, result: outcome.result };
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

async function resolveActiveTab(tab, chromeApi) {
  if (tab && typeof tab.url === 'string' && tab.url.trim()) {
    return tab;
  }
  if (!chromeApi?.tabs || typeof chromeApi.tabs.query !== 'function') {
    return tab || null;
  }
  const [activeTab] = await chromeApi.tabs.query({
    active: true,
    lastFocusedWindow: true,
  });
  return activeTab || tab || null;
}

async function handleCommand(command, tab, options = {}) {
  const chromeApi =
    options.chromeApi || (typeof chrome !== 'undefined' ? chrome : null);
  const badgeDurationMs =
    typeof options.badgeDurationMs === 'number'
      ? options.badgeDurationMs
      : BADGE_DURATION_MS;

  if (command === COMMAND_NAMES.OPEN_SIDE_PANEL) {
    if (
      !chromeApi?.sidePanel ||
      typeof chromeApi.sidePanel.open !== 'function'
    ) {
      return { ok: false, error: 'Side panel API unavailable.' };
    }
    let windowId = typeof tab?.windowId === 'number' ? tab.windowId : null;
    if (windowId === null) {
      const activeTab = await resolveActiveTab(tab, chromeApi);
      if (typeof activeTab?.windowId === 'number') {
        windowId = activeTab.windowId;
      }
    }
    if (
      windowId === null &&
      chromeApi.windows &&
      typeof chromeApi.windows.getLastFocused === 'function'
    ) {
      const win = await chromeApi.windows.getLastFocused();
      if (typeof win?.id === 'number') {
        windowId = win.id;
      }
    }
    if (windowId === null) {
      return { ok: false, error: 'No active browser window found.' };
    }
    try {
      await chromeApi.sidePanel.open({ windowId });
      return { ok: true, windowId };
    } catch (error) {
      return {
        ok: false,
        error:
          error instanceof Error ? error.message : 'Could not open side panel.',
      };
    }
  }

  if (command === COMMAND_NAMES.SEND_CURRENT_TAB) {
    const activeTab = await resolveActiveTab(tab, chromeApi);
    const url =
      activeTab && typeof activeTab.url === 'string'
        ? activeTab.url.trim()
        : '';
    if (!isShareableTabUrl(url)) {
      flashBadge('error', chromeApi, badgeDurationMs);
      return { ok: false, error: 'Active tab URL is not shareable.' };
    }
    try {
      const result = await sendTextToAirBridge(url, options);
      flashBadge('success', chromeApi, badgeDurationMs);
      return { ok: true, result };
    } catch (error) {
      flashBadge('error', chromeApi, badgeDurationMs);
      return {
        ok: false,
        error:
          error instanceof Error
            ? error.message
            : 'Failed to send current tab.',
      };
    }
  }

  return { ok: false, error: `Unknown command: ${command}` };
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
    chrome.commands.onCommand.addListener((command, tab) => {
      void handleCommand(command, tab);
    });
  }
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    API_BASE,
    MAX_CLIPBOARD_BYTES,
    MENU_IDS,
    COMMAND_NAMES,
    CONTEXT_MENU_ITEMS,
    extractContextMenuPayload,
    registerContextMenus,
    flashBadge,
    sendTextToAirBridge,
    sendImageUrlToAirBridge,
    handleContextMenuClick,
    handleCommand,
  };
}
