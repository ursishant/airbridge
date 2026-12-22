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

function createMockChrome({ ensureServerImpl, sendMessageImpl } = {}) {
  const createdMenus = [];
  let removeAllCalls = 0;
  const badgeTexts = [];
  const badgeColors = [];
  const nativeCalls = [];
  const runtimeMessages = [];

  const chromeApi = {
    runtime: {
      id: 'mmcdohjcjbkehiabglfbjoppdlclnndc',
      lastError: null,
      sendNativeMessage: async (host, message) => {
        nativeCalls.push({ host, message });
        if (typeof ensureServerImpl === 'function') {
          return ensureServerImpl(host, message);
        }
        return { ok: true };
      },
      sendMessage: async (message) => {
        runtimeMessages.push(message);
        if (typeof sendMessageImpl === 'function') {
          return sendMessageImpl(message);
        }
        return background.handleRuntimeMessage(message, { chromeApi });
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
    },
  };

  return {
    chromeApi,
    createdMenus,
    getRemoveAllCalls: () => removeAllCalls,
    badgeTexts,
    badgeColors,
    nativeCalls,
    runtimeMessages,
  };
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

  it('keeps POST /api/clipboard and chrome.runtime.sendNativeMessage out of extension/popup.js', () => {
    const popupSource = fs.readFileSync(
      path.resolve(__dirname, '../../extension/popup.js'),
      'utf8',
    );
    assert.equal(popupSource.includes('/api/clipboard'), false);
    assert.equal(
      popupSource.includes('chrome.runtime.sendNativeMessage'),
      false,
    );
    assert.equal(popupSource.includes('com.airbridge.host'), false);
  });

  it('handles native-host and clipboard runtime messages in background.js with structured responses', async () => {
    const mock = createMockChrome({
      ensureServerImpl: async (_host, payload) => {
        if (payload.action === 'getStatus') {
          return { ok: true, running: true };
        }
        if (payload.action === 'stopServer') {
          return { ok: true, running: false };
        }
        return { ok: true, running: true };
      },
    });

    const statusRes = await background.handleRuntimeMessage(
      { type: background.MESSAGE_TYPES.NATIVE_ACTION, action: 'getStatus' },
      { chromeApi: mock.chromeApi },
    );
    assert.deepEqual(statusRes, {
      ok: true,
      data: { ok: true, running: true },
    });

    const stopRes = await background.handleRuntimeMessage(
      { type: background.MESSAGE_TYPES.NATIVE_ACTION, action: 'stopServer' },
      { chromeApi: mock.chromeApi },
    );
    assert.deepEqual(stopRes, { ok: true, data: { ok: true, running: false } });

    const invalidActionRes = await background.handleRuntimeMessage(
      { type: background.MESSAGE_TYPES.NATIVE_ACTION, action: 'deleteAll' },
      { chromeApi: mock.chromeApi },
    );
    assert.equal(invalidActionRes.ok, false);
    assert.equal(invalidActionRes.errorCode, 'INVALID_ACTION');

    const setupFailureMock = createMockChrome({
      ensureServerImpl: async () => {
        throw new Error('Specified native messaging host not found.');
      },
    });
    const setupErrorRes = await background.handleRuntimeMessage(
      { type: background.MESSAGE_TYPES.NATIVE_ACTION, action: 'ensureServer' },
      { chromeApi: setupFailureMock.chromeApi },
    );
    assert.equal(setupErrorRes.ok, false);
    assert.equal(setupErrorRes.errorCode, 'HOST_SETUP_REQUIRED');
    assert.match(
      setupErrorRes.error,
      /Host setup required\. Run node native-host\/install\.cjs mmcdohjcjbkehiabglfbjoppdlclnndc/,
    );

    const httpErrorRes = await background.handleRuntimeMessage(
      { type: background.MESSAGE_TYPES.POST_CLIPBOARD, text: 'hello' },
      {
        chromeApi: mock.chromeApi,
        fetchImpl: async () => ({
          ok: false,
          status: 413,
          json: async () => ({ error: 'Payload too large' }),
        }),
      },
    );
    assert.deepEqual(httpErrorRes, {
      ok: false,
      error: 'Payload too large',
      errorCode: 'HTTP_ERROR',
      status: 413,
    });

    const networkErrorRes = await background.handleRuntimeMessage(
      { type: background.MESSAGE_TYPES.POST_CLIPBOARD, text: 'hello' },
      {
        chromeApi: mock.chromeApi,
        fetchImpl: async () => {
          throw new TypeError('fetch failed');
        },
      },
    );
    assert.equal(networkErrorRes.ok, false);
    assert.equal(networkErrorRes.errorCode, 'NETWORK_ERROR');
  });

  it('retries transient MV3 service-worker wake-up errors and handles closed channels cleanly in popup.js', async () => {
    let wakeAttempts = 0;
    const wakeMock = createMockChrome({
      sendMessageImpl: async () => {
        wakeAttempts += 1;
        if (wakeAttempts === 1) {
          throw new Error(
            'Could not establish connection. Receiving end does not exist.',
          );
        }
        return { ok: true, data: { ok: true, running: true } };
      },
    });

    const status = await popup.sendNativeMessage('getStatus', {
      chromeApi: wakeMock.chromeApi,
      retryDelayMs: 5,
    });
    assert.equal(wakeAttempts, 2);
    assert.deepEqual(status, { ok: true, running: true });

    const closedChannelMock = createMockChrome({
      sendMessageImpl: async () => undefined,
    });
    let ensureCalled = 0;
    await assert.rejects(
      () =>
        popup.postClipboardWithAutoStart('hello', {
          chromeApi: closedChannelMock.chromeApi,
          ensureServer: async () => {
            ensureCalled += 1;
          },
        }),
      (err) =>
        err.errorCode === 'CHANNEL_CLOSED' &&
        /did not respond/.test(err.message),
    );
    assert.equal(ensureCalled, 0);

    const httpErrorMock = createMockChrome({
      sendMessageImpl: async () => ({
        ok: false,
        error: 'Clipboard text too large.',
        errorCode: 'HTTP_ERROR',
        status: 413,
      }),
    });
    await assert.rejects(
      () =>
        popup.postClipboardWithAutoStart('hello', {
          chromeApi: httpErrorMock.chromeApi,
          ensureServer: async () => {
            ensureCalled += 1;
          },
        }),
      (err) =>
        err.status === 413 && /Clipboard text too large/.test(err.message),
    );
    assert.equal(ensureCalled, 0);

    const timeoutMock = createMockChrome({
      sendMessageImpl: () => new Promise(() => {}),
    });
    await assert.rejects(
      () =>
        popup.sendNativeMessage('getStatus', {
          chromeApi: timeoutMock.chromeApi,
          timeoutMs: 15,
        }),
      (err) => err.errorCode === 'RUNTIME_TIMEOUT',
    );
  });
});

