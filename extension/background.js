const CLIPBOARD_API_URL = 'http://localhost:5050/api/clipboard';
const MAX_CLIPBOARD_BYTES = 256 * 1024;
const BADGE_CLEAR_MS = 3000;
const REQUEST_TIMEOUT_MS = 5000;

const BADGE_SUCCESS_BG = '#10b981';
const BADGE_SUCCESS_TEXT = '#002113';
const BADGE_ERROR_BG = '#f5b942';
const BADGE_ERROR_TEXT = '#111113';

const LAST_SHARE_DB_NAME = 'airbridge_extension';
const LAST_SHARE_STORE_NAME = 'kv';
const LAST_SHARE_KEY = 'last_share';

const MENU_ITEMS = [
  {
    id: 'airbridge-send-selection',
    title: 'Send selection to AirBridge',
    contexts: ['selection'],
    kind: 'selection',
    label: 'Selection',
  },
  {
    id: 'airbridge-send-link',
    title: 'Send link to AirBridge',
    contexts: ['link'],
    kind: 'link',
    label: 'Link',
  },
  {
    id: 'airbridge-send-page-url',
    title: 'Send page URL to AirBridge',
    contexts: ['page'],
    kind: 'page',
    label: 'Page URL',
  },
];

const MENU_ITEM_MAP = new Map(MENU_ITEMS.map((item) => [item.id, item]));

let badgeClearTimer = null;
let lastShareRecord = null;
let registerMenuPromise = null;

async function openDashboard() {
  const [dashboard] = await chrome.runtime.getContexts({ contextTypes: ['TAB'] });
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
  return new TextEncoder().encode(text).byteLength;
}

function openLastShareDb() {
  if (typeof indexedDB === 'undefined') {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    try {
      const request = indexedDB.open(LAST_SHARE_DB_NAME, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(LAST_SHARE_STORE_NAME)) {
          db.createObjectStore(LAST_SHARE_STORE_NAME);
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function persistLastShare(record) {
  lastShareRecord = record;

  if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.session) {
    try {
      await chrome.storage.session.set({ [LAST_SHARE_KEY]: record });
    } catch {
      // Ignore storage errors if session storage is unavailable.
    }
  }

  const db = await openLastShareDb();
  if (db) {
    await new Promise((resolve) => {
      try {
        const tx = db.transaction(LAST_SHARE_STORE_NAME, 'readwrite');
        tx.objectStore(LAST_SHARE_STORE_NAME).put(record, LAST_SHARE_KEY);
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onerror = () => {
          db.close();
          resolve();
        };
      } catch {
        try {
          db.close();
        } catch {}
        resolve();
      }
    });
  }

  if (typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.sendMessage === 'function') {
    try {
      const maybePromise = chrome.runtime.sendMessage({ type: 'lastShareUpdated', record });
      if (maybePromise && typeof maybePromise.catch === 'function') {
        maybePromise.catch(() => {});
      }
    } catch {
      // Popup is not open; ignore.
    }
  }
}

async function readLastShare() {
  if (lastShareRecord) {
    return lastShareRecord;
  }

  if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.session) {
    try {
      const stored = await chrome.storage.session.get(LAST_SHARE_KEY);
      if (stored && stored[LAST_SHARE_KEY]) {
        lastShareRecord = stored[LAST_SHARE_KEY];
        return lastShareRecord;
      }
    } catch {
      // Fall through to IndexedDB.
    }
  }

  const db = await openLastShareDb();
  if (!db) {
    return null;
  }

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(LAST_SHARE_STORE_NAME, 'readonly');
      const request = tx.objectStore(LAST_SHARE_STORE_NAME).get(LAST_SHARE_KEY);
      request.onsuccess = () => {
        const result = request.result || null;
        if (result) {
          lastShareRecord = result;
        }
        db.close();
        resolve(result);
      };
      request.onerror = () => {
        db.close();
        resolve(null);
      };
    } catch {
      try {
        db.close();
      } catch {}
      resolve(null);
    }
  });
}

async function flashBadge(text, backgroundColor, textColor) {
  if (typeof chrome === 'undefined' || !chrome.action) {
    return;
  }

  if (badgeClearTimer !== null) {
    clearTimeout(badgeClearTimer);
    badgeClearTimer = null;
  }

  try {
    if (typeof chrome.action.setBadgeBackgroundColor === 'function') {
      await chrome.action.setBadgeBackgroundColor({ color: backgroundColor });
    }
    if (typeof chrome.action.setBadgeTextColor === 'function') {
      await chrome.action.setBadgeTextColor({ color: textColor });
    }
    if (typeof chrome.action.setBadgeText === 'function') {
      await chrome.action.setBadgeText({ text });
    }
  } catch {
    // Ignore badge API errors.
  }

  badgeClearTimer = setTimeout(() => {
    badgeClearTimer = null;
    try {
      if (chrome.action && typeof chrome.action.setBadgeText === 'function') {
        const maybePromise = chrome.action.setBadgeText({ text: '' });
        if (maybePromise && typeof maybePromise.catch === 'function') {
          maybePromise.catch(() => {});
        }
      }
    } catch {
      // Ignore badge clear errors.
    }
  }, BADGE_CLEAR_MS);
}

