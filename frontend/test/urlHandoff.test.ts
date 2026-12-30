import assert from 'node:assert/strict';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer, type ViteDevServer } from 'vite';
import { loadLocaleCatalog, translate } from '../src/i18n/locale.ts';
import type { ConnectedDevice, RoomDirectoryEntry, ShowToastOptions } from '../src/hooks/useWebSocket.ts';
import type { PeerPreference } from '../src/utils/peerPreferences.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '..');

interface CapturedToast {
  msg: string;
  type: 'info' | 'success' | 'error' | 'warning' | undefined;
  options: ShowToastOptions | undefined;
}

describe('urlHandoff incoming/sent peer labels and host fallback toast', () => {
  let vite: ViteDevServer;
  let urlHandoffMod: typeof import('../src/utils/urlHandoff.ts');
  const originalWindow = globalThis.window;
  const originalFetch = globalThis.fetch;

  before(async () => {
    await loadLocaleCatalog('en');
    vite = await createServer({
      root: frontendRoot,
      server: { middlewareMode: true, hmr: false },
      appType: 'custom',
      logLevel: 'silent',
    });
    const ssrLocaleMod = (await vite.ssrLoadModule(
      '/src/i18n/locale.ts'
    )) as typeof import('../src/i18n/locale.ts');
    await ssrLocaleMod.loadLocaleCatalog('en');
    urlHandoffMod = (await vite.ssrLoadModule(
      '/src/utils/urlHandoff.ts'
    )) as typeof import('../src/utils/urlHandoff.ts');
  });

  after(async () => {
    await vite?.close();
  });

  beforeEach(() => {
    (globalThis as unknown as { window: Record<string, unknown> }).window = {
      location: { protocol: 'http:', origin: 'http://localhost:5050' },
      open: () => ({}),
    };
  });

  afterEach(() => {
    if (originalWindow === undefined) {
      delete (globalThis as unknown as { window?: unknown }).window;
    } else {
      globalThis.window = originalWindow;
    }
    globalThis.fetch = originalFetch;
  });

  it('resolves incoming sender name using local nickname, then room alias, then raw name', () => {
    const toasts: CapturedToast[] = [];
    const showToast = (
      msg: string,
      type?: 'info' | 'success' | 'error' | 'warning',
      options?: ShowToastOptions
    ) => {
      toasts.push({ msg, type, options });
    };

    const devices: ConnectedDevice[] = [
      {
        id: 'peer-1',
        name: 'MacBook Pro',
        os: 'macOS',
        ip: '192.168.1.10',
        connectedAt: 1,
        battery: null,
        roomAlias: 'Studio Mac',
      },
      {
        id: 'peer-2',
        name: 'Pixel 9',
        os: 'Android',
        ip: '192.168.1.11',
        connectedAt: 2,
        battery: null,
      },
    ];
    const roomDirectory: RoomDirectoryEntry[] = [
      {
        deviceId: 'peer-2',
        roomAlias: 'Pocket Phone',
        isPinned: false,
        lastKnownName: 'Pixel 9',
        os: 'Android',
        lastSeenAt: 2,
        isOnline: true,
        battery: null,
        ip: '192.168.1.11',
      },
    ];
    const peerPreferences: Record<string, PeerPreference> = {
      'peer-1': {
        deviceId: 'peer-1',
        isFavorite: true,
        nickname: 'My Desk Mac',
        lastKnownName: 'MacBook Pro',
        lastKnownOs: 'macOS',
        pinnedAt: 100,
        lastSeenAt: 200,
      },
    };

    urlHandoffMod.handleIncomingOpenUrlRequest({
      data: {
        fromId: 'peer-1',
        fromName: 'MacBook Pro',
        targetDeviceId: 'me',
        url: 'https://example.com/docs',
      },
      myDeviceId: 'me',
      devices,
      peerPreferences,
      roomDirectory,
      getActiveLocale: () => 'en',
      getServerInfo: () => ({ isHost: false }),
      showToast,
    });

    assert.equal(
      toasts[0]?.msg,
      translate('en', 'ws.urlReceivedFrom', { sender: 'My Desk Mac' })
    );

    urlHandoffMod.handleIncomingOpenUrlRequest({
      data: {
        fromId: 'peer-2',
        fromName: 'Pixel 9',
        targetDeviceId: 'me',
        url: 'https://example.com/room-alias',
      },
      myDeviceId: 'me',
      devices,
      peerPreferences,
      roomDirectory,
      getActiveLocale: () => 'en',
      getServerInfo: () => ({ isHost: false }),
      showToast,
    });

    assert.equal(
      toasts[1]?.msg,
      translate('en', 'ws.urlReceivedFrom', { sender: 'Pocket Phone' })
    );

    urlHandoffMod.handleIncomingOpenUrlRequest({
      data: {
        targetDeviceId: 'me',
        url: 'https://example.com/unknown',
      },
      myDeviceId: 'me',
      devices,
      peerPreferences,
      roomDirectory,
      getActiveLocale: () => 'en',
      getServerInfo: () => ({ isHost: false }),
      showToast,
    });

    assert.equal(
      toasts[2]?.msg,
      translate('en', 'ws.urlReceivedFrom', {
        sender: translate('en', 'common.unknownDevice'),
      })
    );
  });

  it('ignores unsafe incoming URLs without emitting a toast', () => {
    const toasts: CapturedToast[] = [];
    urlHandoffMod.handleIncomingOpenUrlRequest({
      data: {
        fromId: 'peer-1',
        fromName: 'MacBook Pro',
        targetDeviceId: 'me',
        url: 'javascript:alert(1)',
      },
      myDeviceId: 'me',
      devices: [],
      getActiveLocale: () => 'en',
      getServerInfo: () => ({ isHost: true, capabilities: { openUrl: true } }),
      showToast: (msg, type, options) => toasts.push({ msg, type, options }),
    });
    assert.equal(toasts.length, 0);
  });

  it('shows a fresh-gesture fallback toast instead of calling window.open inside .then() when host /api/open-url fails', async () => {
    const toasts: CapturedToast[] = [];
    const openCalls: Array<[string, string, string]> = [];
    (globalThis as unknown as { window: Record<string, unknown> }).window = {
      location: { protocol: 'http:', origin: 'http://localhost:5050' },
      open: (url: string, target: string, features: string) => {
        openCalls.push([url, target, features]);
        return {};
      },
    };
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: 'xdg-open failed' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;

    urlHandoffMod.handleIncomingOpenUrlRequest({
      data: {
        fromId: 'peer-1',
        fromName: 'Phone',
        targetDeviceId: 'host-1',
        url: 'https://example.com/fallback-test',
      },
      myDeviceId: 'host-1',
      devices: [],
      getActiveLocale: () => 'en',
      getServerInfo: () => ({ isHost: true, capabilities: { openUrl: true } }),
      showToast: (msg, type, options) => toasts.push({ msg, type, options }),
    });

    assert.equal(toasts.length, 1);
    const openAction = toasts[0].options?.actions?.find(
      (action) => action.testId === 'url-handoff-open-btn'
    );
    assert.ok(openAction, 'expected Open Link action on incoming toast');

    openAction.onClick();

    // Flush the async /api/open-url fetch promise chain
    await new Promise((resolve) => setTimeout(resolve, 25));

    // Must NOT have called window.open inside .then()
    assert.equal(openCalls.length, 0);
    assert.equal(toasts.length, 2);

    const fallbackToast = toasts[1];
    assert.equal(fallbackToast.type, 'error');
    assert.equal(fallbackToast.msg, translate('en', 'ws.urlOpenFailed'));
    assert.equal(fallbackToast.options?.detailTitle, 'https://example.com/fallback-test');

    const fallbackOpenBtn = fallbackToast.options?.actions?.find(
      (action) => action.testId === 'url-handoff-fallback-open-btn'
    );
    const fallbackCopyBtn = fallbackToast.options?.actions?.find(
      (action) => action.testId === 'url-handoff-fallback-copy-btn'
    );
    assert.ok(fallbackOpenBtn, 'expected Open in browser action on fallback toast');
    assert.equal(fallbackOpenBtn.label, translate('en', 'ws.openInBrowser'));
    assert.ok(fallbackCopyBtn, 'expected Copy action on fallback toast');

    // Clicking Open in browser runs window.open synchronously inside the new click event
    fallbackOpenBtn.onClick();
    assert.deepEqual(openCalls, [
      ['https://example.com/fallback-test', '_blank', 'noopener,noreferrer'],
    ]);
  });

  it('resolves handleOpenUrlSent target name with peerPreferences and roomDirectory', () => {
    const toasts: CapturedToast[] = [];
    const showToast = (
      msg: string,
      type?: 'info' | 'success' | 'error' | 'warning',
      options?: ShowToastOptions
    ) => {
      toasts.push({ msg, type, options });
    };

    const pendingTargets = new Map<string, string>([
      ['peer-1', 'Raw Mac'],
      ['peer-offline', 'Remembered Tablet'],
    ]);
    const devices: ConnectedDevice[] = [
      {
        id: 'peer-1',
        name: 'MacBook Pro',
        os: 'macOS',
        ip: '192.168.1.10',
        connectedAt: 1,
        battery: null,
      },
    ];
    const roomDirectory: RoomDirectoryEntry[] = [
      {
        deviceId: 'peer-2',
        roomAlias: 'Living Room TV',
        isPinned: false,
        lastKnownName: 'Browser',
        os: 'Linux',
        lastSeenAt: 1,
        isOnline: true,
        battery: null,
        ip: '192.168.1.20',
      },
    ];
    const peerPreferences: Record<string, PeerPreference> = {
      'peer-1': {
        deviceId: 'peer-1',
        isFavorite: false,
        nickname: 'Studio Rig',
        lastKnownName: 'MacBook Pro',
        lastKnownOs: 'macOS',
        pinnedAt: null,
        lastSeenAt: 100,
      },
    };

    urlHandoffMod.handleOpenUrlSent(
      { targetDeviceId: 'peer-1' },
      pendingTargets,
      devices,
      'en',
      showToast,
      peerPreferences,
      roomDirectory
    );
    assert.equal(pendingTargets.has('peer-1'), false);
    assert.equal(
      toasts[0]?.msg,
      translate('en', 'ws.urlSentToDevice', { device: 'Studio Rig' })
    );

    urlHandoffMod.handleOpenUrlSent(
      { targetDeviceId: 'peer-2' },
      pendingTargets,
      devices,
      'en',
      showToast,
      peerPreferences,
      roomDirectory
    );
    assert.equal(
      toasts[1]?.msg,
      translate('en', 'ws.urlSentToDevice', { device: 'Living Room TV' })
    );

    urlHandoffMod.handleOpenUrlSent(
      { targetDeviceId: 'peer-offline' },
      pendingTargets,
      devices,
      'en',
      showToast,
      peerPreferences,
      roomDirectory
    );
    assert.equal(pendingTargets.has('peer-offline'), false);
    assert.equal(
      toasts[2]?.msg,
      translate('en', 'ws.urlSentToDevice', { device: 'Remembered Tablet' })
    );
  });

  it('validates target device and normalizes URLs in prepareOutboundUrlHandoff', () => {
    assert.deepEqual(urlHandoffMod.prepareOutboundUrlHandoff('  ', 'https://example.com'), {
      ok: false,
      errorKey: 'ws.urlErrorInvalidTarget',
    });
    assert.deepEqual(urlHandoffMod.prepareOutboundUrlHandoff('peer-1', 'javascript:alert(1)'), {
      ok: false,
      errorKey: 'ws.urlErrorInvalidUrl',
    });
    assert.deepEqual(urlHandoffMod.prepareOutboundUrlHandoff('peer-1', 'example.com/path'), {
      ok: true,
      targetDeviceId: 'peer-1',
      url: 'https://example.com/path',
    });
  });
});
