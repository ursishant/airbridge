'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-download-lease-test-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const { server, stateStore } = require('../index');
const { issueDeviceToken } = require('../security');

let baseUrl = '';

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

describe('Renewable download lease tokens for quota-limited shares', () => {
  before(async () => {
    await new Promise((resolve) => {
      if (server.listening) return resolve();
      server.listen(0, '127.0.0.1', resolve);
    });
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    try {
      await stateStore?.writeQueue;
    } catch {}
    await new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
    try {
      fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
    } catch {}
  });

  it('resumes a maxDownloads: 1 share after a pause exceeding 5 minutes when X-Content-SHA256 matches', async () => {
    const filename = 'quota-lease-resume.bin';
    const filePath = path.join(process.env.AIRBRIDGE_UPLOADS_DIR, filename);
    const payload = crypto.randomBytes(64 * 1024);
    const expectedSha = sha256Hex(payload);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, payload);

    const peerId = 'dev_lease_peer_1';
    const peerToken = issueDeviceToken(peerId);
    const otherPeerId = 'dev_lease_peer_2';
    const otherPeerToken = issueDeviceToken(otherPeerId);

    stateStore.setTargetedFile(filename, {
      recipientIds: [peerId, otherPeerId],
      maxDownloads: 1,
      downloadCount: 0,
    });

    const peerHeaders = {
      'x-airbridge-simulated-peer': '1',
      'x-airbridge-device-id': peerId,
      'x-airbridge-device-token': peerToken,
    };

    // 1. Initial range request consumes 1 credit and issues a renewable lease token
    const firstRes = await fetch(
      `${baseUrl}/api/files-ranged/${encodeURIComponent(filename)}`,
      {
        headers: {
          ...peerHeaders,
          Range: 'bytes=0-32767',
          'X-Request-Content-SHA256': '1',
        },
      },
    );
    assert.equal(firstRes.status, 206);
    assert.equal(firstRes.headers.get('x-content-sha256'), expectedSha);
    const leaseToken = firstRes.headers.get('x-airbridge-download-lease');
    assert.ok(leaseToken, 'Expected X-AirBridge-Download-Lease header');
    const firstChunk = Buffer.from(await firstRes.arrayBuffer());
    assert.equal(firstChunk.length, 32768);
    assert.equal(stateStore.getTargetedFile(filename).downloadCount, 1);

    // 2. Simulate a pause exceeding the 5-minute DOWNLOAD_GRANT_TTL_MS (advance Date.now by 10 minutes)
    const realDateNow = Date.now;
    const simulatedNow = realDateNow() + 10 * 60 * 1000;
    Date.now = () => simulatedNow;
    try {
      // Without the lease token, quota is exhausted -> HTTP 403
      const withoutLease = await fetch(
        `${baseUrl}/api/files-ranged/${encodeURIComponent(filename)}`,
        {
          headers: {
            ...peerHeaders,
            Range: 'bytes=32768-65535',
          },
        },
      );
      assert.equal(withoutLease.status, 403);

      // Different device presenting the lease token -> HTTP 403
      const wrongPeer = await fetch(
        `${baseUrl}/api/files-ranged/${encodeURIComponent(filename)}`,
        {
          headers: {
            'x-airbridge-simulated-peer': '1',
            'x-airbridge-device-id': otherPeerId,
            'x-airbridge-device-token': otherPeerToken,
            'X-AirBridge-Download-Lease': leaseToken,
            Range: 'bytes=32768-65535',
          },
        },
      );
      assert.equal(wrongPeer.status, 403);

      // Original device HEAD probe with lease succeeds and returns matching X-Content-SHA256
      const headRes = await fetch(
        `${baseUrl}/api/files-ranged/${encodeURIComponent(filename)}`,
        {
          method: 'HEAD',
          headers: {
            ...peerHeaders,
            'X-AirBridge-Download-Lease': leaseToken,
          },
        },
      );
      assert.equal(headRes.status, 200);
      assert.equal(headRes.headers.get('x-content-sha256'), expectedSha);
      assert.equal(
        headRes.headers.get('x-airbridge-download-lease'),
        leaseToken,
      );

      // Original device resumed range GET with lease succeeds without HTTP 403
      const secondRes = await fetch(
        `${baseUrl}/api/files-ranged/${encodeURIComponent(filename)}`,
        {
          headers: {
            ...peerHeaders,
            'X-AirBridge-Download-Lease': leaseToken,
            'X-Request-Content-SHA256': '1',
            Range: 'bytes=32768-65535',
          },
        },
      );
      assert.equal(secondRes.status, 206);
      assert.equal(secondRes.headers.get('x-content-sha256'), expectedSha);
      const secondChunk = Buffer.from(await secondRes.arrayBuffer());
      assert.equal(secondChunk.length, 32768);
      assert.equal(
        sha256Hex(Buffer.concat([firstChunk, secondChunk])),
        expectedSha,
      );
      assert.equal(stateStore.getTargetedFile(filename).downloadCount, 1);

      // 3. Mutate the file on disk (changing X-Content-SHA256) -> lease must be rejected
      const mutatedPayload = crypto.randomBytes(64 * 1024);
      fs.writeFileSync(filePath, mutatedPayload);
      const futureTime = new Date(Date.now() + 5000);
      fs.utimesSync(filePath, futureTime, futureTime);

      const staleRes = await fetch(
        `${baseUrl}/api/files-ranged/${encodeURIComponent(filename)}`,
        {
          headers: {
            ...peerHeaders,
            'X-AirBridge-Download-Lease': leaseToken,
            'X-Request-Content-SHA256': '1',
            Range: 'bytes=32768-65535',
          },
        },
      );
      assert.equal(staleRes.status, 403);
    } finally {
      Date.now = realDateNow;
    }
  });
});
