const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const http = require('node:http');
const crypto = require('node:crypto');

const {
  HOST_NAME,
  SERVICE_LABEL,
  DEFAULT_FIREFOX_EXTENSION_ID,
  install,
  validateManifestFile,
  validateFirefoxManifestFile,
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
    assert.ok(result.registered.includes('Firefox'));
    assert.equal(result.manifestPaths.length, 2);
    assert.equal(result.firefoxManifestPaths.length, 1);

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

    const firefoxManifest = validateFirefoxManifestFile(
      result.firefoxManifestPaths[0],
      result.launcher,
      DEFAULT_FIREFOX_EXTENSION_ID,
    );
    assert.ok(
      result.firefoxManifestPaths[0].endsWith(
        path.join('.mozilla', 'native-messaging-hosts', `${HOST_NAME}.json`),
      ),
    );
    assert.deepEqual(firefoxManifest.allowed_extensions, [
      DEFAULT_FIREFOX_EXTENSION_ID,
    ]);

    assert.ok(fs.existsSync(result.serviceFile));
    const unitText = fs.readFileSync(result.serviceFile, 'utf8');
    assert.doesNotMatch(unitText, /Environment=PORT=5050/);
    assert.match(unitText, /Environment=AUTO_OPEN=false/);
    assert.match(
      unitText,
      new RegExp(`Environment=AIRBRIDGE_EXTENSION_ID=${VALID_EXTENSION_ID}`),
    );
    assert.match(
      unitText,
      new RegExp(
        `Environment=AIRBRIDGE_FIREFOX_EXTENSION_ID=${DEFAULT_FIREFOX_EXTENSION_ID}`,
      ),
    );

    const config = JSON.parse(
      fs.readFileSync(path.join(result.nativeDirectory, 'config.json'), 'utf8'),
    );
    assert.equal(config.platform, 'linux');
    assert.equal(config.serviceLabel, SERVICE_LABEL);
    assert.equal(config.extensionOrigin, expectedOrigin);
    assert.equal(config.firefoxExtensionId, DEFAULT_FIREFOX_EXTENSION_ID);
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
    assert.ok(result.registered.includes('Firefox'));
    assert.equal(result.manifestPaths.length, 1);
    assert.equal(result.firefoxManifestPaths.length, 1);
    assert.ok(result.launcher.endsWith('airbridge-native-host.cmd'));
    assert.ok(result.serviceFile.endsWith('start-server.cmd'));
    const startServerCmd = fs.readFileSync(result.serviceFile, 'utf8');
    assert.doesNotMatch(startServerCmd, /set PORT=5050/i);

    const expectedOrigin = `chrome-extension://${VALID_EXTENSION_ID}/`;
    const parsed = validateManifestFile(
      result.manifestPaths[0],
      result.launcher,
      expectedOrigin,
    );
    assert.equal(parsed.name, HOST_NAME);
    assert.equal(parsed.path, result.launcher);

    const parsedFirefox = validateFirefoxManifestFile(
      result.firefoxManifestPaths[0],
      result.launcher,
      DEFAULT_FIREFOX_EXTENSION_ID,
    );
    assert.deepEqual(parsedFirefox.allowed_extensions, [
      DEFAULT_FIREFOX_EXTENSION_ID,
    ]);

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

    const firefoxRegCall = regCalls.find(
      (call) =>
        call.cmd === 'reg.exe' &&
        call.args.includes(
          `HKCU\\Software\\Mozilla\\NativeMessagingHosts\\${HOST_NAME}`,
        ),
    );
    assert.ok(
      firefoxRegCall,
      'Expected reg.exe call registering Firefox native messaging host',
    );
    assert.ok(firefoxRegCall.args.includes(result.firefoxManifestPaths[0]));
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
    assert.ok(result.registered.includes('Firefox'));
    assert.equal(result.manifestPaths.length, 1);
    assert.equal(result.firefoxManifestPaths.length, 1);
    assert.ok(fs.existsSync(result.serviceFile));
    const plistText = fs.readFileSync(result.serviceFile, 'utf8');
    assert.doesNotMatch(plistText, /<key>PORT<\/key>/);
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

    const parsedFirefox = validateFirefoxManifestFile(
      result.firefoxManifestPaths[0],
      result.launcher,
      DEFAULT_FIREFOX_EXTENSION_ID,
    );
    assert.ok(
      result.firefoxManifestPaths[0].endsWith(
        path.join(
          'Library',
          'Application Support',
          'Mozilla',
          'NativeMessagingHosts',
          `${HOST_NAME}.json`,
        ),
      ),
    );
    assert.deepEqual(parsedFirefox.allowed_extensions, [
      DEFAULT_FIREFOX_EXTENSION_ID,
    ]);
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
  assert.throws(
    () =>
      install({
        extensionId: VALID_EXTENSION_ID,
        firefoxExtensionId: 'not a valid gecko id',
        platform: 'linux',
        skipDashboardCheck: true,
        skipDependencyCheck: true,
        silent: true,
      }),
    /valid Firefox add-on ID/,
  );
});

