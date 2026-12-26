const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const http = require('http');

const { createInfoRouter } = require('../routes/info');
const { BOOT_HOST_SECRET } = require('../middleware/auth');
const { INTERNAL_WORKER_FLAG } = require('../lib/autoUpdater');

function createTestServer(router) {
  const app = express();
  app.use(express.json());
  app.use('/api', router);
  const srv = http.createServer(app);
  return srv;
}

function makeBaseRouterOptions(overrides = {}) {
  return {
    getNetworkIps: () => ({ primaryIp: '127.0.0.1', allIps: [] }),
    PORT: 5050,
    getHttpPort: () => 5050,
    getHttpsPort: () => null,
    getSanitizedHostname: () => 'test-host',
    isWindows: false,
    isMac: false,
    isLinux: true,
    getSanitizedDownloadsDir: () => '/tmp/downloads',
    getUniqueDevices: () => [],
    getWsClientCount: () => 0,
    maxWsClients: 100,
    stateStore: {
      getState: () => ({
        officeSecurity: { enabled: false },
        roomSettings: { roomName: 'Test Room', maxParticipants: 0 },
      }),
    },
    getHostBattery: async () => null,
    ...overrides,
  };
}

describe('Update status and manual check API', () => {
  it('returns status on GET /api/update/status and enforces host-only 403 on POST /api/update/check', async () => {
    let checkCalls = 0;
    const currentStatus = {
      currentVersion: '1.1.0',
      latestVersion: '1.2.0',
      downloadedVersion: null,
      status: 'available',
      enabled: false,
      isStandalone: false,
      releaseUrl: 'https://github.com/ursishant/airbridge/releases/tag/v1.2.0',
      checkedAt: '2026-12-23T10:00:00.000Z',
    };

    const router = createInfoRouter(
      makeBaseRouterOptions({
        getUpdateStatus: () => ({ ...currentStatus }),
        checkForUpdates: async () => {
          checkCalls += 1;
          return { ...currentStatus };
        },
      }),
    );

    const srv = createTestServer(router);
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = srv.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // GET /api/update/status works for any peer
      const statusRes = await fetch(`${baseUrl}/api/update/status`, {
        headers: { 'x-airbridge-simulated-peer': 'true' },
      });
      assert.equal(statusRes.status, 200);
      const statusData = await statusRes.json();
      assert.equal(statusData.currentVersion, '1.1.0');
      assert.equal(statusData.status, 'available');
      assert.equal(statusData.isStandalone, false);
      assert.equal(
        statusData.releaseUrl,
        'https://github.com/ursishant/airbridge/releases/tag/v1.2.0',
      );

      // POST /api/update/check rejected with 403 for non-host peer
      const peerRes = await fetch(`${baseUrl}/api/update/check`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': 'true',
        },
        body: '{}',
      });
      assert.equal(peerRes.status, 403);
      assert.equal(checkCalls, 0);

      // POST /api/update/check rejected with 403 when missing host token
      const unauthHostRes = await fetch(`${baseUrl}/api/update/check`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      assert.equal(unauthHostRes.status, 403);
      assert.equal(checkCalls, 0);

      // POST /api/update/check succeeds for verified host
      const hostRes = await fetch(`${baseUrl}/api/update/check`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-AirBridge-Host-Token': BOOT_HOST_SECRET,
        },
        body: '{}',
      });
      assert.equal(hostRes.status, 200);
      const hostData = await hostRes.json();
      assert.equal(hostData.latestVersion, '1.2.0');
      assert.equal(checkCalls, 1);
    } finally {
      await new Promise((resolve) => srv.close(resolve));
    }
  });

  it('deduplicates in-flight checks and enforces 60-second cooldown', async () => {
    let checkCalls = 0;
    let fakeNow = 1_000_000;
    let releaseCheck;
    let state = {
      currentVersion: '1.1.0',
      latestVersion: null,
      downloadedVersion: null,
      status: 'idle',
      enabled: false,
      isStandalone: false,
      releaseUrl: 'https://github.com/ursishant/airbridge/releases',
      checkedAt: null,
    };

    const router = createInfoRouter(
      makeBaseRouterOptions({
        updateCheckCooldownMs: 60000,
        now: () => fakeNow,
        getUpdateStatus: () => ({ ...state }),
        checkForUpdates: async () => {
          checkCalls += 1;
          await new Promise((resolve) => {
            releaseCheck = resolve;
          });
          state = {
            ...state,
            latestVersion: '1.1.0',
            status: 'up_to_date',
            checkedAt: new Date(fakeNow).toISOString(),
          };
          return { ...state };
        },
      }),
    );

    const srv = createTestServer(router);
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = srv.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const hostHeaders = {
      'Content-Type': 'application/json',
      'X-AirBridge-Host-Token': BOOT_HOST_SECRET,
    };

    try {
      // Launch two concurrent checks -> must deduplicate to a single upstream call
      const p1 = fetch(`${baseUrl}/api/update/check`, {
        method: 'POST',
        headers: hostHeaders,
        body: '{}',
      });
      const p2 = fetch(`${baseUrl}/api/update/check`, {
        method: 'POST',
        headers: hostHeaders,
        body: '{}',
      });

      while (!releaseCheck) {
        await new Promise((r) => setTimeout(r, 10));
      }
      releaseCheck();

      const [r1, r2] = await Promise.all([p1, p2]);
      assert.equal(r1.status, 200);
      assert.equal(r2.status, 200);
      const [d1, d2] = await Promise.all([r1.json(), r2.json()]);
      assert.equal(d1.cooldownRemainingMs, 60_000);
      assert.equal(d2.cooldownRemainingMs, 60_000);
      assert.equal(checkCalls, 1);

      // Immediate retry within 60s cooldown returns cached status without calling checkForUpdates
      fakeNow += 30_000;
      const r3 = await fetch(`${baseUrl}/api/update/check`, {
        method: 'POST',
        headers: hostHeaders,
        body: '{}',
      });
      assert.equal(r3.status, 200);
      const d3 = await r3.json();
      assert.equal(d3.status, 'up_to_date');
      assert.equal(d3.cooldownRemainingMs, 30_000);
      assert.equal(checkCalls, 1);

      // After 60s cooldown expires, triggers a new check
      fakeNow += 31_000;
      releaseCheck = null;
      const p4 = fetch(`${baseUrl}/api/update/check`, {
        method: 'POST',
        headers: hostHeaders,
        body: '{}',
      });
      while (!releaseCheck) {
        await new Promise((r) => setTimeout(r, 10));
      }
      releaseCheck();
      const r4 = await p4;
      assert.equal(r4.status, 200);
      assert.equal(checkCalls, 2);
    } finally {
      await new Promise((resolve) => srv.close(resolve));
    }
  });

  it('includes cooldownRemainingMs on fresh checks, status reads, and cached cooldown responses after a successful check', async () => {
    let checkCalls = 0;
    let fakeNow = 2_000_000;
    let state = {
      currentVersion: '1.1.0',
      latestVersion: '1.1.0',
      downloadedVersion: null,
      status: 'up_to_date',
      enabled: false,
      isStandalone: false,
      releaseUrl: 'https://github.com/ursishant/airbridge/releases',
      checkedAt: new Date(fakeNow).toISOString(),
    };

    const router = createInfoRouter(
      makeBaseRouterOptions({
        updateCheckCooldownMs: 60000,
        now: () => fakeNow,
        getUpdateStatus: () => ({ ...state }),
        checkForUpdates: async () => {
          checkCalls += 1;
          state = {
            ...state,
            status: 'up_to_date',
            checkedAt: new Date(fakeNow).toISOString(),
          };
          return { ...state };
        },
      }),
    );

    const srv = createTestServer(router);
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = srv.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const hostHeaders = {
      'Content-Type': 'application/json',
      'X-AirBridge-Host-Token': BOOT_HOST_SECRET,
    };

    try {
      const beforeStatus = await fetch(`${baseUrl}/api/update/status`);
      assert.equal(beforeStatus.status, 200);
      const beforeData = await beforeStatus.json();
      assert.equal(beforeData.cooldownRemainingMs, undefined);

      const first = await fetch(`${baseUrl}/api/update/check`, {
        method: 'POST',
        headers: hostHeaders,
        body: '{}',
      });
      assert.equal(first.status, 200);
      const firstData = await first.json();
      assert.equal(firstData.status, 'up_to_date');
      assert.equal(firstData.cooldownRemainingMs, 60_000);
      assert.equal(checkCalls, 1);

      fakeNow += 10_000;
      const statusDuringCooldown = await fetch(`${baseUrl}/api/update/status`);
      assert.equal(statusDuringCooldown.status, 200);
      const statusDuringData = await statusDuringCooldown.json();
      assert.equal(statusDuringData.cooldownRemainingMs, 50_000);

      fakeNow += 5_000;
      const cached = await fetch(`${baseUrl}/api/update/check`, {
        method: 'POST',
        headers: hostHeaders,
        body: '{}',
      });
      assert.equal(cached.status, 200);
      const cachedData = await cached.json();
      assert.equal(cachedData.status, 'up_to_date');
      assert.equal(cachedData.cooldownRemainingMs, 45_000);
      assert.equal(checkCalls, 1);

      fakeNow += 45_000;
      const statusAfterCooldown = await fetch(`${baseUrl}/api/update/status`);
      assert.equal(statusAfterCooldown.status, 200);
      const statusAfterData = await statusAfterCooldown.json();
      assert.equal(statusAfterData.cooldownRemainingMs, undefined);
    } finally {
      await new Promise((resolve) => srv.close(resolve));
    }
  });

  it('bypasses cooldown and allows immediate retry after an error status or rejected check', async () => {
    let checkCalls = 0;
    let fakeNow = 3_000_000;
    let state = {
      currentVersion: '1.1.0',
      latestVersion: null,
      downloadedVersion: null,
      status: 'idle',
      enabled: false,
      isStandalone: false,
      releaseUrl: 'https://github.com/ursishant/airbridge/releases',
      checkedAt: null,
    };

    const router = createInfoRouter(
      makeBaseRouterOptions({
        updateCheckCooldownMs: 60000,
        now: () => fakeNow,
        getUpdateStatus: () => ({ ...state }),
        checkForUpdates: async () => {
          checkCalls += 1;
          if (checkCalls === 1) {
            state = { ...state, status: 'error' };
            return { ...state };
          }
          if (checkCalls === 2) {
            throw new Error('network failure');
          }
          state = {
            ...state,
            latestVersion: '1.2.0',
            status: 'available',
            checkedAt: new Date(fakeNow).toISOString(),
          };
          return { ...state };
        },
      }),
    );

    const srv = createTestServer(router);
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = srv.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const hostHeaders = {
      'Content-Type': 'application/json',
      'X-AirBridge-Host-Token': BOOT_HOST_SECRET,
    };

    try {
      // First check returns status: 'error' -> must not start cooldown
      const r1 = await fetch(`${baseUrl}/api/update/check`, {
        method: 'POST',
        headers: hostHeaders,
        body: '{}',
      });
      assert.equal(r1.status, 200);
      const d1 = await r1.json();
      assert.equal(d1.status, 'error');
      assert.equal(d1.cooldownRemainingMs, undefined);
      assert.equal(checkCalls, 1);

      // Immediate retry 1s later rejects with 500 -> must still not start cooldown
      fakeNow += 1_000;
      const r2 = await fetch(`${baseUrl}/api/update/check`, {
        method: 'POST',
        headers: hostHeaders,
        body: '{}',
      });
      assert.equal(r2.status, 500);
      assert.equal(checkCalls, 2);

      // Immediate retry 1s later succeeds -> starts cooldown
      fakeNow += 1_000;
      const r3 = await fetch(`${baseUrl}/api/update/check`, {
        method: 'POST',
        headers: hostHeaders,
        body: '{}',
      });
      assert.equal(r3.status, 200);
      const d3 = await r3.json();
      assert.equal(d3.status, 'available');
      assert.equal(d3.latestVersion, '1.2.0');
      assert.equal(d3.cooldownRemainingMs, 60_000);
      assert.equal(checkCalls, 3);

      // Subsequent check 10s later hits cooldown with cooldownRemainingMs
      fakeNow += 10_000;
      const r4 = await fetch(`${baseUrl}/api/update/check`, {
        method: 'POST',
        headers: hostHeaders,
        body: '{}',
      });
      assert.equal(r4.status, 200);
      const d4 = await r4.json();
      assert.equal(d4.status, 'available');
      assert.equal(d4.cooldownRemainingMs, 50_000);
      assert.equal(checkCalls, 3);
    } finally {
      await new Promise((resolve) => srv.close(resolve));
    }
  });

  it('enforces host-only, lifecycle, standalone, and ready guards on POST /api/update/apply-restart', async () => {
    let status = {
      currentVersion: '1.1.0',
      latestVersion: '1.2.0',
      downloadedVersion: '1.2.0',
      status: 'ready',
      enabled: true,
      isStandalone: true,
    };
    let isRebinding = false;
    let isStopping = false;
    let stopCalls = 0;
    let spawnCalls = 0;

    const router = createInfoRouter(
      makeBaseRouterOptions({
        getUpdateStatus: () => ({ ...status }),
        serverLifecycle: {
          isRebinding: () => isRebinding,
          isStopping: () => isStopping,
          stop: async () => {
            stopCalls += 1;
            return { ok: true, stopped: true };
          },
        },
        spawnImpl: () => {
          spawnCalls += 1;
          return { unref() {} };
        },
      }),
    );

    const srv = createTestServer(router);
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${srv.address().port}`;
    const hostHeaders = {
      'Content-Type': 'application/json',
      'X-AirBridge-Host-Token': BOOT_HOST_SECRET,
    };

    try {
      // Non-host peer -> 403
      const peerRes = await fetch(`${baseUrl}/api/update/apply-restart`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': 'true',
        },
        body: '{}',
      });
      assert.equal(peerRes.status, 403);

      // Missing host token -> 403
      const unauthRes = await fetch(`${baseUrl}/api/update/apply-restart`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      assert.equal(unauthRes.status, 403);

      // Lifecycle rebinding -> 409
      isRebinding = true;
      const rebindingRes = await fetch(`${baseUrl}/api/update/apply-restart`, {
        method: 'POST',
        headers: hostHeaders,
        body: '{}',
      });
      assert.equal(rebindingRes.status, 409);
      isRebinding = false;

      // Lifecycle stopping -> 409
      isStopping = true;
      const stoppingRes = await fetch(`${baseUrl}/api/update/apply-restart`, {
        method: 'POST',
        headers: hostHeaders,
        body: '{}',
      });
      assert.equal(stoppingRes.status, 409);
      isStopping = false;

      // Non-standalone build -> 400
      status = { ...status, isStandalone: false };
      const nonStandaloneRes = await fetch(
        `${baseUrl}/api/update/apply-restart`,
        {
          method: 'POST',
          headers: hostHeaders,
          body: '{}',
        },
      );
      assert.equal(nonStandaloneRes.status, 400);

      // Standalone but not ready -> 409
      status = { ...status, isStandalone: true, status: 'downloading' };
      const notReadyRes = await fetch(`${baseUrl}/api/update/apply-restart`, {
        method: 'POST',
        headers: hostHeaders,
        body: '{}',
      });
      assert.equal(notReadyRes.status, 409);

      assert.equal(stopCalls, 0);
      assert.equal(spawnCalls, 0);
    } finally {
      await new Promise((resolve) => srv.close(resolve));
    }
  });

  it('returns 503 when serverLifecycle is unavailable on POST /api/update/apply-restart', async () => {
    const router = createInfoRouter(
      makeBaseRouterOptions({
        getUpdateStatus: () => ({
          status: 'ready',
          isStandalone: true,
        }),
      }),
    );

    const srv = createTestServer(router);
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${srv.address().port}`;

    try {
      const res = await fetch(`${baseUrl}/api/update/apply-restart`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-AirBridge-Host-Token': BOOT_HOST_SECRET,
        },
        body: '{}',
      });
      assert.equal(res.status, 503);
    } finally {
      await new Promise((resolve) => srv.close(resolve));
    }
  });

  it('stops listeners before spawning detached relaunch on POST /api/update/apply-restart', async () => {
    const events = [];
    let unrefCalled = false;
    let spawnInvocation = null;
    let resolveSpawned;
    const spawnedPromise = new Promise((resolve) => {
      resolveSpawned = resolve;
    });

    const router = createInfoRouter(
      makeBaseRouterOptions({
        getUpdateStatus: () => ({
          currentVersion: '1.1.0',
          latestVersion: '1.2.0',
          downloadedVersion: '1.2.0',
          status: 'ready',
          enabled: true,
          isStandalone: true,
        }),
        execPath: '/opt/airbridge/airbridge',
        serverInstanceId: 'instance-before-restart',
        relaunchArgs: ['--no-tray', INTERNAL_WORKER_FLAG, '--hidden'],
        serverLifecycle: {
          isRebinding: () => false,
          isStopping: () => false,
          stop: async () => {
            events.push('stop:start');
            await new Promise((r) => setTimeout(r, 15));
            events.push('stop:done');
            return { ok: true, stopped: true };
          },
        },
        spawnImpl: (cmd, args, opts) => {
          events.push('spawn');
          spawnInvocation = { cmd, args, opts };
          resolveSpawned();
          return {
            unref: () => {
              unrefCalled = true;
            },
          };
        },
      }),
    );

    const srv = createTestServer(router);
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${srv.address().port}`;
    const hostHeaders = {
      'Content-Type': 'application/json',
      'X-AirBridge-Host-Token': BOOT_HOST_SECRET,
    };

    try {
      const infoRes = await fetch(`${baseUrl}/api/info`);
      assert.equal(infoRes.status, 200);
      const infoData = await infoRes.json();
      assert.equal(infoData.serverInstanceId, 'instance-before-restart');

      const res = await fetch(`${baseUrl}/api/update/apply-restart`, {
        method: 'POST',
        headers: hostHeaders,
        body: '{}',
      });
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.deepEqual(data, {
        success: true,
        restarting: true,
        serverInstanceId: 'instance-before-restart',
      });

      // Duplicate request while scheduled -> 409
      const dupRes = await fetch(`${baseUrl}/api/update/apply-restart`, {
        method: 'POST',
        headers: hostHeaders,
        body: '{}',
      });
      assert.equal(dupRes.status, 409);

      await spawnedPromise;
      assert.deepEqual(events, ['stop:start', 'stop:done', 'spawn']);
      assert.equal(spawnInvocation.cmd, '/opt/airbridge/airbridge');
      assert.deepEqual(spawnInvocation.args, ['--no-tray', '--hidden']);
      assert.equal(spawnInvocation.opts.detached, true);
      assert.equal(spawnInvocation.opts.stdio, 'ignore');
      assert.equal(spawnInvocation.opts.windowsHide, true);
      assert.equal(spawnInvocation.opts.env.AUTO_OPEN, 'false');
      assert.equal(spawnInvocation.opts.env.AIRBRIDGE_NO_AUTO_OPEN, '1');
      assert.equal(unrefCalled, true);
    } finally {
      await new Promise((resolve) => srv.close(resolve));
    }
  });
});
