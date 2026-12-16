const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const { monitorEventLoopDelay } = require('node:perf_hooks');
const crypto = require('node:crypto');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TEST_ROOT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-async-walk-test-'));
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

after(async () => {
  try { await stateStore?.writeQueue; } catch (_) {}
  try { fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true }); } catch (_) {}
});

const { app, stateStore, UPLOADS_DIR } = require('../index');
const { issueSession, verifySessionToken, setSessionApproval } = require('../middleware/auth');

function clearUploadsAndTargets() {
  for (const entry of fs.readdirSync(UPLOADS_DIR)) {
    if (entry.startsWith('.')) continue;
    fs.rmSync(path.join(UPLOADS_DIR, entry), { recursive: true, force: true });
  }
  for (const key of Array.from(stateStore.targetedFiles.keys())) {
    stateStore.removeTargetedFile(key);
  }
}

describe('Async Bounded Folder Walk & Per-Request Auth Caching', () => {
  it('verifies session HMAC at most once per GET /api/files request and keeps event loop unblocked on large targeted vaults', async () => {
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    const origCreateHmac = crypto.createHmac;
    const origReaddirSync = fs.readdirSync;
    const origReaddirAsync = fs.promises.readdir;

    try {
      clearUploadsAndTargets();
      const state = stateStore.getState();
      state.officeSecurity.enabled = true;
      state.officeSecurity.pin = '7788';
      state.officeSecurity.requireApproval = true;
      state.approvedDevices = ['dev_peer_alpha', 'dev_peer_beta'];

      const tokenAlpha = issueSession('127.0.0.1', 'dev_peer_alpha');
      setSessionApproval('dev_peer_alpha', verifySessionToken(tokenAlpha).sessionId, true);
      const cookieAlpha = `airbridge_session=${tokenAlpha}`;

      // Create 600 files across 4 folders and 5 subfolders each; mark all as targeted to dev_peer_alpha
      const folderCount = 4;
      const filesPerFolder = 150;
      for (let f = 0; f < folderCount; f++) {
        const folderName = `vault_${f}`;
        for (let i = 0; i < filesPerFolder; i++) {
          const sub = `sub_${i % 5}`;
          const dir = path.join(UPLOADS_DIR, folderName, sub);
          fs.mkdirSync(dir, { recursive: true });
          const fileName = `item_${i}.txt`;
          fs.writeFileSync(path.join(dir, fileName), 'hello-world');
          stateStore.setTargetedFile(`${folderName}/${sub}/${fileName}`, {
            recipientIds: ['dev_peer_alpha'],
            maxDownloads: null,
            downloadCount: 0,
            expiresAt: null,
          });
        }
      }

      let hmacCalls = 0;
      let readdirSyncCalls = 0;
      let readdirAsyncCalls = 0;
      crypto.createHmac = function (...args) {
        hmacCalls++;
        return origCreateHmac.apply(this, args);
      };
      fs.readdirSync = function (...args) {
        readdirSyncCalls++;
        return origReaddirSync.apply(this, args);
      };
      fs.promises.readdir = function (...args) {
        readdirAsyncCalls++;
        return origReaddirAsync.apply(this, args);
      };

      // Cold request: verify HMAC runs once (even with requireOfficeAuth + 600 targeted files),
      // zero sync readdir calls, single-pass async walk, and low event-loop delay.
      const eld = monitorEventLoopDelay({ resolution: 1 });
      eld.enable();
      const resCold = await fetch(`${baseUrl}/api/files`, {
        headers: {
          'x-airbridge-simulated-peer': 'true',
          cookie: cookieAlpha,
        },
      });
      const bodyCold = await resCold.json();
      eld.disable();

      assert.equal(resCold.status, 200);
      assert.equal(bodyCold.files.length, folderCount);
      for (const folder of bodyCold.files) {
        assert.equal(folder.isDirectory, true);
        assert.equal(folder.fileCount, filesPerFolder);
        assert.equal(folder.size, filesPerFolder * 'hello-world'.length);
      }
      assert.equal(hmacCalls, 1, `Expected 1 HMAC verification per request, got ${hmacCalls}`);
      assert.equal(readdirSyncCalls, 0, 'Expected zero synchronous fs.readdirSync calls');
      // 1 root readdir + 4 folders * (1 folder + 5 subfolders) = 25 total async readdir calls (single pass)
      assert.equal(readdirAsyncCalls, 1 + folderCount * 6, `Expected single-pass walk (25 readdir calls), got ${readdirAsyncCalls}`);
      assert.ok(eld.max / 1e6 < 50, `Expected low event-loop delay, got ${(eld.max / 1e6).toFixed(2)}ms`);

      // Warm repeat request: hits per-peer listing cache, still verifies session once, zero readdir calls
      hmacCalls = 0;
      readdirSyncCalls = 0;
      readdirAsyncCalls = 0;
      const resWarm = await fetch(`${baseUrl}/api/files`, {
        headers: {
          'x-airbridge-simulated-peer': 'true',
          cookie: cookieAlpha,
        },
      });
      const bodyWarm = await resWarm.json();
      assert.equal(resWarm.status, 200);
      assert.equal(bodyWarm.files.length, folderCount);
      assert.equal(hmacCalls, 1, `Expected 1 HMAC verification on warm request, got ${hmacCalls}`);
      assert.equal(readdirSyncCalls, 0);
      assert.equal(readdirAsyncCalls, 0, 'Expected warm per-peer cache hit with zero readdir calls');
    } finally {
      crypto.createHmac = origCreateHmac;
      fs.readdirSync = origReaddirSync;
      fs.promises.readdir = origReaddirAsync;
      const state = stateStore.getState();
      state.officeSecurity.enabled = false;
      state.officeSecurity.requireApproval = false;
      state.approvedDevices = [];
      clearUploadsAndTargets();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('enforces folder scoping, vault-relative targeting isolation, peer cache isolation, and invalidation on targeted state changes', async () => {
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    try {
      clearUploadsAndTargets();
      const tokenA = issueSession('127.0.0.1', 'dev_peer_a');
      const tokenB = issueSession('127.0.0.1', 'dev_peer_b');
      const headersA = { 'x-airbridge-simulated-peer': 'true', cookie: `airbridge_session=${tokenA}` };
      const headersB = { 'x-airbridge-simulated-peer': 'true', cookie: `airbridge_session=${tokenB}` };

      // Folder 1: partially targeted (1 public + 1 targeted to peer A)
      fs.mkdirSync(path.join(UPLOADS_DIR, 'mixed_folder'), { recursive: true });
      fs.writeFileSync(path.join(UPLOADS_DIR, 'mixed_folder', 'public.txt'), '1234');
      fs.writeFileSync(path.join(UPLOADS_DIR, 'mixed_folder', 'secret_a.txt'), '123456');

      // Folder 2: fully targeted to peer A
      fs.mkdirSync(path.join(UPLOADS_DIR, 'private_a'), { recursive: true });
      fs.writeFileSync(path.join(UPLOADS_DIR, 'private_a', 'only_a.txt'), 'secret');

      // Folder 3: untargeted folder
      fs.mkdirSync(path.join(UPLOADS_DIR, 'public_folder'), { recursive: true });
      fs.writeFileSync(path.join(UPLOADS_DIR, 'public_folder', 'shared.txt'), 'everyone');

      stateStore.setTargetedFile('mixed_folder/secret_a.txt', {
        recipientIds: ['dev_peer_a'],
        maxDownloads: null,
        downloadCount: 0,
        expiresAt: null,
      });
      stateStore.setTargetedFile('private_a/only_a.txt', {
        recipientIds: ['dev_peer_a'],
        maxDownloads: null,
        downloadCount: 0,
        expiresAt: null,
      });

      // Peer A sees all 3 folders with full counts
      const listA = await (await fetch(`${baseUrl}/api/files`, { headers: headersA })).json();
      assert.equal(listA.files.length, 3);
      const mixedA = listA.files.find((f) => f.name === 'mixed_folder');
      assert.equal(mixedA.fileCount, 2);
      assert.equal(mixedA.size, 10);

      // Peer B sees only mixed_folder (fileCount 1, size 10) and public_folder (fileCount 1); private_a is hidden
      const listB = await (await fetch(`${baseUrl}/api/files`, { headers: headersB })).json();
      assert.equal(listB.files.length, 2);
      assert.equal(listB.files.some((f) => f.name === 'private_a'), false);
      const mixedB = listB.files.find((f) => f.name === 'mixed_folder');
      assert.equal(mixedB.fileCount, 1);
      assert.equal(mixedB.size, 10);

      // Vault-relative isolation: targeting root 'shared.txt' does NOT affect 'public_folder/shared.txt'
      stateStore.setTargetedFile('shared.txt', {
        recipientIds: ['dev_peer_a'],
        maxDownloads: null,
        downloadCount: 0,
        expiresAt: null,
      });
      const listBAfterRootTarget = await (await fetch(`${baseUrl}/api/files`, { headers: headersB })).json();
      assert.equal(listBAfterRootTarget.files.some((f) => f.name === 'public_folder'), true);

      // Targeting 'public_folder/shared.txt' immediately invalidates per-peer cache and hides public_folder from Peer B
      stateStore.setTargetedFile('public_folder/shared.txt', {
        recipientIds: ['dev_peer_a'],
        maxDownloads: null,
        downloadCount: 0,
        expiresAt: null,
      });
      const listBAfterScopedTarget = await (await fetch(`${baseUrl}/api/files`, { headers: headersB })).json();
      assert.equal(listBAfterScopedTarget.files.some((f) => f.name === 'public_folder'), false);

      // Removing the target invalidates cache and restores public_folder for Peer B
      stateStore.removeTargetedFile('public_folder/shared.txt');
      stateStore.removeTargetedFile('shared.txt');
      const listBAfterRemove = await (await fetch(`${baseUrl}/api/files`, { headers: headersB })).json();
      assert.equal(listBAfterRemove.files.some((f) => f.name === 'public_folder'), true);
    } finally {
      clearUploadsAndTargets();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('handles async folder ZIP filtering and async single/bulk directory delete authorization', async () => {
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    try {
      clearUploadsAndTargets();
      const tokenA = issueSession('127.0.0.1', 'dev_peer_a');
      const tokenB = issueSession('127.0.0.1', 'dev_peer_b');
      const headersA = { 'x-airbridge-simulated-peer': 'true', cookie: `airbridge_session=${tokenA}` };
      const headersB = { 'x-airbridge-simulated-peer': 'true', cookie: `airbridge_session=${tokenB}` };

      fs.mkdirSync(path.join(UPLOADS_DIR, 'locked_dir'), { recursive: true });
      fs.writeFileSync(path.join(UPLOADS_DIR, 'locked_dir', 'secret.txt'), 'top-secret');

      fs.mkdirSync(path.join(UPLOADS_DIR, 'open_dir'), { recursive: true });
      fs.writeFileSync(path.join(UPLOADS_DIR, 'open_dir', 'note.txt'), 'public-note');

      stateStore.setTargetedFile('locked_dir/secret.txt', {
        recipientIds: ['dev_peer_a'],
        maxDownloads: null,
        downloadCount: 0,
        expiresAt: null,
      });

      // Peer B gets 403 downloading locked_dir as ZIP
      const zipBlocked = await fetch(`${baseUrl}/api/download-folder/locked_dir`, { headers: headersB });
      assert.equal(zipBlocked.status, 403);

      // Peer A can download locked_dir as ZIP
      const zipAllowed = await fetch(`${baseUrl}/api/download-folder/locked_dir`, { headers: headersA });
      assert.equal(zipAllowed.status, 200);
      const zipBuf = Buffer.from(await zipAllowed.arrayBuffer());
      assert.ok(zipBuf.length > 0);
      assert.equal(zipBuf.subarray(0, 2).toString('utf8'), 'PK');

      // Peer B is blocked from deleting locked_dir (single delete)
      const delBlocked = await fetch(`${baseUrl}/api/files/locked_dir`, {
        method: 'DELETE',
        headers: headersB,
      });
      assert.equal(delBlocked.status, 403);
      assert.equal(fs.existsSync(path.join(UPLOADS_DIR, 'locked_dir')), true);

      // Peer B bulk delete blocks locked_dir but deletes open_dir
      const bulkRes = await fetch(`${baseUrl}/api/files/bulk-delete`, {
        method: 'POST',
        headers: { ...headersB, 'Content-Type': 'application/json' },
        body: JSON.stringify({ filenames: ['locked_dir', 'open_dir'] }),
      });
      assert.equal(bulkRes.status, 200);
      const bulkData = await bulkRes.json();
      assert.deepEqual(bulkData.deleted, ['open_dir']);
      assert.ok(bulkData.errors.some((e) => e.filename === 'locked_dir' && e.error === 'Forbidden'));
      assert.equal(fs.existsSync(path.join(UPLOADS_DIR, 'locked_dir')), true);
      assert.equal(fs.existsSync(path.join(UPLOADS_DIR, 'open_dir')), false);
    } finally {
      clearUploadsAndTargets();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
