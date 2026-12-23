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
    assert.match(plistText, new RegExp(`<string>${SERVICE_LABEL}</string>`));
    assert.doesNotMatch(plistText, /<key>PORT<\/key>/);
    assert.doesNotMatch(plistText, /5050/);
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

test('native-host/host.cjs discovers active and configured custom ports and validates info.port', async () => {
  const dataDir = makeTempHome('host-discovery');
  const mockInfoServer = http.createServer((req, res) => {
    if (req.url === '/api/info') {
      const addr = mockInfoServer.address();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          port: addr.port,
          isHost: true,
          hostname: 'test-host',
          primaryIp: '127.0.0.1',
          allIps: ['127.0.0.1'],
          hostToken: 'a'.repeat(64),
          downloadsDir: dataDir,
          platform: process.platform,
          officeSecurity: { enabled: false },
          roomSettings: { roomName: 'Test Room' },
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    await new Promise((resolve) =>
      mockInfoServer.listen(0, '127.0.0.1', resolve),
    );
    const customPort = mockInfoServer.address().port;

    // isAirBridgeInfo validates info.port against expectedPort
    const sampleInfo = {
      port: customPort,
      isHost: true,
      hostname: 'test-host',
      primaryIp: '127.0.0.1',
      allIps: ['127.0.0.1'],
      hostToken: 'a'.repeat(64),
      downloadsDir: dataDir,
      platform: 'linux',
      officeSecurity: { enabled: false },
      roomSettings: { roomName: 'Test Room' },
    };
    assert.equal(nativeHost.isAirBridgeInfo(sampleInfo, customPort), true);
    assert.equal(nativeHost.isAirBridgeInfo(sampleInfo, 5050), false);
    assert.equal(nativeHost.isAirBridgeInfo(sampleInfo, 80), false);

    // 1. Discovery from .airbridge_state.json when no runtime token file exists
    fs.writeFileSync(
      path.join(dataDir, '.airbridge_state.json'),
      JSON.stringify({ networkSettings: { httpPort: customPort } }),
      'utf8',
    );
    assert.equal(
      nativeHost.resolveTargetPort({ appDataDir: dataDir, env: {} }),
      customPort,
    );

    const statusFromState = await nativeHost.getServerStatus(
      Date.now() + 5000,
      { appDataDir: dataDir, env: {} },
    );
    assert.deepEqual(statusFromState, {
      running: true,
      port: customPort,
      baseUrl: `http://localhost:${customPort}`,
    });

    // 2. Active host-token-<port>.json takes precedence over .airbridge_state.json
    fs.writeFileSync(
      path.join(dataDir, '.airbridge_state.json'),
      JSON.stringify({ networkSettings: { httpPort: 5050 } }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(dataDir, `host-token-${customPort}.json`),
      JSON.stringify({
        version: 1,
        pid: process.pid,
        port: customPort,
        token: 'b'.repeat(64),
        updatedAt: Date.now(),
      }),
      'utf8',
    );
    assert.equal(
      nativeHost.resolveTargetPort({ appDataDir: dataDir, env: {} }),
      customPort,
    );

    const statusFromToken = await nativeHost.getServerStatus(
      Date.now() + 5000,
      { appDataDir: dataDir, env: {} },
    );
    assert.deepEqual(statusFromToken, {
      running: true,
      port: customPort,
      baseUrl: `http://localhost:${customPort}`,
    });

    // 3. ensureServer returns running: true with port and baseUrl when already running
    const ensured = await nativeHost.ensureServer(Date.now() + 5000, {
      appDataDir: dataDir,
      env: {},
      config: {
        projectDir: PROJECT_DIR,
        nodePath: process.execPath,
        extensionOrigin: `chrome-extension://${VALID_EXTENSION_ID}/`,
      },
    });
    assert.deepEqual(ensured, {
      running: true,
      port: customPort,
      baseUrl: `http://localhost:${customPort}`,
    });
  } finally {
    mockInfoServer.closeAllConnections?.();
    await new Promise((resolve) => mockInfoServer.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
