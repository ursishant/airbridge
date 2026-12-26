'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createConcurrencyLimiter } = require('../../server/lib/concurrency');
const { encryptBufferAesGcm } = require('../lib/e2ee');
const {
  getDefaultDecryptConcurrency,
  resolveDecryptConcurrency,
  downloadAndMaybeDecryptFile,
} = require('../lib/receive');
const { watchFiles } = require('../lib/watch');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-cli-watch-concurrency-test-'),
);

after(() => {
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {
    // Ignore cleanup errors
  }
});

function createFakeStreamResponse(buf, { delayMs = 0, signal = null } = {}) {
  return {
    ok: true,
    status: 200,
    headers: {
      get(name) {
        if (String(name).toLowerCase() === 'content-length') {
          return String(buf.length);
        }
        return null;
      },
    },
    body: {
      async *[Symbol.asyncIterator]() {
        if (delayMs > 0) {
          await new Promise((resolve, reject) => {
            if (signal && signal.aborted) {
              const err = new Error('The operation was aborted.');
              err.name = 'AbortError';
              reject(err);
              return;
            }
            const timer = setTimeout(() => {
              if (signal) {
                signal.removeEventListener('abort', onAbort);
              }
              resolve();
            }, delayMs);
            const onAbort = () => {
              clearTimeout(timer);
              const err = new Error('The operation was aborted.');
              err.name = 'AbortError';
              reject(err);
            };
            if (signal) {
              signal.addEventListener('abort', onAbort, { once: true });
            }
          });
        }
        yield buf;
      },
    },
  };
}

