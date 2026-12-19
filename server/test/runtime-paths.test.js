'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const runtimePaths = require('../../shared/runtimePaths');
const {
  HOST_TOKEN_PREFIX,
  HOST_TOKEN_SUFFIX,
  getAppDataDir,
  normalizePortNumber,
  getHostTokenFilePath,
} = runtimePaths;
const stateStore = require('../lib/stateStore');
const hostRuntimeToken = require('../security/hostRuntimeToken');
const stage = require('../../bin/lib/stage');

const TEST_ROOT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-runtime-paths-'));

after(() => {
  fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
});

describe('shared/runtimePaths', () => {
  it('exports token filename constants and path helpers', () => {
    assert.equal(HOST_TOKEN_PREFIX, 'host-token-');
    assert.equal(HOST_TOKEN_SUFFIX, '.json');
    assert.equal(typeof getAppDataDir, 'function');
    assert.equal(typeof normalizePortNumber, 'function');
    assert.equal(typeof getHostTokenFilePath, 'function');
  });

  it('resolves AIRBRIDGE_DATA_DIR override ahead of platform defaults', () => {
    const customRel = './custom-airbridge-data';
    assert.equal(
      getAppDataDir({ AIRBRIDGE_DATA_DIR: customRel }, 'darwin', '/Users/alice'),
      path.resolve(customRel),
    );
    assert.equal(
      getAppDataDir({ AIRBRIDGE_DATA_DIR: customRel, APPDATA: 'C:\\Roaming' }, 'win32', 'C:\\Users\\alice'),
      path.resolve(customRel),
    );
    assert.equal(
      getAppDataDir({ AIRBRIDGE_DATA_DIR: customRel, XDG_CONFIG_HOME: '/tmp/xdg' }, 'linux', '/home/alice'),
      path.resolve(customRel),
    );
  });

  it('resolves OS-specific app-data paths for darwin, win32, and linux', () => {
    assert.equal(
      getAppDataDir({}, 'darwin', '/Users/alice'),
      path.join('/Users/alice', 'Library', 'Application Support', 'AirBridge'),
    );

    assert.equal(
      getAppDataDir({ APPDATA: '/win/appdata' }, 'win32', '/Users/alice'),
      path.join('/win/appdata', 'AirBridge'),
    );
    assert.equal(
      getAppDataDir({}, 'win32', '/Users/alice'),
      path.join('/Users/alice', 'AppData', 'Roaming', 'AirBridge'),
    );

    assert.equal(
      getAppDataDir({ XDG_CONFIG_HOME: '/home/alice/.custom-config' }, 'linux', '/home/alice'),
      path.join('/home/alice/.custom-config', 'airbridge'),
    );
    assert.equal(
      getAppDataDir({}, 'linux', '/home/alice'),
      path.join('/home/alice', '.config', 'airbridge'),
    );
  });

  it('validates port bounds from 1 to 65535', () => {
    assert.equal(normalizePortNumber(1), 1);
    assert.equal(normalizePortNumber(3000), 3000);
    assert.equal(normalizePortNumber(65535), 65535);
    assert.equal(normalizePortNumber('8080'), 8080);

    for (const invalid of [0, -1, 65536, 3000.5, Number.NaN, Infinity, -Infinity, '', null, undefined, 'abc', {}]) {
      assert.equal(normalizePortNumber(invalid), null, `Expected null for port ${String(invalid)}`);
    }
  });

  it('formats host token paths and enforces directory containment', () => {
    const appDir = path.join(TEST_ROOT_DIR, 'data');
    assert.equal(
      getHostTokenFilePath(appDir, 3000),
      path.join(path.resolve(appDir), 'host-token-3000.json'),
    );
    assert.equal(
      getHostTokenFilePath(appDir, '65535'),
      path.join(path.resolve(appDir), 'host-token-65535.json'),
    );

    // Invalid ports and missing/non-string appDataDir
    assert.equal(getHostTokenFilePath(appDir, 0), null);
    assert.equal(getHostTokenFilePath(appDir, 65536), null);
    assert.equal(getHostTokenFilePath('', 3000), null);
    assert.equal(getHostTokenFilePath(null, 3000), null);
    assert.equal(getHostTokenFilePath(12345, 3000), null);

    // Containment check: filesystem root cannot satisfy resolvedDir + path.sep prefix
    const fsRoot = path.parse(path.resolve(appDir)).root;
    assert.equal(getHostTokenFilePath(fsRoot, 3000), null);
  });

  it('re-exports shared helpers cleanly and keeps bin/lib/stage decoupled from server/', () => {
    assert.strictEqual(stateStore.getAppDataDir, getAppDataDir);
    assert.strictEqual(hostRuntimeToken.getHostTokenFilePath, getHostTokenFilePath);
    assert.strictEqual(stage.getAppDataDir, getAppDataDir);

    const repoRoot = path.resolve(__dirname, '..', '..');
    const stagePath = path.join(repoRoot, 'bin', 'lib', 'stage.js');
    const loadedServerModules = execFileSync(
      process.execPath,
      [
        '-e',
        [
          `require(${JSON.stringify(stagePath)});`,
          `const serverPrefix = ${JSON.stringify(path.join(repoRoot, 'server') + path.sep)};`,
          'const matches = Object.keys(require.cache).filter((k) => k.startsWith(serverPrefix));',
          'process.stdout.write(JSON.stringify(matches));',
        ].join(' '),
      ],
      { encoding: 'utf8' },
    );
    assert.deepEqual(JSON.parse(loadedServerModules), []);
  });
});

