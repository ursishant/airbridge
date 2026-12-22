const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TEST_ROOT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-range-preview-test-'));
const UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_UPLOADS_DIR = UPLOADS_DIR;
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const { app, stateStore } = require('../index');

after(async () => {
  try { await stateStore?.writeQueue; } catch (_) {}
  try { fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true }); } catch (_) {}
});

async function withServer(fn) {
  const testServer = http.createServer(app);
  await new Promise((resolve) => testServer.listen(0, '127.0.0.1', resolve));
  const { port } = testServer.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise((resolve) => testServer.close(resolve));
  }
}

describe('Bounded Range preview & EOF clamping in handleServeFile', () => {
  const PREVIEW_MAX_BYTES = 262144;
  const PREVIEW_RANGE = `bytes=0-${PREVIEW_MAX_BYTES - 1}`;

  it('serves 206 Partial Content capped at 262,144 bytes for large files on /api/files-raw/ and /api/files/', async () => {
    const largeSize = 600 * 1024;
    const largeBuf = Buffer.alloc(largeSize, 0x61); // 'a'
    fs.writeFileSync(path.join(UPLOADS_DIR, 'large-preview.log'), largeBuf);

    await withServer(async (baseUrl) => {
      for (const prefix of ['/api/files-raw', '/api/files']) {
        const res = await fetch(`${baseUrl}${prefix}/large-preview.log`, {
          headers: { Range: PREVIEW_RANGE },
        });
        assert.equal(res.status, 206, `${prefix} should return 206`);
        assert.equal(
          res.headers.get('content-range'),
          `bytes 0-${PREVIEW_MAX_BYTES - 1}/${largeSize}`
        );
        const body = Buffer.from(await res.arrayBuffer());
        assert.equal(body.byteLength, PREVIEW_MAX_BYTES);
        assert.equal(body.compare(largeBuf.subarray(0, PREVIEW_MAX_BYTES)), 0);
      }
    });
  });

  it('clamps rangeEnd to EOF for small files when requested end exceeds file size', async () => {
    const smallText = 'Hello AirBridge bounded preview!\nLine 2.\n';
    const smallBuf = Buffer.from(smallText, 'utf8');
    fs.writeFileSync(path.join(UPLOADS_DIR, 'small-preview.txt'), smallBuf);

    await withServer(async (baseUrl) => {
      for (const prefix of ['/api/files-raw', '/api/files']) {
        const res = await fetch(`${baseUrl}${prefix}/small-preview.txt`, {
          headers: { Range: PREVIEW_RANGE },
        });
        assert.equal(res.status, 206, `${prefix} should clamp rangeEnd and return 206`);
        assert.equal(
          res.headers.get('content-range'),
          `bytes 0-${smallBuf.byteLength - 1}/${smallBuf.byteLength}`
        );
        const body = await res.text();
        assert.equal(body, smallText);
      }
    });
  });

  it('returns 416 with Content-Range: bytes */0 for ranged requests on 0-byte files, and 200 without Range', async () => {
    fs.writeFileSync(path.join(UPLOADS_DIR, 'empty-preview.txt'), Buffer.alloc(0));

    await withServer(async (baseUrl) => {
      for (const prefix of ['/api/files-raw', '/api/files']) {
        const rangedRes = await fetch(`${baseUrl}${prefix}/empty-preview.txt`, {
          headers: { Range: PREVIEW_RANGE },
        });
        assert.equal(rangedRes.status, 416, `${prefix} should return 416 on 0-byte ranged request`);
        assert.equal(rangedRes.headers.get('content-range'), 'bytes */0');

        const fullRes = await fetch(`${baseUrl}${prefix}/empty-preview.txt`);
        assert.equal(fullRes.status, 200, `${prefix} should return 200 on 0-byte non-ranged request`);
        assert.equal(await fullRes.text(), '');
      }
    });
  });

  it('returns 416 for out-of-range start offsets and inverted ranges', async () => {
    const sample = Buffer.from('0123456789', 'utf8'); // 10 bytes
    fs.writeFileSync(path.join(UPLOADS_DIR, 'ten-bytes.txt'), sample);

    await withServer(async (baseUrl) => {
      for (const prefix of ['/api/files-raw', '/api/files']) {
        // Start equal to fileSize
        const atEof = await fetch(`${baseUrl}${prefix}/ten-bytes.txt`, {
          headers: { Range: 'bytes=10-20' },
        });
        assert.equal(atEof.status, 416);
        assert.equal(atEof.headers.get('content-range'), 'bytes */10');

        // Start past fileSize
        const pastEof = await fetch(`${baseUrl}${prefix}/ten-bytes.txt`, {
          headers: { Range: 'bytes=50-100' },
        });
        assert.equal(pastEof.status, 416);
        assert.equal(pastEof.headers.get('content-range'), 'bytes */10');

        // Inverted range (start > end)
        const inverted = await fetch(`${baseUrl}${prefix}/ten-bytes.txt`, {
          headers: { Range: 'bytes=7-3' },
        });
        assert.equal(inverted.status, 416);
        assert.equal(inverted.headers.get('content-range'), 'bytes */10');
      }
    });
  });

  it('serves open-ended ranges cleanly and splits multi-byte UTF-8 without corruption when streamed', async () => {
    // Place a 4-byte emoji starting at byte 262,142 so byte 262,143 cuts it in half (2 of 4 bytes)
    const prefixBuf = Buffer.alloc(PREVIEW_MAX_BYTES - 2, 0x78); // 'x'
    const emojiBuf = Buffer.from('🚀', 'utf8'); // 4 bytes: F0 9F 9A 80
    const suffixBuf = Buffer.from('\ntrailing-line\n', 'utf8');
    const fullBuf = Buffer.concat([prefixBuf, emojiBuf, suffixBuf]);
    fs.writeFileSync(path.join(UPLOADS_DIR, 'utf8-boundary.txt'), fullBuf);

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/files-raw/utf8-boundary.txt`, {
        headers: { Range: PREVIEW_RANGE },
      });
      assert.equal(res.status, 206);
      assert.equal(
        res.headers.get('content-range'),
        `bytes 0-${PREVIEW_MAX_BYTES - 1}/${fullBuf.byteLength}`
      );
      const bytes = new Uint8Array(await res.arrayBuffer());
      assert.equal(bytes.byteLength, PREVIEW_MAX_BYTES);

      // Streaming UTF-8 decode drops the incomplete 2-byte prefix of the emoji without U+FFFD
      const decoded = new TextDecoder('utf-8').decode(bytes, { stream: true });
      assert.equal(decoded.includes('\uFFFD'), false);
      assert.equal(decoded.length, PREVIEW_MAX_BYTES - 2);
    });
  });
});

describe('X-Content-SHA256 download header, non-blocking cold streaming, cache warming, and /api/files-sha256/*', () => {
  const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

  it('omits X-Content-SHA256 on cold HEAD/Range/GET, warms cache during full GET, and serves cached digest on subsequent requests', async () => {
    const content = Buffer.from('AirBridge SHA-256 download integrity verification payload\n'.repeat(100), 'utf8');
    const expectedHash = sha256(content);
    const filePath = path.join(UPLOADS_DIR, 'sha-sample.bin');
    fs.writeFileSync(filePath, content);
    const stat = fs.statSync(filePath);

    await withServer(async (baseUrl) => {
      // Cold HEAD does not block or populate cache
      const coldHead = await fetch(`${baseUrl}/api/files/sha-sample.bin`, { method: 'HEAD' });
      assert.equal(coldHead.status, 200);
      assert.equal(coldHead.headers.get('x-content-sha256'), null);
      assert.equal(coldHead.headers.get('x-content-mtimems'), String(stat.mtimeMs));
      assert.equal(coldHead.headers.get('content-length'), String(content.byteLength));

      // Cold Range 206 does not block or populate cache
      const coldRange = await fetch(`${baseUrl}/api/files-ranged/sha-sample.bin`, {
        headers: { Range: 'bytes=0-127' },
      });
      assert.equal(coldRange.status, 206);
      assert.equal(coldRange.headers.get('x-content-sha256'), null);
      assert.equal(coldRange.headers.get('x-content-mtimems'), String(stat.mtimeMs));
      const coldSlice = Buffer.from(await coldRange.arrayBuffer());
      assert.equal(coldSlice.byteLength, 128);
      assert.equal(coldSlice.compare(content.subarray(0, 128)), 0);

      // Still cold after HEAD and Range
      const stillColdHead = await fetch(`${baseUrl}/api/files/sha-sample.bin`, { method: 'HEAD' });
      assert.equal(stillColdHead.status, 200);
      assert.equal(stillColdHead.headers.get('x-content-sha256'), null);

      // Cold full GET omits header on first response, streams full body, and warms cache in a single pass
      const coldGet = await fetch(`${baseUrl}/api/files/sha-sample.bin`);
      assert.equal(coldGet.status, 200);
      assert.equal(coldGet.headers.get('x-content-sha256'), null);
      const coldBody = Buffer.from(await coldGet.arrayBuffer());
      assert.equal(coldBody.compare(content), 0);

      // Now warm: GET, HEAD, and ranged 206/HEAD on both /api/files/ and /api/files-ranged/ include X-Content-SHA256
      for (const prefix of ['/api/files', '/api/files-ranged']) {
        const getRes = await fetch(`${baseUrl}${prefix}/sha-sample.bin`);
        assert.equal(getRes.status, 200);
        assert.equal(getRes.headers.get('x-content-sha256'), expectedHash);
        const body = Buffer.from(await getRes.arrayBuffer());
        assert.equal(body.compare(content), 0);

        const headRes = await fetch(`${baseUrl}${prefix}/sha-sample.bin`, { method: 'HEAD' });
        assert.equal(headRes.status, 200);
        assert.equal(headRes.headers.get('x-content-sha256'), expectedHash);
        assert.equal(headRes.headers.get('content-length'), String(content.byteLength));

        const rangeRes = await fetch(`${baseUrl}${prefix}/sha-sample.bin`, {
          headers: { Range: 'bytes=0-127' },
        });
        assert.equal(rangeRes.status, 206);
        assert.equal(rangeRes.headers.get('x-content-sha256'), expectedHash);
        const slice = Buffer.from(await rangeRes.arrayBuffer());
        assert.equal(slice.byteLength, 128);
        assert.equal(slice.compare(content.subarray(0, 128)), 0);

        const rangeHeadRes = await fetch(`${baseUrl}${prefix}/sha-sample.bin`, {
          method: 'HEAD',
          headers: { Range: 'bytes=0-127' },
        });
        assert.equal(rangeHeadRes.status, 206);
        assert.equal(rangeHeadRes.headers.get('x-content-sha256'), expectedHash);
      }
    });
  });

  it('does not invoke computeFileSha256 or open extra read streams on cold HEAD, Range, or full GET', async () => {
    const payload = Buffer.alloc(512 * 1024, 0x42);
    const filePath = path.join(UPLOADS_DIR, 'sha-zero-extra-read.bin');
    fs.writeFileSync(filePath, payload);
    const resolvedTarget = fs.realpathSync(filePath);

    const origCreateReadStream = fs.createReadStream;
    let openCount = 0;
    fs.createReadStream = function spyCreateReadStream(target, ...args) {
      if (typeof target === 'string') {
        try {
          if (fs.realpathSync(target) === resolvedTarget) {
            openCount += 1;
          }
        } catch (_) {}
      }
      return origCreateReadStream.call(this, target, ...args);
    };

    try {
      await withServer(async (baseUrl) => {
        // Cold HEAD: 0 read streams opened
        const headRes = await fetch(`${baseUrl}/api/files/sha-zero-extra-read.bin`, { method: 'HEAD' });
        assert.equal(headRes.status, 200);
        assert.equal(openCount, 0);

        // Cold 64 KB Range: exactly 1 read stream opened
        const rangeRes = await fetch(`${baseUrl}/api/files-ranged/sha-zero-extra-read.bin`, {
          headers: { Range: 'bytes=0-65535' },
        });
        assert.equal(rangeRes.status, 206);
        assert.equal((await rangeRes.arrayBuffer()).byteLength, 65536);
        assert.equal(openCount, 1);

        // Cold full GET: exactly 1 additional read stream (single-pass streaming + hashing)
        const getRes = await fetch(`${baseUrl}/api/files/sha-zero-extra-read.bin`);
        assert.equal(getRes.status, 200);
        assert.equal((await getRes.arrayBuffer()).byteLength, payload.byteLength);
        assert.equal(openCount, 2);

        // Subsequent HEAD hits warm cache with 0 read streams
        const warmHead = await fetch(`${baseUrl}/api/files/sha-zero-extra-read.bin`, { method: 'HEAD' });
        assert.equal(warmHead.status, 200);
        assert.equal(warmHead.headers.get('x-content-sha256'), sha256(payload));
        assert.equal(openCount, 2);
      });
    } finally {
      fs.createReadStream = origCreateReadStream;
    }
  });

  it('handles 0-byte files by warming cache on cold full GET and serving empty SHA-256 on subsequent HEAD/GET', async () => {
    const emptyHash = sha256(Buffer.alloc(0));
    fs.writeFileSync(path.join(UPLOADS_DIR, 'sha-empty.bin'), Buffer.alloc(0));

    await withServer(async (baseUrl) => {
      const coldGet = await fetch(`${baseUrl}/api/files/sha-empty.bin`);
      assert.equal(coldGet.status, 200);
      assert.equal(coldGet.headers.get('x-content-sha256'), null);
      assert.equal((await coldGet.arrayBuffer()).byteLength, 0);

      const headRes = await fetch(`${baseUrl}/api/files/sha-empty.bin`, { method: 'HEAD' });
      assert.equal(headRes.status, 200);
      assert.equal(headRes.headers.get('x-content-sha256'), emptyHash);

      const warmGet = await fetch(`${baseUrl}/api/files/sha-empty.bin`);
      assert.equal(warmGet.status, 200);
      assert.equal(warmGet.headers.get('x-content-sha256'), emptyHash);
    });
  });

  it('invalidates cached SHA-256 digest when file contents are edited', async () => {
    const filePath = path.join(UPLOADS_DIR, 'sha-mutable.txt');
    const v1 = Buffer.from('version-1-payload', 'utf8');
    const v2 = Buffer.from('version-2-updated-payload', 'utf8');
    const v3 = Buffer.from('version-3-same-len-payld!', 'utf8'); // same length as v2
    assert.equal(v2.byteLength, v3.byteLength);

    fs.writeFileSync(filePath, v1);

    await withServer(async (baseUrl) => {
      // Warm v1 via full GET, then verify HEAD hit
      const res1 = await fetch(`${baseUrl}/api/files/sha-mutable.txt`);
      assert.equal(res1.status, 200);
      await res1.arrayBuffer();
      const head1 = await fetch(`${baseUrl}/api/files/sha-mutable.txt`, { method: 'HEAD' });
      assert.equal(head1.headers.get('x-content-sha256'), sha256(v1));

      // Edit with different size -> cache invalidated (HEAD misses, /api/files-sha256 returns v2 and re-warms)
      fs.writeFileSync(filePath, v2);
      const head2Cold = await fetch(`${baseUrl}/api/files/sha-mutable.txt`, { method: 'HEAD' });
      assert.equal(head2Cold.headers.get('x-content-sha256'), null);
      const digest2Res = await fetch(`${baseUrl}/api/files-sha256/sha-mutable.txt`);
      assert.equal(digest2Res.status, 200);
      assert.equal((await digest2Res.json()).sha256, sha256(v2));
      const head2Warm = await fetch(`${baseUrl}/api/files/sha-mutable.txt`, { method: 'HEAD' });
      assert.equal(head2Warm.headers.get('x-content-sha256'), sha256(v2));

      // Edit with same size and bumped mtimeMs -> cache invalidated again
      fs.writeFileSync(filePath, v3);
      const future = new Date(Date.now() + 5000);
      fs.utimesSync(filePath, future, future);
      const head3Cold = await fetch(`${baseUrl}/api/files/sha-mutable.txt`, { method: 'HEAD' });
      assert.equal(head3Cold.headers.get('x-content-sha256'), null);
      const res3 = await fetch(`${baseUrl}/api/files/sha-mutable.txt`);
      assert.equal(res3.status, 200);
      await res3.arrayBuffer();
      const head3Warm = await fetch(`${baseUrl}/api/files/sha-mutable.txt`, { method: 'HEAD' });
      assert.equal(head3Warm.headers.get('x-content-sha256'), sha256(v3));
    });
  });

  it('serves GET /api/files-sha256/* with deduplicated hashing, targeted auth, and zero download-quota consumption', async () => {
    const content = Buffer.from('on-demand-sha256-payload-'.repeat(4000), 'utf8');
    const expectedHash = sha256(content);
    const filePath = path.join(UPLOADS_DIR, 'sha-ondemand.bin');
    fs.writeFileSync(filePath, content);
    const stat = fs.statSync(filePath);
    const resolvedTarget = fs.realpathSync(filePath);

    // Restrict file to recipient "alice-dev" with maxDownloads = 1
    stateStore.setTargetedFile('sha-ondemand.bin', {
      recipientIds: ['alice-dev'],
      maxDownloads: 1,
      downloadCount: 0,
      expiresAt: null,
    });

    const origCreateReadStream = fs.createReadStream;
    let hashReads = 0;
    fs.createReadStream = function spyCreateReadStream(target, ...args) {
      if (typeof target === 'string') {
        try {
          if (fs.realpathSync(target) === resolvedTarget) {
            hashReads += 1;
          }
        } catch (_) {}
      }
      return origCreateReadStream.call(this, target, ...args);
    };

    try {
      await withServer(async (baseUrl) => {
        const { issueDeviceToken } = require('../security');
        // Unauthorized peer is rejected with 403
        const forbidden = await fetch(`${baseUrl}/api/files-sha256/sha-ondemand.bin`, {
          headers: {
            'x-airbridge-device-id': 'eve-dev',
            'x-airbridge-simulated-peer': 'true',
          },
        });
        assert.equal(forbidden.status, 403);
        assert.equal(hashReads, 0);

        // Concurrent authorized requests deduplicate via inflightFileSha256 (only 1 disk read)
        const aliceHeaders = {
          'x-airbridge-device-token': issueDeviceToken('alice-dev'),
          'x-airbridge-simulated-peer': 'true',
        };
        const [r1, r2, r3] = await Promise.all([
          fetch(`${baseUrl}/api/files-sha256/sha-ondemand.bin`, { headers: aliceHeaders }),
          fetch(`${baseUrl}/api/files-sha256/sha-ondemand.bin`, { headers: aliceHeaders }),
          fetch(`${baseUrl}/api/files-sha256/sha-ondemand.bin`, { headers: aliceHeaders }),
        ]);
        assert.equal(r1.status, 200);
        assert.equal(r2.status, 200);
        assert.equal(r3.status, 200);
        const [b1, b2, b3] = await Promise.all([r1.json(), r2.json(), r3.json()]);
        for (const body of [b1, b2, b3]) {
          assert.equal(body.sha256, expectedHash);
          assert.equal(body.size, stat.size);
          assert.equal(body.mtimeMs, stat.mtimeMs);
        }
        assert.equal(hashReads, 1, 'Concurrent /api/files-sha256/* calls must deduplicate disk hashing');

        // Single-use download quota was NOT consumed by /api/files-sha256/* calls
        const dlRes = await fetch(`${baseUrl}/api/files/sha-ondemand.bin`, { headers: aliceHeaders });
        assert.equal(dlRes.status, 200);
        assert.equal(dlRes.headers.get('x-content-sha256'), expectedHash);
        await dlRes.arrayBuffer();
      });
    } finally {
      fs.createReadStream = origCreateReadStream;
      stateStore.deleteTargetedFile?.('sha-ondemand.bin');
    }
  });

  it('seeds fileSha256Cache on verified batch and parallel uploads so the first download receives X-Content-SHA256', async () => {
    await withServer(async (baseUrl) => {
      // 1. Batch upload with expectedSha256s
      const batchPayload = Buffer.from('batch-upload-seeded-sha256-payload', 'utf8');
      const batchHash = sha256(batchPayload);
      const batchForm = new FormData();
      batchForm.append('expectedSha256s', JSON.stringify([batchHash]));
      batchForm.append('files', new Blob([batchPayload]), 'batch-seeded.bin');

      const batchRes = await fetch(`${baseUrl}/api/upload`, {
        method: 'POST',
        body: batchForm,
      });
      assert.equal(batchRes.status, 200);

      const batchHead = await fetch(`${baseUrl}/api/files/batch-seeded.bin`, { method: 'HEAD' });
      assert.equal(batchHead.status, 200);
      assert.equal(batchHead.headers.get('x-content-sha256'), batchHash);

      // 2. Parallel upload with expectedSha256
      const parallelPayload = Buffer.from('parallel-upload-seeded-sha256-payload', 'utf8');
      const parallelHash = sha256(parallelPayload);
      const parallelForm = new FormData();
      parallelForm.append('fileId', 'seed_parallel_test_1');
      parallelForm.append('filename', 'parallel-seeded.bin');
      parallelForm.append('relativePath', 'parallel-seeded.bin');
      parallelForm.append('chunkIndex', '0');
      parallelForm.append('totalChunks', '1');
      parallelForm.append('chunkSize', String(parallelPayload.byteLength));
      parallelForm.append('fileSize', String(parallelPayload.byteLength));
      parallelForm.append('expectedSha256', parallelHash);
      parallelForm.append('chunk', new Blob([parallelPayload]), 'parallel-seeded.bin');

      const parallelRes = await fetch(`${baseUrl}/api/upload-parallel`, {
        method: 'POST',
        body: parallelForm,
      });
      assert.equal(parallelRes.status, 200);
      assert.equal((await parallelRes.json()).completed, true);

      const parallelHead = await fetch(`${baseUrl}/api/files/parallel-seeded.bin`, { method: 'HEAD' });
      assert.equal(parallelHead.status, 200);
      assert.equal(parallelHead.headers.get('x-content-sha256'), parallelHash);
    });
  });

  it('excludes X-Content-SHA256 from inline preview responses on /api/files-raw/', async () => {
    const previewContent = Buffer.from('inline preview content', 'utf8');
    fs.writeFileSync(path.join(UPLOADS_DIR, 'sha-preview.txt'), previewContent);

    await withServer(async (baseUrl) => {
      const getRes = await fetch(`${baseUrl}/api/files-raw/sha-preview.txt`);
      assert.equal(getRes.status, 200);
      assert.equal(getRes.headers.get('x-content-sha256'), null);

      const headRes = await fetch(`${baseUrl}/api/files-raw/sha-preview.txt`, { method: 'HEAD' });
      assert.equal(headRes.status, 200);
      assert.equal(headRes.headers.get('x-content-sha256'), null);
    });
  });

  it('exposes X-Content-SHA256, X-Content-MtimeMs, and Content-Range via CORS Access-Control-Expose-Headers', async () => {
    const content = Buffer.from('cors-exposed-header-test', 'utf8');
    fs.writeFileSync(path.join(UPLOADS_DIR, 'sha-cors.txt'), content);

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/files/sha-cors.txt`, {
        headers: { Origin: baseUrl },
      });
      assert.equal(res.status, 200);
      const exposed = (res.headers.get('access-control-expose-headers') || '')
        .split(',')
        .map((h) => h.trim().toLowerCase());
      assert.ok(exposed.includes('content-range'), `Expected Content-Range in ${exposed}`);
      assert.ok(exposed.includes('x-content-sha256'), `Expected X-Content-SHA256 in ${exposed}`);
      assert.ok(exposed.includes('x-content-mtimems'), `Expected X-Content-MtimeMs in ${exposed}`);
    });
  });
});
