const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const {
  HOST_NAME,
  SERVICE_LABEL,
  install,
  validateManifestFile,
} = require('../../native-host/install.cjs');
const nativeHost = require('../../native-host/host.cjs');

const VALID_EXTENSION_ID = 'mmcdohjcjbkehiabglfbjoppdlclnndc';
const PROJECT_DIR = path.resolve(__dirname, '..', '..');

function makeTempHome(prefix) {
  return fs.mkdtempSync(
    path.join(os.tmpdir(), `airbridge-native-host-${prefix}-`),
  );
}

test('native-host/install.cjs installs and validates manifest + systemd unit on Linux', () => {
  const homeDir = makeTempHome('linux');
  try {
    // Pre-create Chromium config dir so optional Chromium target is also registered
    fs.mkdirSync(path.join(homeDir, '.config', 'chromium'), {
      recursive: true,
    });

    const result = install({
      extensionId: VALID_EXTENSION_ID,
      platform: 'linux',
      homeDir,
      env: {},
      projectDir: PROJECT_DIR,
      skipDashboardCheck: true,
      skipDependencyCheck: true,
      silent: true,
    });

    assert.ok(result.registered.includes('Chrome'));
    assert.ok(result.registered.includes('Chromium'));
    assert.equal(result.manifestPaths.length, 2);

    const expectedOrigin = `chrome-extension://${VALID_EXTENSION_ID}/`;
    for (const manifestPath of result.manifestPaths) {
      const parsed = validateManifestFile(
        manifestPath,
        result.launcher,
        expectedOrigin,
      );
      assert.equal(parsed.name, HOST_NAME);
      assert.equal(parsed.type, 'stdio');
    }

    assert.ok(fs.existsSync(result.serviceFile));
    const unitText = fs.readFileSync(result.serviceFile, 'utf8');
    assert.doesNotMatch(unitText, /PORT=5050/);
    assert.match(unitText, /Environment=AUTO_OPEN=false/);
    assert.match(
      unitText,
      new RegExp(`Environment=AIRBRIDGE_EXTENSION_ID=${VALID_EXTENSION_ID}`),
    );

    const config = JSON.parse(
      fs.readFileSync(path.join(result.nativeDirectory, 'config.json'), 'utf8'),
    );
    assert.equal(config.platform, 'linux');
    assert.equal(config.serviceLabel, SERVICE_LABEL);
    assert.equal(config.extensionOrigin, expectedOrigin);
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('native-host/install.cjs installs and validates manifest + registry entries on Windows', () => {
  const homeDir = makeTempHome('win32');
  const regCalls = [];
  try {
    const result = install({
      extensionId: VALID_EXTENSION_ID,
      platform: 'win32',
      homeDir,
      env: { LOCALAPPDATA: path.join(homeDir, 'AppData', 'Local') },
      projectDir: PROJECT_DIR,
      skipDashboardCheck: true,
      skipDependencyCheck: true,
      silent: true,
      execFileSyncFn: (cmd, args) => {
        regCalls.push({ cmd, args });
        return '';
      },
    });

    assert.ok(result.registered.includes('Chrome'));
    assert.equal(result.manifestPaths.length, 1);
    assert.ok(result.launcher.endsWith('airbridge-native-host.cmd'));
    assert.ok(result.serviceFile.endsWith('start-server.cmd'));
    const cmdText = fs.readFileSync(result.serviceFile, 'utf8');
    assert.doesNotMatch(cmdText, /PORT=5050/i);
    assert.match(cmdText, /set AUTO_OPEN=false/);

    const expectedOrigin = `chrome-extension://${VALID_EXTENSION_ID}/`;
    const parsed = validateManifestFile(
      result.manifestPaths[0],
      result.launcher,
      expectedOrigin,
    );
    assert.equal(parsed.name, HOST_NAME);
    assert.equal(parsed.path, result.launcher);

    const chromeRegCall = regCalls.find(
      (call) =>
        call.cmd === 'reg.exe' &&
        call.args.includes(
          `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${HOST_NAME}`,
        ),
    );
    assert.ok(
      chromeRegCall,
      'Expected reg.exe call registering Chrome native messaging host',
    );
    assert.ok(chromeRegCall.args.includes(result.manifestPaths[0]));
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('native-host/install.cjs installs and validates manifest + LaunchAgent plist on macOS', () => {
  const homeDir = makeTempHome('darwin');
  try {
    const result = install({
      extensionId: VALID_EXTENSION_ID,
      platform: 'darwin',
      homeDir,
      env: {},
      projectDir: PROJECT_DIR,
      skipDashboardCheck: true,
      skipDependencyCheck: true,
      silent: true,
      execFileSyncFn: () => '',
      applicationsDirectories: [path.join(homeDir, 'Applications')],
    });

    assert.ok(result.registered.includes('Chrome'));
    assert.equal(result.manifestPaths.length, 1);
    assert.ok(fs.existsSync(result.serviceFile));
    const plistText = fs.readFileSync(result.serviceFile, 'utf8');
    assert.doesNotMatch(plistText, /<key>PORT<\/key>/);
    assert.doesNotMatch(plistText, /5050/);
    assert.match(plistText, new RegExp(`<string>${SERVICE_LABEL}</string>`));
    assert.match(
      plistText,
      new RegExp(`<string>${VALID_EXTENSION_ID}</string>`),
    );

    const expectedOrigin = `chrome-extension://${VALID_EXTENSION_ID}/`;
    const parsed = validateManifestFile(
      result.manifestPaths[0],
      result.launcher,
      expectedOrigin,
    );
    assert.equal(parsed.name, HOST_NAME);
    assert.equal(parsed.path, result.launcher);
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('native-host/install.cjs rejects invalid extension IDs', () => {
  assert.throws(
    () =>
      install({
        extensionId: 'not-a-valid-id',
        platform: 'linux',
        skipDashboardCheck: true,
        skipDependencyCheck: true,
        silent: true,
      }),
    /32-letter extension ID/,
  );
});

test('native-host/host.cjs resolves persisted custom HTTP port from .airbridge_state.json', () => {
  const dataDir = makeTempHome('state-port');
  try {
    // Missing state file defaults to 5050
    assert.equal(
      nativeHost.resolveConfiguredPort({ appDataDir: dataDir, env: {} }),
      5050,
    );

    // Persisted port 5151 in .airbridge_state.json is resolved
    fs.writeFileSync(
      path.join(dataDir, '.airbridge_state.json'),
      JSON.stringify({ networkSettings: { httpPort: 5151 } }),
      'utf8',
    );
    assert.equal(
      nativeHost.resolveConfiguredPort({ appDataDir: dataDir, env: {} }),
      5151,
    );

    // Invalid persisted port (< 1024 or > 65535) falls back to 5050
    fs.writeFileSync(
      path.join(dataDir, '.airbridge_state.json'),
      JSON.stringify({ networkSettings: { httpPort: 80 } }),
      'utf8',
    );
    assert.equal(
      nativeHost.resolveConfiguredPort({ appDataDir: dataDir, env: {} }),
      5050,
    );

    // Explicit env.PORT overrides persisted state
    fs.writeFileSync(
      path.join(dataDir, '.airbridge_state.json'),
      JSON.stringify({ networkSettings: { httpPort: 5151 } }),
      'utf8',
    );
    assert.equal(
      nativeHost.resolveConfiguredPort({
        appDataDir: dataDir,
        env: { PORT: '6161' },
      }),
      6161,
    );
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('native-host/host.cjs probes custom persisted port and returns { running, port, url } from getServerStatus', async () => {
  const dataDir = makeTempHome('probe-port');
  let mockServer = null;
  try {
    let listeningPort = 0;
    mockServer = http.createServer((req, res) => {
      if (req.url === '/api/info') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            port: listeningPort,
            isHost: true,
            hostname: 'test-host',
            primaryIp: '192.168.1.42',
            allIps: [],
            hostToken: 'a'.repeat(64),
            downloadsDir: '/tmp/downloads',
            platform: 'linux',
            officeSecurity: { enabled: false },
            roomSettings: { roomName: 'AirBridge Room' },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
    listeningPort = mockServer.address().port;

    fs.writeFileSync(
      path.join(dataDir, '.airbridge_state.json'),
      JSON.stringify({ networkSettings: { httpPort: listeningPort } }),
      'utf8',
    );

    assert.equal(
      nativeHost.isAirBridgeInfo(
        {
          port: 5151,
          isHost: true,
          hostname: 'test-host',
          primaryIp: '192.168.1.42',
          allIps: [],
          hostToken: 'a'.repeat(64),
          downloadsDir: '/tmp/downloads',
          platform: 'linux',
          officeSecurity: { enabled: false },
          roomSettings: { roomName: 'AirBridge Room' },
        },
        5151,
      ),
      true,
    );

    const runningStatus = await nativeHost.getServerStatus(Date.now() + 5000, {
      appDataDir: dataDir,
      env: {},
    });
    assert.deepEqual(runningStatus, {
      running: true,
      port: listeningPort,
      url: `http://localhost:${listeningPort}`,
    });

    // After closing server, getServerStatus reports running: false with same resolved port & url
    await new Promise((resolve) => mockServer.close(resolve));
    mockServer = null;

    const stoppedStatus = await nativeHost.getServerStatus(Date.now() + 5000, {
      appDataDir: dataDir,
      env: {},
    });
    assert.deepEqual(stoppedStatus, {
      running: false,
      port: listeningPort,
      url: `http://localhost:${listeningPort}`,
    });
  } finally {
    if (mockServer) {
      await new Promise((resolve) => mockServer.close(resolve));
    }
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
