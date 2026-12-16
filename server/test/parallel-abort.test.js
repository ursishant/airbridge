const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-abort-'));
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(root, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(root, 'data');
const { app, stateStore } = require('../index');

after(async () => {
  await stateStore.writeQueue;
  fs.rmSync(root, { recursive: true, force: true });
});

test('aborting an active parallel upload removes .part immediately and rejects late chunks', async () => {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  async function sendChunk(fileId, chunkIndex, totalChunks, payload, filename = 'video.bin') {
    const form = new FormData();
    for (const [key, value] of Object.entries({
      fileId,
      chunkIndex: String(chunkIndex),
      totalChunks: String(totalChunks),
      chunkSize: '4',
      filename,
      relativePath: filename,
      fileSize: String(totalChunks * 4),
    })) {
      form.append(key, value);
    }
    form.append('chunk', new Blob([payload]), filename);
    return fetch(`${baseUrl}/api/upload-parallel`, { method: 'POST', body: form });
  }

  try {
    const fileId = 'abort_active_001';
    const first = await sendChunk(fileId, 0, 2, 'abcd');
    assert.equal(first.status, 200);

    const partPath = path.join(root, 'uploads', `.video.bin.${fileId}.part`);
    assert.equal(fs.existsSync(partPath), true);

    const abortRes = await fetch(`${baseUrl}/api/upload-parallel/abort`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileId }),
    });
    assert.equal(abortRes.status, 200);
    const abortJson = await abortRes.json();
    assert.equal(abortJson.success, true);
    assert.equal(abortJson.aborted, true);
    assert.equal(abortJson.cleaned, true);

    // .part must be removed immediately and no final file created
    assert.equal(fs.existsSync(partPath), false);
    assert.equal(fs.existsSync(path.join(root, 'uploads', 'video.bin')), false);

    // Late chunk for the same fileId must be rejected with 409 and must not recreate .part
    const late = await sendChunk(fileId, 1, 2, 'efgh');
    assert.equal(late.status, 409);
    assert.equal(fs.existsSync(partPath), false);
    assert.equal(fs.existsSync(path.join(root, 'uploads', 'video.bin')), false);

    // Pre-aborting a fileId before its first chunk arrives must also reject subsequent chunks
    const preAbortId = 'abort_early_002';
    const earlyAbort = await fetch(`${baseUrl}/api/upload-parallel/abort`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileId: preAbortId }),
    });
    assert.equal(earlyAbort.status, 200);
    const earlyJson = await earlyAbort.json();
    assert.equal(earlyJson.cleaned, false);

    const rejectedFirst = await sendChunk(preAbortId, 0, 2, 'abcd', 'early.bin');
    assert.equal(rejectedFirst.status, 409);
    assert.equal(fs.existsSync(path.join(root, 'uploads', `.early.bin.${preAbortId}.part`)), false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('abort endpoint validates fileId format and synchronizes with concurrent chunk writes', async () => {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // Invalid fileId formats
    for (const badId of ['', 'ab', 'a'.repeat(130)]) {
      const res = await fetch(`${baseUrl}/api/upload-parallel/abort`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fileId: badId }),
      });
      assert.equal(res.status, 400);
    }

    // Concurrent multi-MB chunk write + immediate abort should drain cleanly without EBADF
    const fileId = 'abort_concurrent_003';
    const chunkSize = 2 * 1024 * 1024;
    const chunkBuf = Buffer.alloc(chunkSize, 0x41);

    const makeForm = (idx) => {
      const form = new FormData();
      for (const [k, v] of Object.entries({
        fileId,
        chunkIndex: String(idx),
        totalChunks: '3',
        chunkSize: String(chunkSize),
        filename: 'big.bin',
        relativePath: 'big.bin',
        fileSize: String(chunkSize * 3),
      })) {
        form.append(k, v);
      }
      form.append('chunk', new Blob([chunkBuf]), 'big.bin');
      return form;
    };

    const chunk0 = await fetch(`${baseUrl}/api/upload-parallel`, { method: 'POST', body: makeForm(0) });
    assert.equal(chunk0.status, 200);

    const [chunk1Res, abortRes] = await Promise.all([
      fetch(`${baseUrl}/api/upload-parallel`, { method: 'POST', body: makeForm(1) }),
      fetch(`${baseUrl}/api/upload-parallel/abort`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fileId }),
      }),
    ]);

    assert.ok([200, 409].includes(chunk1Res.status), `unexpected chunk1 status: ${chunk1Res.status}`);
    assert.equal(abortRes.status, 200);
    assert.equal(fs.existsSync(path.join(root, 'uploads', `.big.bin.${fileId}.part`)), false);
    assert.equal(fs.existsSync(path.join(root, 'uploads', 'big.bin')), false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
