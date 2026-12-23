const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { WebSocket } = require('ws');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-ext-quicksend-test-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');
process.env.DISABLE_HTTPS = '1';
process.env.AIRBRIDGE_NO_AUTO_OPEN = '1';

const { server, stateStore } = require('../index');
const { AIRBRIDGE_EXTENSION_ORIGIN } = require('../security/networkOrigin');
const {
  writeHostRuntimeToken,
  removeHostRuntimeToken,
} = require('../security/hostRuntimeToken');
const nativeHost = require('../../native-host/host.cjs');
const background = require('../../extension/background.js');
const popup = require('../../extension/popup.js');

after(async () => {
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    if (server.listening) {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

function waitForWsMessage(ws, predicate, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Timed out waiting for WebSocket message'));
    }, timeoutMs);

    const onMessage = (raw) => {
      try {
        const msg = JSON.parse(raw.toString('utf8'));
        if (predicate(msg)) {
          cleanup();
          resolve(msg);
        }
      } catch {}
    };

    const cleanup = () => {
      clearTimeout(timer);
      ws.off('message', onMessage);
    };

    ws.on('message', onMessage);
  });
}

function createMockChrome({
  ensureServerImpl,
  contexts = [],
  activeTabs = [],
  queryTabs = [],
  tabsUpdateImpl,
  windowsUpdateImpl,
  initialStorage = {},
} = {}) {
  const createdMenus = [];
  let removeAllCalls = 0;
  const badgeTexts = [];
  const badgeColors = [];
  const actionTitles = [];
  const nativeCalls = [];
  const createdTabs = [];
  const updatedTabs = [];
  const updatedWindows = [];
  const getContextsCalls = [];
  const tabsQueryCalls = [];
  const storageData = { ...initialStorage };

  const chromeApi = {
    runtime: {
      id: 'mmcdohjcjbkehiabglfbjoppdlclnndc',
      lastError: null,
      getURL: (assetPath) =>
        `chrome-extension://mmcdohjcjbkehiabglfbjoppdlclnndc/${assetPath}`,
      getContexts: async (filter) => {
        getContextsCalls.push(filter);
        return typeof contexts === 'function' ? contexts(filter) : contexts;
      },
      sendNativeMessage: async (host, message) => {
        nativeCalls.push({ host, message });
        if (typeof ensureServerImpl === 'function') {
          return ensureServerImpl(host, message);
        }
        return { ok: true };
      },
    },
    contextMenus: {
      removeAll: (cb) => {
        removeAllCalls += 1;
        createdMenus.length = 0;
        if (typeof cb === 'function') cb();
      },
      create: (props, cb) => {
        createdMenus.push(props);
        if (typeof cb === 'function') cb();
        return props.id;
      },
    },
    action: {
      setBadgeText: async ({ text }) => {
        badgeTexts.push(text);
      },
      setBadgeBackgroundColor: async ({ color }) => {
        badgeColors.push(color);
      },
      setBadgeTextColor: async () => {},
      setTitle: async ({ title }) => {
        actionTitles.push(title);
      },
    },
    storage: {
      local: {
        get: async (key) => {
          if (typeof key === 'string') {
            return key in storageData ? { [key]: storageData[key] } : {};
          }
          return { ...storageData };
        },
        set: async (items) => {
          Object.assign(storageData, items);
        },
        remove: async (key) => {
          delete storageData[key];
        },
      },
    },
    tabs: {
      query: async (filter) => {
        tabsQueryCalls.push(filter);
        if (filter && filter.url) {
          return typeof queryTabs === 'function'
            ? queryTabs(filter)
            : queryTabs;
        }
        return activeTabs;
      },
      update: async (tabId, props) => {
        updatedTabs.push({ tabId, props });
        if (typeof tabsUpdateImpl === 'function') {
          return tabsUpdateImpl(tabId, props);
        }
        return { id: tabId, ...props };
      },
      create: async (props) => {
        createdTabs.push(props);
        return { id: 900 + createdTabs.length, ...props };
      },
    },
    windows: {
      update: async (windowId, props) => {
        updatedWindows.push({ windowId, props });
        if (typeof windowsUpdateImpl === 'function') {
          return windowsUpdateImpl(windowId, props);
        }
        return { id: windowId, ...props };
      },
    },
  };

  return {
    chromeApi,
    createdMenus,
    getRemoveAllCalls: () => removeAllCalls,
    badgeTexts,
    badgeColors,
    actionTitles,
    nativeCalls,
    createdTabs,
    updatedTabs,
    updatedWindows,
    getContextsCalls,
    tabsQueryCalls,
    storageData,
  };
}

