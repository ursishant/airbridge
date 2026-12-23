'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const {
  parseStartupFlags,
  shouldEnableTray,
  buildTrayMenuState,
  createTrayController,
} = require('../lib/trayController');
const { writeHostRuntimeToken } = require('../security/hostRuntimeToken');
const {
  applyStandaloneCliFlags,
  extractEmbeddedCategory,
} = require('../../scripts/standalone-entry.cjs');

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-tray-test-'));

after(() => {
  try {
    fs.rmSync(TMP_ROOT, { recursive: true, force: true });
  } catch {}
});

function waitForCondition(predicate, timeoutMs = 3000, intervalMs = 25) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const tick = () => {
      if (predicate()) return resolve();
      if (Date.now() >= deadline) {
        return reject(new Error('Timed out waiting for condition'));
      }
      setTimeout(tick, intervalMs);
    };
    tick();
  });
}

describe('trayController startup flags & session eligibility', () => {
  it('parses --hidden, --no-tray, and env flags accurately', () => {
    assert.deepEqual(parseStartupFlags([], {}), {
      hidden: false,
      noTray: false,
      autoOpen: true,
    });
    assert.deepEqual(parseStartupFlags(['--hidden'], {}), {
      hidden: true,
      noTray: false,
      autoOpen: false,
    });
    assert.deepEqual(parseStartupFlags(['--no-tray'], {}), {
      hidden: false,
      noTray: true,
      autoOpen: true,
    });
    assert.deepEqual(parseStartupFlags([], { AIRBRIDGE_NO_TRAY: '1' }), {
      hidden: false,
      noTray: true,
      autoOpen: true,
    });
    assert.deepEqual(parseStartupFlags([], { AUTO_OPEN: 'false' }), {
      hidden: false,
      noTray: false,
      autoOpen: false,
    });
  });

  it('skips tray on headless Linux, --no-tray, or AIRBRIDGE_NO_TRAY=1', () => {
    assert.equal(
      shouldEnableTray({ platform: 'linux', env: {} }).enabled,
      false,
    );
    assert.equal(
      shouldEnableTray({ platform: 'linux', env: {} }).reason,
      'headless_linux',
    );
    assert.equal(
      shouldEnableTray({ platform: 'linux', env: { DISPLAY: ':0' } }).enabled,
      true,
    );
    assert.equal(
      shouldEnableTray({
        platform: 'linux',
        env: { WAYLAND_DISPLAY: 'wayland-0' },
      }).enabled,
      true,
    );
    assert.equal(
      shouldEnableTray({
        platform: 'darwin',
        env: {},
        noTray: true,
      }).enabled,
      false,
    );
    assert.equal(
      shouldEnableTray({
        platform: 'win32',
        env: { AIRBRIDGE_NO_TRAY: '1' },
      }).enabled,
      false,
    );
    assert.equal(
      shouldEnableTray({ platform: 'darwin', env: {} }).enabled,
      true,
    );
    assert.equal(
      shouldEnableTray({ platform: 'win32', env: {} }).enabled,
      true,
    );
  });
});

describe('trayController menu state builder', () => {
  it('renders LAN URL, HTTPS URL, peer count, and hides Copy Room PIN when Office Security is off', () => {
    const state = buildTrayMenuState(
      {
        port: 5050,
        url: 'http://192.168.1.25:5050',
        httpsUrl: 'https://192.168.1.25:5443',
        connectedCount: 3,
        officeSecurity: { enabled: false },
      },
      { autostartEnabled: true },
    );

    assert.equal(state.tooltip, 'AirBridge — Running (3 peers connected)');
    assert.ok(
      state.items.some((i) => i.label === 'LAN: http://192.168.1.25:5050'),
    );
    assert.ok(
      state.items.some((i) => i.label === 'HTTPS: https://192.168.1.25:5443'),
    );
    assert.ok(state.items.some((i) => i.label === 'Connected Peers: 3'));
    assert.ok(!state.items.some((i) => i.id === 'copy_pin'));
    const autostartItem = state.items.find((i) => i.id === 'autostart');
    assert.equal(autostartItem?.checked, true);
  });

  it('exposes Copy Room PIN only when Office Security is active and never leaks PIN in tooltip', () => {
    const state = buildTrayMenuState(
      {
        port: 5050,
        url: 'http://192.168.1.25:5050',
        connectedCount: 1,
        officeSecurity: { enabled: true, pin: '7391' },
      },
      { autostartEnabled: false },
    );

    assert.equal(state.tooltip, 'AirBridge — Running (1 peer connected)');
    assert.doesNotMatch(state.tooltip, /7391/);
    assert.ok(state.items.some((i) => i.id === 'copy_pin'));
    for (const item of state.items) {
      if (item.label) {
        assert.doesNotMatch(item.label, /7391/);
      }
    }
  });
});

