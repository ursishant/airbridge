const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('events');
const http = require('http');
const express = require('express');

const {
  SERVICE_TYPE,
  isPrivateLanIpv4,
  parseTxtData,
  probeNearbyHost,
  createMdnsResponder,
} = require('../lib/mdnsResponder');
const { createInfoRouter } = require('../routes/info');

function createMockMdnsBus() {
  const nodes = [];
  const createNode = (opts) => {
    const emitter = new EventEmitter();
    emitter.opts = opts;
    emitter.queries = [];
    emitter.responses = [];
    emitter.destroyed = false;

    emitter.query = (packet, cb) => {
      emitter.queries.push(packet);
      for (const peer of nodes) {
        if (peer !== emitter && !peer.destroyed) {
          peer.emit('query', packet, {
            address: emitter.senderIp || '192.168.1.10',
          });
        }
      }
      if (typeof cb === 'function') cb();
    };

    emitter.respond = (packet, rinfo, cb) => {
      emitter.responses.push({ packet, rinfo });
      for (const peer of nodes) {
        if (peer !== emitter && !peer.destroyed) {
          peer.emit('response', packet, {
            address: emitter.senderIp || '192.168.1.10',
          });
        }
      }
      if (typeof cb === 'function') cb();
    };

    emitter.destroy = (cb) => {
      emitter.destroyed = true;
      if (typeof cb === 'function') cb();
    };

    nodes.push(emitter);
    return emitter;
  };
  return { createNode, nodes };
}

function listenApp(app) {
  return new Promise((resolve) => {
    const srv = http.createServer(app);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      resolve({
        server: srv,
        baseUrl: `http://127.0.0.1:${addr.port}`,
      });
    });
  });
}

describe('SSRF IP validation for nearby host probes', () => {
  it('allows only RFC 1918 private LAN IPv4 addresses', () => {
    assert.equal(isPrivateLanIpv4('10.0.0.1'), true);
    assert.equal(isPrivateLanIpv4('10.255.255.254'), true);
    assert.equal(isPrivateLanIpv4('172.16.0.5'), true);
    assert.equal(isPrivateLanIpv4('172.31.255.1'), true);
    assert.equal(isPrivateLanIpv4('192.168.0.1'), true);
    assert.equal(isPrivateLanIpv4('192.168.1.42'), true);

    // Reject loopback, cloud metadata / link-local, public, CGNAT, malformed
    assert.equal(isPrivateLanIpv4('127.0.0.1'), false);
    assert.equal(isPrivateLanIpv4('169.254.169.254'), false);
    assert.equal(isPrivateLanIpv4('169.254.1.1'), false);
    assert.equal(isPrivateLanIpv4('172.15.255.255'), false);
    assert.equal(isPrivateLanIpv4('172.32.0.1'), false);
    assert.equal(isPrivateLanIpv4('8.8.8.8'), false);
    assert.equal(isPrivateLanIpv4('1.1.1.1'), false);
    assert.equal(isPrivateLanIpv4('100.64.0.1'), false);
    assert.equal(isPrivateLanIpv4('0.0.0.0'), false);
    assert.equal(isPrivateLanIpv4('224.0.0.251'), false);
    assert.equal(isPrivateLanIpv4('::1'), false);
    assert.equal(isPrivateLanIpv4('studio-mac.local'), false);
    assert.equal(isPrivateLanIpv4(''), false);
    assert.equal(isPrivateLanIpv4(null), false);
  });

  it('refuses outbound HTTP probes for non-private IPs', async () => {
    const loopback = await probeNearbyHost('127.0.0.1', 5050);
    assert.equal(loopback.status, 'blocked');
    const metadata = await probeNearbyHost('169.254.169.254', 80);
    assert.equal(metadata.status, 'blocked');
    const publicIp = await probeNearbyHost('8.8.8.8', 80);
    assert.equal(publicIp.status, 'blocked');
  });

  it('parses TXT buffers and strings cleanly', () => {
    const parsed = parseTxtData([
      Buffer.from('path=/', 'utf8'),
      Buffer.from('http=5050', 'utf8'),
      'https=5443',
      'invalid-no-equals',
    ]);
    assert.equal(parsed.path, '/');
    assert.equal(parsed.http, '5050');
    assert.equal(parsed.https, '5443');
  });
});

