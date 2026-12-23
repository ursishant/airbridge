'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { Writable } = require('node:stream');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-cli-hosts-test-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const { parseArgs, getHelpText } = require('../lib/args');
const {
  getHostsConfigPath,
  normalizeAlias,
  deriveAliasFromBaseUrl,
  loadHostProfiles,
  upsertHostProfile,
  removeHostProfile,
  setDefaultHostProfile,
  getHostProfile,
  listHostProfiles,
} = require('../lib/hostProfiles');
const {
  resolveConnectionTarget,
  resolveTargetServerEndpoint,
  ensureServerRunning,
} = require('../lib/serverControl');
const { runCli } = require('../airbridge');
const { server, stateStore } = require('../../server/index');

function createCaptureIo(extra = {}) {
  let out = '';
  let err = '';
  const stdout = new Writable({
    write(chunk, _encoding, callback) {
      out += chunk.toString('utf8');
      callback();
    },
  });
  const stderr = new Writable({
    write(chunk, _encoding, callback) {
      err += chunk.toString('utf8');
      callback();
    },
  });
  return {
    stdout,
    stderr,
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

after(async () => {
  try {
    if (stateStore && stateStore.state && stateStore.state.officeSecurity) {
      stateStore.state.officeSecurity.enabled = false;
      stateStore.state.officeSecurity.pin = '';
    }
  } catch {}
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

describe('Host profile store (CRUD, config paths, atomic 0600 writes, redaction)', () => {
  it('resolves hosts.json path respecting XDG_CONFIG_HOME on Linux/macOS and APPDATA on Windows', () => {
    assert.equal(
      getHostsConfigPath({
        platform: 'linux',
        homeDir: '/home/alice',
        env: { XDG_CONFIG_HOME: '/custom/xdg' },
      }),
      path.join('/custom/xdg', 'airbridge', 'hosts.json'),
    );
    assert.equal(
      getHostsConfigPath({
        platform: 'darwin',
        homeDir: '/Users/alice',
        env: {},
      }),
      path.join('/Users/alice', '.config', 'airbridge', 'hosts.json'),
    );
    assert.equal(
      getHostsConfigPath({
        platform: 'darwin',
        homeDir: '/Users/alice',
        env: { XDG_CONFIG_HOME: '/Users/alice/.xdg' },
      }),
      path.join('/Users/alice/.xdg', 'airbridge', 'hosts.json'),
    );
    assert.equal(
      getHostsConfigPath({
        platform: 'win32',
        homeDir: 'C:\\Users\\alice',
        env: { APPDATA: 'C:\\Users\\alice\\AppData\\Roaming' },
      }),
      path.join(
        'C:\\Users\\alice\\AppData\\Roaming',
        'airbridge',
        'hosts.json',
      ),
    );
  });

  it('performs profile CRUD, atomic writes, POSIX 0600 permissions, and PIN redaction', () => {
    const xdgDir = path.join(TEST_ROOT_DIR, 'store-crud-xdg');
    const opts = { xdgConfigHome: xdgDir, platform: process.platform };

    // Initial empty store
    const initial = listHostProfiles(opts);
    assert.deepEqual(initial.hosts, []);
    assert.equal(initial.defaultAlias, null);

    // Add host with PIN and set default
    const added = upsertHostProfile(
      {
        alias: 'office',
        baseUrl: 'http://192.168.1.20:5050/',
        pin: '4242',
        setDefault: true,
      },
      opts,
    );
    assert.equal(added.profile.alias, 'office');
    assert.equal(added.profile.baseUrl, 'http://192.168.1.20:5050');
    assert.equal(added.profile.hasPin, true);
    assert.equal(added.profile.isDefault, true);
    assert.equal('pin' in added.profile, false);

    // Verify no leftover temp files and POSIX 0600 permissions
    const configDir = path.dirname(added.configPath);
    const dirEntries = fs.readdirSync(configDir);
    assert.deepEqual(dirEntries, ['hosts.json']);
    if (process.platform !== 'win32') {
      const mode = fs.statSync(added.configPath).mode & 0o777;
      assert.equal(mode, 0o600);
    }

    // Stored raw PIN is available internally via getHostProfile, but redacted in listHostProfiles
    const rawProfile = getHostProfile('office', opts);
    assert.equal(rawProfile.pin, '4242');

    const listed = listHostProfiles(opts);
    assert.equal(listed.defaultAlias, 'office');
    assert.equal(listed.hosts.length, 1);
    assert.equal(listed.hosts[0].hasPin, true);
    assert.equal('pin' in listed.hosts[0], false);
    assert.equal(JSON.stringify(listed).includes('4242'), false);

    // Add second host, switch default, then remove default
    upsertHostProfile(
      { alias: 'studio', baseUrl: 'https://studio.local:5443' },
      opts,
    );
    setDefaultHostProfile('studio', opts);
    assert.equal(loadHostProfiles(opts).defaultAlias, 'studio');

    const removed = removeHostProfile('studio', opts);
    assert.equal(removed.wasDefault, true);
    assert.equal(removed.defaultAlias, null);
    assert.equal(listHostProfiles(opts).hosts.length, 1);

    // Validation edge cases
    assert.throws(() => normalizeAlias('../bad'), /Invalid host alias/);
    assert.throws(() => normalizeAlias(''), /required/);
    assert.equal(
      deriveAliasFromBaseUrl('http://192.168.1.20:5050'),
      '192.168.1.20',
    );
    assert.throws(() => removeHostProfile('nonexistent', opts), /Unknown host/);
  });
});

describe('CLI argument parsing for hosts, --host-alias, --remember, and AIRBRIDGE_* env vars', () => {
  it('parses AIRBRIDGE_* env vars and explicit CLI flag overrides', () => {
    const envOnly = parseArgs(['ls'], {
      AIRBRIDGE_URL: 'http://192.168.1.20:5050/',
      AIRBRIDGE_PIN: '1234',
    });
    assert.equal(envOnly.baseUrl, 'http://192.168.1.20:5050');
    assert.equal(envOnly.host, '192.168.1.20');
    assert.equal(envOnly.port, 5050);
    assert.equal(envOnly.pin, '1234');
    assert.equal(envOnly.urlExplicit, false);
    assert.equal(envOnly.pinExplicit, false);

    const envHostPort = parseArgs(['ls'], {
      AIRBRIDGE_HOST: '192.168.1.25',
      AIRBRIDGE_PORT: '6060',
    });
    assert.equal(envHostPort.baseUrl, 'http://192.168.1.25:6060');
    assert.equal(envHostPort.portExplicit, true);

    const cliOverrides = parseArgs(
      ['ls', '--url', 'http://192.168.1.99:7070', '--pin', '9876'],
      {
        AIRBRIDGE_URL: 'http://192.168.1.20:5050',
        AIRBRIDGE_PIN: '1234',
      },
    );
    assert.equal(cliOverrides.baseUrl, 'http://192.168.1.99:7070');
    assert.equal(cliOverrides.pin, '9876');
    assert.equal(cliOverrides.urlExplicit, true);
    assert.equal(cliOverrides.pinExplicit, true);

    const rememberNamed = parseArgs(
      ['ls', '--url', 'http://192.168.1.20:5050', '--remember', 'office'],
      {},
    );
    assert.equal(rememberNamed.remember, true);
    assert.equal(rememberNamed.rememberAlias, 'office');

    const rememberAuto = parseArgs(
      ['send', '--url', 'http://192.168.1.20:5050', '--remember', './file.txt'],
      {},
    );
    assert.equal(rememberAuto.remember, true);
    assert.equal(rememberAuto.rememberAlias, null);
    assert.deepEqual(rememberAuto.paths, ['./file.txt']);

    const hostsAdd = parseArgs(
      [
        'hosts',
        'add',
        'office',
        '--url',
        'http://192.168.1.20:5050',
        '--default',
      ],
      {},
    );
    assert.equal(hostsAdd.command, 'hosts');
    assert.equal(hostsAdd.hostsAction, 'add');
    assert.deepEqual(hostsAdd.paths, ['office']);
    assert.equal(hostsAdd.setDefault, true);

    assert.throws(
      () => parseArgs(['hosts', 'bogus'], {}),
      /Invalid hosts action/,
    );
    assert.throws(
      () => parseArgs(['ls'], { AIRBRIDGE_PORT: '99999' }),
      /Invalid port for AIRBRIDGE_PORT/,
    );

    const help = getHelpText();
    assert.match(help, /airbridge hosts/);
    assert.match(help, /--host-alias/);
    assert.match(help, /--remember/);
    assert.match(help, /AIRBRIDGE_URL/);
    assert.match(help, /AIRBRIDGE_PIN/);
  });
});

describe('Strict resolution precedence and remote auto-start guard', () => {
  it('enforces CLI flags > --host-alias > env vars > default saved host > local loopback', () => {
    const xdgDir = path.join(TEST_ROOT_DIR, 'precedence-xdg');
    const profileOpts = { xdgConfigHome: xdgDir };

    upsertHostProfile(
      {
        alias: 'default-box',
        baseUrl: 'http://192.168.1.10:5050',
        pin: '1111',
        setDefault: true,
      },
      profileOpts,
    );
    upsertHostProfile(
      {
        alias: 'office',
        baseUrl: 'http://192.168.1.20:5050',
        pin: '2222',
      },
      profileOpts,
    );
    upsertHostProfile(
      {
        alias: 'env-box',
        baseUrl: 'http://192.168.1.30:5050',
        pin: '3333',
      },
      profileOpts,
    );

    // 1. Explicit CLI flags override --host-alias, env vars, and default host (and do NOT leak profile PIN)
    const t1 = resolveConnectionTarget({
      ...parseArgs(
        ['ls', '--url', 'http://192.168.1.99:8080', '--host-alias', 'office'],
        { AIRBRIDGE_URL: 'http://192.168.1.40:5050' },
      ),
      ...profileOpts,
    });
    assert.equal(t1.baseUrl, 'http://192.168.1.99:8080');
    assert.equal(t1.pin, null);
    assert.equal(t1.source, 'cli-url');

    // 2. --host-alias overrides AIRBRIDGE_URL, AIRBRIDGE_PIN, and default host
    const t2 = resolveConnectionTarget({
      ...parseArgs(['ls', '--host-alias', 'office'], {
        AIRBRIDGE_URL: 'http://192.168.1.40:5050',
        AIRBRIDGE_PIN: '4444',
      }),
      ...profileOpts,
    });
    assert.equal(t2.baseUrl, 'http://192.168.1.20:5050');
    assert.equal(t2.pin, '2222');
    assert.equal(t2.isRemoteTarget, true);
    assert.equal(t2.source, 'host-alias');

    // 2b. Explicit --pin overrides --host-alias saved PIN
    const t2b = resolveConnectionTarget({
      ...parseArgs(['ls', '--host-alias', 'office', '--pin', '9999'], {
        AIRBRIDGE_PIN: '4444',
      }),
      ...profileOpts,
    });
    assert.equal(t2b.baseUrl, 'http://192.168.1.20:5050');
    assert.equal(t2b.pin, '9999');

    // 3. Env vars (AIRBRIDGE_URL) override AIRBRIDGE_HOST_ALIAS and default saved host (and do NOT leak default PIN)
    const t3 = resolveConnectionTarget({
      ...parseArgs(['ls'], {
        AIRBRIDGE_URL: 'http://192.168.1.40:5050',
        AIRBRIDGE_HOST_ALIAS: 'env-box',
      }),
      ...profileOpts,
    });
    assert.equal(t3.baseUrl, 'http://192.168.1.40:5050');
    assert.equal(t3.pin, null);
    assert.equal(t3.isRemoteTarget, true);
    assert.equal(t3.source, 'env-url');

    // 3b. AIRBRIDGE_HOST_ALIAS overrides default saved host
    const t3b = resolveConnectionTarget({
      ...parseArgs(['ls'], { AIRBRIDGE_HOST_ALIAS: 'env-box' }),
      ...profileOpts,
    });
    assert.equal(t3b.baseUrl, 'http://192.168.1.30:5050');
    assert.equal(t3b.pin, '3333');
    assert.equal(t3b.isRemoteTarget, true);
    assert.equal(t3b.source, 'env-host-alias');

    // 4. Default saved host overrides local loopback fallback
    const t4 = resolveConnectionTarget({
      ...parseArgs(['ls'], {}),
      ...profileOpts,
    });
    assert.equal(t4.baseUrl, 'http://192.168.1.10:5050');
    assert.equal(t4.pin, '1111');
    assert.equal(t4.isRemoteTarget, true);
    assert.equal(t4.source, 'default-host');

    // 5. Local loopback fallback when no default host, env var, alias, or CLI flag is set
    const emptyXdg = path.join(TEST_ROOT_DIR, 'empty-xdg');
    const t5 = resolveConnectionTarget({
      ...parseArgs(['ls'], {}),
      xdgConfigHome: emptyXdg,
    });
    assert.equal(t5.baseUrl, 'http://127.0.0.1:5050');
    assert.equal(t5.host, '127.0.0.1');
    assert.equal(t5.port, 5050);
    assert.equal(t5.isRemoteTarget, false);
    assert.equal(t5.source, 'loopback');

    // Local .airbridge_state.json resolution remains unchanged
    const stateDataDir = path.join(TEST_ROOT_DIR, 'state-fallback');
    fs.mkdirSync(stateDataDir, { recursive: true });
    fs.writeFileSync(
      path.join(stateDataDir, '.airbridge_state.json'),
      JSON.stringify({ networkSettings: { httpPort: 5151 } }),
      'utf8',
    );
    const localEndpoint = resolveTargetServerEndpoint({
      ...parseArgs(['status'], {}),
      appDataDir: stateDataDir,
      xdgConfigHome: emptyXdg,
    });
    assert.equal(localEndpoint.port, 5151);
    assert.equal(localEndpoint.baseUrl, 'http://127.0.0.1:5151');
    assert.equal(localEndpoint.source, 'loopback');
  });

  it('does not auto-start a local server for remote --host-alias, AIRBRIDGE_URL, or non-loopback AIRBRIDGE_HOST', async () => {
    const unusedPort = await getFreePort();
    await assert.rejects(
      () =>
        ensureServerRunning({
          baseUrl: `http://127.0.0.1:${unusedPort}`,
          host: '127.0.0.1',
          port: unusedPort,
          autoStart: true,
          isRemoteTarget: true,
        }),
      /AirBridge server is not reachable/,
    );
  });
});

describe('End-to-end CLI host profiles, --remember, and AIRBRIDGE_* env vars against live server', () => {
  it('supports hosts add/list/test/default/remove, --host-alias, --remember (only on success), and AIRBRIDGE_URL/PIN across send, ls, get, peers, clipboard', async () => {
    const xdgDir = path.join(TEST_ROOT_DIR, 'e2e-xdg');
    const workDir = path.join(TEST_ROOT_DIR, 'e2e-work');
    const outDir = path.join(TEST_ROOT_DIR, 'e2e-out');
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(outDir, { recursive: true });

    const sampleFile = path.join(workDir, 'report.txt');
    fs.writeFileSync(sampleFile, 'hello-host-profiles\n', 'utf8');

    // Start live AirBridge server with Office Security PIN enabled
    const prevOfficeSecurity = { ...stateStore.state.officeSecurity };
    stateStore.state.officeSecurity = {
      ...stateStore.state.officeSecurity,
      enabled: true,
      pin: '4242',
      requireApproval: false,
    };
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const serverUrl = `http://127.0.0.1:${port}`;

    try {
      const pinEnforcingFetch = async (url, init = {}) => {
        const parsedUrl = new URL(url);
        if (parsedUrl.pathname !== '/api/info') {
          const headers = init.headers || {};
          const pinHeader =
            typeof headers.get === 'function'
              ? headers.get('x-airbridge-pin')
              : headers['X-AirBridge-Pin'] || headers['x-airbridge-pin'];
          if (pinHeader !== '4242') {
            return new Response(
              JSON.stringify({ error: 'Office Security PIN required' }),
              {
                status: 401,
                headers: { 'Content-Type': 'application/json' },
              },
            );
          }
        }
        return fetch(url, init);
      };

      const baseIo = {
        xdgConfigHome: xdgDir,
        cwd: workDir,
        disableLocalStage: true,
        fetchImpl: pinEnforcingFetch,
        env: { ...process.env },
      };
      delete baseIo.env.AIRBRIDGE_URL;
      delete baseIo.env.AIRBRIDGE_HOST;
      delete baseIo.env.AIRBRIDGE_PORT;
      delete baseIo.env.AIRBRIDGE_PIN;
      delete baseIo.env.AIRBRIDGE_HOST_ALIAS;
      delete baseIo.env.PORT;

      // 1. Failed command with --remember MUST NOT write hosts.json
      const failedRememberIo = createCaptureIo({
        ...baseIo,
        env: { ...baseIo.env, AIRBRIDGE_PIN: '0000' },
      });
      const failedCode = await runCli(
        ['ls', '--url', serverUrl, '--remember', 'should-not-save'],
        failedRememberIo,
      );
      assert.equal(failedCode, 1);
      assert.equal(
        getHostProfile('should-not-save', { xdgConfigHome: xdgDir }),
        null,
      );

      // 2. Successful command with --remember writes profile with 0600 permissions
      const okRememberIo = createCaptureIo({
        ...baseIo,
        env: { ...baseIo.env, AIRBRIDGE_PIN: '4242' },
      });
      const okRememberCode = await runCli(
        ['ls', '--url', serverUrl, '--remember', 'office'],
        okRememberIo,
      );
      assert.equal(okRememberCode, 0, okRememberIo.getErr());
      const rememberedProfile = getHostProfile('office', {
        xdgConfigHome: xdgDir,
      });
      assert.equal(rememberedProfile.baseUrl, serverUrl);
      assert.equal(rememberedProfile.pin, '4242');
      if (process.platform !== 'win32') {
        const cfgPath = getHostsConfigPath({ xdgConfigHome: xdgDir });
        assert.equal(fs.statSync(cfgPath).mode & 0o777, 0o600);
      }

      // 3. `airbridge hosts list` and `--json` redact raw PINs
      const listHumanIo = createCaptureIo(baseIo);
      assert.equal(await runCli(['hosts', 'list'], listHumanIo), 0);
      assert.match(listHumanIo.getOut(), /office/);
      assert.match(listHumanIo.getOut(), /\[PIN saved\]/);
      assert.equal(listHumanIo.getOut().includes('4242'), false);

      const listJsonIo = createCaptureIo(baseIo);
      assert.equal(await runCli(['hosts', 'list', '--json'], listJsonIo), 0);
      const listJson = JSON.parse(listJsonIo.getOut());
      assert.equal(listJson.hosts.length, 1);
      assert.equal(listJson.hosts[0].alias, 'office');
      assert.equal(listJson.hosts[0].hasPin, true);
      assert.equal(listJsonIo.getOut().includes('4242'), false);

      // 4. `airbridge hosts test office` probes /api/info and succeeds
      const testHostIo = createCaptureIo(baseIo);
      assert.equal(
        await runCli(['hosts', 'test', 'office', '--json'], testHostIo),
        0,
      );
      const testHostJson = JSON.parse(testHostIo.getOut());
      assert.equal(testHostJson.reachable, true);
      assert.equal(testHostJson.info.officeSecurityEnabled, true);

      // 5. `airbridge hosts add` + `airbridge ls --host-alias` works without --url or --pin
      const addIo = createCaptureIo({
        ...baseIo,
        env: { ...baseIo.env, AIRBRIDGE_PIN: '4242' },
      });
      assert.equal(
        await runCli(
          ['hosts', 'add', 'desk', '--url', serverUrl, '--json'],
          addIo,
        ),
        0,
      );
      assert.equal(addIo.getOut().includes('4242'), false);

      const aliasLsIo = createCaptureIo(baseIo);
      assert.equal(
        await runCli(['ls', '--host-alias', 'desk', '--json'], aliasLsIo),
        0,
        aliasLsIo.getErr(),
      );
      assert.ok(Array.isArray(JSON.parse(aliasLsIo.getOut()).files));

      // 6. AIRBRIDGE_URL + AIRBRIDGE_PIN works across send, ls, get, peers, clipboard
      const envRemoteIo = (extra = {}) =>
        createCaptureIo({
          ...baseIo,
          env: {
            ...baseIo.env,
            AIRBRIDGE_URL: serverUrl,
            AIRBRIDGE_PIN: '4242',
          },
          ...extra,
        });

      const sendIo = envRemoteIo();
      assert.equal(
        await runCli(['send', 'report.txt', '--json'], sendIo),
        0,
        sendIo.getErr(),
      );

      const lsIo = envRemoteIo();
      assert.equal(await runCli(['ls', '--json'], lsIo), 0, lsIo.getErr());
      assert.ok(
        JSON.parse(lsIo.getOut()).files.some((f) => f.name === 'report.txt'),
      );

      const getIo = envRemoteIo();
      assert.equal(
        await runCli(
          ['get', 'report.txt', '--out', outDir, '--overwrite', '--json'],
          getIo,
        ),
        0,
        getIo.getErr(),
      );
      assert.equal(
        fs.readFileSync(path.join(outDir, 'report.txt'), 'utf8'),
        'hello-host-profiles\n',
      );

      const clipPushIo = envRemoteIo();
      assert.equal(
        await runCli(['clipboard', 'env-clip-text', '--json'], clipPushIo),
        0,
        clipPushIo.getErr(),
      );

      const clipGetIo = envRemoteIo();
      assert.equal(
        await runCli(['clipboard', '--get'], clipGetIo),
        0,
        clipGetIo.getErr(),
      );
      assert.equal(clipGetIo.getOut(), 'env-clip-text');

      const peersIo = envRemoteIo();
      assert.equal(
        await runCli(['peers', '--json'], peersIo),
        0,
        peersIo.getErr(),
      );
      assert.ok(Array.isArray(JSON.parse(peersIo.getOut()).peers));

      // 7. Explicit --pin overrides AIRBRIDGE_PIN (wrong explicit PIN must fail)
      const overridePinIo = envRemoteIo();
      assert.equal(await runCli(['ls', '--pin', '9999'], overridePinIo), 1);

      // 8. `airbridge hosts default` + `hosts remove`
      const setDefIo = createCaptureIo(baseIo);
      assert.equal(await runCli(['hosts', 'default', 'office'], setDefIo), 0);
      const defLsIo = createCaptureIo(baseIo);
      assert.equal(
        await runCli(['ls', '--json'], defLsIo),
        0,
        defLsIo.getErr(),
      );

      const rmIo = createCaptureIo(baseIo);
      assert.equal(await runCli(['hosts', 'remove', 'office'], rmIo), 0);
      assert.equal(getHostProfile('office', { xdgConfigHome: xdgDir }), null);

      // 9. `airbridge hosts test` against unreachable host returns exit code 1
      const deadPort = await getFreePort();
      await runCli(
        ['hosts', 'add', 'offline', '--url', `http://127.0.0.1:${deadPort}`],
        createCaptureIo(baseIo),
      );
      const deadTestIo = createCaptureIo(baseIo);
      assert.equal(await runCli(['hosts', 'test', 'offline'], deadTestIo), 1);
    } finally {
      stateStore.state.officeSecurity = prevOfficeSecurity;
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('probes an unreachable non-AirBridge server as occupied in hosts test', async () => {
    const xdgDir = path.join(TEST_ROOT_DIR, 'occupied-xdg');
    const dummyServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('not airbridge');
    });
    await new Promise((resolve) => dummyServer.listen(0, '127.0.0.1', resolve));
    const dummyPort = dummyServer.address().port;

    try {
      const baseIo = { xdgConfigHome: xdgDir, env: {} };
      assert.equal(
        await runCli(
          ['hosts', 'add', 'dummy', '--url', `http://127.0.0.1:${dummyPort}`],
          createCaptureIo(baseIo),
        ),
        0,
      );
      const testIo = createCaptureIo(baseIo);
      assert.equal(
        await runCli(['hosts', 'test', 'dummy', '--json'], testIo),
        1,
      );
      const payload = JSON.parse(testIo.getOut());
      assert.equal(payload.reachable, false);
      assert.equal(payload.status, 'occupied');
    } finally {
      await new Promise((resolve) => dummyServer.close(resolve));
    }
  });
});
