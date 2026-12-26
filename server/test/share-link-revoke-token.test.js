'use strict';

const { describe, it, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-share-revoke-token-test-'),
);
const UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_UPLOADS_DIR = UPLOADS_DIR;
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const { app, stateStore, BOOT_HOST_SECRET } = require('../index');
const { clearShareLinks, getShareLinkById } = require('../security/shareLinks');
const { resetShareLinkRateLimiters } = require('../routes/shareLinks');
const { resetPinAttempts } = require('../security/deviceRegistry');
const {
  getSecurityEvents,
  clearSecurityEvents,
} = require('../middleware/auth');

after(async () => {
  try {
    clearShareLinks();
  } catch {}
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

describe('Share Link Revoke Tokens (X-AirBridge-Revoke-Token)', () => {
  let server;

  beforeEach(() => {
    clearShareLinks();
    resetShareLinkRateLimiters();
    clearSecurityEvents();
    resetPinAttempts('127.0.0.1');
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
    const state = stateStore.getState();
    state.officeSecurity.enabled = true;
    state.officeSecurity.pin = '4321';
    state.officeSecurity.requireApproval = false;
    state.roomSettings.allowUploads = true;
    state.roomSettings.requireReceiveReview = false;
    state.targetedFiles = {};
    stateStore.targetedFiles.clear();
  });

  async function withServer(fn) {
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    try {
      await fn(baseUrl);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }

  it('returns revokeToken once on POST /api/share-links, stores only SHA-256 hash, and never leaks it on GET', async () => {
    await withServer(async (baseUrl) => {
      fs.writeFileSync(path.join(UPLOADS_DIR, 'report.txt'), 'quarterly');

      const createRes = await fetch(`${baseUrl}/api/share-links`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ path: 'report.txt', expiresIn: '1h' }),
      });
      assert.equal(createRes.status, 201);
      const created = await createRes.json();
      assert.ok(typeof created.id === 'string' && created.id.length > 0);
      assert.ok(
        typeof created.revokeToken === 'string' &&
          created.revokeToken.length >= 32,
      );

      // Stored record must only hold SHA-256 Buffer, never plaintext revokeToken
      const stored = getShareLinkById(created.id);
      assert.ok(stored);
      assert.equal(
        Object.prototype.hasOwnProperty.call(stored, 'revokeToken'),
        false,
      );
      assert.ok(Buffer.isBuffer(stored.revokeTokenHash));
      assert.equal(stored.revokeTokenHash.length, 32);

      // GET /api/share-links must never return revokeToken or revokeTokenHash
      const listRes = await fetch(`${baseUrl}/api/share-links`, {
        headers: { 'x-airbridge-host-token': BOOT_HOST_SECRET },
      });
      assert.equal(listRes.status, 200);
      const listed = await listRes.json();
      assert.equal(listed.links.length, 1);
      assert.equal(listed.links[0].revokeToken, undefined);
      assert.equal(listed.links[0].revokeTokenHash, undefined);

      // GET /api/share-links/:id must never return revokeToken or revokeTokenHash
      const getRes = await fetch(`${baseUrl}/api/share-links/${created.id}`, {
        headers: { 'x-airbridge-host-token': BOOT_HOST_SECRET },
      });
      assert.equal(getRes.status, 200);
      const inspected = await getRes.json();
      assert.equal(inspected.revokeToken, undefined);
      assert.equal(inspected.revokeTokenHash, undefined);
    });
  });

  it('allows a remote non-host peer without deviceId to revoke its link using X-AirBridge-Revoke-Token', async () => {
    await withServer(async (baseUrl) => {
      fs.writeFileSync(path.join(UPLOADS_DIR, 'secret.pdf'), 'top-secret');

      // Remote peer creates share link using only X-AirBridge-Pin (no signed device identity)
      const createRes = await fetch(`${baseUrl}/api/share-links`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': 'true',
          'X-AirBridge-Pin': '4321',
        },
        body: JSON.stringify({ path: 'secret.pdf', expiresIn: '1h' }),
      });
      assert.equal(createRes.status, 201);
      const created = await createRes.json();
      assert.ok(created.id);
      assert.ok(created.revokeToken);

      // Without revoke token, non-host peer without deviceId gets 403
      const noTokenRes = await fetch(
        `${baseUrl}/api/share-links/${created.id}`,
        {
          method: 'DELETE',
          headers: {
            'x-airbridge-simulated-peer': 'true',
            'X-AirBridge-Pin': '4321',
          },
        },
      );
      assert.equal(noTokenRes.status, 403);

      // With valid X-AirBridge-Revoke-Token, non-host peer revokes link with HTTP 200
      const revokeRes = await fetch(
        `${baseUrl}/api/share-links/${created.id}`,
        {
          method: 'DELETE',
          headers: {
            'x-airbridge-simulated-peer': 'true',
            'X-AirBridge-Pin': '4321',
            'X-AirBridge-Revoke-Token': created.revokeToken,
          },
        },
      );
      assert.equal(revokeRes.status, 200);
      const revokedBody = await revokeRes.json();
      assert.deepEqual(revokedBody, { success: true, id: created.id });

      // Public link meta now reports 410 revoked
      const metaRes = await fetch(
        `${baseUrl}/api/share/${encodeURIComponent(created.token)}/meta`,
      );
      assert.equal(metaRes.status, 410);
      const meta = await metaRes.json();
      assert.equal(meta.status, 'revoked');
    });
  });

  it('rejects invalid or mismatched X-AirBridge-Revoke-Token with HTTP 403 and records a security event', async () => {
    await withServer(async (baseUrl) => {
      fs.writeFileSync(path.join(UPLOADS_DIR, 'a.txt'), 'aaa');
      fs.writeFileSync(path.join(UPLOADS_DIR, 'b.txt'), 'bbb');

      const createA = await fetch(`${baseUrl}/api/share-links`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': 'true',
          'X-AirBridge-Pin': '4321',
        },
        body: JSON.stringify({ path: 'a.txt' }),
      });
      const linkA = await createA.json();

      const createB = await fetch(`${baseUrl}/api/share-links`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': 'true',
          'X-AirBridge-Pin': '4321',
        },
        body: JSON.stringify({ path: 'b.txt' }),
      });
      const linkB = await createB.json();

      clearSecurityEvents();

      // Mismatched token (linkB's token used against linkA)
      const mismatchRes = await fetch(
        `${baseUrl}/api/share-links/${linkA.id}`,
        {
          method: 'DELETE',
          headers: {
            'x-airbridge-simulated-peer': 'true',
            'X-AirBridge-Pin': '4321',
            'X-AirBridge-Revoke-Token': linkB.revokeToken,
          },
        },
      );
      assert.equal(mismatchRes.status, 403);

      // Completely forged token
      const forgedRes = await fetch(`${baseUrl}/api/share-links/${linkA.id}`, {
        method: 'DELETE',
        headers: {
          'x-airbridge-simulated-peer': 'true',
          'X-AirBridge-Pin': '4321',
          'X-AirBridge-Revoke-Token': 'not-a-valid-token',
        },
      });
      assert.equal(forgedRes.status, 403);

      const events = getSecurityEvents().filter(
        (ev) => ev.type === 'share_link_revoke_token_invalid',
      );
      assert.equal(events.length, 2);
      assert.match(events[0].detail, new RegExp(linkA.id));

      // Link A is still active and host can still revoke without a revoke token
      const hostRevoke = await fetch(`${baseUrl}/api/share-links/${linkA.id}`, {
        method: 'DELETE',
        headers: {
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
      });
      assert.equal(hostRevoke.status, 200);
    });
  });
});