async function waitForCondition(predicate, timeoutMs = 15000, intervalMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition.`);
}

describe('Watch mode shared download and decrypt concurrency limiters', () => {
  it('reserves at least one libuv thread in getDefaultDecryptConcurrency when UV_THREADPOOL_SIZE > 1', () => {
    const prevUvPool = process.env.UV_THREADPOOL_SIZE;
    const cpuCount =
      typeof os.availableParallelism === 'function'
        ? os.availableParallelism()
        : Array.isArray(os.cpus()) && os.cpus().length > 0
          ? os.cpus().length
          : 1;

    try {
      delete process.env.UV_THREADPOOL_SIZE;
      assert.equal(
        getDefaultDecryptConcurrency(),
        Math.max(1, Math.min(cpuCount, 3)),
      );

      process.env.UV_THREADPOOL_SIZE = '4';
      assert.equal(
        getDefaultDecryptConcurrency(),
        Math.max(1, Math.min(cpuCount, 3)),
      );

      process.env.UV_THREADPOOL_SIZE = '2';
      assert.equal(getDefaultDecryptConcurrency(), 1);

      process.env.UV_THREADPOOL_SIZE = '1';
      assert.equal(getDefaultDecryptConcurrency(), 1);

      process.env.UV_THREADPOOL_SIZE = '8';
      assert.equal(
        getDefaultDecryptConcurrency(),
        Math.max(1, Math.min(cpuCount, 7)),
      );

      assert.equal(resolveDecryptConcurrency(2), 2);
      assert.equal(
        resolveDecryptConcurrency(null),
        getDefaultDecryptConcurrency(),
      );
    } finally {
      if (prevUvPool === undefined) {
        delete process.env.UV_THREADPOOL_SIZE;
      } else {
        process.env.UV_THREADPOOL_SIZE = prevUvPool;
      }
    }
  });

  it('caps concurrent decryptions in downloadAndMaybeDecryptFile when decryptLimiter is provided and preserves default behavior when omitted', async () => {
    const outDir = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'download-decrypt-limiter-'),
    );
    const passphrase = 'shared-limiter-passphrase';
    const fileCount = 6;
    const fixtures = await Promise.all(
      Array.from({ length: fileCount }, async (_, idx) => {
        const plainName = `doc-${idx}.txt`;
        const plainText = `secret-payload-${idx}`;
        const encrypted = await encryptBufferAesGcm(
          Buffer.from(plainText, 'utf8'),
          passphrase,
          { name: plainName },
        );
        return {
          remotePath: encrypted.encryptedName,
          plainName,
          plainText,
          bytes: encrypted.bytes,
        };
      }),
    );

    const innerLimiter = createConcurrencyLimiter(2);
    let activeDecrypts = 0;
    let peakDecrypts = 0;
    let limiterInvocations = 0;
    const trackingDecryptLimiter = (fn) =>
      innerLimiter(async () => {
        limiterInvocations += 1;
        activeDecrypts += 1;
        if (activeDecrypts > peakDecrypts) {
          peakDecrypts = activeDecrypts;
        }
        try {
          return await fn();
        } finally {
          activeDecrypts -= 1;
        }
      });

    const results = await Promise.all(
      fixtures.map((item) =>
        downloadAndMaybeDecryptFile({
          url: `http://127.0.0.1:5050/api/files/${item.remotePath}`,
          destPath: path.join(outDir, item.remotePath),
          remotePath: item.remotePath,
          outDir,
          decrypt: true,
          getPassphrase: async () => passphrase,
          fetchImpl: async () => createFakeStreamResponse(item.bytes),
          decryptLimiter: trackingDecryptLimiter,
        }),
      ),
    );

    assert.equal(results.length, fileCount);
    assert.equal(limiterInvocations, fileCount);
    assert.ok(peakDecrypts >= 1 && peakDecrypts <= 2);

    for (const item of fixtures) {
      assert.equal(
        fs.readFileSync(path.join(outDir, item.plainName), 'utf8'),
        item.plainText,
      );
    }

    // Omitting decryptLimiter preserves identical behavior for existing callers
    const defaultOutDir = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'download-decrypt-default-'),
    );
    const single = await downloadAndMaybeDecryptFile({
      url: `http://127.0.0.1:5050/api/files/${fixtures[0].remotePath}`,
      destPath: path.join(defaultOutDir, fixtures[0].remotePath),
      remotePath: fixtures[0].remotePath,
      outDir: defaultOutDir,
      decrypt: true,
      getPassphrase: async () => passphrase,
      fetchImpl: async () => createFakeStreamResponse(fixtures[0].bytes),
    });
    assert.equal(single.decrypted, true);
    assert.equal(
      fs.readFileSync(path.join(defaultOutDir, fixtures[0].plainName), 'utf8'),
      fixtures[0].plainText,
    );
  });

  it('cleans up temporary .enc file when aborted while queued in decryptLimiter', async () => {
    const outDir = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'decrypt-abort-cleanup-'),
    );
    const passphrase = 'abort-cleanup-passphrase';
    const encrypted = await encryptBufferAesGcm(
      Buffer.from('abort-me', 'utf8'),
      passphrase,
      { name: 'aborted.txt' },
    );

    const controller = new AbortController();
    const blockingLimiter = (fn) =>
      new Promise((resolve, reject) => {
        setTimeout(() => {
          Promise.resolve().then(fn).then(resolve, reject);
        }, 30);
      });

    const promise = downloadAndMaybeDecryptFile({
      url: `http://127.0.0.1:5050/api/files/${encrypted.encryptedName}`,
      destPath: path.join(outDir, encrypted.encryptedName),
      remotePath: encrypted.encryptedName,
      outDir,
      decrypt: true,
      getPassphrase: async () => {
        controller.abort();
        return passphrase;
      },
      fetchImpl: async () => createFakeStreamResponse(encrypted.bytes),
      decryptLimiter: blockingLimiter,
      signal: controller.signal,
    });

    await assert.rejects(
      () => promise,
      (err) => err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'),
    );

    const remainingFiles = fs.readdirSync(outDir);
    assert.deepEqual(remainingFiles, []);
  });

  it('caps global concurrent HTTP downloads across 12 staggered encrypted files_uploaded events', async () => {
    const outDir = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'watch-12-batches-'),
    );
    const passphrase = 'watch-burst-passphrase';
    const batchCount = 12;
    const filesPerBatch = 8;
    const totalFiles = batchCount * filesPerBatch;

    // Pre-generate 8 distinct encrypted templates and reuse across batches under unique names
    const templates = await Promise.all(
      Array.from({ length: filesPerBatch }, async (_, idx) => {
        const content = `batch-template-${idx}`;
        const encrypted = await encryptBufferAesGcm(
          Buffer.from(content, 'utf8'),
          passphrase,
          { name: `file-${idx}.txt` },
        );
        return { content, bytes: encrypted.bytes };
      }),
    );

    const fileMap = new Map();
    const batches = [];
    for (let b = 0; b < batchCount; b += 1) {
      const batchFiles = [];
      for (let f = 0; f < filesPerBatch; f += 1) {
        const rel = `batch-${b}/file-${f}.txt.abenc`;
        fileMap.set(rel, templates[f]);
        batchFiles.push({ name: `file-${f}.txt.abenc`, relativePath: rel });
      }
      batches.push(batchFiles);
    }

    const sockets = [];
    class FakeWebSocket extends EventEmitter {
      constructor(url) {
        super();
        this.url = url;
        this.readyState = 1;
        sockets.push(this);
      }
      close() {
        this.readyState = 3;
      }
      terminate() {
        this.readyState = 3;
      }
    }

    let activeFetches = 0;
    let peakFetches = 0;
    let totalFetches = 0;
    const receivedEvents = [];
    const errorEvents = [];
    const controller = new AbortController();

    const watchPromise = watchFiles({
      baseUrl: 'http://127.0.0.1:5050',
      outDir,
      concurrency: 6,
      decrypt: true,
      passphrase,
      WebSocketImpl: FakeWebSocket,
      signal: controller.signal,
      fetchImpl: async (url, init) => {
        activeFetches += 1;
        totalFetches += 1;
        if (activeFetches > peakFetches) {
          peakFetches = activeFetches;
        }
        const rel = decodeURIComponent(url.split('/api/files/')[1] || '');
        const entry = fileMap.get(rel);
        assert.ok(entry, `Unexpected fetch URL: ${url}`);
        const baseResp = createFakeStreamResponse(entry.bytes, {
          delayMs: 15,
          signal: init && init.signal,
        });
        return {
          ...baseResp,
          body: {
            async *[Symbol.asyncIterator]() {
              try {
                for await (const chunk of baseResp.body) {
                  yield chunk;
                }
              } finally {
                activeFetches -= 1;
              }
            },
          },
        };
      },
      onFileReceived: (evt) => receivedEvents.push(evt),
      onFileError: (evt) => errorEvents.push(evt),
    });

    await waitForCondition(() => sockets.length === 1);
    sockets[0].emit(
      'message',
      JSON.stringify({ type: 'init', clientId: 'watch-burst', devices: [] }),
    );

    // Emit 12 staggered files_uploaded events of 8 files each
    for (let b = 0; b < batchCount; b += 1) {
      sockets[0].emit(
        'message',
        JSON.stringify({
          type: 'files_uploaded',
          isSelfUpload: false,
          sender: 'Sender',
          files: batches[b],
        }),
      );
      await new Promise((r) => setTimeout(r, 5));
    }

    await waitForCondition(
      () => receivedEvents.length === totalFiles,
      30000,
      25,
    );

    controller.abort();
    const summary = await watchPromise;

    assert.equal(summary.stopped, true);
    assert.equal(summary.downloadsCompleted, totalFiles);
    assert.equal(totalFetches, totalFiles);
    assert.equal(errorEvents.length, 0);
    assert.ok(
      peakFetches <= 6,
      `Expected peak concurrent HTTP fetches <= 6, got ${peakFetches}`,
    );
    assert.ok(
      peakFetches >= 2,
      `Expected concurrent HTTP fetches to overlap, got peak ${peakFetches}`,
    );

    // Spot-check decrypted output across first and last batches
    assert.equal(
      fs.readFileSync(path.join(outDir, 'batch-0', 'file-0.txt'), 'utf8'),
      'batch-template-0',
    );
    assert.equal(
      fs.readFileSync(path.join(outDir, 'batch-11', 'file-7.txt'), 'utf8'),
      'batch-template-7',
    );
  });

  it('skips queued files without invoking fetchImpl and drains cleanly when signal aborts', async () => {
    const outDir = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'watch-abort-queued-'),
    );
    const sockets = [];
    class FakeWebSocket extends EventEmitter {
      constructor(url) {
        super();
        this.url = url;
        this.readyState = 1;
        sockets.push(this);
      }
      close() {
        this.readyState = 3;
      }
      terminate() {
        this.readyState = 3;
      }
    }

    const controller = new AbortController();
    const fetchedPaths = [];
    const receivedEvents = [];
    const errorEvents = [];

    const watchPromise = watchFiles({
      baseUrl: 'http://127.0.0.1:5050',
      outDir,
      concurrency: 2,
      WebSocketImpl: FakeWebSocket,
      signal: controller.signal,
      fetchImpl: async (url, init) => {
        const rel = decodeURIComponent(url.split('/api/files/')[1] || '');
        fetchedPaths.push(rel);
        const signal = init && init.signal;
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          body: {
            async *[Symbol.asyncIterator]() {
              yield Buffer.from('partial');
              await new Promise((_resolve, reject) => {
                if (signal && signal.aborted) {
                  const err = new Error('The operation was aborted.');
                  err.name = 'AbortError';
                  reject(err);
                  return;
                }
                if (signal) {
                  signal.addEventListener(
                    'abort',
                    () => {
                      const err = new Error('The operation was aborted.');
                      err.name = 'AbortError';
                      reject(err);
                    },
                    { once: true },
                  );
                }
              });
            },
          },
        };
      },
      onFileReceived: (evt) => receivedEvents.push(evt),
      onFileError: (evt) => errorEvents.push(evt),
    });

    await waitForCondition(() => sockets.length === 1);
    sockets[0].emit(
      'message',
      JSON.stringify({ type: 'init', clientId: 'watch-abort-q', devices: [] }),
    );

    // Emit 3 overlapping batches of 4 files each (12 total) with concurrency: 2
    for (let b = 0; b < 3; b += 1) {
      sockets[0].emit(
        'message',
        JSON.stringify({
          type: 'files_uploaded',
          isSelfUpload: false,
          sender: 'Sender',
          files: Array.from({ length: 4 }, (_, f) => ({
            name: `f-${b}-${f}.bin`,
            relativePath: `f-${b}-${f}.bin`,
          })),
        }),
      );
    }

    await waitForCondition(() => fetchedPaths.length === 2);
    // Allow microtasks to verify no more than 2 fetches start while active slots are occupied
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(fetchedPaths.length, 2);

    controller.abort();
    const summary = await watchPromise;

    assert.equal(summary.stopped, true);
    assert.equal(summary.downloadsCompleted, 0);
    assert.equal(
      fetchedPaths.length,
      2,
      `Expected queued files not to invoke fetchImpl after abort, got ${fetchedPaths.length} fetches`,
    );
    assert.equal(receivedEvents.length, 0);
    assert.equal(errorEvents.length, 0);
    assert.deepEqual(fs.readdirSync(outDir), []);
  });
});