describe('mDNS peer browser discovery, filtering, probing, and TTL eviction', () => {
  it('parses sibling mDNS responses, filters out self, probes metadata, and broadcasts updates', async () => {
    const { createNode, nodes } = createMockMdnsBus();
    let currentTime = 1_700_000_000_000;
    const broadcasts = [];
    const probeCalls = [];

    const responder = createMdnsResponder({
      hostname: 'My-Laptop.local',
      getDisplayName: () => 'My Laptop',
      getNetworkIps: () => ({
        primaryIp: '192.168.1.10',
        allIps: [{ address: '192.168.1.10' }],
      }),
      getHttpPort: () => 5050,
      pollIntervalMs: 0,
      browseIntervalMs: 0,
      now: () => currentTime,
      createMdns: createNode,
      probeHost: async (ip, port) => {
        probeCalls.push({ ip, port });
        return {
          status: 'ready',
          info: {
            hostname: 'Studio-MacBook',
            primaryIp: ip,
            allIps: [{ address: ip }],
            platform: 'darwin',
            httpsUrl: `https://${ip}:5443`,
            officeSecurity: { enabled: false },
            roomSettings: { roomName: 'Studio MacBook Pro' },
          },
        };
      },
      onNearbyHostsChanged: (snapshot) => {
        broadcasts.push(snapshot);
      },
    });

    assert.equal(responder.start(), true);
    const mock = nodes[0];
    mock.emit('ready');

    // Should have sent an initial PTR query on ready
    assert.equal(mock.queries.length, 1);
    assert.equal(mock.queries[0].questions[0].name, SERVICE_TYPE);
    assert.equal(mock.queries[0].questions[0].type, 'PTR');

    // Emit a response containing BOTH self and a sibling host
    mock.emit(
      'response',
      {
        answers: [
          // Self entry (must be filtered out)
          {
            name: SERVICE_TYPE,
            type: 'PTR',
            ttl: 120,
            data: `My Laptop.${SERVICE_TYPE}`,
          },
          {
            name: `My Laptop.${SERVICE_TYPE}`,
            type: 'SRV',
            ttl: 120,
            data: { port: 5050, target: 'my-laptop.local' },
          },
          {
            name: 'my-laptop.local',
            type: 'A',
            ttl: 120,
            data: '192.168.1.10',
          },
          // Sibling host
          {
            name: SERVICE_TYPE,
            type: 'PTR',
            ttl: 60,
            data: `Studio Mac.${SERVICE_TYPE}`,
          },
          {
            name: `Studio Mac.${SERVICE_TYPE}`,
            type: 'SRV',
            ttl: 60,
            data: { port: 5050, target: 'studio-mac.local' },
          },
          {
            name: `Studio Mac.${SERVICE_TYPE}`,
            type: 'TXT',
            ttl: 60,
            data: [Buffer.from('http=5050'), Buffer.from('https=5443')],
          },
          {
            name: 'studio-mac.local',
            type: 'A',
            ttl: 60,
            data: '192.168.1.42',
          },
        ],
      },
      { address: '192.168.1.42' },
    );

    // Wait for async probe to resolve
    await new Promise((r) => setImmediate(r));

    assert.equal(probeCalls.length, 1);
    assert.deepEqual(probeCalls[0], { ip: '192.168.1.42', port: 5050 });

    const status = responder.getNearbyHostsStatus();
    assert.equal(status.mdnsActive, true);
    assert.equal(status.status, 'active');
    assert.equal(status.hosts.length, 1);
    assert.equal(status.hosts[0].roomName, 'Studio MacBook Pro');
    assert.equal(status.hosts[0].platform, 'darwin');
    assert.equal(status.hosts[0].ip, '192.168.1.42');
    assert.equal(status.hosts[0].hostname, 'studio-mac.local');
    assert.equal(status.hosts[0].url, 'http://192.168.1.42:5050');
    assert.equal(status.hosts[0].httpsUrl, 'https://192.168.1.42:5443');
    assert.equal(status.hosts[0].reachable, true);
    assert.ok(broadcasts.length >= 1);

    // Advance time beyond 60s TTL -> host is evicted
    currentTime += 65_000;
    const evicted = responder.evictExpiredNearbyHosts();
    assert.equal(evicted, true);
    assert.equal(responder.getNearbyHosts().length, 0);

    await responder.stop();
  });

  it('discovers sibling across two responders and removes it on goodbye packet', async () => {
    const { createNode, nodes } = createMockMdnsBus();

    const responderA = createMdnsResponder({
      hostname: 'MacBook-A.local',
      getDisplayName: () => 'MacBook A',
      getNetworkIps: () => ({
        primaryIp: '192.168.1.21',
        allIps: [{ address: '192.168.1.21' }],
      }),
      getHttpPort: () => 5050,
      pollIntervalMs: 0,
      browseIntervalMs: 0,
      createMdns: createNode,
      probeHost: async (ip) => ({
        status: 'ready',
        info: {
          hostname: 'Windows-B',
          primaryIp: ip,
          allIps: [{ address: ip }],
          platform: 'win32',
          officeSecurity: { enabled: false },
          roomSettings: { roomName: 'Office Windows PC' },
        },
      }),
    });

    const responderB = createMdnsResponder({
      hostname: 'Windows-B.local',
      getDisplayName: () => 'Windows B',
      getNetworkIps: () => ({
        primaryIp: '192.168.1.22',
        allIps: [{ address: '192.168.1.22' }],
      }),
      getHttpPort: () => 5050,
      pollIntervalMs: 0,
      browseIntervalMs: 0,
      createMdns: createNode,
      probeHost: async (ip) => ({
        status: 'ready',
        info: {
          hostname: 'MacBook-A',
          primaryIp: ip,
          allIps: [{ address: ip }],
          platform: 'darwin',
          officeSecurity: { enabled: false },
          roomSettings: { roomName: 'MacBook Studio' },
        },
      }),
    });

    responderA.start();
    nodes[0].senderIp = '192.168.1.21';
    nodes[0].emit('ready');

    responderB.start();
    nodes[1].senderIp = '192.168.1.22';
    nodes[1].emit('ready');

    await new Promise((r) => setImmediate(r));

    const hostsSeenByA = responderA.getNearbyHosts();
    const hostsSeenByB = responderB.getNearbyHosts();

    assert.equal(hostsSeenByA.length, 1);
    assert.equal(hostsSeenByA[0].roomName, 'Office Windows PC');
    assert.equal(hostsSeenByA[0].ip, '192.168.1.22');
    assert.equal(hostsSeenByA[0].platform, 'win32');

    assert.equal(hostsSeenByB.length, 1);
    assert.equal(hostsSeenByB[0].roomName, 'MacBook Studio');
    assert.equal(hostsSeenByB[0].ip, '192.168.1.21');
    assert.equal(hostsSeenByB[0].platform, 'darwin');

    // Stopping responderB sends TTL=0 goodbye packet -> responderA evicts it immediately
    await responderB.stop();
    assert.equal(responderA.getNearbyHosts().length, 0);

    await responderA.stop();
  });

  it('rate-limits manual refresh PTR bursts to once every 3 seconds', async () => {
    const { createNode, nodes } = createMockMdnsBus();
    let currentTime = 1_700_000_000_000;

    const responder = createMdnsResponder({
      hostname: 'Host-One.local',
      getNetworkIps: () => ({ primaryIp: '192.168.1.10', allIps: [] }),
      pollIntervalMs: 0,
      browseIntervalMs: 0,
      refreshCooldownMs: 3000,
      now: () => currentTime,
      createMdns: createNode,
    });

    responder.start();
    nodes[0].emit('ready');
    const initialQueries = nodes[0].queries.length;

    const first = responder.refreshNearbyHosts();
    assert.equal(first.triggered, true);
    assert.equal(first.rateLimited, false);
    assert.equal(nodes[0].queries.length, initialQueries + 1);

    // 1 second later -> rate-limited
    currentTime += 1000;
    const second = responder.refreshNearbyHosts();
    assert.equal(second.triggered, false);
    assert.equal(second.rateLimited, true);
    assert.equal(second.retryAfterMs, 2000);
    assert.equal(nodes[0].queries.length, initialQueries + 1);

    // 2.5 seconds later (3.5s total) -> allowed again
    currentTime += 2500;
    const third = responder.refreshNearbyHosts();
    assert.equal(third.triggered, true);
    assert.equal(third.rateLimited, false);
    assert.equal(nodes[0].queries.length, initialQueries + 2);

    await responder.stop();
  });
});

