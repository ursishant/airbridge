import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { setHostToken } from '../src/utils/device.ts';
import {
  appendJoinTicket,
  buildPairingBaseUrl,
  formatNetworkIpOptionLabel,
  formatPairingQrLabel,
  mintJoinTicket,
  resolveActiveIp,
  type PairingServerInfo,
} from '../src/utils/pairing.ts';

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

describe('pairing pure helpers', () => {
  const sampleServerInfo: PairingServerInfo = {
    primaryIp: '192.168.1.10',
    port: 5050,
    httpsPort: 5443,
    allIps: [
      { interface: 'en0', address: '192.168.1.10', isWifi: true },
      { interface: 'bridge100', address: '172.20.10.1', isHotspot: true },
      { interface: 'en5', address: '10.0.0.2', isEthernet: true },
    ],
  };

  describe('resolveActiveIp', () => {
    it('returns selectedIp when it matches an entry in allIps', () => {
      assert.equal(resolveActiveIp(sampleServerInfo, '172.20.10.1'), '172.20.10.1');
    });

    it('falls back to primaryIp when selectedIp is empty or not in allIps', () => {
      assert.equal(resolveActiveIp(sampleServerInfo, ''), '192.168.1.10');
      assert.equal(resolveActiveIp(sampleServerInfo, undefined), '192.168.1.10');
      assert.equal(resolveActiveIp(sampleServerInfo, '192.168.99.99'), '192.168.1.10');
    });

    it('returns undefined when serverInfo is null or undefined', () => {
      assert.equal(resolveActiveIp(null, '192.168.1.10'), undefined);
      assert.equal(resolveActiveIp(undefined, '192.168.1.10'), undefined);
    });
  });

  describe('buildPairingBaseUrl', () => {
    const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');

    afterEach(() => {
      if (originalWindow) {
        Object.defineProperty(globalThis, 'window', originalWindow);
      } else {
        delete (globalThis as Record<string, unknown>).window;
      }
    });

    it('builds HTTP and HTTPS base URLs from serverInfo and selectedIp', () => {
      assert.equal(buildPairingBaseUrl(sampleServerInfo), 'http://192.168.1.10:5050');
      assert.equal(
        buildPairingBaseUrl(sampleServerInfo, { selectedIp: '172.20.10.1' }),
        'http://172.20.10.1:5050'
      );
      assert.equal(
        buildPairingBaseUrl(sampleServerInfo, { useHttps: true }),
        'https://192.168.1.10:5443'
      );
      assert.equal(
        buildPairingBaseUrl(sampleServerInfo, { selectedIp: '10.0.0.2', useHttps: true }),
        'https://10.0.0.2:5443'
      );
    });

    it('falls back to HTTP when useHttps is true but httpsPort is absent', () => {
      const httpOnlyInfo: PairingServerInfo = {
        primaryIp: '192.168.1.25',
        port: 5050,
        httpsPort: null,
      };
      assert.equal(
        buildPairingBaseUrl(httpOnlyInfo, { useHttps: true }),
        'http://192.168.1.25:5050'
      );
    });

    it('falls back to serverOrigin when window is defined and serverInfo is null', () => {
      Object.defineProperty(globalThis, 'window', {
        value: { location: { protocol: 'http:', origin: 'http://localhost:5050' } },
        configurable: true,
        writable: true,
      });
      assert.equal(buildPairingBaseUrl(null), 'http://localhost:5050');
    });

    it('returns empty string when serverInfo is null and window is undefined', () => {
      delete (globalThis as Record<string, unknown>).window;
      assert.equal(buildPairingBaseUrl(null), '');
      assert.equal(
        buildPairingBaseUrl(null, { fallbackOrigin: 'http://127.0.0.1:5050' }),
        'http://127.0.0.1:5050'
      );
    });
  });

  describe('appendJoinTicket', () => {
    it('appends an encoded ?ticket= query parameter to a base URL', () => {
      assert.equal(
        appendJoinTicket('http://192.168.1.10:5050', 'abc+123/=?&'),
        'http://192.168.1.10:5050/?ticket=abc%2B123%2F%3D%3F%26'
      );
    });

    it('avoids doubling the slash when baseUrl ends with /', () => {
      assert.equal(
        appendJoinTicket('http://192.168.1.10:5050/', 'tok_1'),
        'http://192.168.1.10:5050/?ticket=tok_1'
      );
    });

    it('returns baseUrl unchanged when ticket or baseUrl is empty', () => {
      assert.equal(appendJoinTicket('http://192.168.1.10:5050', ''), 'http://192.168.1.10:5050');
      assert.equal(appendJoinTicket('http://192.168.1.10:5050'), 'http://192.168.1.10:5050');
      assert.equal(appendJoinTicket('', 'tok_1'), '');
    });
  });

  describe('formatPairingQrLabel', () => {
    it('includes the URL when provided and falls back to a generic label when empty', () => {
      assert.equal(
        formatPairingQrLabel('http://192.168.1.10:5050/?ticket=tok_1'),
        'QR code to connect to AirBridge at http://192.168.1.10:5050/?ticket=tok_1'
      );
      assert.equal(formatPairingQrLabel(''), 'QR code to connect to AirBridge');
      assert.equal(formatPairingQrLabel(undefined), 'QR code to connect to AirBridge');
    });
  });

  describe('formatNetworkIpOptionLabel', () => {
    it('formats Hotspot, Wi-Fi, USB/LAN, and plain interfaces without trailing spaces', () => {
      assert.equal(
        formatNetworkIpOptionLabel({ interface: 'bridge100', address: '172.20.10.1', isHotspot: true, isWifi: true }),
        '172.20.10.1 (bridge100) Hotspot'
      );
      assert.equal(
        formatNetworkIpOptionLabel({ interface: 'en0', address: '192.168.1.10', isWifi: true, isEthernet: true }),
        '192.168.1.10 (en0) Wi-Fi'
      );
      assert.equal(
        formatNetworkIpOptionLabel({ interface: 'en5', address: '10.0.0.2', isEthernet: true }),
        '10.0.0.2 (en5) USB/LAN'
      );
      assert.equal(
        formatNetworkIpOptionLabel({ interface: 'utun0', address: '10.8.0.1' }),
        '10.8.0.1 (utun0)'
      );
    });
  });
});

