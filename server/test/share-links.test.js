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

const { app, stateStore, BOOT_HOST_SECRET } = require('../index');
const {
  clearShareLinks,
  createShareLink,
  getShareLinkById,
  invalidateShareLinksForPath,
  normalizeCanonicalRelPath,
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
    stateStore.targetedFiles.clear();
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

  it('excludes newly uploaded targeted files (including nested subfolders) from folder share metadata and ZIP downloads', async () => {
    await withServer(async (url) => {
      const publicBody = 'PUBLIC_MARKER_CONTENT';
      const restrictedBody = 'RESTRICTED_MARKER_SECRET';
      const nestedSecretBody = 'NESTED_SECRET_MARKER';

      // 1. Upload untargeted file shared-iso/public.txt via /api/upload
      const publicForm = new FormData();
      publicForm.append('paths', JSON.stringify(['shared-iso/public.txt']));
      publicForm.append('files', new Blob([publicBody], { type: 'text/plain' }), 'public.txt');
      const pubUploadRes = await fetch(`${url}/api/upload`, {
        method: 'POST',
        headers: { 'x-airbridge-host-token': BOOT_HOST_SECRET },
        body: publicForm,
      });
      assert.equal(pubUploadRes.status, 200);

      // 2. Create folder share link for shared-iso
      const createRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ path: 'shared-iso', expiresIn: '1h' }),
      });
      assert.equal(createRes.status, 201);
      const created = await createRes.json();
      assert.equal(created.fileCount, 1);

      // 3. Upload targeted files into shared-iso and nested subfolder shared-iso/sub
      const restrictedForm = new FormData();
      restrictedForm.append('paths', JSON.stringify(['shared-iso/restricted.txt', 'shared-iso/sub/nested-secret.txt']));
      restrictedForm.append('recipients', JSON.stringify(['peer-b']));
      restrictedForm.append('files', new Blob([restrictedBody], { type: 'text/plain' }), 'restricted.txt');
      restrictedForm.append('files', new Blob([nestedSecretBody], { type: 'text/plain' }), 'nested-secret.txt');
      const restrictedUploadRes = await fetch(`${url}/api/upload`, {
        method: 'POST',
        headers: { 'x-airbridge-host-token': BOOT_HOST_SECRET },
        body: restrictedForm,
      });
      assert.equal(restrictedUploadRes.status, 200);

      // 4. Verify /meta excludes targeted files for both simulated peer and localhost
      for (const headers of [
        { 'x-airbridge-simulated-peer': '1' },
        {},
      ]) {
        const metaRes = await fetch(`${url}/api/share/${encodeURIComponent(created.token)}/meta`, { headers });
        assert.equal(metaRes.status, 200);
        const meta = await metaRes.json();
        assert.equal(meta.fileCount, 1);
        assert.equal(meta.size, Buffer.byteLength(publicBody));
      }

      // 5. Verify /download excludes targeted files for unauthenticated peer, recipient peer-b, and localhost
      const peerBHeaders = {
        'x-airbridge-simulated-peer': '1',
        'x-airbridge-device-token': issueDeviceToken('peer-b'),
      };
      for (const headers of [
        { 'x-airbridge-simulated-peer': '1' },
        peerBHeaders,
        {},
      ]) {
        const dlRes = await fetch(`${url}/api/share/${encodeURIComponent(created.token)}/download?compress=0`, { headers });
        assert.equal(dlRes.status, 200);
        assert.equal(dlRes.headers.get('content-type'), 'application/zip');
        const zipBuf = Buffer.from(await dlRes.arrayBuffer());
        assert.equal(zipBuf[0], 0x50);
        assert.equal(zipBuf[1], 0x4b);
        const rawStr = zipBuf.toString('latin1');
        assert.ok(rawStr.includes('shared-iso/public.txt'));
        assert.ok(rawStr.includes(publicBody));
        assert.ok(!rawStr.includes('restricted.txt'));
        assert.ok(!rawStr.includes(restrictedBody));
        assert.ok(!rawStr.includes('nested-secret.txt'));
        assert.ok(!rawStr.includes(nestedSecretBody));
      }
    });
  });

  it('returns 403 without burning single-use quota when all files in a shared folder become targeted', async () => {
    await withServer(async (url) => {
      const folderDir = path.join(UPLOADS_DIR, 'all-targeted-folder');
      fs.mkdirSync(folderDir, { recursive: true });
      fs.writeFileSync(path.join(folderDir, 'only.txt'), 'secret-after-targeting');

      const createRes = await fetch(`${url}/api/share-links`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ path: 'all-targeted-folder', singleUse: true }),
      });
      assert.equal(createRes.status, 201);
      const created = await createRes.json();

      stateStore.setTargetedFile('all-targeted-folder/only.txt', {
        recipientIds: ['peer-b'],
        maxDownloads: null,
        downloadCount: 0,
        expiresAt: null,
      });

      const metaRes = await fetch(`${url}/api/share/${encodeURIComponent(created.token)}/meta`, {
        headers: { 'x-airbridge-simulated-peer': '1' },
      });
      assert.equal(metaRes.status, 200);
      const meta = await metaRes.json();
      assert.equal(meta.fileCount, 0);
      assert.equal(meta.size, 0);

      // Both simulated peer and localhost receive 403 and do not consume the single-use link
      for (const headers of [{ 'x-airbridge-simulated-peer': '1' }, {}]) {
        const dlRes = await fetch(`${url}/api/share/${encodeURIComponent(created.token)}/download`, { headers });
        assert.equal(dlRes.status, 403);
      }
      assert.equal(getShareLinkById(created.id).downloadCount, 0);
    });
  });

  it('rejects single-file share links when the target becomes restricted by recipients, maxDownloads, or expiresAt', async () => {
    await withServer(async (url) => {
      const cases = [
        {
          name: 'single-restricted-recipient.txt',
          meta: { recipientIds: ['peer-b'], maxDownloads: null, downloadCount: 0, expiresAt: null },
        },
        {
          name: 'single-restricted-quota.txt',
          meta: { recipientIds: [], maxDownloads: 1, downloadCount: 0, expiresAt: null },
        },
        {
          name: 'single-restricted-expiry.txt',
          meta: { recipientIds: [], maxDownloads: null, downloadCount: 0, expiresAt: Date.now() + 60_000 },
        },
      ];

      for (const tc of cases) {
        fs.writeFileSync(path.join(UPLOADS_DIR, tc.name), `content-${tc.name}`);
        const createRes = await fetch(`${url}/api/share-links`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-host-token': BOOT_HOST_SECRET,
          },
          body: JSON.stringify({ path: tc.name }),
        });
        assert.equal(createRes.status, 201);
        const created = await createRes.json();

        stateStore.setTargetedFile(tc.name, tc.meta);

        const dlRes = await fetch(`${url}/api/share/${encodeURIComponent(created.token)}/download`, {
          headers: { 'x-airbridge-simulated-peer': '1' },
        });
        assert.equal(dlRes.status, 410, `Expected 410 for newly targeted ${tc.name}`);

        const metaRes = await fetch(`${url}/api/share/${encodeURIComponent(created.token)}/meta`);
        assert.equal(metaRes.status, 410, `Expected 410 on /meta for newly targeted ${tc.name}`);
      }
    });
  });

  it('invalidates share links case-insensitively when caseInsensitive is enabled', () => {
    const fileLink = createShareLink({ relPath: 'Shared/Report.txt', isDirectory: false });
    const childLink = createShareLink({ relPath: 'Shared/Sub/Doc.txt', isDirectory: false });
    const siblingLink = createShareLink({ relPath: 'SharedOther/Doc.txt', isDirectory: false });

    // Case-sensitive mode does not match different casing
    assert.equal(invalidateShareLinksForPath('shared/report.txt', { caseInsensitive: false }), 0);
    assert.equal(getShareLinkById(fileLink.id).revoked, false);

    // Case-insensitive mode matches exact file with different casing
    assert.equal(invalidateShareLinksForPath('shared/report.txt', { caseInsensitive: true }), 1);
    assert.equal(getShareLinkById(fileLink.id).revoked, true);
    assert.equal(getShareLinkById(childLink.id).revoked, false);

    // Case-insensitive mode matches descendant paths but not prefix-similar siblings
    assert.equal(invalidateShareLinksForPath('shared', { caseInsensitive: true }), 1);
    assert.equal(getShareLinkById(childLink.id).revoked, true);
    assert.equal(getShareLinkById(siblingLink.id).revoked, false);
  });
});
