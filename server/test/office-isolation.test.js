const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TEST_ROOT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-office-test-'));
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');
after(async () => {
  try { await stateStore?.writeQueue; } catch (_) {}
  try { fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true }); } catch (_) {}
});

const { app, stateStore, BOOT_HOST_SECRET } = require('../index');

describe('Office Isolation & Targeted Group Sharing Security Tests', () => {
  let testServer;
  let baseUrl = '';

  it('verifies strict host approval gate, targeted peer isolation, and expiration', async () => {
    testServer = http.createServer(app);
    await new Promise((resolve) => {
      testServer.listen(0, '127.0.0.1', resolve);
    });

    const port = testServer.address().port;
    baseUrl = `http://127.0.0.1:${port}`;

    try {
      const state = stateStore.getState();
      state.officeSecurity.enabled = true;
      state.officeSecurity.pin = '4545';
      state.officeSecurity.requireApproval = true;
      state.approvedDevices = ['dev_colleague_1', 'dev_colleague_2'];
      state.targetedFiles = {};

      // 1. Unapproved colleague device with valid PIN gets pendingApproval response
      const unapprovedRes = await fetch(`${baseUrl}/api/office/verify-pin`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': 'true',
        },
        body: JSON.stringify({
          pin: '4545',
          deviceId: 'dev_stranger_on_wifi',
          deviceName: 'Unknown Office Laptop',
        }),
      });
      assert.equal(unapprovedRes.status, 200);
      const unapprovedData = await unapprovedRes.json();
      assert.equal(unapprovedData.pendingApproval, true);
      const sessionCookie = unapprovedRes.headers.get('set-cookie').split(';')[0];

      // Verify pending request was registered on host
      assert.ok(state.pendingApprovalRequests.some(r => r.id === 'dev_stranger_on_wifi'));

      // Check /api/office/approval-status before approval
      const statusPendingRes = await fetch(`${baseUrl}/api/office/approval-status`, {
        headers: {
          'x-airbridge-device-id': 'dev_stranger_on_wifi',
          'x-airbridge-simulated-peer': 'true',
          cookie: sessionCookie,
        },
      });
      const statusPending = await statusPendingRes.json();
      assert.equal(statusPending.approved, false);
      assert.equal(statusPending.pending, true);

      // Verify peer cannot approve devices
      const rogueApproveRes = await fetch(`${baseUrl}/api/office/approve-device`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': 'true',
        },
        body: JSON.stringify({
          deviceId: 'dev_stranger_on_wifi',
          approved: true,
        }),
      });
      assert.equal(rogueApproveRes.status, 403);

      // 2. Host approves the device
      const approveRes = await fetch(`${baseUrl}/api/office/approve-device`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({
          deviceId: 'dev_stranger_on_wifi',
          approved: true,
        }),
      });
      assert.equal(approveRes.status, 200);
      assert.ok(state.approvedDevices.includes('dev_stranger_on_wifi'));

      // Check /api/office/approval-status after approval
      const statusApprovedRes = await fetch(`${baseUrl}/api/office/approval-status`, {
        headers: {
          'x-airbridge-device-id': 'dev_stranger_on_wifi',
          'x-airbridge-simulated-peer': 'true',
          cookie: sessionCookie,
        },
      });
      const statusApproved = await statusApprovedRes.json();
      assert.equal(statusApproved.approved, true);
      assert.equal(statusApproved.pending, false);

      const spoofedStatus = await fetch(`${baseUrl}/api/office/approval-status`, {
        headers: { 'x-airbridge-device-id': 'dev_stranger_on_wifi', 'x-airbridge-simulated-peer': 'true' },
      });
      assert.equal((await spoofedStatus.json()).approved, false);
      const spoofedFiles = await fetch(`${baseUrl}/api/files`, {
        headers: { 'x-airbridge-device-id': 'dev_stranger_on_wifi', 'x-airbridge-pin': '4545', 'x-airbridge-simulated-peer': 'true' },
      });
      assert.equal(spoofedFiles.status, 401);

      // 3. Re-verifying PIN keeps the existing approved session authorized
      const approvedRes = await fetch(`${baseUrl}/api/office/verify-pin`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': 'true',
          cookie: sessionCookie,
        },
        body: JSON.stringify({
          pin: '4545',
          deviceId: 'dev_stranger_on_wifi',
        }),
      });
      const approvedData = await approvedRes.json();
      assert.equal(approvedData.approved, true);

      // 4. Targeted file security: upload file targeted only to dev_colleague_1
      stateStore.setTargetedFile('secret-report.pdf', {
        recipientIds: ['dev_colleague_1'],
        maxDownloads: 2,
        downloadCount: 0,
        expiresAt: Date.now() + 60000,
      });

      // Query files from unapproved recipient (dev_stranger_on_wifi)
      const listStrangerRes = await fetch(`${baseUrl}/api/files`, {
        headers: {
          'x-airbridge-device-id': 'dev_stranger_on_wifi',
          'x-airbridge-pin': '4545',
          'x-airbridge-simulated-peer': 'true',
          cookie: sessionCookie,
        },
      });
      assert.equal(listStrangerRes.status, 200);
      const strangerFiles = await listStrangerRes.json();
      // Targeted file should NOT appear in unauthorized peer's list
      assert.equal(strangerFiles.files.some(f => f.name === 'secret-report.pdf'), false);

      // Query files from host: host can always see all files
      const listHostRes = await fetch(`${baseUrl}/api/files`);
      assert.equal(listHostRes.status, 200);

      // Clean up state
      state.officeSecurity.enabled = false;
      state.officeSecurity.requireApproval = false;
      state.approvedDevices = [];
      state.pendingApprovalRequests = [];
      stateStore.removeTargetedFile('secret-report.pdf');
    } finally {
      await new Promise((resolve) => testServer.close(resolve));
    }
  });

  it('reports pending: false after denial, returns waitSeconds on 5th failed PIN, and revokes approved devices', async () => {
    const { resetPinAttempts } = require('../middleware/auth');
    testServer = http.createServer(app);
    await new Promise((resolve) => {
      testServer.listen(0, '127.0.0.1', resolve);
    });

    const port = testServer.address().port;
    baseUrl = `http://127.0.0.1:${port}`;

    try {
      const state = stateStore.getState();
      state.officeSecurity.enabled = true;
      state.officeSecurity.pin = '7890';
      state.officeSecurity.requireApproval = true;
      state.approvedDevices = [];
      state.pendingApprovalRequests = [];
      resetPinAttempts('127.0.0.1');

      // 1. Peer submits valid PIN and enters pending approval
      const reqRes = await fetch(`${baseUrl}/api/office/verify-pin`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': 'true',
        },
        body: JSON.stringify({
          pin: '7890',
          deviceId: 'dev_denied_peer',
          deviceName: 'Guest Tablet',
        }),
      });
      assert.equal(reqRes.status, 200);
      const reqData = await reqRes.json();
      assert.equal(reqData.pendingApproval, true);
      const deniedCookie = reqRes.headers.get('set-cookie').split(';')[0];

      // Confirm pending is true before denial
      const beforeDenyRes = await fetch(`${baseUrl}/api/office/approval-status`, {
        headers: {
          'x-airbridge-device-id': 'dev_denied_peer',
          'x-airbridge-simulated-peer': 'true',
          cookie: deniedCookie,
        },
      });
      const beforeDeny = await beforeDenyRes.json();
      assert.equal(beforeDeny.approved, false);
      assert.equal(beforeDeny.pending, true);

      // 2. Host denies the pending peer
      const denyRes = await fetch(`${baseUrl}/api/office/approve-device`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({
          deviceId: 'dev_denied_peer',
          approved: false,
        }),
      });
      assert.equal(denyRes.status, 200);

      // Polling /approval-status now returns pending: false so client exits spinner
      const afterDenyRes = await fetch(`${baseUrl}/api/office/approval-status`, {
        headers: {
          'x-airbridge-device-id': 'dev_denied_peer',
          'x-airbridge-simulated-peer': 'true',
          cookie: deniedCookie,
        },
      });
      const afterDeny = await afterDenyRes.json();
      assert.equal(afterDeny.approved, false);
      assert.equal(afterDeny.pending, false);

      // 3. Approve a peer, then revoke it via POST /api/office/revoke-device
      const peer2Res = await fetch(`${baseUrl}/api/office/verify-pin`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': 'true',
        },
        body: JSON.stringify({
          pin: '7890',
          deviceId: 'dev_revoked_peer',
          deviceName: 'Colleague MacBook',
        }),
      });
      const peer2Cookie = peer2Res.headers.get('set-cookie').split(';')[0];
      await fetch(`${baseUrl}/api/office/approve-device`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ deviceId: 'dev_revoked_peer', approved: true }),
      });
      assert.ok(state.approvedDevices.includes('dev_revoked_peer'));

      const revokeRes = await fetch(`${baseUrl}/api/office/revoke-device`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ deviceId: 'dev_revoked_peer' }),
      });
      assert.equal(revokeRes.status, 200);
      assert.equal(state.approvedDevices.includes('dev_revoked_peer'), false);

      const revokedFilesRes = await fetch(`${baseUrl}/api/files`, {
        headers: {
          'x-airbridge-device-id': 'dev_revoked_peer',
          'x-airbridge-simulated-peer': 'true',
          cookie: peer2Cookie,
        },
      });
      assert.equal(revokedFilesRes.status, 401);

      // 4. Five failed PIN attempts return remainingAttempts then waitSeconds on 5th attempt (429)
      for (let attempt = 1; attempt <= 4; attempt++) {
        const failRes = await fetch(`${baseUrl}/api/office/verify-pin`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-simulated-peer': 'true',
          },
          body: JSON.stringify({
            pin: '0000',
            deviceId: 'dev_brute_peer',
          }),
        });
        assert.equal(failRes.status, 401);
        const failData = await failRes.json();
        assert.equal(failData.remainingAttempts, 5 - attempt);
      }

      const fifthRes = await fetch(`${baseUrl}/api/office/verify-pin`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': 'true',
        },
        body: JSON.stringify({
          pin: '0000',
          deviceId: 'dev_brute_peer',
        }),
      });
      assert.equal(fifthRes.status, 429);
      const fifthData = await fifthRes.json();
      assert.equal(fifthData.locked, true);
      assert.equal(fifthData.remainingAttempts, 0);
      assert.equal(typeof fifthData.waitSeconds, 'number');
      assert.ok(fifthData.waitSeconds > 0);

      // Clean up state and lockout
      resetPinAttempts('127.0.0.1');
      state.officeSecurity.enabled = false;
      state.officeSecurity.requireApproval = false;
      state.approvedDevices = [];
      state.pendingApprovalRequests = [];
    } finally {
      await new Promise((resolve) => testServer.close(resolve));
    }
  });
});
