'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { spawn, spawnSync } = require('node:child_process');

const {
  parseServerCliFlags,
  shouldEnableTray,
  buildTrayMenuModel,
  createTrayController,
} = require('../lib/trayController');
const {
  writeHostRuntimeToken,
  readHostRuntimeToken,
  removeHostRuntimeToken,
} = require('../security/hostRuntimeToken');

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-tray-test-'));

after(() => {
  try {
    fs.rmSync(TMP_ROOT, { recursive: true, force: true });
  } catch {}
});

function createFakeTrayProcess() {
  const proc = new EventEmitter();
  proc.stdin = new PassThrough();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.killed = false;
  proc.killSignals = [];
  proc.receivedCommands = [];

  let stdinBuf = '';
  proc.stdin.on('data', (chunk) => {
    stdinBuf += chunk.toString('utf8');
    let idx = stdinBuf.indexOf('\n');
    while (idx !== -1) {
      const line = stdinBuf.slice(0, idx).trim();
      stdinBuf = stdinBuf.slice(idx + 1);
      idx = stdinBuf.indexOf('\n');
      if (line) {
        try {
          proc.receivedCommands.push(JSON.parse(line));
        } catch {}
      }
    }
  });

  proc.kill = (signal = 'SIGTERM') => {
    proc.killed = true;
    proc.killSignals.push(signal);
    return true;
  };

  proc.emitEvent = (obj) => {
    proc.stdout.write(`${JSON.stringify(obj)}\n`);
  };

  return proc;
}

describe('trayController CLI flags and headless detection', () => {
  it('parses --hidden, --no-tray, and env overrides accurately', () => {
    assert.deepEqual(parseServerCliFlags([], {}), {
      hidden: false,
      noTray: false,
      autoOpenDisabled: false,
    });
    assert.deepEqual(parseServerCliFlags(['--hidden'], {}), {
      hidden: true,
      noTray: false,
      autoOpenDisabled: true,
    });
    assert.deepEqual(parseServerCliFlags(['--no-tray'], {}), {
      hidden: false,
      noTray: true,
      autoOpenDisabled: false,
    });
    assert.deepEqual(
      parseServerCliFlags([], {
        AIRBRIDGE_HIDDEN: '1',
        AIRBRIDGE_NO_TRAY: '1',
      }),
      {
        hidden: true,
        noTray: true,
        autoOpenDisabled: true,
      },
    );
    assert.deepEqual(parseServerCliFlags([], { AUTO_OPEN: 'false' }), {
      hidden: false,
      noTray: false,
      autoOpenDisabled: true,
    });
  });

  it('skips tray cleanly on --no-tray, AIRBRIDGE_NO_TRAY=1, and headless Linux', () => {
    assert.deepEqual(
      shouldEnableTray({ platform: 'darwin', env: {}, argv: ['--no-tray'] }),
      { enabled: false, reason: 'disabled_by_flag' },
    );
    assert.deepEqual(
      shouldEnableTray({
        platform: 'win32',
        env: { AIRBRIDGE_NO_TRAY: '1' },
        argv: [],
      }),
      { enabled: false, reason: 'disabled_by_env' },
    );
    assert.deepEqual(
      shouldEnableTray({ platform: 'linux', env: {}, argv: [] }),
      { enabled: false, reason: 'headless_linux' },
    );
    assert.deepEqual(
      shouldEnableTray({
        platform: 'linux',
        env: { DISPLAY: ':0' },
        argv: [],
      }),
      { enabled: true, reason: null },
    );
    assert.deepEqual(
      shouldEnableTray({
        platform: 'linux',
        env: { WAYLAND_DISPLAY: 'wayland-0' },
        argv: [],
      }),
      { enabled: true, reason: null },
    );
    assert.deepEqual(
      shouldEnableTray({ platform: 'darwin', env: {}, argv: [] }),
      { enabled: true, reason: null },
    );
    assert.deepEqual(
      shouldEnableTray({ platform: 'win32', env: {}, argv: [] }),
      { enabled: true, reason: null },
    );
  });
});

