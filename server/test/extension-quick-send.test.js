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

// Valid 1x1 transparent PNG bytes
const SAMPLE_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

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

function createMockChrome({ ensureServerImpl, activeTabs } = {}) {
  const createdMenus = [];
  let removeAllCalls = 0;
  const badgeTexts = [];
  const badgeColors = [];
  const nativeCalls = [];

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
    tabs: {
      query: async () =>
        Array.isArray(activeTabs)
          ? activeTabs
          : [{ url: 'https://example.com/active-tab' }],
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
  };
}

describe('Extension manifest and quick-send helpers', () => {
  it('declares commands and img-src CSP without adding new Chrome permissions', () => {
    const manifestPath = path.resolve(
      __dirname,
      '../../extension/manifest.json',
    );
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

    assert.deepEqual([...manifest.permissions].sort(), [
      'activeTab',
      'clipboardRead',
      'clipboardWrite',
      'contextMenus',
      'nativeMessaging',
    ]);
    assert.ok(manifest.host_permissions.includes('http://localhost/*'));
    assert.ok(
      manifest.content_security_policy.extension_pages.includes(
        'http://localhost:5050',
      ),
      'CSP should preserve localhost:5050 connect-src',
    );
    assert.ok(
      manifest.content_security_policy.extension_pages.includes(
        "img-src 'self' http://localhost:5050 data: blob:",
      ),
      'CSP should allow localhost:5050 and blob/data image thumbnails',
    );
    assert.ok(manifest.commands && manifest.commands._execute_action);
    assert.ok(manifest.commands && manifest.commands['send-current-tab']);
  });

  it('registers all four AirBridge context menu items including image sharing', async () => {
    const mock = createMockChrome();
    await background.registerContextMenus(mock.chromeApi);

    assert.equal(mock.getRemoveAllCalls(), 1);
    assert.equal(mock.createdMenus.length, 4);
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
        {
          id: 'airbridge-send-image',
          title: 'Send image to AirBridge',
          contexts: ['image'],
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

  it('formats inbox relative timestamps, file sizes, and normalizes/merges clipboard entries', () => {
    const now = 1_700_000_000_000;
    assert.equal(popup.formatRelativeTime(now - 10_000, now), 'Just now');
    assert.equal(popup.formatRelativeTime(now - 120_000, now), '2m ago');
    assert.equal(popup.formatRelativeTime(now - 7_200_000, now), '2h ago');
    assert.equal(popup.formatRelativeTime(now - 172_800_000, now), '2d ago');

    assert.equal(popup.formatFileSize(512), '512 B');
    assert.equal(popup.formatFileSize(420 * 1024), '420 KB');
    assert.equal(popup.formatFileSize(2.5 * 1024 * 1024), '2.5 MB');

    const urlItem = popup.normalizeClipboardItem({
      id: 'clip_1',
      kind: 'text',
      text: 'https://pairdrop.net/docs/how-to',
      from: 'Pixel 8',
      timestamp: now - 5_000,
    });
    assert.equal(urlItem.kind, 'url');
    assert.equal(urlItem.url, 'https://pairdrop.net/docs/how-to');

    const noteItem = popup.normalizeClipboardItem({
      id: 'clip_2',
      kind: 'text',
      text: 'Gate code 4829#',
      from: 'iPhone 15',
      timestamp: now - 10_000,
    });
    assert.equal(noteItem.kind, 'text');

    const imgItem = popup.normalizeClipboardItem(
      {
        id: 'clipimg_abc12345',
        imageId: 'clipimg_abc12345',
        kind: 'image',
        imageUrl: '/api/clipboard/image/clipimg_abc12345',
        filename: 'receipt.png',
        size: 42000,
        mimeType: 'image/png',
        from: 'Pixel 8',
        timestamp: now - 1_000,
      },
      { apiBase: 'http://localhost:5050' },
    );
    assert.equal(imgItem.kind, 'image');
    assert.equal(
      imgItem.imageUrl,
      'http://localhost:5050/api/clipboard/image/clipimg_abc12345',
    );
    assert.equal(
      imgItem.downloadUrl,
      'http://localhost:5050/api/clipboard/image/clipimg_abc12345?download=1',
    );

    // Unsafe imageUrl should be rejected
    assert.equal(
      popup.normalizeClipboardItem({
        id: 'bad',
        kind: 'image',
        imageUrl: 'javascript:alert(1)',
      }),
      null,
    );

    const merged = popup.mergeClipboardItems(
      [noteItem, urlItem],
      [imgItem, urlItem],
    );
    assert.deepEqual(
      merged.map((i) => i.id),
      ['clipimg_abc12345', 'clip_1', 'clip_2'],
    );
  });
});

describe('Extension quick-send end-to-end against loopback server with Office Security active', () => {
  it('supports Send/Inbox hub APIs, file uploads, image context menu, and commands.onCommand', async () => {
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

      // 7. Context menu: Send image to AirBridge (binary fetch -> POST /api/clipboard/image)
      const mockImg = createMockChrome();
      const imgBroadcast = waitForWsMessage(
        ws,
        (msg) =>
          msg.type === 'clipboard_sync' &&
          msg.payload?.kind === 'image' &&
          msg.payload?.filename === 'photo.png',
      );
      const imgRes = await background.handleContextMenuClick(
        {
          menuItemId: background.MENU_IDS.IMAGE,
          srcUrl: 'https://cdn.example.com/images/photo.png',
        },
        { url: 'https://example.com' },
        {
          apiBase,
          fetchImpl: extensionFetch,
          imageFetchImpl: async () => ({
            ok: true,
            headers: new Headers({ 'content-type': 'image/png' }),
            arrayBuffer: async () =>
              SAMPLE_PNG_BYTES.buffer.slice(
                SAMPLE_PNG_BYTES.byteOffset,
                SAMPLE_PNG_BYTES.byteOffset + SAMPLE_PNG_BYTES.byteLength,
              ),
          }),
          chromeApi: mockImg.chromeApi,
          badgeDurationMs: 25,
        },
      );
      assert.equal(imgRes.ok, true);
      assert.equal(imgRes.mode, 'image');
      await imgBroadcast;
      assert.equal(mockImg.badgeTexts[0], '✓');
      assert.equal(mockImg.badgeColors[0], '#10b981');

      // 8. Context menu: Send image falls back cleanly to URL text when CORS blocks binary fetch
      const mockImgFallback = createMockChrome();
      const fallbackUrl = 'https://restricted.example.com/private/shot.jpg';
      const fallbackBroadcast = waitForWsMessage(
        ws,
        (msg) =>
          msg.type === 'clipboard_sync' &&
          msg.payload?.kind === 'text' &&
          msg.payload?.text === fallbackUrl,
      );
      const fallbackRes = await background.handleContextMenuClick(
        {
          menuItemId: background.MENU_IDS.IMAGE,
          srcUrl: fallbackUrl,
        },
        { url: 'https://example.com' },
        {
          apiBase,
          fetchImpl: extensionFetch,
          imageFetchImpl: async () => {
            throw new TypeError('CORS blocked');
          },
          chromeApi: mockImgFallback.chromeApi,
          badgeDurationMs: 25,
        },
      );
      assert.equal(fallbackRes.ok, true);
      assert.equal(fallbackRes.mode, 'url-fallback');
      await fallbackBroadcast;
      assert.equal(mockImgFallback.badgeTexts[0], '✓');

      // 9. Keyboard command: send-current-tab sends active tab URL and flashes green badge
      const mockCmd = createMockChrome({
        activeTabs: [{ url: 'https://example.com/shortcut-page' }],
      });
      const cmdBroadcast = waitForWsMessage(
        ws,
        (msg) =>
          msg.type === 'clipboard_sync' &&
          msg.payload?.text === 'https://example.com/shortcut-page',
      );
      const cmdRes = await background.handleCommand(
        background.COMMANDS.SEND_CURRENT_TAB,
        {
          apiBase,
          fetchImpl: extensionFetch,
          chromeApi: mockCmd.chromeApi,
          badgeDurationMs: 25,
        },
      );
      assert.equal(cmdRes.ok, true);
      assert.equal(cmdRes.url, 'https://example.com/shortcut-page');
      await cmdBroadcast;
      assert.equal(mockCmd.badgeTexts[0], '✓');

      // 10. Keyboard command on non-shareable tab flashes error badge
      const mockBadTabCmd = createMockChrome({
        activeTabs: [{ url: 'chrome://settings' }],
      });
      const badTabRes = await background.handleCommand(
        background.COMMANDS.SEND_CURRENT_TAB,
        {
          apiBase,
          fetchImpl: extensionFetch,
          chromeApi: mockBadTabCmd.chromeApi,
          badgeDurationMs: 25,
        },
      );
      assert.equal(badTabRes.ok, false);
      assert.equal(mockBadTabCmd.badgeTexts[0], '!');
      assert.equal(mockBadTabCmd.badgeColors[0], '#ef4444');

      // 11. Keyboard command ignores unknown commands
      const ignoredRes = await background.handleCommand('unknown-command', {
        apiBase,
        fetchImpl: extensionFetch,
        chromeApi: mockCmd.chromeApi,
      });
      assert.equal(ignoredRes.ignored, true);

      // 12. Popup quick-send with offline server -> calls ensureServer and retries once
      let popupAttempts = 0;
      let ensureCalled = 0;
      const popupFlakyFetch = async (url, init) => {
        popupAttempts += 1;
        if (popupAttempts === 1) {
          throw new TypeError('fetch failed');
        }
        return extensionFetch(url, init);
      };
      const popupBroadcast = waitForWsMessage(
        ws,
        (msg) =>
          msg.type === 'clipboard_sync' &&
          msg.payload?.text === 'Quick note from popup',
      );
      const popupResult = await popup.postClipboardWithAutoStart(
        'Quick note from popup',
        {
          apiBase,
          fetchImpl: popupFlakyFetch,
          ensureServer: async () => {
            ensureCalled += 1;
          },
        },
      );
      assert.equal(popupResult.startedServer, true);
      assert.equal(ensureCalled, 1);
      assert.equal(popupAttempts, 2);
      await popupBroadcast;

      // 13. Popup paste image helper posts raw bytes to POST /api/clipboard/image
      const pasteBroadcast = waitForWsMessage(
        ws,
        (msg) =>
          msg.type === 'clipboard_sync' &&
          msg.payload?.kind === 'image' &&
          msg.payload?.filename === 'pasted-clip.png',
      );
      const pasteRes = await popup.postClipboardImageWithAutoStart(
        new Uint8Array(SAMPLE_PNG_BYTES),
        {
          apiBase,
          fetchImpl: extensionFetch,
          contentType: 'image/png',
          filename: 'pasted-clip.png',
          from: 'Chrome Extension',
        },
      );
      assert.equal(pasteRes.startedServer, false);
      assert.equal(pasteRes.data.success, true);
      await pasteBroadcast;

      // 14. Popup Inbox GET /api/clipboard returns normalized text, URL, and image clips
      const inboxItems = await popup.fetchClipboardItems({
        apiBase,
        fetchImpl: extensionFetch,
      });
      assert.ok(inboxItems.length >= 3);
      assert.ok(inboxItems.some((item) => item.kind === 'image'));
      assert.ok(inboxItems.some((item) => item.kind === 'url'));
      assert.ok(
        inboxItems.some(
          (item) =>
            item.kind === 'text' && item.text === 'Quick note from popup',
        ),
      );

      // 15. Popup file upload helper posts FormData('files') to POST /api/upload with auto-start retry
      let uploadAttempts = 0;
      let uploadEnsureCalled = 0;
      const uploadFlakyFetch = async (url, init) => {
        uploadAttempts += 1;
        if (uploadAttempts === 1) {
          throw new TypeError('fetch failed');
        }
        return extensionFetch(url, init);
      };
      const file1 = new File(['hello airbridge'], 'note.txt', {
        type: 'text/plain',
      });
      const file2 = new File(['second file'], 'report.txt', {
        type: 'text/plain',
      });
      const progressUpdates = [];
      const uploadRes = await popup.uploadFilesWithAutoStart([file1, file2], {
        apiBase,
        fetchImpl: uploadFlakyFetch,
        onProgress: (pct) => progressUpdates.push(pct),
        ensureServer: async () => {
          uploadEnsureCalled += 1;
        },
      });
      assert.equal(uploadRes.startedServer, true);
      assert.equal(uploadEnsureCalled, 1);
      assert.equal(uploadAttempts, 2);
      assert.equal(uploadRes.data.success, true);
      assert.equal(uploadRes.data.files.length, 2);
      assert.ok(progressUpdates.includes(100));

      // 16. Popup quick-send when ensureServer fails surfaces actionable setup error
      await assert.rejects(
        () =>
          popup.postClipboardWithAutoStart('Offline note', {
            apiBase,
            fetchImpl: async () => {
              throw new TypeError('fetch failed');
            },
            ensureServer: async () => {
              throw new Error('Host setup required.');
            },
          }),
        /Host setup required/,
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
