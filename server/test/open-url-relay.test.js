'use strict';

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { WebSocket } = require('ws');

const { app, stateStore, BOOT_HOST_SECRET } = require('../index');
const {
  setOpenBrowserUrlOverride,
  resetOpenUrlRateLimit,
} = require('../routes/files');
const {
  issueSession,
  verifySessionToken,
  issueDeviceToken,
  setSessionApproval,
} = require('../middleware/auth');

function waitForMessage(ws, predicate, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMessage);
      reject(new Error('Timed out waiting for WebSocket message'));
    }, timeoutMs);
    const onMessage = (raw) => {
      try {
        const msg = JSON.parse(raw.toString());
        if (predicate(msg)) {
          clearTimeout(timer);
          ws.off('message', onMessage);
          resolve(msg);
        }
      } catch {
        // ignore non-JSON frames
      }
    };
    ws.on('message', onMessage);
  });
}

function expectNoMessage(ws, predicate, waitMs = 250) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMessage);
      resolve();
    }, waitMs);
    const onMessage = (raw) => {
      try {
        const msg = JSON.parse(raw.toString());
        if (predicate(msg)) {
          clearTimeout(timer);
          ws.off('message', onMessage);
          reject(
            new Error(`Unexpected WebSocket message: ${JSON.stringify(msg)}`),
          );
        }
      } catch {
        // ignore
      }
    };
    ws.on('message', onMessage);
  });
}

