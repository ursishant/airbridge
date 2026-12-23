const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-native-host-test-'),
);
const DATA_DIR = path.join(TEST_ROOT_DIR, 'data');
const UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(UPLOADS_DIR, { recursive: true });

process.env.AIRBRIDGE_UPLOADS_DIR = UPLOADS_DIR;
process.env.AIRBRIDGE_DATA_DIR = DATA_DIR;
process.env.DISABLE_HTTPS = '1';
process.env.AIRBRIDGE_NO_AUTO_OPEN = '1';

const { server, stateStore } = require('../index');
const {
  writeHostRuntimeToken,
  removeHostRuntimeToken,
} = require('../security/hostRuntimeToken');
const nativeHost = require('../../native-host/host.cjs');

const VALID_EXTENSION_ID = 'mmcdohjcjbkehiabglfbjoppdlclnndc';
const VALID_EXTENSION_ORIGIN = `chrome-extension://${VALID_EXTENSION_ID}/`;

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

function sendStdioNativeMessage(hostScriptPath, origin, payload, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [hostScriptPath, origin], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const outChunks = [];
    const errChunks = [];
    child.stdout.on('data', (chunk) => outChunks.push(chunk));
    child.stderr.on('data', (chunk) => errChunks.push(chunk));
    child.on('error', reject);
    child.on('close', () => {
      const buf = Buffer.concat(outChunks);
      if (buf.length < 4) {
        reject(
          new Error(
            `No native response received (stderr=${Buffer.concat(errChunks).toString('utf8')})`,
          ),
        );
        return;
      }
      const len = buf.readUInt32LE(0);
      const body = buf.subarray(4, 4 + len).toString('utf8');
      resolve(JSON.parse(body));
    });

    const encoded = Buffer.from(JSON.stringify(payload), 'utf8');
    const header = Buffer.alloc(4);
    header.writeUInt32LE(encoded.length, 0);
    child.stdin.end(Buffer.concat([header, encoded]));
  });
}