describe('trayController IPC, host-token actions, and graceful degradation', () => {
  it('handles open, copy_lan_url, copy_pin, autostart, restart, and quit via host-token-authenticated endpoints', async () => {
    const appDataDir = path.join(TMP_ROOT, 'ipc-data');
    fs.mkdirSync(appDataDir, { recursive: true });

    const hostToken = 'a'.repeat(64);
    let autostartEnabled = false;
    const calls = {
      restart: 0,
      stop: 0,
      autostartUpdates: [],
      openedUrls: [],
      clipboardWrites: [],
    };

    const server = http.createServer((req, res) => {
      const providedToken = req.headers['x-airbridge-host-token'];
      if (req.url === '/api/info' && req.method === 'GET') {
        const isAuthed = providedToken === hostToken;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            port: server.address().port,
            primaryIp: '192.168.1.44',
            url: `http://192.168.1.44:${server.address().port}`,
            httpsUrl: `https://192.168.1.44:5443`,
            connectedCount: 2,
            officeSecurity: {
              enabled: true,
              pin: isAuthed ? '4829' : undefined,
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
        res.end(JSON.stringify({ enabled: autostartEnabled, supported: true }));
        return;
      }

      if (
        req.url === '/api/network-settings/autostart' &&
        req.method === 'POST'
      ) {
        let body = '';
        req.on('data', (c) => {
          body += c;
        });
        req.on('end', () => {
          const parsed = JSON.parse(body || '{}');
          autostartEnabled = Boolean(parsed.enabled);
          calls.autostartUpdates.push(autostartEnabled);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true, enabled: autostartEnabled }));
        });
        return;
      }

      if (
        req.url === '/api/network-settings/restart' &&
        req.method === 'POST'
      ) {
        calls.restart += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, restarting: true }));
        return;
      }

      if (req.url === '/api/network-settings/stop' && req.method === 'POST') {
        calls.stop += 1;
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
      appDataDir,
      port,
      token: hostToken,
      pid: process.pid,
    });

    // Create a mock native tray helper script speaking the NDJSON protocol
    const mockHelperPath = path.join(TMP_ROOT, 'mock-tray-helper.cjs');
    const logPath = path.join(TMP_ROOT, 'mock-tray-received.jsonl');
    fs.writeFileSync(
      mockHelperPath,
      `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
process.stdout.write(JSON.stringify({ type: 'ready', backend: 'mock' }) + '\\n');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  fs.appendFileSync(${JSON.stringify(logPath)}, line + '\\n');
  try {
    const msg = JSON.parse(line);
    if (msg.type === 'quit') process.exit(0);
  } catch {}
});
`,
      { mode: 0o755 },
    );

    const warnings = [];
    const controller = createTrayController({
      getHttpPort: () => port,
      appDataDir,
      platform: 'linux',
      env: { ...process.env, DISPLAY: ':99' },
      helperPath: mockHelperPath,
      pollIntervalMs: 0,
      execFileImpl: (_cmd, args, cb) => {
        calls.openedUrls.push(args[args.length - 1]);
        cb?.(null, '', '');
      },
      writeClipboardImpl: (text) => {
        calls.clipboardWrites.push(text);
      },
      warnImpl: (msg) => warnings.push(msg),
    });

    try {
      const started = controller.start();
      assert.equal(started.started, true);

      await waitForCondition(
        () =>
          fs.existsSync(logPath) &&
          fs.readFileSync(logPath, 'utf8').includes('"type":"update"'),
      );

      const firstUpdate = JSON.parse(
        fs.readFileSync(logPath, 'utf8').trim().split('\n')[0],
      );
      assert.equal(firstUpdate.type, 'update');
      assert.ok(
        firstUpdate.items.some(
          (i) => i.label === `LAN: http://192.168.1.44:${port}`,
        ),
      );
      assert.ok(firstUpdate.items.some((i) => i.id === 'copy_pin'));

      await controller.handleAction('open');
      assert.deepEqual(calls.openedUrls, [`http://localhost:${port}`]);

      await controller.handleAction('copy_lan_url');
      await controller.handleAction('copy_pin');
      assert.deepEqual(calls.clipboardWrites, [
        `http://192.168.1.44:${port}`,
        '4829',
      ]);

      await controller.handleAction('autostart');
      assert.deepEqual(calls.autostartUpdates, [true]);

      await controller.handleAction('restart');
      assert.equal(calls.restart, 1);

      await controller.handleAction('quit');
      assert.equal(calls.stop, 1);
      assert.equal(controller.isRunning(), false);
      assert.equal(warnings.length, 0);
    } finally {
      controller.stop();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('logs at most one warning and never throws when the tray helper fails or is missing', async () => {
    const warnings = [];
    const missingController = createTrayController({
      platform: 'darwin',
      env: {},
      projectRoot: path.join(TMP_ROOT, 'nonexistent-root'),
      warnImpl: (msg) => warnings.push(msg),
    });
    const res = missingController.start();
    assert.equal(res.started, false);
    assert.equal(res.reason, 'missing_helper');
    assert.equal(warnings.length, 1);

    // Crashing helper emits error JSON and exits with code 2 -> still only 1 warning
    const crashHelper = path.join(TMP_ROOT, 'crash-helper.cjs');
    fs.writeFileSync(
      crashHelper,
      `#!/usr/bin/env node
process.stdout.write(JSON.stringify({ type: 'error', message: 'No tray daemon' }) + '\\n');
process.exit(2);
`,
      { mode: 0o755 },
    );

    const crashWarnings = [];
    const crashController = createTrayController({
      platform: 'linux',
      env: { ...process.env, DISPLAY: ':99' },
      helperPath: crashHelper,
      pollIntervalMs: 0,
      warnImpl: (msg) => crashWarnings.push(msg),
    });
    crashController.start();
    await waitForCondition(
      () => crashWarnings.length > 0 && !crashController.isRunning(),
    );
    assert.equal(crashWarnings.length, 1);
    assert.match(crashWarnings[0], /No tray daemon/);
  });
});

