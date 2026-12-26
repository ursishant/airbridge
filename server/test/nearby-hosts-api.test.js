'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');

const { createInfoRouter } = require('../routes/info');
const {
  isPrivateLanIpv4,
  isLocalMdnsHostname,
  parseLanProbeTarget,
  probeLanAirBridgeHost,
} = require('../lib/mdnsDiscovery');

function createTestServer(routerOptions = {}) {
  const app = express();
  app.use(express.json());
  const state = {
    officeSecurity: { enabled: false },
    roomSettings: { roomName: 'Local Host Room' },
  };
  const router = createInfoRouter({
    getNetworkIps: () => ({
      primaryIp: '192.168.1.10',
      allIps: [{ interface: 'en0', address: '192.168.1.10', isWifi: true }],
    }),
    PORT: 5050,
    getHttpPort: () => 5050,
    getHttpsPort: () => 5443,
    getMdnsInfo: () => ({
      localHostname: 'local-host.local',
      active: true,
    }),
    getSanitizedHostname: () => 'local-host',
    isWindows: false,
    isMac: false,
    isLinux: true,
    getSanitizedDownloadsDir: () => '/tmp',
    getUniqueDevices: () => [],
    stateStore: { getState: () => state },
    getHostBattery: async () => null,
    ...routerOptions,
  });
  app.use('/api', router);

  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

describe('mdnsDiscovery private LAN validation & SSRF protection', () => {
  it('accepts RFC 1918 private LAN IPv4 addresses and rejects loopback, link-local, and public IPs', () => {
    assert.equal(isPrivateLanIpv4('10.0.0.1'), true);
    assert.equal(isPrivateLanIpv4('10.255.255.254'), true);
    assert.equal(isPrivateLanIpv4('172.16.0.1'), true);
    assert.equal(isPrivateLanIpv4('172.31.255.254'), true);
    assert.equal(isPrivateLanIpv4('192.168.0.1'), true);
    assert.equal(isPrivateLanIpv4('192.168.1.42'), true);

    assert.equal(isPrivateLanIpv4('127.0.0.1'), false);
    assert.equal(isPrivateLanIpv4('127.0.1.1'), false);
    assert.equal(isPrivateLanIpv4('169.254.169.254'), false);
    assert.equal(isPrivateLanIpv4('0.0.0.0'), false);
    assert.equal(isPrivateLanIpv4('172.15.255.255'), false);
    assert.equal(isPrivateLanIpv4('172.32.0.1'), false);
    assert.equal(isPrivateLanIpv4('8.8.8.8'), false);
    assert.equal(isPrivateLanIpv4('100.64.0.1'), false);
    assert.equal(isPrivateLanIpv4('::1'), false);
  });

  it('accepts valid .local hostnames and rejects localhost.local or external domains', () => {
    assert.equal(isLocalMdnsHostname('studio-mac.local'), true);
    assert.equal(isLocalMdnsHostname('Office-PC.LOCAL.'), true);
    assert.equal(isLocalMdnsHostname('localhost.local'), false);
    assert.equal(isLocalMdnsHostname('sub.localhost.local'), false);
    assert.equal(isLocalMdnsHostname('example.com'), false);
    assert.equal(isLocalMdnsHostname('localhost'), false);
    assert.equal(isLocalMdnsHostname('.local'), false);
  });

  it('parses valid LAN targets and blocks unsafe addresses, schemes, paths, and credentials', () => {
    const ipTarget = parseLanProbeTarget({ address: '192.168.1.42:5050' });
    assert.equal(ipTarget.ok, true);
    assert.equal(ipTarget.host, '192.168.1.42');
    assert.equal(ipTarget.port, 5050);
    assert.equal(ipTarget.baseUrl, 'http://192.168.1.42:5050');

    const defaultPortTarget = parseLanProbeTarget({
      address: 'studio-mac.local',
    });
    assert.equal(defaultPortTarget.ok, true);
    assert.equal(defaultPortTarget.host, 'studio-mac.local');
    assert.equal(defaultPortTarget.port, 5050);
    assert.equal(defaultPortTarget.isLocalHostname, true);

    const httpsTarget = parseLanProbeTarget({
      address: 'https://10.0.0.5:5443',
    });
    assert.equal(httpsTarget.ok, true);
    assert.equal(httpsTarget.protocol, 'https:');
    assert.equal(httpsTarget.port, 5443);

    for (const bad of [
      '127.0.0.1:5050',
      'localhost:5050',
      '169.254.169.254:80',
      '8.8.8.8:5050',
      'example.com:5050',
      'http://user:pass@192.168.1.42:5050',
      'http://192.168.1.42:5050/admin',
      'ftp://192.168.1.42:21',
      '192.168.1.42:99999',
      '',
    ]) {
      const res = parseLanProbeTarget({ address: bad });
      assert.equal(res.ok, false, `Expected "${bad}" to be rejected`);
    }
  });

  it('blocks .local hostname if DNS resolves to a non-private IP address', async () => {
    const res = await probeLanAirBridgeHost('http://spoofed.local:5050', 500, {
      lookup: (_hostname, _opts, cb) => cb(null, '127.0.0.1', 4),
    });
    assert.equal(res.status, 'blocked');
  });
});

describe('POST /api/nearby-hosts/scan & /api/nearby-hosts/probe', () => {
  it('filters out the local host, coalesces concurrent scans, and enforces cooldown', async () => {
    let nowMs = 10000;
    let discoverCalls = 0;
    let releaseScan;

    const ctx = await createTestServer({
      now: () => nowMs,
      nearbyScanCooldownMs: 3000,
      discoverHostsImpl: async () => {
        discoverCalls += 1;
        if (discoverCalls === 1) {
          await new Promise((r) => {
            releaseScan = r;
          });
        }
        return {
          hosts: [
            {
              displayName: 'local-host',
              roomName: 'Local Host Room',
              hostname: 'local-host.local',
              ip: '192.168.1.10',
              httpPort: 5050,
              httpsPort: 5443,
              baseUrl: 'http://192.168.1.10:5050',
              reachable: true,
            },
            {
              displayName: 'Studio MacBook Pro',
              roomName: 'Studio MacBook Pro',
              hostname: 'studio-mac.local',
              ip: '192.168.1.24',
              httpPort: 5050,
              httpsPort: 5443,
              baseUrl: 'http://192.168.1.24:5050',
              httpsUrl: 'https://192.168.1.24:5443',
              platform: 'darwin',
              os: 'macOS 24.0',
              reachable: true,
            },
          ],
          warning: null,
          errorCode: null,
        };
      },
    });

    try {
      // Fire 3 concurrent requests while the first scan is in flight
      const p1 = fetch(`${ctx.baseUrl}/api/nearby-hosts/scan`, {
        method: 'POST',
      });
      const p2 = fetch(`${ctx.baseUrl}/api/nearby-hosts/scan`, {
        method: 'POST',
      });
      const p3 = fetch(`${ctx.baseUrl}/api/nearby-hosts/scan`, {
        method: 'POST',
      });

      // Wait briefly so all 3 reach the route handler before releasing
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(discoverCalls, 1, 'Concurrent scans must coalesce');
      releaseScan();

      const responses = await Promise.all([p1, p2, p3]);
      for (const res of responses) {
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.equal(body.ok, true);
        assert.equal(body.hosts.length, 1);
        assert.equal(body.hosts[0].roomName, 'Studio MacBook Pro');
        assert.equal(body.hosts[0].ip, '192.168.1.24');
        assert.equal(body.hosts[0].platform, 'darwin');
      }

      // Request during cooldown returns cached result without calling discover again
      nowMs += 1000;
      const cooldownRes = await fetch(`${ctx.baseUrl}/api/nearby-hosts/scan`, {
        method: 'POST',
      });
      assert.equal(cooldownRes.status, 200);
      const cooldownBody = await cooldownRes.json();
      assert.equal(cooldownBody.cached, true);
      assert.equal(cooldownBody.cooldownRemainingMs, 2000);
      assert.equal(discoverCalls, 1);

      // Request after cooldown triggers a fresh scan
      nowMs += 2500;
      const freshRes = await fetch(`${ctx.baseUrl}/api/nearby-hosts/scan`, {
        method: 'POST',
      });
      assert.equal(freshRes.status, 200);
      const freshBody = await freshRes.json();
      assert.equal(freshBody.cached, false);
      assert.equal(discoverCalls, 2);
    } finally {
      await ctx.close();
    }
  });

  it('surfaces multicast warnings when no sibling hosts are found and enforces scan rate limit', async () => {
    const ctx = await createTestServer({
      nearbyScanCooldownMs: 0,
      nearbyScanRateLimitMax: 2,
      discoverHostsImpl: async () => ({
        hosts: [],
        warning: 'Could not join mDNS multicast group 224.0.0.251 (EPERM).',
        errorCode: 'EPERM',
      }),
    });

    try {
      const r1 = await fetch(`${ctx.baseUrl}/api/nearby-hosts/scan`, {
        method: 'POST',
      });
      assert.equal(r1.status, 200);
      const b1 = await r1.json();
      assert.deepEqual(b1.hosts, []);
      assert.match(b1.warning, /multicast/i);
      assert.equal(b1.errorCode, 'EPERM');

      const r2 = await fetch(`${ctx.baseUrl}/api/nearby-hosts/scan`, {
        method: 'POST',
      });
      assert.equal(r2.status, 200);

      const r3 = await fetch(`${ctx.baseUrl}/api/nearby-hosts/scan`, {
        method: 'POST',
      });
      assert.equal(r3.status, 429);
      const b3 = await r3.json();
      assert.equal(b3.code, 'NEARBY_SCAN_RATE_LIMITED');
    } finally {
      await ctx.close();
    }
  });

  it('validates and probes private LAN hosts and rejects non-LAN addresses', async () => {
    const probedUrls = [];
    const ctx = await createTestServer({
      probeLanHostImpl: async (url) => {
        probedUrls.push(url);
        if (url === 'http://192.168.1.42:5050') {
          return {
            status: 'ready',
            info: {
              hostname: 'office-win',
              localHostname: 'office-win.local',
              primaryIp: '192.168.1.42',
              allIps: [{ address: '192.168.1.42' }],
              port: 5050,
              httpsPort: null,
              platform: 'win32',
              os: 'Windows 11',
              officeSecurity: { enabled: false },
              roomSettings: { roomName: 'Office Windows PC' },
            },
          };
        }
        if (url === 'http://192.168.1.99:5050') {
          return { status: 'timeout' };
        }
        if (url === 'http://192.168.1.88:5050') {
          return { status: 'occupied', statusCode: 200 };
        }
        return { status: 'unreachable' };
      },
    });

    try {
      // Blocked SSRF targets never reach probeLanHostImpl
      for (const bad of [
        '127.0.0.1:5050',
        'localhost:5050',
        '169.254.169.254:80',
        '8.8.8.8:5050',
        'example.com:5050',
      ]) {
        const badRes = await fetch(`${ctx.baseUrl}/api/nearby-hosts/probe`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ address: bad }),
        });
        assert.equal(badRes.status, 400);
        const badBody = await badRes.json();
        assert.equal(badBody.ok, false);
        assert.equal(badBody.code, 'INVALID_LAN_ADDRESS');
      }
      assert.equal(probedUrls.length, 0);

      // Valid AirBridge LAN host
      const okRes = await fetch(`${ctx.baseUrl}/api/nearby-hosts/probe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ address: '192.168.1.42:5050' }),
      });
      assert.equal(okRes.status, 200);
      const okBody = await okRes.json();
      assert.equal(okBody.ok, true);
      assert.equal(okBody.host.roomName, 'Office Windows PC');
      assert.equal(okBody.host.url, 'http://192.168.1.42:5050');
      assert.equal(okBody.host.platform, 'win32');
      assert.equal(okBody.host.reachable, true);

      // Timeout -> 504
      const toRes = await fetch(`${ctx.baseUrl}/api/nearby-hosts/probe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ address: '192.168.1.99:5050' }),
      });
      assert.equal(toRes.status, 504);

      // Non-AirBridge service -> 422
      const occRes = await fetch(`${ctx.baseUrl}/api/nearby-hosts/probe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ address: '192.168.1.88:5050' }),
      });
      assert.equal(occRes.status, 422);
    } finally {
      await ctx.close();
    }
  });
});
