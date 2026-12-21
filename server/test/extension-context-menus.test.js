const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const vm = require('node:vm');
const express = require('express');
const { createClipboardRouter } = require('../routes/clipboard');

const REPO_ROOT = path.resolve(__dirname, '../..');
const MANIFEST_PATH = path.join(REPO_ROOT, 'extension', 'manifest.json');
const BACKGROUND_PATH = path.join(REPO_ROOT, 'extension', 'background.js');
const POPUP_HTML_PATH = path.join(REPO_ROOT, 'extension', 'popup.html');
const POPUP_JS_PATH = path.join(REPO_ROOT, 'extension', 'popup.js');
const POPUP_CSS_PATH = path.join(REPO_ROOT, 'extension', 'popup.css');

function createChromeMock() {
  const listeners = {
    onInstalled: [],
    onStartup: [],
    onClicked: [],
    onMessage: [],
  };
  const createdMenus = [];
  const badgeCalls = [];
  const sentMessages = [];
  const openedTabs = [];
  let removeAllCount = 0;

  const chrome = {
    runtime: {
      id: 'mmcdohjcjbkehiabglfbjoppdlclnndc',
      lastError: null,
      getURL: (rel) => `chrome-extension://mmcdohjcjbkehiabglfbjoppdlclnndc/${rel}`,
      getContexts: async () => [],
      onInstalled: {
        addListener: (fn) => listeners.onInstalled.push(fn),
      },
      onStartup: {
        addListener: (fn) => listeners.onStartup.push(fn),
      },
      onMessage: {
        addListener: (fn) => listeners.onMessage.push(fn),
      },
      sendMessage: async (msg) => {
        sentMessages.push(msg);
        return undefined;
      },
    },
    tabs: {
      create: async (opts) => {
        openedTabs.push(opts);
        return { id: openedTabs.length };
      },
      update: async () => ({}),
    },
    windows: {
      update: async () => ({}),
    },
    contextMenus: {
      removeAll: (cb) => {
        removeAllCount += 1;
        createdMenus.length = 0;
        if (typeof cb === 'function') cb();
      },
      create: (props, cb) => {
        createdMenus.push(props);
        if (typeof cb === 'function') cb();
      },
      onClicked: {
        addListener: (fn) => listeners.onClicked.push(fn),
      },
    },
    action: {
      setBadgeText: async (details) => {
        badgeCalls.push({ method: 'setBadgeText', details });
      },
      setBadgeBackgroundColor: async (details) => {
        badgeCalls.push({ method: 'setBadgeBackgroundColor', details });
      },
      setBadgeTextColor: async (details) => {
        badgeCalls.push({ method: 'setBadgeTextColor', details });
      },
    },
  };

  return {
    chrome,
    listeners,
    createdMenus,
    badgeCalls,
    sentMessages,
    openedTabs,
    getRemoveAllCount: () => removeAllCount,
  };
}

function loadBackgroundScript({ chrome, fetchImpl, timers }) {
  const source = fs.readFileSync(BACKGROUND_PATH, 'utf8');
  const mod = { exports: {} };
  const context = {
    chrome,
    fetch: fetchImpl,
    TextEncoder,
    AbortController,
    Date,
    Map,
    Promise,
    JSON,
    console,
    setTimeout: timers ? timers.setTimeout : setTimeout,
    clearTimeout: timers ? timers.clearTimeout : clearTimeout,
    module: mod,
    exports: mod.exports,
  };
  vm.runInNewContext(source, context, { filename: 'extension/background.js' });
  return mod.exports;
}

function createFakeTimers() {
  let nextId = 1;
  const active = new Map();
  return {
    setTimeout(fn, ms) {
      const id = nextId++;
      active.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) {
      active.delete(id);
    },
    runAllByDelay(ms) {
      for (const [id, entry] of [...active.entries()]) {
        if (entry.ms === ms) {
          active.delete(id);
          entry.fn();
        }
      }
    },
    getPendingCount(ms) {
      let count = 0;
      for (const entry of active.values()) {
        if (ms === undefined || entry.ms === ms) count += 1;
      }
      return count;
    },
  };
}