function registerContextMenus() {
  if (typeof chrome === 'undefined' || !chrome.contextMenus) {
    return Promise.resolve();
  }

  if (registerMenuPromise) {
    return registerMenuPromise;
  }

  const promise = new Promise((resolve) => {
    const createAll = () => {
      for (const item of MENU_ITEMS) {
        chrome.contextMenus.create(
          {
            id: item.id,
            title: item.title,
            contexts: item.contexts,
          },
          () => {
            if (chrome.runtime) {
              void chrome.runtime.lastError;
            }
          },
        );
      }
      resolve();
    };

    try {
      chrome.contextMenus.removeAll(() => {
        if (chrome.runtime) {
          void chrome.runtime.lastError;
        }
        createAll();
      });
    } catch {
      resolve();
    }
  }).finally(() => {
    if (registerMenuPromise === promise) {
      registerMenuPromise = null;
    }
  });

  registerMenuPromise = promise;
  return promise;
}

function extractPayload(info) {
  const item = info && typeof info.menuItemId === 'string' ? MENU_ITEM_MAP.get(info.menuItemId) : null;
  if (!item) {
    return null;
  }

  let text = '';
  if (item.kind === 'selection') {
    text = typeof info.selectionText === 'string' ? info.selectionText : '';
  } else if (item.kind === 'link') {
    text = typeof info.linkUrl === 'string' ? info.linkUrl : '';
  } else if (item.kind === 'page') {
    text = typeof info.pageUrl === 'string' ? info.pageUrl : '';
  }

  return { item, text };
}

async function handleContextMenuClick(info) {
  const extracted = extractPayload(info);
  if (!extracted) {
    return null;
  }

  const { item, text } = extracted;
  const now = Date.now();

  if (!text || text.trim().length === 0) {
    const record = {
      status: 'error',
      kind: item.kind,
      label: item.label,
      message: `No ${item.label.toLowerCase()} available to send.`,
      timestamp: now,
    };
    await Promise.all([
      flashBadge('!', BADGE_ERROR_BG, BADGE_ERROR_TEXT),
      persistLastShare(record),
    ]);
    return record;
  }

  if (getUtf8ByteLength(text) > MAX_CLIPBOARD_BYTES) {
    const record = {
      status: 'error',
      kind: item.kind,
      label: item.label,
      message: `${item.label} exceeds the 256 KiB limit.`,
      timestamp: now,
    };
    await Promise.all([
      flashBadge('!', BADGE_ERROR_BG, BADGE_ERROR_TEXT),
      persistLastShare(record),
    ]);
    return record;
  }

  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timeoutId = controller ? setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS) : null;

  try {
    const response = await fetch(CLIPBOARD_API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ text }),
      signal: controller ? controller.signal : undefined,
    });

    if (response.status === 201 || response.ok) {
      const record = {
        status: 'success',
        kind: item.kind,
        label: item.label,
        message: `${item.label} sent`,
        timestamp: Date.now(),
      };
      await Promise.all([
        flashBadge('OK', BADGE_SUCCESS_BG, BADGE_SUCCESS_TEXT),
        persistLastShare(record),
      ]);
      return record;
    }

    let errorMessage = '';
    try {
      const data = await response.json();
      if (data && typeof data.error === 'string' && data.error.trim()) {
        errorMessage = data.error.trim();
      }
    } catch {
      // Ignore non-JSON error bodies.
    }

    if (!errorMessage) {
      errorMessage = response.status === 413
        ? `${item.label} exceeds the 256 KiB limit.`
        : `AirBridge returned HTTP ${response.status}.`;
    }

    const record = {
      status: 'error',
      kind: item.kind,
      label: item.label,
      message: errorMessage,
      timestamp: Date.now(),
    };
    await Promise.all([
      flashBadge('!', BADGE_ERROR_BG, BADGE_ERROR_TEXT),
      persistLastShare(record),
    ]);
    return record;
  } catch {
    const record = {
      status: 'error',
      kind: item.kind,
      label: item.label,
      message: 'AirBridge is off. Turn on Local network sharing to send.',
      timestamp: Date.now(),
    };
    await Promise.all([
      flashBadge('!', BADGE_ERROR_BG, BADGE_ERROR_TEXT),
      persistLastShare(record),
    ]);
    return record;
  } finally {
    if (timeoutId !== null) {
      clearTimeout(timeoutId);
    }
  }
}

if (typeof chrome !== 'undefined' && chrome.runtime) {
  if (chrome.runtime.onInstalled) {
    chrome.runtime.onInstalled.addListener(({ reason }) => {
      void registerContextMenus();
      if (reason === 'install') {
        void openDashboard();
      }
    });
  }

  if (chrome.runtime.onStartup) {
    chrome.runtime.onStartup.addListener(() => {
      void registerContextMenus();
    });
  }

  if (chrome.contextMenus && chrome.contextMenus.onClicked) {
    chrome.contextMenus.onClicked.addListener((info) => {
      void handleContextMenuClick(info);
    });
  }

  if (chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (msg && msg.type === 'getLastShare') {
        readLastShare()
          .then((record) => sendResponse({ record }))
          .catch(() => sendResponse({ record: lastShareRecord }));
        return true;
      }
      return undefined;
    });
  }
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    CLIPBOARD_API_URL,
    MAX_CLIPBOARD_BYTES,
    BADGE_CLEAR_MS,
    MENU_ITEMS,
    getUtf8ByteLength,
    extractPayload,
    registerContextMenus,
    handleContextMenuClick,
    flashBadge,
    persistLastShare,
    readLastShare,
  };
}
