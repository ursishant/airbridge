'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const { parseArgs } = require('../lib/args');
const { runCli } = require('../airbridge');

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-cli-life-'));

function createCaptureIo(extra = {}) {
  let out = '';
  let err = '';
  return {
    stdout: {
      write: (chunk) => {
        out += String(chunk);
      },
    },
    stderr: {
      write: (chunk) => {
        err += String(chunk);
      },
    },
    getOut: () => out,
    getErr: () => err,
    ...extra,
  };
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = addr && typeof addr === 'object' ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

after(() => {
  try {
    fs.rmSync(TMP_ROOT, { recursive: true, force: true });
  } catch {}
});

describe('CLI lifecycle argument parsing', () => {
  it('parses start, stop, restart, status, and autostart commands with portExplicit tracking', () => {
    assert.equal(parseArgs(['start'], {}).command, 'start');
    assert.equal(parseArgs(['start'], {}).portExplicit, false);
    assert.equal(parseArgs(['stop', '--port', '5055'], {}).portExplicit, true);
    assert.equal(parseArgs(['restart', '--json'], {}).json, true);
    assert.equal(parseArgs(['status'], {}).command, 'status');

    const autoOn = parseArgs(['autostart', 'on', '--platform', 'linux'], {});
    assert.equal(autoOn.command, 'autostart');
    assert.equal(autoOn.autostartAction, 'on');
    assert.equal(autoOn.platform, 'linux');

    assert.throws(
      () => parseArgs(['autostart', 'bogus'], {}),
      /Invalid autostart action/,
    );
  });
});

describe('CLI autostart command', () => {
  it('supports autostart on, status, and off with --json', async () => {
    const homeDir = path.join(TMP_ROOT, 'cli-auto-home');
    const execFileImpl = (_cmd, _args, _opts, cb) => cb(null, '', '');

    const onIo = createCaptureIo({ homeDir, execFileImpl });
    const onCode = await runCli(
      ['autostart', 'on', '--platform', 'linux', '--json'],
      onIo,
    );
    assert.equal(onCode, 0);
    const onJson = JSON.parse(onIo.getOut());
    assert.equal(onJson.enabled, true);

    const statusIo = createCaptureIo({ homeDir, execFileImpl });
    const statusCode = await runCli(
      ['autostart', 'status', '--platform', 'linux', '--json'],
      statusIo,
    );
    assert.equal(statusCode, 0);
    assert.equal(JSON.parse(statusIo.getOut()).enabled, true);

    const offIo = createCaptureIo({ homeDir, execFileImpl });
    const offCode = await runCli(
      ['autostart', 'off', '--platform', 'linux', '--json'],
      offIo,
    );
    assert.equal(offCode, 0);
    assert.equal(JSON.parse(offIo.getOut()).enabled, false);
  });
});

describe('CLI start, status, restart, and stop against custom persisted port', () => {
  it('controls a background server running on a custom persisted httpPort', async () => {
    const dataDir = path.join(TMP_ROOT, 'custom-port-data');
    const uploadsDir = path.join(TMP_ROOT, 'custom-port-uploads');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(uploadsDir, { recursive: true });

    const customPort = await getFreePort();
    fs.writeFileSync(
      path.join(dataDir, '.airbridge_state.json'),
      JSON.stringify({
        networkSettings: {
          httpPort: customPort,
          httpsEnabled: false,
          httpsPort: customPort + 1,
          interfaceFilterMode: 'none',
          interfacePatterns: [],
        },
      }),
      'utf8',
    );

    const env = {
      ...process.env,
      AIRBRIDGE_DATA_DIR: dataDir,
      AIRBRIDGE_UPLOADS_DIR: uploadsDir,
      DISABLE_HTTPS: '1',
      AUTO_OPEN: 'false',
    };
    delete env.PORT;

    let startedPid = null;
    try {
      // Initial status: stopped on customPort
      const preStatusIo = createCaptureIo({ env, appDataDir: dataDir });
      assert.equal(await runCli(['status', '--json'], preStatusIo), 0);
      const preStatus = JSON.parse(preStatusIo.getOut());
      assert.equal(preStatus.running, false);
      assert.equal(preStatus.httpPort, customPort);

      // Start background server without passing --port (must use persisted customPort)
      const startIo = createCaptureIo({ env, appDataDir: dataDir });
      assert.equal(await runCli(['start', '--json'], startIo), 0);
      const started = JSON.parse(startIo.getOut());
      assert.equal(started.running, true);
      assert.equal(started.httpPort, customPort);
      startedPid = started.pid;
      assert.ok(Number.isInteger(startedPid) && startedPid > 1);

      // Status reports running with PID and custom port
      const statusIo = createCaptureIo({ env, appDataDir: dataDir });
      assert.equal(await runCli(['status', '--json'], statusIo), 0);
      const status = JSON.parse(statusIo.getOut());
      assert.equal(status.running, true);
      assert.equal(status.httpPort, customPort);
      assert.equal(status.pid, startedPid);

      // Restart server in-process via CLI
      const restartIo = createCaptureIo({ env, appDataDir: dataDir });
      assert.equal(await runCli(['restart', '--json'], restartIo), 0);
      const restarted = JSON.parse(restartIo.getOut());
      assert.equal(restarted.restarted, true);
      assert.equal(restarted.running, true);
      assert.equal(restarted.httpPort, customPort);

      // Stop server cleanly via CLI
      const stopIo = createCaptureIo({ env, appDataDir: dataDir });
      assert.equal(await runCli(['stop', '--json'], stopIo), 0);
      const stopped = JSON.parse(stopIo.getOut());
      assert.equal(stopped.stopped, true);
      assert.equal(stopped.httpPort, customPort);
      startedPid = null;

      // Post-stop status reports stopped
      const postStatusIo = createCaptureIo({ env, appDataDir: dataDir });
      assert.equal(await runCli(['status', '--json'], postStatusIo), 0);
      assert.equal(JSON.parse(postStatusIo.getOut()).running, false);
    } finally {
      if (startedPid) {
        try {
          process.kill(startedPid, 'SIGKILL');
        } catch {}
      }
    }
  });

  it('routes operational commands (send, ls, get, peers, clipboard) to an active custom-port server without spawning port 5050', async () => {
    const dataDir = path.join(TMP_ROOT, 'ops-custom-port-data');
    const uploadsDir = path.join(TMP_ROOT, 'ops-custom-port-uploads');
    const workDir = path.join(TMP_ROOT, 'ops-custom-port-work');
    const downloadDir = path.join(TMP_ROOT, 'ops-custom-port-dl');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(uploadsDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(downloadDir, { recursive: true });

    const sampleFile = path.join(workDir, 'custom-port.txt');
    fs.writeFileSync(sampleFile, 'hello from custom port', 'utf8');

    const customPort = await getFreePort();
    fs.writeFileSync(
      path.join(dataDir, '.airbridge_state.json'),
      JSON.stringify({
        networkSettings: {
          httpPort: customPort,
          httpsEnabled: false,
          httpsPort: customPort + 1,
          interfaceFilterMode: 'none',
          interfacePatterns: [],
        },
      }),
      'utf8',
    );

    const env = {
      ...process.env,
      AIRBRIDGE_DATA_DIR: dataDir,
      AIRBRIDGE_UPLOADS_DIR: uploadsDir,
      DISABLE_HTTPS: '1',
      AUTO_OPEN: 'false',
    };
    delete env.PORT;

    let startedPid = null;
    try {
      // Start server on customPort
      const startIo = createCaptureIo({ env, appDataDir: dataDir });
      assert.equal(await runCli(['start', '--json'], startIo), 0);
      const started = JSON.parse(startIo.getOut());
      assert.equal(started.running, true);
      assert.equal(started.httpPort, customPort);
      startedPid = started.pid;

      // 1. send stages locally using host-token-<customPort>.json without starting a 5050 server
      const sendIo = createCaptureIo({
        env,
        appDataDir: dataDir,
        cwd: workDir,
      });
      assert.equal(
        await runCli(
          ['send', '--json', '--no-progress', 'custom-port.txt'],
          sendIo,
        ),
        0,
      );
      const sendOut = JSON.parse(sendIo.getOut());
      assert.equal(sendOut.serverStarted, false);
      assert.equal(sendOut.staged, true);
      assert.equal(sendOut.files.length, 1);

      // 2. ls reads from customPort without spawning 5050
      const lsIo = createCaptureIo({ env, appDataDir: dataDir });
      assert.equal(await runCli(['ls', '--json'], lsIo), 0);
      const lsOut = JSON.parse(lsIo.getOut());
      assert.equal(lsOut.serverStarted, false);
      assert.ok(lsOut.files.some((f) => f.name === 'custom-port.txt'));

      // 3. get downloads from customPort without spawning 5050
      const getIo = createCaptureIo({
        env,
        appDataDir: dataDir,
        cwd: downloadDir,
      });
      assert.equal(
        await runCli(
          ['get', '--json', '--no-progress', 'custom-port.txt'],
          getIo,
        ),
        0,
      );
      const getOut = JSON.parse(getIo.getOut());
      assert.equal(getOut.serverStarted, false);
      assert.equal(
        fs.readFileSync(path.join(downloadDir, 'custom-port.txt'), 'utf8'),
        'hello from custom port',
      );

      // 4. peers connects to customPort WebSocket without spawning 5050
      const peersIo = createCaptureIo({ env, appDataDir: dataDir });
      assert.equal(await runCli(['peers', '--json'], peersIo), 0);
      const peersOut = JSON.parse(peersIo.getOut());
      assert.equal(peersOut.serverStarted, false);
      assert.ok(Array.isArray(peersOut.peers));

      // 5. clipboard push and --get target customPort without spawning 5050
      const clipPushIo = createCaptureIo({ env, appDataDir: dataDir });
      assert.equal(
        await runCli(
          ['clipboard', '-t', 'synced on custom port', '--json'],
          clipPushIo,
        ),
        0,
      );
      const clipPushOut = JSON.parse(clipPushIo.getOut());
      assert.equal(clipPushOut.serverStarted, false);

      const clipGetIo = createCaptureIo({ env, appDataDir: dataDir });
      assert.equal(
        await runCli(['clipboard', '--get', '--json'], clipGetIo),
        0,
      );
      const clipGetOut = JSON.parse(clipGetIo.getOut());
      assert.equal(clipGetOut.serverStarted, false);
      assert.equal(clipGetOut.latest.text, 'synced on custom port');

      // 6. Explicit --port still overrides discovery (unreachable port fails with --no-autostart)
      const unusedPort = await getFreePort();
      const overrideIo = createCaptureIo({ env, appDataDir: dataDir });
      const overrideCode = await runCli(
        ['ls', '--port', String(unusedPort), '--no-autostart'],
        overrideIo,
      );
      assert.equal(overrideCode, 1);
      assert.match(
        overrideIo.getErr(),
        new RegExp(`127\\.0\\.0\\.1:${unusedPort}`),
      );

      // Clean stop
      const stopIo = createCaptureIo({ env, appDataDir: dataDir });
      assert.equal(await runCli(['stop', '--json'], stopIo), 0);
      startedPid = null;
    } finally {
      if (startedPid) {
        try {
          process.kill(startedPid, 'SIGKILL');
        } catch {}
      }
    }
  });
});
