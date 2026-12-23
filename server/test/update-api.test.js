'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { createInfoRouter } = require('../routes/info');
const { BOOT_HOST_SECRET } = require('../middleware/auth');

function listen(srv) {
  return new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      resolve(srv.address().port);
    });
  });
}

function closeServer(srv) {
  return new Promise((resolve) => {
    if (!srv || !srv.listening) return resolve();
    srv.close(() => resolve());
    if (typeof srv.closeAllConnections === 'function') {
      srv.closeAllConnections();
    }
  });
}

function createTestApp(overrides = {}) {
  const app = express();
  app.use(express.json());
  const state = {
    officeSecurity: { enabled: false },
    roomSettings: { roomName: 'Test Room' },
  };
  app.use(
    '/api',
    createInfoRouter({
      getNetworkIps: () => ({ primaryIp: '127.0.0.1', allIps: [] }),
      PORT: 5050,
      getHttpPort: () => 5050,
      getHttpsPort: () => null,
      getSanitizedHostname: () => 'test-host',
      isWindows: false,
      isMac: false,
      isLinux: true,
      getSanitizedDownloadsDir: () => '/tmp/uploads',
      getUniqueDevices: () => [],
      getWsClientCount: () => 0,
      maxWsClients: 50,
      stateStore: { getState: () => state },
      getHostBattery: async () => null,
      getUpdateStatus: () => ({
        currentVersion: '1.1.0',
        latestVersion: null,
        downloadedVersion: null,
        status: 'idle',
        enabled: true,
        isStandalone: false,
        mode: 'check_only',
        checkedAt: null,
        releaseUrl: null,
        releaseNotes: null,
        error: null,
      }),
      ...overrides,
    }),
  );
  return app;
}

