const { describe, it, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TEST_ROOT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-share-links-test-'));
const UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_UPLOADS_DIR = UPLOADS_DIR;
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const { app, server: mainServer, stateStore, BOOT_HOST_SECRET } = require('../index');
const { WebSocket } = require('ws');
const {
  clearShareLinks,
  getShareLinkById,
  normalizeCanonicalRelPath,
  MAX_SSE_PER_IP,
} = require('../security/shareLinks');
const { resetPinAttempts } = require('../security/deviceRegistry');
const { issueDownloadToken } = require('../security/session');
const { issueDeviceToken } = require('../middleware/auth');

after(async () => {
  try { await stateStore?.writeQueue; } catch (_) {}
  try { fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true }); } catch (_) {}
});

describe('Scoped Share-via-Link Tokens & Minimal Download API', () => {
  let server;
  let baseUrl = '';

  beforeEach(() => {
    clearShareLinks();
    resetPinAttempts('127.0.0.1');
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
    const state = stateStore.getState();
    state.officeSecurity.enabled = true;
    state.officeSecurity.pin = '7788';
    state.officeSecurity.requireApproval = false;
    state.targetedFiles = {};
  });

  async function withServer(fn) {
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
    try {
      await fn(baseUrl);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }

  it('creates, lists, downloads a scoped file without minting an office_user session, and blocks room routes', async () => {
    await withServer(async (url) => {
      const sampleContent = 'AirBridge Q4 Roadmap confidential single-file share';
      fs.writeFileSync(path.join(UPLOADS_DIR, 'Q4-Roadmap.pdf'), sampleContent);
      fs.writeFileSync(path.join(UPLOADS_DIR, 'Other-Secret.txt'), 'Do not expose');

      // Unauthenticated peer cannot create or list share links
      const unauthCreate = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': 'true',
        },
        body: JSON.stringify({ path: 'Q4-Roadmap.pdf' }),
      });
      assert.equal(unauthCreate.status, 401);

      const unauthList = await fetch(`${url}/api/share-links`, {
        headers: { 'x-airbridge-simulated-peer': 'true' },
      });
      assert.equal(unauthList.status, 401);

      // Host creates a scoped share link
      const createRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({
          path: 'Q4-Roadmap.pdf',
          expiresIn: '1h',
          requirePin: false,
          singleUse: false,
        }),
      });
      assert.equal(createRes.status, 201);
      const created = await createRes.json();
      assert.ok(created.id);
      assert.ok(created.token);
      assert.equal(created.sharePath, `/s/${created.token}`);
      assert.equal(created.name, 'Q4-Roadmap.pdf');
      assert.equal(created.isDirectory, false);
      assert.equal(created.requirePin, false);

      // List active share links as host
      const listRes = await fetch(`${url}/api/share-links?path=Q4-Roadmap.pdf`, {
        headers: { 'x-airbridge-host-token': BOOT_HOST_SECRET },
      });
      assert.equal(listRes.status, 200);
      const listed = await listRes.json();
      assert.equal(listed.links.length, 1);
      assert.equal(listed.links[0].id, created.id);

      // Guest (simulated unauthenticated peer) fetches metadata
      const metaRes = await fetch(`${url}/api/share/${encodeURIComponent(created.token)}/meta`, {
        headers: { 'x-airbridge-simulated-peer': 'true' },
      });
      assert.equal(metaRes.status, 200);
      assert.equal(metaRes.headers.get('set-cookie'), null);
      const meta = await metaRes.json();
      assert.equal(meta.name, 'Q4-Roadmap.pdf');
      assert.equal(meta.size, Buffer.byteLength(sampleContent));
      assert.equal(meta.isDirectory, false);
      assert.equal(meta.requirePin, false);
      assert.equal(meta.verified, true);
      assert.equal(meta.path, undefined);

      // Guest downloads the shared file
      const dlRes = await fetch(`${url}/api/share/${encodeURIComponent(created.token)}/download`, {
        headers: { 'x-airbridge-simulated-peer': 'true' },
      });
      assert.equal(dlRes.status, 200);
      const setCookie = dlRes.headers.get('set-cookie') || '';
      assert.ok(!setCookie.includes('airbridge_session'), 'Share link must never mint airbridge_session cookie');
      assert.equal(await dlRes.text(), sampleContent);

      // Guest still cannot access room endpoints
      for (const route of ['/api/files', '/api/chat', '/api/clipboard']) {
        const roomRes = await fetch(`${url}${route}`, {
          headers: { 'x-airbridge-simulated-peer': 'true' },
        });
        assert.equal(roomRes.status, 401, `Expected 401 on ${route} for unauthenticated guest`);
      }

      // Tampered token signature is rejected with 404
      const tamperedToken = `${created.id}.tamperedSignature00`;
      const tamperedRes = await fetch(`${url}/api/share/${encodeURIComponent(tamperedToken)}/meta`, {
        headers: { 'x-airbridge-simulated-peer': 'true' },
      });
      assert.equal(tamperedRes.status, 404);
    });
  });

  it('streams a shared folder as a ZIP archive without exposing sibling vault files', async () => {
    await withServer(async (url) => {
      const folderDir = path.join(UPLOADS_DIR, 'Design-Assets');
      fs.mkdirSync(folderDir, { recursive: true });
      fs.writeFileSync(path.join(folderDir, 'logo.txt'), 'logo-svg-data');
      fs.writeFileSync(path.join(folderDir, 'tokens.json'), '{"color":"blue"}');
      fs.writeFileSync(path.join(UPLOADS_DIR, 'Private-Sibling.txt'), 'SECRET_SIBLING_CONTENT');

      const createRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ path: 'Design-Assets', expiresIn: '15m' }),
      });
      assert.equal(createRes.status, 201);
      const created = await createRes.json();
      assert.equal(created.isDirectory, true);
      assert.equal(created.fileCount, 2);

      const dlRes = await fetch(`${url}/api/share/${encodeURIComponent(created.token)}/download`, {
        headers: { 'x-airbridge-simulated-peer': 'true' },
      });
      assert.equal(dlRes.status, 200);
      assert.equal(dlRes.headers.get('content-type'), 'application/zip');
      const buf = Buffer.from(await dlRes.arrayBuffer());
      // ZIP local file header magic PK\x03\x04
      assert.equal(buf[0], 0x50);
      assert.equal(buf[1], 0x4b);
      const rawStr = buf.toString('latin1');
      assert.ok(rawStr.includes('Design-Assets/logo.txt'));
      assert.ok(rawStr.includes('Design-Assets/tokens.json'));
      assert.ok(!rawStr.includes('Private-Sibling.txt'));
    });
  });

  it('enforces 4-digit PIN protection, rejects dlToken bypass, and triggers per-IP lockout after 5 wrong attempts', async () => {
    await withServer(async (url) => {
      fs.writeFileSync(path.join(UPLOADS_DIR, 'Pin-Protected.txt'), 'pin-secret-body');

      const createRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({
          path: 'Pin-Protected.txt',
          expiresIn: '1h',
          requirePin: true,
          pin: '4829',
        }),
      });
      assert.equal(createRes.status, 201);
      const created = await createRes.json();
      assert.equal(created.requirePin, true);
      assert.equal(created.pin, '4829');

      // Download without PIN verification returns 401
      const blockedRes = await fetch(`${url}/api/share/${encodeURIComponent(created.token)}/download`, {
        headers: { 'x-airbridge-simulated-peer': 'true' },
      });
      assert.equal(blockedRes.status, 401);

      // Room-wide dlToken must NOT bypass share link PIN
      const roomDlToken = issueDownloadToken('127.0.0.1', 'dev_test', true);
      const dlTokenAttempt = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/download?dlToken=${encodeURIComponent(roomDlToken)}`,
        { headers: { 'x-airbridge-simulated-peer': 'true' } }
      );
      assert.equal(dlTokenAttempt.status, 401);

      // 4 wrong PIN attempts return 401 with decreasing remainingAttempts
      for (let i = 1; i <= 4; i++) {
        const wrongRes = await fetch(`${url}/api/share/${encodeURIComponent(created.token)}/verify`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-simulated-peer': 'true',
          },
          body: JSON.stringify({ pin: '0000' }),
        });
        assert.equal(wrongRes.status, 401);
        const body = await wrongRes.json();
        assert.equal(body.verified, false);
        assert.equal(body.remainingAttempts, 5 - i);
      }

      // 5th wrong attempt triggers 429 IP lockout
      const fifthRes = await fetch(`${url}/api/share/${encodeURIComponent(created.token)}/verify`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': 'true',
        },
        body: JSON.stringify({ pin: '0000' }),
      });
      assert.equal(fifthRes.status, 429);
      const fifthBody = await fifthRes.json();
      assert.equal(fifthBody.locked, true);

      // Even correct PIN is blocked while locked
      const lockedRes = await fetch(`${url}/api/share/${encodeURIComponent(created.token)}/verify`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': 'true',
        },
        body: JSON.stringify({ pin: '4829' }),
      });
      assert.equal(lockedRes.status, 429);

      // Reset lockout and verify with correct PIN
      resetPinAttempts('127.0.0.1');
      const okVerify = await fetch(`${url}/api/share/${encodeURIComponent(created.token)}/verify`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': 'true',
        },
        body: JSON.stringify({ pin: '4829' }),
      });
      assert.equal(okVerify.status, 200);
      const verifyData = await okVerify.json();
      assert.equal(verifyData.verified, true);
      assert.ok(verifyData.accessToken);
      const verifyCookie = okVerify.headers.get('set-cookie') || '';
      assert.ok(!verifyCookie.includes('airbridge_session'), 'PIN verify must never mint office_user session cookie');

      // Download with scoped access token succeeds
      const okDl = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/download?access=${encodeURIComponent(verifyData.accessToken)}`,
        { headers: { 'x-airbridge-simulated-peer': 'true' } }
      );
      assert.equal(okDl.status, 200);
      assert.equal(await okDl.text(), 'pin-secret-body');
    });
  });

  it('groups parallel HTTP Range requests into one single-use download lease and blocks subsequent downloads', async () => {
    await withServer(async (url) => {
      const payload = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
      fs.writeFileSync(path.join(UPLOADS_DIR, 'OneTime.bin'), payload);

      const createRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({
          path: 'OneTime.bin',
          expiresIn: '1h',
          singleUse: true,
        }),
      });
      assert.equal(createRes.status, 201);
      const created = await createRes.json();

      // HEAD probe must not consume quota
      const headRes = await fetch(`${url}/api/share/${encodeURIComponent(created.token)}/download`, {
        method: 'HEAD',
        headers: { 'x-airbridge-simulated-peer': 'true' },
      });
      assert.equal(headRes.status, 200);

      // Parallel non-overlapping Range requests count as 1 logical download
      const r1 = await fetch(`${url}/api/share/${encodeURIComponent(created.token)}/download`, {
        headers: {
          'x-airbridge-simulated-peer': 'true',
          Range: 'bytes=0-9',
        },
      });
      assert.equal(r1.status, 206);
      assert.equal(await r1.text(), '0123456789');

      const r2 = await fetch(`${url}/api/share/${encodeURIComponent(created.token)}/download`, {
        headers: {
          'x-airbridge-simulated-peer': 'true',
          Range: 'bytes=10-35',
        },
      });
      assert.equal(r2.status, 206);
      assert.equal(await r2.text(), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ');

      // Overlapping re-download or full download is rejected with 410 Gone
      const r3 = await fetch(`${url}/api/share/${encodeURIComponent(created.token)}/download`, {
        headers: {
          'x-airbridge-simulated-peer': 'true',
          Range: 'bytes=0-9',
        },
      });
      assert.equal(r3.status, 410);

      const fullRetry = await fetch(`${url}/api/share/${encodeURIComponent(created.token)}/download`, {
        headers: { 'x-airbridge-simulated-peer': 'true' },
      });
      assert.equal(fullRetry.status, 410);
    });
  });

  it('blocks access immediately on revocation, expiry, and vault file deletion/move', async () => {
    await withServer(async (url) => {
      fs.writeFileSync(path.join(UPLOADS_DIR, 'RevokeMe.txt'), 'revoke-test');
      fs.writeFileSync(path.join(UPLOADS_DIR, 'ExpireMe.txt'), 'expire-test');
      fs.writeFileSync(path.join(UPLOADS_DIR, 'DeleteMe.txt'), 'delete-test');
      fs.writeFileSync(path.join(UPLOADS_DIR, 'MoveMe.txt'), 'move-test');

      // 1. Revocation
      const revCreate = await (await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-airbridge-host-token': BOOT_HOST_SECRET },
        body: JSON.stringify({ path: 'RevokeMe.txt' }),
      })).json();

      const delLinkRes = await fetch(`${url}/api/share-links/${encodeURIComponent(revCreate.id)}`, {
        method: 'DELETE',
        headers: { 'x-airbridge-host-token': BOOT_HOST_SECRET },
      });
      assert.equal(delLinkRes.status, 200);

      const revMeta = await fetch(`${url}/api/share/${encodeURIComponent(revCreate.token)}/meta`);
      assert.equal(revMeta.status, 410);
      const revDl = await fetch(`${url}/api/share/${encodeURIComponent(revCreate.token)}/download`);
      assert.equal(revDl.status, 410);

      // 2. Expiry
      const expCreate = await (await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-airbridge-host-token': BOOT_HOST_SECRET },
        body: JSON.stringify({ path: 'ExpireMe.txt' }),
      })).json();
      const rec = getShareLinkById(expCreate.id);
      rec.expiresAt = Date.now() - 1000;

      const expMeta = await fetch(`${url}/api/share/${encodeURIComponent(expCreate.token)}/meta`);
      assert.equal(expMeta.status, 410);
      assert.equal((await expMeta.json()).status, 'expired');

      // 3. Vault file deletion invalidates share link immediately
      const delCreate = await (await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-airbridge-host-token': BOOT_HOST_SECRET },
        body: JSON.stringify({ path: 'DeleteMe.txt' }),
      })).json();

      const deleteFileRes = await fetch(`${url}/api/files/delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-airbridge-host-token': BOOT_HOST_SECRET },
        body: JSON.stringify({ filename: 'DeleteMe.txt' }),
      });
      assert.equal(deleteFileRes.status, 200);

      const afterDeleteMeta = await fetch(`${url}/api/share/${encodeURIComponent(delCreate.token)}/meta`);
      assert.equal(afterDeleteMeta.status, 410);
      const afterDeleteDl = await fetch(`${url}/api/share/${encodeURIComponent(delCreate.token)}/download`);
      assert.equal(afterDeleteDl.status, 410);

      // 4. Moving/renaming a shared file externally invalidates share link immediately
      const moveCreate = await (await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-airbridge-host-token': BOOT_HOST_SECRET },
        body: JSON.stringify({ path: 'MoveMe.txt' }),
      })).json();

      fs.renameSync(path.join(UPLOADS_DIR, 'MoveMe.txt'), path.join(UPLOADS_DIR, 'MovedElsewhere.txt'));

      const afterMoveMeta = await fetch(`${url}/api/share/${encodeURIComponent(moveCreate.token)}/meta`);
      assert.equal(afterMoveMeta.status, 410);
      const afterMoveDl = await fetch(`${url}/api/share/${encodeURIComponent(moveCreate.token)}/download`);
      assert.equal(afterMoveDl.status, 410);
    });
  });

  it('rejects path traversal and symlinks via isSafeVaultPath', async () => {
    await withServer(async (url) => {
      const outsideFile = path.join(TEST_ROOT_DIR, 'outside-secret.txt');
      fs.writeFileSync(outsideFile, 'outside-vault');
      const symlinkPath = path.join(UPLOADS_DIR, 'evil-link.txt');
      fs.symlinkSync(outsideFile, symlinkPath);

      const traversalRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-airbridge-host-token': BOOT_HOST_SECRET },
        body: JSON.stringify({ path: '../outside-secret.txt' }),
      });
      assert.equal(traversalRes.status, 403);

      const symlinkRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-airbridge-host-token': BOOT_HOST_SECRET },
        body: JSON.stringify({ path: 'evil-link.txt' }),
      });
      assert.equal(symlinkRes.status, 403);
    });
  });

  it('normalizes canonical relative paths in linear time without ReDoS', () => {
    assert.equal(normalizeCanonicalRelPath(''), '');
    assert.equal(normalizeCanonicalRelPath(null), '');
    assert.equal(normalizeCanonicalRelPath('///'), '');
    assert.equal(normalizeCanonicalRelPath('///folder\\sub///file.txt///'), 'folder/sub///file.txt');
    assert.equal(normalizeCanonicalRelPath('\\a\\b\\'), 'a/b');

    const longSlashes = `a${'/'.repeat(50000)}b`;
    const start = performance.now();
    assert.equal(normalizeCanonicalRelPath(`///${longSlashes}///`), longSlashes);
    const elapsedMs = performance.now() - start;
    assert.ok(elapsedMs < 100, `Expected linear-time normalization, took ${elapsedMs.toFixed(2)}ms`);
  });

  it('prevents non-host peers from bypassing targeted folder, quota, and hidden-file rules via share links', async () => {
    await withServer(async (url) => {
      const mixedDir = path.join(UPLOADS_DIR, 'MixedTeamDir');
      fs.mkdirSync(mixedDir, { recursive: true });
      fs.writeFileSync(path.join(mixedDir, 'public.txt'), 'open-note');
      fs.writeFileSync(path.join(mixedDir, 'bobs-secret.txt'), 'bob-only-secret');
      fs.writeFileSync(path.join(UPLOADS_DIR, 'one-shot.txt'), 'one-download-only');
      fs.writeFileSync(path.join(UPLOADS_DIR, '.hidden-secret'), 'dotfile-secret');

      stateStore.setTargetedFile('MixedTeamDir/bobs-secret.txt', {
        recipientIds: ['dev_bob'],
        maxDownloads: null,
        downloadCount: 0,
        expiresAt: null,
      });
      stateStore.setTargetedFile('one-shot.txt', {
        recipientIds: ['dev_alice'],
        maxDownloads: 1,
        downloadCount: 0,
        expiresAt: null,
      });
      stateStore.save();

      const aliceHeaders = {
        'Content-Type': 'application/json',
        'x-airbridge-pin': '7788',
        'x-airbridge-simulated-peer': '1',
        'x-airbridge-device-token': issueDeviceToken('dev_alice'),
      };

      const folderBypass = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: aliceHeaders,
        body: JSON.stringify({ path: 'MixedTeamDir' }),
      });
      assert.equal(folderBypass.status, 403);

      const quotaBypass = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: aliceHeaders,
        body: JSON.stringify({ path: 'one-shot.txt', singleUse: false }),
      });
      assert.equal(quotaBypass.status, 403);

      const hiddenBypass = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-airbridge-host-token': BOOT_HOST_SECRET },
        body: JSON.stringify({ path: '.hidden-secret' }),
      });
      assert.equal(hiddenBypass.status, 403);

      const bobAllowedFolder = path.join(UPLOADS_DIR, 'BobOwnedDir');
      fs.mkdirSync(bobAllowedFolder, { recursive: true });
      fs.writeFileSync(path.join(bobAllowedFolder, 'shareable.txt'), 'ok-to-share');
      stateStore.setTargetedFile('BobOwnedDir/shareable.txt', {
        recipientIds: ['dev_bob'],
        maxDownloads: null,
        downloadCount: 0,
        expiresAt: null,
      });
      stateStore.save();

      const bobHeaders = {
        'Content-Type': 'application/json',
        'x-airbridge-pin': '7788',
        'x-airbridge-simulated-peer': '1',
        'x-airbridge-device-token': issueDeviceToken('dev_bob'),
      };
      const bobFolderShare = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: bobHeaders,
        body: JSON.stringify({ path: 'BobOwnedDir' }),
      });
      assert.equal(bobFolderShare.status, 201);
    });
  });

  it('updates share links in place via PATCH without rotating token and invalidates old PIN grants', async () => {
    await withServer(async (url) => {
      fs.writeFileSync(path.join(UPLOADS_DIR, 'Editable.txt'), 'editable-content');

      const createRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({
          path: 'Editable.txt',
          expiresIn: '15m',
          requirePin: true,
          pin: '1122',
          singleUse: false,
        }),
      });
      assert.equal(createRes.status, 201);
      const created = await createRes.json();

      // Verify with initial PIN
      const verify1 = await fetch(`${url}/api/share/${encodeURIComponent(created.token)}/verify`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': 'true',
        },
        body: JSON.stringify({ pin: '1122' }),
      });
      assert.equal(verify1.status, 200);
      const { accessToken: oldAccessToken } = await verify1.json();

      // Other non-host peer cannot PATCH host's link
      const forbiddenPatch = await fetch(`${url}/api/share-links/${encodeURIComponent(created.id)}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-pin': '7788',
          'x-airbridge-simulated-peer': '1',
          'x-airbridge-device-token': issueDeviceToken('dev_intruder'),
        },
        body: JSON.stringify({ singleUse: true }),
      });
      assert.equal(forbiddenPatch.status, 403);

      // Invalid PIN format returns 400
      const badPinRes = await fetch(`${url}/api/share-links/${encodeURIComponent(created.id)}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ requirePin: true, pin: '12ab' }),
      });
      assert.equal(badPinRes.status, 400);

      // In-place PATCH updates expiry, PIN, and singleUse while preserving id & token
      const patchRes = await fetch(`${url}/api/share-links/${encodeURIComponent(created.id)}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({
          expiresIn: '24h',
          requirePin: true,
          pin: '3344',
          singleUse: true,
        }),
      });
      assert.equal(patchRes.status, 200);
      const updated = await patchRes.json();
      assert.equal(updated.id, created.id);
      assert.equal(updated.token, created.token);
      assert.equal(updated.sharePath, created.sharePath);
      assert.equal(updated.expiresIn, '24h');
      assert.equal(updated.pin, '3344');
      assert.equal(updated.singleUse, true);
      assert.ok(updated.expiresAt > created.expiresAt);

      // Old PIN access token is invalidated after PIN change
      const staleDl = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/download?access=${encodeURIComponent(oldAccessToken)}`,
        { headers: { 'x-airbridge-simulated-peer': 'true' } }
      );
      assert.equal(staleDl.status, 401);

      // New PIN works
      const verify2 = await fetch(`${url}/api/share/${encodeURIComponent(created.token)}/verify`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': 'true',
        },
        body: JSON.stringify({ pin: '3344' }),
      });
      assert.equal(verify2.status, 200);
      const { accessToken: newAccessToken } = await verify2.json();
      const okDl = await fetch(
        `${url}/api/share/${encodeURIComponent(created.token)}/download?access=${encodeURIComponent(newAccessToken)}`,
        { headers: { 'x-airbridge-simulated-peer': 'true' } }
      );
      assert.equal(okDl.status, 200);
      assert.equal(await okDl.text(), 'editable-content');

      // Exhausted single-use link cannot be patched (410)
      const exhaustedPatch = await fetch(`${url}/api/share-links/${encodeURIComponent(created.id)}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ singleUse: false }),
      });
      assert.equal(exhaustedPatch.status, 410);
    });
  });

  it('pushes minimal SSE status events on PIN update, revocation, exhaustion, and expiry, and enforces connection caps', async () => {
    await withServer(async (url) => {
      fs.writeFileSync(path.join(UPLOADS_DIR, 'LiveEvents.txt'), 'sse-test-body');

      const createLink = async (extra = {}) => {
        const res = await fetch(`${url}/api/share-links`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-host-token': BOOT_HOST_SECRET,
          },
          body: JSON.stringify({ path: 'LiveEvents.txt', expiresIn: '1h', ...extra }),
        });
        assert.equal(res.status, 201);
        return res.json();
      };

      const openSse = (token) =>
        new Promise((resolve, reject) => {
          const req = http.get(
            `${url}/api/share/${encodeURIComponent(token)}/events`,
            { headers: { Accept: 'text/event-stream', 'x-airbridge-simulated-peer': 'true' } },
            (res) => {
              const events = [];
              let buf = '';
              let closed = false;
              let onEventWaiters = [];
              let onCloseWaiters = [];

              res.setEncoding('utf8');
              res.on('data', (chunk) => {
                buf += chunk;
                const blocks = buf.split('\n\n');
                buf = blocks.pop() || '';
                for (const block of blocks) {
                  const dataLine = block.split('\n').find((l) => l.startsWith('data: '));
                  if (dataLine) {
                    const parsed = JSON.parse(dataLine.slice(6));
                    events.push(parsed);
                    for (const w of onEventWaiters.splice(0)) w(parsed);
                  }
                }
              });
              res.on('end', () => {
                closed = true;
                for (const w of onCloseWaiters.splice(0)) w();
              });

              resolve({
                statusCode: res.statusCode,
                headers: res.headers,
                events,
                waitForEvent: (index = events.length) =>
                  events[index]
                    ? Promise.resolve(events[index])
                    : new Promise((r) => onEventWaiters.push(r)),
                waitForClose: () =>
                  closed ? Promise.resolve() : new Promise((r) => onCloseWaiters.push(r)),
                close: () => {
                  req.destroy();
                },
              });
            }
          );
          req.on('error', reject);
        });

      // 1. PIN update + revocation closes stream with minimal payload
      const link1 = await createLink({ requirePin: false });
      const sse1 = await openSse(link1.token);
      assert.equal(sse1.statusCode, 200);
      assert.ok(String(sse1.headers['content-type']).includes('text/event-stream'));

      const pinEventPromise = sse1.waitForEvent(0);
      await fetch(`${url}/api/share-links/${encodeURIComponent(link1.id)}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ requirePin: true, pin: '5678' }),
      });
      const pinEvent = await pinEventPromise;
      assert.equal(pinEvent.status, 'pin_updated');
      assert.equal(pinEvent.requirePin, true);
      assert.equal(pinEvent.path, undefined);
      assert.equal(pinEvent.name, undefined);
      assert.equal(pinEvent.pin, undefined);

      const revEventPromise = sse1.waitForEvent(1);
      const revClosePromise = sse1.waitForClose();
      await fetch(`${url}/api/share-links/${encodeURIComponent(link1.id)}`, {
        method: 'DELETE',
        headers: { 'x-airbridge-host-token': BOOT_HOST_SECRET },
      });
      const revEvent = await revEventPromise;
      assert.equal(revEvent.status, 'revoked');
      await revClosePromise;

      // 2. Single-use exhaustion pushes 'exhausted' and closes stream
      const link2 = await createLink({ singleUse: true });
      const sse2 = await openSse(link2.token);
      const exEventPromise = sse2.waitForEvent(0);
      const exClosePromise = sse2.waitForClose();
      const dlRes = await fetch(`${url}/api/share/${encodeURIComponent(link2.token)}/download`, {
        headers: { 'x-airbridge-simulated-peer': 'true' },
      });
      assert.equal(dlRes.status, 200);
      assert.equal((await exEventPromise).status, 'exhausted');
      await exClosePromise;

      // 3. Per-IP SSE connection cap rejects excess connections with 429
      const link3 = await createLink();
      const openStreams = [];
      try {
        for (let i = 0; i < MAX_SSE_PER_IP; i++) {
          const s = await openSse(link3.token);
          assert.equal(s.statusCode, 200);
          openStreams.push(s);
        }
        const cappedRes = await fetch(`${url}/api/share/${encodeURIComponent(link3.token)}/events`, {
          headers: { Accept: 'text/event-stream', 'x-airbridge-simulated-peer': 'true' },
        });
        assert.equal(cappedRes.status, 429);
      } finally {
        for (const s of openStreams) s.close();
      }
    });
  });

  it('serves branded HTML error pages on direct browser downloads while preserving JSON for API clients', async () => {
    await withServer(async (url) => {
      fs.writeFileSync(path.join(UPLOADS_DIR, 'HtmlError.txt'), 'html-error-body');

      const created = await (await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ path: 'HtmlError.txt', requirePin: true, pin: '2468' }),
      })).json();

      // Browser Accept: text/html on PIN-protected link returns HTML 401 with link to /s/:token
      const pinHtmlRes = await fetch(`${url}/api/share/${encodeURIComponent(created.token)}/download`, {
        headers: {
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'x-airbridge-simulated-peer': 'true',
        },
      });
      assert.equal(pinHtmlRes.status, 401);
      assert.ok(String(pinHtmlRes.headers.get('content-type')).includes('text/html'));
      const pinHtml = await pinHtmlRes.text();
      assert.ok(pinHtml.includes('PIN verification required'));
      assert.ok(pinHtml.includes(`/s/${encodeURIComponent(created.token)}`));

      // API client Accept: application/json still gets JSON 401
      const pinJsonRes = await fetch(`${url}/api/share/${encodeURIComponent(created.token)}/download`, {
        headers: { Accept: 'application/json', 'x-airbridge-simulated-peer': 'true' },
      });
      assert.equal(pinJsonRes.status, 401);
      assert.ok(String(pinJsonRes.headers.get('content-type')).includes('application/json'));

      // Revoke and check browser HTML 410 vs API JSON 410
      await fetch(`${url}/api/share-links/${encodeURIComponent(created.id)}`, {
        method: 'DELETE',
        headers: { 'x-airbridge-host-token': BOOT_HOST_SECRET },
      });

      const revHtmlRes = await fetch(`${url}/api/share/${encodeURIComponent(created.token)}/download`, {
        headers: { Accept: 'text/html,*/*;q=0.8', 'x-airbridge-simulated-peer': 'true' },
      });
      assert.equal(revHtmlRes.status, 410);
      assert.ok(String(revHtmlRes.headers.get('content-type')).includes('text/html'));
      const revHtml = await revHtmlRes.text();
      assert.ok(revHtml.includes('Share link revoked'));

      const revJsonRes = await fetch(`${url}/api/share/${encodeURIComponent(created.token)}/download`, {
        headers: { Accept: 'application/json', 'x-airbridge-simulated-peer': 'true' },
      });
      assert.equal(revJsonRes.status, 410);
      assert.ok(String(revJsonRes.headers.get('content-type')).includes('application/json'));
      assert.equal((await revJsonRes.json()).status, 'revoked');
    });
  });

  it('broadcasts share_links_updated over the room WebSocket on create, update, consume, and revoke', async () => {
    fs.writeFileSync(path.join(UPLOADS_DIR, 'WsSync.txt'), 'ws-sync-body');

    await new Promise((resolve) => mainServer.listen(0, '127.0.0.1', resolve));
    const port = mainServer.address().port;
    const url = `http://127.0.0.1:${port}`;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/?hostToken=${encodeURIComponent(BOOT_HOST_SECRET)}`);
    const received = [];

    try {
      await new Promise((resolve, reject) => {
        ws.once('open', resolve);
        ws.once('error', reject);
      });
      ws.on('message', (raw) => {
        try {
          const msg = JSON.parse(raw.toString());
          if (msg.type === 'share_links_updated') {
            received.push(msg);
          }
        } catch (_) {}
      });

      const waitForAction = (action) =>
        new Promise((resolve, reject) => {
          const existing = received.find((m) => m.action === action);
          if (existing) return resolve(existing);
          const timeout = setTimeout(() => reject(new Error(`Timed out waiting for ${action}`)), 2000);
          const onMsg = (raw) => {
            try {
              const msg = JSON.parse(raw.toString());
              if (msg.type === 'share_links_updated' && msg.action === action) {
                clearTimeout(timeout);
                ws.off('message', onMsg);
                resolve(msg);
              }
            } catch (_) {}
          };
          ws.on('message', onMsg);
        });

      const pCreated = waitForAction('created');
      const created = await (await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-airbridge-host-token': BOOT_HOST_SECRET },
        body: JSON.stringify({ path: 'WsSync.txt' }),
      })).json();
      assert.equal((await pCreated).id, created.id);

      const pUpdated = waitForAction('updated');
      await fetch(`${url}/api/share-links/${encodeURIComponent(created.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'x-airbridge-host-token': BOOT_HOST_SECRET },
        body: JSON.stringify({ expiresIn: '24h' }),
      });
      assert.equal((await pUpdated).id, created.id);

      const pConsumed = waitForAction('consumed');
      await fetch(`${url}/api/share/${encodeURIComponent(created.token)}/download`, {
        headers: { 'x-airbridge-simulated-peer': 'true' },
      });
      assert.equal((await pConsumed).id, created.id);

      const pRevoked = waitForAction('revoked');
      await fetch(`${url}/api/share-links/${encodeURIComponent(created.id)}`, {
        method: 'DELETE',
        headers: { 'x-airbridge-host-token': BOOT_HOST_SECRET },
      });
      assert.equal((await pRevoked).id, created.id);
    } finally {
      ws.close();
      await new Promise((resolve) => mainServer.close(resolve));
    }
  });
});
