'use strict';

const { describe, it, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-cli-e2ee-prefix-test-'),
);
const UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
const DATA_DIR = path.join(TEST_ROOT_DIR, 'data');
process.env.AIRBRIDGE_UPLOADS_DIR = UPLOADS_DIR;
process.env.AIRBRIDGE_DATA_DIR = DATA_DIR;

const { uploadFileParallel } = require('../lib/upload');
const { ABENC2_DEFAULT_CHUNK_SIZE, decryptFileAesGcm } = require('../lib/e2ee');
const { app, stateStore } = require('../../server/index');

after(async () => {
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

beforeEach(() => {
  fs.rmSync(UPLOADS_DIR, { recursive: true, force: true });
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
});

async function withLiveServer(fn) {
  const srv = http.createServer(app);
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${srv.address().port}`;
  try {
    await fn(baseUrl);
  } finally {
    if (typeof srv.closeAllConnections === 'function') {
      srv.closeAllConnections();
    }
    await new Promise((resolve) => srv.close(resolve));
  }
}

function sha256File(filePath) {
  return crypto
    .createHash('sha256')
    .update(fs.readFileSync(filePath))
    .digest('hex');
}

describe('CLI ABENC2 parallel upload frame alignment & legacy server fallback', () => {
  it('uploads a 32 MiB encrypted file with exact 1.0x disk reads, 32 frame encryptions, and byte-identical decryption', async () => {
    const plainSize = 32 * 1024 * 1024;
    const srcPath = path.join(TEST_ROOT_DIR, 'sample-32mib.bin');
    // Deterministic fast-to-generate 32 MiB buffer
    const block = crypto.randomBytes(1024 * 1024);
    const fd = fs.openSync(srcPath, 'w');
    try {
      for (let i = 0; i < 32; i++) {
        block[0] = i;
        fs.writeSync(fd, block);
      }
    } finally {
      fs.closeSync(fd);
    }
    const expectedSha256 = sha256File(srcPath);

    // Instrument fs.promises.open to count exact disk read bytes and calls on srcPath
    const origOpen = fs.promises.open;
    let totalDiskBytesRead = 0;
    let totalFrameReads = 0;
    fs.promises.open = async function patchedOpen(targetPath, ...rest) {
      const fh = await origOpen.call(this, targetPath, ...rest);
      if (path.resolve(String(targetPath)) === path.resolve(srcPath)) {
        const origRead = fh.read.bind(fh);
        fh.read = async (...args) => {
          const res = await origRead(...args);
          totalDiskBytesRead += res.bytesRead;
          if (res.bytesRead > 0) totalFrameReads += 1;
          return res;
        };
      }
      return fh;
    };

    const observedChunks = [];
    const spyingFetch = async (url, init) => {
      if (
        String(url).endsWith('/api/upload-parallel') &&
        init?.body instanceof FormData
      ) {
        observedChunks.push({
          chunkIndex: Number(init.body.get('chunkIndex')),
          totalChunks: Number(init.body.get('totalChunks')),
          chunkSize: Number(init.body.get('chunkSize')),
          prefixBytes: Number(init.body.get('prefixBytes')),
          fileSize: Number(init.body.get('fileSize')),
        });
      }
      return fetch(url, init);
    };

    try {
      await withLiveServer(async (baseUrl) => {
        const passphrase = 'aligned-32mib-passphrase';
        const result = await uploadFileParallel({
          baseUrl,
          item: {
            fullPath: srcPath,
            filename: 'sample-32mib.bin',
            relativePath: 'sample-32mib.bin',
            size: plainSize,
          },
          encrypt: true,
          passphrase,
          fetchImpl: spyingFetch,
        });

        assert.equal(result.name, 'sample-32mib.bin.abenc');
        // Exact 1.0x disk reads and 32 frame reads (1 per 1 MiB frame)
        assert.equal(totalDiskBytesRead, plainSize);
        assert.equal(totalFrameReads, 32);

        const expectedEncryptedFrameSize = ABENC2_DEFAULT_CHUNK_SIZE + 16;
        assert.equal(observedChunks.length, 8);
        for (const chunk of observedChunks) {
          assert.equal(chunk.totalChunks, 8);
          assert.equal(chunk.chunkSize, 4 * expectedEncryptedFrameSize);
          assert.ok(chunk.prefixBytes > 0);
        }

        // Verify server-assembled file decrypts back to exact original plaintext
        const uploadedPath = path.join(UPLOADS_DIR, 'sample-32mib.bin.abenc');
        const decryptedPath = path.join(TEST_ROOT_DIR, 'decrypted-32mib.bin');
        const decResult = await decryptFileAesGcm({
          inputPath: uploadedPath,
          tempOutputPath: decryptedPath,
          passphrase,
          fallbackName: 'sample-32mib.bin.abenc',
        });
        assert.equal(decResult.name, 'sample-32mib.bin');
        assert.equal(sha256File(decryptedPath), expectedSha256);
      });
    } finally {
      fs.promises.open = origOpen;
      fs.rmSync(srcPath, { force: true });
      fs.rmSync(path.join(TEST_ROOT_DIR, 'decrypted-32mib.bin'), {
        force: true,
      });
    }
  });

  it('uploads non-multiple encrypted file sizes with exact 1.0x disk reads and byte-identical decryption', async () => {
    const abencChunkSize = 64 * 1024;
    const plainBytes = crypto.randomBytes(abencChunkSize * 5 + 12345);
    const srcPath = path.join(TEST_ROOT_DIR, 'non-multiple.bin');
    fs.writeFileSync(srcPath, plainBytes);

    const origOpen = fs.promises.open;
    let totalDiskBytesRead = 0;
    fs.promises.open = async function patchedOpen(targetPath, ...rest) {
      const fh = await origOpen.call(this, targetPath, ...rest);
      if (path.resolve(String(targetPath)) === path.resolve(srcPath)) {
        const origRead = fh.read.bind(fh);
        fh.read = async (...args) => {
          const res = await origRead(...args);
          totalDiskBytesRead += res.bytesRead;
          return res;
        };
      }
      return fh;
    };

    try {
      await withLiveServer(async (baseUrl) => {
        const passphrase = 'non-mult-passphrase';
        await uploadFileParallel({
          baseUrl,
          item: {
            fullPath: srcPath,
            filename: 'non-multiple.bin',
            relativePath: 'non-multiple.bin',
            size: plainBytes.length,
          },
          chunkSizeBytes: 128 * 1024,
          abencChunkSize,
          encrypt: true,
          passphrase,
        });

        assert.equal(totalDiskBytesRead, plainBytes.length);

        const uploadedPath = path.join(UPLOADS_DIR, 'non-multiple.bin.abenc');
        const decryptedPath = path.join(
          TEST_ROOT_DIR,
          'decrypted-non-multiple.bin',
        );
        await decryptFileAesGcm({
          inputPath: uploadedPath,
          tempOutputPath: decryptedPath,
          passphrase,
          fallbackName: 'non-multiple.bin.abenc',
        });
        assert.ok(fs.readFileSync(decryptedPath).equals(plainBytes));
      });
    } finally {
      fs.promises.open = origOpen;
      fs.rmSync(srcPath, { force: true });
      fs.rmSync(path.join(TEST_ROOT_DIR, 'decrypted-non-multiple.bin'), {
        force: true,
      });
    }
  });

  it('automatically falls back to legacy uniform chunks when an older server rejects prefixBytes on chunk 0', async () => {
    const abencChunkSize = 64 * 1024;
    const requestedChunkSize = 128 * 1024;

    // Test both legacy rejection modes:
    // 1. Exact frame multiple (4 frames, 2 frames/chunk -> tChunks=2 vs legacy expected 3 -> 400 Chunk count mismatch)
    // 2. Non-multiple (5 frames, 2 frames/chunk -> tChunks=3 matches, but chunk 0 > cSize -> 400 Chunk byte length mismatch)
    const testCases = [
      {
        label: 'legacy rejects tChunks mismatch',
        filename: 'legacy-fallback-count.bin',
        plainBytes: crypto.randomBytes(abencChunkSize * 4),
      },
      {
        label: 'legacy rejects oversized chunk 0',
        filename: 'legacy-fallback-oversized.bin',
        plainBytes: crypto.randomBytes(abencChunkSize * 5),
      },
    ];

    for (const tc of testCases) {
      const srcPath = path.join(TEST_ROOT_DIR, tc.filename);
      fs.writeFileSync(srcPath, tc.plainBytes);

      const transfers = new Map();
      const requestLog = [];
      let reportedBytes = 0;

      // Mock legacy server that ignores prefixBytes and enforces uniform position = cIndex * cSize
      const legacyFetch = async (url, init) => {
        if (String(url).endsWith('/api/upload-parallel/abort')) {
          return new Response(JSON.stringify({ success: true }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        assert.ok(String(url).endsWith('/api/upload-parallel'));
        const form = init.body;
        const fileId = form.get('fileId');
        const cIndex = Number(form.get('chunkIndex'));
        const tChunks = Number(form.get('totalChunks'));
        const cSize = Number(form.get('chunkSize'));
        const fileSize = Number(form.get('fileSize'));
        const prefixBytes = form.get('prefixBytes');
        const chunkBlob = form.get('chunk');
        const chunkBuf = Buffer.from(await chunkBlob.arrayBuffer());

        requestLog.push({
          fileId,
          cIndex,
          tChunks,
          cSize,
          prefixBytes,
          len: chunkBuf.length,
        });

        const expectedTotalChunks = Math.max(1, Math.ceil(fileSize / cSize));
        if (tChunks !== expectedTotalChunks) {
          return new Response(
            JSON.stringify({ error: 'Chunk count does not match fileSize' }),
            { status: 400, headers: { 'content-type': 'application/json' } },
          );
        }
        const position = cIndex * cSize;
        const expectedChunkSize = Math.min(cSize, fileSize - position);
        if (chunkBuf.length !== expectedChunkSize) {
          return new Response(
            JSON.stringify({
              error: 'Chunk byte length does not match its expected file range',
            }),
            { status: 400, headers: { 'content-type': 'application/json' } },
          );
        }

        let transfer = transfers.get(fileId);
        if (!transfer) {
          transfer = {
            buf: Buffer.alloc(fileSize),
            received: new Set(),
            totalChunks: tChunks,
          };
          transfers.set(fileId, transfer);
        }
        chunkBuf.copy(transfer.buf, position);
        transfer.received.add(cIndex);

        if (transfer.received.size === transfer.totalChunks) {
          return new Response(
            JSON.stringify({
              success: true,
              completed: true,
              file: {
                name: `${tc.filename}.abenc`,
                relativePath: `${tc.filename}.abenc`,
                size: fileSize,
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            success: true,
            completed: false,
            chunkIndex: cIndex,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      };

      try {
        const passphrase = 'legacy-fallback-pass';
        const result = await uploadFileParallel({
          baseUrl: 'http://127.0.0.1:9999',
          item: {
            fullPath: srcPath,
            filename: tc.filename,
            relativePath: tc.filename,
            size: tc.plainBytes.length,
          },
          chunkSizeBytes: requestedChunkSize,
          abencChunkSize,
          encrypt: true,
          passphrase,
          fetchImpl: legacyFetch,
          onChunkBytes: (n) => {
            reportedBytes += n;
          },
        });

        assert.equal(result.name, `${tc.filename}.abenc`);
        // First request was chunk 0 with prefixBytes > 0
        assert.equal(requestLog[0].cIndex, 0);
        assert.ok(Number(requestLog[0].prefixBytes) > 0, tc.label);
        // Subsequent requests fell back to uniform requestedChunkSize with no prefixBytes
        const fallbackReqs = requestLog.slice(1);
        assert.ok(fallbackReqs.length >= 1, tc.label);
        for (const req of fallbackReqs) {
          assert.equal(req.prefixBytes, null, tc.label);
          assert.equal(req.cSize, requestedChunkSize, tc.label);
          assert.notEqual(req.fileId, requestLog[0].fileId, tc.label);
        }

        // Progress bytes must equal exact encrypted file size (no double-counting from failed chunk 0)
        const assembled = transfers.get(fallbackReqs[0].fileId).buf;
        assert.equal(reportedBytes, assembled.length, tc.label);

        // Decrypt assembled ciphertext and verify exact plaintext match
        const encPath = path.join(TEST_ROOT_DIR, `${tc.filename}.abenc`);
        const decPath = path.join(TEST_ROOT_DIR, `${tc.filename}.dec`);
        fs.writeFileSync(encPath, assembled);
        const decResult = await decryptFileAesGcm({
          inputPath: encPath,
          tempOutputPath: decPath,
          passphrase,
          fallbackName: `${tc.filename}.abenc`,
        });
        assert.equal(decResult.name, tc.filename);
        assert.ok(fs.readFileSync(decPath).equals(tc.plainBytes), tc.label);
        fs.rmSync(encPath, { force: true });
        fs.rmSync(decPath, { force: true });
      } finally {
        fs.rmSync(srcPath, { force: true });
      }
    }
  });
});