describe('mintJoinTicket', () => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const originalFetch = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
  const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const originalSessionStorage = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');

  beforeEach(() => {
    const ls = createMemoryStorage();
    const ss = createMemoryStorage();
    ls.setItem('airbridge_device_id', 'dev_pairing_test');
    Object.defineProperty(globalThis, 'localStorage', {
      value: ls,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'sessionStorage', {
      value: ss,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'window', {
      value: { location: { protocol: 'http:', origin: 'http://localhost:5050' } },
      configurable: true,
      writable: true,
    });
    setHostToken('host_secret_123');
  });

  afterEach(() => {
    setHostToken('');
    if (originalWindow) {
      Object.defineProperty(globalThis, 'window', originalWindow);
    } else {
      delete (globalThis as Record<string, unknown>).window;
    }
    if (originalFetch) {
      Object.defineProperty(globalThis, 'fetch', originalFetch);
    } else {
      delete (globalThis as Record<string, unknown>).fetch;
    }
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
  });

  it('sends POST /api/office/join-ticket with auth headers and AbortSignal and returns the ticket', async () => {
    const controller = new AbortController();
    let capturedUrl = '';
    let capturedInit: RequestInit | undefined;

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      capturedUrl = String(input);
      capturedInit = init;
      return new Response(JSON.stringify({ ticket: 'tkt_fresh_5m' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    const ticket = await mintJoinTicket(controller.signal);

    assert.equal(ticket, 'tkt_fresh_5m');
    assert.equal(capturedUrl, 'http://localhost:5050/api/office/join-ticket');
    assert.equal(capturedInit?.method, 'POST');
    assert.equal(capturedInit?.signal, controller.signal);
    const headers = capturedInit?.headers as Record<string, string>;
    assert.equal(headers['Content-Type'], 'application/json');
    assert.equal(headers['x-airbridge-device-id'], 'dev_pairing_test');
    assert.equal(headers['x-airbridge-host-token'], 'host_secret_123');
  });

  it('returns empty string on non-OK response', async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ ticket: 'should_ignore' }), { status: 403 })) as typeof fetch;

    assert.equal(await mintJoinTicket(), '');
  });

  it('returns empty string when response ticket is missing or not a string', async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ ticket: 12345 }), { status: 200 })) as typeof fetch;
    assert.equal(await mintJoinTicket(), '');

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ ticket: true }), { status: 200 })) as typeof fetch;
    assert.equal(await mintJoinTicket(), '');

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({}), { status: 200 })) as typeof fetch;
    assert.equal(await mintJoinTicket(), '');
  });

  it('returns empty string when JSON parsing fails or fetch rejects', async () => {
    globalThis.fetch = (async () => new Response('not-json', { status: 200 })) as typeof fetch;
    assert.equal(await mintJoinTicket(), '');

    globalThis.fetch = (async () => {
      throw new DOMException('Aborted', 'AbortError');
    }) as typeof fetch;
    assert.equal(await mintJoinTicket(), '');
  });
});