describe('Extension quick-send end-to-end against loopback server with Office Security active', () => {
  it('sends context menu and popup payloads on loopback with PIN enabled and supports ensureServer retry', async () => {
    await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });

    const port = server.address().port;
    const apiBase = `http://127.0.0.1:${port}`;
    const state = stateStore.getState();
    const prevSec = { ...state.officeSecurity };
    let ws = null;

    // Fetch wrapper that mimics Chrome extension Origin + Sec-Fetch-Site headers on loopback
    const extensionFetch = (url, init = {}) =>
      fetch(url, {
        ...init,
        headers: {
          ...init.headers,
          Origin: AIRBRIDGE_EXTENSION_ORIGIN,
          'Sec-Fetch-Site': 'cross-site',
        },
      });

    try {
      // Enable Office Security PIN protection to confirm loopback extension requests still succeed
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

      // 1. Popup GET /api/info returns live connectedCount and local url
      const info = await popup.fetchServerInfo({
        apiBase,
        fetchImpl: extensionFetch,
      });
      assert.ok(info.connectedCount >= 1);
      assert.equal(typeof info.url, 'string');
      assert.ok(info.url.includes(`:${port}`));

      // 2. Context menu: Send link to AirBridge
      const mockLink = createMockChrome();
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
          apiBase,
          fetchImpl: extensionFetch,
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
      const mockSel = createMockChrome();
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
          apiBase,
          fetchImpl: extensionFetch,
          chromeApi: mockSel.chromeApi,
          badgeDurationMs: 25,
        },
      );
      assert.equal(selRes.ok, true);
      await selBroadcast;

      // 4. Context menu: Send page URL to AirBridge
      const mockPage = createMockChrome();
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
          apiBase,
          fetchImpl: extensionFetch,
          chromeApi: mockPage.chromeApi,
          badgeDurationMs: 25,
        },
      );
      assert.equal(pageRes.ok, true);
      await pageBroadcast;

      // 5. Context menu oversized payload flashes error badge without hitting server
      const mockBig = createMockChrome();
      const bigRes = await background.handleContextMenuClick(
        {
          menuItemId: background.MENU_IDS.SELECTION,
          selectionText: 'x'.repeat(256 * 1024 + 1),
        },
        {},
        {
          apiBase,
          fetchImpl: extensionFetch,
          chromeApi: mockBig.chromeApi,
          badgeDurationMs: 25,
        },
      );
      assert.equal(bigRes.ok, false);
      assert.equal(mockBig.badgeTexts[0], '!');
      assert.equal(mockBig.badgeColors[0], '#ef4444');

      // 6. Context menu offline -> triggers ensureServer and retries once
      let attempts = 0;
      const flakyFetch = async (url, init) => {
        attempts += 1;
        if (attempts === 1) {
          throw new TypeError('fetch failed');
        }
        return extensionFetch(url, init);
      };
      const mockRetry = createMockChrome();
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
          apiBase,
          fetchImpl: flakyFetch,
          chromeApi: mockRetry.chromeApi,
          badgeDurationMs: 25,
        },
      );
      assert.equal(retryRes.ok, true);
      assert.equal(attempts, 2);
      assert.equal(mockRetry.nativeCalls.length, 1);
      assert.deepEqual(mockRetry.nativeCalls[0], {
        host: 'com.airbridge.host',
        message: { action: 'ensureServer' },
      });
      await retryBroadcast;

      // 7. Popup quick-send with offline server -> delegates through background, shows Starting AirBridge, calls ensureServer, and retries once
      let popupAttempts = 0;
      let startingFeedbackCalled = 0;
      const popupFlakyFetch = async (url, init) => {
        popupAttempts += 1;
        if (popupAttempts === 1) {
          throw new TypeError('fetch failed');
        }
        return extensionFetch(url, init);
      };
      const popupMock = createMockChrome({
        sendMessageImpl: (message) =>
          background.handleRuntimeMessage(message, {
            apiBase,
            fetchImpl: popupFlakyFetch,
            chromeApi: popupMock.chromeApi,
          }),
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
          chromeApi: popupMock.chromeApi,
          onStartingServer: () => {
            startingFeedbackCalled += 1;
          },
          ensureServer: async () => {
            await popup.sendNativeMessage('ensureServer', {
              chromeApi: popupMock.chromeApi,
            });
          },
        },
      );
      assert.equal(popupResult.startedServer, true);
      assert.equal(startingFeedbackCalled, 1);
      assert.equal(popupAttempts, 2);
      assert.equal(popupMock.nativeCalls.length, 1);
      assert.deepEqual(popupMock.nativeCalls[0], {
        host: 'com.airbridge.host',
        message: { action: 'ensureServer' },
      });
      assert.deepEqual(
        popupMock.runtimeMessages.map((msg) => msg.type),
        [
          popup.MESSAGE_TYPES.POST_CLIPBOARD,
          popup.MESSAGE_TYPES.NATIVE_ACTION,
          popup.MESSAGE_TYPES.POST_CLIPBOARD,
        ],
      );
      await popupBroadcast;

      // 8. Popup quick-send without hooks delegates full auto-start flow to background SEND_CLIPBOARD
      let directAttempts = 0;
      const directFlakyFetch = async (url, init) => {
        directAttempts += 1;
        if (directAttempts === 1) {
          throw new TypeError('fetch failed');
        }
        return extensionFetch(url, init);
      };
      const directMock = createMockChrome({
        sendMessageImpl: (message) =>
          background.handleRuntimeMessage(message, {
            apiBase,
            fetchImpl: directFlakyFetch,
            chromeApi: directMock.chromeApi,
          }),
      });
      const directBroadcast = waitForWsMessage(
        ws,
        (msg) =>
          msg.type === 'clipboard_sync' &&
          msg.payload?.text === 'Direct delegated note',
      );
      const directResult = await popup.postClipboardWithAutoStart(
        'Direct delegated note',
        {
          chromeApi: directMock.chromeApi,
        },
      );
      assert.equal(directResult.startedServer, true);
      assert.equal(directAttempts, 2);
      assert.equal(directMock.nativeCalls.length, 1);
      assert.deepEqual(
        directMock.runtimeMessages.map((msg) => msg.type),
        [popup.MESSAGE_TYPES.SEND_CLIPBOARD],
      );
      await directBroadcast;

      // 9. Popup quick-send when ensureServer fails surfaces actionable setup error from background
      const failingPopupMock = createMockChrome({
        ensureServerImpl: async () => {
          throw new Error('Specified native messaging host not found.');
        },
        sendMessageImpl: (message) =>
          background.handleRuntimeMessage(message, {
            apiBase,
            fetchImpl: async () => {
              throw new TypeError('fetch failed');
            },
            chromeApi: failingPopupMock.chromeApi,
          }),
      });
      await assert.rejects(
        () =>
          popup.postClipboardWithAutoStart('Offline note', {
            chromeApi: failingPopupMock.chromeApi,
            ensureServer: async () => {
              await popup.sendNativeMessage('ensureServer', {
                chromeApi: failingPopupMock.chromeApi,
              });
            },
          }),
        /Host setup required\. Run node native-host\/install\.cjs mmcdohjcjbkehiabglfbjoppdlclnndc/,
      );
    } finally {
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
