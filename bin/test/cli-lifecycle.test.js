'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const { parseArgs } = require('../lib/args');
const { runCli } = require('../airbridge');
const { upsertHostProfile } = require('../lib/hostProfiles');
const {
  probeAirBridge,
  getServerStatus,
  stopServer,
  restartServer,
  resolveLoopbackHostToken,
} = require('../lib/serverControl');
const { resolveLocalStageHostToken, stageLocalPaths } = require('../lib/stage');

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

      // Status reports running with PID, custom port, version, and updateStatus
      const statusIo = createCaptureIo({ env, appDataDir: dataDir });
      assert.equal(await runCli(['status', '--json'], statusIo), 0);
      const status = JSON.parse(statusIo.getOut());
      assert.equal(status.running, true);
      assert.equal(status.httpPort, customPort);
      assert.equal(status.pid, startedPid);
      assert.equal(typeof status.version, 'string');
      assert.ok(status.version.length > 0);
      assert.ok(status.updateStatus && typeof status.updateStatus === 'object');
      assert.equal(status.updateStatus.currentVersion, status.version);

      // Human-readable status prints Version and Update lines
      const humanStatusIo = createCaptureIo({ env, appDataDir: dataDir });
      assert.equal(await runCli(['status'], humanStatusIo), 0);
      const humanOut = humanStatusIo.getOut();
      assert.match(humanOut, /AirBridge server: running/);
      const versionMatch = humanOut.match(/Version:\s+v(\S+)/);
      assert.ok(versionMatch);
      assert.equal(versionMatch[1], status.version);
      assert.match(humanOut, /Update:\s+\S+/);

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
});

describe('CLI lifecycle --host-alias remote guard and remote status output', () => {
  it('rejects start, stop, and restart for remote --host-alias with alias and URL without touching loopback', async () => {
    const cfgPath = path.join(TMP_ROOT, 'remote-lifecycle', 'hosts.json');
    upsertHostProfile(
      {
        alias: 'studio',
        baseUrl: 'http://192.168.1.20:5050',
        hostname: 'studio-mac.local',
      },
      { configPath: cfgPath },
    );

    for (const cmd of ['start', 'stop', 'restart']) {
      const io = createCaptureIo({ hostsConfigPath: cfgPath, env: {} });
      const code = await runCli([cmd, '--host-alias', 'studio'], io);
      assert.equal(code, 1);
      assert.match(io.getErr(), /studio/);
      assert.match(io.getErr(), /http:\/\/192\.168\.1\.20:5050/);
      assert.match(io.getErr(), /only supported from the host machine/i);
    }
  });

  it('hides Local URL and local stopped wording for remote status targets', async () => {
    const cfgPath = path.join(TMP_ROOT, 'remote-status', 'hosts.json');
    upsertHostProfile(
      {
        alias: 'studio',
        baseUrl: 'http://192.168.1.20:5050',
        hostname: 'studio-mac.local',
      },
      { configPath: cfgPath },
    );

    const runningIo = createCaptureIo({
      hostsConfigPath: cfgPath,
      env: {},
      probeImpl: async () => ({
        status: 'ready',
        info: {
          hostname: 'studio-mac.local',
          primaryIp: '192.168.1.20',
          allIps: ['192.168.1.20'],
          platform: 'darwin',
          port: 5050,
          url: 'http://192.168.1.20:5050',
          officeSecurity: { enabled: false },
          roomSettings: { roomName: 'Studio' },
        },
      }),
    });
    assert.equal(
      await runCli(['status', '--host-alias', 'studio'], runningIo),
      0,
    );
    assert.match(runningIo.getOut(), /Host Alias:\s+studio/);
    assert.match(
      runningIo.getOut(),
      /Target URL:\s+http:\/\/192\.168\.1\.20:5050/,
    );
    assert.match(
      runningIo.getOut(),
      /LAN URL:\s+http:\/\/192\.168\.1\.20:5050/,
    );
    assert.ok(!runningIo.getOut().includes('Local URL:'));

    const runningJsonIo = createCaptureIo({
      hostsConfigPath: cfgPath,
      env: {},
      probeImpl: async () => ({
        status: 'ready',
        info: {
          hostname: 'studio-mac.local',
          primaryIp: '192.168.1.20',
          allIps: ['192.168.1.20'],
          platform: 'darwin',
          port: 5050,
          url: 'http://192.168.1.20:5050',
          officeSecurity: { enabled: false },
          roomSettings: { roomName: 'Studio' },
        },
      }),
    });
    assert.equal(
      await runCli(
        ['status', '--host-alias', 'studio', '--json'],
        runningJsonIo,
      ),
      0,
    );
    const statusJson = JSON.parse(runningJsonIo.getOut());
    assert.equal(statusJson.isRemote, true);
    assert.equal(statusJson.localUrl, null);
    assert.equal(statusJson.hostAlias, 'studio');

    const unreachableIo = createCaptureIo({
      hostsConfigPath: cfgPath,
      env: {},
      probeImpl: async () => ({ status: 'timeout' }),
    });
    assert.equal(
      await runCli(['status', '--host-alias', 'studio'], unreachableIo),
      0,
    );
    assert.match(unreachableIo.getOut(), /timed out/);
    assert.match(unreachableIo.getOut(), /studio/);
    assert.ok(
      !unreachableIo.getOut().includes('stopped (configured HTTP port'),
    );
  });
});

