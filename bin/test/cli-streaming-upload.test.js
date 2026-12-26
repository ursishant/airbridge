'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Writable } = require('node:stream');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-cli-stream-test-'),
);

process.env.DISABLE_HTTPS = '1';
process.env.AIRBRIDGE_NO_AUTO_OPEN = '1';
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');

const {
  DEFAULT_FS_CONCURRENCY,
  DEFAULT_MAX_INFLIGHT_SMALL_BATCHES,
  walkUploadItems,
  uploadSmallBatch,
  uploadPathsStreaming,
} = require('../lib/upload');
const { createProgressReporter } = require('../lib/progress');
const { runCli } = require('../airbridge');

after(() => {
  fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
});

function createCaptureStream(options = {}) {
  let text = '';
  const stream = new Writable({
    write(chunk, _enc, cb) {
      text += chunk.toString('utf8');
      cb();
    },
  });
  stream.isTTY = Boolean(options.isTTY);
  if (options.columns) stream.columns = options.columns;
  stream.getText = () => text;
  return stream;
}

function makeMockUploadResponse(form) {
  const pathsJson = form.get('paths');
  const paths = pathsJson ? JSON.parse(pathsJson) : [];
  const files = form.getAll('files');
  return new Response(
    JSON.stringify({
      success: true,
      files: paths.map((relativePath, idx) => ({
        name: files[idx] ? files[idx].name : path.posix.basename(relativePath),
        relativePath,
        size: files[idx] ? files[idx].size : 0,
      })),
    }),
    {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    },
  );
}

