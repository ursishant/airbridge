const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-net-settings-test-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const {
  matchWildcard,
  isValidPort,
  isValidInterfacePattern,
  normalizeNetworkSettings,
  validateNetworkSettingsPayload,
  evaluateNetworkInterfaces,
  resolveStartupNetworkConfig,
  isRestartRequired,
  probePortAvailable,
  buildDetachedRestartEnv,
} = require('../lib/networkSettings');
const { StateStore } = require('../lib/stateStore');
const { getAutostartStatus } = require('../lib/autostart');
const { createNetworkSettingsRouter } = require('../routes/networkSettings');
const { server, stateStore, BOOT_HOST_SECRET } = require('../index');
const express = require('express');
const http = require('http');
const net = require('net');

after(async () => {
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    if (server.listening) {
      await new Promise((resolve) => server.close(resolve));
    }
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

const SAMPLE_INTERFACES = {
  en0: [{ family: 'IPv4', internal: false, address: '192.168.1.42' }],
  eth0: [{ family: 'IPv4', internal: false, address: '10.0.0.15' }],
  docker0: [{ family: 'IPv4', internal: false, address: '172.17.0.1' }],
  utun3: [{ family: 'IPv4', internal: false, address: '100.64.0.8' }],
  lo0: [{ family: 'IPv4', internal: true, address: '127.0.0.1' }],
};

describe('networkSettings unit helpers', () => {
  it('matches IP wildcards and interface names case-insensitively in linear time', () => {
    assert.equal(matchWildcard('172.17.0.1', '172.17.*'), true);
    assert.equal(matchWildcard('172.18.0.1', '172.17.*'), false);
    assert.equal(matchWildcard('docker0', 'DOCKER*'), true);
    assert.equal(matchWildcard('utun3', 'utun3'), true);
    assert.equal(matchWildcard('en0', 'eth*'), false);
  });

  it('validates ports, patterns, and rejects identical HTTP and HTTPS ports', () => {
    assert.equal(isValidPort(1024), true);
    assert.equal(isValidPort(65535), true);
    assert.equal(isValidPort(80), false);
    assert.equal(isValidPort(70000), false);
    assert.equal(isValidPort(5050.5), false);
    assert.equal(isValidPort(''), false);

    assert.equal(isValidInterfacePattern('172.17.*'), true);
    assert.equal(isValidInterfacePattern('docker0'), true);
    assert.equal(isValidInterfacePattern('Wi-Fi'), true);
    assert.equal(isValidInterfacePattern(''), false);
    assert.equal(isValidInterfacePattern('***'), false);
    assert.equal(isValidInterfacePattern('172.17.**'), false);
    assert.equal(isValidInterfacePattern('172.17.[0-9]+'), false);

    const samePort = validateNetworkSettingsPayload({
      httpPort: 5055,
      httpsPort: 5055,
    });
    assert.equal(samePort.ok, false);
    assert.match(samePort.error, /different/i);

    const badMode = validateNetworkSettingsPayload({
      interfaceFilterMode: 'invalid',
    });
    assert.equal(badMode.ok, false);

    const badPattern = validateNetworkSettingsPayload({
      interfacePatterns: ['172.17.*', 'bad[regex]'],
    });
    assert.equal(badPattern.ok, false);

    const valid = validateNetworkSettingsPayload({
      httpPort: 5055,
      httpsEnabled: false,
      httpsPort: 5444,
      interfaceFilterMode: 'blocklist',
      interfacePatterns: ['172.17.*', 'utun3', '172.17.*'],
    });
    assert.equal(valid.ok, true);
    assert.deepEqual(valid.settings, {
      httpPort: 5055,
      httpsEnabled: false,
      httpsPort: 5444,
      interfaceFilterMode: 'blocklist',
      interfacePatterns: ['172.17.*', 'utun3'],
    });
  });

  it('evaluates blocklist and allowlist filters and falls back safely when all adapters are ignored', () => {
    const blocked = evaluateNetworkInterfaces(SAMPLE_INTERFACES, {
      interfaceFilterMode: 'blocklist',
      interfacePatterns: ['172.17.*', 'utun3', 'en0'],
    });
    assert.equal(blocked.primaryIp, '10.0.0.15');
    assert.equal(blocked.allIgnored, false);
    assert.equal(
      blocked.allIps.find((x) => x.interface === 'en0').ignored,
      true,
    );
    assert.equal(
      blocked.allIps.find((x) => x.interface === 'docker0').ignored,
      true,
    );
    assert.equal(
      blocked.allIps.find((x) => x.interface === 'utun3').ignored,
      true,
    );
    assert.equal(
      blocked.allIps.find((x) => x.interface === 'eth0').ignored,
      false,
    );

    const allowed = evaluateNetworkInterfaces(SAMPLE_INTERFACES, {
      interfaceFilterMode: 'allowlist',
      interfacePatterns: ['10.0.*'],
    });
    assert.equal(allowed.primaryIp, '10.0.0.15');
    assert.equal(allowed.allIgnored, false);
    assert.equal(
      allowed.allIps.find((x) => x.interface === 'eth0').ignored,
      false,
    );
    assert.equal(
      allowed.allIps.find((x) => x.interface === 'en0').ignored,
      true,
    );

    const noneMatch = evaluateNetworkInterfaces(SAMPLE_INTERFACES, {
      interfaceFilterMode: 'allowlist',
      interfacePatterns: ['198.51.100.*'],
    });
    assert.equal(noneMatch.allIgnored, true);
    assert.equal(noneMatch.primaryIp, '192.168.1.42'); // falls back to highest-scoring non-virtual adapter
  });

  it('resolves startup config with environment variables taking precedence over persisted settings', () => {
    const persisted = normalizeNetworkSettings({
      httpPort: 5055,
      httpsEnabled: false,
      httpsPort: 5444,
    });

    assert.deepEqual(resolveStartupNetworkConfig({}, persisted), {
      httpPort: 5055,
      httpsEnabled: false,
      httpsPort: 5444,
    });

    assert.deepEqual(
      resolveStartupNetworkConfig(
        { PORT: '6060', HTTPS_PORT: '6443', DISABLE_HTTPS: '0' },
        persisted,
      ),
      {
        httpPort: 6060,
        httpsEnabled: true,
        httpsPort: 6443,
      },
    );

    assert.deepEqual(
      resolveStartupNetworkConfig(
        { DISABLE_HTTPS: '1' },
        { httpPort: 5050, httpsEnabled: true, httpsPort: 5443 },
      ),
      {
        httpPort: 5050,
        httpsEnabled: false,
        httpsPort: 5443,
      },
    );
  });

  it('detects restartRequired when saved ports or HTTPS enabled state differ from active runtime', () => {
    assert.equal(
      isRestartRequired(
        { httpPort: 5050, httpsEnabled: true, httpsPort: 5443 },
        { httpPort: 5050, httpsPort: 5443 },
      ),
      false,
    );
    assert.equal(
      isRestartRequired(
        { httpPort: 5055, httpsEnabled: true, httpsPort: 5443 },
        { httpPort: 5050, httpsPort: 5443 },
      ),
      true,
    );
    assert.equal(
      isRestartRequired(
        { httpPort: 5050, httpsEnabled: false, httpsPort: 5443 },
        { httpPort: 5050, httpsPort: 5443 },
      ),
      true,
    );
    assert.equal(
      isRestartRequired(
        { httpPort: 5050, httpsEnabled: false, httpsPort: 5443 },
        { httpPort: 5050, httpsPort: null },
      ),
      false,
    );
  });

  it('persists and reloads networkSettings via StateStore', async () => {
    const storeDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'airbridge-net-store-'),
    );
    try {
      const store1 = new StateStore({ appDataDir: storeDir });
      store1.getState().networkSettings = {
        httpPort: 5055,
        httpsEnabled: false,
        httpsPort: 5444,
        interfaceFilterMode: 'blocklist',
        interfacePatterns: ['172.17.*', 'docker0'],
      };
      await store1.save();
      await store1.flush();

      const store2 = new StateStore({ appDataDir: storeDir });
      assert.deepEqual(store2.getState().networkSettings, {
        httpPort: 5055,
        httpsEnabled: false,
        httpsPort: 5444,
        interfaceFilterMode: 'blocklist',
        interfacePatterns: ['172.17.*', 'docker0'],
      });
    } finally {
      fs.rmSync(storeDir, { recursive: true, force: true });
    }
  });
});