function createValidAirBridgeInfo(port) {
  return {
    hostname: 'test-host.local',
    primaryIp: '127.0.0.1',
    allIps: ['127.0.0.1'],
    platform: 'linux',
    port,
    officeSecurity: { enabled: false },
    roomSettings: { roomName: 'Studio' },
  };
}

async function withMockHttpServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    return await fn({ baseUrl, port, server });
  } finally {
    await new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(resolve);
    });
  }
}

describe('serverControl HTTP probing', () => {
  it('returns ready when /api/info returns a valid AirBridge payload', async () => {
    await withMockHttpServer(
      (req, res) => {
        assert.equal(req.url, '/api/info');
        assert.equal(req.headers.accept, 'application/json');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(createValidAirBridgeInfo(req.socket.localPort)));
      },
      async ({ baseUrl }) => {
        const result = await probeAirBridge(baseUrl, 500);
        assert.equal(result.status, 'ready');
        assert.equal(result.info.hostname, 'test-host.local');
      },
    );
  });

  it('returns occupied for non-AirBridge JSON, non-200 status, invalid JSON, and oversized bodies', async () => {
    await withMockHttpServer(
      (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ service: 'not-airbridge' }));
      },
      async ({ baseUrl }) => {
        const result = await probeAirBridge(baseUrl, 500);
        assert.deepEqual(result, { status: 'occupied', statusCode: 200 });
      },
    );

    await withMockHttpServer(
      (_req, res) => {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(createValidAirBridgeInfo(5050)));
      },
      async ({ baseUrl }) => {
        const result = await probeAirBridge(baseUrl, 500);
        assert.deepEqual(result, { status: 'occupied', statusCode: 503 });
      },
    );

    await withMockHttpServer(
      (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{not-json');
      },
      async ({ baseUrl }) => {
        const result = await probeAirBridge(baseUrl, 500);
        assert.deepEqual(result, { status: 'occupied', statusCode: 200 });
      },
    );

    await withMockHttpServer(
      (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('x'.repeat(1024 * 1024 + 64));
      },
      async ({ baseUrl }) => {
        const result = await probeAirBridge(baseUrl, 500);
        assert.deepEqual(result, { status: 'occupied', statusCode: 200 });
      },
    );
  });

  it('returns error on invalid URL, unreachable on closed port, and timeout on stalling server', async () => {
    const invalid = await probeAirBridge('not a url', 500);
    assert.equal(invalid.status, 'error');
    assert.match(invalid.error, /Invalid server URL/);

    const closedPort = await getFreePort();
    const unreachable = await probeAirBridge(
      `http://127.0.0.1:${closedPort}`,
      500,
    );
    assert.equal(unreachable.status, 'unreachable');
    assert.ok(unreachable.error);
    assert.equal(unreachable.error.code, 'ECONNREFUSED');

    await withMockHttpServer(
      () => {
        // Intentionally stall without responding
      },
      async ({ baseUrl }) => {
        const timedOut = await probeAirBridge(baseUrl, 100);
        assert.equal(timedOut.status, 'timeout');
        assert.ok(timedOut.error instanceof Error);
        assert.match(timedOut.error.message, /timed out/i);
      },
    );
  });

  it('populates updateStatus and version in getServerStatus and falls back to null on update probe failures', async () => {
    // 1. Valid /api/update/status payload
    await withMockHttpServer(
      (req, res) => {
        if (req.url === '/api/info') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify(createValidAirBridgeInfo(req.socket.localPort)),
          );
          return;
        }
        if (req.url === '/api/update/status') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              currentVersion: ' 1.2.3 ',
              updateAvailable: false,
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      },
      async ({ port }) => {
        const status = await getServerStatus({
          host: '127.0.0.1',
          port,
          portExplicit: true,
          appDataDir: path.join(TMP_ROOT, 'probe-status-ok'),
        });
        assert.equal(status.running, true);
        assert.equal(status.status, 'ready');
        assert.equal(status.version, '1.2.3');
        assert.deepEqual(status.updateStatus, {
          currentVersion: ' 1.2.3 ',
          updateAvailable: false,
        });
      },
    );

    // 2. Non-200, invalid JSON, non-object JSON, and oversized /api/update/status all yield null
    const failureResponders = [
      (res) => {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ currentVersion: '1.2.3' }));
      },
      (res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{invalid');
      },
      (res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify('not-an-object'));
      },
      (res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('y'.repeat(1024 * 1024 + 64));
      },
    ];

    for (const respondUpdate of failureResponders) {
      await withMockHttpServer(
        (req, res) => {
          if (req.url === '/api/info') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify(createValidAirBridgeInfo(req.socket.localPort)),
            );
            return;
          }
          if (req.url === '/api/update/status') {
            respondUpdate(res);
            return;
          }
          res.writeHead(404);
          res.end();
        },
        async ({ port }) => {
          const status = await getServerStatus({
            host: '127.0.0.1',
            port,
            portExplicit: true,
            appDataDir: path.join(TMP_ROOT, 'probe-status-fail'),
          });
          assert.equal(status.running, true);
          assert.equal(status.status, 'ready');
          assert.equal(status.updateStatus, null);
          assert.equal(status.version, null);
        },
      );
    }

    // 3. Stalling /api/update/status times out and yields null without failing getServerStatus
    await withMockHttpServer(
      (req, res) => {
        if (req.url === '/api/info') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify(createValidAirBridgeInfo(req.socket.localPort)),
          );
          return;
        }
        if (req.url === '/api/update/status') {
          // Intentionally stall until timeout
          return;
        }
        res.writeHead(404);
        res.end();
      },
      async ({ port }) => {
        const status = await getServerStatus({
          host: '127.0.0.1',
          port,
          portExplicit: true,
          appDataDir: path.join(TMP_ROOT, 'probe-status-timeout'),
        });
        assert.equal(status.running, true);
        assert.equal(status.status, 'ready');
        assert.equal(status.updateStatus, null);
        assert.equal(status.version, null);
      },
    );
  });
});

