import assert from 'node:assert/strict';
import test, { before } from 'node:test';
import { loadLocaleCatalog } from '../src/i18n/locale.ts';
import {
  enqueuePendingUrlHandoff,
  handleIncomingOpenUrlRequest,
  handleOpenUrlError,
  handleOpenUrlSent,
  prepareOutboundUrlHandoff,
  rejectAllPendingUrlHandoffs,
  type PendingUrlHandoffQueueMap,
} from '../src/utils/urlHandoff.ts';
import type { ConnectedDevice, RoomDirectoryEntry, ShowToastOptions } from '../src/hooks/useWebSocket.ts';
import type { PeerPreference } from '../src/utils/peerPreferences.ts';

before(async () => {
  await loadLocaleCatalog('en');
});

interface CapturedToast {
  message: string;
  type: 'info' | 'success' | 'error' | 'warning' | undefined;
  options?: ShowToastOptions;
}

function makeDevice(overrides: Partial<ConnectedDevice> & { id: string; name: string }): ConnectedDevice {
  return {
    os: 'Android',
    ip: '192.168.1.20',
    connectedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function makePref(deviceId: string, nickname: string | null, lastKnownName = 'Pixel 9'): PeerPreference {
  return {
    deviceId,
    isFavorite: false,
    nickname,
    lastKnownName,
    lastKnownOs: 'Android',
    pinnedAt: null,
    lastSeenAt: 1_700_000_000_000,
  };
}

test('pending URL handoff queue resolves FIFO on open_url_sent and open_url_error', async () => {
  const queue: PendingUrlHandoffQueueMap = new Map();
  const toasts: CapturedToast[] = [];
  const showToast = (
    message: string,
    type?: 'info' | 'success' | 'error' | 'warning',
    options?: ShowToastOptions
  ) => {
    toasts.push({ message, type, options });
  };

  const first = enqueuePendingUrlHandoff(queue, 'peer-1', 'Work Phone', 5000);
  const second = enqueuePendingUrlHandoff(queue, 'peer-1', 'Work Phone', 5000);

  handleOpenUrlSent(
    { targetDeviceId: 'peer-1' },
    queue,
    [makeDevice({ id: 'peer-1', name: 'Pixel 9' })],
    'en',
    showToast,
    {
      peerPreferences: { 'peer-1': makePref('peer-1', 'My Pixel') },
    }
  );

  assert.equal(await first.promise, true);
  assert.equal(queue.get('peer-1')?.length, 1);
  assert.equal(toasts[0]?.type, 'success');
  assert.equal(toasts[0]?.message, 'Link sent to My Pixel');

  handleOpenUrlError({ targetDeviceId: 'peer-1', reason: 'target_offline' }, queue, 'en', showToast);
  assert.equal(await second.promise, false);
  assert.equal(queue.size, 0);
  assert.equal(toasts[1]?.type, 'error');
  assert.equal(toasts[1]?.message, 'Target device is offline');
});

test('open_url_error without targetDeviceId still settles oldest pending handoff', async () => {
  const queue: PendingUrlHandoffQueueMap = new Map();
  const toasts: CapturedToast[] = [];
  const pending = enqueuePendingUrlHandoff(queue, 'peer-2', 'iPad', 5000);

  handleOpenUrlError({ reason: 'rate_limited' }, queue, 'en', (message, type, options) => {
    toasts.push({ message, type, options });
  });

  assert.equal(await pending.promise, false);
  assert.equal(queue.size, 0);
  assert.equal(toasts[0]?.type, 'error');
});

test('rejectAllPendingUrlHandoffs clears queue and resolves all entries to false', async () => {
  const queue: PendingUrlHandoffQueueMap = new Map();
  const p1 = enqueuePendingUrlHandoff(queue, 'peer-a', 'A', 5000).promise;
  const p2 = enqueuePendingUrlHandoff(queue, 'peer-b', 'B', 5000).promise;

  rejectAllPendingUrlHandoffs(queue);

  assert.equal(queue.size, 0);
  assert.deepEqual(await Promise.all([p1, p2]), [false, false]);
});

test('enqueuePendingUrlHandoff resolves false when bounded timeout elapses', async () => {
  const queue: PendingUrlHandoffQueueMap = new Map();
  const { promise } = enqueuePendingUrlHandoff(queue, 'peer-timeout', 'Timeout Peer', 25);

  assert.equal(await promise, false);
  assert.equal(queue.size, 0);
});

test('handleIncomingOpenUrlRequest prefers local nickname over roomAlias and raw name', () => {
  const toasts: CapturedToast[] = [];
  const showToast = (
    message: string,
    type?: 'info' | 'success' | 'error' | 'warning',
    options?: ShowToastOptions
  ) => {
    toasts.push({ message, type, options });
  };

  const devices = [makeDevice({ id: 'peer-1', name: 'Raw Android', roomAlias: 'Device Room Alias' })];
  const roomDirectory: RoomDirectoryEntry[] = [
    {
      deviceId: 'peer-1',
      roomAlias: 'Directory Alias',
      isPinned: false,
      lastKnownName: 'Raw Android',
      os: 'Android',
      lastSeenAt: 1_700_000_000_000,
      isOnline: true,
    },
  ];

  handleIncomingOpenUrlRequest({
    data: {
      url: 'https://example.com/docs',
      targetDeviceId: 'me',
      fromId: 'peer-1',
      fromName: 'Raw Android',
    },
    myDeviceId: 'me',
    devices,
    roomDirectory,
    peerPreferences: { 'peer-1': makePref('peer-1', 'Local Nickname') },
    getActiveLocale: () => 'en',
    getServerInfo: () => ({ isHost: false }),
    showToast,
  });

  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].message, 'Local Nickname sent a link');

  // Without local nickname, roomAlias from roomDirectory is used over raw payload name.
  handleIncomingOpenUrlRequest({
    data: {
      url: 'https://example.com/docs',
      targetDeviceId: 'me',
      fromId: 'peer-1',
      fromName: 'Raw Android',
    },
    myDeviceId: 'me',
    devices: [makeDevice({ id: 'peer-1', name: 'Raw Android' })],
    roomDirectory,
    peerPreferences: {},
    getActiveLocale: () => 'en',
    getServerInfo: () => ({ isHost: false }),
    showToast,
  });

  assert.equal(toasts.length, 2);
  assert.equal(toasts[1].message, 'Directory Alias sent a link');
});

