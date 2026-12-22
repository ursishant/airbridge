import assert from 'node:assert/strict';
import path from 'node:path';
import { afterEach, before, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';
import { SUPPORTED_LOCALES, loadLocaleCatalog } from '../src/i18n/locale.ts';
import {
  DEFAULT_JOIN_TICKET_TTL_MS,
  MAX_RECENT_MANUAL_HOSTS,
  RECENT_MANUAL_HOSTS_STORAGE_KEY,
  TICKET_AUTO_REFRESH_LEAD_MS,
  appendJoinTicket,
  buildPairingBaseUrl,
  computeAutoRefreshDelayMs,
  computeRemainingSeconds,
  deriveIpv4Shorthand,
  derivePairingTicketStatus,
  extractLocalIpv4Subnets,
  formatNetworkIpOptionLabel,
  formatPairingQrLabel,
  formatRecentHostLabel,
  formatTicketCountdown,
  isValidIpv4,
  loadRecentManualHosts,
  mintJoinTicket,
  parseManualConnectInput,
  probeManualConnectCandidates,
  resolveActiveIp,
  resolveDefaultAddressMode,
  resolvePairingUrl,
  saveRecentManualHost,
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

describe('pairing utilities', () => {
  const sampleServerInfo: PairingServerInfo = {
    primaryIp: '192.168.1.42',
    allIps: [
      { interface: 'en0', address: '192.168.1.42', isWifi: true },
      { interface: 'bridge100', address: '172.20.10.1', isWifi: false, isHotspot: true },
      { interface: 'en7', address: '10.0.0.15', isWifi: false, isEthernet: true },
      { interface: 'utun3', address: '10.8.0.2', isWifi: false },
    ],
    port: 5050,
    httpsPort: 5443,
  };

  describe('resolveActiveIp', () => {
    it('returns selectedIp when present in serverInfo.allIps', () => {
      assert.equal(resolveActiveIp(sampleServerInfo, '172.20.10.1'), '172.20.10.1');
    });

    it('falls back to primaryIp when selectedIp is empty or not in allIps', () => {
      assert.equal(resolveActiveIp(sampleServerInfo, ''), '192.168.1.42');
      assert.equal(resolveActiveIp(sampleServerInfo, '192.168.99.99'), '192.168.1.42');
      assert.equal(resolveActiveIp(sampleServerInfo), '192.168.1.42');
    });

    it('returns empty string when serverInfo is null or undefined', () => {
      assert.equal(resolveActiveIp(null, '192.168.1.42'), '');
      assert.equal(resolveActiveIp(undefined), '');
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

    it('builds HTTP and HTTPS URLs from serverInfo and selectedIp', () => {
      assert.equal(buildPairingBaseUrl(sampleServerInfo), 'http://192.168.1.42:5050');
      assert.equal(
        buildPairingBaseUrl(sampleServerInfo, { selectedIp: '10.0.0.15', protocol: 'http' }),
        'http://10.0.0.15:5050'
      );
      assert.equal(
        buildPairingBaseUrl(sampleServerInfo, { selectedIp: '172.20.10.1', protocol: 'https' }),
        'https://172.20.10.1:5443'
      );
    });

    it('falls back to HTTP when protocol is https but httpsPort is absent', () => {
      const httpOnlyInfo: PairingServerInfo = {
        ...sampleServerInfo,
        httpsPort: null,
      };
      assert.equal(
        buildPairingBaseUrl(httpOnlyInfo, { protocol: 'https' }),
        'http://192.168.1.42:5050'
      );
    });

    it('defaults to mdns when mdnsActive is true and allows explicit switching to ip', () => {
      const mdnsInfo: PairingServerInfo = {
        ...sampleServerInfo,
        localHostname: 'macbook-pro.local',
        mdnsUrl: 'http://macbook-pro.local:5050',
        mdnsHttpsUrl: 'https://macbook-pro.local:5443',
        mdnsActive: true,
      };

      assert.equal(resolveDefaultAddressMode(mdnsInfo), 'mdns');
      assert.equal(resolveDefaultAddressMode({ ...mdnsInfo, mdnsActive: false }), 'ip');
      assert.equal(resolveDefaultAddressMode(sampleServerInfo), 'ip');

      assert.equal(buildPairingBaseUrl(mdnsInfo), 'http://macbook-pro.local:5050');
      assert.equal(
        buildPairingBaseUrl(mdnsInfo, { protocol: 'https' }),
        'https://macbook-pro.local:5443'
      );
      assert.equal(
        buildPairingBaseUrl(mdnsInfo, { addressMode: 'ip', protocol: 'http' }),
        'http://192.168.1.42:5050'
      );
      assert.equal(
        buildPairingBaseUrl(mdnsInfo, { addressMode: 'ip', selectedIp: '10.0.0.15', protocol: 'https' }),
        'https://10.0.0.15:5443'
      );

      // Falls back to IP when mdnsActive is false
      const inactiveMdnsInfo: PairingServerInfo = { ...mdnsInfo, mdnsActive: false };
      assert.equal(buildPairingBaseUrl(inactiveMdnsInfo), 'http://192.168.1.42:5050');

      // Builds .local URL from localHostname even if mdnsUrl/mdnsHttpsUrl are omitted
      const hostOnlyMdns: PairingServerInfo = {
        ...sampleServerInfo,
        localHostname: 'studio.local',
        mdnsActive: true,
      };
      assert.equal(buildPairingBaseUrl(hostOnlyMdns), 'http://studio.local:5050');
      assert.equal(buildPairingBaseUrl(hostOnlyMdns, { protocol: 'https' }), 'https://studio.local:5443');
    });

    it('falls back to fallbackOrigin, window origin, or empty string when serverInfo is unavailable', () => {
      assert.equal(
        buildPairingBaseUrl(null, { fallbackOrigin: 'http://127.0.0.1:5050' }),
        'http://127.0.0.1:5050'
      );

      delete (globalThis as Record<string, unknown>).window;
      assert.equal(buildPairingBaseUrl(null), '');

      Object.defineProperty(globalThis, 'window', {
        value: { location: { protocol: 'http:', origin: 'http://localhost:5050' } },
        configurable: true,
        writable: true,
      });
      assert.equal(buildPairingBaseUrl(null), 'http://localhost:5050');
    });
  });

  describe('appendJoinTicket', () => {
    it('appends URL-encoded ?ticket= query parameter and normalizes trailing slashes', () => {
      assert.equal(
        appendJoinTicket('http://192.168.1.42:5050', 'tkt+a/b=c&d 1'),
        'http://192.168.1.42:5050/?ticket=tkt%2Ba%2Fb%3Dc%26d%201'
      );
      assert.equal(
        appendJoinTicket('https://192.168.1.42:5443/', 'simple_ticket'),
        'https://192.168.1.42:5443/?ticket=simple_ticket'
      );
    });

    it('returns baseUrl unchanged when ticket or baseUrl is missing', () => {
      assert.equal(appendJoinTicket('http://192.168.1.42:5050', ''), 'http://192.168.1.42:5050');
      assert.equal(appendJoinTicket('http://192.168.1.42:5050', null), 'http://192.168.1.42:5050');
      assert.equal(appendJoinTicket('http://192.168.1.42:5050'), 'http://192.168.1.42:5050');
      assert.equal(appendJoinTicket('', 'simple_ticket'), '');
    });
  });

  describe('formatPairingQrLabel', () => {
    before(async () => {
      await Promise.all(SUPPORTED_LOCALES.map((locale) => loadLocaleCatalog(locale)));
    });

    it('formats accessible label with or without a URL', () => {
      assert.equal(
        formatPairingQrLabel('http://192.168.1.42:5050/?ticket=abc'),
        'QR code to connect to AirBridge at http://192.168.1.42:5050/?ticket=abc'
      );
      assert.equal(formatPairingQrLabel(''), 'QR code to connect to AirBridge');
      assert.equal(formatPairingQrLabel(), 'QR code to connect to AirBridge');
    });

    it('localizes accessible QR labels across all 8 locales', () => {
      const sampleUrl = 'http://192.168.1.42:5050/?ticket=abc';
      const enWithUrl = formatPairingQrLabel(sampleUrl, 'en');
      const enWithoutUrl = formatPairingQrLabel('', 'en');

      for (const locale of SUPPORTED_LOCALES) {
        const withUrl = formatPairingQrLabel(sampleUrl, locale);
        const withoutUrl = formatPairingQrLabel('', locale);

        assert.ok(withUrl.includes(sampleUrl), `${locale}: QR label must include URL`);
        assert.ok(withoutUrl.trim().length > 0, `${locale}: fallback QR label must be non-empty`);
        if (locale !== 'en') {
          assert.notEqual(withUrl, enWithUrl, `${locale}: QR label with URL should be localized`);
          assert.notEqual(withoutUrl, enWithoutUrl, `${locale}: fallback QR label should be localized`);
        }
      }
    });
  });

  describe('formatNetworkIpOptionLabel', () => {
    it('formats Hotspot, Wi-Fi, USB/LAN, and untyped interface options cleanly', () => {
      assert.equal(
        formatNetworkIpOptionLabel({ interface: 'bridge100', address: '172.20.10.1', isWifi: true, isHotspot: true }),
        '172.20.10.1 (bridge100) Hotspot'
      );
      assert.equal(
        formatNetworkIpOptionLabel({ interface: 'en0', address: '192.168.1.42', isWifi: true, isEthernet: true }),
        '192.168.1.42 (en0) Wi-Fi'
      );
      assert.equal(
        formatNetworkIpOptionLabel({ interface: 'en7', address: '10.0.0.15', isWifi: false, isEthernet: true }),
        '10.0.0.15 (en7) USB/LAN'
      );
      assert.equal(
        formatNetworkIpOptionLabel({ interface: 'utun3', address: '10.8.0.2', isWifi: false }),
        '10.8.0.2 (utun3)'
      );
    });
  });

  describe('mintJoinTicket', () => {
    const originalFetch = globalThis.fetch;
    const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
    const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    const originalSessionStorage = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');

    beforeEach(() => {
      const ls = createMemoryStorage();
      const ss = createMemoryStorage();
      ls.setItem('airbridge_device_id', 'dev_pair_test');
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
    });

    afterEach(() => {
      globalThis.fetch = originalFetch;
      if (originalWindow) {
        Object.defineProperty(globalThis, 'window', originalWindow);
      } else {
        delete (globalThis as Record<string, unknown>).window;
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

    it('posts to /api/office/join-ticket with auth headers and signal and preserves expiresInMs', async () => {
      let capturedUrl = '';
      let capturedInit: RequestInit | undefined;
      const controller = new AbortController();
      const fixedNow = 1_700_000_000_000;

      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        capturedUrl = String(input);
        capturedInit = init;
        return new Response(JSON.stringify({ success: true, ticket: 'ticket_xyz_123', expiresInMs: 180_000 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof fetch;

      const result = await mintJoinTicket(controller.signal, fixedNow);

      assert.deepEqual(result, {
        ok: true,
        ticket: 'ticket_xyz_123',
        expiresInMs: 180_000,
        expiresAt: fixedNow + 180_000,
      });
      assert.equal(capturedUrl, 'http://localhost:5050/api/office/join-ticket');
      assert.equal(capturedInit?.method, 'POST');
      assert.equal(capturedInit?.signal, controller.signal);
      const headers = capturedInit?.headers as Record<string, string>;
      assert.equal(headers['Content-Type'], 'application/json');
      assert.equal(headers['x-airbridge-device-id'], 'dev_pair_test');
    });

    it('falls back to default 5-minute TTL when expiresInMs is omitted or invalid', async () => {
      const fixedNow = 1_700_000_000_000;
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ ticket: 'ticket_no_ttl' }), { status: 200 })) as typeof fetch;

      const result = await mintJoinTicket(undefined, fixedNow);
      assert.deepEqual(result, {
        ok: true,
        ticket: 'ticket_no_ttl',
        expiresInMs: DEFAULT_JOIN_TICKET_TTL_MS,
        expiresAt: fixedNow + DEFAULT_JOIN_TICKET_TTL_MS,
      });
    });

    it('returns failure result for non-string ticket payloads or malformed JSON', async () => {
      for (const payload of [{ ticket: 12345 }, { ticket: true }, { ticket: null }, { ticket: '' }, { ticket: {} }, {}]) {
        globalThis.fetch = (async () =>
          new Response(JSON.stringify(payload), { status: 200 })) as typeof fetch;
        const result = await mintJoinTicket();
        assert.equal(result.ok, false);
        assert.equal(result.ticket, '');
        assert.equal(result.expiresAt, null);
        assert.ok(result.error.length > 0);
      }

      globalThis.fetch = (async () => new Response('not json', { status: 200 })) as typeof fetch;
      const malformed = await mintJoinTicket();
      assert.equal(malformed.ok, false);
      assert.equal(malformed.ticket, '');
      assert.equal(malformed.expiresAt, null);
    });

    it('returns failure result on non-OK HTTP responses, network errors, and aborts', async () => {
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ error: 'Host only', ticket: 'should_ignore' }), { status: 403 })) as typeof fetch;
      const forbidden = await mintJoinTicket();
      assert.equal(forbidden.ok, false);
      assert.equal(forbidden.ticket, '');
      assert.equal(forbidden.error, 'Host only');

      globalThis.fetch = (async () => {
        throw new Error('Network unreachable');
      }) as typeof fetch;
      const networkErr = await mintJoinTicket();
      assert.equal(networkErr.ok, false);
      assert.equal(networkErr.ticket, '');
      assert.equal(networkErr.error, 'Network unreachable');

      const controller = new AbortController();
      controller.abort();
      globalThis.fetch = (async () => {
        const err = new Error('The operation was aborted');
        err.name = 'AbortError';
        throw err;
      }) as typeof fetch;
      const aborted = await mintJoinTicket(controller.signal);
      assert.equal(aborted.ok, false);
      assert.equal(aborted.aborted, true);
    });
  });

  describe('ticket countdown, status, auto-refresh, and URL resolution', () => {
    it('formats countdowns in M:SS format', () => {
      assert.equal(formatTicketCountdown(300), '5:00');
      assert.equal(formatTicketCountdown(272), '4:32');
      assert.equal(formatTicketCountdown(65), '1:05');
      assert.equal(formatTicketCountdown(5), '0:05');
      assert.equal(formatTicketCountdown(0), '0:00');
      assert.equal(formatTicketCountdown(-10), '0:00');
    });

    it('computes remaining seconds and auto-refresh delay accurately', () => {
      const now = 1_700_000_000_000;
      const expiresAt = now + 300_000;
      assert.equal(computeRemainingSeconds(expiresAt, now), 300);
      assert.equal(computeRemainingSeconds(expiresAt, now + 299_100), 1);
      assert.equal(computeRemainingSeconds(expiresAt, now + 300_000), 0);
      assert.equal(computeRemainingSeconds(null, now), 0);

      assert.equal(
        computeAutoRefreshDelayMs(expiresAt, now, TICKET_AUTO_REFRESH_LEAD_MS, 300_000),
        270_000
      );
      assert.equal(
        computeAutoRefreshDelayMs(expiresAt, now + 280_000, TICKET_AUTO_REFRESH_LEAD_MS, 300_000),
        0
      );
      assert.equal(
        computeAutoRefreshDelayMs(now + 10_000, now, TICKET_AUTO_REFRESH_LEAD_MS, 10_000),
        5_000
      );
      assert.equal(computeAutoRefreshDelayMs(null, now), null);
    });

    it('derives pairing ticket statuses across lifecycle states', () => {
      assert.equal(
        derivePairingTicketStatus({
          enabled: false,
          loading: false,
          ticket: '',
          expiresAt: null,
          remainingSeconds: 0,
          error: null,
        }),
        'idle'
      );
      assert.equal(
        derivePairingTicketStatus({
          enabled: true,
          loading: true,
          ticket: '',
          expiresAt: null,
          remainingSeconds: 0,
          error: null,
        }),
        'loading'
      );
      assert.equal(
        derivePairingTicketStatus({
          enabled: true,
          loading: false,
          ticket: 'tkt_1',
          expiresAt: 1000,
          remainingSeconds: 120,
          error: null,
        }),
        'ready'
      );
      assert.equal(
        derivePairingTicketStatus({
          enabled: true,
          loading: false,
          ticket: 'tkt_1',
          expiresAt: 1000,
          remainingSeconds: 25,
          error: null,
        }),
        'expiring'
      );
      assert.equal(
        derivePairingTicketStatus({
          enabled: true,
          loading: false,
          ticket: 'tkt_1',
          expiresAt: 1000,
          remainingSeconds: 0,
          error: null,
        }),
        'expired'
      );
      assert.equal(
        derivePairingTicketStatus({
          enabled: true,
          loading: false,
          ticket: '',
          expiresAt: null,
          remainingSeconds: 0,
          error: 'HTTP 500',
        }),
        'error'
      );
    });

    it('blocks bare baseUrl when requiresTicket is true and no ticket is available', () => {
      assert.equal(
        resolvePairingUrl('http://192.168.1.42:5050', { requiresTicket: true, ticket: '' }),
        ''
      );
      assert.equal(
        resolvePairingUrl('http://192.168.1.42:5050', { requiresTicket: true, ticket: '   ' }),
        ''
      );
      assert.equal(
        resolvePairingUrl('http://192.168.1.42:5050', { requiresTicket: true, ticket: 'abc_123' }),
        'http://192.168.1.42:5050/?ticket=abc_123'
      );
      assert.equal(
        resolvePairingUrl('http://192.168.1.42:5050', { requiresTicket: false, ticket: '' }),
        'http://192.168.1.42:5050'
      );
    });
  });

  describe('# IP shorthand, subnet expansion, and manual connect parsing', () => {
    it('derives #last-octet shorthand only for valid IPv4 addresses', () => {
      assert.equal(isValidIpv4('192.168.1.42'), true);
      assert.equal(isValidIpv4('0.0.0.0'), true);
      assert.equal(isValidIpv4('255.255.255.255'), true);
      assert.equal(isValidIpv4('192.168.1.256'), false);
      assert.equal(isValidIpv4('::1'), false);

      assert.equal(deriveIpv4Shorthand('192.168.1.42'), '#42');
      assert.equal(deriveIpv4Shorthand('10.0.0.0'), '#0');
      assert.equal(deriveIpv4Shorthand('172.20.10.255'), '#255');
      assert.equal(deriveIpv4Shorthand('fe80::1'), null);
      assert.equal(deriveIpv4Shorthand('192.168.1.300'), null);
      assert.equal(deriveIpv4Shorthand(''), null);
      assert.equal(deriveIpv4Shorthand(null), null);
    });

    it('extracts deduplicated local IPv4 subnet prefixes prioritizing active and non-virtual adapters', () => {
      const multiSubnetInfo: PairingServerInfo = {
        primaryIp: '192.168.1.42',
        port: 5050,
        httpsPort: 5443,
        allIps: [
          { interface: 'docker0', address: '172.17.0.1', isWifi: false, isVirtual: true },
          { interface: 'en0', address: '192.168.1.42', isWifi: true },
          { interface: 'en1', address: '192.168.1.99', isWifi: true },
          { interface: 'en7', address: '10.0.0.15', isWifi: false, isEthernet: true },
          { interface: 'utun3', address: '10.8.0.2', isWifi: false, isVpn: true },
        ],
      };

      assert.deepEqual(extractLocalIpv4Subnets(multiSubnetInfo, '10.0.0.15'), [
        '10.0.0',
        '192.168.1',
        '172.17.0',
        '10.8.0',
      ]);

      assert.deepEqual(extractLocalIpv4Subnets(null, undefined, 'http://192.168.50.10:5050'), [
        '192.168.50',
      ]);
      assert.deepEqual(extractLocalIpv4Subnets(null, undefined, 'http://localhost:5050'), []);
    });

    it('expands valid # last-octet shorthand across local subnet prefixes with protocol and port', () => {
      const httpParsed = parseManualConnectInput('#42', {
        serverInfo: sampleServerInfo,
        activeIp: '192.168.1.42',
        useHttps: false,
      });
      assert.deepEqual(httpParsed, {
        ok: true,
        mode: 'shorthand',
        octet: 42,
        candidates: [
          'http://192.168.1.42:5050',
          'http://172.20.10.42:5050',
          'http://10.0.0.42:5050',
          'http://10.8.0.42:5050',
        ],
      });

      const httpsParsed = parseManualConnectInput('#0', {
        serverInfo: sampleServerInfo,
        activeIp: '192.168.1.42',
        useHttps: true,
      });
      assert.equal(httpsParsed.ok, true);
      if (httpsParsed.ok) {
        assert.equal(httpsParsed.mode, 'shorthand');
        assert.equal(httpsParsed.candidates[0], 'https://192.168.1.0:5443');
      }

      const explicitPort = parseManualConnectInput('#255:6060', {
        serverInfo: sampleServerInfo,
        activeIp: '192.168.1.42',
      });
      assert.equal(explicitPort.ok, true);
      if (explicitPort.ok) {
        assert.equal(explicitPort.candidates[0], 'http://192.168.1.255:6060');
      }
    });

    it('rejects out-of-range # octets, missing subnets, and unsafe or malformed addresses', () => {
      assert.deepEqual(parseManualConnectInput('   ', { serverInfo: sampleServerInfo }), {
        ok: false,
        errorCode: 'empty',
      });

      for (const bad of ['#', '#256', '#999', '#-1', '#abc', '#12.34']) {
        assert.deepEqual(parseManualConnectInput(bad, { serverInfo: sampleServerInfo }), {
          ok: false,
          errorCode: 'invalidOctet',
        });
      }

      assert.deepEqual(
        parseManualConnectInput('#42', { serverInfo: null, currentOrigin: 'http://localhost:5050' }),
        {
          ok: false,
          errorCode: 'noSubnet',
        }
      );

      for (const badAddr of [
        'javascript:alert(1)',
        'ftp://192.168.1.42',
        '192.168.1.999',
        '192.168.1.42:99999',
        'http://192.168.1.300:5050',
        'bad host',
      ]) {
        assert.deepEqual(parseManualConnectInput(badAddr, { serverInfo: sampleServerInfo }), {
          ok: false,
          errorCode: 'invalidAddress',
        });
      }
    });

    it('parses direct IPv4, hostname, and http(s) URL inputs cleanly', () => {
      assert.deepEqual(parseManualConnectInput('192.168.1.18', { serverInfo: sampleServerInfo }), {
        ok: true,
        mode: 'direct',
        candidates: ['http://192.168.1.18:5050'],
      });
      assert.deepEqual(
        parseManualConnectInput('studio-mac.local:5443', {
          serverInfo: sampleServerInfo,
          useHttps: true,
        }),
        {
          ok: true,
          mode: 'direct',
          candidates: ['https://studio-mac.local:5443'],
        }
      );
      assert.deepEqual(
        parseManualConnectInput('https://192.168.1.18:5443/some/path', {
          serverInfo: sampleServerInfo,
        }),
        {
          ok: true,
          mode: 'direct',
          candidates: ['https://192.168.1.18:5443'],
        }
      );
    });

    it('probes multi-subnet candidates and falls back to primary candidate when all fail', async () => {
      assert.equal(await probeManualConnectCandidates(['http://192.168.1.42:5050']), 'http://192.168.1.42:5050');
      assert.equal(await probeManualConnectCandidates([]), null);

      const winner = await probeManualConnectCandidates(
        ['http://192.168.1.42:5050', 'http://10.0.0.42:5050'],
        {
          timeoutMs: 200,
          fetchImpl: (async (input: RequestInfo | URL) => {
            const url = String(input);
            if (url.startsWith('http://10.0.0.42:5050')) {
              return new Response(JSON.stringify({ ok: true }), { status: 200 });
            }
            throw new Error('ECONNREFUSED');
          }) as typeof fetch,
        }
      );
      assert.equal(winner, 'http://10.0.0.42:5050');

      const fallback = await probeManualConnectCandidates(
        ['http://192.168.1.42:5050', 'http://10.0.0.42:5050'],
        {
          timeoutMs: 200,
          fetchImpl: (async () => {
            throw new Error('ECONNREFUSED');
          }) as typeof fetch,
        }
      );
      assert.equal(fallback, 'http://192.168.1.42:5050');
    });
  });

  describe('recent manual host persistence', () => {
    it('stores up to 5 deduplicated origins with timestamps only and no PII', () => {
      const storage = createMemoryStorage();
      assert.deepEqual(loadRecentManualHosts(storage), []);

      for (let i = 1; i <= 7; i++) {
        saveRecentManualHost(`http://192.168.1.${i}:5050/extra`, 1000 + i, storage);
      }

      const loaded = loadRecentManualHosts(storage);
      assert.equal(loaded.length, MAX_RECENT_MANUAL_HOSTS);
      assert.deepEqual(
        loaded.map((entry) => entry.origin),
        [
          'http://192.168.1.7:5050',
          'http://192.168.1.6:5050',
          'http://192.168.1.5:5050',
          'http://192.168.1.4:5050',
          'http://192.168.1.3:5050',
        ]
      );

      // Re-saving an existing origin promotes it to the front without duplicating
      saveRecentManualHost('http://192.168.1.4:5050', 9999, storage);
      const promoted = loadRecentManualHosts(storage);
      assert.equal(promoted.length, MAX_RECENT_MANUAL_HOSTS);
      assert.equal(promoted[0].origin, 'http://192.168.1.4:5050');
      assert.equal(promoted[0].lastUsedAt, 9999);

      // Verify raw JSON only contains origin and lastUsedAt (no PII)
      const raw = JSON.parse(storage.getItem(RECENT_MANUAL_HOSTS_STORAGE_KEY) || '[]');
      for (const item of raw) {
        assert.deepEqual(Object.keys(item).sort(), ['lastUsedAt', 'origin']);
      }

      assert.equal(formatRecentHostLabel('http://192.168.1.42:5050'), '192.168.1.42:5050 · #42');
      assert.equal(formatRecentHostLabel('https://studio.local:5443'), 'studio.local:5443');
    });

    it('recovers gracefully from malformed storage payloads and non-http origins', () => {
      const storage = createMemoryStorage();
      storage.setItem(RECENT_MANUAL_HOSTS_STORAGE_KEY, '{not-json');
      assert.deepEqual(loadRecentManualHosts(storage), []);

      storage.setItem(
        RECENT_MANUAL_HOSTS_STORAGE_KEY,
        JSON.stringify([
          { origin: 'javascript:alert(1)', lastUsedAt: 10 },
          { origin: 'https://192.168.1.20:5443', lastUsedAt: 20 },
          null,
        ])
      );
      assert.deepEqual(loadRecentManualHosts(storage), [
        { origin: 'https://192.168.1.20:5443', lastUsedAt: 20 },
      ]);
    });
  });

  describe('FirstRunPairingStage recovery callbacks and HTTPS/TLS rendering', () => {
    it('renders HTTPS toggle, # shorthand badge, manual connect, and wires recovery callbacks without dismissing stage', async () => {
      await loadLocaleCatalog('en');
      const testDir = path.dirname(fileURLToPath(import.meta.url));
      const frontendRoot = path.resolve(testDir, '..');
      const vite = await createServer({
        root: frontendRoot,
        logLevel: 'silent',
        server: { middlewareMode: true, hmr: false },
        appType: 'custom',
      });

      try {
        const [{ FirstRunPairingStage }, { PairingRecoveryStrip }, { I18nProvider }, { loadLocaleCatalog: loadSsrLocale }] =
          await Promise.all([
            vite.ssrLoadModule('/src/components/FirstRunPairingStage.tsx'),
            vite.ssrLoadModule('/src/components/PairingControls.tsx'),
            vite.ssrLoadModule('/src/i18n/index.ts'),
            vite.ssrLoadModule('/src/i18n/locale.ts'),
          ]);
        await loadSsrLocale('en');

        let diagnosticsCalls = 0;
        const onTheGoTabs: string[] = [];
        let skipCalls = 0;

        const html = renderToStaticMarkup(
          React.createElement(
            I18nProvider,
            null,
            React.createElement(FirstRunPairingStage, {
              serverInfo: {
                primaryIp: '192.168.1.42',
                allIps: [{ interface: 'en0', address: '192.168.1.42', isWifi: true }],
                port: 5050,
                httpsPort: 5443,
                tlsFingerprint: 'A4:9F:2C:11:22:33:81',
                isHost: true,
              },
              onSkipToDropzone: () => {
                skipCalls += 1;
              },
              onOpenDiagnostics: () => {
                diagnosticsCalls += 1;
              },
              onOpenOnTheGo: (tab: string) => {
                onTheGoTabs.push(tab);
              },
            })
          )
        );

        assert.ok(html.includes('HTTPS (PWA)'), 'FirstRunPairingStage must render PairingProtocolToggle');
        assert.ok(html.includes('#42'), 'FirstRunPairingStage must display host #42 shorthand badge');
        assert.ok(html.includes('Connect manually'), 'FirstRunPairingStage must render ManualConnectPanel');
        assert.ok(html.includes('Run Diagnostics'), 'FirstRunPairingStage must render Run Diagnostics trigger');
        assert.ok(html.includes('Hotspot Mode'), 'FirstRunPairingStage must render Hotspot Mode trigger');
        assert.ok(html.includes('USB Cable'), 'FirstRunPairingStage must render USB Cable trigger');

        const buttonHandlers: Array<() => void> = [];
        const collectButtons = (node: unknown) => {
          if (!node || typeof node !== 'object') return;
          if (Array.isArray(node)) {
            node.forEach(collectButtons);
            return;
          }
          const el = node as { type?: unknown; props?: { onClick?: () => void; children?: unknown } };
          if (el.type === 'button' && typeof el.props?.onClick === 'function') {
            buttonHandlers.push(el.props.onClick);
          }
          if (el.props?.children) {
            collectButtons(el.props.children);
          }
        };

        const RecoveryHarness: React.FC = () => {
          const rendered = PairingRecoveryStrip({
            onOpenDiagnostics: () => {
              diagnosticsCalls += 1;
            },
            onOpenOnTheGo: (tab: string) => {
              onTheGoTabs.push(tab);
            },
            variant: 'stage',
          });
          collectButtons(rendered);
          return rendered;
        };

        renderToStaticMarkup(
          React.createElement(I18nProvider, null, React.createElement(RecoveryHarness))
        );

        assert.equal(buttonHandlers.length, 3, 'PairingRecoveryStrip must expose 3 recovery buttons');
        for (const click of buttonHandlers) {
          click();
        }
        assert.equal(diagnosticsCalls, 1);
        assert.deepEqual(onTheGoTabs, ['hotspot', 'usb']);
        assert.equal(skipCalls, 0);
      } finally {
        await vite.close();
      }
    });
  });
});
