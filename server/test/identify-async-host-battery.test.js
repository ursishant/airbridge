const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { WebSocket } = require('ws');

const TEST_ROOT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-async-battery-test-'));
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

// Intercept createHostBatteryProvider before server/index.js instantiates it
const hostBatteryMod = require('../lib/hostBattery');
const originalCreateHostBatteryProvider = hostBatteryMod.createHostBatteryProvider;

let nextBatteryImpl = async () => null;
let hostBatteryCallCount = 0;

hostBatteryMod.createHostBatteryProvider = () => ({
  getHostBattery: () => {
    hostBatteryCallCount += 1;
    return Promise.resolve().then(() => nextBatteryImpl());
  },
  clearCache: () => {},
});

const { server, stateStore } = require('../index');

after(async () => {
  hostBatteryMod.createHostBatteryProvider = originalCreateHostBatteryProvider;
  try { await stateStore?.writeQueue; } catch (_) {}
  try { fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true }); } catch (_) {}
});

function waitForMessage(ws, predicate, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMessage);
      reject(new Error('Timed out waiting for WebSocket message'));
    }, timeoutMs);
    const onMessage = (raw) => {
      try {
        const msg = JSON.parse(raw.toString());
        if (predicate(msg)) {
          clearTimeout(timer);
          ws.off('message', onMessage);
          resolve(msg);
        }
      } catch (_) {}
    };
    ws.on('message', onMessage);
  });
}

function closeSocket(ws) {
  return new Promise((resolve) => {
    if (!ws || ws.readyState === WebSocket.CLOSED) return resolve();
    ws.once('close', () => resolve());
    ws.close();
  });
}

function httpGetJson(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, headers: res.headers, json: JSON.parse(body) });
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on('error', reject);
  });
}

