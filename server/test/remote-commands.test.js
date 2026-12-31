const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const { StateStore } = require('../lib/stateStore');
const { createOfficeRouter } = require('../routes/office');
const { createRemoteCommandsRouter } = require('../routes/remoteCommands');
const {
  BOOT_HOST_SECRET,
  getSecurityEvents,
  createRequireOfficeAuth,
} = require('../middleware/auth');

function requestJson(baseUrl, method, urlPath, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlPath, baseUrl);
    const payload =
      body === undefined
        ? null
        : typeof body === 'string'
          ? body
          : JSON.stringify(body);
    const reqHeaders = { ...headers };
    if (payload !== null && !reqHeaders['Content-Type']) {
      reqHeaders['Content-Type'] = 'application/json';
    }
    if (payload !== null) {
      reqHeaders['Content-Length'] = Buffer.byteLength(payload);
    }

    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname + parsed.search,
        method,
        headers: reqHeaders,
      },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          raw += chunk;
        });
        res.on('end', () => {
          let json = null;
          try {
            json = raw ? JSON.parse(raw) : null;
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode, body: json, raw });
        });
      },
    );
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

async function createTestHarness(options = {}) {
  const tempDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'airbridge-remote-cmd-'),
  );
  const stateStore = new StateStore({ appDataDir: tempDir });
  const broadcasts = [];

  const app = express();
  app.use(express.json());

  if (options.simulateRemoteIp) {
    app.use((req, _res, next) => {
      Object.defineProperty(req.socket, 'remoteAddress', {
        value: options.simulateRemoteIp,
        configurable: true,
      });
      next();
    });
  }

  const requireOfficeAuth = createRequireOfficeAuth(() =>
    stateStore.getState(),
  );

  app.use(
    '/api/office',
    createOfficeRouter({
      stateStore,
      broadcast: (msg) => broadcasts.push(msg),
      isRoomFullForDevice: () => false,
      kickDeviceById: () => {},
      getCertInfo: () => null,
      getUniqueDevices: () => [],
      getLiveDeviceById: () => null,
      getRoomDirectoryWithStatus: () => [],
      broadcastDevicesList: () => {},
    }),
  );

  app.use(
    '/api/remote-commands',
    requireOfficeAuth,
    createRemoteCommandsRouter({
      stateStore,
      runRateLimitMax: options.runRateLimitMax ?? 10,
      runRateLimitWindowMs: options.runRateLimitWindowMs ?? 60_000,
    }),
  );

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const close = async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    await stateStore.flush();
    fs.rmSync(tempDir, { recursive: true, force: true });
  };

  return { baseUrl, stateStore, broadcasts, tempDir, close };
}

test('host-only CRUD authorization blocks missing token, simulated peer, and non-loopback clients with 403 + audit log', async () => {
  const harness = await createTestHarness();
  try {
    const beforeCount = getSecurityEvents().length;

    // Missing host token on loopback
    const noToken = await requestJson(
      harness.baseUrl,
      'POST',
      '/api/office/remote-commands',
      {
        body: { label: 'Echo', command: process.execPath, args: ['-e', '0'] },
      },
    );
    assert.equal(noToken.status, 403);

    // Simulated peer even WITH valid host token
    const simPeer = await requestJson(
      harness.baseUrl,
      'POST',
      '/api/office/remote-commands?simulatePeer=1',
      {
        headers: { 'x-airbridge-host-token': BOOT_HOST_SECRET },
        body: { label: 'Echo', command: process.execPath, args: ['-e', '0'] },
      },
    );
    assert.equal(simPeer.status, 403);

    // GET, PATCH, DELETE also blocked without host token
    const getUnauth = await requestJson(
      harness.baseUrl,
      'GET',
      '/api/office/remote-commands',
    );
    assert.equal(getUnauth.status, 403);

    const patchUnauth = await requestJson(
      harness.baseUrl,
      'PATCH',
      '/api/office/remote-commands/cmd_missing',
      { body: { label: 'Hack' } },
    );
    assert.equal(patchUnauth.status, 403);

    const deleteUnauth = await requestJson(
      harness.baseUrl,
      'DELETE',
      '/api/office/remote-commands/cmd_missing',
    );
    assert.equal(deleteUnauth.status, 403);

    const events = getSecurityEvents().slice(
      0,
      getSecurityEvents().length - beforeCount,
    );
    const unauthEvents = events.filter(
      (ev) => ev.type === 'remote_command_unauthorized',
    );
    assert.ok(
      unauthEvents.length >= 5,
      `expected >=5 remote_command_unauthorized events, got ${unauthEvents.length}`,
    );
  } finally {
    await harness.close();
  }

  // Non-loopback client even with host token
  const lanHarness = await createTestHarness({
    simulateRemoteIp: '192.168.1.44',
  });
  try {
    const lanRes = await requestJson(
      lanHarness.baseUrl,
      'POST',
      '/api/office/remote-commands',
      {
        headers: { 'x-airbridge-host-token': BOOT_HOST_SECRET },
        body: { label: 'LAN Attempt', command: process.execPath },
      },
    );
    assert.equal(lanRes.status, 403);
  } finally {
    await lanHarness.close();
  }
});

