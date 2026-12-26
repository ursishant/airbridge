const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-prefix-offset-'));
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(root, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(root, 'data');

const { app, stateStore } = require('../index');
const { CHUNKS_TEMP_DIR } = require('../lib/chunkReaper');

const MAX_CHUNK_SIZE_BYTES = 64 * 1024 * 1024;
const MAX_PREFIX_BYTES = 64 * 1024 + 64;

after(async () => {
  await stateStore.writeQueue;
  fs.rmSync(root, { recursive: true, force: true });
});

async function withServer(fn) {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/api/upload-parallel`;
  try {
    await fn(url);
  } finally {
    if (typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
    await new Promise((resolve) => server.close(resolve));
  }
}

function buildChunkForm({
  fileId,
  chunkIndex,
  totalChunks,
  chunkSize,
  prefixBytes,
  filename,
  relativePath = filename,
  fileSize,
  payload,
  chunkFirst = false,
}) {
  const form = new FormData();
  const appendMeta = () => {
    form.append('fileId', fileId);
    form.append('chunkIndex', String(chunkIndex));
    form.append('totalChunks', String(totalChunks));
    form.append('chunkSize', String(chunkSize));
    if (prefixBytes !== undefined) {
      form.append('prefixBytes', String(prefixBytes));
    }
    form.append('filename', filename);
    form.append('relativePath', relativePath);
    if (fileSize !== undefined) {
      form.append('fileSize', String(fileSize));
    }
  };
  if (chunkFirst) {
    form.append('chunk', new Blob([payload]), filename);
    appendMeta();
  } else {
    appendMeta();
    form.append('chunk', new Blob([payload]), filename);
  }
  return form;
}

test('assembles byte-identical files with prefixBytes > 0 for exact-multiple, non-multiple, and out-of-order multipart uploads', async () => {
  await withServer(async (url) => {
    const cases = [
      {
        fileId: 'prefix_exact_mult',
        filename: 'exact-abenc2.bin.abenc',
        prefixBytes: 137,
        chunkSize: 4096,
        totalSize: 137 + 4096 * 3,
        chunkFirst: false,
      },
      {
        fileId: 'prefix_non_mult',
        filename: 'nonmult-abenc2.bin.abenc',
        prefixBytes: 211,
        chunkSize: 4096,
        totalSize: 211 + 4096 * 2 + 519,
        chunkFirst: false,
      },
      {
        fileId: 'prefix_single_over_csize',
        filename: 'single-with-prefix.bin.abenc',
        prefixBytes: 180,
        chunkSize: 4096,
        totalSize: 180 + 4096,
        chunkFirst: false,
      },
      {
        fileId: 'prefix_out_of_order_fields',
        filename: 'fallback-prefix.bin.abenc',
        prefixBytes: 128,
        chunkSize: 2048,
        totalSize: 128 + 2048 * 2 + 333,
        chunkFirst: true,
      },
    ];

    for (const tc of cases) {
      const expected = crypto.randomBytes(tc.totalSize);
      const totalChunks = Math.max(
        1,
        Math.ceil(Math.max(0, tc.totalSize - tc.prefixBytes) / tc.chunkSize),
      );

      // Upload chunks in reverse order to also verify out-of-order chunk arrival
      const indices = Array.from(
        { length: totalChunks },
        (_, i) => i,
      ).reverse();
      const responses = await Promise.all(
        indices.map(async (cIndex) => {
          const start =
            cIndex === 0 ? 0 : tc.prefixBytes + cIndex * tc.chunkSize;
          const end = Math.min(
            tc.totalSize,
            cIndex === 0 ? tc.prefixBytes + tc.chunkSize : start + tc.chunkSize,
          );
          const form = buildChunkForm({
            fileId: tc.fileId,
            chunkIndex: cIndex,
            totalChunks,
            chunkSize: tc.chunkSize,
            prefixBytes: tc.prefixBytes,
            filename: tc.filename,
            fileSize: tc.totalSize,
            payload: expected.subarray(start, end),
            chunkFirst: tc.chunkFirst,
          });
          const res = await fetch(url, { method: 'POST', body: form });
          assert.equal(
            res.status,
            200,
            `${tc.fileId} chunk ${cIndex} failed with status ${res.status}`,
          );
          return res.json();
        }),
      );

      assert.equal(responses.filter((r) => r.completed).length, 1);
      assert.deepEqual(fs.readdirSync(CHUNKS_TEMP_DIR), []);

      const actual = fs.readFileSync(path.join(root, 'uploads', tc.filename));
      assert.equal(actual.length, expected.length);
      assert.ok(
        actual.equals(expected),
        `Assembled bytes mismatch for ${tc.fileId}`,
      );
    }
  });
});

test('handles edge cases where declaredSize <= prefixBytes and declaredSize === 0', async () => {
  await withServer(async (url) => {
    const edgeCases = [
      {
        fileId: 'prefix_smaller_than_prefix',
        filename: 'smaller-than-prefix.bin',
        prefixBytes: 120,
        chunkSize: 1024,
        totalSize: 48,
      },
      {
        fileId: 'prefix_equal_to_size',
        filename: 'equal-to-prefix.bin',
        prefixBytes: 120,
        chunkSize: 1024,
        totalSize: 120,
      },
      {
        fileId: 'prefix_zero_byte_file',
        filename: 'zero-with-prefix.bin',
        prefixBytes: 120,
        chunkSize: 1024,
        totalSize: 0,
      },
      {
        fileId: 'prefix_explicit_zero',
        filename: 'explicit-zero-prefix.bin',
        prefixBytes: 0,
        chunkSize: 1024,
        totalSize: 2500,
      },
    ];

    for (const tc of edgeCases) {
      const expected = crypto.randomBytes(tc.totalSize);
      const totalChunks = Math.max(
        1,
        Math.ceil(Math.max(0, tc.totalSize - tc.prefixBytes) / tc.chunkSize),
      );
      for (let cIndex = 0; cIndex < totalChunks; cIndex++) {
        const start = cIndex === 0 ? 0 : tc.prefixBytes + cIndex * tc.chunkSize;
        const end = Math.min(
          tc.totalSize,
          cIndex === 0 ? tc.prefixBytes + tc.chunkSize : start + tc.chunkSize,
        );
        const form = buildChunkForm({
          fileId: tc.fileId,
          chunkIndex: cIndex,
          totalChunks,
          chunkSize: tc.chunkSize,
          prefixBytes: tc.prefixBytes,
          filename: tc.filename,
          fileSize: tc.totalSize,
          payload: expected.subarray(start, end),
        });
        const res = await fetch(url, { method: 'POST', body: form });
        assert.equal(
          res.status,
          200,
          `${tc.fileId} chunk ${cIndex} expected 200`,
        );
        const body = await res.json();
        assert.equal(body.completed, cIndex === totalChunks - 1);
      }

      const actual = fs.readFileSync(path.join(root, 'uploads', tc.filename));
      assert.equal(actual.length, expected.length);
      assert.ok(actual.equals(expected));
    }
  });
});

test('rejects malformed prefixBytes values with HTTP 400 and conflicting prefixBytes with HTTP 409', async () => {
  await withServer(async (url) => {
    const invalidCases = [
      { label: 'negative', prefixBytes: '-1', chunkSize: 1024 },
      { label: 'float', prefixBytes: '12.5', chunkSize: 1024 },
      { label: 'non-numeric', prefixBytes: 'abc', chunkSize: 1024 },
      { label: 'empty string', prefixBytes: '', chunkSize: 1024 },
      { label: 'whitespace', prefixBytes: '   ', chunkSize: 1024 },
      {
        label: 'exceeds MAX_PREFIX_BYTES',
        prefixBytes: String(MAX_PREFIX_BYTES + 1),
        chunkSize: 1024,
      },
      {
        label: 'prefixBytes + chunkSize > MAX_CHUNK_SIZE_BYTES',
        prefixBytes: '64',
        chunkSize: MAX_CHUNK_SIZE_BYTES,
      },
    ];

    for (let i = 0; i < invalidCases.length; i++) {
      const tc = invalidCases[i];
      const form = buildChunkForm({
        fileId: `invalid_prefix_${i}`,
        chunkIndex: 0,
        totalChunks: 1,
        chunkSize: tc.chunkSize,
        prefixBytes: tc.prefixBytes,
        filename: `bad_${i}.bin`,
        fileSize: 512,
        payload: Buffer.alloc(512, 0xaa),
      });
      const res = await fetch(url, { method: 'POST', body: form });
      assert.equal(
        res.status,
        400,
        `Expected HTTP 400 for ${tc.label}, got ${res.status}`,
      );
    }

    // Wrong totalChunks for given prefixBytes -> HTTP 400
    const badTotalRes = await fetch(url, {
      method: 'POST',
      body: buildChunkForm({
        fileId: 'prefix_bad_total_chunks',
        chunkIndex: 0,
        totalChunks: 2,
        chunkSize: 1024,
        prefixBytes: 100,
        filename: 'bad-total.bin',
        fileSize: 1124, // fits in 1 chunk with prefixBytes=100
        payload: Buffer.alloc(1124, 0xbb),
      }),
    });
    assert.equal(badTotalRes.status, 400);

    // Conflicting prefixBytes across chunks of the same active fileId -> HTTP 409
    const activeFileId = 'prefix_conflict_active';
    const chunkSize = 1024;
    const prefixA = 100;
    const totalSize = prefixA + chunkSize * 2;
    const okRes = await fetch(url, {
      method: 'POST',
      body: buildChunkForm({
        fileId: activeFileId,
        chunkIndex: 0,
        totalChunks: 2,
        chunkSize,
        prefixBytes: prefixA,
        filename: 'conflict-active.bin',
        fileSize: totalSize,
        payload: Buffer.alloc(prefixA + chunkSize, 0x11),
      }),
    });
    assert.equal(okRes.status, 200);

    // Chunk 1 with different prefixBytes (still matching totalChunks=2) -> HTTP 409
    const conflictActiveRes = await fetch(url, {
      method: 'POST',
      body: buildChunkForm({
        fileId: activeFileId,
        chunkIndex: 1,
        totalChunks: 2,
        chunkSize,
        prefixBytes: 120,
        filename: 'conflict-active.bin',
        fileSize: totalSize,
        payload: Buffer.alloc(totalSize - (120 + chunkSize), 0x22),
      }),
    });
    assert.equal(conflictActiveRes.status, 409);

    // Finish the active transfer cleanly, then test conflict against completedTransfers -> HTTP 409
    const finishRes = await fetch(url, {
      method: 'POST',
      body: buildChunkForm({
        fileId: activeFileId,
        chunkIndex: 1,
        totalChunks: 2,
        chunkSize,
        prefixBytes: prefixA,
        filename: 'conflict-active.bin',
        fileSize: totalSize,
        payload: Buffer.alloc(chunkSize, 0x22),
      }),
    });
    assert.equal(finishRes.status, 200);
    assert.equal((await finishRes.json()).completed, true);

    const conflictCompletedRes = await fetch(url, {
      method: 'POST',
      body: buildChunkForm({
        fileId: activeFileId,
        chunkIndex: 1,
        totalChunks: 2,
        chunkSize,
        prefixBytes: 120,
        filename: 'conflict-active.bin',
        fileSize: totalSize,
        payload: Buffer.alloc(totalSize - (120 + chunkSize), 0x22),
      }),
    });
    assert.equal(conflictCompletedRes.status, 409);
  });
});