describe('bin/lib/stage readHostRuntimeToken', () => {
  it('round-trips tokens written by writeHostRuntimeToken via options.appDataDir and env.AIRBRIDGE_DATA_DIR', () => {
    const appDataDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'token-roundtrip-'));
    const token = crypto.randomBytes(32).toString('hex');
    const port = 43210;

    const writtenPath = hostRuntimeToken.writeHostRuntimeToken({
      appDataDir,
      port,
      token,
      pid: process.pid,
    });
    assert.equal(writtenPath, getHostTokenFilePath(appDataDir, port));

    assert.equal(stage.readHostRuntimeToken(port, {}, { appDataDir }), token);
    assert.equal(stage.readHostRuntimeToken(String(port), { AIRBRIDGE_DATA_DIR: appDataDir }), token);

    assert.equal(hostRuntimeToken.removeHostRuntimeToken({ appDataDir, port, pid: process.pid }), true);
    assert.equal(stage.readHostRuntimeToken(port, {}, { appDataDir }), null);
  });

  it('returns null for invalid ports, containment failures, missing files, and malformed payloads', () => {
    const appDataDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'token-invalid-'));

    assert.equal(stage.readHostRuntimeToken(0, {}, { appDataDir }), null);
    assert.equal(stage.readHostRuntimeToken(65536, {}, { appDataDir }), null);
    assert.equal(stage.readHostRuntimeToken('not-a-port', {}, { appDataDir }), null);
    assert.equal(stage.readHostRuntimeToken(3000, {}, { appDataDir }), null);

    const fsRoot = path.parse(path.resolve(appDataDir)).root;
    assert.equal(stage.readHostRuntimeToken(3000, {}, { appDataDir: fsRoot }), null);

    // Invalid JSON
    const badJsonPath = getHostTokenFilePath(appDataDir, 3001);
    fs.writeFileSync(badJsonPath, '{not-json', 'utf8');
    assert.equal(stage.readHostRuntimeToken(3001, {}, { appDataDir }), null);

    // Invalid token format (not 32-128 hex chars)
    const badTokenPath = getHostTokenFilePath(appDataDir, 3002);
    fs.writeFileSync(badTokenPath, JSON.stringify({ token: 'short-invalid-token' }), 'utf8');
    assert.equal(stage.readHostRuntimeToken(3002, {}, { appDataDir }), null);
  });
});