describe('Async host battery on WebSocket identify & parallel peer handshake', () => {
  it('broadcasts host identify immediately without awaiting cold getHostBattery(), then updates battery asynchronously', async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const state = stateStore.getState();
    const prevKnownDevices = [...state.knownDevices];
    state.knownDevices = [];

    let resolveBattery;
    hostBatteryCallCount = 0;
    nextBatteryImpl = () => new Promise((resolve) => {
      resolveBattery = resolve;
    });

    const sockets = [];
    try {
      const hostWs = new WebSocket(`ws://127.0.0.1:${port}/ws?id=host_async_1&name=HostMac`);
      sockets.push(hostWs);

      const initMsg = await waitForMessage(hostWs, (m) => m.type === 'init');
      assert.equal(initMsg.isHost, true);
      assert.equal(initMsg.clientId, 'host_async_1');

      const immediateUpdatePromise = waitForMessage(
        hostWs,
        (m) =>
          m.type === 'devices_update' &&
          Array.isArray(m.devices) &&
          m.devices.some((d) => d.id === 'host_async_1' && d.name === 'Safari Host')
      );

      const startedAt = Date.now();
      hostWs.send(JSON.stringify({
        type: 'identify',
        payload: {
          id: 'host_async_1',
          name: 'Safari Host',
          os: 'macOS',
          battery: null,
        },
      }));

      // Initial identify must arrive immediately while getHostBattery() is still unresolved!
      const immediateUpdate = await immediateUpdatePromise;
      const elapsedMs = Date.now() - startedAt;
      assert.ok(elapsedMs < 150, `Expected immediate identify broadcast, took ${elapsedMs}ms`);
      assert.equal(hostBatteryCallCount, 1, 'Expected background getHostBattery() to be triggered');

      const initialHostDevice = immediateUpdate.devices.find((d) => d.id === 'host_async_1');
      assert.ok(initialHostDevice);
      assert.equal(initialHostDevice.battery, null);

      // Now resolve the slow host battery lookup and expect a follow-up devices_update
      const batteryUpdatePromise = waitForMessage(
        hostWs,
        (m) =>
          m.type === 'devices_update' &&
          Array.isArray(m.devices) &&
          m.devices.some(
            (d) =>
              d.id === 'host_async_1' &&
              d.battery &&
              d.battery.level === 76 &&
              d.battery.charging === true
          )
      );

      resolveBattery({ level: 76, charging: true });
      const batteryUpdate = await batteryUpdatePromise;
      const updatedHostDevice = batteryUpdate.devices.find((d) => d.id === 'host_async_1');
      assert.deepEqual(updatedHostDevice.battery, { level: 76, charging: true });
    } finally {
      if (resolveBattery) resolveBattery(null);
      await Promise.all(sockets.map(closeSocket));
      state.knownDevices = prevKnownDevices;
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('does not mutate or broadcast stale host battery after the host socket closes', async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const state = stateStore.getState();
    const prevKnownDevices = [...state.knownDevices];
    state.knownDevices = [];

    let resolveBattery;
    hostBatteryCallCount = 0;
    nextBatteryImpl = () => new Promise((resolve) => {
      resolveBattery = resolve;
    });

    const sockets = [];
    try {
      // Connect an observer peer so we can watch for any stray broadcasts
      const observerWs = new WebSocket(`ws://127.0.0.1:${port}/ws?id=observer_peer`, {
        headers: { 'x-airbridge-simulated-peer': 'true' },
      });
      sockets.push(observerWs);
      await waitForMessage(observerWs, (m) => m.type === 'init');

      const hostWs = new WebSocket(`ws://127.0.0.1:${port}/ws?id=host_closing_1&name=ClosingHost`);
      sockets.push(hostWs);
      await waitForMessage(hostWs, (m) => m.type === 'init');

      const initialBroadcast = waitForMessage(
        observerWs,
        (m) =>
          m.type === 'devices_update' &&
          m.devices.some((d) => d.id === 'host_closing_1' && d.name === 'ClosingHost Identified')
      );
      hostWs.send(JSON.stringify({
        type: 'identify',
        payload: { id: 'host_closing_1', name: 'ClosingHost Identified', os: 'macOS', battery: null },
      }));
      await initialBroadcast;
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(hostBatteryCallCount, 1);

      // Close host socket before background battery resolves
      const closeBroadcast = waitForMessage(
        observerWs,
        (m) => m.type === 'devices_update' && !m.devices.some((d) => d.id === 'host_closing_1')
      );
      await closeSocket(hostWs);
      await closeBroadcast;

      const strayMessages = [];
      observerWs.on('message', (raw) => {
        try {
          const msg = JSON.parse(raw.toString());
          if (msg.type === 'devices_update') strayMessages.push(msg);
        } catch (_) {}
      });

      resolveBattery({ level: 55, charging: false });
      await new Promise((resolve) => setTimeout(resolve, 60));

      assert.equal(
        strayMessages.some((m) => m.devices.some((d) => d.id === 'host_closing_1')),
        false,
        'Stale background battery callback must not re-add or broadcast a closed host socket'
      );
    } finally {
      if (resolveBattery) resolveBattery(null);
      await Promise.all(sockets.map(closeSocket));
      state.knownDevices = prevKnownDevices;
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('allows a first-time remote peer without a deviceToken cookie to complete identify alongside parallel GET /api/info', async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const state = stateStore.getState();
    const prevKnownDevices = [...state.knownDevices];
    state.knownDevices = [];

    const sockets = [];
    try {
      const localPeerId = 'dev_first_time_local';
      // Start GET /api/info and /ws in parallel without any prior cookie
      const infoPromise = httpGetJson(`http://127.0.0.1:${port}/api/info`, {
        'x-airbridge-simulated-peer': 'true',
        'x-airbridge-device-id': localPeerId,
      });
      const peerWs = new WebSocket(
        `ws://127.0.0.1:${port}/ws?id=${encodeURIComponent(localPeerId)}&name=NewPhone`,
        { headers: { 'x-airbridge-simulated-peer': 'true' } }
      );
      sockets.push(peerWs);

      const [infoRes, initMsg] = await Promise.all([
        infoPromise,
        waitForMessage(peerWs, (m) => m.type === 'init'),
      ]);

      assert.equal(infoRes.status, 200);
      assert.equal(initMsg.isHost, false);
      assert.ok(typeof initMsg.clientId === 'string' && initMsg.clientId.length > 0);
      // Without a prior cookie, /ws mints its own authoritative clientId
      assert.notEqual(initMsg.clientId, infoRes.json.deviceId);

      // Sending identify with the authoritative init.clientId succeeds
      const updatePromise = waitForMessage(
        peerWs,
        (m) =>
          m.type === 'devices_update' &&
          m.devices.some((d) => d.id === initMsg.clientId && d.name === 'NewPhone Verified')
      );
      peerWs.send(JSON.stringify({
        type: 'identify',
        payload: {
          id: initMsg.clientId,
          name: 'NewPhone Verified',
          os: 'Android',
          battery: { level: 92, charging: false },
        },
      }));

      const updateMsg = await updatePromise;
      const peerEntry = updateMsg.devices.find((d) => d.id === initMsg.clientId);
      assert.ok(peerEntry);
      assert.deepEqual(peerEntry.battery, { level: 92, charging: false });
    } finally {
      await Promise.all(sockets.map(closeSocket));
      state.knownDevices = prevKnownDevices;
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
