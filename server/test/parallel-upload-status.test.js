const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const multer = require('multer');

const TEST_ROOT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-parallel-status-'));
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const { app, stateStore, UPLOADS_DIR } = require('../index');
const { createFilesRouter } = require('../routes/files');
const { issueDeviceToken } = require('../middleware/auth');

after(async () => {
  try { await stateStore?.writeQueue; } catch (_) {}
  try { fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true }); } catch (_) {}
});

function buildMultipartBody(fields, chunk, filename) {
  const boundary = '----AirBridgeStatusTest' + Math.random().toString(16).slice(2);
  const parts = [];
  for (const [name, value] of Object.entries(fields)) {
    if (value === undefined || value === null) continue;
    parts.push(Buffer.from(
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="${name}"\r\n\r\n` +
      `${value}\r\n`
    ));
  }
  const chunkBuf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
  parts.push(Buffer.from(
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="chunk"; filename="${filename}"\r\n` +
    `Content-Type: application/octet-stream\r\n\r\n`
  ));
  parts.push(chunkBuf);
  parts.push(Buffer.from(`\r\n--${boundary}--\r\n`));
  return {
    boundary,
    body: Buffer.concat(parts),
  };
}

let loopbackAliasSupported = null;
function supportsLoopbackAliases() {
  if (loopbackAliasSupported !== null) return Promise.resolve(loopbackAliasSupported);
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', () => {
      loopbackAliasSupported = false;
      resolve(false);
    });
    probe.listen(0, '127.0.0.2', () => {
      loopbackAliasSupported = true;
      probe.close(() => resolve(true));
    });
  });
}

function createLoopbackAwareServer(handler) {
  return http.createServer((req, res) => {
    const aliasIp = req.headers['x-test-local-ip'];
    if (typeof aliasIp === 'string' && aliasIp) {
      delete req.headers['x-test-local-ip'];
      Object.defineProperty(req.socket, 'remoteAddress', {
        value: aliasIp,
        configurable: true,
      });
    }
    handler(req, res);
  });
}