test('host /api/open-url failure does not call window.open and shows href + Copy fallback toast', async () => {
  const toasts: CapturedToast[] = [];
  const showToast = (
    message: string,
    type?: 'info' | 'success' | 'error' | 'warning',
    options?: ShowToastOptions
  ) => {
    toasts.push({ message, type, options });
  };

  let windowOpenCalls = 0;
  const originalWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    open: () => {
      windowOpenCalls += 1;
      return null;
    },
  };

  try {
    handleIncomingOpenUrlRequest({
      data: {
        url: 'https://example.com/fallback-path',
        targetDeviceId: 'host-1',
        fromId: 'peer-1',
        fromName: 'Phone',
      },
      myDeviceId: 'host-1',
      devices: [makeDevice({ id: 'peer-1', name: 'Phone' })],
      getActiveLocale: () => 'en',
      getServerInfo: () => ({ isHost: true, capabilities: { openUrl: true } }),
      showToast,
      requestHostActionImpl: async () => ({
        ok: false,
        status: 500,
        error: 'Failed to open URL',
      }),
    });

    assert.equal(toasts.length, 1);
    const openAction = toasts[0].options?.actions?.find((a) => a.testId === 'url-handoff-open-btn');
    assert.ok(openAction?.onClick, 'Open action should be present');

    openAction.onClick();
    // Flush promise microtasks for requestHostActionImpl().then(...)
    await new Promise((resolve) => setTimeout(resolve, 10));

    assert.equal(windowOpenCalls, 0, 'Host fallback must never call window.open asynchronously');
    assert.equal(toasts.length, 2, 'Fallback toast should be shown after host open failure');
    assert.equal(toasts[1].type, 'error');
    assert.equal(toasts[1].options?.detailTitle, 'https://example.com/fallback-path');

    const fallbackActions = toasts[1].options?.actions ?? [];
    assert.equal(fallbackActions.length, 2);
    assert.equal(fallbackActions[0].href, 'https://example.com/fallback-path');
    assert.equal(fallbackActions[0].testId, 'url-handoff-fallback-open-link');
    assert.equal(fallbackActions[1].testId, 'url-handoff-fallback-copy-btn');
    assert.equal(typeof fallbackActions[1].onClick, 'function');
  } finally {
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
  }
});

test('prepareOutboundUrlHandoff rejects unsafe schemes and normalizes valid URLs', () => {
  assert.deepEqual(prepareOutboundUrlHandoff('peer-1', 'javascript:alert(1)'), {
    ok: false,
    errorKey: 'ws.urlErrorInvalidUrl',
  });
  assert.deepEqual(prepareOutboundUrlHandoff('peer-1', 'file:///etc/passwd'), {
    ok: false,
    errorKey: 'ws.urlErrorInvalidUrl',
  });
  assert.deepEqual(prepareOutboundUrlHandoff('', 'https://example.com'), {
    ok: false,
    errorKey: 'ws.urlErrorInvalidTarget',
  });
  assert.deepEqual(prepareOutboundUrlHandoff('peer-1', 'example.com/test'), {
    ok: true,
    targetDeviceId: 'peer-1',
    url: 'https://example.com/test',
  });
});