test('host CRUD, reorder, persistence across reload, and peer redaction + opt-in gating', async () => {
  const harness = await createTestHarness();
  const hostHeaders = { 'x-airbridge-host-token': BOOT_HOST_SECRET };
  try {
    // Defaults: disabled + empty
    const initPeer = await requestJson(
      harness.baseUrl,
      'GET',
      '/api/remote-commands',
    );
    assert.equal(initPeer.status, 200);
    assert.equal(initPeer.body.enabled, false);
    assert.deepEqual(initPeer.body.commands, []);

    // Create two commands (one string+args, one argument array)
    const create1 = await requestJson(
      harness.baseUrl,
      'POST',
      '/api/office/remote-commands',
      {
        headers: hostHeaders,
        body: {
          label: 'Quick Exit 0',
          command: process.execPath,
          args: ['-e', 'process.exit(0)'],
          confirmBeforeRun: false,
          timeoutMs: 5000,
        },
      },
    );
    assert.equal(create1.status, 201);
    const id1 = create1.body.command.id;
    assert.match(id1, /^cmd_[0-9a-f]{16}$/);

    const create2 = await requestJson(
      harness.baseUrl,
      'POST',
      '/api/office/remote-commands',
      {
        headers: hostHeaders,
        body: {
          label: 'Confirm Exit 7',
          command: [process.execPath, '-e', 'process.exit(7)'],
          confirmBeforeRun: true,
          timeoutMs: 8000,
        },
      },
    );
    assert.equal(create2.status, 201);
    const id2 = create2.body.command.id;

    // While allowRemoteHostCommands is false, peer list is empty and run is 403
    const disabledList = await requestJson(
      harness.baseUrl,
      'GET',
      '/api/remote-commands',
    );
    assert.equal(disabledList.status, 200);
    assert.equal(disabledList.body.enabled, false);
    assert.deepEqual(disabledList.body.commands, []);

    const disabledRun = await requestJson(
      harness.baseUrl,
      'POST',
      `/api/remote-commands/${id1}/run`,
    );
    assert.equal(disabledRun.status, 403);

    // Enable allowRemoteHostCommands via host room-settings
    const enableRes = await requestJson(
      harness.baseUrl,
      'POST',
      '/api/office/room-settings',
      {
        headers: hostHeaders,
        body: { allowRemoteHostCommands: true },
      },
    );
    assert.equal(enableRes.status, 200);
    assert.equal(enableRes.body.roomSettings.allowRemoteHostCommands, true);

    // Reorder commands
    const reorderRes = await requestJson(
      harness.baseUrl,
      'PATCH',
      '/api/office/remote-commands',
      {
        headers: hostHeaders,
        body: { order: [id2, id1] },
      },
    );
    assert.equal(reorderRes.status, 200);
    assert.deepEqual(
      reorderRes.body.commands.map((c) => c.id),
      [id2, id1],
    );

    // Edit command label
    const editRes = await requestJson(
      harness.baseUrl,
      'PATCH',
      `/api/office/remote-commands/${id1}`,
      {
        headers: hostHeaders,
        body: { label: 'Renamed Exit 0' },
      },
    );
    assert.equal(editRes.status, 200);
    assert.equal(editRes.body.command.label, 'Renamed Exit 0');

    // Peer list is strictly redacted (only id, label, confirmBeforeRun)
    const peerList = await requestJson(
      harness.baseUrl,
      'GET',
      '/api/remote-commands',
    );
    assert.equal(peerList.status, 200);
    assert.equal(peerList.body.enabled, true);
    assert.equal(peerList.body.commands.length, 2);
    assert.deepEqual(Object.keys(peerList.body.commands[0]).sort(), [
      'confirmBeforeRun',
      'id',
      'label',
    ]);
    assert.equal(peerList.body.commands[0].id, id2);
    assert.equal(peerList.body.commands[0].confirmBeforeRun, true);
    assert.equal(peerList.body.commands[1].label, 'Renamed Exit 0');
    assert.equal('command' in peerList.body.commands[0], false);
    assert.equal('args' in peerList.body.commands[0], false);

    // Verify persistence across a fresh StateStore load
    await harness.stateStore.flush();
    const reloaded = new StateStore({ appDataDir: harness.tempDir });
    try {
      const reloadedState = reloaded.getState();
      assert.equal(reloadedState.roomSettings.allowRemoteHostCommands, true);
      assert.deepEqual(
        reloadedState.remoteCommands.map((c) => c.id),
        [id2, id1],
      );
      assert.equal(reloadedState.remoteCommands[1].label, 'Renamed Exit 0');
    } finally {
      await reloaded.flush();
    }

    // Delete command
    const delRes = await requestJson(
      harness.baseUrl,
      'DELETE',
      `/api/office/remote-commands/${id2}`,
      { headers: hostHeaders },
    );
    assert.equal(delRes.status, 200);
    assert.equal(delRes.body.deletedId, id2);
    assert.equal(delRes.body.commands.length, 1);
  } finally {
    await harness.close();
  }
});

