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

const { API_BASE, MAX_CLIPBOARD_BYTES, getExtensionApi } = clipboardClient;
const BADGE_DURATION_MS = 2500;
const LAST_CONTEXT_MENU_ERROR_KEY = 'airbridge_last_context_menu_error';
const DEFAULT_ACTION_TITLE = 'AirBridge controls';

const MENU_IDS = {
  LINK: 'airbridge-send-link',
  SELECTION: 'airbridge-send-selection',
  PAGE: 'airbridge-send-page',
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
];

let badgeClearTimer = null;

async function openDashboard(chromeApi = getExtensionApi()) {
  if (!chromeApi || !chromeApi.runtime || !chromeApi.tabs) return null;
  const dashboardUrl = chromeApi.runtime.getURL('index.html');
  if (typeof chromeApi.runtime.getContexts === 'function') {
    try {
      const contexts = await chromeApi.runtime.getContexts({
        contextTypes: ['TAB'],
        documentUrls: [dashboardUrl],
      });
      const dashboard = Array.isArray(contexts) ? contexts[0] : null;
      if (dashboard && typeof dashboard.tabId === 'number') {
        await chromeApi.tabs.update(dashboard.tabId, { active: true });
        if (
          typeof dashboard.windowId === 'number' &&
          chromeApi.windows &&
          typeof chromeApi.windows.update === 'function'
        ) {
          await chromeApi.windows.update(dashboard.windowId, { focused: true });
        }
        return { reused: true, tabId: dashboard.tabId };
      }
    } catch {
      // A tab or window can close between lookup and activation.
    }
  } else if (typeof chromeApi.tabs.query === 'function') {
    try {
      const tabs = await chromeApi.tabs.query({ url: dashboardUrl });
      const dashboard = Array.isArray(tabs) ? tabs[0] : null;
      if (dashboard && typeof dashboard.id === 'number') {
        await chromeApi.tabs.update(dashboard.id, { active: true });
        if (
          typeof dashboard.windowId === 'number' &&
          chromeApi.windows &&
          typeof chromeApi.windows.update === 'function'
        ) {
          await chromeApi.windows.update(dashboard.windowId, { focused: true });
        }
        return { reused: true, tabId: dashboard.id };
      }
    } catch {
      // Fall through to creating a new tab.
    }
  }
  const tab = await chromeApi.tabs.create({ url: dashboardUrl });
  return { reused: false, tab };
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
  const chromeApi = getExtensionApi(options.chromeApi);
  const { data } = await clipboardClient.sendClipboardWithAutoStart(text, {
    ...options,
    chromeApi,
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
  const text = extractContextMenuPayload(info, tab);
  if (!text || text.trim().length === 0) {
    const errorMessage = 'Nothing to send.';
    flashBadge('error', chromeApi, badgeDurationMs);
    await persistContextMenuError(errorMessage, chromeApi);
    return { ok: false, error: errorMessage };
  }

  try {
    const result = await sendTextToAirBridge(text, options);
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

const runtimeApi = getExtensionApi();
if (runtimeApi && runtimeApi.runtime) {
  runtimeApi.runtime.onInstalled.addListener(({ reason }) => {
    void registerContextMenus(runtimeApi);
    if (reason === 'install') {
      void openDashboard(runtimeApi);
    }
  });

  if (runtimeApi.runtime.onStartup) {
    runtimeApi.runtime.onStartup.addListener(() => {
      void registerContextMenus(runtimeApi);
    });
  }

  if (runtimeApi.contextMenus && runtimeApi.contextMenus.onClicked) {
    runtimeApi.contextMenus.onClicked.addListener((info, tab) => {
      void handleContextMenuClick(info, tab, { chromeApi: runtimeApi });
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
    CONTEXT_MENU_ITEMS,
    openDashboard,
    extractContextMenuPayload,
    registerContextMenus,
    flashBadge,
    persistContextMenuError,
    clearContextMenuError,
    sendTextToAirBridge,
    handleContextMenuClick,
  };
}