function createMockElement(id) {
  const classes = new Set();
  const attrs = new Map();
  const listeners = new Map();
  return {
    id,
    textContent: '',
    hidden: id === 'open-dashboard' || id === 'last-shared',
    disabled: id === 'toggle',
    className: '',
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      toggle: (c, force) => {
        if (force === undefined) {
          if (classes.has(c)) {
            classes.delete(c);
            return false;
          }
          classes.add(c);
          return true;
        }
        if (force) classes.add(c);
        else classes.delete(c);
        return Boolean(force);
      },
      contains: (c) => classes.has(c),
    },
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: (k) => attrs.get(k) ?? null,
    addEventListener: (type, fn) => {
      const list = listeners.get(type) || [];
      list.push(fn);
      listeners.set(type, list);
    },
    async click() {
      const list = listeners.get('click') || [];
      for (const fn of list) {
        await fn();
      }
    },
  };
}

test('extension/manifest.json requests contextMenus without activeTab, tabs, or storage', () => {
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  assert.ok(Array.isArray(manifest.permissions));
  assert.ok(manifest.permissions.includes('contextMenus'));
  assert.ok(manifest.permissions.includes('nativeMessaging'));
  assert.equal(manifest.permissions.includes('activeTab'), false);
  assert.equal(manifest.permissions.includes('tabs'), false);
  assert.equal(manifest.permissions.includes('storage'), false);
});

test('extension/popup.html and popup.css stay minimal and preserve 330px width', () => {
  const html = fs.readFileSync(POPUP_HTML_PATH, 'utf8');
  const css = fs.readFileSync(POPUP_CSS_PATH, 'utf8');
  const js = fs.readFileSync(POPUP_JS_PATH, 'utf8');

  assert.match(css, /body\s*\{[^}]*width:\s*330px;/);
  assert.ok(html.includes('id="last-shared"'));
  assert.ok(html.includes('id="toggle"'));
  assert.ok(html.includes('id="open-dashboard"'));
  assert.equal(html.includes('<textarea'), false);
  assert.equal(html.includes('<input'), false);
  assert.equal(js.includes('/api/info'), false);
});

test('background.js registers three context menu items on install and startup and preserves dashboard open', async () => {
  const mock = createChromeMock();
  loadBackgroundScript({
    chrome: mock.chrome,
    fetchImpl: async () => ({ status: 201, ok: true }),
  });

  assert.equal(mock.listeners.onInstalled.length, 1);
  assert.equal(mock.listeners.onStartup.length, 1);

  mock.listeners.onInstalled[0]({ reason: 'install' });
  await new Promise((r) => setImmediate(r));

  assert.equal(mock.createdMenus.length, 3);
  assert.deepEqual(
    mock.createdMenus.map((m) => ({ id: m.id, title: m.title, contexts: [...m.contexts] })),
    [
      { id: 'airbridge-send-selection', title: 'Send selection to AirBridge', contexts: ['selection'] },
      { id: 'airbridge-send-link', title: 'Send link to AirBridge', contexts: ['link'] },
      { id: 'airbridge-send-page-url', title: 'Send page URL to AirBridge', contexts: ['page'] },
    ],
  );
  assert.equal(mock.openedTabs.length, 1);
  assert.equal(mock.openedTabs[0].url, 'chrome-extension://mmcdohjcjbkehiabglfbjoppdlclnndc/index.html');

  // Startup re-registers menus cleanly without opening dashboard again
  mock.listeners.onStartup[0]();
  await new Promise((r) => setImmediate(r));
  assert.equal(mock.createdMenus.length, 3);
  assert.equal(mock.openedTabs.length, 1);
  assert.equal(mock.getRemoveAllCount(), 2);
});

