const API_BASE = 'http://localhost:5050';
const NATIVE_HOST_NAME = 'com.airbridge.host';
const MAX_CLIPBOARD_BYTES = 256 * 1024;
const BADGE_DURATION_MS = 2500;

const MENU_IDS = {
  LINK: 'airbridge-send-link',
  SELECTION: 'airbridge-send-selection',
  PAGE: 'airbridge-send-page',
};

const MESSAGE_TYPES = {
  NATIVE_ACTION: 'airbridge:native-action',
  POST_CLIPBOARD: 'airbridge:post-clipboard',
  SEND_CLIPBOARD: 'airbridge:send-clipboard',
};

const ALLOWED_NATIVE_ACTIONS = new Set([
  'getStatus',
  'ensureServer',
  'stopServer',
]);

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

async function sendNativeMessage(
  action,
  chromeApi = typeof chrome !== 'undefined' ? chrome : null,
) {
  if (
    !chromeApi ||
    !chromeApi.runtime ||
    typeof chromeApi.runtime.sendNativeMessage !== 'function'
  ) {
    const err = new Error('Native host unavailable.');
    err.errorCode = 'HOST_UNAVAILABLE';
    throw err;
  }

  let response;
  try {
    response = await chromeApi.runtime.sendNativeMessage(NATIVE_HOST_NAME, {
      action,
    });
  } catch {
    const extensionId = chromeApi.runtime.id;
    const err = new Error(
      extensionId
        ? `Host setup required. Run node native-host/install.cjs ${extensionId} from the AirBridge folder.`
        : 'Native host unavailable.',
    );
    err.errorCode = 'HOST_SETUP_REQUIRED';
    throw err;
  }

  if (!response || response.ok !== true) {
    const fallbackMessage =
      action === 'ensureServer'
        ? 'Could not start AirBridge server.'
        : 'AirBridge could not complete that action.';
    const err = new Error(response?.error || fallbackMessage);
    err.errorCode = 'NATIVE_HOST_ERROR';
    throw err;
  }

  return response;
}

async function ensureServerRunning(
  chromeApi = typeof chrome !== 'undefined' ? chrome : null,
) {
  return sendNativeMessage('ensureServer', chromeApi);
}

function validateClipboardPayload(text) {
  if (typeof text !== 'string' || text.trim().length === 0) {
    const err = new Error('Clipboard text is required.');
    err.errorCode = 'VALIDATION_ERROR';
    throw err;
  }
  if (getUtf8ByteLength(text) > MAX_CLIPBOARD_BYTES) {
    const err = new Error('Clipboard text exceeds the 256 KiB limit.');
    err.errorCode = 'VALIDATION_ERROR';
    throw err;
  }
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
    err.errorCode = 'HTTP_ERROR';
    throw err;
  }

  return response.json();
}

async function sendTextToAirBridge(text, options = {}) {
  const chromeApi =
    options.chromeApi || (typeof chrome !== 'undefined' ? chrome : null);
  validateClipboardPayload(text);

  try {
    return await postClipboardText(text, options);
  } catch (error) {
    if (error && typeof error.status === 'number') {
      throw error;
    }
    await ensureServerRunning(chromeApi);
    if (typeof options.onServerStarted === 'function') {
      options.onServerStarted();
    }
    return postClipboardText(text, options);
  }
}

function serializeRuntimeError(error, fallbackMessage) {
  const message =
    error instanceof Error && error.message ? error.message : fallbackMessage;
  const status =
    error && typeof error.status === 'number' ? error.status : undefined;
  const errorCode =
    error && typeof error.errorCode === 'string'
      ? error.errorCode
      : status !== undefined
        ? 'HTTP_ERROR'
        : 'NETWORK_ERROR';
  const payload = { ok: false, error: message, errorCode };
  if (status !== undefined) {
    payload.status = status;
  }
  return payload;
}

function isHandledRuntimeMessage(message) {
  return (
    Boolean(message) &&
    typeof message === 'object' &&
    (message.type === MESSAGE_TYPES.NATIVE_ACTION ||
      message.type === MESSAGE_TYPES.POST_CLIPBOARD ||
      message.type === MESSAGE_TYPES.SEND_CLIPBOARD)
  );
}

async function handleRuntimeMessage(message, options = {}) {
  const chromeApi =
    options.chromeApi || (typeof chrome !== 'undefined' ? chrome : null);
  if (!isHandledRuntimeMessage(message)) {
    return {
      ok: false,
      error: 'Unsupported message type.',
      errorCode: 'UNSUPPORTED_MESSAGE',
    };
  }

  if (message.type === MESSAGE_TYPES.NATIVE_ACTION) {
    if (
      typeof message.action !== 'string' ||
      !ALLOWED_NATIVE_ACTIONS.has(message.action)
    ) {
      return {
        ok: false,
        error: 'Unsupported native host action.',
        errorCode: 'INVALID_ACTION',
      };
    }
    try {
      const data = await sendNativeMessage(message.action, chromeApi);
      return { ok: true, data };
    } catch (error) {
      return serializeRuntimeError(
        error,
        'AirBridge could not complete that action.',
      );
    }
  }

  if (message.type === MESSAGE_TYPES.POST_CLIPBOARD) {
    try {
      validateClipboardPayload(message.text);
      const data = await postClipboardText(message.text, options);
      return { ok: true, data, startedServer: false };
    } catch (error) {
      return serializeRuntimeError(error, 'Failed to send to AirBridge.');
    }
  }

  try {
    let startedServer = false;
    const data = await sendTextToAirBridge(message.text, {
      ...options,
      onServerStarted: () => {
        startedServer = true;
      },
    });
    return { ok: true, data, startedServer };
  } catch (error) {
    return serializeRuntimeError(error, 'Failed to send to AirBridge.');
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

  if (chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
      if (
        sender &&
        sender.id &&
        chrome.runtime.id &&
        sender.id !== chrome.runtime.id
      ) {
        return false;
      }
      if (!isHandledRuntimeMessage(message)) {
        return false;
      }
      handleRuntimeMessage(message)
        .then((result) => {
          try {
            sendResponse(result);
          } catch {
            // Popup may close before the async response arrives.
          }
        })
        .catch((error) => {
          try {
            sendResponse(
              serializeRuntimeError(
                error,
                'AirBridge could not complete that action.',
              ),
            );
          } catch {
            // Ignore closed message channel errors.
          }
        });
      return true;
    });
  }
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    API_BASE,
    MAX_CLIPBOARD_BYTES,
    MENU_IDS,
    MESSAGE_TYPES,
    CONTEXT_MENU_ITEMS,
    extractContextMenuPayload,
    registerContextMenus,
    flashBadge,
    sendNativeMessage,
    postClipboardText,
    sendTextToAirBridge,
    handleRuntimeMessage,
    handleContextMenuClick,
  };
}
