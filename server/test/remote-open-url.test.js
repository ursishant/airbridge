const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const express = require('express');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-remote-open-url-test-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');
process.env.NODE_ENV = 'test';

const { StateStore } = require('../lib/stateStore');
const { createFilesRouter } = require('../routes/files');
const {
  createRequireOfficeAuth,
  issueDeviceToken,
} = require('../middleware/auth');
const { app, stateStore, BOOT_HOST_SECRET } = require('../index');

after(async () => {
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

describe('StateStore allowRemoteOpenUrl defaults and persistence', () => {
  it('defaults allowRemoteOpenUrl to false on fresh and upgraded state files', async () => {
    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'airbridge-open-url-state-'),
    );
    try {
      const legacyPath = path.join(tmpDir, 'state.json');
      fs.writeFileSync(
        legacyPath,
        JSON.stringify({
          roomSettings: {
            roomName: 'Legacy Room',
            allowUploads: true,
          },
        }),
      );

      const store = new StateStore(legacyPath);
      assert.equal(store.getState().roomSettings.allowRemoteOpenUrl, false);

      store.getState().roomSettings.allowRemoteOpenUrl = true;
      await store.save();

      const reloaded = new StateStore(legacyPath);
      assert.equal(reloaded.getState().roomSettings.allowRemoteOpenUrl, true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Host-only room-settings toggle and /api/info exposure', () => {
  it('exposes allowRemoteOpenUrl in /api/info and restricts toggling to verified host', async () => {
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const state = stateStore.getState();
    const prevAllow = state.roomSettings.allowRemoteOpenUrl;

    try {
      state.roomSettings.allowRemoteOpenUrl = false;

      // /api/info exposes default false
      const infoRes = await fetch(`${baseUrl}/api/info`);
      assert.equal(infoRes.status, 200);
      const infoBody = await infoRes.json();
      assert.equal(infoBody.roomSettings.allowRemoteOpenUrl, false);

      // Non-host request to toggle fails with 403
      const peerToggleRes = await fetch(`${baseUrl}/api/office/room-settings`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': 'true',
        },
        body: JSON.stringify({ allowRemoteOpenUrl: true }),
      });
      assert.equal(peerToggleRes.status, 403);
      assert.equal(state.roomSettings.allowRemoteOpenUrl, false);

      // Verified host request enables allowRemoteOpenUrl
      const hostEnableRes = await fetch(`${baseUrl}/api/office/room-settings`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ allowRemoteOpenUrl: true }),
      });
      assert.equal(hostEnableRes.status, 200);
      const enabledBody = await hostEnableRes.json();
      assert.equal(enabledBody.roomSettings.allowRemoteOpenUrl, true);
      assert.equal(state.roomSettings.allowRemoteOpenUrl, true);

      // /api/info reflects updated true state
      const infoAfterRes = await fetch(`${baseUrl}/api/info`);
      const infoAfterBody = await infoAfterRes.json();
      assert.equal(infoAfterBody.roomSettings.allowRemoteOpenUrl, true);

      // Verified host can disable it again
      const hostDisableRes = await fetch(
        `${baseUrl}/api/office/room-settings`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-host-token': BOOT_HOST_SECRET,
          },
          body: JSON.stringify({ allowRemoteOpenUrl: false }),
        },
      );
      assert.equal(hostDisableRes.status, 200);
      assert.equal(state.roomSettings.allowRemoteOpenUrl, false);
    } finally {
      state.roomSettings.allowRemoteOpenUrl = prevAllow;
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('POST /api/open-url opt-in direct launch, validation, rate limiting, and audit log', () => {
  it('enforces default-off 403, allows authenticated paired peers when enabled, validates schemes/length, and rate limits per peer', async () => {
    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'airbridge-open-url-router-'),
    );
    const uploadsDir = path.join(tmpDir, 'uploads');
    fs.mkdirSync(uploadsDir, { recursive: true });

    const localState = {
      officeSecurity: {
        enabled: false,
        pin: '4321',
        requireApproval: false,
      },
      roomSettings: {
        roomName: 'Test Room',
        maxParticipants: 0,
        allowUploads: true,
        allowChat: true,
        allowClipboard: true,
        allowRemoteOpenUrl: false,
      },
      approvedDevices: [],
    };
    const fakeStateStore = {
      getState: () => localState,
      isDeviceApproved: () => true,
      getTargetedMeta: () => null,
    };

    const launchedUrls = [];
    const auditEvents = [];
    let nowMs = 1_700_000_000_000;

    const router = createFilesRouter({
      UPLOADS_DIR: uploadsDir,
      CHUNKS_TEMP_DIR: path.join(tmpDir, 'chunks'),
      upload: {
        array: () => (_req, _res, next) => next(),
        single: () => (_req, _res, next) => next(),
      },
      chunkUpload: { single: () => (_req, _res, next) => next() },
      broadcastFilesUploaded: () => {},
      broadcast: () => {},
      isMac: true,
      isWindows: false,
      stateStore: fakeStateStore,
      openBrowserUrl: (targetUrl, opts) => {
        launchedUrls.push(targetUrl);
        opts.onComplete(null);
      },
      recordSecurityEvent: (type, meta) => {
        auditEvents.push({ type, ...meta });
      },
      openUrlRateLimitWindowMs: 30_000,
      openUrlRateLimitMaxRequests: 5,
      openUrlNow: () => nowMs,
    });

    const testApp = express();
    testApp.use(express.json());
    testApp.use(
      '/api',
      createRequireOfficeAuth(() => localState),
      router,
    );

    const server = http.createServer(testApp);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    const peer1Token = issueDeviceToken('dev_phone_1');
    const peer2Token = issueDeviceToken('dev_tablet_2');

    try {
      // 1. Default off: paired peer receives 403 and launcher is not called
      const blockedRes = await fetch(`${baseUrl}/api/open-url`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': 'true',
          'x-airbridge-device-token': peer1Token,
        },
        body: JSON.stringify({ url: 'https://example.com/article' }),
      });
      assert.equal(blockedRes.status, 403);
      assert.equal(launchedUrls.length, 0);
      assert.ok(
        auditEvents.some(
          (e) =>
            e.type === 'remote_open_url_rejected' &&
            e.detail.includes('dev_phone_1'),
        ),
      );

      // 2. Host can still launch URLs when allowRemoteOpenUrl is false
      const hostRes = await fetch(`${baseUrl}/api/open-url`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ url: 'https://example.com/host' }),
      });
      assert.equal(hostRes.status, 200);
      assert.equal(launchedUrls.length, 1);

      // 3. Enable allowRemoteOpenUrl and test Office PIN gating
      localState.roomSettings.allowRemoteOpenUrl = true;
      localState.officeSecurity.enabled = true;

      const unauthedPeerRes = await fetch(`${baseUrl}/api/open-url`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': 'true',
          'x-airbridge-device-token': peer1Token,
        },
        body: JSON.stringify({ url: 'https://example.com/unauthed' }),
      });
      assert.equal(unauthedPeerRes.status, 401);
      assert.equal(launchedUrls.length, 1);

      // 4. Authenticated paired peer opens http and https URLs
      const peerHeaders = {
        'Content-Type': 'application/json',
        'x-airbridge-simulated-peer': 'true',
        'x-airbridge-pin': '4321',
        'x-airbridge-device-token': peer1Token,
      };

      const validHttpRes = await fetch(`${baseUrl}/api/open-url`, {
        method: 'POST',
        headers: peerHeaders,
        body: JSON.stringify({ url: 'http://example.com/one' }),
      });
      assert.equal(validHttpRes.status, 200);
      const validHttpBody = await validHttpRes.json();
      assert.equal(validHttpBody.success, true);
      assert.equal(validHttpBody.opened, 'http://example.com/one');
      assert.equal(launchedUrls.at(-1), 'http://example.com/one');
      const executedEvent = auditEvents.find(
        (e) => e.type === 'remote_open_url_executed',
      );
      assert.ok(executedEvent);
      assert.equal(
        executedEvent.detail,
        'Opened remote URL "http://example.com/one" requested by dev_phone_1',
      );

      // 5. Reject unsafe schemes, empty hostnames, control chars, and oversized URLs with 400
      const invalidUrls = [
        '',
        '   ',
        'file:///etc/passwd',
        'javascript:alert(1)',
        'data:text/html,<script>alert(1)</script>',
        'mailto:user@example.com',
        'ftp://example.com/file.txt',
        'https://',
        'https://example.com/bad\nline',
        `https://example.com/${'a'.repeat(2050)}`,
      ];
      const launchesBeforeInvalid = launchedUrls.length;
      for (const badUrl of invalidUrls) {
        const res = await fetch(`${baseUrl}/api/open-url`, {
          method: 'POST',
          headers: peerHeaders,
          body: JSON.stringify({ url: badUrl }),
        });
        assert.equal(
          res.status,
          400,
          `Expected 400 for invalid URL: ${badUrl.slice(0, 40)}`,
        );
      }
      assert.equal(launchedUrls.length, launchesBeforeInvalid);

      // 6. Per-peer rate limit (5 per 30s): 4 more succeed (total 5), 6th returns 429
      for (let i = 2; i <= 5; i++) {
        const res = await fetch(`${baseUrl}/api/open-url`, {
          method: 'POST',
          headers: peerHeaders,
          body: JSON.stringify({ url: `https://example.com/${i}` }),
        });
        assert.equal(res.status, 200);
      }

      const launchesBeforeLimit = launchedUrls.length;
      const rateLimitedRes = await fetch(`${baseUrl}/api/open-url`, {
        method: 'POST',
        headers: peerHeaders,
        body: JSON.stringify({ url: 'https://example.com/6' }),
      });
      assert.equal(rateLimitedRes.status, 429);
      assert.ok(Number(rateLimitedRes.headers.get('retry-after')) >= 1);
      const rlBody = await rateLimitedRes.json();
      assert.equal(rlBody.code, 'RATE_LIMITED');
      assert.equal(launchedUrls.length, launchesBeforeLimit);
      assert.ok(
        auditEvents.some(
          (e) =>
            e.type === 'remote_open_url_rate_limited' &&
            e.detail.includes('dev_phone_1'),
        ),
      );

      // 7. A second peer is unaffected by peer 1's rate limit
      const peer2Res = await fetch(`${baseUrl}/api/open-url`, {
        method: 'POST',
        headers: {
          ...peerHeaders,
          'x-airbridge-device-token': peer2Token,
        },
        body: JSON.stringify({ url: 'https://example.com/peer2' }),
      });
      assert.equal(peer2Res.status, 200);

      // 8. After the 30s window elapses, peer 1 can launch again
      nowMs += 31_000;
      const afterWindowRes = await fetch(`${baseUrl}/api/open-url`, {
        method: 'POST',
        headers: peerHeaders,
        body: JSON.stringify({ url: 'https://example.com/after-window' }),
      });
      assert.equal(afterWindowRes.status, 200);
    } finally {
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
