import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  getDeviceAuthToken,
  getDeviceId,
  getDeviceName,
  getHostToken,
  getSessionAuthToken,
  setDeviceAuthToken,
  setDeviceId,
  setDeviceName,
  setHostToken,
  setSessionAuthToken,
} from '../src/utils/device.ts';
import {
  DIRECT_AUTO_ACCEPT_STORAGE_KEY,
  LEGACY_DIRECT_TRUST_STORAGE_KEY,
} from '../src/utils/directPrefs.ts';
import {
  applyHandoffPayload,
  buildHandoffTargetUrl,
  collectHandoffPayload,
  extractAndStripHandoffCode,
  initiateProtocolSwitch,
  redeemPendingSessionHandoff,
} from '../src/utils/sessionHandoff.ts';
import { withTransferGuard } from '../src/utils/transferGuard.ts';

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

describe('sessionHandoff', () => {
  const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const originalSessionStorage = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');

  function setGlobal(name: string, value: unknown) {
    Object.defineProperty(globalThis, name, {
      value,
      configurable: true,
      writable: true,
    });
  }

  beforeEach(() => {
    setGlobal('localStorage', createMemoryStorage());
    setGlobal('sessionStorage', createMemoryStorage());
    setGlobal('window', {
      location: {
        origin: 'http://192.168.1.10:5050',
        protocol: 'http:',
        hostname: '192.168.1.10',
        pathname: '/',
        search: '',
        hash: '',
      },
      dispatchEvent: () => true,
    });
    setSessionAuthToken('');
    setDeviceAuthToken('');
    setHostToken('');
  });

  afterEach(() => {
    setSessionAuthToken('');
    setDeviceAuthToken('');
    setHostToken('');
    if (originalLocalStorage) {
      Object.defineProperty(globalThis, 'localStorage', originalLocalStorage);
    } else {
      delete (globalThis as Record<string, unknown>).localStorage;
    }
    if (originalSessionStorage) {
      Object.defineProperty(globalThis, 'sessionStorage', originalSessionStorage);
    } else {
      delete (globalThis as Record<string, unknown>).sessionStorage;
    }
    if (originalWindow) {
      Object.defineProperty(globalThis, 'window', originalWindow);
    } else {
      delete (globalThis as Record<string, unknown>).window;
    }
  });

  it('collects and restores all required session, device, and trust keys', () => {
    setSessionAuthToken('sess_tok_123');
    setDeviceAuthToken('dev_tok_456');
    setHostToken('host_tok_789');
    setDeviceId('dev_my_laptop');
    setDeviceName('My MacBook');
    localStorage.setItem(
      DIRECT_AUTO_ACCEPT_STORAGE_KEY,
      JSON.stringify([{ id: 'peer_1', label: 'iPhone', addedAt: 100 }])
    );
    localStorage.setItem(
      LEGACY_DIRECT_TRUST_STORAGE_KEY,
      JSON.stringify([{ id: 'peer_1', label: 'iPhone', addedAt: 100 }])
    );

    const payload = collectHandoffPayload();
    assert.equal(payload.sessionToken, 'sess_tok_123');
    assert.equal(payload.deviceToken, 'dev_tok_456');
    assert.equal(payload.hostToken, 'host_tok_789');
    assert.equal(payload.deviceId, 'dev_my_laptop');
    assert.equal(payload.deviceName, 'My MacBook');
    assert.ok(payload.directAutoAccept?.includes('peer_1'));
    assert.ok(payload.directTrust?.includes('peer_1'));

    // Simulate switching to a blank origin with fresh storage
    setGlobal('localStorage', createMemoryStorage());
    setGlobal('sessionStorage', createMemoryStorage());
    setSessionAuthToken('');
    setDeviceAuthToken('');
    setHostToken('');

    applyHandoffPayload(payload);

    assert.equal(getSessionAuthToken(), 'sess_tok_123');
    assert.equal(getDeviceAuthToken(), 'dev_tok_456');
    assert.equal(getHostToken(), 'host_tok_789');
    assert.equal(getDeviceId(), 'dev_my_laptop');
    assert.equal(getDeviceName(), 'My MacBook');
    assert.equal(localStorage.getItem(DIRECT_AUTO_ACCEPT_STORAGE_KEY), payload.directAutoAccept);
    assert.equal(localStorage.getItem(LEGACY_DIRECT_TRUST_STORAGE_KEY), payload.directTrust);
  });

  it('places only the opaque handoff code in the URL hash fragment and strips it immediately on load', () => {
    const target = buildHandoffTargetUrl('http://192.168.1.10:5050/?tab=files', 'opaque_code_abc');
    const parsed = new URL(target);
    assert.equal(parsed.search, '?tab=files');
    assert.equal(parsed.hash, '#ab_handoff=opaque_code_abc');

    let replacedUrl = '';
    const mockWin = {
      location: {
        pathname: '/',
        search: '?tab=files',
        hash: '#view=grid&ab_handoff=opaque_code_abc',
      } as Location,
      history: {
        replaceState(_data: unknown, _title: string, url?: string | URL | null) {
          replacedUrl = String(url ?? '');
        },
      } as History,
    };

    const extracted = extractAndStripHandoffCode(mockWin);
    assert.equal(extracted, 'opaque_code_abc');
    assert.equal(replacedUrl, '/?tab=files#view=grid');
  });

  it('redeems pending handoff from hash, strips history, and restores storage', async () => {
    let replacedUrl = '';
    const mockWin = {
      location: {
        pathname: '/',
        search: '',
        hash: '#ab_handoff=code_xyz',
      } as Location,
      history: {
        replaceState(_data: unknown, _title: string, url?: string | URL | null) {
          replacedUrl = String(url ?? '');
        },
      } as History,
    };

    let requestedBody = '';
    const mockFetch: typeof fetch = async (_input, init) => {
      requestedBody = String(init?.body ?? '');
      return new Response(
        JSON.stringify({
          payload: {
            sessionToken: 'restored_sess',
            deviceToken: 'restored_dev_tok',
            deviceId: 'dev_restored',
            deviceName: 'Restored Phone',
            directTrust: '[{"id":"peer_trusted"}]',
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const ok = await redeemPendingSessionHandoff({ fetchImpl: mockFetch, win: mockWin });
    assert.equal(ok, true);
    assert.equal(replacedUrl, '/');
    assert.equal(JSON.parse(requestedBody).code, 'code_xyz');
    assert.equal(getSessionAuthToken(), 'restored_sess');
    assert.equal(getDeviceAuthToken(), 'restored_dev_tok');
    assert.equal(getDeviceId(), 'dev_restored');
    assert.equal(getDeviceName(), 'Restored Phone');
    assert.equal(localStorage.getItem(LEGACY_DIRECT_TRUST_STORAGE_KEY), '[{"id":"peer_trusted"}]');
  });

  it('blocks protocol switch while a transfer is active and navigates with hash-only code when idle', async () => {
    setSessionAuthToken('secret_session');
    setDeviceId('dev_idle');

    // Blocked during active transfer
    await withTransferGuard(async () => {
      await assert.rejects(
        () =>
          initiateProtocolSwitch('http://192.168.1.10:5050/', {
            fetchImpl: async () => {
              throw new Error('fetch should not be called while transfer is active');
            },
          }),
        /Finish active transfers/
      );
    });

    // Succeeds when idle and never puts tokens in query string
    let navigatedTo = '';
    const handoffUrl = await initiateProtocolSwitch('http://192.168.1.10:5050/', {
      fetchImpl: async () =>
        new Response(JSON.stringify({ code: 'one_time_opaque', expiresInMs: 30000 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      navigate: (url) => {
        navigatedTo = url;
      },
    });

    assert.equal(navigatedTo, 'http://192.168.1.10:5050/#ab_handoff=one_time_opaque');
    assert.equal(handoffUrl, navigatedTo);
    assert.equal(navigatedTo.includes('secret_session'), false);
    assert.equal(new URL(navigatedTo).search, '');
  });
});
