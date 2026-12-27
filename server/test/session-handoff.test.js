const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const express = require('express');

const tmpDir = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-session-handoff-'),
);
process.env.AIRBRIDGE_DATA_DIR = path.join(tmpDir, 'data');
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(tmpDir, 'uploads');
process.env.DISABLE_HTTPS = '1';
process.env.AUTO_OPEN = 'false';

const {
  BOOT_HOST_SECRET,
  SESSION_HANDOFF_TTL_MS,
  createSessionHandoff,
  consumeSessionHandoff,
  issueSession,
  issueDeviceToken,
  rotateSessions,
} = require('../middleware/auth');
const { createOfficeRouter } = require('../routes/office');

function createMockStateStore(initialState = {}) {
  const state = {
    officeSecurity: { enabled: false, pin: '4321', requireApproval: false },
    approvedDevices: [],
    pendingApprovalRequests: [],
    roomSettings: {},
    roomDirectory: {},
    ...initialState,
  };
  return {
    getState: () => state,
    save: async () => {},
    getRoomDirectory: () => [],
  };
}

describe('Session handoff primitives', () => {
  it('enforces single-use, 30s max TTL, IP binding, and session rotation', () => {
    rotateSessions();
    const issued = createSessionHandoff(
      '::ffff:192.168.1.42',
      {
        sessionToken: 'sess_1',
        deviceToken: 'devtok_1',
        hostToken: 'host_1',
        deviceId: 'dev_abc',
        deviceName: 'Pixel 9',
        directAutoAccept: '[{"id":"peer_1"}]',
        directTrust: '[{"id":"peer_1"}]',
      },
      120_000, // clamped to 30s
    );
    assert.ok(issued.code.length >= 32);
    assert.equal(issued.expiresInMs, SESSION_HANDOFF_TTL_MS);
    assert.equal(SESSION_HANDOFF_TTL_MS, 30_000);

    // Different IP is rejected with ip_mismatch and does not consume the token
    const mismatch = consumeSessionHandoff(issued.code, '192.168.1.99');
    assert.equal(mismatch.status, 'ip_mismatch');

    // Matching normalized IP succeeds once
    const redeemed = consumeSessionHandoff(issued.code, '192.168.1.42');
    assert.equal(redeemed.status, 'ok');
    assert.equal(redeemed.payload.deviceId, 'dev_abc');
    assert.equal(redeemed.payload.deviceName, 'Pixel 9');
    assert.equal(redeemed.payload.directTrust, '[{"id":"peer_1"}]');

    // Second redemption fails with not_found
    const replay = consumeSessionHandoff(issued.code, '192.168.1.42');
    assert.equal(replay.status, 'not_found');

    // Expired token fails with expired
    const expiring = createSessionHandoff('192.168.1.42', {
      deviceId: 'dev_exp',
    });
    const expiredRes = consumeSessionHandoff(
      expiring.code,
      '192.168.1.42',
      Date.now() + 31_000,
    );
    assert.equal(expiredRes.status, 'expired');

    // Session rotation invalidates active handoff tokens
    const beforeRotate = createSessionHandoff('192.168.1.42', {
      deviceId: 'dev_rot',
    });
    rotateSessions();
    assert.equal(
      consumeSessionHandoff(beforeRotate.code, '192.168.1.42').status,
      'not_found',
    );
  });
});

describe('Session handoff HTTP routes', () => {
  it('supports create + redeem, rejects replay (404), enforces auth, and gates hostToken', async () => {
    rotateSessions();
    const stateStore = createMockStateStore({
      officeSecurity: { enabled: true, pin: '7890', requireApproval: false },
    });
    const app = express();
    app.use(express.json());
    app.use(
      '/api/office',
      createOfficeRouter({
        stateStore,
        broadcast: () => {},
      }),
    );

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // Unauthenticated peer cannot create handoff when office security is enabled
      const unauthRes = await fetch(`${baseUrl}/api/office/session-handoff`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': '1',
        },
        body: JSON.stringify({ deviceId: 'dev_unauth' }),
      });
      assert.equal(unauthRes.status, 401);

      // Authenticated peer creates handoff; hostToken must be stripped for non-host
      const sessionToken = issueSession('dev_peer1');
      const deviceToken = issueDeviceToken('dev_peer1');
      const createRes = await fetch(`${baseUrl}/api/office/session-handoff`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': '1',
          Authorization: `Bearer ${sessionToken}`,
        },
        body: JSON.stringify({
          sessionToken,
          deviceToken,
          hostToken: 'forged_host_token',
          deviceId: 'dev_peer1',
          deviceName: 'Work Laptop',
          directAutoAccept: '[{"id":"peer_a","label":"Phone","addedAt":1}]',
          directTrust: '[{"id":"peer_a","label":"Phone","addedAt":1}]',
        }),
      });
      assert.equal(createRes.status, 200);
      assert.equal(createRes.headers.get('cache-control'), 'no-store');
      const created = await createRes.json();
      assert.ok(typeof created.code === 'string' && created.code.length >= 32);
      assert.equal(created.expiresInMs, 30_000);

      // Redeem works without Authorization header (simulating fresh HTTP/HTTPS origin)
      const redeemRes = await fetch(
        `${baseUrl}/api/office/session-handoff/redeem`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-simulated-peer': '1',
          },
          body: JSON.stringify({ code: created.code }),
        },
      );
      assert.equal(redeemRes.status, 200);
      assert.equal(redeemRes.headers.get('cache-control'), 'no-store');
      const redeemed = await redeemRes.json();
      assert.equal(redeemed.payload.sessionToken, sessionToken);
      assert.equal(redeemed.payload.deviceToken, deviceToken);
      assert.equal(redeemed.payload.hostToken, '');
      assert.equal(redeemed.payload.deviceId, 'dev_peer1');
      assert.equal(redeemed.payload.deviceName, 'Work Laptop');
      assert.equal(
        redeemed.payload.directAutoAccept,
        '[{"id":"peer_a","label":"Phone","addedAt":1}]',
      );
      assert.equal(
        redeemed.payload.directTrust,
        '[{"id":"peer_a","label":"Phone","addedAt":1}]',
      );

      // Second redemption fails with 404
      const replayRes = await fetch(
        `${baseUrl}/api/office/session-handoff/redeem`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: created.code }),
        },
      );
      assert.equal(replayRes.status, 404);

      // Host request preserves hostToken
      const hostCreateRes = await fetch(
        `${baseUrl}/api/office/session-handoff`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-host-token': BOOT_HOST_SECRET,
          },
          body: JSON.stringify({
            hostToken: BOOT_HOST_SECRET,
            deviceId: 'dev_host1',
          }),
        },
      );
      assert.equal(hostCreateRes.status, 200);
      const hostCreated = await hostCreateRes.json();
      const hostRedeemRes = await fetch(
        `${baseUrl}/api/office/session-handoff/redeem`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: hostCreated.code }),
        },
      );
      assert.equal(hostRedeemRes.status, 200);
      const hostRedeemed = await hostRedeemRes.json();
      assert.equal(hostRedeemed.payload.hostToken, BOOT_HOST_SECRET);

      // Missing code returns 400
      const badRes = await fetch(
        `${baseUrl}/api/office/session-handoff/redeem`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        },
      );
      assert.equal(badRes.status, 400);
    } finally {
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