describe('Streaming directory walker and small-file batch upload pipeline', () => {
  it('starts the first POST /api/upload before a 5,000-file directory walk finishes and uploads every file exactly once', async () => {
    const treeRoot = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'tree-5k-'));
    const folderPath = path.join(treeRoot, 'dataset');
    const dirCount = 50;
    const filesPerDir = 100; // 5,000 regular files total
    const expectedPaths = new Set();

    for (let d = 0; d < dirCount; d += 1) {
      const subName = `dir-${String(d).padStart(2, '0')}`;
      const subPath = path.join(folderPath, subName);
      fs.mkdirSync(subPath, { recursive: true });
      for (let f = 0; f < filesPerDir; f += 1) {
        const fileName = `file-${String(f).padStart(3, '0')}.txt`;
        fs.writeFileSync(
          path.join(subPath, fileName),
          `${subName}/${fileName}`,
        );
        expectedPaths.add(`dataset/${subName}/${fileName}`);
      }
      if (d < 5) {
        fs.writeFileSync(path.join(subPath, '.hidden'), 'skip');
        fs.writeFileSync(path.join(subPath, 'ignore.tmp'), 'excluded');
      }
    }

    const originalReaddir = fs.promises.readdir;
    let readdirCallsCompleted = 0;
    const totalExpectedDirs = 1 + dirCount; // root + 50 subdirs
    let firstUploadReaddirCount = null;
    let activeUploads = 0;
    let maxActiveUploads = 0;
    let uploadBatchCount = 0;
    const uploadedPaths = [];
    const alignedErrors = [];

    fs.promises.readdir = async (...args) => {
      const res = await originalReaddir.apply(fs.promises, args);
      readdirCallsCompleted += 1;
      return res;
    };

    try {
      const result = await uploadPathsStreaming({
        baseUrl: 'http://127.0.0.1:5050',
        inputPaths: [folderPath],
        cwd: treeRoot,
        excludePatterns: ['*.tmp'],
        smallBatchMaxFiles: 64,
        maxInflightSmallBatches: 2,
        fetchImpl: async (url, init) => {
          assert.equal(String(url), 'http://127.0.0.1:5050/api/upload');
          if (firstUploadReaddirCount === null) {
            firstUploadReaddirCount = readdirCallsCompleted;
          }
          uploadBatchCount += 1;
          activeUploads += 1;
          if (activeUploads > maxActiveUploads) {
            maxActiveUploads = activeUploads;
          }

          const paths = JSON.parse(init.body.get('paths'));
          const files = init.body.getAll('files');
          if (paths.length !== files.length) {
            alignedErrors.push(
              `Length mismatch: paths=${paths.length}, files=${files.length}`,
            );
          } else {
            for (let i = 0; i < paths.length; i += 1) {
              if (path.posix.basename(paths[i]) !== files[i].name) {
                alignedErrors.push(
                  `Name mismatch at ${i}: ${paths[i]} vs ${files[i].name}`,
                );
              }
              uploadedPaths.push(paths[i]);
            }
          }

          await new Promise((resolve) => setTimeout(resolve, 2));
          activeUploads -= 1;
          return makeMockUploadResponse(init.body);
        },
      });

      assert.equal(alignedErrors.length, 0, alignedErrors.join('; '));
      assert.ok(
        firstUploadReaddirCount !== null &&
          firstUploadReaddirCount < totalExpectedDirs,
        `Expected first POST /api/upload before all ${totalExpectedDirs} directories were walked, got ${firstUploadReaddirCount}`,
      );
      assert.ok(
        uploadBatchCount >= Math.ceil(5000 / 64),
        `Expected multiple batches, got ${uploadBatchCount}`,
      );
      assert.ok(
        maxActiveUploads <= DEFAULT_MAX_INFLIGHT_SMALL_BATCHES,
        `Expected <= ${DEFAULT_MAX_INFLIGHT_SMALL_BATCHES} active HTTP batches, got ${maxActiveUploads}`,
      );
      assert.equal(uploadedPaths.length, 5000);
      assert.equal(new Set(uploadedPaths).size, 5000);
      for (const rel of expectedPaths) {
        assert.ok(uploadedPaths.includes(rel), `Missing uploaded file: ${rel}`);
      }
      assert.equal(result.files.length, 5000);
      assert.equal(result.skippedHidden.length, 5);
      assert.equal(result.excludedCount, 5);
    } finally {
      fs.promises.readdir = originalReaddir;
    }
  });

  it('splits small batches by file count and byte cap and keeps FormData files aligned with paths', async () => {
    const dir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'batch-split-'));
    const folder = path.join(dir, 'bundle');
    fs.mkdirSync(folder, { recursive: true });

    const payloadSizes = [400, 400, 400, 700, 1200, 200];
    for (let i = 0; i < payloadSizes.length; i += 1) {
      const name = `item-${i}.bin`;
      fs.writeFileSync(
        path.join(folder, name),
        Buffer.alloc(payloadSizes[i], 0x41 + i),
      );
    }

    const seenBatches = [];
    const res = await uploadPathsStreaming({
      baseUrl: 'http://127.0.0.1:5050',
      inputPaths: [folder],
      cwd: dir,
      smallBatchMaxFiles: 10,
      smallBatchMaxBytes: 1000,
      maxInflightSmallBatches: 1,
      fetchImpl: async (_url, init) => {
        const paths = JSON.parse(init.body.get('paths'));
        const files = init.body.getAll('files');
        assert.equal(paths.length, files.length);
        const contents = [];
        for (let i = 0; i < paths.length; i += 1) {
          assert.equal(path.posix.basename(paths[i]), files[i].name);
          const buf = Buffer.from(await files[i].arrayBuffer());
          contents.push({ path: paths[i], size: buf.length, byte0: buf[0] });
        }
        seenBatches.push(contents);
        return makeMockUploadResponse(init.body);
      },
    });

    assert.equal(res.files.length, payloadSizes.length);
    assert.ok(
      seenBatches.length >= 4,
      `Expected byte-capped splitting into >= 4 batches, got ${seenBatches.length}`,
    );
    for (const batch of seenBatches) {
      const batchBytes = batch.reduce((sum, f) => sum + f.size, 0);
      if (batch.length > 1) {
        assert.ok(
          batchBytes <= 1000,
          `Multi-file batch exceeded byte cap: ${batchBytes}`,
        );
      }
      for (const f of batch) {
        const idx = Number(f.path.match(/item-(\d+)\.bin/)[1]);
        assert.equal(f.size, payloadSizes[idx]);
        assert.equal(f.byte0, 0x41 + idx);
      }
    }
  });

  it('opens blobs in uploadSmallBatch with bounded concurrency and preserves FormData alignment', async () => {
    const dir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'blob-conc-'));
    const items = [];
    for (let i = 0; i < 40; i += 1) {
      const filename = `f-${String(i).padStart(2, '0')}.txt`;
      const fullPath = path.join(dir, filename);
      fs.writeFileSync(fullPath, `payload-${i}`);
      items.push({
        fullPath,
        relativePath: `batch/${filename}`,
        filename,
        size: Buffer.byteLength(`payload-${i}`),
      });
    }

    const originalOpenAsBlob = fs.openAsBlob;
    let activeOpens = 0;
    let maxActiveOpens = 0;
    fs.openAsBlob = async (filePath) => {
      activeOpens += 1;
      if (activeOpens > maxActiveOpens) maxActiveOpens = activeOpens;
      await new Promise((resolve) => setTimeout(resolve, 2));
      try {
        return await originalOpenAsBlob.call(fs, filePath);
      } finally {
        activeOpens -= 1;
      }
    };

    try {
      let receivedPaths = null;
      let receivedTexts = null;
      await uploadSmallBatch({
        baseUrl: 'http://127.0.0.1:5050',
        items,
        fsConcurrency: DEFAULT_FS_CONCURRENCY,
        fetchImpl: async (_url, init) => {
          receivedPaths = JSON.parse(init.body.get('paths'));
          const files = init.body.getAll('files');
          receivedTexts = await Promise.all(files.map((blob) => blob.text()));
          return makeMockUploadResponse(init.body);
        },
      });

      assert.ok(
        maxActiveOpens <= DEFAULT_FS_CONCURRENCY,
        `Expected <= ${DEFAULT_FS_CONCURRENCY} concurrent openAsBlob calls, got ${maxActiveOpens}`,
      );
      assert.ok(
        maxActiveOpens > 1,
        `Expected concurrent openAsBlob calls, got max ${maxActiveOpens}`,
      );
      assert.equal(receivedPaths.length, 40);
      for (let i = 0; i < 40; i += 1) {
        assert.equal(
          receivedPaths[i],
          `batch/f-${String(i).padStart(2, '0')}.txt`,
        );
        assert.equal(receivedTexts[i], `payload-${i}`);
      }
    } finally {
      fs.openAsBlob = originalOpenAsBlob;
    }
  });

  it('applies backpressure so a stalled HTTP upload pauses directory walking', async () => {
    const dir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'backpressure-'));
    const folder = path.join(dir, 'many');
    fs.mkdirSync(folder, { recursive: true });
    const totalFiles = 160;
    for (let i = 0; i < totalFiles; i += 1) {
      fs.writeFileSync(
        path.join(folder, `file-${String(i).padStart(3, '0')}.txt`),
        `data-${i}`,
      );
    }

    const originalStat = fs.promises.stat;
    let statCalls = 0;
    fs.promises.stat = async (...args) => {
      statCalls += 1;
      return originalStat.apply(fs.promises, args);
    };

    let releaseFirstBatch;
    const firstBatchStarted = new Promise((resolve) => {
      releaseFirstBatch = resolve;
    });
    let unblockUpload;
    const uploadGate = new Promise((resolve) => {
      unblockUpload = resolve;
    });

    let batchIndex = 0;
    try {
      const uploadPromise = uploadPathsStreaming({
        baseUrl: 'http://127.0.0.1:5050',
        inputPaths: [folder],
        cwd: dir,
        fsConcurrency: 4,
        smallBatchMaxFiles: 4,
        maxInflightSmallBatches: 1,
        highWaterMark: 8,
        fetchImpl: async (_url, init) => {
          batchIndex += 1;
          if (batchIndex === 1) {
            releaseFirstBatch();
            await uploadGate;
          }
          return makeMockUploadResponse(init.body);
        },
      });

      await firstBatchStarted;
      // Allow any in-flight tasks up to highWaterMark to settle while HTTP is blocked
      await new Promise((resolve) => setTimeout(resolve, 60));
      const statCallsWhileBlocked = statCalls;

      // With maxInflight=1, batchMaxFiles=4, highWaterMark=8, fsConcurrency=4,
      // the walker must pause well before stating all 160 files.
      assert.ok(
        statCallsWhileBlocked < 40,
        `Expected backpressure to pause walker below 40 stat calls, got ${statCallsWhileBlocked}`,
      );

      unblockUpload();
      const res = await uploadPromise;
      assert.equal(res.files.length, totalFiles);
    } finally {
      fs.promises.stat = originalStat;
    }
  });

  it('halts directory walking and in-flight HTTP requests on AbortSignal without unhandled rejections', async () => {
    const dir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'abort-walk-'));
    const folder = path.join(dir, 'abortable');
    for (let d = 0; d < 15; d += 1) {
      const sub = path.join(folder, `d-${String(d).padStart(2, '0')}`);
      fs.mkdirSync(sub, { recursive: true });
      for (let f = 0; f < 20; f += 1) {
        fs.writeFileSync(path.join(sub, `f-${f}.txt`), 'hello');
      }
    }

    const unhandled = [];
    const onUnhandled = (reason) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    const abortController = new AbortController();
    let fetchAborted = false;
    let fetchCount = 0;

    try {
      await assert.rejects(
        () =>
          uploadPathsStreaming({
            baseUrl: 'http://127.0.0.1:5050',
            inputPaths: [folder],
            cwd: dir,
            smallBatchMaxFiles: 4,
            maxInflightSmallBatches: 2,
            highWaterMark: 8,
            signal: abortController.signal,
            fetchImpl: async (_url, init) => {
              fetchCount += 1;
              return new Promise((_resolve, reject) => {
                const abortNow = () => {
                  fetchAborted = true;
                  const err = new Error('The operation was aborted.');
                  err.name = 'AbortError';
                  reject(err);
                };
                if (init.signal && init.signal.aborted) {
                  abortNow();
                  return;
                }
                if (init.signal) {
                  init.signal.addEventListener('abort', abortNow, {
                    once: true,
                  });
                }
                if (fetchCount === 1) {
                  setTimeout(() => abortController.abort(), 5);
                }
              });
            },
          }),
        (err) => err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'),
      );

      await new Promise((resolve) => setTimeout(resolve, 40));
      assert.equal(fetchAborted, true);
      assert.equal(
        unhandled.length,
        0,
        `Unexpected unhandled rejections: ${unhandled.map(String).join(', ')}`,
      );
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('routes files >= parallelThresholdBytes to uploadFileParallel and falls back to uploadSmallBatch on 404/405/501', async () => {
    const dir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'mixed-large-'));
    const folder = path.join(dir, 'mixed');
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'small-a.txt'), 'small-a');
    fs.writeFileSync(
      path.join(folder, 'large-b.bin'),
      Buffer.alloc(4096, 0x7a),
    );
    fs.writeFileSync(
      path.join(folder, 'large-c.bin'),
      Buffer.alloc(4096, 0x79),
    );

    const parallelHits = [];
    const smallBatchPaths = [];
    const res = await uploadPathsStreaming({
      baseUrl: 'http://127.0.0.1:5050',
      inputPaths: [folder],
      cwd: dir,
      parallelThresholdBytes: 2048,
      chunkSizeBytes: 1024,
      smallBatchMaxFiles: 2,
      maxInflightSmallBatches: 1,
      fetchImpl: async (url, init) => {
        const urlStr = String(url);
        if (urlStr.endsWith('/api/upload-parallel')) {
          parallelHits.push(init.body.get('relativePath'));
          return new Response(JSON.stringify({ error: 'Not implemented' }), {
            status: 501,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (urlStr.endsWith('/api/upload')) {
          smallBatchPaths.push(...JSON.parse(init.body.get('paths')));
          return makeMockUploadResponse(init.body);
        }
        throw new Error(`Unexpected URL: ${urlStr}`);
      },
    });

    assert.equal(parallelHits.length, 1);
    assert.equal(res.files.length, 3);
    assert.deepEqual(smallBatchPaths.slice().sort(), [
      'mixed/large-b.bin',
      'mixed/large-c.bin',
      'mixed/small-a.txt',
    ]);
  });

  it('starts progress with null totals during streaming discovery and updates totals when discovery completes', async () => {
    const dir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'progress-stream-'));
    const folder = path.join(dir, 'docs');
    fs.mkdirSync(folder, { recursive: true });
    for (let i = 0; i < 6; i += 1) {
      fs.writeFileSync(path.join(folder, `doc-${i}.txt`), '1234567890');
    }

    const startCalls = [];
    const updateCalls = [];
    const stderr = createCaptureStream({ isTTY: true, columns: 120 });
    const baseProgress = createProgressReporter({
      stderr,
      isTTY: true,
      throttleMs: 0,
    });
    const spyProgress = {
      ...baseProgress,
      start(opts) {
        startCalls.push({ ...opts });
        return baseProgress.start(opts);
      },
      update(patch, force) {
        updateCalls.push({ ...patch });
        return baseProgress.update(patch, force);
      },
    };

    const res = await uploadPathsStreaming({
      baseUrl: 'http://127.0.0.1:5050',
      inputPaths: [folder],
      cwd: dir,
      smallBatchMaxFiles: 2,
      progress: spyProgress,
      fetchImpl: async (_url, init) => makeMockUploadResponse(init.body),
    });

    assert.equal(res.files.length, 6);
    assert.equal(startCalls.length, 1);
    assert.equal(startCalls[0].totalBytes, null);
    assert.equal(startCalls[0].totalFiles, null);
    assert.ok(
      updateCalls.some((u) => u.totalBytes === 60 && u.totalFiles === 6),
      'Expected progress.update to receive discovered totalBytes and totalFiles',
    );
  });

  it('streams folder uploads end-to-end via runCli against a live AirBridge server across multiple POST /api/upload batches', async () => {
    const { server } = require('../../server/index');
    const uploadsDir = process.env.AIRBRIDGE_UPLOADS_DIR;
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const workDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'e2e-stream-'));
      const folder = path.join(workDir, 'project');
      fs.mkdirSync(path.join(folder, 'sub'), { recursive: true });
      fs.writeFileSync(path.join(folder, '.DS_Store'), 'hidden');
      for (let i = 0; i < 12; i += 1) {
        const target =
          i % 2 === 0
            ? path.join(folder, `root-${i}.txt`)
            : path.join(folder, 'sub', `nested-${i}.txt`);
        fs.writeFileSync(target, `content-${i}`);
      }

      let uploadRequests = 0;
      const stdout = createCaptureStream();
      const stderr = createCaptureStream({ isTTY: true, columns: 120 });
      const code = await runCli(
        ['send', '--url', baseUrl, '--no-autostart', '--json', folder],
        {
          stdout,
          stderr,
          cwd: workDir,
          disableLocalStage: true,
          smallBatchMaxFiles: 4,
          maxInflightSmallBatches: 2,
          fetchImpl: async (url, init) => {
            if (String(url).endsWith('/api/upload')) {
              uploadRequests += 1;
            }
            return fetch(url, init);
          },
        },
      );

      assert.equal(code, 0, stderr.getText());
      assert.equal(uploadRequests, 3); // 12 files / 4 per batch
      const payload = JSON.parse(stdout.getText());
      assert.equal(payload.files.length, 12);
      assert.deepEqual(payload.skippedHidden, ['project/.DS_Store']);

      for (let i = 0; i < 12; i += 1) {
        const diskPath =
          i % 2 === 0
            ? path.join(uploadsDir, 'project', `root-${i}.txt`)
            : path.join(uploadsDir, 'project', 'sub', `nested-${i}.txt`);
        assert.equal(fs.readFileSync(diskPath, 'utf8'), `content-${i}`);
      }
    } finally {
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('walkUploadItems supports early break without leaving dangling promises or unhandled rejections', async () => {
    const dir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'early-break-'));
    const folder = path.join(dir, 'items');
    fs.mkdirSync(folder, { recursive: true });
    for (let i = 0; i < 30; i += 1) {
      fs.writeFileSync(path.join(folder, `f-${i}.txt`), 'x');
    }

    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    try {
      const seen = [];
      for await (const item of walkUploadItems([folder], dir, {
        highWaterMark: 4,
      })) {
        seen.push(item.relativePath);
        if (seen.length === 3) break;
      }
      assert.equal(seen.length, 3);
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(unhandled.length, 0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('overlaps large-file parallel upload with directory discovery and small-file batches without double-counting progress', async () => {
    const dir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'mixed-pipeline-'));
    const folder = path.join(dir, 'mixed');
    fs.mkdirSync(folder, { recursive: true });

    const largeSize = 128 * 1024; // 128 KiB (>= 64 KiB test threshold, 2 chunks of 64 KiB)
    const smallCount = 257; // > default highWaterMark (128)
    const smallPayload = Buffer.alloc(512, 0x61);
    fs.writeFileSync(
      path.join(folder, 'a-large-0.bin'),
      Buffer.alloc(largeSize, 0x4c),
    );
    for (let i = 0; i < smallCount; i += 1) {
      fs.writeFileSync(
        path.join(folder, `b-small-${String(i).padStart(3, '0')}.txt`),
        smallPayload,
      );
    }
    fs.writeFileSync(
      path.join(folder, 'z-large-1.bin'),
      Buffer.alloc(largeSize, 0x4d),
    );

    const expectedTotalFiles = smallCount + 2;
    const expectedTotalBytes = largeSize * 2 + smallCount * smallPayload.length;

    let releaseFirstLarge;
    const firstLargeGate = new Promise((resolve) => {
      releaseFirstLarge = resolve;
    });
    let firstLargeStarted = false;
    let firstLargeCompleted = false;
    let smallBatchStartedBeforeLargeFinished = false;
    let discoveryCompletedBeforeLargeFinished = false;
    let discoveryDone = false;
    let smallBatchSeen = false;

    const activeLargeFileIds = new Set();
    let maxConcurrentLargeFiles = 0;
    const largeChunksReceived = new Map();
    const uploadedViaSmall = [];
    const uploadedViaLarge = [];

    const maybeReleaseLarge = () => {
      if (discoveryDone && smallBatchSeen) {
        releaseFirstLarge();
      }
    };

    let trackedBytes = 0;
    let trackedFiles = 0;
    let discoveredTotals = null;
    const spyProgress = {
      start() {},
      update(patch) {
        if (
          patch &&
          patch.totalFiles === expectedTotalFiles &&
          patch.totalBytes === expectedTotalBytes
        ) {
          discoveredTotals = {
            totalFiles: patch.totalFiles,
            totalBytes: patch.totalBytes,
          };
          if (!firstLargeCompleted) {
            discoveryCompletedBeforeLargeFinished = true;
          }
          discoveryDone = true;
          maybeReleaseLarge();
        }
      },
      addBytes(delta) {
        trackedBytes += delta;
      },
      addPreexistingBytes() {},
      incrementFiles() {
        trackedFiles += 1;
      },
      finish() {},
    };

    const res = await uploadPathsStreaming({
      baseUrl: 'http://127.0.0.1:5050',
      inputPaths: [folder],
      cwd: dir,
      parallelThresholdBytes: 64 * 1024,
      chunkSizeBytes: 64 * 1024,
      concurrency: 2,
      smallBatchMaxFiles: 64,
      maxInflightSmallBatches: 2,
      highWaterMark: 128,
      progress: spyProgress,
      fetchImpl: async (url, init) => {
        const urlStr = String(url);
        if (urlStr.endsWith('/api/upload-parallel')) {
          const fileId = init.body.get('fileId');
          const relativePath = init.body.get('relativePath');
          const totalChunks = Number(init.body.get('totalChunks'));
          const chunkIndex = Number(init.body.get('chunkIndex'));
          const totalSize = Number(init.body.get('totalSize'));

          activeLargeFileIds.add(fileId);
          if (activeLargeFileIds.size > maxConcurrentLargeFiles) {
            maxConcurrentLargeFiles = activeLargeFileIds.size;
          }

          if (relativePath === 'mixed/a-large-0.bin') {
            firstLargeStarted = true;
            // Hold the first large file until both discovery and a small batch have fired.
            // If uploadFileParallel were awaited inline, this gate would deadlock.
            await firstLargeGate;
          }

          const seen = largeChunksReceived.get(fileId) || new Set();
          seen.add(chunkIndex);
          largeChunksReceived.set(fileId, seen);
          const completed = seen.size >= totalChunks;
          if (completed) {
            activeLargeFileIds.delete(fileId);
            uploadedViaLarge.push(relativePath);
            if (relativePath === 'mixed/a-large-0.bin') {
              firstLargeCompleted = true;
            }
          }
          return new Response(
            JSON.stringify({
              success: true,
              completed,
              file: completed
                ? {
                    name: path.posix.basename(relativePath),
                    relativePath,
                    size: totalSize,
                  }
                : undefined,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }

        if (urlStr.endsWith('/api/upload')) {
          if (firstLargeStarted && !firstLargeCompleted) {
            smallBatchStartedBeforeLargeFinished = true;
          }
          smallBatchSeen = true;
          maybeReleaseLarge();
          const paths = JSON.parse(init.body.get('paths'));
          uploadedViaSmall.push(...paths);
          return makeMockUploadResponse(init.body);
        }

        throw new Error(`Unexpected URL: ${urlStr}`);
      },
    });

    assert.equal(
      smallBatchStartedBeforeLargeFinished,
      true,
      'Expected uploadSmallBatch to start before the first large file finished',
    );
    assert.equal(
      discoveryCompletedBeforeLargeFinished,
      true,
      'Expected onDiscoveryComplete to fire before the first large file finished',
    );
    assert.deepEqual(discoveredTotals, {
      totalFiles: expectedTotalFiles,
      totalBytes: expectedTotalBytes,
    });
    assert.equal(
      maxConcurrentLargeFiles,
      1,
      `Expected at most 1 active uploadFileParallel transfer, got ${maxConcurrentLargeFiles}`,
    );
    assert.equal(uploadedViaLarge.length, 2);
    assert.equal(uploadedViaSmall.length, smallCount);
    assert.equal(res.files.length, expectedTotalFiles);
    assert.equal(
      new Set(res.files.map((f) => f.relativePath)).size,
      expectedTotalFiles,
    );
    assert.equal(trackedFiles, expectedTotalFiles);
    assert.equal(trackedBytes, expectedTotalBytes);
  });

  it('falls back cleanly from async parallelUnsupported while small batches are in flight and uploads every file once', async () => {
    const dir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'async-fallback-'));
    const folder = path.join(dir, 'mixed');
    fs.mkdirSync(folder, { recursive: true });

    const largeNames = ['a-large-1.bin', 'b-large-2.bin', 'c-large-3.bin'];
    for (const name of largeNames) {
      fs.writeFileSync(path.join(folder, name), Buffer.alloc(8192, 0x50));
    }
    const smallNames = [];
    for (let i = 0; i < 20; i += 1) {
      const name = `d-small-${String(i).padStart(2, '0')}.txt`;
      smallNames.push(name);
      fs.writeFileSync(path.join(folder, name), `small-${i}`);
    }

    const parallelHits = [];
    const smallBatchPaths = [];
    let batchIntegrityErrors = 0;

    const res = await uploadPathsStreaming({
      baseUrl: 'http://127.0.0.1:5050',
      inputPaths: [folder],
      cwd: dir,
      parallelThresholdBytes: 4096,
      chunkSizeBytes: 2048,
      smallBatchMaxFiles: 4,
      maxInflightSmallBatches: 2,
      fetchImpl: async (url, init) => {
        const urlStr = String(url);
        if (urlStr.endsWith('/api/upload-parallel')) {
          parallelHits.push(init.body.get('relativePath'));
          // Delay slightly so walker queues remaining large files and dispatches small batches first
          await new Promise((resolve) => setTimeout(resolve, 25));
          return new Response(JSON.stringify({ error: 'Not implemented' }), {
            status: 501,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (urlStr.endsWith('/api/upload')) {
          const paths = JSON.parse(init.body.get('paths'));
          const files = init.body.getAll('files');
          if (paths.length !== files.length || paths.length > 4) {
            batchIntegrityErrors += 1;
          }
          smallBatchPaths.push(...paths);
          await new Promise((resolve) => setTimeout(resolve, 5));
          return makeMockUploadResponse(init.body);
        }
        throw new Error(`Unexpected URL: ${urlStr}`);
      },
    });

    const expectedPaths = [
      ...largeNames.map((n) => `mixed/${n}`),
      ...smallNames.map((n) => `mixed/${n}`),
    ].sort();

    const attemptedLargeFiles = Array.from(new Set(parallelHits));
    assert.equal(attemptedLargeFiles.length, 1);
    assert.ok(
      largeNames.map((n) => `mixed/${n}`).includes(attemptedLargeFiles[0]),
    );
    assert.equal(batchIntegrityErrors, 0);
    assert.equal(res.files.length, expectedPaths.length);
    assert.deepEqual(smallBatchPaths.slice().sort(), expectedPaths);
    assert.equal(new Set(smallBatchPaths).size, expectedPaths.length);
  });

  it('cancels both lanes on AbortSignal during --resume mixed upload, settles all requests, and preserves resumablePaused metadata', async () => {
    const dir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'mixed-abort-resume-'));
    const folder = path.join(dir, 'resumable');
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(
      path.join(folder, 'a-large.bin'),
      Buffer.alloc(3 * 64 * 1024, 0x52),
    );
    for (let i = 0; i < 8; i += 1) {
      fs.writeFileSync(path.join(folder, `b-small-${i}.txt`), `small-${i}`);
    }

    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    const abortController = new AbortController();
    let chunk1InFlight = false;
    let smallInFlight = false;
    let smallAborted = false;
    let largeAborted = false;
    let pauseCalled = false;
    let pausedFileId = null;

    const maybeAbort = () => {
      if (chunk1InFlight && smallInFlight && !abortController.signal.aborted) {
        abortController.abort();
      }
    };

    try {
      let caughtErr = null;
      try {
        await uploadPathsStreaming({
          baseUrl: 'http://127.0.0.1:5050',
          inputPaths: [folder],
          cwd: dir,
          parallelThresholdBytes: 64 * 1024,
          chunkSizeBytes: 64 * 1024,
          concurrency: 1,
          smallBatchMaxFiles: 4,
          maxInflightSmallBatches: 1,
          resume: true,
          fetchImpl: async (url, init) => {
            const urlStr = String(url);
            if (urlStr.includes('/api/upload-parallel/status/')) {
              return new Response(JSON.stringify({ exists: false }), {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
              });
            }
            if (urlStr.includes('/pause')) {
              pauseCalled = true;
              const match = urlStr.match(
                /\/api\/upload-parallel\/([^/]+)\/pause/,
              );
              pausedFileId = match ? match[1] : null;
              // Delay pause slightly so the small batch rejects first
              await new Promise((resolve) => setTimeout(resolve, 25));
              return new Response(JSON.stringify({ success: true }), {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
              });
            }
            if (urlStr.endsWith('/api/upload-parallel')) {
              const chunkIndex = Number(init.body.get('chunkIndex'));
              if (chunkIndex === 0) {
                return new Response(
                  JSON.stringify({ success: true, completed: false }),
                  {
                    status: 200,
                    headers: { 'Content-Type': 'application/json' },
                  },
                );
              }
              return new Promise((_resolve, reject) => {
                const onAbort = () => {
                  largeAborted = true;
                  const err = new Error('The operation was aborted.');
                  err.name = 'AbortError';
                  reject(err);
                };
                if (init.signal && init.signal.aborted) {
                  onAbort();
                  return;
                }
                if (init.signal) {
                  init.signal.addEventListener('abort', onAbort, {
                    once: true,
                  });
                }
                chunk1InFlight = true;
                maybeAbort();
              });
            }
            if (urlStr.endsWith('/api/upload')) {
              return new Promise((_resolve, reject) => {
                const onAbort = () => {
                  smallAborted = true;
                  const err = new Error('The operation was aborted.');
                  err.name = 'AbortError';
                  reject(err);
                };
                if (init.signal && init.signal.aborted) {
                  onAbort();
                  return;
                }
                if (init.signal) {
                  init.signal.addEventListener('abort', onAbort, {
                    once: true,
                  });
                }
                smallInFlight = true;
                maybeAbort();
              });
            }
            throw new Error(`Unexpected URL: ${urlStr}`);
          },
          signal: abortController.signal,
        });
      } catch (err) {
        caughtErr = err;
      }

      assert.ok(caughtErr, 'Expected uploadPathsStreaming to reject on abort');
      assert.ok(
        caughtErr.name === 'AbortError' || caughtErr.code === 'ABORT_ERR',
        `Expected AbortError, got ${caughtErr.name}: ${caughtErr.message}`,
      );
      assert.equal(
        pauseCalled,
        true,
        'Expected pauseParallelUpload to be called',
      );
      assert.equal(
        caughtErr.resumablePaused,
        true,
        'Expected resumablePaused to be preserved on thrown AbortError',
      );
      assert.ok(caughtErr.fileId, 'Expected fileId to be preserved');
      assert.equal(caughtErr.fileId, pausedFileId);
      assert.equal(smallAborted, true);
      assert.equal(largeAborted, true);
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(unhandled.length, 0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('propagates fatal errors across lanes, cancels the other lane, and preserves resumablePaused metadata', async () => {
    const dir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'mixed-lane-errors-'));
    const folder = path.join(dir, 'errdir');
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(
      path.join(folder, 'a-large.bin'),
      Buffer.alloc(2 * 64 * 1024, 0x53),
    );
    for (let i = 0; i < 6; i += 1) {
      fs.writeFileSync(path.join(folder, `b-small-${i}.txt`), `small-${i}`);
    }

    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    try {
      // Subcase 1: Small batch fails with HTTP 500 while resumable large file is in flight
      let largeAbortedBySmallFailure = false;
      let pauseCalledOnSmallFailure = false;
      let releaseSmallFailure;
      const chunk1InFlightGate = new Promise((resolve) => {
        releaseSmallFailure = resolve;
      });

      let smallErr = null;
      try {
        await uploadPathsStreaming({
          baseUrl: 'http://127.0.0.1:5050',
          inputPaths: [folder],
          cwd: dir,
          parallelThresholdBytes: 64 * 1024,
          chunkSizeBytes: 64 * 1024,
          concurrency: 1,
          smallBatchMaxFiles: 3,
          maxInflightSmallBatches: 1,
          resume: true,
          fetchImpl: async (url, init) => {
            const urlStr = String(url);
            if (urlStr.includes('/api/upload-parallel/status/')) {
              return new Response(JSON.stringify({ exists: false }), {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
              });
            }
            if (urlStr.includes('/pause')) {
              pauseCalledOnSmallFailure = true;
              return new Response(JSON.stringify({ success: true }), {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
              });
            }
            if (urlStr.endsWith('/api/upload-parallel')) {
              const chunkIndex = Number(init.body.get('chunkIndex'));
              if (chunkIndex === 0) {
                return new Response(
                  JSON.stringify({ success: true, completed: false }),
                  {
                    status: 200,
                    headers: { 'Content-Type': 'application/json' },
                  },
                );
              }
              return new Promise((_resolve, reject) => {
                const onAbort = () => {
                  largeAbortedBySmallFailure = true;
                  const err = new Error('The operation was aborted.');
                  err.name = 'AbortError';
                  reject(err);
                };
                if (init.signal && init.signal.aborted) {
                  onAbort();
                  return;
                }
                if (init.signal) {
                  init.signal.addEventListener('abort', onAbort, {
                    once: true,
                  });
                }
                releaseSmallFailure();
              });
            }
            if (urlStr.endsWith('/api/upload')) {
              await chunk1InFlightGate;
              return new Response(
                JSON.stringify({ error: 'Small batch disk full' }),
                {
                  status: 500,
                  headers: { 'Content-Type': 'application/json' },
                },
              );
            }
            throw new Error(`Unexpected URL: ${urlStr}`);
          },
        });
      } catch (err) {
        smallErr = err;
      }

      assert.ok(smallErr, 'Expected small-batch 500 error');
      assert.match(smallErr.message, /Small batch disk full/);
      assert.equal(largeAbortedBySmallFailure, true);
      assert.equal(pauseCalledOnSmallFailure, true);
      assert.equal(smallErr.resumablePaused, true);
      assert.ok(smallErr.fileId);

      // Subcase 2: Large file fails with HTTP 400 while small batch is in flight
      let smallAbortedByLargeFailure = false;
      let releaseLargeFailure;
      const smallInFlightGate = new Promise((resolve) => {
        releaseLargeFailure = resolve;
      });

      let largeErr = null;
      try {
        await uploadPathsStreaming({
          baseUrl: 'http://127.0.0.1:5050',
          inputPaths: [folder],
          cwd: dir,
          parallelThresholdBytes: 64 * 1024,
          chunkSizeBytes: 64 * 1024,
          concurrency: 1,
          smallBatchMaxFiles: 3,
          maxInflightSmallBatches: 1,
          fetchImpl: async (url, init) => {
            const urlStr = String(url);
            if (urlStr.endsWith('/abort')) {
              return new Response(JSON.stringify({ success: true }), {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
              });
            }
            if (urlStr.endsWith('/api/upload-parallel')) {
              await smallInFlightGate;
              return new Response(
                JSON.stringify({ error: 'Invalid chunk checksum' }),
                {
                  status: 400,
                  headers: { 'Content-Type': 'application/json' },
                },
              );
            }
            if (urlStr.endsWith('/api/upload')) {
              releaseLargeFailure();
              return new Promise((_resolve, reject) => {
                const onAbort = () => {
                  smallAbortedByLargeFailure = true;
                  const err = new Error('The operation was aborted.');
                  err.name = 'AbortError';
                  reject(err);
                };
                if (init.signal && init.signal.aborted) {
                  onAbort();
                  return;
                }
                if (init.signal) {
                  init.signal.addEventListener('abort', onAbort, {
                    once: true,
                  });
                }
              });
            }
            throw new Error(`Unexpected URL: ${urlStr}`);
          },
        });
      } catch (err) {
        largeErr = err;
      }

      assert.ok(largeErr, 'Expected large-file 400 error');
      assert.match(largeErr.message, /Invalid chunk checksum/);
      assert.equal(smallAbortedByLargeFailure, true);

      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(unhandled.length, 0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