after(async () => {
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    if (server.listening) {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

describe('native-host/host.cjs port discovery and validation', () => {
  it('raises MAX_MESSAGE_BYTES to 512 KiB and validates custom port bounds', () => {
    assert.equal(nativeHost.MAX_MESSAGE_BYTES, 512 * 1024);
    assert.equal(nativeHost.MAX_CLIPBOARD_BYTES, 256 * 1024);

    assert.equal(nativeHost.isValidPort(1024), true);
    assert.equal(nativeHost.isValidPort(5050), true);
    assert.equal(nativeHost.isValidPort(65535), true);
    assert.equal(nativeHost.isValidPort(1023), false);
    assert.equal(nativeHost.isValidPort(65536), false);
    assert.equal(nativeHost.isValidPort('abc'), false);
    assert.equal(nativeHost.isValidPort(null), false);
  });

  it('discovers ports from active host-token-<port>.json, .airbridge_state.json, or default 5050', () => {
    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'airbridge-nh-discover-'),
    );
    try {
      // 1. Default 5050 when empty
      assert.equal(
        nativeHost.discoverServerPort({ appDataDir: tmpDir, env: {} }),
        5050,
      );

      // 2. Persisted .airbridge_state.json networkSettings.httpPort
      fs.writeFileSync(
        path.join(tmpDir, '.airbridge_state.json'),
        JSON.stringify({ networkSettings: { httpPort: 8123 } }),
        'utf8',
      );
      assert.equal(
        nativeHost.discoverServerPort({ appDataDir: tmpDir, env: {} }),
        8123,
      );

      // 3. Stale runtime token (dead PID) is ignored in favor of persisted port
      fs.writeFileSync(
        path.join(tmpDir, 'host-token-9999.json'),
        JSON.stringify({
          version: 1,
          pid: 99999999,
          port: 9999,
          token: 'a'.repeat(64),
          updatedAt: Date.now() + 1000,
        }),
        'utf8',
      );
      assert.equal(
        nativeHost.discoverServerPort({ appDataDir: tmpDir, env: {} }),
        8123,
      );

      // 4. Live runtime token takes precedence over persisted state
      fs.writeFileSync(
        path.join(tmpDir, 'host-token-8444.json'),
        JSON.stringify({
          version: 1,
          pid: process.pid,
          port: 8444,
          token: 'b'.repeat(64),
          updatedAt: Date.now(),
        }),
        'utf8',
      );
      assert.equal(
        nativeHost.discoverServerPort({ appDataDir: tmpDir, env: {} }),
        8444,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('validates isAirBridgeInfo against expected custom port', () => {
    const validInfo = {
      port: 8080,
      isHost: true,
      hostname: 'test-host',
      primaryIp: '192.168.1.5',
      allIps: [],
      hostToken: 'a'.repeat(64),
      downloadsDir: '/tmp/downloads',
      platform: 'linux',
      officeSecurity: { enabled: false },
      roomSettings: { roomName: 'Studio' },
    };

    assert.equal(nativeHost.isAirBridgeInfo(validInfo, 8080), true);
    assert.equal(nativeHost.isAirBridgeInfo(validInfo, 5050), false);
    assert.equal(nativeHost.isAirBridgeInfo({ ...validInfo, port: 80 }), false);
  });
});

describe('native-host/host.cjs actions against a custom-port AirBridge server', () => {
  it('handles getStatus, getInfo, postClipboard, validation, and stdio framing on a custom port', async () => {
    await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const customPort = server.address().port;
    assert.notEqual(customPort, 5050);

    writeHostRuntimeToken({
      appDataDir: DATA_DIR,
      port: customPort,
      token: 'c'.repeat(64),
      pid: process.pid,
    });

    try {
      const opts = {
        appDataDir: DATA_DIR,
        env: { AIRBRIDGE_DATA_DIR: DATA_DIR },
      };
      const deadline = Date.now() + 10000;

      // 1. getServerStatus discovers custom port and returns URL
      const status = await nativeHost.getServerStatus(deadline, opts);
      assert.deepEqual(status, {
        running: true,
        port: customPort,
        url: `http://localhost:${customPort}`,
      });

      // 2. getInfo returns /api/info payload from custom port
      const infoRes = await nativeHost.getInfo(deadline, opts);
      assert.equal(infoRes.port, customPort);
      assert.equal(infoRes.url, `http://localhost:${customPort}`);
      assert.equal(infoRes.info.port, customPort);
      assert.equal(infoRes.info.isHost, true);

      // 3. postClipboard forwards text to custom port
      const clipRes = await nativeHost.postClipboard(
        { action: 'postClipboard', text: 'Custom port hello' },
        deadline,
        opts,
      );
      assert.equal(clipRes.port, customPort);
      assert.equal(clipRes.url, `http://localhost:${customPort}`);
      assert.equal(clipRes.data.success, true);

      // 4. postClipboard enforces empty and 256 KiB UTF-8 limits before forwarding
      await assert.rejects(
        () =>
          nativeHost.postClipboard(
            { action: 'postClipboard', text: '   ' },
            deadline,
            opts,
          ),
        (err) =>
          err.message === 'Clipboard text is required.' && err.status === 400,
      );
      await assert.rejects(
        () =>
          nativeHost.postClipboard(
            { action: 'postClipboard', text: '😀'.repeat(64 * 1024 + 1) },
            deadline,
            opts,
          ),
        (err) =>
          err.message === 'Clipboard text exceeds the 256 KiB limit.' &&
          err.status === 413,
      );

      // 5. Offline port reports offline: true
      const offlineDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'airbridge-nh-offline-'),
      );
      try {
        const unusedPort = await getFreePort();
        fs.writeFileSync(
          path.join(offlineDir, '.airbridge_state.json'),
          JSON.stringify({ networkSettings: { httpPort: unusedPort } }),
          'utf8',
        );
        const offlineStatus = await nativeHost.getServerStatus(deadline, {
          appDataDir: offlineDir,
          env: {},
        });
        assert.deepEqual(offlineStatus, {
          running: false,
          port: unusedPort,
          url: `http://localhost:${unusedPort}`,
        });
        await assert.rejects(
          () =>
            nativeHost.postClipboard(
              { action: 'postClipboard', text: 'offline test' },
              deadline,
              { appDataDir: offlineDir, env: {} },
            ),
          (err) => err.offline === true,
        );
      } finally {
        fs.rmSync(offlineDir, { recursive: true, force: true });
      }

      // 6. End-to-end stdio native messaging framing (including 256 KiB clipboard payload)
      const hostInstallDir = path.join(TEST_ROOT_DIR, 'installed-host');
      fs.mkdirSync(hostInstallDir, { recursive: true });
      const installedHostPath = path.join(hostInstallDir, 'host.cjs');
      fs.copyFileSync(
        path.resolve(__dirname, '../../native-host/host.cjs'),
        installedHostPath,
      );
      fs.writeFileSync(
        path.join(hostInstallDir, 'config.json'),
        JSON.stringify({
          platform: process.platform,
          projectDir: path.resolve(__dirname, '../..'),
          nodePath: process.execPath,
          serviceLabel: 'com.airbridge.server',
          extensionOrigin: VALID_EXTENSION_ORIGIN,
        }),
        'utf8',
      );
      const childEnv = {
        ...process.env,
        AIRBRIDGE_DATA_DIR: DATA_DIR,
      };
      delete childEnv.PORT;

      const stdioStatus = await sendStdioNativeMessage(
        installedHostPath,
        VALID_EXTENSION_ORIGIN,
        { action: 'getStatus' },
        childEnv,
      );
      assert.equal(stdioStatus.ok, true);
      assert.equal(stdioStatus.running, true);
      assert.equal(stdioStatus.port, customPort);
      assert.equal(stdioStatus.url, `http://localhost:${customPort}`);

      const stdioInfo = await sendStdioNativeMessage(
        installedHostPath,
        VALID_EXTENSION_ORIGIN,
        { action: 'getInfo' },
        childEnv,
      );
      assert.equal(stdioInfo.ok, true);
      assert.equal(stdioInfo.port, customPort);
      assert.equal(stdioInfo.info.port, customPort);

      // 200 KiB payload exceeds old 64 KiB limit but succeeds under new 512 KiB limit
      const largeText = 'x'.repeat(200 * 1024);
      const stdioClip = await sendStdioNativeMessage(
        installedHostPath,
        VALID_EXTENSION_ORIGIN,
        { action: 'postClipboard', text: largeText },
        childEnv,
      );
      assert.equal(stdioClip.ok, true);
      assert.equal(stdioClip.port, customPort);
      assert.equal(stdioClip.data.success, true);

      // Oversized 256 KiB + 1 payload rejected with status 413
      const stdioOversized = await sendStdioNativeMessage(
        installedHostPath,
        VALID_EXTENSION_ORIGIN,
        { action: 'postClipboard', text: 'x'.repeat(256 * 1024 + 1) },
        childEnv,
      );
      assert.equal(stdioOversized.ok, false);
      assert.equal(stdioOversized.status, 413);
    } finally {
      removeHostRuntimeToken({
        appDataDir: DATA_DIR,
        port: customPort,
        pid: process.pid,
      });
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