test('native-host/host.cjs resolves custom HTTP port from .airbridge_state.json and probes it in getServerStatus', async () => {
  const dataDir = makeTempHome('state-port');
  let mockServer;
  try {
    const hostToken = crypto.randomBytes(32).toString('hex');
    mockServer = http.createServer((req, res) => {
      if (req.url === '/api/info') {
        const port = mockServer.address().port;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            port,
            isHost: true,
            hostname: 'test-host',
            primaryIp: '192.168.1.42',
            allIps: ['192.168.1.42'],
            hostToken,
            downloadsDir: '/tmp/downloads',
            platform: 'linux',
            officeSecurity: { enabled: false },
            roomSettings: { roomName: 'Studio' },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
    const customPort = mockServer.address().port;

    fs.writeFileSync(
      path.join(dataDir, '.airbridge_state.json'),
      JSON.stringify({ networkSettings: { httpPort: customPort } }),
      'utf8',
    );

    const resolvedPort = nativeHost.resolveConfiguredPort({
      env: { AIRBRIDGE_DATA_DIR: dataDir },
    });
    assert.equal(resolvedPort, customPort);

    const status = await nativeHost.getServerStatus(Date.now() + 5000, {
      env: { AIRBRIDGE_DATA_DIR: dataDir },
    });
    assert.deepEqual(status, {
      running: true,
      port: customPort,
      url: `http://localhost:${customPort}`,
    });
  } finally {
    if (mockServer) {
      mockServer.closeAllConnections?.();
      await new Promise((resolve) => mockServer.close(resolve));
    }
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('native-host/host.cjs authorizes Chromium extensionOrigin and Firefox extension IDs', () => {
  const config = {
    extensionOrigin: `chrome-extension://${VALID_EXTENSION_ID}/`,
    firefoxExtensionId: DEFAULT_FIREFOX_EXTENSION_ID,
  };
  assert.equal(
    nativeHost.isAuthorizedCaller(
      ['node', 'host.cjs', `chrome-extension://${VALID_EXTENSION_ID}/`],
      config,
    ),
    true,
  );
  assert.equal(
    nativeHost.isAuthorizedCaller(
      [
        'node',
        'host.cjs',
        '/home/user/.mozilla/native-messaging-hosts/com.airbridge.host.json',
        DEFAULT_FIREFOX_EXTENSION_ID,
      ],
      config,
    ),
    true,
  );
  assert.equal(
    nativeHost.isAuthorizedCaller(
      [
        'node',
        'host.cjs',
        'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/',
      ],
      config,
    ),
    false,
  );
  assert.equal(
    nativeHost.isAuthorizedCaller(
      [
        'node',
        'host.cjs',
        '/home/user/.mozilla/native-messaging-hosts/com.airbridge.host.json',
        'evil@example.com',
      ],
      config,
    ),
    false,
  );
});
