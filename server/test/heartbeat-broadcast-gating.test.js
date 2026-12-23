const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { WebSocket } = require('ws');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-heartbeat-gating-'),
);
const UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
const DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

fs.mkdirSync(UPLOADS_DIR, { recursive: true });
fs.mkdirSync(DATA_DIR, { recursive: true });

process.env.AIRBRIDGE_UPLOADS_DIR = UPLOADS_DIR;
process.env.AIRBRIDGE_DATA_DIR = DATA_DIR;

const auth = require('../middleware/auth');
const unregisteredCalls = [];
const originalUnregister = auth.unregisterActiveDeviceIp;
auth.unregisterActiveDeviceIp = (deviceId, ip) => {
  unregisteredCalls.push({ deviceId, ip });
  return originalUnregister(deviceId, ip);
};

const { server, stateStore, broadcast, BOOT_HOST_SECRET } = require('../index');

after(async () => {
  auth.unregisterActiveDeviceIp = originalUnregister;
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

function closeSocket(ws) {
  return new Promise((resolve) => {
    if (!ws || ws.readyState === WebSocket.CLOSED) return resolve();
    ws.once('close', () => resolve());
    ws.close();
  });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function connectClient(url, options = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, options);
    const messages = [];
    let pingCount = 0;

    ws.on('ping', () => {
      pingCount += 1;
    });

    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error(`Timed out waiting for first WS message on ${url}`));
    }, 4000);

    const onMessage = (raw) => {
      const parsed = JSON.parse(raw.toString());
      messages.push(parsed);
      if (parsed.type === 'init' || parsed.type === 'auth_required') {
        clearTimeout(timer);
        resolve({
          ws,
          firstMsg: parsed,
          messages,
          getPingCount: () => pingCount,
          waitForPingCount: (targetCount, timeoutMs = 4000) =>
            new Promise((res, rej) => {
              if (pingCount >= targetCount) return res(pingCount);
              const waitTimer = setTimeout(() => {
                ws.off('ping', onPing);
                rej(
                  new Error(
                    `Timed out waiting for ping count ${targetCount} (got ${pingCount})`,
                  ),
                );
              }, timeoutMs);
              const onPing = () => {
                if (pingCount >= targetCount) {
                  clearTimeout(waitTimer);
                  ws.off('ping', onPing);
                  res(pingCount);
                }
              };
              ws.on('ping', onPing);
            }),
          clearMessages: () => {
            messages.length = 0;
          },
          waitForMessage: (predicate, timeoutMs = 4000) =>
            new Promise((res, rej) => {
              const existingIdx = messages.findIndex(predicate);
              if (existingIdx !== -1) {
                return res(messages[existingIdx]);
              }
              const waitTimer = setTimeout(() => {
                ws.off('message', listener);
                rej(new Error('Timed out waiting for matching WS message'));
              }, timeoutMs);
              const listener = (buf) => {
                const msg = JSON.parse(buf.toString());
                if (predicate(msg)) {
                  clearTimeout(waitTimer);
                  ws.off('message', listener);
                  res(msg);
                }
              };
              ws.on('message', listener);
            }),
        });
      }
    };

    ws.on('message', onMessage);
    ws.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function apiJson(
  port,
  routePath,
  { method = 'GET', headers = {}, body } = {},
) {
  const res = await fetch(`http://127.0.0.1:${port}${routePath}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {}
  return { status: res.status, json };
}

describe('Heartbeat broadcast gating (unit)', () => {
  for (const peerCount of [10, 50, 100]) {
    it(`emits zero devices_update broadcasts across consecutive idle ticks at ${peerCount} peers while preserving pings and clipboard refresh`, () => {
      const clientsMap = new Map();
      const pingCounts = new Map();
      let broadcastCalls = 0;
      let unregisterCalls = 0;
      let clipboardRefreshCalls = 0;

      for (let i = 0; i < peerCount; i++) {
        const ws = {
          readyState: WebSocket.OPEN,
          isAlive: true,
          remoteIp: `192.168.1.${(i % 250) + 2}`,
          ping() {
            pingCounts.set(ws, (pingCounts.get(ws) || 0) + 1);
            // Simulate pong response before next tick
            ws.isAlive = true;
          },
          terminate() {
            throw new Error('Healthy socket must not be terminated');
          },
        };
        clientsMap.set(ws, {
          id: `peer_${i}`,
          name: `Peer ${i}`,
          ip: ws.remoteIp,
        });
      }

      const deps = {
        connectedClients: clientsMap,
        openReadyState: WebSocket.OPEN,
        unregisterActiveDeviceIp: () => {
          unregisterCalls += 1;
        },
        broadcastDevicesList: () => {
          broadcastCalls += 1;
        },
        osClipboardPoller: {
          refresh() {
            clipboardRefreshCalls += 1;
          },
        },
      };

      const ticks = 5;
      for (let t = 0; t < ticks; t++) {
        const removed = broadcast.runHeartbeatTick(deps);
        assert.equal(removed, false);
      }

      assert.equal(broadcastCalls, 0);
      assert.equal(unregisterCalls, 0);
      assert.equal(clipboardRefreshCalls, ticks);
      assert.equal(clientsMap.size, peerCount);
      for (const ws of clientsMap.keys()) {
        assert.equal(pingCounts.get(ws), ticks);
      }
    });
  }

  it('prunes unresponsive sockets, unregisters IP, terminates, and triggers exactly one broadcast per tick', () => {
    const clientsMap = new Map();
    const unregistered = [];
    let broadcastCalls = 0;
    let clipboardRefreshCalls = 0;

    const aliveWs = {
      readyState: WebSocket.OPEN,
      isAlive: true,
      remoteIp: '192.168.1.10',
      pings: 0,
      ping() {
        this.pings += 1;
      },
      terminate() {
        throw new Error('Alive socket must not be terminated');
      },
    };
    const deadWs = {
      readyState: WebSocket.OPEN,
      isAlive: false,
      remoteIp: '192.168.1.11',
      terminated: false,
      ping() {
        throw new Error('Dead socket must not be pinged');
      },
      terminate() {
        this.terminated = true;
      },
    };

    clientsMap.set(aliveWs, { id: 'alive_1', ip: '192.168.1.10' });
    clientsMap.set(deadWs, { id: 'dead_1', ip: '192.168.1.11' });

    const removed = broadcast.runHeartbeatTick({
      connectedClients: clientsMap,
      openReadyState: WebSocket.OPEN,
      unregisterActiveDeviceIp: (id, ip) => unregistered.push({ id, ip }),
      broadcastDevicesList: () => {
        broadcastCalls += 1;
      },
      osClipboardPoller: {
        refresh() {
          clipboardRefreshCalls += 1;
        },
      },
    });

    assert.equal(removed, true);
    assert.equal(deadWs.terminated, true);
    assert.equal(clientsMap.has(deadWs), false);
    assert.equal(clientsMap.has(aliveWs), true);
    assert.equal(aliveWs.pings, 1);
    assert.equal(aliveWs.isAlive, false);
    assert.deepEqual(unregistered, [{ id: 'dead_1', ip: '192.168.1.11' }]);
    assert.equal(broadcastCalls, 1);
    assert.equal(clipboardRefreshCalls, 1);
  });
});

describe('Heartbeat broadcast gating & payload caching (live WebSocket integration)', () => {
  it('suppresses idle heartbeat broadcasts and emits exactly one devices_update when an unresponsive socket is terminated', async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const state = stateStore.getState();
    const prevKnown = [...state.knownDevices];
    state.knownDevices = [];
    unregisteredCalls.length = 0;

    const conns = [];
    try {
      // Connect 1 host + 9 healthy peers = 10 peers
      const host = await connectClient(
        `ws://127.0.0.1:${port}/ws?id=hb_host&name=HostMac&hostToken=${encodeURIComponent(BOOT_HOST_SECRET)}`,
      );
      conns.push(host);

      for (let i = 1; i <= 9; i++) {
        const id = `hb_peer_${i}`;
        const peer = await connectClient(
          `ws://127.0.0.1:${port}/ws?id=${id}&name=Peer${i}`,
          {
            headers: {
              'x-airbridge-simulated-peer': '1',
              'x-airbridge-device-token': auth.issueDeviceToken(id),
            },
          },
        );
        conns.push(peer);
      }

      // Let initial connect broadcasts settle
      await delay(60);
      for (const c of conns) {
        c.clearMessages();
      }

      // Run 3 consecutive idle heartbeat ticks (allowing pong round-trip between ticks)
      for (let tick = 0; tick < 3; tick++) {
        const removed = broadcast.runHeartbeatTick();
        assert.equal(removed, false);
        await Promise.all(conns.map((c) => c.waitForPingCount(tick + 1)));
        await delay(40);
      }

      for (const c of conns) {
        const updates = c.messages.filter((m) => m.type === 'devices_update');
        assert.equal(
          updates.length,
          0,
          'Idle heartbeat ticks must emit zero devices_update frames',
        );
        assert.equal(
          c.getPingCount(),
          3,
          'Healthy sockets must still receive ping frames on every tick',
        );
      }

      // Calling broadcastDevicesList() manually with unchanged state also emits 0 frames
      broadcast.broadcastDevicesList();
      await delay(40);
      assert.equal(
        host.messages.filter((m) => m.type === 'devices_update').length,
        0,
        'Identical devices_update payload must be skipped by cache',
      );

      // Connect an unresponsive peer with autoPong disabled
      const silentId = 'hb_silent_peer';
      const silentPeer = await connectClient(
        `ws://127.0.0.1:${port}/ws?id=${silentId}&name=SilentPeer`,
        {
          autoPong: false,
          headers: {
            'x-airbridge-simulated-peer': '1',
            'x-airbridge-device-token': auth.issueDeviceToken(silentId),
          },
        },
      );
      conns.push(silentPeer);

      await host.waitForMessage(
        (m) =>
          m.type === 'devices_update' &&
          m.devices.some((d) => d.id === silentId),
      );
      await delay(40);
      for (const c of conns) {
        c.clearMessages();
      }

      // Tick 1: pings everyone; silentPeer ignores ping so isAlive stays false, still 0 broadcasts
      assert.equal(broadcast.runHeartbeatTick(), false);
      await delay(50);
      assert.equal(
        host.messages.filter((m) => m.type === 'devices_update').length,
        0,
        'First tick marking silent peer isAlive=false must not broadcast yet',
      );

      // Tick 2: terminates silentPeer and triggers close handler right after -> exactly 1 devices_update
      const closedPromise = new Promise((resolve) => {
        if (silentPeer.ws.readyState === WebSocket.CLOSED) return resolve();
        silentPeer.ws.once('close', resolve);
      });
      assert.equal(broadcast.runHeartbeatTick(), true);
      await closedPromise;
      await delay(80);

      const hostUpdates = host.messages.filter(
        (m) => m.type === 'devices_update',
      );
      assert.equal(
        hostUpdates.length,
        1,
        'Terminating an unresponsive socket plus its close handler must emit exactly one devices_update',
      );
      assert.equal(
        hostUpdates[0].devices.some((d) => d.id === silentId),
        false,
        'Terminated peer must be removed from devices_update',
      );
      assert.ok(
        unregisteredCalls.some((c) => c.deviceId === silentId),
        'Dead peer IP must be unregistered during heartbeat pruning',
      );
    } finally {
      await Promise.all(conns.map((c) => closeSocket(c.ws)));
      state.knownDevices = prevKnown;
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('preserves broadcasts on connect, auth, identify, battery, kick, close, directory edit, and resets cache on zero clients and office security toggle', async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const state = stateStore.getState();
    const prevSec = { ...state.officeSecurity };
    const prevKnown = [...state.knownDevices];
    state.knownDevices = [];
    state.officeSecurity.enabled = false;
    state.officeSecurity.requireApproval = false;

    const sockets = [];
    try {
      // 1. Connect host
      const host = await connectClient(
        `ws://127.0.0.1:${port}/ws?id=tx_host&name=TxHost&hostToken=${encodeURIComponent(BOOT_HOST_SECRET)}`,
      );
      sockets.push(host.ws);
      assert.equal(host.firstMsg.type, 'init');
      assert.ok(Array.isArray(host.firstMsg.devices));
      assert.ok(Array.isArray(host.firstMsg.roomDirectory));

      // 2. Second tab for same host still gets direct init snapshot
      const hostTab2 = await connectClient(
        `ws://127.0.0.1:${port}/ws?id=tx_host&name=TxHost&hostToken=${encodeURIComponent(BOOT_HOST_SECRET)}`,
      );
      sockets.push(hostTab2.ws);
      assert.equal(hostTab2.firstMsg.type, 'init');
      assert.ok(
        hostTab2.firstMsg.devices.some((d) => d.id === 'tx_host'),
        'Direct sendClientInit must always deliver full snapshot on connect',
      );
      await closeSocket(hostTab2.ws);

      // 3. Connect peer -> host receives devices_update
      host.clearMessages();
      const peer1 = await connectClient(
        `ws://127.0.0.1:${port}/ws?id=tx_peer_1&name=PeerOne`,
        {
          headers: {
            'x-airbridge-simulated-peer': '1',
            'x-airbridge-device-token': auth.issueDeviceToken('tx_peer_1'),
          },
        },
      );
      sockets.push(peer1.ws);
      const afterConnect = await host.waitForMessage(
        (m) =>
          m.type === 'devices_update' &&
          m.devices.some((d) => d.id === 'tx_peer_1'),
      );
      assert.ok(afterConnect);

      // 4. Identify -> broadcasts updated name
      host.clearMessages();
      peer1.ws.send(
        JSON.stringify({
          type: 'identify',
          payload: { name: 'PeerOneRenamed', os: 'iOS' },
        }),
      );
      const afterIdentify = await host.waitForMessage(
        (m) =>
          m.type === 'devices_update' &&
          m.devices.some(
            (d) => d.id === 'tx_peer_1' && d.name === 'PeerOneRenamed',
          ),
      );
      assert.ok(afterIdentify);

      // 4b. No-op identify within the exact same millisecond still broadcasts devices_update
      const realDateNow = Date.now;
      const frozenNow = realDateNow();
      Date.now = () => frozenNow;
      try {
        host.clearMessages();
        peer1.ws.send(JSON.stringify({ type: 'identify', payload: null }));
        const afterNullIdentify1 = await host.waitForMessage(
          (m) =>
            m.type === 'devices_update' &&
            m.devices.some(
              (d) => d.id === 'tx_peer_1' && d.name === 'PeerOneRenamed',
            ),
        );
        assert.ok(afterNullIdentify1);

        host.clearMessages();
        peer1.ws.send(JSON.stringify({ type: 'identify', payload: null }));
        const afterNullIdentify2 = await host.waitForMessage(
          (m) =>
            m.type === 'devices_update' &&
            m.devices.some(
              (d) => d.id === 'tx_peer_1' && d.name === 'PeerOneRenamed',
            ),
        );
        assert.ok(afterNullIdentify2);
      } finally {
        Date.now = realDateNow;
      }

      // 5. Battery update -> broadcasts updated battery
      host.clearMessages();
      peer1.ws.send(
        JSON.stringify({
          type: 'battery_update',
          payload: { battery: { level: 77, charging: true } },
        }),
      );
      const afterBattery = await host.waitForMessage(
        (m) =>
          m.type === 'devices_update' &&
          m.devices.some(
            (d) => d.id === 'tx_peer_1' && d.battery?.level === 77,
          ),
      );
      assert.ok(afterBattery);

      // 6. Edit room directory -> broadcasts updated roomAlias & isPinned
      host.clearMessages();
      const patchRes = await apiJson(
        port,
        '/api/office/room-directory/tx_peer_1',
        {
          method: 'PATCH',
          headers: { 'x-airbridge-host-token': BOOT_HOST_SECRET },
          body: { roomAlias: 'Front Desk', isPinned: true },
        },
      );
      assert.equal(patchRes.status, 200);
      const afterDirEdit = await host.waitForMessage(
        (m) =>
          m.type === 'devices_update' &&
          m.roomDirectory.some(
            (d) =>
              d.deviceId === 'tx_peer_1' &&
              d.roomAlias === 'Front Desk' &&
              d.isPinned === true,
          ),
      );
      assert.ok(afterDirEdit);

      // 7. Kick peer -> broadcasts removal
      host.clearMessages();
      const kickRes = await apiJson(port, '/api/office/kick-device', {
        method: 'POST',
        headers: { 'x-airbridge-host-token': BOOT_HOST_SECRET },
        body: { deviceId: 'tx_peer_1' },
      });
      assert.equal(kickRes.status, 200);
      const afterKick = await host.waitForMessage(
        (m) =>
          m.type === 'devices_update' &&
          !m.devices.some((d) => d.id === 'tx_peer_1'),
      );
      assert.ok(afterKick);

      // 8. Toggle office security mode via /api/office/configure -> resets cache
      const secEnableRes = await apiJson(port, '/api/office/configure', {
        method: 'POST',
        headers: { 'x-airbridge-host-token': BOOT_HOST_SECRET },
        body: { enabled: true, pin: '4921', requireApproval: false },
      });
      assert.equal(secEnableRes.status, 200);

      // Calling broadcastDevicesList right after office security toggle must NOT be suppressed
      host.clearMessages();
      broadcast.broadcastDevicesList();
      const afterSecBroadcast = await host.waitForMessage(
        (m) => m.type === 'devices_update',
      );
      assert.ok(afterSecBroadcast);

      // 9. Authenticate a peer via WS 'authenticate' message -> direct init + devices_update
      const authPeer = await connectClient(
        `ws://127.0.0.1:${port}/ws?id=tx_peer_auth&name=AuthPeer&pin=4921`,
        {
          headers: {
            'x-airbridge-simulated-peer': '1',
            'x-airbridge-device-token': auth.issueDeviceToken('tx_peer_auth'),
          },
        },
      );
      sockets.push(authPeer.ws);
      assert.equal(authPeer.firstMsg.type, 'init');

      // Clean socket close -> broadcasts removal
      host.clearMessages();
      await closeSocket(authPeer.ws);
      const afterClose = await host.waitForMessage(
        (m) =>
          m.type === 'devices_update' &&
          !m.devices.some((d) => d.id === 'tx_peer_auth'),
      );
      assert.ok(afterClose);

      // 10. Zero open clients resets cache: close host, then reconnect same host
      await closeSocket(host.ws);
      await delay(50);

      const hostReconnected = await connectClient(
        `ws://127.0.0.1:${port}/ws?id=tx_host&name=TxHost&hostToken=${encodeURIComponent(BOOT_HOST_SECRET)}`,
      );
      sockets.push(hostReconnected.ws);
      const reconnectUpdate = await hostReconnected.waitForMessage(
        (m) =>
          m.type === 'devices_update' &&
          m.devices.some((d) => d.id === 'tx_host'),
      );
      assert.ok(
        reconnectUpdate,
        'Reconnecting after zero open clients must not be suppressed by stale cache',
      );
    } finally {
      await Promise.all(sockets.map(closeSocket));
      state.officeSecurity.enabled = prevSec.enabled;
      state.officeSecurity.pin = prevSec.pin;
      state.officeSecurity.requireApproval = prevSec.requireApproval;
      state.knownDevices = prevKnown;
      auth.resetPinAttempts('127.0.0.1');
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
