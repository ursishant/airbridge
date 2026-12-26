const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const fs = require('fs');
const http = require('http');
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
  isValidTransferRateLimit,
  normalizeNetworkSettings,
  validateNetworkSettingsPayload,
  evaluateNetworkInterfaces,
  resolveStartupNetworkConfig,
  isRestartRequired,
} = require('../lib/networkSettings');
const { StateStore } = require('../lib/stateStore');
const { createNetworkSettingsRouter } = require('../routes/networkSettings');
const { server, stateStore, BOOT_HOST_SECRET } = require('../index');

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
      transferRateLimitBytesPerSec: 0,
    });

    assert.equal(isValidTransferRateLimit(0), true);
    assert.equal(isValidTransferRateLimit(10 * 1024 * 1024), true);
    assert.equal(isValidTransferRateLimit(-1), false);
    assert.equal(isValidTransferRateLimit(1.5), false);
    assert.equal(isValidTransferRateLimit(''), false);
    assert.equal(isValidTransferRateLimit(true), false);

    const badRate = validateNetworkSettingsPayload({
      transferRateLimitBytesPerSec: -500,
    });
    assert.equal(badRate.ok, false);

    const validRate = validateNetworkSettingsPayload({
      transferRateLimitBytesPerSec: 10 * 1024 * 1024,
    });
    assert.equal(validRate.ok, true);
    assert.equal(
      validRate.settings.transferRateLimitBytesPerSec,
      10 * 1024 * 1024,
    );
    assert.equal(
      isRestartRequired(validRate.settings, {
        httpPort: 5050,
        httpsPort: 5443,
        httpsEnabled: true,
      }),
      false,
    );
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
        transferRateLimitBytesPerSec: 10 * 1024 * 1024,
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
        transferRateLimitBytesPerSec: 10 * 1024 * 1024,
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

  it('broadcasts AIRBRIDGE_PUBLIC_URL in network_settings_updated for HTTP, HTTPS with DISABLE_HTTPS=1, and local fallback', async () => {
    const scenarios = [
      {
        name: 'HTTP public URL with local HTTPS enabled',
        httpsPort: 5443,
        publicUrlInfo: {
          origin: 'http://192.168.1.50:5050',
          protocol: 'http:',
          hostname: '192.168.1.50',
          port: '5050',
        },
        expectedUrl: 'http://192.168.1.50:5050',
        expectedHttpsUrl: 'https://192.168.1.50:5443',
      },
      {
        name: 'HTTP public URL with DISABLE_HTTPS=1',
        httpsPort: null,
        publicUrlInfo: {
          origin: 'http://192.168.1.50:5050',
          protocol: 'http:',
          hostname: '192.168.1.50',
          port: '5050',
        },
        expectedUrl: 'http://192.168.1.50:5050',
        expectedHttpsUrl: undefined,
      },
      {
        name: 'HTTPS public URL with DISABLE_HTTPS=1',
        httpsPort: null,
        publicUrlInfo: {
          origin: 'https://share.example.com',
          protocol: 'https:',
          hostname: 'share.example.com',
          port: '443',
        },
        expectedUrl: 'https://share.example.com',
        expectedHttpsUrl: 'https://share.example.com',
      },
      {
        name: 'Unset AIRBRIDGE_PUBLIC_URL falls back to primaryIp',
        httpsPort: 5443,
        publicUrlInfo: null,
        expectedUrl: null,
        expectedHttpsUrl: 'https://172.17.0.2:5443',
      },
    ];

    for (const scenario of scenarios) {
      const broadcasts = [];
      const mockState = { networkSettings: normalizeNetworkSettings({}) };
      const mockStore = {
        getState: () => mockState,
        save: async () => {},
      };
      const app = express();
      app.use(express.json());
      app.use(
        '/api',
        createNetworkSettingsRouter({
          stateStore: mockStore,
          getNetworkIps: () => ({
            primaryIp: '172.17.0.2',
            allIps: [
              { interface: 'eth0', address: '172.17.0.2', isWifi: false },
            ],
          }),
          getHttpPort: () => 5050,
          getHttpsPort: () => scenario.httpsPort,
          getPublicUrlInfo: () => scenario.publicUrlInfo,
          broadcast: (msg) => broadcasts.push(msg),
        }),
      );

      const testServer = http.createServer(app);
      await new Promise((resolve) =>
        testServer.listen(0, '127.0.0.1', resolve),
      );
      const { port } = testServer.address();
      try {
        const res = await fetch(
          `http://127.0.0.1:${port}/api/network-settings`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-airbridge-host-token': BOOT_HOST_SECRET,
            },
            body: JSON.stringify({
              interfaceFilterMode: 'blocklist',
              interfacePatterns: ['docker0'],
            }),
          },
        );
        assert.equal(res.status, 200, scenario.name);
        assert.equal(broadcasts.length, 1, scenario.name);
        const event = broadcasts[0];
        assert.equal(event.type, 'network_settings_updated', scenario.name);
        assert.equal(event.primaryIp, '172.17.0.2', scenario.name);
        assert.equal(
          event.url,
          scenario.expectedUrl ?? `http://172.17.0.2:${port}`,
          scenario.name,
        );
        assert.equal(event.httpsUrl, scenario.expectedHttpsUrl, scenario.name);
      } finally {
        testServer.closeAllConnections?.();
        await new Promise((resolve) => testServer.close(resolve));
      }
    }
  });
});