describe('standalone SEA entry flag & tray extraction', () => {
  it('maps --hidden and --no-tray flags to environment variables', () => {
    const env = {};
    applyStandaloneCliFlags(['--hidden', '--no-tray'], env);
    assert.equal(env.AIRBRIDGE_HIDDEN, '1');
    assert.equal(env.AUTO_OPEN, 'false');
    assert.equal(env.AIRBRIDGE_NO_TRAY, '1');
  });

  it('extracts embedded tray helper binary into versioned cache dir with executable mode', () => {
    const cacheBase = path.join(TMP_ROOT, 'sea-cache');
    const fakeBin = Buffer.from('#!/bin/sh\necho ok\n');
    const seaApi = {
      getRawAsset: (key) => {
        if (key === 'tray/airbridge-tray') return fakeBin;
        throw new Error(`Unexpected key ${key}`);
      },
    };
    const extracted = extractEmbeddedCategory({
      seaApi,
      manifest: ['public/index.html', 'tray/airbridge-tray'],
      prefix: 'tray/',
      cacheSubdir: 'tray',
      cacheBase,
      executable: true,
      platform: 'linux',
    });

    assert.ok(extracted);
    assert.deepEqual(extracted.keys, ['tray/airbridge-tray']);
    const binPath = path.join(extracted.activeRoot, 'tray/airbridge-tray');
    assert.equal(fs.existsSync(binPath), true);
    assert.deepEqual(fs.readFileSync(binPath), fakeBin);
    if (process.platform !== 'win32') {
      const mode = fs.statSync(binPath).mode & 0o777;
      assert.equal(mode & 0o111, 0o111);
    }
  });
});

describe('native Linux tray helper build & headless behavior', () => {
  it(
    'compiles cleanly as a small binary and reports structured error on headless session',
    { skip: process.platform !== 'linux' },
    () => {
      const outBin = path.join(TMP_ROOT, 'airbridge-tray-linux');
      const buildScript = path.resolve(
        __dirname,
        '../../scripts/build-tray-helper.mjs',
      );
      const buildRes = spawnSync(
        process.execPath,
        [buildScript, '--target', 'linux-x64', '--out', outBin],
        { encoding: 'utf8' },
      );
      assert.equal(buildRes.status, 0, buildRes.stderr || buildRes.stdout);
      assert.ok(fs.existsSync(outBin));
      const sizeBytes = fs.statSync(outBin).size;
      assert.ok(
        sizeBytes < 200 * 1024,
        `Expected lightweight binary (<200KB), got ${sizeBytes} bytes`,
      );

      const headlessEnv = { ...process.env };
      delete headlessEnv.DISPLAY;
      delete headlessEnv.WAYLAND_DISPLAY;
      const runRes = spawnSync(outBin, [], {
        env: headlessEnv,
        encoding: 'utf8',
      });
      assert.notEqual(runRes.status, 0);
      const parsed = JSON.parse(runRes.stdout.trim());
      assert.equal(parsed.type, 'error');
      assert.match(parsed.message, /DISPLAY|WAYLAND_DISPLAY/);
    },
  );
});