test('background.js posts selection, link, and page URL to live /api/clipboard, broadcasts clipboard_sync, and clears OK badge after 3s', async (t) => {
  const recordedItems = [];
  const broadcasts = [];

  const app = express();
  app.use(express.json({ limit: '512kb' }));
  app.use(
    '/api/clipboard',
    createClipboardRouter({
      stateStore: {
        getState: () => ({ clipboardHistory: recordedItems, roomSettings: { allowClipboard: true } }),
        recordClipboardItem: async (item) => {
          recordedItems.push(item);
        },
        recordClipboardClear: async () => {},
      },
      broadcast: (msg) => broadcasts.push(msg),
      getDefaultSenderName: () => 'Host',
    }),
  );

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  });

  const mock = createChromeMock();
  const timers = createFakeTimers();
  const bg = loadBackgroundScript({
    chrome: mock.chrome,
    timers,
    fetchImpl: (url, opts) => {
      assert.equal(url, 'http://localhost:5050/api/clipboard');
      return fetch(`http://127.0.0.1:${port}/api/clipboard`, opts);
    },
  });

  const cases = [
    {
      info: { menuItemId: 'airbridge-send-selection', selectionText: 'Highlighted snippet' },
      expectedText: 'Highlighted snippet',
      expectedMessage: 'Selection sent',
    },
    {
      info: { menuItemId: 'airbridge-send-link', linkUrl: 'https://docs.airbridge.dev/spec' },
      expectedText: 'https://docs.airbridge.dev/spec',
      expectedMessage: 'Link sent',
    },
    {
      info: { menuItemId: 'airbridge-send-page-url', pageUrl: 'https://docs.airbridge.dev/api/local-transfer' },
      expectedText: 'https://docs.airbridge.dev/api/local-transfer',
      expectedMessage: 'Page URL sent',
    },
  ];

  for (const c of cases) {
    const record = await bg.handleContextMenuClick(c.info);
    assert.equal(record.status, 'success');
    assert.equal(record.message, c.expectedMessage);
  }

  assert.equal(recordedItems.length, 3);
  assert.deepEqual(
    recordedItems.map((i) => i.text),
    cases.map((c) => c.expectedText),
  );
  assert.equal(broadcasts.length, 3);
  assert.equal(broadcasts[0].type, 'clipboard_sync');
  assert.equal(broadcasts[0].payload.text, 'Highlighted snippet');

  // Consecutive sends reset the 3000ms timer so only 1 pending badge clear remains
  assert.equal(timers.getPendingCount(3000), 1);
  const lastBadgeTextCall = [...mock.badgeCalls].reverse().find((c) => c.method === 'setBadgeText');
  assert.equal(lastBadgeTextCall.details.text, 'OK');
  const lastBadgeBgCall = [...mock.badgeCalls].reverse().find((c) => c.method === 'setBadgeBackgroundColor');
  assert.equal(lastBadgeBgCall.details.color, '#10b981');

  // Firing the 3000ms timer clears the badge
  timers.runAllByDelay(3000);
  const clearedCall = [...mock.badgeCalls].reverse().find((c) => c.method === 'setBadgeText');
  assert.equal(clearedCall.details.text, '');

  // Message handler returns latest last-share record for the popup
  const response = await new Promise((resolve) => {
    const keepOpen = mock.listeners.onMessage[0]({ type: 'getLastShare' }, {}, resolve);
    assert.equal(keepOpen, true);
  });
  assert.equal(response.record.status, 'success');
  assert.equal(response.record.message, 'Page URL sent');
});

test('background.js rejects payloads over 256 KiB before fetch and shows amber ! badge', async () => {
  let fetchCalled = false;
  const mock = createChromeMock();
  const timers = createFakeTimers();
  const bg = loadBackgroundScript({
    chrome: mock.chrome,
    timers,
    fetchImpl: async () => {
      fetchCalled = true;
      return { status: 201, ok: true };
    },
  });

  // Multi-byte UTF-8 string exceeding 256 KiB
  const oversized = 'é'.repeat(132 * 1024);
  const record = await bg.handleContextMenuClick({
    menuItemId: 'airbridge-send-selection',
    selectionText: oversized,
  });

  assert.equal(fetchCalled, false);
  assert.equal(record.status, 'error');
  assert.match(record.message, /256 KiB/i);

  const badgeTextCall = [...mock.badgeCalls].reverse().find((c) => c.method === 'setBadgeText');
  assert.equal(badgeTextCall.details.text, '!');
  const badgeBgCall = [...mock.badgeCalls].reverse().find((c) => c.method === 'setBadgeBackgroundColor');
  assert.equal(badgeBgCall.details.color, '#f5b942');

  timers.runAllByDelay(3000);
  const clearedCall = [...mock.badgeCalls].reverse().find((c) => c.method === 'setBadgeText');
  assert.equal(clearedCall.details.text, '');
});