function createMockElement(id, initial = {}) {
  const listeners = new Map();
  const classes = new Set();
  const attributes = new Map();
  return {
    id,
    textContent: initial.textContent ?? '',
    value: initial.value ?? '',
    disabled: Boolean(initial.disabled),
    hidden: Boolean(initial.hidden),
    title: initial.title ?? '',
    className: initial.className ?? '',
    classList: {
      toggle: (name, force) => {
        const shouldAdd =
          force === undefined ? !classes.has(name) : Boolean(force);
        if (shouldAdd) {
          classes.add(name);
        } else {
          classes.delete(name);
        }
        return shouldAdd;
      },
      remove: (name) => {
        classes.delete(name);
      },
      contains: (name) => classes.has(name),
    },
    setAttribute: (name, value) => {
      attributes.set(name, String(value));
    },
    getAttribute: (name) => attributes.get(name) ?? null,
    addEventListener: (eventName, handler) => {
      const list = listeners.get(eventName) || [];
      list.push(handler);
      listeners.set(eventName, list);
    },
    dispatch: async (eventName, event = {}) => {
      const list = listeners.get(eventName) || [];
      for (const handler of list) {
        await handler(event);
      }
    },
  };
}

function createMockPopupDocument() {
  const elements = {
    toggle: createMockElement('toggle', { disabled: true }),
    'open-dashboard': createMockElement('open-dashboard', { hidden: true }),
    'status-title': createMockElement('status-title'),
    'status-detail': createMockElement('status-detail'),
    'status-dot': createMockElement('status-dot'),
    'switch-state': createMockElement('switch-state', {
      textContent: 'CHECKING',
    }),
    message: createMockElement('message'),
    'send-tab-btn': createMockElement('send-tab-btn', { disabled: true }),
    'current-tab-url': createMockElement('current-tab-url'),
    'quick-send-input': createMockElement('quick-send-input', { value: '' }),
    'send-note-btn': createMockElement('send-note-btn', { disabled: true }),
    'quick-send-status': createMockElement('quick-send-status', {
      className: 'quick-send-status is-empty',
    }),
    'quick-send-status-text': createMockElement('quick-send-status-text'),
  };

  return {
    elements,
    doc: {
      getElementById: (id) => elements[id] || null,
    },
  };
}

function flushMicrotasks() {
  return new Promise((resolve) => setImmediate(resolve));
}