describe('loopback /api/info hostToken fallback without disk token file', () => {
  const VALID_PROBE_TOKEN = 'a1b2c3d4e5f60718293a4b5c6d7e8f90'.repeat(2);
  const VALID_DISK_TOKEN = 'f0e1d2c3b4a5968778695a4b3c2d1e0f'.repeat(2);

  it('resolveLoopbackHostToken prefers disk token, falls back to valid loopback probe token, and rejects invalid or remote targets', () => {
    assert.equal(
      resolveLoopbackHostToken({
        host: '127.0.0.1',
        runtime: { token: VALID_DISK_TOKEN },
        info: { hostToken: VALID_PROBE_TOKEN },
      }),
      VALID_DISK_TOKEN,
    );
    assert.equal(
      resolveLoopbackHostToken({
        host: 'localhost',
        runtime: null,
        info: { hostToken: VALID_PROBE_TOKEN },
      }),
      VALID_PROBE_TOKEN,
    );
    assert.equal(
      resolveLoopbackHostToken({
        host: '::1',
        runtime: { token: 'not-valid' },
        info: { hostToken: VALID_PROBE_TOKEN },
      }),
      VALID_PROBE_TOKEN,
    );
    assert.equal(
      resolveLoopbackHostToken({
        host: '192.168.1.20',
        runtime: { token: VALID_DISK_TOKEN },
        info: { hostToken: VALID_PROBE_TOKEN },
      }),
      null,
    );
    for (const badToken of ['', 'short', 'g'.repeat(64), null, 12345]) {
      assert.equal(
        resolveLoopbackHostToken({
          host: '127.0.0.1',
          runtime: null,
          info: { hostToken: badToken },
        }),
        null,
      );
    }
  });

  it('stops a loopback server using GET /api/info hostToken when host-token-<port>.json is absent', async () => {
    const emptyDataDir = path.join(TMP_ROOT, 'go-stop-no-token-file');
    fs.mkdirSync(emptyDataDir, { recursive: true });
    let receivedStopToken = null;
    let serverRef = null;

    await withMockHttpServer(
      (req, res) => {
        if (req.url === '/api/info') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              ...createValidAirBridgeInfo(req.socket.localPort),
              hostToken: VALID_PROBE_TOKEN,
            }),
          );
          return;
        }
        if (req.method === 'POST' && req.url === '/api/network-settings/stop') {
          receivedStopToken = req.headers['x-airbridge-host-token'] || null;
          if (receivedStopToken !== VALID_PROBE_TOKEN) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Forbidden' }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true, stopping: true }));
          setTimeout(() => {
            serverRef?.closeAllConnections?.();
            serverRef?.close();
          }, 20);
          return;
        }
        res.writeHead(404);
        res.end();
      },
      async ({ port, server }) => {
        serverRef = server;
        const stopIo = createCaptureIo({
          env: { AIRBRIDGE_DATA_DIR: emptyDataDir },
          appDataDir: emptyDataDir,
        });
        const code = await runCli(
          ['stop', '--port', String(port), '--json'],
          stopIo,
        );
        assert.equal(code, 0, stopIo.getErr());
        const payload = JSON.parse(stopIo.getOut());
        assert.equal(payload.stopped, true);
        assert.equal(payload.wasRunning, true);
        assert.equal(payload.httpPort, port);
        assert.equal(receivedStopToken, VALID_PROBE_TOKEN);
      },
    );
  });

  it('restarts a loopback server in-process using GET /api/info hostToken when host-token-<port>.json is absent', async () => {
    const emptyDataDir = path.join(TMP_ROOT, 'go-restart-no-token-file');
    fs.mkdirSync(emptyDataDir, { recursive: true });
    let receivedRestartToken = null;

    await withMockHttpServer(
      (req, res) => {
        if (req.url === '/api/info') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              ...createValidAirBridgeInfo(req.socket.localPort),
              hostToken: VALID_PROBE_TOKEN,
            }),
          );
          return;
        }
        if (
          req.method === 'POST' &&
          req.url === '/api/network-settings/restart'
        ) {
          receivedRestartToken = req.headers['x-airbridge-host-token'] || null;
          if (receivedRestartToken !== VALID_PROBE_TOKEN) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Forbidden' }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              success: true,
              restarting: true,
              targetRuntime: { httpPort: req.socket.localPort },
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      },
      async ({ port }) => {
        const restartIo = createCaptureIo({
          env: { AIRBRIDGE_DATA_DIR: emptyDataDir },
          appDataDir: emptyDataDir,
        });
        const code = await runCli(
          ['restart', '--port', String(port), '--json'],
          restartIo,
        );
        assert.equal(code, 0, restartIo.getErr());
        const payload = JSON.parse(restartIo.getOut());
        assert.equal(payload.restarted, true);
        assert.equal(payload.inProcess, true);
        assert.equal(payload.running, true);
        assert.equal(payload.httpPort, port);
        assert.equal(receivedRestartToken, VALID_PROBE_TOKEN);
      },
    );
  });

  it('rejects invalid probe hostToken values and throws a clear actionable stopServer error without calling lifecycle endpoints', async () => {
    const emptyDataDir = path.join(TMP_ROOT, 'invalid-probe-token-dir');
    fs.mkdirSync(emptyDataDir, { recursive: true });
    let lifecycleCalls = 0;

    const fakeProbe = async () => ({
      status: 'ready',
      info: {
        ...createValidAirBridgeInfo(5099),
        hostToken: 'not-a-valid-hex-token',
      },
    });
    const fakeFetch = async () => {
      lifecycleCalls += 1;
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    };

    await assert.rejects(
      () =>
        stopServer({
          host: '127.0.0.1',
          port: 5099,
          portExplicit: true,
          appDataDir: emptyDataDir,
          env: {},
          probeImpl: fakeProbe,
          fetchImpl: fakeFetch,
          timeoutMs: 300,
        }),
      (err) => {
        assert.match(err.message, /Unable to stop AirBridge server/);
        assert.match(err.message, /airbridge status --port 5099/);
        assert.match(err.message, /stop the process listening on port 5099/i);
        return true;
      },
    );

    await assert.rejects(
      () =>
        restartServer({
          host: '127.0.0.1',
          port: 5099,
          portExplicit: true,
          appDataDir: emptyDataDir,
          env: {},
          probeImpl: fakeProbe,
          fetchImpl: fakeFetch,
          timeoutMs: 300,
        }),
      /Unable to stop AirBridge server/,
    );

    assert.equal(lifecycleCalls, 0);
  });

  it('never sends x-airbridge-host-token to non-loopback targets in stopServer, restartServer, or stageLocalPaths', async () => {
    let fetchCalled = false;
    const guardFetch = async () => {
      fetchCalled = true;
      return new Response('{}', { status: 200 });
    };
    const remoteProbe = async () => ({
      status: 'ready',
      info: {
        ...createValidAirBridgeInfo(5050),
        hostToken: VALID_PROBE_TOKEN,
      },
    });

    await assert.rejects(
      () =>
        stopServer({
          host: '192.168.1.20',
          port: 5050,
          portExplicit: true,
          probeImpl: remoteProbe,
          fetchImpl: guardFetch,
        }),
      /only supported from the host machine/i,
    );
    await assert.rejects(
      () =>
        restartServer({
          host: '192.168.1.20',
          port: 5050,
          portExplicit: true,
          probeImpl: remoteProbe,
          fetchImpl: guardFetch,
        }),
      /only supported from the host machine/i,
    );
    assert.equal(
      resolveLocalStageHostToken({
        host: '192.168.1.20',
        port: 5050,
        env: {},
        info: { hostToken: VALID_PROBE_TOKEN },
      }),
      null,
    );
    await assert.rejects(
      () =>
        stageLocalPaths({
          baseUrl: 'http://192.168.1.20:5050',
          paths: ['/tmp/example.txt'],
          info: { hostToken: VALID_PROBE_TOKEN },
          fetchImpl: guardFetch,
        }),
      /restricted to loopback/i,
    );
    assert.equal(fetchCalled, false);
  });

  it('airbridge send invokes POST /api/host/stage using loopback GET /api/info hostToken when no token file exists on disk', async () => {
    const emptyDataDir = path.join(TMP_ROOT, 'go-send-no-token-file');
    const workDir = path.join(TMP_ROOT, 'go-send-work');
    fs.mkdirSync(emptyDataDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });
    const sampleFile = path.join(workDir, 'hello.txt');
    fs.writeFileSync(sampleFile, 'hello go server\n', 'utf8');

    let stageRequest = null;

    await withMockHttpServer(
      (req, res) => {
        if (req.url === '/api/info') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              ...createValidAirBridgeInfo(req.socket.localPort),
              hostToken: VALID_PROBE_TOKEN,
            }),
          );
          return;
        }
        if (req.method === 'POST' && req.url === '/api/host/stage') {
          const chunks = [];
          req.on('data', (chunk) => chunks.push(chunk));
          req.on('end', () => {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            stageRequest = {
              hostToken: req.headers['x-airbridge-host-token'] || null,
              body,
            };
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                staged: true,
                files: [
                  {
                    id: 'file-1',
                    originalName: 'hello.txt',
                    size: 16,
                  },
                ],
                skippedHidden: [],
              }),
            );
          });
          return;
        }
        res.writeHead(404);
        res.end();
      },
      async ({ port }) => {
        const sendIo = createCaptureIo({
          cwd: workDir,
          env: { AIRBRIDGE_DATA_DIR: emptyDataDir },
          appDataDir: emptyDataDir,
        });
        const code = await runCli(
          [
            'send',
            '--port',
            String(port),
            '--no-autostart',
            '--json',
            sampleFile,
          ],
          sendIo,
        );
        assert.equal(code, 0, sendIo.getErr());
        assert.ok(stageRequest, 'expected POST /api/host/stage to be called');
        assert.equal(stageRequest.hostToken, VALID_PROBE_TOKEN);
        assert.deepEqual(stageRequest.body.paths, [sampleFile]);
        const output = JSON.parse(sendIo.getOut());
        assert.equal(output.staged, true);
      },
    );
  });

  it('airbridge send falls back to streaming upload when POST /api/host/stage returns 501', async () => {
    const emptyDataDir = path.join(TMP_ROOT, 'go-send-501-fallback');
    const workDir = path.join(TMP_ROOT, 'go-send-501-work');
    fs.mkdirSync(emptyDataDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });
    const sampleFile = path.join(workDir, 'fallback.txt');
    fs.writeFileSync(sampleFile, 'fallback content\n', 'utf8');

    let stageAttemptedWithToken = null;
    let uploadCalled = false;

    await withMockHttpServer(
      (req, res) => {
        if (req.url === '/api/info') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              ...createValidAirBridgeInfo(req.socket.localPort),
              hostToken: VALID_PROBE_TOKEN,
            }),
          );
          return;
        }
        if (req.method === 'POST' && req.url === '/api/host/stage') {
          stageAttemptedWithToken =
            req.headers['x-airbridge-host-token'] || null;
          res.writeHead(501, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              code: 'FEATURE_UNAVAILABLE',
              error: 'This action is not available on this server.',
            }),
          );
          return;
        }
        if (req.method === 'POST' && req.url === '/api/upload') {
          uploadCalled = true;
          req.resume();
          req.on('end', () => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                files: [
                  {
                    id: 'upload-1',
                    originalName: 'fallback.txt',
                    size: 17,
                  },
                ],
              }),
            );
          });
          return;
        }
        res.writeHead(404);
        res.end();
      },
      async ({ port }) => {
        const sendIo = createCaptureIo({
          cwd: workDir,
          env: { AIRBRIDGE_DATA_DIR: emptyDataDir },
          appDataDir: emptyDataDir,
        });
        const code = await runCli(
          [
            'send',
            '--port',
            String(port),
            '--no-autostart',
            '--json',
            sampleFile,
          ],
          sendIo,
        );
        assert.equal(code, 0, sendIo.getErr());
        assert.equal(stageAttemptedWithToken, VALID_PROBE_TOKEN);
        assert.equal(uploadCalled, true);
      },
    );
  });
});