describe('buildTrayMenuModel', () => {
  it('displays status, LAN URL, HTTPS URL, peer count, and hides room PIN from tooltip and labels', () => {
    const model = buildTrayMenuModel({
      info: {
        port: 5050,
        url: 'http://192.168.1.42:5050',
        httpsUrl: 'https://192.168.1.42:5443',
        connectedCount: 3,
        officeSecurity: {
          enabled: true,
          pin: '847291',
        },
      },
      autostartEnabled: true,
      restarting: false,
    });

    assert.match(model.tooltip, /Running/);
    assert.match(model.tooltip, /http:\/\/192\.168\.1\.42:5050/);
    assert.match(model.tooltip, /3 peers/);
    assert.equal(model.tooltip.includes('847291'), false);

    const labels = model.items.map((item) => item.label || '');
    for (const label of labels) {
      assert.equal(label.includes('847291'), false);
    }

    assert.ok(labels.includes('AirBridge Running'));
    assert.ok(labels.includes('LAN: http://192.168.1.42:5050'));
    assert.ok(labels.includes('HTTPS: https://192.168.1.42:5443'));
    assert.ok(labels.includes('Connected Peers: 3'));
    assert.ok(labels.includes('Open AirBridge'));
    assert.ok(labels.includes('Copy LAN URL'));
    assert.ok(labels.includes('Copy Room PIN'));

    const autostartItem = model.items.find((i) => i.id === 'toggle_autostart');
    assert.equal(autostartItem.type, 'checkbox');
    assert.equal(autostartItem.checked, true);
  });

  it('omits HTTPS URL and Copy Room PIN when disabled', () => {
    const model = buildTrayMenuModel({
      info: {
        port: 5050,
        url: 'http://192.168.1.42:5050',
        connectedCount: 0,
        officeSecurity: { enabled: false },
      },
      autostartEnabled: false,
    });

    const ids = model.items.map((i) => i.id).filter(Boolean);
    assert.equal(ids.includes('https_url_info'), false);
    assert.equal(ids.includes('copy_room_pin'), false);
  });
});

describe('hostRuntimeToken readHostRuntimeToken', () => {
  it('writes, reads, and removes the per-port runtime token file', () => {
    const dataDir = path.join(TMP_ROOT, 'token-roundtrip');
    writeHostRuntimeToken({
      appDataDir: dataDir,
      port: 5123,
      token: 'secret-host-token-abc',
      pid: process.pid,
    });

    const loaded = readHostRuntimeToken({ appDataDir: dataDir, port: 5123 });
    assert.ok(loaded);
    assert.equal(loaded.token, 'secret-host-token-abc');
    assert.equal(loaded.port, 5123);

    removeHostRuntimeToken({
      appDataDir: dataDir,
      port: 5123,
      pid: process.pid,
    });
    assert.equal(
      readHostRuntimeToken({ appDataDir: dataDir, port: 5123 }),
      null,
    );
  });
});

