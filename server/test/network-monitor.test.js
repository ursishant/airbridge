const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const http = require('node:http');
const express = require('express');

const {
  DEFAULT_POLL_INTERVAL_MS,
  computeNetworkFingerprint,
  createNetworkMonitor,
} = require('../lib/networkMonitor');
const { createMdnsResponder } = require('../lib/mdnsResponder');
const { createNetworkSettingsRouter } = require('../routes/networkSettings');
const { BOOT_HOST_SECRET } = require('../middleware/auth');

function createMockMdnsFactory() {
  const created = [];
  const factory = (opts) => {
    const emitter = new EventEmitter();
    emitter.opts = opts;
    emitter.responses = [];
    emitter.destroyed = false;
    emitter.respond = (packet, rinfo, cb) => {
      emitter.responses.push({ packet, rinfo });
      if (typeof cb === 'function') cb();
    };
    emitter.destroy = (cb) => {
      emitter.destroyed = true;
      if (typeof cb === 'function') cb();
    };
    created.push(emitter);
    return emitter;
  };
  return { factory, created };
}

describe('networkMonitor unit tests', () => {
  it('computes a normalized fingerprint independent of allIps ordering', () => {
    const fpA = computeNetworkFingerprint({
      primaryIp: '192.168.1.42',
      allIps: [
        {
          interface: 'en0',
          address: '192.168.1.42',
          isWifi: true,
          ignored: false,
        },
        {
          interface: 'eth0',
          address: '10.0.0.15',
          isEthernet: true,
          ignored: false,
        },
      ],
    });
    const fpB = computeNetworkFingerprint({
      primaryIp: ' 192.168.1.42 ',
      allIps: [
        {
          interface: 'eth0',
          address: '10.0.0.15',
          isEthernet: true,
          ignored: false,
        },
        {
          interface: 'en0',
          address: '192.168.1.42',
          isWifi: true,
          ignored: false,
        },
      ],
    });
    assert.equal(fpA, fpB);

    const fpChangedPrimary = computeNetworkFingerprint({
      primaryIp: '10.0.0.15',
      allIps: [
        {
          interface: 'en0',
          address: '192.168.1.42',
          isWifi: true,
          ignored: false,
        },
        {
          interface: 'eth0',
          address: '10.0.0.15',
          isEthernet: true,
          ignored: false,
        },
      ],
    });
    assert.notEqual(fpA, fpChangedPrimary);

    const fpChangedIgnored = computeNetworkFingerprint({
      primaryIp: '192.168.1.42',
      allIps: [
        {
          interface: 'en0',
          address: '192.168.1.42',
          isWifi: true,
          ignored: false,
        },
        {
          interface: 'eth0',
          address: '10.0.0.15',
          isEthernet: true,
          ignored: true,
        },
      ],
    });
    assert.notEqual(fpA, fpChangedIgnored);
  });

  it('suppresses duplicate snapshots and emits onChange only when primaryIp or allIps changes', () => {
    let currentNet = {
      primaryIp: '192.168.1.10',
      allIps: [
        {
          interface: 'en0',
          address: '192.168.1.10',
          isWifi: true,
          ignored: false,
        },
      ],
    };
    const changes = [];
    const broadcasts = [];
    let trayRefreshCount = 0;

    const monitor = createNetworkMonitor({
      getNetworkIps: () => currentNet,
      getHttpPort: () => 5050,
      getHttpsPort: () => 5443,
      intervalMs: 0,
      onChange: (snapshot) => {
        changes.push(snapshot);
        broadcasts.push({
          type: 'network_settings_updated',
          primaryIp: snapshot.primaryIp,
          allIps: snapshot.allIps,
          url: snapshot.url,
          httpsUrl: snapshot.httpsUrl,
        });
        trayRefreshCount += 1;
      },
    });

    assert.equal(DEFAULT_POLL_INTERVAL_MS >= 3000, true);
    assert.equal(DEFAULT_POLL_INTERVAL_MS <= 5000, true);

    assert.equal(monitor.start(), true);
    assert.equal(monitor.start(), false); // idempotent
    assert.equal(changes.length, 0);

    // Identical snapshot produces zero churn
    assert.equal(monitor.checkNow(), false);
    assert.equal(changes.length, 0);
    assert.equal(broadcasts.length, 0);
    assert.equal(trayRefreshCount, 0);

    // Wi-Fi switch to a new primaryIp triggers broadcast and tray refresh
    currentNet = {
      primaryIp: '10.20.30.40',
      allIps: [
        {
          interface: 'en0',
          address: '10.20.30.40',
          isWifi: true,
          ignored: false,
        },
      ],
    };
    assert.equal(monitor.checkNow(), true);
    assert.equal(changes.length, 1);
    assert.equal(trayRefreshCount, 1);
    assert.deepEqual(broadcasts[0], {
      type: 'network_settings_updated',
      primaryIp: '10.20.30.40',
      allIps: currentNet.allIps,
      url: 'http://10.20.30.40:5050',
      httpsUrl: 'https://10.20.30.40:5443',
    });

    // Repeated check with same snapshot is suppressed
    assert.equal(monitor.checkNow(), false);
    assert.equal(changes.length, 1);
    assert.equal(trayRefreshCount, 1);

    // Adding a secondary interface to allIps also triggers an update
    currentNet = {
      primaryIp: '10.20.30.40',
      allIps: [
        {
          interface: 'en0',
          address: '10.20.30.40',
          isWifi: true,
          ignored: false,
        },
        {
          interface: 'eth0',
          address: '172.16.0.5',
          isEthernet: true,
          ignored: false,
        },
      ],
    };
    assert.equal(monitor.checkNow(), true);
    assert.equal(changes.length, 2);
    assert.equal(trayRefreshCount, 2);

    // Reordering identical allIps entries does not emit a duplicate change
    currentNet = {
      primaryIp: '10.20.30.40',
      allIps: [
        {
          interface: 'eth0',
          address: '172.16.0.5',
          isEthernet: true,
          ignored: false,
        },
        {
          interface: 'en0',
          address: '10.20.30.40',
          isWifi: true,
          ignored: false,
        },
      ],
    };
    assert.equal(monitor.checkNow(), false);
    assert.equal(changes.length, 2);

    monitor.stop();
    monitor.stop(); // idempotent
    assert.equal(monitor.isRunning(), false);
  });

  it('polls on interval and stops cleanly without firing after stop()', async () => {
    let ip = '192.168.1.50';
    let changeCount = 0;

    const monitor = createNetworkMonitor({
      getNetworkIps: () => ({
        primaryIp: ip,
        allIps: [{ interface: 'en0', address: ip }],
      }),
      getHttpPort: () => 5050,
      getHttpsPort: () => null,
      intervalMs: 15,
      onChange: () => {
        changeCount += 1;
      },
    });

    monitor.start();
    assert.equal(monitor.isRunning(), true);

    ip = '192.168.1.99';
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(changeCount, 1);

    monitor.stop();
    assert.equal(monitor.isRunning(), false);

    ip = '192.168.1.123';
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(changeCount, 1);
  });

  it('triggers immediate monitor check on multicast-dns networkInterface event', async () => {
    const { factory, created } = createMockMdnsFactory();
    let activeIp = '192.168.1.10';
    const detected = [];

    let monitor;
    const responder = createMdnsResponder({
      hostname: 'Laptop-Host',
      getNetworkIps: () => ({
        primaryIp: activeIp,
        allIps: [{ interface: 'en0', address: activeIp }],
      }),
      getHttpPort: () => 5050,
      getHttpsPort: () => null,
      pollIntervalMs: 0,
      createMdns: factory,
      onNetworkInterface: () => {
        monitor.checkNow();
      },
    });

    monitor = createNetworkMonitor({
      getNetworkIps: () => ({
        primaryIp: activeIp,
        allIps: [{ interface: 'en0', address: activeIp }],
      }),
      getHttpPort: () => 5050,
      getHttpsPort: () => null,
      intervalMs: 0,
      onChange: (snapshot) => {
        detected.push(snapshot.primaryIp);
      },
    });

    monitor.start();
    responder.start();
    created[0].emit('ready');

    activeIp = '10.0.1.77';
    created[0].emit('networkInterface');

    assert.deepEqual(detected, ['10.0.1.77']);

    monitor.stop();
    await responder.stop();
  });

  it('triggers monitor check on POST /api/network-settings without duplicate broadcasts', async () => {
    const state = {
      networkSettings: {
        httpPort: 5050,
        httpsEnabled: false,
        httpsPort: 5443,
        interfaceFilterMode: 'none',
        interfacePatterns: [],
        transferRateLimitBytesPerSec: 0,
      },
    };
    const stateStore = {
      getState: () => state,
      save: async () => {},
    };

    const getNetworkIps = () => {
      const blockedEn0 =
        state.networkSettings.interfaceFilterMode === 'blocklist' &&
        state.networkSettings.interfacePatterns.includes('en0');
      return {
        primaryIp: blockedEn0 ? '10.0.0.15' : '192.168.1.42',
        allIps: [
          {
            interface: 'en0',
            address: '192.168.1.42',
            isWifi: true,
            ignored: blockedEn0,
          },
          {
            interface: 'eth0',
            address: '10.0.0.15',
            isEthernet: true,
            ignored: false,
          },
        ],
        allIgnored: false,
      };
    };

    const broadcasts = [];
    let trayRefreshes = 0;
    const broadcast = (msg) => broadcasts.push(msg);

    const monitor = createNetworkMonitor({
      getNetworkIps,
      getHttpPort: () => 5050,
      getHttpsPort: () => null,
      intervalMs: 0,
      onChange: (snapshot) => {
        broadcast({
          type: 'network_settings_updated',
          primaryIp: snapshot.primaryIp,
          allIps: snapshot.allIps,
          url: snapshot.url,
          httpsUrl: snapshot.httpsUrl,
        });
        trayRefreshes += 1;
      },
    });
    monitor.start();

    const app = express();
    app.use(express.json());
    app.use(
      '/api',
      createNetworkSettingsRouter({
        stateStore,
        getNetworkIps,
        getHttpPort: () => 5050,
        getHttpsPort: () => null,
        broadcast,
        onNetworkSettingsSaved: () => monitor.checkNow(),
      }),
    );

    const srv = http.createServer(app);
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = srv.address().port;

    try {
      // Saving an interface blocklist that changes primaryIp triggers monitor once (no duplicate broadcast)
      const res1 = await fetch(
        `http://127.0.0.1:${port}/api/network-settings`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-host-token': BOOT_HOST_SECRET,
          },
          body: JSON.stringify({
            interfaceFilterMode: 'blocklist',
            interfacePatterns: ['en0'],
          }),
        },
      );
      assert.equal(res1.status, 200);
      assert.equal(broadcasts.length, 1);
      assert.equal(broadcasts[0].type, 'network_settings_updated');
      assert.equal(broadcasts[0].primaryIp, '10.0.0.15');
      assert.equal(trayRefreshes, 1);

      // Saving a non-IP setting still broadcasts once and does not falsely trigger tray refresh
      const res2 = await fetch(
        `http://127.0.0.1:${port}/api/network-settings`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-host-token': BOOT_HOST_SECRET,
          },
          body: JSON.stringify({
            transferRateLimitBytesPerSec: 1024 * 1024,
          }),
        },
      );
      assert.equal(res2.status, 200);
      assert.equal(broadcasts.length, 2);
      assert.equal(trayRefreshes, 1);
    } finally {
      monitor.stop();
      srv.closeAllConnections?.();
      await new Promise((resolve) => srv.close(resolve));
    }
  });
});