test('peer execution: exit codes, argument injection rejection, unknown ID 404, timeout termination, and rate limiting', async () => {
  const harness = await createTestHarness({ runRateLimitMax: 4 });
  const hostHeaders = { 'x-airbridge-host-token': BOOT_HOST_SECRET };
  try {
    await requestJson(harness.baseUrl, 'POST', '/api/office/room-settings', {
      headers: hostHeaders,
      body: { allowRemoteHostCommands: true },
    });

    const okCmd = await requestJson(
      harness.baseUrl,
      'POST',
      '/api/office/remote-commands',
      {
        headers: hostHeaders,
        body: {
          label: 'Exit Zero',
          command: process.execPath,
          args: ['-e', 'process.exit(0)'],
          timeoutMs: 5000,
        },
      },
    );
    const okId = okCmd.body.command.id;

    const slowCmd = await requestJson(
      harness.baseUrl,
      'POST',
      '/api/office/remote-commands',
      {
        headers: hostHeaders,
        body: {
          label: 'Slow Sleeper',
          command: process.execPath,
          args: ['-e', 'setTimeout(() => {}, 30000)'],
          timeoutMs: 1000,
        },
      },
    );
    const slowId = slowCmd.body.command.id;

    // 1. Caller-supplied arguments / env / cwd rejected with 400
    const injectRes = await requestJson(
      harness.baseUrl,
      'POST',
      `/api/remote-commands/${okId}/run`,
      {
        body: { args: ['--evil'], env: { FOO: '1' }, cwd: '/tmp' },
      },
    );
    assert.equal(injectRes.status, 400);

    // 2. Unknown command ID returns 404 without spawning
    const unknownRes = await requestJson(
      harness.baseUrl,
      'POST',
      '/api/remote-commands/cmd_doesnotexist00/run',
    );
    assert.equal(unknownRes.status, 404);

    // 3. Valid run returns exitCode 0
    const runOk = await requestJson(
      harness.baseUrl,
      'POST',
      `/api/remote-commands/${okId}/run`,
    );
    assert.equal(runOk.status, 200);
    assert.equal(runOk.body.success, true);
    assert.equal(runOk.body.exitCode, 0);
    assert.equal(runOk.body.timedOut, false);

    // 4. Timeout terminates cleanly and returns 504
    const started = Date.now();
    const runSlow = await requestJson(
      harness.baseUrl,
      'POST',
      `/api/remote-commands/${slowId}/run`,
    );
    const elapsed = Date.now() - started;
    assert.equal(runSlow.status, 504);
    assert.equal(runSlow.body.timedOut, true);
    assert.equal(runSlow.body.success, false);
    assert.ok(
      elapsed < 5000,
      `expected bounded timeout < 5000ms, got ${elapsed}ms`,
    );

    // 5. 5th request exceeds runRateLimitMax=4 -> 429
    const limited = await requestJson(
      harness.baseUrl,
      'POST',
      `/api/remote-commands/${okId}/run`,
    );
    assert.equal(limited.status, 429);

    const recentTypes = new Set(getSecurityEvents().map((ev) => ev.type));
    assert.ok(recentTypes.has('remote_command_rejected'));
    assert.ok(recentTypes.has('remote_command_not_found'));
    assert.ok(recentTypes.has('remote_command_executed'));
    assert.ok(recentTypes.has('remote_command_timeout'));
    assert.ok(recentTypes.has('remote_command_rate_limited'));
  } finally {
    await harness.close();
  }
});
