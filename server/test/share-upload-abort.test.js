const { describe, it, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TEST_ROOT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-share-upload-abort-test-'));
const UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_UPLOADS_DIR = UPLOADS_DIR;
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const { app, stateStore, BOOT_HOST_SECRET } = require('../index');
const { clearShareLinks, getShareLinkById } = require('../security/shareLinks');
const { resetShareLinkRateLimiters } = require('../routes/shareLinks');
const { resetPinAttempts } = require('../security/deviceRegistry');
const { clearSecurityEvents } = require('../middleware/auth');

after(async () => {
  try { await stateStore?.writeQueue; } catch (_) {}
  try { fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true }); } catch (_) {}
});

function listFilesRecursive(rootDir, baseDir = rootDir) {
  if (!fs.existsSync(rootDir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listFilesRecursive(full, baseDir));
    } else {
      results.push(path.relative(baseDir, full).replace(/\\/g, '/'));
    }
  }
  return results.sort();
}

describe('Receive-via-Link nested folder upload, batching, and client abort cleanup', () => {
  let server;

  beforeEach(() => {
    clearShareLinks();
    resetShareLinkRateLimiters();
    clearSecurityEvents();
    resetPinAttempts('127.0.0.1');
    fs.rmSync(UPLOADS_DIR, { recursive: true, force: true });
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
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
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      await fn(baseUrl, port);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }

  async function createReceiveLink(baseUrl, options = {}) {
    const res = await fetch(`${baseUrl}/api/share-links`, {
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

  it('preserves nested folder paths across two batches (250 files) on a multi-use receive link', async () => {
    await withServer(async (baseUrl) => {
      const created = await createReceiveLink(baseUrl, { singleUse: false, autoAccept: true });
      const link = getShareLinkById(created.id);
      assert.ok(link && link.dropFolder);

      const allEntries = [];
      for (let i = 0; i < 250; i += 1) {
        const sub = i % 2 === 0 ? 'Design-Assets/images' : 'Design-Assets/specs/nested';
        allEntries.push({
          relPath: `${sub}/item-${String(i).padStart(3, '0')}.txt`,
          content: `payload-${i}`,
        });
      }

      const batches = [allEntries.slice(0, 200), allEntries.slice(200)];
      for (const batch of batches) {
        const formData = new FormData();
        formData.append('paths', JSON.stringify(batch.map((b) => b.relPath)));
        for (const item of batch) {
          formData.append('files', new Blob([item.content], { type: 'text/plain' }), path.basename(item.relPath));
        }

        const res = await fetch(`${baseUrl}/api/share/${encodeURIComponent(created.token)}/upload`, {
          method: 'POST',
          headers: { 'x-airbridge-simulated-peer': 'true' },
          body: formData,
        });
        assert.equal(res.status, 201);
        const body = await res.json();
        assert.equal(body.uploadedCount, batch.length);
      }

      const dropDir = path.join(UPLOADS_DIR, link.dropFolder);
      const savedFiles = listFilesRecursive(dropDir);
      assert.equal(savedFiles.length, 250);
      assert.ok(savedFiles.includes('Design-Assets/images/item-000.txt'));
      assert.ok(savedFiles.includes('Design-Assets/specs/nested/item-249.txt'));
    });
  });

  it('enforces PIN access and host approval headers on every batch of a multi-batch receive upload', async () => {
    await withServer(async (baseUrl) => {
      const created = await createReceiveLink(baseUrl, {
        requirePin: true,
        pin: '4321',
        autoAccept: false,
        singleUse: false,
      });

      // Verify PIN
      const verifyRes = await fetch(`${baseUrl}/api/share/${encodeURIComponent(created.token)}/verify`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': 'true',
        },
        body: JSON.stringify({ pin: '4321' }),
      });
      assert.equal(verifyRes.status, 200);
      const { accessToken } = await verifyRes.json();
      assert.ok(accessToken);

      // Request host approval
      const reqRes = await fetch(`${baseUrl}/api/share/${encodeURIComponent(created.token)}/request-access`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': 'true',
          'x-airbridge-share-access': accessToken,
        },
        body: JSON.stringify({
          action: 'upload',
          itemIndex: null,
          fileNames: ['Project/a.txt', 'Project/b.txt'],
          totalSize: 20,
        }),
      });
      assert.equal(reqRes.status, 202);
      const { requestId } = await reqRes.json();

      // Host approves
      const decideRes = await fetch(`${baseUrl}/api/share-links/${encodeURIComponent(created.id)}/requests/${encodeURIComponent(requestId)}/decision`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ decision: 'approve' }),
      });
      assert.equal(decideRes.status, 200);

      const statusRes = await fetch(`${baseUrl}/api/share/${encodeURIComponent(created.token)}/request-status/${encodeURIComponent(requestId)}`, {
        headers: {
          'x-airbridge-simulated-peer': 'true',
          'x-airbridge-share-access': accessToken,
        },
      });
      assert.equal(statusRes.status, 200);
      const { approvalToken } = await statusRes.json();
      assert.ok(approvalToken);

      const makeBatchForm = (relPath, body) => {
        const fd = new FormData();
        fd.append('paths', JSON.stringify([relPath]));
        fd.append('files', new Blob([body], { type: 'text/plain' }), path.basename(relPath));
        return fd;
      };

      // Batch 1 with both headers succeeds
      const batch1 = await fetch(`${baseUrl}/api/share/${encodeURIComponent(created.token)}/upload`, {
        method: 'POST',
        headers: {
          'x-airbridge-simulated-peer': 'true',
          'x-airbridge-share-access': accessToken,
          'x-airbridge-share-approval': approvalToken,
        },
        body: makeBatchForm('Project/a.txt', 'hello-a'),
      });
      assert.equal(batch1.status, 201);

      // Batch 2 missing approval header is rejected with 403
      const batch2MissingApproval = await fetch(`${baseUrl}/api/share/${encodeURIComponent(created.token)}/upload`, {
        method: 'POST',
        headers: {
          'x-airbridge-simulated-peer': 'true',
          'x-airbridge-share-access': accessToken,
        },
        body: makeBatchForm('Project/b.txt', 'hello-b'),
      });
      assert.equal(batch2MissingApproval.status, 403);

      // Batch 2 missing PIN access header is rejected with 401
      const batch2MissingPin = await fetch(`${baseUrl}/api/share/${encodeURIComponent(created.token)}/upload`, {
        method: 'POST',
        headers: {
          'x-airbridge-simulated-peer': 'true',
          'x-airbridge-share-approval': approvalToken,
        },
        body: makeBatchForm('Project/b.txt', 'hello-b'),
      });
      assert.equal(batch2MissingPin.status, 401);

      // Batch 2 with both headers succeeds
      const batch2 = await fetch(`${baseUrl}/api/share/${encodeURIComponent(created.token)}/upload`, {
        method: 'POST',
        headers: {
          'x-airbridge-simulated-peer': 'true',
          'x-airbridge-share-access': accessToken,
          'x-airbridge-share-approval': approvalToken,
        },
        body: makeBatchForm('Project/b.txt', 'hello-b'),
      });
      assert.equal(batch2.status, 201);
    });
  });

  it('unlinks partial files and does not consume a single-use link when the client aborts mid-upload', async () => {
    await withServer(async (baseUrl, port) => {
      const created = await createReceiveLink(baseUrl, { singleUse: true, autoAccept: true });
      const link = getShareLinkById(created.id);
      assert.ok(link && link.dropFolder);
      const dropDir = path.join(UPLOADS_DIR, link.dropFolder);

      const boundary = '----AirBridgeAbortTestBoundary999';
      const pathsField =
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="paths"\r\n\r\n` +
        `${JSON.stringify(['CanceledFolder/first.txt', 'CanceledFolder/sub/large.bin'])}\r\n`;
      const firstFilePart =
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="files"; filename="first.txt"\r\n` +
        `Content-Type: text/plain\r\n\r\n` +
        `first-file-complete-body\r\n`;
      const secondFileHeader =
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="files"; filename="large.bin"\r\n` +
        `Content-Type: application/octet-stream\r\n\r\n`;
      const partialChunk = Buffer.alloc(64 * 1024, 0x41);
      const declaredTotalLength =
        Buffer.byteLength(pathsField) +
        Buffer.byteLength(firstFilePart) +
        Buffer.byteLength(secondFileHeader) +
        5 * 1024 * 1024; // Claim 5 MB so server waits for more bytes

      await new Promise((resolve) => {
        const req = http.request({
          hostname: '127.0.0.1',
          port,
          path: `/api/share/${encodeURIComponent(created.token)}/upload`,
          method: 'POST',
          headers: {
            'Content-Type': `multipart/form-data; boundary=${boundary}`,
            'Content-Length': String(declaredTotalLength),
            'x-airbridge-simulated-peer': 'true',
          },
        });
        req.on('error', () => resolve());
        req.on('close', () => resolve());

        req.write(pathsField);
        req.write(firstFilePart);
        req.write(secondFileHeader);
        req.write(partialChunk);

        // Wait briefly so multer writes first.txt and begins writing large.bin, then abort
        setTimeout(() => {
          req.destroy();
        }, 80);
      });

      // Allow server abort cleanup and follow-up sweep to finish
      await new Promise((resolve) => setTimeout(resolve, 200));

      // Drop folder should have zero orphaned partial or completed files from the aborted request
      const remainingFiles = listFilesRecursive(dropDir);
      assert.deepEqual(remainingFiles, [], `Expected no orphaned files after abort, found: ${remainingFiles.join(', ')}`);

      // Single-use link must NOT have been consumed
      assert.equal(link.uploadCount, 0);

      // A subsequent legitimate upload on the same single-use link must still succeed
      const retryForm = new FormData();
      retryForm.append('paths', JSON.stringify(['CanceledFolder/first.txt']));
      retryForm.append('files', new Blob(['retry-success'], { type: 'text/plain' }), 'first.txt');

      const retryRes = await fetch(`${baseUrl}/api/share/${encodeURIComponent(created.token)}/upload`, {
        method: 'POST',
        headers: { 'x-airbridge-simulated-peer': 'true' },
        body: retryForm,
      });
      assert.equal(retryRes.status, 201);
      const retryBody = await retryRes.json();
      assert.equal(retryBody.uploadedCount, 1);

      const finalFiles = listFilesRecursive(dropDir);
      assert.deepEqual(finalFiles, ['CanceledFolder/first.txt']);
      assert.equal(link.uploadCount, 1);
    });
  });
});