describe('GET /api/nearby-hosts and POST /api/nearby-hosts/refresh routes', () => {
  it('returns cached nearby hosts and triggers rate-limited refresh', async () => {
    let refreshCount = 0;
    const mockHosts = [
      {
        id: '192.168.1.42:5050',
        displayName: 'Studio Mac',
        roomName: 'Studio MacBook Pro',
        hostname: 'studio-mac.local',
        ip: '192.168.1.42',
        httpPort: 5050,
        httpsPort: null,
        url: 'http://192.168.1.42:5050',
        httpsUrl: null,
        platform: 'darwin',
        reachable: true,
        lastSeenAt: 1700000000000,
      },
    ];

    const app = express();
    app.use(
      '/api',
      createInfoRouter({
        getNetworkIps: () => ({ primaryIp: '192.168.1.10', allIps: [] }),
        PORT: 5050,
        getSanitizedHostname: () => 'My-Host',
        isWindows: false,
        isMac: false,
        isLinux: true,
        getSanitizedDownloadsDir: () => '~/Downloads/AirBridge',
        getUniqueDevices: () => [],
        stateStore: {
          getState: () => ({ officeSecurity: { enabled: false } }),
        },
        getHostBattery: async () => null,
        getNearbyHosts: () => ({
          hosts: mockHosts,
          lastScanAt: 1700000000000,
          mdnsActive: true,
          mdnsAvailable: true,
          mdnsDisabled: false,
          status: 'active',
        }),
        refreshNearbyHosts: () => {
          refreshCount += 1;
          return {
            hosts: mockHosts,
            lastScanAt: 1700000005000,
            mdnsActive: true,
            mdnsAvailable: true,
            mdnsDisabled: false,
            status: 'active',
            triggered: refreshCount === 1,
            rateLimited: refreshCount > 1,
            retryAfterMs: refreshCount > 1 ? 2500 : 0,
          };
        },
      }),
    );

    const { server, baseUrl } = await listenApp(app);
    try {
      const getRes = await fetch(`${baseUrl}/api/nearby-hosts`);
      assert.equal(getRes.status, 200);
      const getBody = await getRes.json();
      assert.equal(getBody.status, 'active');
      assert.equal(getBody.mdnsActive, true);
      assert.equal(getBody.hosts.length, 1);
      assert.equal(getBody.hosts[0].roomName, 'Studio MacBook Pro');

      const postRes1 = await fetch(`${baseUrl}/api/nearby-hosts/refresh`, {
        method: 'POST',
      });
      assert.equal(postRes1.status, 200);
      const postBody1 = await postRes1.json();
      assert.equal(postBody1.triggered, true);
      assert.equal(postBody1.rateLimited, false);

      const postRes2 = await fetch(`${baseUrl}/api/nearby-hosts/refresh`, {
        method: 'POST',
      });
      assert.equal(postRes2.status, 200);
      const postBody2 = await postRes2.json();
      assert.equal(postBody2.triggered, false);
      assert.equal(postBody2.rateLimited, true);
      assert.equal(postBody2.retryAfterMs, 2500);
    } finally {
      server.close();
    }
  });

  it('returns disabled status with empty host list when mDNS is disabled', async () => {
    const disabledResponder = createMdnsResponder({
      hostname: 'Disabled-Host',
      disabled: true,
    });
    assert.equal(disabledResponder.start(), false);

    const app = express();
    app.use(
      '/api',
      createInfoRouter({
        getNetworkIps: () => ({ primaryIp: '192.168.1.10', allIps: [] }),
        PORT: 5050,
        getSanitizedHostname: () => 'Disabled-Host',
        isWindows: false,
        isMac: false,
        isLinux: true,
        getSanitizedDownloadsDir: () => '~/Downloads/AirBridge',
        getUniqueDevices: () => [],
        stateStore: {
          getState: () => ({ officeSecurity: { enabled: false } }),
        },
        getHostBattery: async () => null,
        getNearbyHosts: () => disabledResponder.getNearbyHostsStatus(),
        refreshNearbyHosts: () => disabledResponder.refreshNearbyHosts(),
      }),
    );

    const { server, baseUrl } = await listenApp(app);
    try {
      const res = await fetch(`${baseUrl}/api/nearby-hosts`);
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.deepEqual(body.hosts, []);
      assert.equal(body.mdnsActive, false);
      assert.equal(body.mdnsDisabled, true);
      assert.equal(body.status, 'disabled');
    } finally {
      server.close();
    }
  });
});