describe('Host-only /api/network-settings endpoints', () => {
  it('blocks non-host peers with 403, validates payloads, persists settings, and updates /api/info immediately', async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const state = stateStore.getState();
    const prevNetworkSettings = {
      ...state.networkSettings,
      interfacePatterns: [...(state.networkSettings?.interfacePatterns || [])],
    };

    try {
      // 1. Non-host peer receives 403 on GET and POST
      const peerGet = await fetch(`${baseUrl}/api/network-settings`, {
        headers: { 'x-airbridge-simulated-peer': 'true' },
      });
      assert.equal(peerGet.status, 403);

      const peerPost = await fetch(`${baseUrl}/api/network-settings`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': 'true',
        },
        body: JSON.stringify({ httpPort: 5055 }),
      });
      assert.equal(peerPost.status, 403);

      // 2. Host can GET current network settings
      const hostGet = await fetch(`${baseUrl}/api/network-settings`, {
        headers: { 'x-airbridge-host-token': BOOT_HOST_SECRET },
      });
      assert.equal(hostGet.status, 200);
      const getBody = await hostGet.json();
      assert.equal(typeof getBody.networkSettings.httpPort, 'number');
      assert.equal(getBody.activeRuntime.httpPort, port);
      assert.ok(Array.isArray(getBody.preview.allIps));

      // 3. Invalid payloads are rejected with 400
      const badPortRes = await fetch(`${baseUrl}/api/network-settings`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ httpPort: 80 }),
      });
      assert.equal(badPortRes.status, 400);

      const samePortRes = await fetch(`${baseUrl}/api/network-settings`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ httpPort: 5055, httpsPort: 5055 }),
      });
      assert.equal(samePortRes.status, 400);

      const badPatternRes = await fetch(`${baseUrl}/api/network-settings`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({
          interfaceFilterMode: 'blocklist',
          interfacePatterns: ['172.17.(0|1)'],
        }),
      });
      assert.equal(badPatternRes.status, 400);

      // 4. Valid host update persists and marks restartRequired when ports differ
      const firstIface = getBody.preview.allIps[0];
      const patternToBlock = firstIface ? firstIface.interface : 'docker0';

      const saveRes = await fetch(`${baseUrl}/api/network-settings`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({
          httpPort: 5055,
          httpsEnabled: false,
          httpsPort: 5444,
          interfaceFilterMode: 'blocklist',
          interfacePatterns: [patternToBlock],
        }),
      });
      assert.equal(saveRes.status, 200);
      const saveBody = await saveRes.json();
      assert.equal(saveBody.success, true);
      assert.equal(saveBody.restartRequired, true);
      assert.equal(saveBody.networkSettings.httpPort, 5055);
      assert.equal(saveBody.networkSettings.httpsEnabled, false);
      assert.equal(saveBody.networkSettings.httpsPort, 5444);
      assert.equal(saveBody.networkSettings.interfaceFilterMode, 'blocklist');
      assert.deepEqual(saveBody.networkSettings.interfacePatterns, [
        patternToBlock,
      ]);

      // 5. GET /api/info reflects the ignored flag immediately without restart
      const infoRes = await fetch(`${baseUrl}/api/info`);
      assert.equal(infoRes.status, 200);
      const infoBody = await infoRes.json();
      if (firstIface) {
        const matched = infoBody.allIps.find(
          (entry) => entry.interface === firstIface.interface,
        );
        assert.ok(matched);
        assert.equal(matched.ignored, true);
      }
    } finally {
      state.networkSettings = prevNetworkSettings;
      await stateStore.save();
    }
  });
});

