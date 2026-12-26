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
  defaultWriteClipboard,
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

  it('surfaces transient feedbackMessage in status header and tooltip without leaking room PIN', () => {
    const model = buildTrayMenuModel({
      info: {
        port: 5050,
        url: 'http://192.168.1.42:5050',
        connectedCount: 1,
        officeSecurity: { enabled: true, pin: '991122' },
      },
      autostartEnabled: false,
      restarting: false,
      feedbackMessage: 'Failed to copy Room PIN (991122)',
    });

    assert.match(model.tooltip, /Failed to copy Room PIN/);
    assert.equal(model.tooltip.includes('991122'), false);
    const statusHeader = model.items.find((i) => i.id === 'status_header');
    assert.match(statusHeader.label, /Failed to copy Room PIN/);
    assert.equal(statusHeader.label.includes('991122'), false);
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

  it('returns null on missing files or malformed JSON and preserves defaults in readHostRuntimeToken', () => {
    const dataDir = path.join(TMP_ROOT, 'token-edge-cases');
    fs.mkdirSync(dataDir, { recursive: true });

    // Missing file
    assert.equal(
      readHostRuntimeToken({ appDataDir: dataDir, port: 5124 }),
      null,
    );

    // Malformed JSON
    const malformedPath = path.join(dataDir, 'host-token-5125.json');
    fs.writeFileSync(malformedPath, '{not valid json', 'utf8');
    assert.equal(
      readHostRuntimeToken({ appDataDir: dataDir, port: 5125 }),
      null,
    );

    // Empty token
    const emptyTokenPath = path.join(dataDir, 'host-token-5126.json');
    fs.writeFileSync(
      emptyTokenPath,
      JSON.stringify({ token: '', port: 5126, pid: process.pid }),
      'utf8',
    );
    assert.equal(
      readHostRuntimeToken({ appDataDir: dataDir, port: 5126 }),
      null,
    );

    // Missing port and updatedAt fall back to input port and null
    const minimalPath = path.join(dataDir, 'host-token-5127.json');
    fs.writeFileSync(
      minimalPath,
      JSON.stringify({ token: 'non-hex-token-ok' }),
      'utf8',
    );
    assert.deepEqual(
      readHostRuntimeToken({ appDataDir: dataDir, port: 5127 }),
      {
        token: 'non-hex-token-ok',
        port: 5127,
        pid: null,
        updatedAt: null,
        filePath: minimalPath,
      },
    );
  });

  it('handles missing files, PID mismatch, and malformed JSON in removeHostRuntimeToken', () => {
    const dataDir = path.join(TMP_ROOT, 'token-remove-edge-cases');
    fs.mkdirSync(dataDir, { recursive: true });

    // Missing file returns false (ENOENT)
    assert.equal(
      removeHostRuntimeToken({
        appDataDir: dataDir,
        port: 5128,
        pid: process.pid,
      }),
      false,
    );

    // Mismatched PID returns false and keeps the file
    const pidPath = writeHostRuntimeToken({
      appDataDir: dataDir,
      port: 5129,
      token: 'secret-host-token-pid',
      pid: process.pid + 1,
    });
    assert.equal(
      removeHostRuntimeToken({
        appDataDir: dataDir,
        port: 5129,
        pid: process.pid,
      }),
      false,
    );
    assert.equal(fs.existsSync(pidPath), true);

    // Malformed JSON still unlinks the file and returns true
    const malformedPath = path.join(dataDir, 'host-token-5130.json');
    fs.writeFileSync(malformedPath, '{corrupted', 'utf8');
    assert.equal(
      removeHostRuntimeToken({
        appDataDir: dataDir,
        port: 5130,
        pid: process.pid,
      }),
      true,
    );
    assert.equal(fs.existsSync(malformedPath), false);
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

  it('logs warnings and surfaces transient feedback on missing tokens, clipboard errors, autostart failures, and restart failures', async () => {
    const fakeProc = createFakeTrayProcess();
    const warnings = [];
    const secretToken = 'super-secret-host-token-123';
    const secretPin = '445566';
    let currentToken = null;
    let clipboardOutcome = false;
    let autostartStatus = 500;
    let restartMode = 'http_error';

    const controller = createTrayController({
      getPort: () => 5050,
      appDataDir: path.join(TMP_ROOT, 'feedback-test'),
      platform: 'darwin',
      env: {},
      argv: [],
      pollIntervalMs: 0,
      feedbackDurationMs: 40,
      helperPath: '/fake/airbridge-tray',
      spawnImpl: () => fakeProc,
      readHostTokenImpl: () => (currentToken ? { token: currentToken } : null),
      writeClipboardImpl: async () => clipboardOutcome,
      requestLocalApi: async ({ method, pathname }) => {
        if (pathname === '/api/info') {
          return {
            ok: true,
            status: 200,
            data: {
              port: 5050,
              url: 'http://192.168.1.99:5050',
              connectedCount: 1,
              officeSecurity: { enabled: true, pin: secretPin },
            },
          };
        }
        if (
          pathname === '/api/network-settings/autostart' &&
          method === 'GET'
        ) {
          return { ok: true, status: 200, data: { enabled: false } };
        }
        if (
          pathname === '/api/network-settings/autostart' &&
          method === 'POST'
        ) {
          return {
            ok: autostartStatus >= 200 && autostartStatus < 300,
            status: autostartStatus,
            data: { error: 'LaunchAgent write failed' },
          };
        }
        if (pathname === '/api/network-settings/restart') {
          if (restartMode === 'throw') {
            throw new Error(
              `Connection refused with ${secretToken} and ${secretPin}`,
            );
          }
          return {
            ok: false,
            status: 409,
            data: { error: 'Port already in use' },
          };
        }
        if (pathname === '/api/network-settings/stop') {
          return { ok: false, status: 503, data: { error: 'Unavailable' } };
        }
        return { ok: false, status: 404, data: null };
      },
      logger: { warn: (msg) => warnings.push(msg) },
    });

    const getLastUpdate = () => {
      const updates = fakeProc.receivedCommands.filter(
        (cmd) => cmd.type === 'update',
      );
      return updates[updates.length - 1];
    };

    try {
      assert.equal(controller.start().started, true);
      await controller.refresh();

      // 1. Missing token surfaces feedback and logs warnings instead of silently returning.
      await controller.handleAction('toggle_autostart');
      assert.match(getLastUpdate().tooltip, /Host auth token unavailable/);
      assert.ok(
        warnings.some(
          (w) =>
            w.includes('toggle_autostart') && w.includes('missing_host_token'),
        ),
      );

      await controller.handleAction('restart_server');
      const restartItemAfterMissingToken = getLastUpdate().items.find(
        (i) => i.id === 'restart_server',
      );
      assert.equal(restartItemAfterMissingToken.enabled, true);

      await controller.handleAction('quit_airbridge');
      assert.ok(
        warnings.some(
          (w) =>
            w.includes('quit_airbridge') && w.includes('missing_host_token'),
        ),
      );

      await controller.handleAction('copy_room_pin');
      assert.ok(
        warnings.some(
          (w) =>
            w.includes('copy_room_pin') && w.includes('missing_host_token'),
        ),
      );

      // Provide host token for authenticated failure cases.
      currentToken = secretToken;

      // 2. Clipboard write failures on copy_lan_url and copy_room_pin.
      clipboardOutcome = false;
      await controller.handleAction('copy_lan_url');
      assert.match(getLastUpdate().tooltip, /Failed to copy LAN URL/);
      assert.ok(
        warnings.some(
          (w) =>
            w.includes('copy_lan_url') && w.includes('clipboard_write_failed'),
        ),
      );

      await controller.handleAction('copy_room_pin');
      assert.match(getLastUpdate().tooltip, /Failed to copy Room PIN/);
      assert.ok(
        warnings.some(
          (w) =>
            w.includes('copy_room_pin') && w.includes('clipboard_write_failed'),
        ),
      );

      // 3. Autostart non-2xx error.
      autostartStatus = 500;
      await controller.handleAction('toggle_autostart');
      assert.match(
        getLastUpdate().tooltip,
        /Failed to update Launch at Startup/,
      );
      assert.ok(
        warnings.some(
          (w) => w.includes('toggle_autostart') && w.includes('status=500'),
        ),
      );

      // 4. Restart non-2xx error clears restarting state and re-enables Restart Server.
      restartMode = 'http_error';
      await controller.handleAction('restart_server');
      let lastUpdate = getLastUpdate();
      assert.match(lastUpdate.tooltip, /Failed to restart server/);
      assert.equal(
        lastUpdate.items.find((i) => i.id === 'restart_server').enabled,
        true,
      );
      assert.ok(
        warnings.some(
          (w) => w.includes('restart_server') && w.includes('status=409'),
        ),
      );

      // 5. Restart thrown error clears restarting state, re-enables Restart Server, and redacts secrets.
      restartMode = 'throw';
      await controller.handleAction('restart_server');
      lastUpdate = getLastUpdate();
      assert.match(lastUpdate.tooltip, /Failed to restart server/);
      assert.equal(
        lastUpdate.items.find((i) => i.id === 'restart_server').enabled,
        true,
      );

      // 6. Quit non-2xx error logs warning and shows feedback.
      await controller.handleAction('quit_airbridge');
      assert.match(getLastUpdate().tooltip, /Failed to quit AirBridge/);

      // Ensure no PIN or host runtime token leaked to warnings, tooltips, or labels.
      for (const msg of warnings) {
        assert.equal(msg.includes(secretToken), false);
        assert.equal(msg.includes(secretPin), false);
      }
      for (const cmd of fakeProc.receivedCommands) {
        const serialized = JSON.stringify(cmd);
        assert.equal(serialized.includes(secretToken), false);
        assert.equal(serialized.includes(secretPin), false);
      }

      // 7. Transient feedback expires automatically and restores normal running status.
      await new Promise((resolve) => setTimeout(resolve, 90));
      const restored = getLastUpdate();
      assert.match(restored.tooltip, /Running/);
      assert.equal(
        restored.items.find((i) => i.id === 'status_header').label,
        'AirBridge Running',
      );
    } finally {
      controller.stop();
    }
  });

  it('defaultWriteClipboard falls back across Linux clipboard utilities and returns false when all fail', async () => {
    const attempted = [];
    const fallbackOk = await defaultWriteClipboard('http://192.168.1.5:5050', {
      platform: 'linux',
      env: { WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':0' },
      spawn: (cmd) => {
        attempted.push(cmd);
        const proc = new EventEmitter();
        proc.unref = () => {};
        proc.stdin = Object.assign(new EventEmitter(), {
          end: () => {
            if (cmd === 'wl-copy') {
              setImmediate(() => proc.emit('error', new Error('ENOENT')));
            } else {
              setImmediate(() => proc.emit('close', 0, null));
            }
          },
        });
        return proc;
      },
    });
    assert.equal(fallbackOk, true);
    assert.deepEqual(attempted, ['wl-copy', 'xclip']);

    const allFailed = await defaultWriteClipboard('http://192.168.1.5:5050', {
      platform: 'linux',
      env: { DISPLAY: ':0' },
      spawn: () => {
        const proc = new EventEmitter();
        proc.unref = () => {};
        proc.stdin = Object.assign(new EventEmitter(), {
          end: () => {
            setImmediate(() => proc.emit('close', 1, null));
          },
        });
        return proc;
      },
    });
    assert.equal(allFailed, false);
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

describe('createTrayController event-driven in-process updates and coalescing', () => {
  it('uses in-process snapshot without HTTP polling or disk token reads and updates immediately on state changes', async () => {
    let httpCalls = 0;
    let tokenReads = 0;
    let autostartChecks = 0;
    let snapshotCalls = 0;

    const state = {
      port: 5050,
      url: 'http://192.168.1.42:5050',
      httpsUrl: 'https://192.168.1.42:5443',
      connectedCount: 0,
      officeSecurity: { enabled: false, pin: '774411' },
    };

    const fakeProc = createFakeTrayProcess();
    const copiedTexts = [];

    const controller = createTrayController({
      getPort: () => state.port,
      appDataDir: path.join(TMP_ROOT, 'inproc-unused'),
      platform: 'darwin',
      env: {},
      argv: [],
      refreshDebounceMs: 15,
      fallbackPollIntervalMs: 60000,
      helperPath: '/fake/airbridge-tray',
      spawnImpl: () => fakeProc,
      getStateSnapshot: () => {
        snapshotCalls += 1;
        return {
          port: state.port,
          url: state.url,
          httpsUrl: state.httpsUrl,
          connectedCount: state.connectedCount,
          officeSecurity: { ...state.officeSecurity },
        };
      },
      getAutostartStatus: async () => {
        autostartChecks += 1;
        return { enabled: false, supported: true };
      },
      getHostToken: () => 'in-memory-host-token',
      requestLocalApi: async () => {
        httpCalls += 1;
        throw new Error('Unexpected HTTP poll in in-process mode');
      },
      readHostTokenImpl: () => {
        tokenReads += 1;
        throw new Error('Unexpected sync disk token read in in-process mode');
      },
      writeClipboardImpl: (text) => {
        copiedTexts.push(text);
        return true;
      },
    });

    try {
      const startRes = controller.start();
      assert.equal(startRes.started, true);
      await new Promise((resolve) => setTimeout(resolve, 30));

      assert.equal(httpCalls, 0);
      assert.equal(tokenReads, 0);
      assert.equal(autostartChecks, 1);
      assert.equal(snapshotCalls, 1);
      assert.equal(fakeProc.receivedCommands.length, 1);
      assert.match(fakeProc.receivedCommands[0].tooltip, /0 peers/);

      // Peer connects
      const peerStart = Date.now();
      state.connectedCount = 2;
      controller.scheduleRefresh();
      await new Promise((resolve) => setTimeout(resolve, 40));
      assert.ok(Date.now() - peerStart < 250);
      let latest =
        fakeProc.receivedCommands[fakeProc.receivedCommands.length - 1];
      assert.match(latest.tooltip, /2 peers/);
      assert.equal(autostartChecks, 1, 'Autostart should not be re-polled');

      // Office security enabled
      state.officeSecurity = { enabled: true, pin: '774411' };
      controller.scheduleRefresh();
      await new Promise((resolve) => setTimeout(resolve, 40));
      latest = fakeProc.receivedCommands[fakeProc.receivedCommands.length - 1];
      assert.ok(
        latest.items.some((item) => item.id === 'copy_room_pin'),
        'Expected Copy Room PIN menu item after enabling office security',
      );
      assert.equal(latest.tooltip.includes('774411'), false);
      for (const item of latest.items) {
        assert.equal(String(item.label || '').includes('774411'), false);
      }

      // Copy room PIN in-process without HTTP or disk token read
      await controller.handleAction('copy_room_pin');
      assert.equal(copiedTexts[0], '774411');

      // Autostart toggled via server notification (no filesystem check)
      controller.setAutostartEnabled(true);
      await new Promise((resolve) => setTimeout(resolve, 40));
      latest = fakeProc.receivedCommands[fakeProc.receivedCommands.length - 1];
      const autostartItem = latest.items.find(
        (item) => item.id === 'toggle_autostart',
      );
      assert.equal(autostartItem.checked, true);
      assert.equal(autostartChecks, 1);

      // Port rebind updates menu immediately
      state.port = 5060;
      state.url = 'http://192.168.1.42:5060';
      controller.updatePort(5060);
      await new Promise((resolve) => setTimeout(resolve, 30));
      latest = fakeProc.receivedCommands[fakeProc.receivedCommands.length - 1];
      assert.match(latest.tooltip, /192\.168\.1\.42:5060/);

      // Idle check: zero HTTP requests and zero disk token reads
      assert.equal(httpCalls, 0);
      assert.equal(tokenReads, 0);
    } finally {
      controller.stop();
    }
  });

  it('coalesces 50 rapid state notifications with at most 1 refresh in flight at a time', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    let totalExecutions = 0;
    let peerCount = 0;

    const fakeProc = createFakeTrayProcess();

    const controller = createTrayController({
      getPort: () => 5050,
      platform: 'darwin',
      env: {},
      argv: [],
      fallbackPollIntervalMs: 0,
      refreshDebounceMs: 20,
      helperPath: '/fake/airbridge-tray',
      spawnImpl: () => fakeProc,
      getStateSnapshot: async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        totalExecutions += 1;
        await new Promise((resolve) => setTimeout(resolve, 25));
        const currentPeers = peerCount;
        inFlight -= 1;
        return {
          port: 5050,
          url: 'http://192.168.1.50:5050',
          connectedCount: currentPeers,
          officeSecurity: { enabled: false },
        };
      },
    });

    try {
      assert.equal(controller.start().started, true);
      await new Promise((resolve) => setTimeout(resolve, 40));

      const executionsBeforeBurst = totalExecutions;
      for (let i = 1; i <= 50; i += 1) {
        peerCount = i;
        controller.scheduleRefresh();
      }

      // Wait for debounce + single async refresh pass
      await new Promise((resolve) => setTimeout(resolve, 100));

      assert.equal(maxInFlight, 1, 'Expected at most 1 refresh in flight');
      assert.equal(
        totalExecutions - executionsBeforeBurst,
        1,
        'Expected 50 rapid notifications to coalesce into 1 refresh pass',
      );
      const latest =
        fakeProc.receivedCommands[fakeProc.receivedCommands.length - 1];
      assert.match(latest.tooltip, /50 peers/);

      // Also verify concurrent direct refresh() calls never overlap
      peerCount = 51;
      const p1 = controller.refresh();
      peerCount = 52;
      const p2 = controller.refresh();
      peerCount = 53;
      const p3 = controller.refresh();
      await Promise.all([p1, p2, p3]);

      assert.equal(maxInFlight, 1);
      const afterDirect =
        fakeProc.receivedCommands[fakeProc.receivedCommands.length - 1];
      assert.match(afterDirect.tooltip, /53 peers/);
    } finally {
      controller.stop();
    }
  });

  it('reflects external LAN IP changes on low-frequency fallback timer and immediately on copy_lan_url', async () => {
    let currentIp = '192.168.1.10';
    const copiedTexts = [];
    const fakeProc = createFakeTrayProcess();

    const controller = createTrayController({
      getPort: () => 5050,
      platform: 'darwin',
      env: {},
      argv: [],
      fallbackPollIntervalMs: 60,
      refreshDebounceMs: 10,
      helperPath: '/fake/airbridge-tray',
      spawnImpl: () => fakeProc,
      getStateSnapshot: () => ({
        port: 5050,
        url: `http://${currentIp}:5050`,
        connectedCount: 1,
        officeSecurity: { enabled: false },
      }),
      writeClipboardImpl: (text) => {
        copiedTexts.push(text);
        return true;
      },
    });

    try {
      assert.equal(controller.start().started, true);
      await new Promise((resolve) => setTimeout(resolve, 25));
      assert.match(
        fakeProc.receivedCommands[fakeProc.receivedCommands.length - 1].tooltip,
        /192\.168\.1\.10:5050/,
      );

      // External DHCP IP change picked up by fallback timer
      currentIp = '10.0.0.88';
      await new Promise((resolve) => setTimeout(resolve, 90));
      assert.match(
        fakeProc.receivedCommands[fakeProc.receivedCommands.length - 1].tooltip,
        /10\.0\.0\.88:5050/,
      );

      // Immediate pickup on copy_lan_url without waiting for timer
      currentIp = '172.16.4.20';
      await controller.handleAction('copy_lan_url');
      assert.equal(copiedTexts[0], 'http://172.16.4.20:5050');
      assert.match(
        fakeProc.receivedCommands[fakeProc.receivedCommands.length - 1].tooltip,
        /172\.16\.4\.20:5050/,
      );
    } finally {
      controller.stop();
    }
  });

  it('notifies callbacks from networkSettings autostart and office configure routes', async () => {
    const express = require('express');
    const {
      createNetworkSettingsRouter,
    } = require('../routes/networkSettings');
    const { createOfficeRouter } = require('../routes/office');
    const { BOOT_HOST_SECRET } = require('../middleware/auth');

    const autostartEvents = [];
    const officeSecurityEvents = [];
    const mockState = {
      networkSettings: {},
      officeSecurity: { enabled: false, pin: '123456', requireApproval: false },
      approvedDevices: [],
      pendingApprovalRequests: [],
    };
    const mockStateStore = {
      getState: () => mockState,
      save: async () => {},
    };

    const app = express();
    app.use(express.json());
    app.use(
      '/api',
      createNetworkSettingsRouter({
        stateStore: mockStateStore,
        getNetworkIps: () => ({
          primaryIp: '192.168.1.42',
          allIps: ['192.168.1.42'],
          allIgnored: false,
        }),
        getHttpPort: () => 5050,
        getHttpsPort: () => null,
        broadcast: () => {},
        serverLifecycle: {},
        autostart: {
          getAutostartStatus: async () => ({
            enabled: false,
            supported: true,
            platform: 'darwin',
            method: 'launchd',
          }),
          enableAutostart: async () => ({
            enabled: true,
            supported: true,
            platform: 'darwin',
            method: 'launchd',
          }),
          disableAutostart: async () => ({
            enabled: false,
            supported: true,
            platform: 'darwin',
            method: 'launchd',
          }),
        },
        onAutostartUpdated: (enabled) => autostartEvents.push(enabled),
      }),
    );
    app.use(
      '/api/office',
      createOfficeRouter({
        stateStore: mockStateStore,
        broadcast: () => {},
        isRoomFullForDevice: () => ({ full: false }),
        kickDeviceById: () => {},
        getCertInfo: () => null,
        getUniqueDevices: () => [],
        getLiveDeviceById: () => null,
        getRoomDirectoryWithStatus: () => [],
        broadcastDevicesList: () => {},
        onOfficeSecurityUpdated: (sec) =>
          officeSecurityEvents.push({ enabled: sec.enabled }),
      }),
    );

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    try {
      const autoRes = await fetch(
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
      assert.equal(autoRes.status, 200);
      assert.deepEqual(autostartEvents, [true]);

      const secRes = await fetch(
        `http://127.0.0.1:${port}/api/office/configure`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-host-token': BOOT_HOST_SECRET,
          },
          body: JSON.stringify({ enabled: true }),
        },
      );
      assert.equal(secRes.status, 200);
      assert.deepEqual(officeSecurityEvents, [{ enabled: true }]);
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('trayController native OS notifications, redaction, rate-limiting, and menu toggles', () => {
  it('includes Desktop Notifications (default checked) and Alert Sound on Approvals (default unchecked) checkboxes in buildTrayMenuModel', () => {
    const defaultModel = buildTrayMenuModel({
      info: { port: 5050, url: 'http://192.168.1.42:5050', connectedCount: 0 },
    });
    const notifyItem = defaultModel.items.find(
      (i) => i.id === 'toggle_notifications',
    );
    const soundItem = defaultModel.items.find(
      (i) => i.id === 'toggle_notification_sound',
    );
    assert.ok(notifyItem);
    assert.equal(notifyItem.type, 'checkbox');
    assert.equal(notifyItem.label, 'Desktop Notifications');
    assert.equal(notifyItem.checked, true);

    assert.ok(soundItem);
    assert.equal(soundItem.type, 'checkbox');
    assert.equal(soundItem.label, 'Alert Sound on Approvals');
    assert.equal(soundItem.checked, false);
    assert.equal(soundItem.enabled, true);

    const mutedModel = buildTrayMenuModel({
      info: { port: 5050, url: 'http://192.168.1.42:5050', connectedCount: 0 },
      notificationsEnabled: false,
      notificationSoundEnabled: true,
    });
    assert.equal(
      mutedModel.items.find((i) => i.id === 'toggle_notifications').checked,
      false,
    );
    assert.equal(
      mutedModel.items.find((i) => i.id === 'toggle_notification_sound')
        .enabled,
      false,
    );
  });

  it('serializes notify commands, redacts PIN/host token/filesystem paths, coalesces by tag, and honors toggles and optional alert sound', async () => {
    const fakeProc = createFakeTrayProcess();
    let fakeNow = 10000;
    let suppressed = false;
    let soundPlays = 0;
    const secretPin = '739104';
    const secretToken = 'boot-host-secret-token-xyz';

    const controller = createTrayController({
      getPort: () => 5050,
      platform: 'darwin',
      env: {},
      argv: [],
      pollIntervalMs: 0,
      fallbackPollIntervalMs: 0,
      notifyCooldownMs: 2000,
      helperPath: '/fake/airbridge-tray',
      spawnImpl: () => fakeProc,
      getStateSnapshot: () => ({
        port: 5050,
        url: 'http://192.168.1.50:5050',
        connectedCount: 1,
        officeSecurity: { enabled: true, pin: secretPin },
      }),
      getHostToken: () => secretToken,
      shouldSuppressNotification: () => suppressed,
      playAlertSoundImpl: () => {
        soundPlays += 1;
      },
      nowImpl: () => fakeNow,
    });

    try {
      assert.equal(controller.start().started, true);
      await controller.refresh();

      // 1. Standard notification with secrets & raw host paths gets redacted cleanly.
      const res1 = controller.notify({
        title: `File from Pixel (PIN ${secretPin})`,
        body: `Saved to /Users/alice/Downloads/report.pdf and C:\\Users\\alice\\secret.txt token=${secretToken}`,
        action_id: 'open_dashboard',
        tag: 'upload-pixel',
        urgent: false,
      });
      assert.deepEqual(res1, { sent: true, reason: null });

      const notifyCmds = () =>
        fakeProc.receivedCommands.filter((c) => c.type === 'notify');
      assert.equal(notifyCmds().length, 1);
      const first = notifyCmds()[0];
      assert.equal(first.type, 'notify');
      assert.equal(first.action_id, 'open_dashboard');
      assert.equal(first.tag, 'upload-pixel');
      assert.equal(first.urgent, false);
      assert.equal(first.title.includes(secretPin), false);
      assert.equal(first.body.includes(secretToken), false);
      assert.equal(first.body.includes('/Users/alice'), false);
      assert.equal(first.body.includes('C:\\Users\\alice'), false);
      assert.equal(soundPlays, 0);

      // 2. Rapid duplicate tag within cooldown is rate-limited / coalesced.
      fakeNow += 500;
      const res2 = controller.notify({
        title: 'File received',
        body: 'Pixel sent another.jpg',
        tag: 'upload-pixel',
        urgent: false,
      });
      assert.deepEqual(res2, { sent: false, reason: 'rate_limited' });
      assert.equal(notifyCmds().length, 1);

      // After cooldown expires, same tag is allowed again.
      fakeNow += 2000;
      const res3 = controller.notify({
        title: '2 files received',
        body: 'Pixel sent 2 files',
        tag: 'upload-pixel',
        urgent: false,
      });
      assert.deepEqual(res3, { sent: true, reason: null });
      assert.equal(notifyCmds().length, 2);

      // 3. Urgent notification bypasses cooldown; default sound remains silent.
      const resUrgentSilent = controller.notify({
        title: 'Device access requested',
        body: 'iPhone wants to join',
        tag: 'upload-pixel',
        urgent: true,
      });
      assert.deepEqual(resUrgentSilent, { sent: true, reason: null });
      assert.equal(soundPlays, 0);

      // 4. Enabling optional alert sound via menu action plays sound only for urgent alerts.
      await controller.handleAction('toggle_notification_sound');
      assert.equal(controller.isNotificationSoundEnabled(), true);
      controller.notify({
        title: 'File received',
        body: 'Non-urgent should stay silent',
        tag: 'upload-other',
        urgent: false,
      });
      assert.equal(soundPlays, 0);

      controller.notify({
        title: 'Incoming transfer review',
        body: 'iPhone wants to send 3 files',
        tag: 'review-1',
        urgent: true,
      });
      assert.equal(soundPlays, 1);

      // 5. Suppression when an active host dashboard tab is visible.
      suppressed = true;
      const resSuppressed = controller.notify({
        title: 'File received',
        body: 'Should be suppressed',
        tag: 'upload-suppressed',
        urgent: false,
      });
      assert.deepEqual(resSuppressed, { sent: false, reason: 'suppressed' });
      suppressed = false;

      // 6. Toggling Desktop Notifications checkbox off disables notifications and updates menu state.
      await controller.handleAction('toggle_notifications');
      assert.equal(controller.isNotificationsEnabled(), false);
      const lastUpdateOff = fakeProc.receivedCommands
        .filter((c) => c.type === 'update')
        .at(-1);
      assert.equal(
        lastUpdateOff.items.find((i) => i.id === 'toggle_notifications')
          .checked,
        false,
      );

      const resDisabled = controller.notify({
        title: 'Device access requested',
        body: 'Muted',
        tag: 'device-1',
        urgent: true,
      });
      assert.deepEqual(resDisabled, { sent: false, reason: 'disabled' });
      assert.equal(soundPlays, 1);

      // Re-enabling works cleanly.
      await controller.handleAction('toggle_notifications');
      assert.equal(controller.isNotificationsEnabled(), true);
      const resReenabled = controller.notify({
        title: 'File received',
        body: 'Back on',
        tag: 'upload-back',
        urgent: false,
      });
      assert.deepEqual(resReenabled, { sent: true, reason: null });
    } finally {
      controller.stop();
    }
  });
});

describe('native C tray_protocol.h notify parser', () => {
  it(
    'parses notify, update, and quit commands cleanly under -Wall -Wextra -Werror',
    { skip: process.platform !== 'linux' },
    () => {
      const headerPath = path.resolve(
        __dirname,
        '../../tools/tray-helper/common/tray_protocol.h',
      );
      const testSrc = path.join(TMP_ROOT, 'test_tray_protocol.c');
      const testBin = path.join(TMP_ROOT, 'test_tray_protocol');

      fs.writeFileSync(
        testSrc,
        `#include <assert.h>
#include <string.h>
#include "${headerPath.replace(/\\/g, '\\\\')}"

int main(void) {
  TrayState st;
  TrayNotification notif;
  char cmd[32];

  const char *notify_line =
      "{\\"type\\":\\"notify\\",\\"title\\":\\"Incoming \\\\\\"file\\\\\\"\\",\\"body\\":\\"iPhone sent 2 files\\",\\"action_id\\":\\"open_dashboard\\",\\"tag\\":\\"upload-1\\",\\"urgent\\":true}";
  assert(parse_command(notify_line, &st, &notif, cmd, sizeof(cmd)) == 1);
  assert(strcmp(cmd, "notify") == 0);
  assert(strcmp(notif.title, "Incoming \\"file\\"") == 0);
  assert(strcmp(notif.body, "iPhone sent 2 files") == 0);
  assert(strcmp(notif.action_id, "open_dashboard") == 0);
  assert(strcmp(notif.tag, "upload-1") == 0);
  assert(notif.urgent == 1);

  const char *null_fields_line =
      "{\\"type\\":\\"notify\\",\\"title\\":\\"Alert\\",\\"body\\":null,\\"action_id\\":null,\\"urgent\\":false}";
  assert(parse_command(null_fields_line, &st, &notif, cmd, sizeof(cmd)) == 1);
  assert(strcmp(cmd, "notify") == 0);
  assert(strcmp(notif.title, "Alert") == 0);
  assert(notif.body[0] == '\\0');
  assert(notif.action_id[0] == '\\0');
  assert(notif.urgent == 0);

  const char *update_line =
      "{\\"type\\":\\"update\\",\\"tooltip\\":\\"AirBridge\\",\\"items\\":[{\\"type\\":\\"checkbox\\",\\"id\\":\\"toggle_notifications\\",\\"label\\":\\"Desktop Notifications\\",\\"enabled\\":true,\\"checked\\":true}]}";
  assert(parse_command(update_line, &st, &notif, cmd, sizeof(cmd)) == 1);
  assert(strcmp(cmd, "update") == 0);
  assert(st.item_count == 1);
  assert(st.items[0].is_checkbox == 1);
  assert(st.items[0].checked == 1);
  assert(strcmp(st.items[0].id, "toggle_notifications") == 0);

  return 0;
}
`,
        'utf8',
      );

      const compileRes = spawnSync(
        'gcc',
        ['-O2', '-Wall', '-Wextra', '-Werror', '-o', testBin, testSrc],
        { encoding: 'utf8' },
      );
      assert.equal(
        compileRes.status,
        0,
        compileRes.stderr || compileRes.stdout,
      );

      const runRes = spawnSync(testBin, [], {
        encoding: 'utf8',
        timeout: 5000,
      });
      assert.equal(runRes.status, 0, runRes.stderr || runRes.stdout);
    },
  );
});

describe('server notification hooks for uploads, approvals, and host visibility', () => {
  it('invokes trayController.notify for peer uploads with no open tabs and suppresses host self-uploads', () => {
    const { broadcast, broadcastFilesUploaded } = require('../index');
    const flushUploadBatches = broadcastFilesUploaded.flushBatches;
    const notifyHostForBroadcastEvent = broadcast.notifyHostForEvent;
    const hasVisibleHostClient = broadcast.hasVisibleHostClient;

    const notifications = [];
    const mockTray = {
      notify: (payload) => {
        notifications.push(payload);
        return { sent: true, reason: null };
      },
    };

    // 1. Peer upload while 0 browser tabs are open still notifies trayController.
    flushUploadBatches(
      [
        {
          sender: 'iPhone 15',
          senderDeviceId: 'dev-iphone',
          isHost: false,
          files: [{ name: 'photo.jpg', originalName: 'photo.jpg', size: 1024 }],
        },
      ],
      {
        clients: new Set(),
        connectedClients: new Map(),
        stateStore: { getState: () => ({}) },
        trayController: mockTray,
      },
    );
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].title, 'File received');
    assert.match(notifications[0].body, /iPhone 15/);
    assert.match(notifications[0].body, /photo\.jpg/);
    assert.equal(notifications[0].action_id, 'open_dashboard');
    assert.equal(notifications[0].urgent, false);

    // 2. Host self-upload (isHost: true) does NOT trigger a tray notification.
    flushUploadBatches(
      [
        {
          sender: 'MacBook Pro',
          senderDeviceId: 'dev-host',
          isHost: true,
          files: [{ name: 'notes.txt', originalName: 'notes.txt', size: 100 }],
        },
      ],
      {
        clients: new Set(),
        connectedClients: new Map(),
        stateStore: { getState: () => ({}) },
        trayController: mockTray,
      },
    );
    assert.equal(notifications.length, 1);

    // 3. Host self-upload detected via connected host WS deviceId also suppressed.
    const hostWs = {
      readyState: 1,
      isHost: true,
      clientVisible: false,
      send: () => {},
    };
    const connectedMap = new Map([[hostWs, { id: 'dev-host-2' }]]);
    flushUploadBatches(
      [
        {
          sender: 'MacBook Pro',
          senderDeviceId: 'dev-host-2',
          isHost: false,
          files: [{ name: 'local.txt', originalName: 'local.txt', size: 50 }],
        },
      ],
      {
        clients: new Set([hostWs]),
        connectedClients: connectedMap,
        stateStore: { getState: () => ({}) },
        openReadyState: 1,
        trayController: mockTray,
      },
    );
    assert.equal(notifications.length, 1);

    // 4. Approval prompts invoke urgent notifications with sender and summary details.
    notifyHostForBroadcastEvent(
      {
        type: 'incoming_transfer_review',
        session: {
          sessionId: 'sess-123',
          sender: 'Pixel 9',
          files: [{ name: 'a.pdf' }, { name: 'b.pdf' }],
        },
      },
      mockTray,
    );
    assert.equal(notifications.length, 2);
    assert.equal(notifications[1].title, 'Incoming transfer review');
    assert.match(notifications[1].body, /Pixel 9/);
    assert.match(notifications[1].body, /2 files/);
    assert.equal(notifications[1].urgent, true);

    notifyHostForBroadcastEvent(
      {
        type: 'device_approval_requested',
        device: { id: 'dev-99', name: 'Galaxy S24', ip: '192.168.1.99' },
      },
      mockTray,
    );
    assert.equal(notifications.length, 3);
    assert.equal(notifications[2].title, 'Device access requested');
    assert.match(notifications[2].body, /Galaxy S24/);
    assert.equal(notifications[2].urgent, true);

    notifyHostForBroadcastEvent(
      {
        type: 'share_links_updated',
        id: 'link-42',
        pendingRequest: {
          requestId: 'req-7',
          deviceLabel: 'iPad Safari',
          action: 'upload',
          summary: 'Upload 3 photos',
        },
      },
      mockTray,
    );
    assert.equal(notifications.length, 4);
    assert.equal(notifications[3].title, 'Share link approval requested');
    assert.match(notifications[3].body, /iPad Safari/);
    assert.match(notifications[3].body, /Upload 3 photos/);
    assert.equal(notifications[3].urgent, true);

    // 5. hasVisibleHostClient tracks active host tab visibility accurately.
    assert.equal(hasVisibleHostClient(new Set([hostWs]), 1), false);
    hostWs.clientVisible = true;
    assert.equal(hasVisibleHostClient(new Set([hostWs]), 1), true);
  });
});