describe('createTrayController IPC and authenticated local API actions', () => {
  it('polls /api/info and executes all tray actions using host-token-<port>.json', async () => {
    const dataDir = path.join(TMP_ROOT, 'controller-api');
    const hostToken = 'host-token-xyz-999';
    let autostartState = false;
    let restartCalls = 0;
    let stopCalls = 0;

    const server = http.createServer((req, res) => {
      const providedToken = req.headers['x-airbridge-host-token'];
      if (req.url === '/api/info' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            port: server.address().port,
            url: `http://192.168.1.77:${server.address().port}`,
            httpsUrl: 'https://192.168.1.77:5443',
            connectedCount: 2,
            officeSecurity: {
              enabled: true,
              pin: providedToken === hostToken ? '654321' : undefined,
            },
          }),
        );
        return;
      }

      if (providedToken !== hostToken) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Forbidden' }));
        return;
      }

      if (
        req.url === '/api/network-settings/autostart' &&
        req.method === 'GET'
      ) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ enabled: autostartState, supported: true }));
        return;
      }

      if (
        req.url === '/api/network-settings/autostart' &&
        req.method === 'POST'
      ) {
        let raw = '';
        req.on('data', (c) => {
          raw += c;
        });
        req.on('end', () => {
          const parsed = JSON.parse(raw || '{}');
          autostartState = Boolean(parsed.enabled);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true, enabled: autostartState }));
        });
        return;
      }

      if (
        req.url === '/api/network-settings/restart' &&
        req.method === 'POST'
      ) {
        restartCalls += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            success: true,
            restarting: true,
            targetRuntime: { httpPort: server.address().port },
          }),
        );
        return;
      }

      if (req.url === '/api/network-settings/stop' && req.method === 'POST') {
        stopCalls += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, stopping: true }));
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    writeHostRuntimeToken({
      appDataDir: dataDir,
      port,
      token: hostToken,
      pid: process.pid,
    });

    const fakeProc = createFakeTrayProcess();
    const openedUrls = [];
    const copiedTexts = [];
    const warnings = [];

    const controller = createTrayController({
      getPort: () => port,
      appDataDir: dataDir,
      platform: 'darwin',
      env: {},
      argv: [],
      pollIntervalMs: 0,
      helperPath: '/fake/airbridge-tray',
      spawnImpl: () => fakeProc,
      openUrlImpl: (url) => openedUrls.push(url),
      writeClipboardImpl: (text) => {
        copiedTexts.push(text);
        return true;
      },
      logger: { warn: (msg) => warnings.push(msg) },
    });

    try {
      const startResult = controller.start();
      assert.equal(startResult.started, true);

      fakeProc.emitEvent({ type: 'ready', backend: 'nsstatusbar' });
      await controller.refresh();

      assert.equal(controller.isReady(), true);
      assert.ok(fakeProc.receivedCommands.length >= 1);
      const lastUpdate =
        fakeProc.receivedCommands[fakeProc.receivedCommands.length - 1];
      assert.equal(lastUpdate.type, 'update');
      assert.match(lastUpdate.tooltip, /192\.168\.1\.77/);
      assert.equal(lastUpdate.tooltip.includes('654321'), false);

      await controller.handleAction('open_dashboard');
      assert.deepEqual(openedUrls, [`http://localhost:${port}`]);

      await controller.handleAction('copy_lan_url');
      assert.equal(copiedTexts[0], `http://192.168.1.77:${port}`);

      await controller.handleAction('copy_room_pin');
      assert.equal(copiedTexts[1], '654321');

      await controller.handleAction('toggle_autostart');
      assert.equal(autostartState, true);

      await controller.handleAction('restart_server');
      assert.equal(restartCalls, 1);

      await controller.handleAction('quit_airbridge');
      assert.equal(stopCalls, 1);

      controller.stop();
      assert.equal(controller.isRunning(), false);
      assert.ok(
        fakeProc.receivedCommands.some((cmd) => cmd.type === 'quit'),
        'Expected quit command sent to tray helper',
      );
      assert.deepEqual(fakeProc.killSignals, ['SIGTERM']);
      assert.equal(warnings.length, 0);
    } finally {
      controller.stop();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('logs at most one warning on missing helper, unavailable protocol, or crash without failing', () => {
    const warnings1 = [];
    const missingCtrl = createTrayController({
      platform: 'darwin',
      env: {},
      argv: [],
      projectRoot: path.join(TMP_ROOT, 'empty-root'),
      logger: { warn: (msg) => warnings1.push(msg) },
    });
    const res1 = missingCtrl.start();
    assert.equal(res1.started, false);
    assert.equal(res1.reason, 'helper_not_found');
    assert.equal(warnings1.length, 1);

    const warnings2 = [];
    const fakeProc = createFakeTrayProcess();
    const crashCtrl = createTrayController({
      platform: 'linux',
      env: { DISPLAY: ':0' },
      argv: [],
      pollIntervalMs: 0,
      helperPath: '/fake/airbridge-tray',
      spawnImpl: () => fakeProc,
      logger: { warn: (msg) => warnings2.push(msg) },
    });
    assert.equal(crashCtrl.start().started, true);
    fakeProc.emitEvent({ type: 'unavailable', reason: 'No tray daemon' });
    fakeProc.emit('exit', 1, null);
    assert.equal(warnings2.length, 1);
    assert.equal(crashCtrl.isRunning(), false);
  });

  it('uses in-process getters with zero HTTP polls or disk token reads on idle ticks and caches autostart', async () => {
    let requestCalls = 0;
    let diskTokenReads = 0;
    let autostartReads = 0;
    const trayInfoCalls = [];
    let autostartState = false;
    let postedAutostartPayload = null;
    const copiedTexts = [];

    const fakeProc = createFakeTrayProcess();
    const controller = createTrayController({
      getPort: () => 5050,
      appDataDir: path.join(TMP_ROOT, 'in-process-unused-dir'),
      platform: 'darwin',
      env: {},
      argv: [],
      pollIntervalMs: 0,
      helperPath: '/fake/airbridge-tray',
      spawnImpl: () => fakeProc,
      readHostTokenImpl: () => {
        diskTokenReads += 1;
        return { token: 'should-not-be-read-from-disk' };
      },
      getHostToken: () => 'in-memory-host-secret',
      getTrayInfo: ({ includePin = false } = {}) => {
        trayInfoCalls.push({ includePin });
        return {
          port: 5050,
          url: 'http://192.168.1.99:5050',
          httpsUrl: 'https://192.168.1.99:5443',
          connectedCount: 4,
          officeSecurity: {
            enabled: true,
            ...(includePin ? { pin: '918273' } : {}),
          },
        };
      },
      getAutostartStatus: async () => {
        autostartReads += 1;
        return { enabled: autostartState, supported: true };
      },
      requestLocalApi: async (req) => {
        requestCalls += 1;
        if (
          req.method === 'POST' &&
          req.pathname === '/api/network-settings/autostart'
        ) {
          assert.equal(req.token, 'in-memory-host-secret');
          postedAutostartPayload = req.body;
          autostartState = Boolean(req.body.enabled);
          return {
            ok: true,
            status: 200,
            data: { success: true, enabled: autostartState },
          };
        }
        throw new Error(
          `Unexpected local API call: ${req.method} ${req.pathname}`,
        );
      },
      writeClipboardImpl: (text) => {
        copiedTexts.push(text);
        return true;
      },
    });

    try {
      assert.equal(controller.start().started, true);
      fakeProc.emitEvent({ type: 'ready', backend: 'nsstatusbar' });
      await controller.refresh();

      // Run multiple idle refresh ticks
      await controller.refresh();
      await controller.refresh();
      await controller.refresh();

      assert.equal(requestCalls, 0, 'Idle ticks must not issue HTTP requests');
      assert.equal(
        diskTokenReads,
        0,
        'Idle ticks must not read host token from disk',
      );
      assert.equal(
        autostartReads,
        1,
        'Autostart status must be loaded once and cached across idle ticks',
      );

      // Copy LAN URL and Room PIN via in-process getter
      await controller.handleAction('copy_lan_url');
      await controller.handleAction('copy_room_pin');
      assert.deepEqual(copiedTexts, ['http://192.168.1.99:5050', '918273']);
      assert.equal(requestCalls, 0);
      assert.equal(diskTokenReads, 0);
      assert.equal(
        trayInfoCalls.filter((c) => c.includePin).length,
        1,
        'PIN should only be requested during copy_room_pin',
      );

      // Ensure PIN never leaked to tray helper commands
      for (const cmd of fakeProc.receivedCommands) {
        assert.equal(JSON.stringify(cmd).includes('918273'), false);
      }

      // Toggling autostart via tray menu uses in-memory token and updates checkbox
      await controller.handleAction('toggle_autostart');
      assert.deepEqual(postedAutostartPayload, { enabled: true });
      assert.equal(diskTokenReads, 0);
      let latestUpdate =
        fakeProc.receivedCommands[fakeProc.receivedCommands.length - 1];
      let autostartItem = latestUpdate.items.find(
        (i) => i.id === 'toggle_autostart',
      );
      assert.equal(autostartItem.checked, true);

      // Updating autostart externally via setAutostartEnabled updates checkbox without re-polling
      const readsBeforeExternalUpdate = autostartReads;
      controller.setAutostartEnabled(false);
      await controller.refresh();
      assert.equal(autostartReads, readsBeforeExternalUpdate);
      latestUpdate =
        fakeProc.receivedCommands[fakeProc.receivedCommands.length - 1];
      autostartItem = latestUpdate.items.find(
        (i) => i.id === 'toggle_autostart',
      );
      assert.equal(autostartItem.checked, false);
    } finally {
      controller.stop();
    }
  });

  it('prevents overlapping refreshes when poll interval (20 ms) is shorter than refresh latency (75 ms)', async () => {
    let activeRefreshes = 0;
    let maxConcurrentRefreshes = 0;
    let totalRefreshes = 0;

    const fakeProc = createFakeTrayProcess();
    const controller = createTrayController({
      getPort: () => 5050,
      platform: 'darwin',
      env: {},
      argv: [],
      pollIntervalMs: 20,
      helperPath: '/fake/airbridge-tray',
      spawnImpl: () => fakeProc,
      getTrayInfo: async () => {
        activeRefreshes += 1;
        totalRefreshes += 1;
        if (activeRefreshes > maxConcurrentRefreshes) {
          maxConcurrentRefreshes = activeRefreshes;
        }
        try {
          await new Promise((resolve) => setTimeout(resolve, 75));
          return {
            port: 5050,
            url: 'http://192.168.1.50:5050',
            httpsUrl: null,
            connectedCount: 1,
            officeSecurity: { enabled: false },
          };
        } finally {
          activeRefreshes -= 1;
        }
      },
      getAutostartStatus: async () => ({ enabled: false }),
      getHostToken: () => 'in-memory-token',
    });

    try {
      assert.equal(controller.start().started, true);
      await new Promise((resolve) => setTimeout(resolve, 260));
      assert.equal(
        maxConcurrentRefreshes,
        1,
        `Expected at most 1 concurrent refresh, observed ${maxConcurrentRefreshes}`,
      );
      assert.ok(
        totalRefreshes >= 2 && totalRefreshes <= 5,
        `Expected sequential non-overlapping refreshes, observed ${totalRefreshes}`,
      );
    } finally {
      controller.stop();
    }
  });

  it('updates tray autostart checkbox when POST /api/network-settings/autostart notifies onAutostartChanged', async () => {
    const express = require('express');
    const {
      createNetworkSettingsRouter,
    } = require('../routes/networkSettings');
    const { BOOT_HOST_SECRET } = require('../middleware/auth');

    let persistedAutostart = false;
    let autostartStatusCalls = 0;
    const fakeProc = createFakeTrayProcess();

    const controller = createTrayController({
      getPort: () => 5050,
      platform: 'darwin',
      env: {},
      argv: [],
      pollIntervalMs: 0,
      helperPath: '/fake/airbridge-tray',
      spawnImpl: () => fakeProc,
      getTrayInfo: () => ({
        port: 5050,
        url: 'http://192.168.1.55:5050',
        httpsUrl: null,
        connectedCount: 0,
        officeSecurity: { enabled: false },
      }),
      getAutostartStatus: async () => {
        autostartStatusCalls += 1;
        return { enabled: persistedAutostart, supported: true };
      },
      getHostToken: () => BOOT_HOST_SECRET,
    });

    const app = express();
    app.use(express.json());
    app.use(
      '/api',
      createNetworkSettingsRouter({
        stateStore: { getState: () => ({ networkSettings: {} }) },
        getNetworkIps: () => ({
          primaryIp: '127.0.0.1',
          allIps: ['127.0.0.1'],
        }),
        getHttpPort: () => 5050,
        getHttpsPort: () => null,
        broadcast: () => {},
        serverLifecycle: { isTransitioning: () => false },
        autostart: {
          getAutostartStatus: async () => ({
            enabled: persistedAutostart,
            supported: true,
          }),
          enableAutostart: async () => {
            persistedAutostart = true;
            return { enabled: true, platform: 'linux', method: 'systemd' };
          },
          disableAutostart: async () => {
            persistedAutostart = false;
            return { enabled: false, platform: 'linux', method: 'systemd' };
          },
        },
        onAutostartChanged: (enabled) => {
          controller.setAutostartEnabled(enabled);
        },
      }),
    );

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    try {
      assert.equal(controller.start().started, true);
      fakeProc.emitEvent({ type: 'ready', backend: 'nsstatusbar' });
      await controller.refresh();
      assert.equal(autostartStatusCalls, 1);

      const res = await fetch(
        `http://127.0.0.1:${port}/api/network-settings/autostart`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-host-token': BOOT_HOST_SECRET,
          },
          body: JSON.stringify({ enabled: true }),
        },
      );
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.enabled, true);

      const latestUpdate =
        fakeProc.receivedCommands[fakeProc.receivedCommands.length - 1];
      const autostartItem = latestUpdate.items.find(
        (i) => i.id === 'toggle_autostart',
      );
      assert.equal(autostartItem.checked, true);

      // Subsequent idle ticks do not poll autostart status
      await controller.refresh();
      assert.equal(autostartStatusCalls, 1);
    } finally {
      controller.stop();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('native Linux tray helper build and headless smoke test', () => {
  it(
    'compiles a lightweight binary and exits cleanly without DISPLAY/WAYLAND_DISPLAY',
    { skip: process.platform !== 'linux' },
    () => {
      const repoRoot = path.resolve(__dirname, '../..');
      const buildScript = path.join(
        repoRoot,
        'tools',
        'tray-helper',
        'build.mjs',
      );
      const outBin = path.join(TMP_ROOT, 'airbridge-tray-linux-smoke');

      const buildRes = spawnSync(
        process.execPath,
        [buildScript, '--target', 'linux-x64', '--out', outBin],
        { encoding: 'utf8' },
      );
      assert.equal(buildRes.status, 0, buildRes.stderr || buildRes.stdout);

      const sizeBytes = fs.statSync(outBin).size;
      assert.ok(
        sizeBytes > 0 && sizeBytes < 256 * 1024,
        `Expected lightweight tray helper (<256 KB), got ${sizeBytes} bytes`,
      );

      const headlessEnv = { ...process.env };
      delete headlessEnv.DISPLAY;
      delete headlessEnv.WAYLAND_DISPLAY;
      const runRes = spawnSync(outBin, [], {
        env: headlessEnv,
        encoding: 'utf8',
        timeout: 5000,
      });
      assert.equal(runRes.status, 0, runRes.stderr);
      const parsed = JSON.parse(runRes.stdout.trim());
      assert.equal(parsed.type, 'unavailable');
    },
  );
});

describe('duplicate instance detection with --hidden', () => {
  it('exits 0 cleanly when an existing AirBridge instance is already running on the target port', async () => {
    const fakeExisting = http.createServer((req, res) => {
      if (req.url === '/api/info') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            primaryIp: '127.0.0.1',
            url: `http://127.0.0.1:${fakeExisting.address().port}`,
            downloadsDir: TMP_ROOT,
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise((resolve) => fakeExisting.listen(0, '0.0.0.0', resolve));
    const port = fakeExisting.address().port;

    try {
      const serverEntry = path.resolve(__dirname, '../index.js');
      const childRes = await new Promise((resolve, reject) => {
        const child = spawn(
          process.execPath,
          [serverEntry, '--hidden', '--no-tray'],
          {
            env: {
              ...process.env,
              PORT: String(port),
              DISABLE_HTTPS: '1',
              AIRBRIDGE_DATA_DIR: path.join(TMP_ROOT, 'dup-data'),
              AIRBRIDGE_UPLOADS_DIR: path.join(TMP_ROOT, 'dup-uploads'),
              AIRBRIDGE_DISABLE_CLIPBOARD_POLL: '1',
            },
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        );
        let stdout = '';
        let stderr = '';
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          reject(new Error('Timed out waiting for duplicate server process'));
        }, 10000);
        child.stdout.on('data', (chunk) => {
          stdout += chunk.toString('utf8');
        });
        child.stderr.on('data', (chunk) => {
          stderr += chunk.toString('utf8');
        });
        child.on('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
        child.on('close', (status) => {
          clearTimeout(timer);
          resolve({ status, stdout, stderr });
        });
      });
      assert.equal(childRes.status, 0, childRes.stderr || childRes.stdout);
      assert.match(childRes.stdout, /ALREADY running/i);
      assert.doesNotMatch(
        childRes.stdout,
        /Opening AirBridge in your browser/i,
      );
    } finally {
      fakeExisting.closeAllConnections?.();
      await new Promise((resolve) => fakeExisting.close(resolve));
    }
  });
});