describe('Opt-in peer /api/open-url relay and host_send_url WS notifications', () => {
  let testServer;
  let baseUrl;
  let wsUrl;
  let launchedUrls = [];
  let prevRoomSettings;
  let prevOfficeSecurity;
  let prevApprovedDevices;
  let prevKnownDevices;

  before(async () => {
    const state = stateStore.getState();
    prevRoomSettings = { ...state.roomSettings };
    prevOfficeSecurity = { ...state.officeSecurity };
    prevApprovedDevices = [...(state.approvedDevices || [])];
    prevKnownDevices = [...(state.knownDevices || [])];

    setOpenBrowserUrlOverride((url, { onComplete }) => {
      launchedUrls.push(url);
      onComplete?.(null);
    });

    testServer = http.createServer(app);
    const { server: indexServer } = require('../index');
    // Mount WS upgrade handler by reusing the server module's listener on an ephemeral port
    // or test HTTP directly on testServer and WS on indexServer.
    await new Promise((resolve) => testServer.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${testServer.address().port}`;
    await new Promise((resolve) => indexServer.listen(0, '127.0.0.1', resolve));
    wsUrl = `ws://127.0.0.1:${indexServer.address().port}`;
  });

  after(async () => {
    const { server: indexServer } = require('../index');
    setOpenBrowserUrlOverride(null);
    resetOpenUrlRateLimit();
    const state = stateStore.getState();
    state.roomSettings = prevRoomSettings;
    state.officeSecurity = prevOfficeSecurity;
    state.approvedDevices = prevApprovedDevices;
    state.knownDevices = prevKnownDevices;
    testServer.closeAllConnections?.();
    indexServer.closeAllConnections?.();
    await new Promise((resolve) => testServer.close(resolve));
    await new Promise((resolve) => indexServer.close(resolve));
  });

  beforeEach(() => {
    launchedUrls = [];
    resetOpenUrlRateLimit();
    const state = stateStore.getState();
    state.roomSettings.allowPeerOpenUrl = false;
    state.officeSecurity.enabled = false;
    state.officeSecurity.requireApproval = false;
    state.officeSecurity.pin = '7777';
    state.approvedDevices = [];
  });

  it('defaults allowPeerOpenUrl to false and rejects non-host /api/open-url with 403', async () => {
    const infoRes = await fetch(`${baseUrl}/api/info`);
    assert.equal(infoRes.status, 200);
    const info = await infoRes.json();
    assert.equal(info.roomSettings.allowPeerOpenUrl, false);

    const res = await fetch(`${baseUrl}/api/open-url`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-airbridge-simulated-peer': 'true',
      },
      body: JSON.stringify({ url: 'https://example.com/default-blocked' }),
    });
    assert.equal(res.status, 403);
    assert.equal(launchedUrls.length, 0);
  });

  it('permits authenticated peer when host enables allowPeerOpenUrl, emits host-only audit event, and enforces scheme & rate limits', async () => {
    const hostWs = new WebSocket(`${wsUrl}/?deviceId=host_audit_1`, {
      headers: { 'x-airbridge-host-token': BOOT_HOST_SECRET },
    });
    const peerWs = new WebSocket(`${wsUrl}/?deviceId=peer_open_1`, {
      headers: { 'x-airbridge-simulated-peer': 'true' },
    });

    try {
      await Promise.all([
        waitForMessage(hostWs, (m) => m.type === 'init'),
        waitForMessage(peerWs, (m) => m.type === 'init'),
      ]);

      // Host enables allowPeerOpenUrl via /api/office/room-settings
      const settingsPromise = waitForMessage(
        peerWs,
        (m) => m.type === 'room_settings_updated',
      );
      const toggleRes = await fetch(`${baseUrl}/api/office/room-settings`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ allowPeerOpenUrl: true }),
      });
      assert.equal(toggleRes.status, 200);
      const toggleBody = await toggleRes.json();
      assert.equal(toggleBody.roomSettings.allowPeerOpenUrl, true);
      const broadcastMsg = await settingsPromise;
      assert.equal(broadcastMsg.roomSettings.allowPeerOpenUrl, true);

      // Register known device name for audit toast
      const state = stateStore.getState();
      state.knownDevices = [
        ...(state.knownDevices || []).filter(
          (d) => d.deviceId !== 'peer_open_1' && d.id !== 'peer_open_1',
        ),
        {
          deviceId: 'peer_open_1',
          lastKnownName: 'Pixel 9 Pro',
          os: 'Android',
          lastSeenAt: Date.now(),
        },
      ];
      const peerDeviceToken = issueDeviceToken('peer_open_1');

      // Non-HTTP/HTTPS schemes return 400 and never invoke launcher
      for (const badUrl of [
        'javascript:alert(1)',
        'file:///etc/passwd',
        'ftp://example.com/file.txt',
      ]) {
        const badRes = await fetch(`${baseUrl}/api/open-url`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-simulated-peer': 'true',
            'x-airbridge-device-id': 'peer_open_1',
            'x-airbridge-device-token': peerDeviceToken,
          },
          body: JSON.stringify({ url: badUrl }),
        });
        assert.equal(badRes.status, 400);
      }
      assert.equal(launchedUrls.length, 0);

      // Authenticated peer opens valid HTTPS URL -> 200 + host-only peer_opened_url audit event
      const hostAuditPromise = waitForMessage(
        hostWs,
        (m) => m.type === 'peer_opened_url',
      );
      const peerNoAuditPromise = expectNoMessage(
        peerWs,
        (m) => m.type === 'peer_opened_url',
      );

      const openRes = await fetch(`${baseUrl}/api/open-url`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': 'true',
          'x-airbridge-device-id': 'peer_open_1',
          'x-airbridge-device-token': peerDeviceToken,
        },
        body: JSON.stringify({ url: 'https://example.com/from-phone' }),
      });
      assert.equal(openRes.status, 200);
      assert.deepEqual(launchedUrls, ['https://example.com/from-phone']);

      const auditEvent = await hostAuditPromise;
      assert.equal(auditEvent.url, 'https://example.com/from-phone');
      assert.equal(auditEvent.from, 'Pixel 9 Pro');
      await peerNoAuditPromise;

      // Per-peer rate limit: 4 more succeed (total 5), 6th returns 429
      for (let i = 0; i < 4; i++) {
        const r = await fetch(`${baseUrl}/api/open-url`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-simulated-peer': 'true',
            'x-airbridge-device-id': 'peer_open_1',
            'x-airbridge-device-token': peerDeviceToken,
          },
          body: JSON.stringify({ url: `https://example.com/page-${i}` }),
        });
        assert.equal(r.status, 200);
      }
      const rateLimitedRes = await fetch(`${baseUrl}/api/open-url`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': 'true',
          'x-airbridge-device-id': 'peer_open_1',
          'x-airbridge-device-token': peerDeviceToken,
        },
        body: JSON.stringify({ url: 'https://example.com/flood' }),
      });
      assert.equal(rateLimitedRes.status, 429);
      assert.equal(launchedUrls.length, 5);
    } finally {
      hostWs.terminate();
      peerWs.terminate();
    }
  });

  it('still enforces Office Mode PIN and device approval on /api/open-url when allowPeerOpenUrl is true', async () => {
    const state = stateStore.getState();
    state.roomSettings.allowPeerOpenUrl = true;
    state.officeSecurity.enabled = true;
    state.officeSecurity.pin = '7777';
    state.officeSecurity.requireApproval = true;
    state.approvedDevices = ['approved_peer_1'];

    // Unauthenticated (no PIN) -> 401
    const unauthRes = await fetch(`${baseUrl}/api/open-url`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-airbridge-simulated-peer': 'true',
        'x-airbridge-device-id': 'unapproved_peer_1',
      },
      body: JSON.stringify({ url: 'https://example.com/unauth' }),
    });
    assert.equal(unauthRes.status, 401);

    // Valid PIN but unapproved device -> 401 or 403
    const unapprovedRes = await fetch(`${baseUrl}/api/open-url`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-airbridge-simulated-peer': 'true',
        'x-airbridge-device-id': 'unapproved_peer_1',
        'x-airbridge-device-token': issueDeviceToken('unapproved_peer_1'),
        'x-airbridge-pin': '7777',
      },
      body: JSON.stringify({ url: 'https://example.com/unapproved' }),
    });
    assert.ok(
      unapprovedRes.status === 401 || unapprovedRes.status === 403,
      `expected 401 or 403 for unapproved peer, got ${unapprovedRes.status}`,
    );
    assert.equal(launchedUrls.length, 0);

    // Valid session + approved device -> 200
    const sessionToken = issueSession('127.0.0.1', 'approved_peer_1');
    setSessionApproval(
      'approved_peer_1',
      verifySessionToken(sessionToken).sessionId,
      true,
    );
    try {
      const approvedRes = await fetch(`${baseUrl}/api/open-url`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': 'true',
          'x-airbridge-device-id': 'approved_peer_1',
          'x-airbridge-device-token': issueDeviceToken('approved_peer_1'),
          Authorization: `Bearer ${sessionToken}`,
        },
        body: JSON.stringify({ url: 'https://example.com/approved' }),
      });
      assert.equal(approvedRes.status, 200);
      assert.deepEqual(launchedUrls, ['https://example.com/approved']);
    } finally {
      setSessionApproval('approved_peer_1', null, false);
    }
  });

  it('delivers host_send_url only from host to chosen targetDeviceId and rejects non-host or invalid schemes', async () => {
    const hostWs = new WebSocket(`${wsUrl}/?deviceId=host_ws_1`, {
      headers: { 'x-airbridge-host-token': BOOT_HOST_SECRET },
    });
    const targetPeerWs = new WebSocket(`${wsUrl}/?deviceId=phone_target_1`, {
      headers: { 'x-airbridge-simulated-peer': 'true' },
    });
    const otherPeerWs = new WebSocket(`${wsUrl}/?deviceId=phone_other_2`, {
      headers: { 'x-airbridge-simulated-peer': 'true' },
    });

    try {
      const [, targetInit] = await Promise.all([
        waitForMessage(hostWs, (m) => m.type === 'init'),
        waitForMessage(targetPeerWs, (m) => m.type === 'init'),
        waitForMessage(otherPeerWs, (m) => m.type === 'init'),
      ]);

      const targetDeviceId = targetInit.clientId;
      assert.ok(targetDeviceId && typeof targetDeviceId === 'string');

      // Host sends valid HTTPS link to target peer
      const targetNotifPromise = waitForMessage(
        targetPeerWs,
        (m) => m.type === 'host_url_notification',
      );
      const otherNoNotifPromise = expectNoMessage(
        otherPeerWs,
        (m) => m.type === 'host_url_notification',
      );
      hostWs.send(
        JSON.stringify({
          type: 'host_send_url',
          targetDeviceId,
          url: 'https://example.com/for-phone',
        }),
      );
      const notif = await targetNotifPromise;
      assert.equal(notif.url, 'https://example.com/for-phone');
      assert.ok(typeof notif.from === 'string' && notif.from.length > 0);
      await otherNoNotifPromise;

      // Non-host peer attempting host_send_url -> error toast, target receives nothing
      const peerErrPromise = waitForMessage(
        otherPeerWs,
        (m) => m.type === 'toast' && m.toastType === 'error',
      );
      const targetNoNotifFromPeer = expectNoMessage(
        targetPeerWs,
        (m) => m.type === 'host_url_notification',
      );
      otherPeerWs.send(
        JSON.stringify({
          type: 'host_send_url',
          targetDeviceId,
          url: 'https://example.com/unauthorized',
        }),
      );
      await peerErrPromise;
      await targetNoNotifFromPeer;

      // Host sending disallowed scheme -> error toast, target receives nothing
      const hostErrPromise = waitForMessage(
        hostWs,
        (m) => m.type === 'toast' && m.toastType === 'error',
      );
      const targetNoBadScheme = expectNoMessage(
        targetPeerWs,
        (m) => m.type === 'host_url_notification',
      );
      hostWs.send(
        JSON.stringify({
          type: 'host_send_url',
          targetDeviceId,
          url: 'javascript:alert(1)',
        }),
      );
      await hostErrPromise;
      await targetNoBadScheme;
    } finally {
      hostWs.terminate();
      targetPeerWs.terminate();
      otherPeerWs.terminate();
    }
  });
});