describe('server lifecycle, port probing, and autostart endpoints', () => {
  it('probePortAvailable detects free vs occupied ports and buildDetachedRestartEnv strips port overrides', async () => {
    const blocker = net.createServer();
    await new Promise((resolve) => blocker.listen(0, '0.0.0.0', resolve));
    const busyPort = blocker.address().port;

    try {
      const busyResult = await probePortAvailable(busyPort);
      assert.equal(busyResult.ok, false);
      assert.equal(busyResult.code, 'EADDRINUSE');
    } finally {
      await new Promise((resolve) => blocker.close(resolve));
    }

    const freeResult = await probePortAvailable(busyPort);
    assert.equal(freeResult.ok, true);

    const env = buildDetachedRestartEnv({
      PORT: '5050',
      HTTPS_PORT: '5443',
      DISABLE_HTTPS: '1',
      AIRBRIDGE_DATA_DIR: '/tmp/custom',
    });
    assert.equal('PORT' in env, false);
    assert.equal('HTTPS_PORT' in env, false);
    assert.equal('DISABLE_HTTPS' in env, false);
    assert.equal(env.AUTO_OPEN, 'false');
    assert.equal(env.AIRBRIDGE_DATA_DIR, '/tmp/custom');
  });

  it('getAutostartStatus detects Linux systemd-user, XDG desktop, macOS LaunchAgent, and Windows Startup entries', () => {
    const fakeHome = fs.mkdtempSync(
      path.join(os.tmpdir(), 'airbridge-autostart-test-'),
    );
    try {
      const linuxOff = getAutostartStatus({
        platform: 'linux',
        homeDir: fakeHome,
        env: {},
      });
      assert.equal(linuxOff.supported, true);
      assert.equal(linuxOff.enabled, false);

      const xdgPath = path.join(
        fakeHome,
        '.config',
        'autostart',
        'airbridge.desktop',
      );
      fs.mkdirSync(path.dirname(xdgPath), { recursive: true });
      fs.writeFileSync(xdgPath, '[Desktop Entry]\nName=AirBridge\n');
      const linuxXdg = getAutostartStatus({
        platform: 'linux',
        homeDir: fakeHome,
        env: {},
      });
      assert.equal(linuxXdg.enabled, true);
      assert.equal(linuxXdg.method, 'xdg-autostart');

      const systemdPath = path.join(
        fakeHome,
        '.config',
        'systemd',
        'user',
        'airbridge.service',
      );
      fs.mkdirSync(path.dirname(systemdPath), { recursive: true });
      fs.writeFileSync(systemdPath, '[Unit]\nDescription=AirBridge\n');
      const linuxSystemd = getAutostartStatus({
        platform: 'linux',
        homeDir: fakeHome,
        env: {},
      });
      assert.equal(linuxSystemd.enabled, true);
      assert.equal(linuxSystemd.method, 'systemd-user');

      const macPlist = path.join(
        fakeHome,
        'Library',
        'LaunchAgents',
        'com.airbridge.server.plist',
      );
      fs.mkdirSync(path.dirname(macPlist), { recursive: true });
      fs.writeFileSync(macPlist, '<plist/>');
      assert.equal(
        getAutostartStatus({ platform: 'darwin', homeDir: fakeHome, env: {} })
          .enabled,
        true,
      );

      const winVbs = path.join(
        fakeHome,
        'AppData',
        'Roaming',
        'Microsoft',
        'Windows',
        'Start Menu',
        'Programs',
        'Startup',
        'AirBridge.vbs',
      );
      fs.mkdirSync(path.dirname(winVbs), { recursive: true });
      fs.writeFileSync(
        winVbs,
        'Set WshShell = CreateObject("WScript.Shell")\n',
      );
      assert.equal(
        getAutostartStatus({ platform: 'win32', homeDir: fakeHome, env: {} })
          .enabled,
        true,
      );
    } finally {
      fs.rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it('enforces isHostRequest(req, true) and validates target port availability on restart', async () => {
    if (!server.listening) {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    }
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const state = stateStore.getState();
    const prevNetworkSettings = { ...state.networkSettings };

    // Unauthenticated (non-host) requests must be rejected with 403
    for (const [method, endpoint] of [
      ['GET', '/api/network-settings/autostart'],
      ['POST', '/api/network-settings/autostart'],
      ['POST', '/api/server/restart'],
      ['POST', '/api/server/stop'],
    ]) {
      const res = await fetch(`${baseUrl}${endpoint}`, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: method === 'POST' ? JSON.stringify({ enabled: true }) : undefined,
      });
      assert.equal(
        res.status,
        403,
        `${method} ${endpoint} should require host token`,
      );
    }

    // Occupy a port and configure it as target httpPort -> POST /api/server/restart must return 409
    const blocker = net.createServer();
    await new Promise((resolve) => blocker.listen(0, '0.0.0.0', resolve));
    const occupiedPort = blocker.address().port;

    try {
      state.networkSettings = {
        ...prevNetworkSettings,
        httpPort: occupiedPort,
        httpsEnabled: false,
      };
      await stateStore.save();

      const res = await fetch(`${baseUrl}/api/server/restart`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({}),
      });
      assert.equal(res.status, 409);
      const body = await res.json();
      assert.match(body.error, /already in use/i);
    } finally {
      await new Promise((resolve) => blocker.close(resolve));
      state.networkSettings = prevNetworkSettings;
      await stateStore.save();
    }
  });

  it('invokes injected restart, stop, and autostart handlers via router', async () => {
    let restartExecuted = false;
    let stopExecuted = false;
    let autostartEnabled = false;

    const testApp = express();
    testApp.use(express.json());
    testApp.use(
      '/api',
      createNetworkSettingsRouter({
        stateStore,
        getNetworkIps: () => ({
          primaryIp: '127.0.0.1',
          allIps: [],
          allIgnored: false,
        }),
        getHttpPort: () => 5050,
        getHttpsPort: () => null,
        onRestartServer: async () => ({
          ok: true,
          supervised: false,
          execute: () => {
            restartExecuted = true;
          },
        }),
        onStopServer: async () => ({
          ok: true,
          execute: () => {
            stopExecuted = true;
          },
        }),
        autostartManager: {
          getStatus: () => ({
            supported: true,
            enabled: autostartEnabled,
            platform: 'linux',
            method: 'systemd-user',
            path: '/tmp/airbridge.service',
          }),
          setEnabled: async (next) => {
            autostartEnabled = next;
            return {
              supported: true,
              enabled: autostartEnabled,
              platform: 'linux',
              method: 'systemd-user',
              path: '/tmp/airbridge.service',
            };
          },
        },
      }),
    );

    const testServer = http.createServer(testApp);
    await new Promise((resolve) => testServer.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${testServer.address().port}`;

    try {
      const autoGet = await fetch(`${baseUrl}/api/network-settings/autostart`, {
        headers: { 'x-airbridge-host-token': BOOT_HOST_SECRET },
      });
      assert.equal(autoGet.status, 200);
      assert.equal((await autoGet.json()).enabled, false);

      const autoPost = await fetch(
        `${baseUrl}/api/network-settings/autostart`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-host-token': BOOT_HOST_SECRET,
          },
          body: JSON.stringify({ enabled: true }),
        },
      );
      assert.equal(autoPost.status, 200);
      assert.equal((await autoPost.json()).enabled, true);

      const restartRes = await fetch(`${baseUrl}/api/server/restart`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({}),
      });
      assert.equal(restartRes.status, 202);
      const restartBody = await restartRes.json();
      assert.equal(restartBody.restarting, true);
      assert.equal(restartExecuted, true);

      const stopRes = await fetch(`${baseUrl}/api/server/stop`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({}),
      });
      assert.equal(stopRes.status, 202);
      assert.equal((await stopRes.json()).stopping, true);
      assert.equal(stopExecuted, true);
    } finally {
      await new Promise((resolve) => testServer.close(resolve));
    }
  });
});
