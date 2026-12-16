const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const TEST_ROOT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-vault-index-test-'));
const UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
const DATA_DIR = path.join(TEST_ROOT_DIR, 'data');
process.env.AIRBRIDGE_UPLOADS_DIR = UPLOADS_DIR;
process.env.AIRBRIDGE_DATA_DIR = DATA_DIR;
process.env.NODE_ENV = 'test';

const { app, stateStore } = require('../index');
const { issueSession } = require('../middleware/auth');
const { VaultIndex, normalizeRelPath } = require('../lib/vaultIndex');

after(async () => {
  try { await stateStore?.writeQueue; } catch (_) {}
  try { fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true }); } catch (_) {}
});

async function withServer(fn) {
  const testServer = http.createServer(app);
  await new Promise((resolve) => testServer.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${testServer.address().port}`;
  try {
    return await fn(baseUrl);
  } finally {
    await new Promise((resolve) => testServer.close(resolve));
  }
}

describe('VaultIndex & Async Fallback Integration Tests', () => {
  it('serves warm peer GET /api/files with zero fs.readdirSync/fs.lstatSync calls and a single HMAC session verification', async () => {
    const folderA = path.join(UPLOADS_DIR, 'indexed_folder_a');
    const folderB = path.join(UPLOADS_DIR, 'indexed_folder_b');
    fs.mkdirSync(folderA, { recursive: true });
    fs.mkdirSync(folderB, { recursive: true });

    for (let i = 0; i < 20; i++) {
      fs.writeFileSync(path.join(folderA, `doc_${i}.txt`), `doc-a-${i}`);
      fs.writeFileSync(path.join(folderB, `secret_${i}.txt`), `secret-b-${i}`);
    }

    // Target all files in folderB to dev_alice, plus 10 files in folderA to dev_alice
    for (let i = 0; i < 20; i++) {
      stateStore.setTargetedFile(`indexed_folder_b/secret_${i}.txt`, {
        recipientIds: ['dev_alice'],
        maxDownloads: 5,
        downloadCount: 0,
        expiresAt: Date.now() + 60_000,
      });
    }
    for (let i = 0; i < 10; i++) {
      stateStore.setTargetedFile(`indexed_folder_a/doc_${i}.txt`, {
        recipientIds: ['dev_alice'],
        maxDownloads: 5,
        downloadCount: 0,
        expiresAt: Date.now() + 60_000,
      });
    }

    const bobToken = issueSession('127.0.0.1', 'dev_bob');
    const bobHeaders = {
      'x-airbridge-simulated-peer': 'true',
      cookie: `airbridge_session=${bobToken}`,
    };

    try {
      await withServer(async (baseUrl) => {
        // First request warms the index
        const warmRes = await fetch(`${baseUrl}/api/files`, { headers: bobHeaders });
        assert.equal(warmRes.status, 200);

        // Instrument fs.readdirSync, fs.lstatSync, and crypto.createHmac on warm peer read
        const origReaddirSync = fs.readdirSync;
        const origLstatSync = fs.lstatSync;
        const origCreateHmac = crypto.createHmac;
        let readdirSyncCalls = 0;
        let lstatSyncCalls = 0;
        let hmacCalls = 0;

        fs.readdirSync = function (...args) {
          readdirSyncCalls++;
          return origReaddirSync.apply(this, args);
        };
        fs.lstatSync = function (...args) {
          lstatSyncCalls++;
          return origLstatSync.apply(this, args);
        };
        crypto.createHmac = function (...args) {
          hmacCalls++;
          return origCreateHmac.apply(this, args);
        };

        try {
          const res = await fetch(`${baseUrl}/api/files`, { headers: bobHeaders });
          assert.equal(res.status, 200);
          const data = await res.json();

          // folderB is completely hidden for dev_bob; folderA shows only the 10 untargeted files
          assert.equal(data.files.some((f) => f.name === 'indexed_folder_b'), false);
          const entryA = data.files.find((f) => f.name === 'indexed_folder_a');
          assert.ok(entryA);
          assert.equal(entryA.isDirectory, true);
          assert.equal(entryA.fileCount, 10);

          assert.equal(readdirSyncCalls, 0, 'Warm GET /api/files must not call fs.readdirSync');
          assert.equal(lstatSyncCalls, 0, 'Warm GET /api/files must not call fs.lstatSync');
          assert.equal(hmacCalls, 1, 'Warm GET /api/files must verify session HMAC only once per request');
        } finally {
          fs.readdirSync = origReaddirSync;
          fs.lstatSync = origLstatSync;
          crypto.createHmac = origCreateHmac;
        }
      });
    } finally {
      for (let i = 0; i < 20; i++) {
        stateStore.removeTargetedFile(`indexed_folder_b/secret_${i}.txt`);
      }
      for (let i = 0; i < 10; i++) {
        stateStore.removeTargetedFile(`indexed_folder_a/doc_${i}.txt`);
      }
      fs.rmSync(folderA, { recursive: true, force: true });
      fs.rmSync(folderB, { recursive: true, force: true });
    }
  });

  it('updates index incrementally across upload, upload-chunk, upload-parallel, upload-snap, single delete, and bulk delete', async () => {
    await withServer(async (baseUrl) => {
      // Warm index first
      assert.equal((await fetch(`${baseUrl}/api/files`)).status, 200);

      // 1. POST /api/upload (top-level + nested folder)
      const uploadForm = new FormData();
      uploadForm.append('paths', JSON.stringify(['inc_top.txt', 'inc_dir/nested_a.txt']));
      uploadForm.append('files', new Blob(['hello-top']), 'inc_top.txt');
      uploadForm.append('files', new Blob(['hello-nested']), 'nested_a.txt');
      const upRes = await fetch(`${baseUrl}/api/upload`, { method: 'POST', body: uploadForm });
      assert.equal(upRes.status, 200);

      // 2. POST /api/upload-chunk
      const chunkForm = new FormData();
      chunkForm.append('fileId', 'inc_chunk_0001');
      chunkForm.append('chunkIndex', '0');
      chunkForm.append('totalChunks', '1');
      chunkForm.append('filename', 'inc_chunk.txt');
      chunkForm.append('chunk', new Blob(['chunk-data']), 'inc_chunk.txt');
      const chunkRes = await fetch(`${baseUrl}/api/upload-chunk`, { method: 'POST', body: chunkForm });
      assert.equal(chunkRes.status, 200);

      // 3. POST /api/upload-parallel
      const parallelForm = new FormData();
      parallelForm.append('fileId', 'inc_parallel_0001');
      parallelForm.append('chunkIndex', '0');
      parallelForm.append('totalChunks', '1');
      parallelForm.append('chunkSize', '13');
      parallelForm.append('fileSize', '13');
      parallelForm.append('filename', 'inc_parallel.txt');
      parallelForm.append('relativePath', 'inc_dir/inc_parallel.txt');
      parallelForm.append('chunk', new Blob(['parallel-data']), 'inc_parallel.txt');
      const parallelRes = await fetch(`${baseUrl}/api/upload-parallel`, { method: 'POST', body: parallelForm });
      assert.equal(parallelRes.status, 200);

      // 4. POST /api/upload-snap
      const snapForm = new FormData();
      snapForm.append('file', new Blob(['fake-jpg']), 'inc_snap.jpg');
      const snapRes = await fetch(`${baseUrl}/api/upload-snap`, { method: 'POST', body: snapForm });
      assert.equal(snapRes.status, 200);

      // Verify all uploaded items appear immediately in GET /api/files
      const listAfterUploads = await (await fetch(`${baseUrl}/api/files`)).json();
      const names = listAfterUploads.files.map((f) => f.name);
      assert.ok(names.includes('inc_top.txt'));
      assert.ok(names.includes('inc_chunk.txt'));
      assert.ok(names.includes('inc_snap.jpg'));
      const incDir = listAfterUploads.files.find((f) => f.name === 'inc_dir');
      assert.ok(incDir);
      assert.equal(incDir.isDirectory, true);
      assert.equal(incDir.fileCount, 2);

      // 5. Single delete
      const delSingle = await fetch(`${baseUrl}/api/files/inc_top.txt`, { method: 'DELETE' });
      assert.equal(delSingle.status, 200);

      const listAfterSingleDel = await (await fetch(`${baseUrl}/api/files`)).json();
      assert.equal(listAfterSingleDel.files.some((f) => f.name === 'inc_top.txt'), false);

      // 6. Bulk delete
      const delBulk = await fetch(`${baseUrl}/api/files/bulk-delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filenames: ['inc_chunk.txt', 'inc_snap.jpg', 'inc_dir'] }),
      });
      assert.equal(delBulk.status, 200);

      const listAfterBulkDel = await (await fetch(`${baseUrl}/api/files`)).json();
      assert.equal(listAfterBulkDel.files.some((f) => f.name === 'inc_chunk.txt'), false);
      assert.equal(listAfterBulkDel.files.some((f) => f.name === 'inc_snap.jpg'), false);
      assert.equal(listAfterBulkDel.files.some((f) => f.name === 'inc_dir'), false);
    });
  });

  it('reconciles external filesystem additions, nested edits, and deletions asynchronously', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-reconcile-'));
    const idx = new VaultIndex(tmpRoot, { reconcileDebounceMs: 30, reconcileIntervalMs: 50 });

    try {
      await idx.ensureInitialized();
      assert.equal(idx.topLevelFiles.size, 0);
      assert.equal(idx.topLevelFolders.size, 0);

      // External top-level file addition
      const extFile = path.join(tmpRoot, 'external_note.txt');
      fs.writeFileSync(extFile, 'created-outside');
      await idx.ensureReady();
      assert.equal(idx.topLevelFiles.has('external_note.txt'), true);
      assert.equal(idx.topLevelFiles.get('external_note.txt').size, 'created-outside'.length);

      // External nested folder + deep subdirectory creation
      const deepDir = path.join(tmpRoot, 'ext_folder', 'level1');
      fs.mkdirSync(deepDir, { recursive: true });
      fs.writeFileSync(path.join(deepDir, 'a.txt'), 'alpha');
      await idx.reconcile();
      assert.equal(idx.topLevelFolders.get('ext_folder')?.fileCount, 1);

      // External addition inside nested subdir (only level1 mtime changes)
      await new Promise((r) => setTimeout(r, 20));
      fs.writeFileSync(path.join(deepDir, 'b.txt'), 'beta-longer');
      await idx.reconcile();
      const folder = idx.topLevelFolders.get('ext_folder');
      assert.equal(folder.fileCount, 2);
      assert.equal(folder.totalBytes, 'alpha'.length + 'beta-longer'.length);

      // External deletion
      fs.unlinkSync(extFile);
      fs.rmSync(path.join(tmpRoot, 'ext_folder'), { recursive: true, force: true });
      await idx.reconcile();
      assert.equal(idx.topLevelFiles.size, 0);
      assert.equal(idx.topLevelFolders.size, 0);
    } finally {
      idx.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('enforces peer folder delete authorization using both fresh index and async fallback', async () => {
    const protectedDir = path.join(UPLOADS_DIR, 'peer_del_protected');
    const allowedDir = path.join(UPLOADS_DIR, 'peer_del_allowed');
    fs.mkdirSync(protectedDir, { recursive: true });
    fs.mkdirSync(allowedDir, { recursive: true });
    fs.writeFileSync(path.join(protectedDir, 'alice_only.txt'), 'top-secret');
    fs.writeFileSync(path.join(allowedDir, 'public.txt'), 'shared');

    stateStore.setTargetedFile('peer_del_protected/alice_only.txt', {
      recipientIds: ['dev_alice'],
      maxDownloads: 3,
      downloadCount: 0,
      expiresAt: Date.now() + 60_000,
    });

    const bobToken = issueSession('127.0.0.1', 'dev_bob');
    const bobHeaders = {
      'Content-Type': 'application/json',
      'x-airbridge-simulated-peer': 'true',
      cookie: `airbridge_session=${bobToken}`,
    };

    try {
      await withServer(async (baseUrl) => {
        // Warm index so protectedDir & allowedDir are fresh in memory
        assert.equal((await fetch(`${baseUrl}/api/files`, { headers: bobHeaders })).status, 200);

        // Bob cannot delete folder containing Alice's targeted file
        const forbiddenDel = await fetch(`${baseUrl}/api/files/delete`, {
          method: 'POST',
          headers: bobHeaders,
          body: JSON.stringify({ filename: 'peer_del_protected' }),
        });
        assert.equal(forbiddenDel.status, 403);
        assert.equal(fs.existsSync(protectedDir), true);

        // Bob CAN delete folder with only permitted files
        const allowedDel = await fetch(`${baseUrl}/api/files/delete`, {
          method: 'POST',
          headers: bobHeaders,
          body: JSON.stringify({ filename: 'peer_del_allowed' }),
        });
        assert.equal(allowedDel.status, 200);
        assert.equal(fs.existsSync(allowedDir), false);
      });
    } finally {
      stateStore.removeTargetedFile('peer_del_protected/alice_only.txt');
      fs.rmSync(protectedDir, { recursive: true, force: true });
      fs.rmSync(allowedDir, { recursive: true, force: true });
    }
  });

  it('normalizes relative paths in linear time without polynomial regex backtracking', () => {
    assert.equal(normalizeRelPath(''), '');
    assert.equal(normalizeRelPath(null), '');
    assert.equal(normalizeRelPath('///'), '');
    assert.equal(normalizeRelPath('\\folder\\sub\\file.txt\\'), 'folder/sub/file.txt');
    assert.equal(normalizeRelPath('///a/b/c///'), 'a/b/c');

    const pathological = `a${'/'.repeat(50_000)}b`;
    const t0 = performance.now();
    const out = normalizeRelPath(pathological);
    const elapsedMs = performance.now() - t0;
    assert.equal(out, pathological);
    assert.ok(elapsedMs < 50, `Expected linear-time normalization (<50ms), took ${elapsedMs.toFixed(2)}ms`);
  });
});