describe('Extension manifest and quick-send helpers', () => {
  it('declares contextMenus and activeTab permissions while keeping loopback host permissions and CSP', () => {
    const manifestPath = path.resolve(
      __dirname,
      '../../extension/manifest.json',
    );
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

    assert.ok(manifest.permissions.includes('contextMenus'));
    assert.ok(manifest.permissions.includes('activeTab'));
    assert.ok(manifest.permissions.includes('storage'));
    assert.ok(manifest.permissions.includes('clipboardRead'));
    assert.ok(manifest.permissions.includes('clipboardWrite'));
    assert.ok(manifest.permissions.includes('nativeMessaging'));
    assert.ok(manifest.host_permissions.includes('http://localhost/*'));
    assert.ok(
      manifest.content_security_policy.extension_pages.includes(
        'http://localhost:5050',
      ),
      'CSP should preserve localhost:5050 connect-src',
    );
    assert.equal(
      manifest.content_security_policy.extension_pages.includes('localhost:*'),
      false,
      'CSP must not widen connect-src with wildcard localhost:*',
    );
  });

  it('registers the three AirBridge context menu items cleanly', async () => {
    const mock = createMockChrome();
    await background.registerContextMenus(mock.chromeApi);

    assert.equal(mock.getRemoveAllCalls(), 1);
    assert.equal(mock.createdMenus.length, 3);
    assert.deepEqual(
      mock.createdMenus.map((item) => ({
        id: item.id,
        title: item.title,
        contexts: item.contexts,
      })),
      [
        {
          id: 'airbridge-send-link',
          title: 'Send link to AirBridge',
          contexts: ['link'],
        },
        {
          id: 'airbridge-send-selection',
          title: 'Send selection to AirBridge',
          contexts: ['selection'],
        },
        {
          id: 'airbridge-send-page',
          title: 'Send page URL to AirBridge',
          contexts: ['page'],
        },
      ],
    );
  });

  it('validates composer input for empty and 256 KiB UTF-8 limits', () => {
    assert.equal(popup.validateClipboardText('').valid, false);
    assert.equal(popup.validateClipboardText('   \n\t ').valid, false);
    assert.equal(popup.validateClipboardText('hello').valid, true);
    assert.equal(
      popup.validateClipboardText('a'.repeat(256 * 1024)).valid,
      true,
    );
    assert.equal(
      popup.validateClipboardText('a'.repeat(256 * 1024 + 1)).valid,
      false,
    );
    // Multi-byte UTF-8 character (4 bytes each)
    assert.equal(
      popup.validateClipboardText('😀'.repeat(64 * 1024 + 1)).valid,
      false,
    );
  });

  it('formats live peer status, tab previews, and sent confirmation messages', () => {
    assert.deepEqual(
      popup.formatPeerStatus({
        connectedCount: 2,
        url: 'http://192.168.1.24:5050',
      }),
      {
        text: '2 devices connected · 192.168.1.24:5050',
        isMono: true,
        connectedCount: 2,
      },
    );
    assert.deepEqual(
      popup.formatPeerStatus({
        connectedCount: 1,
        url: 'http://10.0.0.5:5050',
      }),
      {
        text: '1 device connected · 10.0.0.5:5050',
        isMono: true,
        connectedCount: 1,
      },
    );
    assert.equal(
      popup.formatTabPreview('https://docs.airbridge.dev/api/local-transfer'),
      'docs.airbridge.dev/api/local-transfer',
    );
    assert.equal(popup.isShareableTabUrl('https://example.com'), true);
    assert.equal(popup.isShareableTabUrl('chrome://extensions'), false);
    assert.equal(popup.formatSentConfirmation(2), 'Sent to 2 devices');
    assert.equal(popup.formatSentConfirmation(1), 'Sent to 1 device');
    assert.equal(
      popup.formatSentConfirmation(0),
      'Sent to AirBridge clipboard',
    );
  });
});

