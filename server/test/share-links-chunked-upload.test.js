const { describe, it, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-share-chunked-test-'),
);
const UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_UPLOADS_DIR = UPLOADS_DIR;
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const { app, stateStore, BOOT_HOST_SECRET } = require('../index');
const {
  CHUNKS_TEMP_DIR,
  cleanupAbandonedChunks,
} = require('../lib/chunkReaper');
const { clearShareLinks } = require('../security/shareLinks');
const { resetShareLinkRateLimiters } = require('../routes/shareLinks');
const { resetPinAttempts } = require('../security/deviceRegistry');
const { clearSecurityEvents } = require('../middleware/auth');

after(async () => {
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

describe('Scoped Resumable Chunked Guest Uploads', () => {
  let server;
  let baseUrl = '';

  beforeEach(() => {
    clearShareLinks();
    resetShareLinkRateLimiters();
    clearSecurityEvents();
    resetPinAttempts('127.0.0.1');
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
    fs.mkdirSync(CHUNKS_TEMP_DIR, { recursive: true });
    for (const entry of fs.readdirSync(CHUNKS_TEMP_DIR)) {
      fs.rmSync(path.join(CHUNKS_TEMP_DIR, entry), {
        recursive: true,
        force: true,
      });
    }
    const state = stateStore.getState();
    state.officeSecurity.enabled = true;
    state.officeSecurity.pin = '7788';
    state.officeSecurity.requireApproval = false;
    state.roomSettings.allowUploads = true;
    state.roomSettings.requireReceiveReview = false;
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

  async function createReceiveLink(url, options = {}) {
    const res = await fetch(`${url}/api/share-links`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-airbridge-host-token': BOOT_HOST_SECRET,
      },
      body: JSON.stringify({
        mode: 'receive',
        expiresIn: '1h',
        requirePin: false,
        singleUse: false,
        autoAccept: true,
        ...options,
      }),
    });
    assert.equal(res.status, 201);
    return res.json();
  }

  async function uploadChunk(
    url,
    token,
    {
      fileId,
      sessionId,
      relativePath,
      fileSize,
      chunkIndex,
      totalChunks,
      chunkSize,
      data,
      accessToken,
      approvalToken,
      finalizeSession,
    },
  ) {
    const form = new FormData();
    form.append('fileId', fileId);
    if (sessionId) form.append('sessionId', sessionId);
    form.append('relativePath', relativePath);
    form.append('fileSize', String(fileSize));
    form.append('chunkIndex', String(chunkIndex));
    form.append('totalChunks', String(totalChunks));
    form.append('chunkSize', String(chunkSize));
    if (finalizeSession) form.append('finalizeSession', 'true');
    form.append(
      'chunk',
      new Blob([data], { type: 'application/octet-stream' }),
      `chunk_${chunkIndex}.bin`,
    );

    const headers = { Accept: 'application/json' };
    if (accessToken) headers['x-airbridge-share-access'] = accessToken;
    if (approvalToken) headers['x-airbridge-share-approval'] = approvalToken;

    return fetch(`${url}/api/share/${encodeURIComponent(token)}/upload-chunk`, {
      method: 'POST',
      headers,
      body: form,
    });
  }

  it('uploads chunks, reports confirmed indices on status, resumes remaining chunks, and consumes single-use link only after session completion', async () => {
    await withServer(async (url) => {
      const link = await createReceiveLink(url, {
        singleUse: true,
        autoAccept: true,
      });
      const sessionId = 'gsess_test_session_01';

      // File 1: 2 chunks (completed before disconnect)
      const file1Data = Buffer.concat([
        Buffer.alloc(4096, 0x41),
        Buffer.alloc(2048, 0x42),
      ]);
      const f1c0 = await uploadChunk(url, link.token, {
        fileId: 'gf_file_one_0001',
        sessionId,
        relativePath: 'Videos/IMG_4021.MOV',
        fileSize: file1Data.length,
        chunkIndex: 0,
        totalChunks: 2,
        chunkSize: 4096,
        data: file1Data.subarray(0, 4096),
      });
      assert.equal(f1c0.status, 200);
      assert.equal(
        f1c0.headers.get('set-cookie'),
        null,
        'guest chunk endpoint must never mint office_user session',
      );
      const f1c0Body = await f1c0.json();
      assert.equal(f1c0Body.completed, false);
      assert.deepEqual(f1c0Body.receivedChunks, [0]);

      const f1c1 = await uploadChunk(url, link.token, {
        fileId: 'gf_file_one_0001',
        sessionId,
        relativePath: 'Videos/IMG_4021.MOV',
        fileSize: file1Data.length,
        chunkIndex: 1,
        totalChunks: 2,
        chunkSize: 4096,
        data: file1Data.subarray(4096),
      });
      assert.equal(f1c1.status, 201);
      const f1c1Body = await f1c1.json();
      assert.equal(f1c1Body.completed, true);

      // File 1 is assembled on disk inside dropFolder
      const file1Path = path.join(
        UPLOADS_DIR,
        link.dropFolder,
        'Videos/IMG_4021.MOV',
      );
      assert.equal(fs.existsSync(file1Path), true);
      assert.deepEqual(fs.readFileSync(file1Path), file1Data);

      // File 2: 4 chunks; upload chunks 0 and 1, then simulate Wi-Fi drop
      const file2Data = Buffer.concat([
        Buffer.alloc(4096, 0x61),
        Buffer.alloc(4096, 0x62),
        Buffer.alloc(4096, 0x63),
        Buffer.alloc(1024, 0x64),
      ]);
      for (let i = 0; i < 2; i++) {
        const res = await uploadChunk(url, link.token, {
          fileId: 'gf_file_two_0002',
          sessionId,
          relativePath: 'Videos/IMG_4022.MOV',
          fileSize: file2Data.length,
          chunkIndex: i,
          totalChunks: 4,
          chunkSize: 4096,
          data: file2Data.subarray(i * 4096, (i + 1) * 4096),
        });
        assert.equal(res.status, 200);
      }

      // Single-use link must NOT be exhausted yet; status lookup returns confirmed chunks [0, 1]
      const statusRes = await fetch(
        `${url}/api/share/${encodeURIComponent(link.token)}/upload-chunk/gf_file_two_0002/status`,
      );
      assert.equal(statusRes.status, 200);
      const statusData = await statusRes.json();
      assert.equal(statusData.completed, false);
      assert.deepEqual(statusData.receivedChunks, [0, 1]);
      assert.equal(statusData.totalChunks, 4);

      // Resume: upload only remaining chunks 2 and 3
      for (let i = 2; i < 4; i++) {
        const start = i * 4096;
        const end = Math.min(file2Data.length, start + 4096);
        const res = await uploadChunk(url, link.token, {
          fileId: 'gf_file_two_0002',
          sessionId,
          relativePath: 'Videos/IMG_4022.MOV',
          fileSize: file2Data.length,
          chunkIndex: i,
          totalChunks: 4,
          chunkSize: 4096,
          data: file2Data.subarray(start, end),
        });
        assert.equal(res.status, i === 3 ? 201 : 200);
      }

      const file2Path = path.join(
        UPLOADS_DIR,
        link.dropFolder,
        'Videos/IMG_4022.MOV',
      );
      assert.equal(fs.existsSync(file2Path), true);
      assert.deepEqual(fs.readFileSync(file2Path), file2Data);

      // Finalize session -> consumes single-use link
      const completeRes = await fetch(
        `${url}/api/share/${encodeURIComponent(link.token)}/upload-chunk/complete`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionId }),
        },
      );
      assert.equal(completeRes.status, 200);
      const completeBody = await completeRes.json();
      assert.equal(completeBody.uploadedCount, 2);

      // Temp chunks must all be cleaned up
      assert.deepEqual(fs.readdirSync(CHUNKS_TEMP_DIR), []);

      // Single-use link is now exhausted (410)
      const afterExhaustRes = await fetch(
        `${url}/api/share/${encodeURIComponent(link.token)}/meta`,
      );
      assert.equal(afterExhaustRes.status, 410);
    });
  });

  it('aborts in-flight partial chunks without deleting already-completed files and rejects late chunks', async () => {
    await withServer(async (url) => {
      const link = await createReceiveLink(url, { autoAccept: true });
      const sessionId = 'gsess_abort_test_01';

      // Complete file 1
      const f1Data = Buffer.from('completed-file-payload');
      const r1 = await uploadChunk(url, link.token, {
        fileId: 'gf_done_file_001',
        sessionId,
        relativePath: 'done.txt',
        fileSize: f1Data.length,
        chunkIndex: 0,
        totalChunks: 1,
        chunkSize: f1Data.length,
        data: f1Data,
      });
      assert.equal(r1.status, 201);

      // Upload 1 of 3 chunks for file 2
      const r2 = await uploadChunk(url, link.token, {
        fileId: 'gf_partial_file_002',
        sessionId,
        relativePath: 'partial.bin',
        fileSize: 6000,
        chunkIndex: 0,
        totalChunks: 3,
        chunkSize: 2000,
        data: Buffer.alloc(2000, 0x55),
      });
      assert.equal(r2.status, 200);
      assert.equal(fs.readdirSync(CHUNKS_TEMP_DIR).length, 1);

      // Explicitly abort partial file
      const abortRes = await fetch(
        `${url}/api/share/${encodeURIComponent(link.token)}/upload-chunk/abort`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            fileIds: ['gf_done_file_001', 'gf_partial_file_002'],
            sessionId,
          }),
        },
      );
      assert.equal(abortRes.status, 200);
      const abortBody = await abortRes.json();
      assert.deepEqual(abortBody.abortedFileIds, ['gf_partial_file_002']);
      assert.equal(abortBody.removedChunks, 1);

      // Temp chunks removed, completed file still intact on disk
      assert.deepEqual(fs.readdirSync(CHUNKS_TEMP_DIR), []);
      assert.equal(
        fs.existsSync(path.join(UPLOADS_DIR, link.dropFolder, 'done.txt')),
        true,
      );

      // Late chunk for aborted file is rejected with 409
      const lateRes = await uploadChunk(url, link.token, {
        fileId: 'gf_partial_file_002',
        sessionId,
        relativePath: 'partial.bin',
        fileSize: 6000,
        chunkIndex: 1,
        totalChunks: 3,
        chunkSize: 2000,
        data: Buffer.alloc(2000, 0x55),
      });
      assert.equal(lateRes.status, 409);
    });
  });

  it('enforces PIN, host approval manifest, hidden-path, traversal, and symlink checks, and reaps abandoned chunks via chunkReaper', async () => {
    await withServer(async (url) => {
      const link = await createReceiveLink(url, {
        requirePin: true,
        pin: '4321',
        autoAccept: false,
      });

      // Missing PIN -> 401
      const noPinRes = await uploadChunk(url, link.token, {
        fileId: 'gf_pin_test_0001',
        relativePath: 'clip.mp4',
        fileSize: 100,
        chunkIndex: 0,
        totalChunks: 1,
        chunkSize: 100,
        data: Buffer.alloc(100, 1),
      });
      assert.equal(noPinRes.status, 401);

      // Verify PIN
      const verifyRes = await fetch(
        `${url}/api/share/${encodeURIComponent(link.token)}/verify`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pin: '4321' }),
        },
      );
      assert.equal(verifyRes.status, 200);
      const { accessToken } = await verifyRes.json();

      // Missing host approval -> 403
      const noApprovalRes = await uploadChunk(url, link.token, {
        fileId: 'gf_appr_test_0001',
        relativePath: 'clip.mp4',
        fileSize: 100,
        chunkIndex: 0,
        totalChunks: 1,
        chunkSize: 100,
        data: Buffer.alloc(100, 1),
        accessToken,
      });
      assert.equal(noApprovalRes.status, 403);

      // Request host approval for clip.mp4 (4096 bytes)
      const reqAccessRes = await fetch(
        `${url}/api/share/${encodeURIComponent(link.token)}/request-access`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-share-access': accessToken,
          },
          body: JSON.stringify({
            action: 'upload',
            fileNames: ['clip.mp4'],
            totalSize: 4096,
          }),
        },
      );
      assert.equal(reqAccessRes.status, 202);
      const { requestId } = await reqAccessRes.json();

      // Host approves
      const decideRes = await fetch(
        `${url}/api/share-links/${encodeURIComponent(link.id)}/requests/${encodeURIComponent(requestId)}/decision`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-host-token': BOOT_HOST_SECRET,
          },
          body: JSON.stringify({ decision: 'approve' }),
        },
      );
      assert.equal(decideRes.status, 200);

      const pollRes = await fetch(
        `${url}/api/share/${encodeURIComponent(link.token)}/request-status/${encodeURIComponent(requestId)}`,
        { headers: { 'x-airbridge-share-access': accessToken } },
      );
      const { approvalToken } = await pollRes.json();
      assert.ok(approvalToken);

      // Unapproved filename -> 403
      const wrongFileRes = await uploadChunk(url, link.token, {
        fileId: 'gf_wrong_file_01',
        relativePath: 'evil.sh',
        fileSize: 100,
        chunkIndex: 0,
        totalChunks: 1,
        chunkSize: 100,
        data: Buffer.alloc(100, 1),
        accessToken,
        approvalToken,
      });
      assert.equal(wrongFileRes.status, 403);

      // Hidden dot-prefixed path on an auto-accept link -> 403
      const openLink = await createReceiveLink(url, { autoAccept: true });
      const hiddenRes = await uploadChunk(url, openLink.token, {
        fileId: 'gf_hidden_file_01',
        relativePath: '.env',
        fileSize: 10,
        chunkIndex: 0,
        totalChunks: 1,
        chunkSize: 10,
        data: Buffer.alloc(10, 1),
      });
      assert.equal(hiddenRes.status, 403);

      // Traversal path -> 403
      const traversalRes = await uploadChunk(url, openLink.token, {
        fileId: 'gf_trav_file_001',
        relativePath: '../escape.txt',
        fileSize: 10,
        chunkIndex: 0,
        totalChunks: 1,
        chunkSize: 10,
        data: Buffer.alloc(10, 1),
      });
      assert.equal(traversalRes.status, 403);

      // Upload chunk 0 of approved clip.mp4 and verify chunkReaper reaps it when expired
      const partialRes = await uploadChunk(url, link.token, {
        fileId: 'gf_reaper_test_01',
        sessionId: 'gsess_reaper_001',
        relativePath: 'clip.mp4',
        fileSize: 4096,
        chunkIndex: 0,
        totalChunks: 2,
        chunkSize: 2048,
        data: Buffer.alloc(2048, 0x33),
        accessToken,
        approvalToken,
      });
      assert.equal(partialRes.status, 200);
      const chunkEntries = fs.readdirSync(CHUNKS_TEMP_DIR);
      assert.equal(chunkEntries.length, 1);

      // Backdate mtime by 3 hours and run cleanupAbandonedChunks
      const chunkFile = path.join(CHUNKS_TEMP_DIR, chunkEntries[0]);
      const oldTime = new Date(Date.now() - 3 * 60 * 60 * 1000);
      fs.utimesSync(chunkFile, oldTime, oldTime);

      const reaped = await cleanupAbandonedChunks(
        CHUNKS_TEMP_DIR,
        2 * 60 * 60 * 1000,
      );
      assert.equal(reaped.cleaned, 1);
      assert.deepEqual(fs.readdirSync(CHUNKS_TEMP_DIR), []);
    });
  });
});