test('background.js shows amber ! badge and recovery message when AirBridge server is offline', async () => {
  const mock = createChromeMock();
  const timers = createFakeTimers();
  const bg = loadBackgroundScript({
    chrome: mock.chrome,
    timers,
    fetchImpl: async () => {
      throw new TypeError('Failed to fetch');
    },
  });

  const record = await bg.handleContextMenuClick({
    menuItemId: 'airbridge-send-link',
    linkUrl: 'https://example.com',
  });

  assert.equal(record.status, 'error');
  assert.match(record.message, /AirBridge is off/i);
  assert.match(record.message, /Local network sharing/i);

  const badgeTextCall = [...mock.badgeCalls].reverse().find((c) => c.method === 'setBadgeText');
  assert.equal(badgeTextCall.details.text, '!');
});

test('popup.js renders last-shared summary for success, error, and live updates while preserving switch controls', async () => {
  const elements = new Map(
    ['toggle', 'open-dashboard', 'status-title', 'status-detail', 'status-dot', 'switch-state', 'last-shared', 'message'].map(
      (id) => [id, createMockElement(id)],
    ),
  );
  const storage = new Map();
  const onMessageListeners = [];
  let currentRecord = {
    status: 'success',
    kind: 'selection',
    label: 'Selection',
    message: 'Selection sent',
    timestamp: Date.now() - 2500,
  };

  const chrome = {
    runtime: {
      id: 'mmcdohjcjbkehiabglfbjoppdlclnndc',
      getURL: (rel) => `chrome-extension://mmcdohjcjbkehiabglfbjoppdlclnndc/${rel}`,
      sendNativeMessage: async (_host, { action }) => {
        if (action === 'getStatus') return { ok: true, running: true };
        return { ok: true };
      },
      sendMessage: async (msg) => {
        if (msg && msg.type === 'getLastShare') {
          return { record: currentRecord };
        }
        return undefined;
      },
      onMessage: {
        addListener: (fn) => onMessageListeners.push(fn),
      },
    },
    tabs: {
      create: async () => ({}),
    },
  };

  const source = fs.readFileSync(POPUP_JS_PATH, 'utf8');
  vm.runInNewContext(
    source,
    {
      chrome,
      document: {
        getElementById: (id) => elements.get(id) || null,
      },
      localStorage: {
        getItem: (k) => (storage.has(k) ? storage.get(k) : null),
        setItem: (k, v) => storage.set(k, String(v)),
      },
      Date,
      JSON,
      Promise,
      console,
    },
    { filename: 'extension/popup.js' },
  );

  await new Promise((r) => setImmediate(r));

  const lastSharedEl = elements.get('last-shared');
  assert.equal(lastSharedEl.hidden, false);
  assert.equal(lastSharedEl.classList.contains('is-error'), false);
  assert.match(lastSharedEl.textContent, /^Last shared: Selection sent 2s ago$/);
  assert.equal(elements.get('status-title').textContent, 'AirBridge is on');
  assert.equal(elements.get('open-dashboard').hidden, false);

  // Simulate live error update from background service worker
  assert.equal(onMessageListeners.length, 1);
  onMessageListeners[0]({
    type: 'lastShareUpdated',
    record: {
      status: 'error',
      kind: 'link',
      label: 'Link',
      message: 'AirBridge is off. Turn on Local network sharing to send.',
      timestamp: Date.now(),
    },
  });

  assert.equal(lastSharedEl.hidden, false);
  assert.equal(lastSharedEl.classList.contains('is-error'), true);
  assert.equal(
    lastSharedEl.textContent,
    'Last share failed: AirBridge is off. Turn on Local network sharing to send.',
  );
});