function sendHttpRequest({ host = '127.0.0.1', port, method = 'GET', path: reqPath, localAddress, headers = {}, body = null }) {
  return supportsLoopbackAliases().then((canBindAlias) => new Promise((resolve, reject) => {
    const reqHeaders = { ...headers };
    const useNativeLocal = !localAddress || localAddress === '127.0.0.1' || canBindAlias;
    if (!useNativeLocal) {
      reqHeaders['x-test-local-ip'] = localAddress;
    }
    const req = http.request({
      host,
      port,
      method,
      path: reqPath,
      localAddress: useNativeLocal ? localAddress : undefined,
      agent: useNativeLocal ? undefined : false,
      headers: reqHeaders,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (_) {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  }));
}

function postParallelChunk({
  port,
  localAddress,
  headers = {},
  fileId,
  chunkIndex = 0,
  totalChunks = 3,
  chunkSize = 4,
  filename = 'archive.bin',
  relativePath = 'archive.bin',
  fileSize = 12,
  payload = 'AAAA',
}) {
  const { boundary, body } = buildMultipartBody({
    fileId,
    chunkIndex: String(chunkIndex),
    totalChunks: String(totalChunks),
    chunkSize: String(chunkSize),
    filename,
    relativePath,
    fileSize: String(fileSize),
  }, payload, filename);

  return sendHttpRequest({
    port,
    method: 'POST',
    path: '/api/upload-parallel',
    localAddress,
    headers: {
      ...headers,
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
      'Content-Length': String(body.length),
    },
    body,
  });
}

function peerHeaders(deviceId, extra = {}) {
  const headers = {
    'X-AirBridge-Simulated-Peer': '1',
    ...extra,
  };
  if (deviceId) {
    headers['X-AirBridge-Device-Id'] = deviceId;
    headers['X-AirBridge-Device-Token'] = issueDeviceToken(deviceId);
  }
  return headers;
}

describe('Parallel Chunk Upload Status Endpoint & Idle Cleanup', () => {
  it('validates fileId format, enforces isTransferOwner, returns sorted receivedChunks, and reports completion', async () => {
    const server = createLoopbackAwareServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    try {
      // Invalid / too-short / traversal fileIds are rejected with 400
      for (const badId of ['ab', 'bad.id', 'bad..id', encodeURIComponent('../etc')]) {
        const badRes = await sendHttpRequest({
          port,
          path: `/api/upload-parallel/${badId}/status`,
          headers: peerHeaders('dev_status_owner'),
        });
        assert.equal(badRes.status, 400, `Expected 400 for bad fileId ${badId}`);
      }

      const fileId = 'chunk_status_resume_01';

      // Unknown fileId returns exists: false
      const initial = await sendHttpRequest({
        port,
        localAddress: '127.0.0.1',
        path: `/api/upload-parallel/${fileId}/status`,
        headers: peerHeaders('dev_status_owner'),
      });
      assert.equal(initial.status, 200);
      assert.equal(initial.json.exists, false);
      assert.equal(initial.json.completed, false);
      assert.deepEqual(initial.json.receivedChunks, []);

      // Upload chunks 2 and 0 out of order
      assert.equal((await postParallelChunk({
        port,
        localAddress: '127.0.0.1',
        headers: peerHeaders('dev_status_owner'),
        fileId,
        chunkIndex: 2,
        totalChunks: 3,
        chunkSize: 4,
        fileSize: 12,
        payload: 'CCCC',
      })).status, 200);

      assert.equal((await postParallelChunk({
        port,
        localAddress: '127.0.0.1',
        headers: peerHeaders('dev_status_owner'),
        fileId,
        chunkIndex: 0,
        totalChunks: 3,
        chunkSize: 4,
        fileSize: 12,
        payload: 'AAAA',
      })).status, 200);

      // Owner sees sorted receivedChunks [0, 2]
      const midStatus = await sendHttpRequest({
        port,
        localAddress: '127.0.0.1',
        path: `/api/upload-parallel/${fileId}/status`,
        headers: peerHeaders('dev_status_owner'),
      });
      assert.equal(midStatus.status, 200);
      assert.equal(midStatus.json.exists, true);
      assert.equal(midStatus.json.completed, false);
      assert.deepEqual(midStatus.json.receivedChunks, [0, 2]);
      assert.equal(midStatus.json.totalChunks, 3);
      assert.equal(midStatus.json.chunkSize, 4);
      assert.equal(midStatus.json.fileSize, 12);

      // Different peer (different IP / deviceId) gets 403
      const otherPeerStatus = await sendHttpRequest({
        port,
        localAddress: '127.0.0.2',
        path: `/api/upload-parallel/${fileId}/status`,
        headers: peerHeaders('dev_other_peer'),
      });
      assert.equal(otherPeerStatus.status, 403);

      // Same IP but different deviceId gets 403
      const sameIpOtherDevice = await sendHttpRequest({
        port,
        localAddress: '127.0.0.1',
        path: `/api/upload-parallel/${fileId}/status`,
        headers: peerHeaders('dev_other_peer'),
      });
      assert.equal(sameIpOtherDevice.status, 403);

      // Upload final missing chunk 1 to complete
      const finalRes = await postParallelChunk({
        port,
        localAddress: '127.0.0.1',
        headers: peerHeaders('dev_status_owner'),
        fileId,
        chunkIndex: 1,
        totalChunks: 3,
        chunkSize: 4,
        fileSize: 12,
        payload: 'BBBB',
      });
      assert.equal(finalRes.status, 200);
      assert.equal(finalRes.json.completed, true);
      assert.equal(fs.readFileSync(path.join(UPLOADS_DIR, 'archive.bin'), 'utf8'), 'AAAABBBBCCCC');

      // Owner sees completed: true with file metadata
      const doneStatus = await sendHttpRequest({
        port,
        localAddress: '127.0.0.1',
        path: `/api/upload-parallel/${fileId}/status`,
        headers: peerHeaders('dev_status_owner'),
      });
      assert.equal(doneStatus.status, 200);
      assert.equal(doneStatus.json.exists, true);
      assert.equal(doneStatus.json.completed, true);
      assert.deepEqual(doneStatus.json.receivedChunks, [0, 1, 2]);
      assert.equal(doneStatus.json.file.size, 12);

      // Different peer still gets 403 on completed transfer status
      const otherCompletedStatus = await sendHttpRequest({
        port,
        localAddress: '127.0.0.2',
        path: `/api/upload-parallel/${fileId}/status`,
        headers: peerHeaders('dev_other_peer'),
      });
      assert.equal(otherCompletedStatus.status, 403);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('reaps abandoned .part files after idle timeout and allows clean fallback upload from chunk 0', async () => {
    const customUploadsDir = path.join(TEST_ROOT_DIR, 'idle-uploads');
    const customChunksDir = path.join(TEST_ROOT_DIR, 'idle-chunks');
    fs.mkdirSync(customUploadsDir, { recursive: true });
    fs.mkdirSync(customChunksDir, { recursive: true });

    const chunkUpload = multer({
      storage: multer.diskStorage({
        destination: (_req, _file, cb) => cb(null, customChunksDir),
        filename: (_req, _file, cb) => cb(null, `chunk_${Date.now()}_${crypto.randomBytes(8).toString('hex')}.tmp`),
      }),
    });

    const routerApp = express();
    routerApp.use('/api', createFilesRouter({
      UPLOADS_DIR: customUploadsDir,
      CHUNKS_TEMP_DIR: customChunksDir,
      upload: chunkUpload,
      chunkUpload,
      broadcastFilesUploaded: () => {},
      broadcast: () => {},
      isMac: false,
      isWindows: false,
      stateStore: { getState: () => ({ roomSettings: { allowUploads: true } }), save: () => {} },
      parallelTransferIdleTimeoutMs: 80,
      parallelTransferCleanupIntervalMs: 30,
    }));

    const server = http.createServer(routerApp);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    try {
      const fileId = 'chunk_idle_expire_01';
      const chunk0 = await postParallelChunk({
        port,
        fileId,
        chunkIndex: 0,
        totalChunks: 2,
        chunkSize: 4,
        filename: 'expire.bin',
        relativePath: 'expire.bin',
        fileSize: 8,
        payload: '1111',
      });
      assert.equal(chunk0.status, 200);

      const partPath = path.join(customUploadsDir, `.expire.bin.${fileId}.part`);
      assert.equal(fs.existsSync(partPath), true);

      // Wait for idle cleanup loop to reap the abandoned .part file
      const deadline = Date.now() + 2000;
      while (fs.existsSync(partPath) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(fs.existsSync(partPath), false, 'Abandoned .part file should be deleted after idle timeout');

      // Status endpoint now reports exists: false
      const expiredStatus = await sendHttpRequest({
        port,
        path: `/api/upload-parallel/${fileId}/status`,
      });
      assert.equal(expiredStatus.status, 200);
      assert.equal(expiredStatus.json.exists, false);
      assert.deepEqual(expiredStatus.json.receivedChunks, []);

      // Subsequent Retry falls back cleanly to uploading from chunk 0
      assert.equal((await postParallelChunk({
        port,
        fileId,
        chunkIndex: 0,
        totalChunks: 2,
        chunkSize: 4,
        filename: 'expire.bin',
        relativePath: 'expire.bin',
        fileSize: 8,
        payload: 'AAAA',
      })).status, 200);
      const complete = await postParallelChunk({
        port,
        fileId,
        chunkIndex: 1,
        totalChunks: 2,
        chunkSize: 4,
        filename: 'expire.bin',
        relativePath: 'expire.bin',
        fileSize: 8,
        payload: 'BBBB',
      });
      assert.equal(complete.status, 200);
      assert.equal(complete.json.completed, true);
      assert.equal(fs.readFileSync(path.join(customUploadsDir, 'expire.bin'), 'utf8'), 'AAAABBBB');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