describe('Extension quick-send end-to-end via native host against custom-port loopback server with Office Security active', () => {
  it('proxies context menu, popup info, and Quick Send through native-host/host.cjs on a custom port with PIN enabled', async () => {
    await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });

    const port = server.address().port;
    assert.notEqual(port, 5050);
    const dataDir = process.env.AIRBRIDGE_DATA_DIR;
    writeHostRuntimeToken({
      appDataDir: dataDir,
      port,
      token: 'd'.repeat(64),
      pid: process.pid,
    });

    const state = stateStore.getState();
    const prevSec = { ...state.officeSecurity };
    let ws = null;

    const nativeHostBridge = async (_host, message) => {
      const deadline = Date.now() + 5000;
      const opts = {
        appDataDir: dataDir,
        env: { AIRBRIDGE_DATA_DIR: dataDir },
      };
      try {
        if (message.action === 'getStatus') {
          return {
            ok: true,
            ...(await nativeHost.getServerStatus(deadline, opts)),
          };
        }
        if (message.action === 'getInfo') {
          return { ok: true, ...(await nativeHost.getInfo(deadline, opts)) };
        }
        if (message.action === 'postClipboard') {
          return {
            ok: true,
            ...(await nativeHost.postClipboard(message, deadline, opts)),
          };
        }
        if (message.action === 'ensureServer') {
          return {
            ok: true,
            running: true,
            port,
            url: `http://localhost:${port}`,
          };
        }
        return { ok: false, error: 'Unsupported action' };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          ...(typeof err?.status === 'number' ? { status: err.status } : {}),
          ...(err?.offline === true ? { offline: true } : {}),
        };
      }
    };

    try {
      // Enable Office Security PIN protection to confirm loopback native-host requests still succeed
      state.officeSecurity = {
        ...state.officeSecurity,
        enabled: true,
        pin: '4829',
        requireApproval: false,
      };

      // Connect a host WebSocket so we can observe clipboard_sync broadcasts and connectedCount
      ws = new WebSocket(`ws://127.0.0.1:${port}/ws?id=ext_peer_1&name=Phone`, {
        headers: { Origin: AIRBRIDGE_EXTENSION_ORIGIN },
      });
      await new Promise((resolve, reject) => {
        ws.once('open', resolve);
        ws.once('error', reject);
      });

      // 1. Popup getInfo via native host returns live connectedCount and custom port url
      const infoMock = createMockChrome({ ensureServerImpl: nativeHostBridge });
      const info = await popup.fetchServerInfo({
        chromeApi: infoMock.chromeApi,
      });
      assert.ok(info.connectedCount >= 1);
      assert.equal(typeof info.url, 'string');
      assert.ok(info.url.includes(`:${port}`));

      // 2. Context menu: Send link to AirBridge
      const mockLink = createMockChrome({ ensureServerImpl: nativeHostBridge });
      const linkBroadcast = waitForWsMessage(
        ws,
        (msg) =>
          msg.type === 'clipboard_sync' &&
          msg.payload?.text === 'https://example.com/shared-link',
      );
      const linkRes = await background.handleContextMenuClick(
        {
          menuItemId: background.MENU_IDS.LINK,
          linkUrl: 'https://example.com/shared-link',
        },
        { url: 'https://example.com' },
        {
          chromeApi: mockLink.chromeApi,
          badgeDurationMs: 25,
        },
      );
      assert.equal(linkRes.ok, true);
      await linkBroadcast;
      assert.equal(mockLink.badgeTexts[0], '✓');
      assert.equal(mockLink.badgeColors[0], '#10b981');
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(mockLink.badgeTexts[mockLink.badgeTexts.length - 1], '');

      // 3. Context menu: Send selection to AirBridge
      const mockSel = createMockChrome({ ensureServerImpl: nativeHostBridge });
      const selBroadcast = waitForWsMessage(
        ws,
        (msg) =>
          msg.type === 'clipboard_sync' &&
          msg.payload?.text === 'Highlighted snippet',
      );
      const selRes = await background.handleContextMenuClick(
        {
          menuItemId: background.MENU_IDS.SELECTION,
          selectionText: 'Highlighted snippet',
        },
        { url: 'https://example.com' },
        {
          chromeApi: mockSel.chromeApi,
          badgeDurationMs: 25,
        },
      );
      assert.equal(selRes.ok, true);
      await selBroadcast;

      // 4. Context menu: Send page URL to AirBridge
      const mockPage = createMockChrome({ ensureServerImpl: nativeHostBridge });
      const pageBroadcast = waitForWsMessage(
        ws,
        (msg) =>
          msg.type === 'clipboard_sync' &&
          msg.payload?.text === 'https://docs.airbridge.dev/guide',
      );
      const pageRes = await background.handleContextMenuClick(
        {
          menuItemId: background.MENU_IDS.PAGE,
          pageUrl: 'https://docs.airbridge.dev/guide',
        },
        { url: 'https://docs.airbridge.dev/guide' },
        {
          chromeApi: mockPage.chromeApi,
          badgeDurationMs: 25,
        },
      );
      assert.equal(pageRes.ok, true);
      await pageBroadcast;

      // 5. Context menu oversized payload flashes error badge without hitting native host
      const mockBig = createMockChrome({ ensureServerImpl: nativeHostBridge });
      const bigRes = await background.handleContextMenuClick(
        {
          menuItemId: background.MENU_IDS.SELECTION,
          selectionText: 'x'.repeat(256 * 1024 + 1),
        },
        {},
        {
          chromeApi: mockBig.chromeApi,
          badgeDurationMs: 25,
        },
      );
      assert.equal(bigRes.ok, false);
      assert.equal(mockBig.badgeTexts[0], '!');
      assert.equal(mockBig.badgeColors[0], '#ef4444');
      assert.equal(mockBig.nativeCalls.length, 0);

      // 6. Context menu offline -> triggers ensureServer and retries once
      let attempts = 0;
      const mockRetry = createMockChrome({
        ensureServerImpl: async (host, message) => {
          if (message.action === 'postClipboard') {
            attempts += 1;
            if (attempts === 1) {
              return {
                ok: false,
                offline: true,
                error: 'AirBridge server is offline.',
              };
            }
          }
          return nativeHostBridge(host, message);
        },
      });
      const retryBroadcast = waitForWsMessage(
        ws,
        (msg) =>
          msg.type === 'clipboard_sync' &&
          msg.payload?.text === 'https://example.com/after-start',
      );
      const retryRes = await background.handleContextMenuClick(
        {
          menuItemId: background.MENU_IDS.LINK,
          linkUrl: 'https://example.com/after-start',
        },
        {},
        {
          chromeApi: mockRetry.chromeApi,
          badgeDurationMs: 25,
        },
      );
      assert.equal(retryRes.ok, true);
      assert.equal(attempts, 2);
      assert.deepEqual(
        mockRetry.nativeCalls.map((c) => c.message.action),
        ['postClipboard', 'ensureServer', 'postClipboard'],
      );
      await retryBroadcast;

      // 7. Popup quick-send with offline server -> calls ensureServer and retries once
      let popupAttempts = 0;
      let ensureCalled = 0;
      const popupRetryMock = createMockChrome({
        ensureServerImpl: async (host, message) => {
          if (message.action === 'postClipboard') {
            popupAttempts += 1;
            if (popupAttempts === 1) {
              return {
                ok: false,
                offline: true,
                error: 'AirBridge server is offline.',
              };
            }
          }
          return nativeHostBridge(host, message);
        },
      });
      const popupBroadcast = waitForWsMessage(
        ws,
        (msg) =>
          msg.type === 'clipboard_sync' &&
          msg.payload?.text === 'Quick note from popup',
      );
      const popupResult = await popup.postClipboardWithAutoStart(
        'Quick note from popup',
        {
          chromeApi: popupRetryMock.chromeApi,
          ensureServer: async () => {
            ensureCalled += 1;
          },
        },
      );
      assert.equal(popupResult.startedServer, true);
      assert.equal(ensureCalled, 1);
      assert.equal(popupAttempts, 2);
      await popupBroadcast;

      // 8. Popup quick-send when ensureServer fails surfaces actionable setup error
      const failMock = createMockChrome({
        ensureServerImpl: async () => ({
          ok: false,
          offline: true,
          error: 'AirBridge server is offline.',
        }),
      });
      await assert.rejects(
        () =>
          popup.postClipboardWithAutoStart('Offline note', {
            chromeApi: failMock.chromeApi,
            ensureServer: async () => {
              throw new Error('Host setup required.');
            },
          }),
        /Host setup required/,
      );
    } finally {
      removeHostRuntimeToken({
        appDataDir: dataDir,
        port,
        pid: process.pid,
      });
      state.officeSecurity = prevSec;
      if (ws) {
        try {
          ws.terminate();
        } catch {}
      }
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('Extension error recovery, tab reuse, and composer state hardening', () => {
  it('persists context-menu errors to storage and action title on failure and clears them on success', async () => {
    const mock = createMockChrome();

    // Empty payload failure persists error and updates toolbar tooltip
    const emptyRes = await background.handleContextMenuClick(
      {
        menuItemId: background.MENU_IDS.SELECTION,
        selectionText: '   ',
      },
      {},
      {
        chromeApi: mock.chromeApi,
        badgeDurationMs: 25,
      },
    );
    assert.equal(emptyRes.ok, false);
    assert.equal(emptyRes.error, 'Nothing to send.');
    const persistedEmpty =
      mock.storageData[background.LAST_CONTEXT_MENU_ERROR_KEY];
    assert.equal(persistedEmpty.message, 'Nothing to send.');
    assert.equal(typeof persistedEmpty.timestamp, 'number');
    assert.equal(
      mock.actionTitles[mock.actionTitles.length - 1],
      'AirBridge: Nothing to send.',
    );

    // Oversized payload failure overwrites persisted error
    const bigRes = await background.handleContextMenuClick(
      {
        menuItemId: background.MENU_IDS.SELECTION,
        selectionText: 'x'.repeat(256 * 1024 + 1),
      },
      {},
      {
        chromeApi: mock.chromeApi,
        badgeDurationMs: 25,
      },
    );
    assert.equal(bigRes.ok, false);
    assert.equal(
      mock.storageData[background.LAST_CONTEXT_MENU_ERROR_KEY].message,
      'Clipboard text exceeds the 256 KiB limit.',
    );
    assert.equal(
      mock.actionTitles[mock.actionTitles.length - 1],
      'AirBridge: Clipboard text exceeds the 256 KiB limit.',
    );

    // Subsequent successful context-menu send clears persisted error and resets tooltip
    const okRes = await background.handleContextMenuClick(
      {
        menuItemId: background.MENU_IDS.LINK,
        linkUrl: 'https://example.com/recovered',
      },
      {},
      {
        chromeApi: mock.chromeApi,
        badgeDurationMs: 25,
      },
    );
    assert.equal(okRes.ok, true);
    assert.equal(
      background.LAST_CONTEXT_MENU_ERROR_KEY in mock.storageData,
      false,
    );
    assert.equal(
      mock.actionTitles[mock.actionTitles.length - 1],
      background.DEFAULT_ACTION_TITLE,
    );

    // Guarded when chrome.storage or chrome.action.setTitle are absent
    const minimalRes = await background.handleContextMenuClick(
      { menuItemId: background.MENU_IDS.SELECTION, selectionText: '' },
      {},
      { chromeApi: { action: {} }, badgeDurationMs: 25 },
    );
    assert.equal(minimalRes.ok, false);
  });

  it('displays persisted context-menu errors in popup and clears them after display', async () => {
    const { doc, elements } = createMockPopupDocument();
    const mock = createMockChrome({
      ensureServerImpl: async (_host, msg) => {
        if (msg.action === 'getStatus') return { ok: true, running: false };
        return { ok: true };
      },
      initialStorage: {
        [popup.LAST_CONTEXT_MENU_ERROR_KEY]: {
          message: 'Clipboard text exceeds the 256 KiB limit.',
          timestamp: Date.now(),
        },
      },
    });

    popup.initPopup({
      doc,
      chromeApi: mock.chromeApi,
      fetchImpl: async () => {
        throw new Error('offline');
      },
    });
    await flushMicrotasks();

    assert.equal(elements['quick-send-status'].hidden, false);
    assert.equal(
      elements['quick-send-status'].className,
      'quick-send-status is-error',
    );
    assert.equal(
      elements['quick-send-status-text'].textContent,
      'Clipboard text exceeds the 256 KiB limit.',
    );
    assert.equal(popup.LAST_CONTEXT_MENU_ERROR_KEY in mock.storageData, false);
    assert.equal(
      mock.actionTitles[mock.actionTitles.length - 1],
      popup.DEFAULT_ACTION_TITLE,
    );
  });

  it('reuses an open live server tab at the custom port returned by the native host and falls back to tabs.create', async () => {
    // 1. Existing live server tab at custom port is focused without calling tabs.create
    const reuseMock = createMockChrome({
      queryTabs: [{ id: 42, windowId: 7, url: 'http://localhost:8080/' }],
    });
    const reused = await popup.openOrFocusDashboard(
      reuseMock.chromeApi,
      'http://localhost:8080',
    );
    assert.deepEqual(reused, {
      reused: true,
      tabId: 42,
      url: 'http://localhost:8080',
    });
    assert.deepEqual(reuseMock.tabsQueryCalls[0], {
      url: 'http://localhost:8080/*',
    });
    assert.deepEqual(reuseMock.updatedTabs, [
      { tabId: 42, props: { active: true } },
    ]);
    assert.deepEqual(reuseMock.updatedWindows, [
      { windowId: 7, props: { focused: true } },
    ]);
    assert.equal(reuseMock.createdTabs.length, 0);

    // 2. Tab closes between tabs.query and tabs.update -> falls back to tabs.create with custom port URL
    const closedMock = createMockChrome({
      queryTabs: [{ id: 99, windowId: 12, url: 'http://localhost:8080/' }],
      tabsUpdateImpl: async () => {
        throw new Error('No tab with id: 99');
      },
    });
    const fallback = await popup.openOrFocusDashboard(
      closedMock.chromeApi,
      'http://localhost:8080',
    );
    assert.equal(fallback.reused, false);
    assert.equal(closedMock.createdTabs.length, 1);
    assert.equal(closedMock.createdTabs[0].url, 'http://localhost:8080');

    // 3. #open-dashboard button opens/focuses the custom-port URL returned by native host getStatus
    const { doc, elements } = createMockPopupDocument();
    const popupMock = createMockChrome({
      queryTabs: [{ id: 55, windowId: 3, url: 'http://localhost:9090/' }],
      ensureServerImpl: async (_host, msg) => {
        if (msg.action === 'getStatus') {
          return {
            ok: true,
            running: true,
            port: 9090,
            url: 'http://localhost:9090',
          };
        }
        if (msg.action === 'getInfo') {
          return {
            ok: true,
            port: 9090,
            url: 'http://localhost:9090',
            info: {
              port: 9090,
              connectedCount: 1,
              url: 'http://192.168.1.10:9090',
            },
          };
        }
        return { ok: true };
      },
    });
    popup.initPopup({
      doc,
      chromeApi: popupMock.chromeApi,
    });
    await flushMicrotasks();

    await elements['open-dashboard'].dispatch('click');
    assert.deepEqual(popupMock.tabsQueryCalls.at(-1), {
      url: 'http://localhost:9090/*',
    });
    assert.deepEqual(popupMock.updatedTabs, [
      { tabId: 55, props: { active: true } },
    ]);
    assert.equal(popupMock.createdTabs.length, 0);

    // 4. background.openDashboard resolves custom-port URL via native host getStatus
    const bgMock = createMockChrome({
      ensureServerImpl: async (_host, msg) => {
        if (msg.action === 'getStatus') {
          return {
            ok: true,
            running: true,
            port: 8787,
            url: 'http://localhost:8787',
          };
        }
        return { ok: true };
      },
    });
    const bgOpened = await background.openDashboard(bgMock.chromeApi);
    assert.equal(bgOpened.reused, false);
    assert.equal(bgMock.createdTabs[0].url, 'http://localhost:8787');
  });

  it('shows setup instructions in popup when native host is missing', async () => {
    const { doc, elements } = createMockPopupDocument();
    const missingHostMock = createMockChrome({
      ensureServerImpl: async () => {
        throw new Error('Specified native messaging host not found.');
      },
    });

    popup.initPopup({
      doc,
      chromeApi: missingHostMock.chromeApi,
    });
    await flushMicrotasks();

    assert.equal(
      elements['status-title'].textContent,
      'AirBridge status unavailable',
    );
    assert.equal(elements['switch-state'].textContent, 'CHECK SETUP');
    assert.equal(elements['open-dashboard'].hidden, true);
    assert.match(
      elements.message.textContent,
      /Host setup required\. Run node native-host\/install\.cjs/,
    );
  });

  it('restores switch label and aria-checked when toggle sendNativeMessage rejects', async () => {
    // Case A: starting server fails -> restores OFF
    const startDom = createMockPopupDocument();
    const startMock = createMockChrome({
      ensureServerImpl: async (_host, msg) => {
        if (msg.action === 'getStatus') return { ok: true, running: false };
        if (msg.action === 'ensureServer') {
          return { ok: false, error: 'Failed to launch server' };
        }
        return { ok: true };
      },
    });
    popup.initPopup({
      doc: startDom.doc,
      chromeApi: startMock.chromeApi,
      fetchImpl: async () => {
        throw new Error('offline');
      },
    });
    await flushMicrotasks();

    assert.equal(startDom.elements['switch-state'].textContent, 'OFF');
    await startDom.elements.toggle.dispatch('click');

    assert.equal(startDom.elements['switch-state'].textContent, 'OFF');
    assert.equal(
      startDom.elements.toggle.getAttribute('aria-checked'),
      'false',
    );
    assert.equal(startDom.elements.toggle.disabled, false);
    assert.equal(
      startDom.elements.message.textContent,
      'Failed to launch server',
    );

    // Case B: stopping server fails -> restores ON
    const stopDom = createMockPopupDocument();
    const stopMock = createMockChrome({
      ensureServerImpl: async (_host, msg) => {
        if (msg.action === 'getStatus') return { ok: true, running: true };
        if (msg.action === 'stopServer') {
          throw new Error('Native host disconnected');
        }
        return { ok: true };
      },
    });
    popup.initPopup({
      doc: stopDom.doc,
      chromeApi: stopMock.chromeApi,
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({
          connectedCount: 1,
          url: 'http://192.168.1.10:5050',
        }),
      }),
    });
    await flushMicrotasks();

    assert.equal(stopDom.elements['switch-state'].textContent, 'ON');
    await stopDom.elements.toggle.dispatch('click');

    assert.equal(stopDom.elements['switch-state'].textContent, 'ON');
    assert.equal(stopDom.elements.toggle.getAttribute('aria-checked'), 'true');
    assert.equal(stopDom.elements.toggle.disabled, false);
    assert.match(stopDom.elements.message.textContent, /Host setup required/);
  });

  it('disables #send-note-btn when composer input is blank and toggles on input events', async () => {
    // Verify static HTML renders #send-note-btn disabled by default
    const popupHtmlPath = path.resolve(__dirname, '../../extension/popup.html');
    const popupHtml = fs.readFileSync(popupHtmlPath, 'utf8');
    assert.match(
      popupHtml,
      /<button[^>]*id="send-note-btn"[^>]*\bdisabled\b[^>]*>/,
      '#send-note-btn should have the disabled attribute in popup.html',
    );

    const { doc, elements } = createMockPopupDocument();
    const mock = createMockChrome({
      ensureServerImpl: async (_host, msg) => {
        if (msg.action === 'getStatus') return { ok: true, running: false };
        return { ok: true };
      },
    });

    popup.initPopup({
      doc,
      chromeApi: mock.chromeApi,
      fetchImpl: async () => {
        throw new Error('offline');
      },
    });
    await flushMicrotasks();

    // Initially empty -> disabled
    assert.equal(elements['send-note-btn'].disabled, true);

    // Whitespace-only -> remains disabled
    elements['quick-send-input'].value = '   \n\t  ';
    await elements['quick-send-input'].dispatch('input');
    assert.equal(elements['send-note-btn'].disabled, true);

    // Non-blank text -> enabled
    elements['quick-send-input'].value = 'https://example.com';
    await elements['quick-send-input'].dispatch('input');
    assert.equal(elements['send-note-btn'].disabled, false);

    // Cleared back to empty -> disabled again
    elements['quick-send-input'].value = '';
    await elements['quick-send-input'].dispatch('input');
    assert.equal(elements['send-note-btn'].disabled, true);
  });
});