describe('Update API routes', () => {
  it('enforces host-only authentication on POST /api/update/check and POST /api/update/apply', async () => {
    const app = createTestApp({
      checkForUpdates: async () => ({ status: 'up_to_date' }),
      applyUpdate: async () => ({ ok: true }),
    });
    const server = http.createServer(app);
    const port = await listen(server);
    const peerHeaders = {
      'Content-Type': 'application/json',
      'x-airbridge-simulated-peer': '1',
    };

    try {
      const checkRes = await fetch(
        `http://127.0.0.1:${port}/api/update/check`,
        {
          method: 'POST',
          headers: peerHeaders,
          body: '{}',
        },
      );
      assert.equal(checkRes.status, 403);

      const applyRes = await fetch(
        `http://127.0.0.1:${port}/api/update/apply`,
        {
          method: 'POST',
          headers: peerHeaders,
          body: '{}',
        },
      );
      assert.equal(applyRes.status, 403);
    } finally {
      await closeServer(server);
    }
  });

  it('enforces in-flight lock and 60s cooldown on POST /api/update/check', async () => {
    let clockMs = 100000;
    let checkCalls = 0;
    let releaseCheck;
    let currentStatus = {
      currentVersion: '1.1.0',
      latestVersion: null,
      downloadedVersion: null,
      status: 'idle',
      enabled: true,
      isStandalone: false,
      mode: 'check_only',
      checkedAt: null,
      releaseUrl: null,
      releaseNotes: null,
      error: null,
    };

    const app = createTestApp({
      now: () => clockMs,
      updateCooldownMs: 60000,
      getUpdateStatus: () => currentStatus,
      checkForUpdates: async () => {
        checkCalls += 1;
        await new Promise((resolve) => {
          releaseCheck = resolve;
        });
        currentStatus = {
          ...currentStatus,
          latestVersion: '1.2.0',
          status: 'available',
          releaseUrl:
            'https://github.com/ursishant/airbridge/releases/tag/v1.2.0',
        };
        return currentStatus;
      },
    });

    const server = http.createServer(app);
    const port = await listen(server);
    const hostHeaders = {
      'Content-Type': 'application/json',
      'x-airbridge-host-token': BOOT_HOST_SECRET,
    };

    try {
      // Two concurrent calls should coalesce onto a single checkForUpdates() call
      const p1 = fetch(`http://127.0.0.1:${port}/api/update/check`, {
        method: 'POST',
        headers: hostHeaders,
        body: '{}',
      });
      const p2 = fetch(`http://127.0.0.1:${port}/api/update/check`, {
        method: 'POST',
        headers: hostHeaders,
        body: '{}',
      });
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(checkCalls, 1);
      releaseCheck();
      const [res1, res2] = await Promise.all([p1, p2]);
      assert.equal(res1.status, 200);
      assert.equal(res2.status, 200);
      const body1 = await res1.json();
      assert.equal(body1.status, 'available');
      assert.equal(body1.latestVersion, '1.2.0');

      // Immediate second call within 60s returns 429 with retryAfterSeconds
      clockMs += 15000;
      const cooledRes = await fetch(
        `http://127.0.0.1:${port}/api/update/check`,
        {
          method: 'POST',
          headers: hostHeaders,
          body: '{}',
        },
      );
      assert.equal(cooledRes.status, 429);
      const cooledBody = await cooledRes.json();
      assert.equal(cooledBody.retryAfterSeconds, 45);
      assert.equal(checkCalls, 1);

      // After 60s cooldown expires, a new check is permitted
      clockMs += 50000;
      const p3 = fetch(`http://127.0.0.1:${port}/api/update/check`, {
        method: 'POST',
        headers: hostHeaders,
        body: '{}',
      });
      await new Promise((r) => setTimeout(r, 30));
      releaseCheck();
      const res3 = await p3;
      assert.equal(res3.status, 200);
      assert.equal(checkCalls, 2);
    } finally {
      await closeServer(server);
    }
  });

  it('rejects POST /api/update/apply with 409 unless standalone and ready, and triggers apply when ready', async () => {
    let applyCalls = 0;
    let status = {
      currentVersion: '1.1.0',
      latestVersion: '1.2.0',
      downloadedVersion: null,
      status: 'available',
      enabled: true,
      isStandalone: false,
      mode: 'check_only',
    };

    const app = createTestApp({
      getUpdateStatus: () => status,
      applyUpdate: async () => {
        applyCalls += 1;
        return { ok: true, respawned: true };
      },
    });
    const server = http.createServer(app);
    const port = await listen(server);
    const hostHeaders = {
      'Content-Type': 'application/json',
      'x-airbridge-host-token': BOOT_HOST_SECRET,
    };

    try {
      // Non-standalone -> 409
      const nonStandaloneRes = await fetch(
        `http://127.0.0.1:${port}/api/update/apply`,
        {
          method: 'POST',
          headers: hostHeaders,
          body: '{}',
        },
      );
      assert.equal(nonStandaloneRes.status, 409);
      assert.equal(applyCalls, 0);

      // Standalone but not ready -> 409
      status = {
        ...status,
        isStandalone: true,
        mode: 'auto_stage',
        status: 'downloading',
      };
      const notReadyRes = await fetch(
        `http://127.0.0.1:${port}/api/update/apply`,
        {
          method: 'POST',
          headers: hostHeaders,
          body: '{}',
        },
      );
      assert.equal(notReadyRes.status, 409);
      assert.equal(applyCalls, 0);

      // Standalone and ready -> 200 and schedules applyUpdate()
      status = {
        ...status,
        status: 'ready',
        downloadedVersion: '1.2.0',
      };
      const readyRes = await fetch(
        `http://127.0.0.1:${port}/api/update/apply`,
        {
          method: 'POST',
          headers: hostHeaders,
          body: '{}',
        },
      );
      assert.equal(readyRes.status, 200);
      const readyBody = await readyRes.json();
      assert.equal(readyBody.success, true);
      assert.equal(readyBody.restarting, true);
      assert.equal(readyBody.targetVersion, '1.2.0');

      for (let i = 0; i < 20 && applyCalls === 0; i += 1) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(applyCalls, 1);
    } finally {
      await closeServer(server);
    }
  });
});
