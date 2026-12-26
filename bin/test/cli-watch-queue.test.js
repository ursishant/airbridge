'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-cli-watch-queue-test-'),
);

const { encryptBufferAesGcm } = require('../lib/e2ee');
const {
  decryptDownloadedFile,
  resolveMaxPendingDecryptions,
} = require('../lib/receive');
const { resolveWatchDecryptConcurrency, watchFiles } = require('../lib/watch');

after(() => {
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {
    // Ignore temp dir cleanup errors
  }
});

class FakeWebSocket extends EventEmitter {
  constructor(url) {
    super();
    this.url = url;
    this.readyState = 1;
    this.closedWith = null;
  }

  close(code, reason) {
    this.readyState = 3;
    this.closedWith = { code, reason };
  }

  terminate() {
    this.readyState = 3;
  }
}

function createFakeResponse(status, body, headers = {}) {
  const normalizedHeaders = new Map(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]),
  );
  const buf = Buffer.isBuffer(body)
    ? body
    : Buffer.from(
        typeof body === 'string' ? body : JSON.stringify(body),
        'utf8',
      );

  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(name) {
        return normalizedHeaders.get(String(name).toLowerCase()) || null;
      },
    },
    body: {
      async *[Symbol.asyncIterator]() {
        yield buf;
      },
    },
    async arrayBuffer() {
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    },
  };
}

async function waitForCondition(predicate, timeoutMs = 8000, intervalMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition.`);
}

function listFilesRecursive(dir) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listFilesRecursive(full));
    } else {
      results.push(full);
    }
  }
  return results;
}

function countTempEncFiles(dir) {
  return listFilesRecursive(dir).filter((filePath) =>
    path.basename(filePath).startsWith('.airbridge-enc-'),
  ).length;
}

describe('CLI watch persistent bounded queue & path deduplication', () => {
  it('computes libuv-safe decrypt concurrency leaving at least one threadpool thread free', () => {
    const prevUvPool = process.env.UV_THREADPOOL_SIZE;
    try {
      delete process.env.UV_THREADPOOL_SIZE;
      const defaultCap = resolveWatchDecryptConcurrency();
      assert.ok(defaultCap >= 1 && defaultCap <= 3);

      process.env.UV_THREADPOOL_SIZE = '4';
      const cap4 = resolveWatchDecryptConcurrency();
      assert.ok(cap4 >= 1 && cap4 <= 3);

      process.env.UV_THREADPOOL_SIZE = '1';
      assert.equal(resolveWatchDecryptConcurrency(), 1);

      process.env.UV_THREADPOOL_SIZE = '2';
      assert.equal(resolveWatchDecryptConcurrency(), 1);

      // Explicit override is honored
      assert.equal(resolveWatchDecryptConcurrency(5), 5);
    } finally {
      if (prevUvPool === undefined) {
        delete process.env.UV_THREADPOOL_SIZE;
      } else {
        process.env.UV_THREADPOOL_SIZE = prevUvPool;
      }
    }
  });

  it('caps concurrent downloads, decryptions, and pending temp files across 12 overlapping files_uploaded batches', async () => {
    const outDir = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'watch-cross-batch-'),
    );
    const passphrase = 'cross-batch-passphrase';
    const expectedDecryptCap = resolveWatchDecryptConcurrency();
    const expectedMaxPending = resolveMaxPendingDecryptions(
      null,
      expectedDecryptCap,
    );

    const sockets = [];
    class TrackedSocket extends FakeWebSocket {
      constructor(url) {
        super(url);
        sockets.push(this);
      }
    }

    let activeDownloads = 0;
    let peakDownloads = 0;
    let activeDecrypts = 0;
    let peakDecrypts = 0;
    let peakTempEncFiles = 0;

    const payloads = new Map();
    const totalBatches = 12;
    const filesPerBatch = 8;
    const totalFiles = totalBatches * filesPerBatch;

    for (let b = 0; b < totalBatches; b += 1) {
      for (let i = 0; i < filesPerBatch; i += 1) {
        const idx = b * filesPerBatch + i;
        const name = `file-${String(idx).padStart(3, '0')}.txt`;
        payloads.set(`${name}.abenc`, Buffer.from(`cipher-${idx}`));
      }
    }

    const received = [];
    const errors = [];
    const controller = new AbortController();

    const watchPromise = watchFiles({
      baseUrl: 'http://127.0.0.1:5050',
      outDir,
      concurrency: 6,
      passphrase,
      WebSocketImpl: TrackedSocket,
      signal: controller.signal,
      fetchImpl: async (url) => {
        activeDownloads += 1;
        peakDownloads = Math.max(peakDownloads, activeDownloads);
        try {
          const remoteName = decodeURIComponent(String(url).split('/').pop());
          await new Promise((r) => setTimeout(r, 8));
          peakTempEncFiles = Math.max(
            peakTempEncFiles,
            countTempEncFiles(outDir),
          );
          return createFakeResponse(200, payloads.get(remoteName));
        } finally {
          activeDownloads -= 1;
        }
      },
      decryptFileImpl: async (opts) => {
        activeDecrypts += 1;
        peakDecrypts = Math.max(peakDecrypts, activeDecrypts);
        peakTempEncFiles = Math.max(
          peakTempEncFiles,
          countTempEncFiles(outDir),
        );
        try {
          await new Promise((r) => setTimeout(r, 18));
          const plainName = opts.fallbackName.replace(/\.abenc$/i, '');
          const localPath = path.join(opts.targetDir, plainName);
          const content = fs.readFileSync(opts.encryptedPath);
          fs.writeFileSync(localPath, content);
          if (opts.removeEncryptedSource) {
            await fs.promises.unlink(opts.encryptedPath);
          }
          return {
            remotePath: plainName,
            localPath,
            size: content.length,
            decrypted: true,
            renamed: false,
          };
        } finally {
          activeDecrypts -= 1;
        }
      },
      onFileReceived: (evt) => received.push(evt),
      onFileError: (evt) => errors.push(evt),
    });

    await waitForCondition(() => sockets.length === 1);
    sockets[0].emit(
      'message',
      JSON.stringify({ type: 'init', clientId: 'cli-cross', devices: [] }),
    );

    // Emit 12 staggered files_uploaded events of 8 .abenc files each
    for (let b = 0; b < totalBatches; b += 1) {
      const files = [];
      for (let i = 0; i < filesPerBatch; i += 1) {
        const idx = b * filesPerBatch + i;
        const remote = `file-${String(idx).padStart(3, '0')}.txt.abenc`;
        files.push({ name: remote, relativePath: remote });
      }
      sockets[0].emit(
        'message',
        JSON.stringify({
          type: 'files_uploaded',
          isSelfUpload: false,
          sender: 'Peer',
          files,
        }),
      );
      await new Promise((r) => setTimeout(r, 5));
    }

    await waitForCondition(() => received.length === totalFiles, 10000);

    controller.abort();
    const summary = await watchPromise;

    assert.equal(errors.length, 0);
    assert.equal(summary.downloadsCompleted, totalFiles);
    assert.ok(
      peakDownloads <= 6,
      `Expected peakDownloads <= 6, got ${peakDownloads}`,
    );
    assert.ok(
      peakDecrypts <= expectedDecryptCap,
      `Expected peakDecrypts <= ${expectedDecryptCap}, got ${peakDecrypts}`,
    );
    assert.ok(
      peakTempEncFiles <= expectedMaxPending,
      `Expected peakTempEncFiles <= ${expectedMaxPending}, got ${peakTempEncFiles}`,
    );
    assert.equal(countTempEncFiles(outDir), 0);
  });

  it('applies backpressure to Stage 1 encrypted downloads when decryption is slow without blocking plaintext files', async () => {
    const outDir = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'watch-backpressure-'),
    );
    const sockets = [];
    class TrackedSocket extends FakeWebSocket {
      constructor(url) {
        super(url);
        sockets.push(this);
      }
    }

    const startedDownloads = [];
    const decryptGates = [];
    let peakTempEncFiles = 0;
    const received = [];
    const errors = [];
    const controller = new AbortController();

    const watchPromise = watchFiles({
      baseUrl: 'http://127.0.0.1:5050',
      outDir,
      concurrency: 6,
      decryptConcurrency: 1,
      maxPendingDecryptions: 2,
      passphrase: 'bp-passphrase',
      WebSocketImpl: TrackedSocket,
      signal: controller.signal,
      fetchImpl: async (url) => {
        const remoteName = decodeURIComponent(String(url).split('/').pop());
        startedDownloads.push(remoteName);
        return createFakeResponse(200, `body-${remoteName}`);
      },
      decryptFileImpl: async (opts) => {
        peakTempEncFiles = Math.max(
          peakTempEncFiles,
          countTempEncFiles(outDir),
        );
        await new Promise((resolve) => {
          decryptGates.push(resolve);
        });
        const plainName = opts.fallbackName.replace(/\.abenc$/i, '');
        const localPath = path.join(opts.targetDir, plainName);
        const content = fs.readFileSync(opts.encryptedPath);
        fs.writeFileSync(localPath, content);
        if (opts.removeEncryptedSource) {
          await fs.promises.unlink(opts.encryptedPath);
        }
        return {
          remotePath: plainName,
          localPath,
          size: content.length,
          decrypted: true,
          renamed: false,
        };
      },
      onFileReceived: (evt) => received.push(evt),
      onFileError: (evt) => errors.push(evt),
    });

    await waitForCondition(() => sockets.length === 1);
    sockets[0].emit(
      'message',
      JSON.stringify({ type: 'init', clientId: 'cli-bp', devices: [] }),
    );

    // Send 5 encrypted files followed by 1 plaintext file
    sockets[0].emit(
      'message',
      JSON.stringify({
        type: 'files_uploaded',
        isSelfUpload: false,
        sender: 'Peer',
        files: [
          { name: 'e1.txt.abenc', relativePath: 'e1.txt.abenc' },
          { name: 'e2.txt.abenc', relativePath: 'e2.txt.abenc' },
          { name: 'e3.txt.abenc', relativePath: 'e3.txt.abenc' },
          { name: 'e4.txt.abenc', relativePath: 'e4.txt.abenc' },
          { name: 'e5.txt.abenc', relativePath: 'e5.txt.abenc' },
          { name: 'plain.txt', relativePath: 'plain.txt' },
        ],
      }),
    );

    // Plaintext file completes even while Stage 2 decrypt is blocked, and only 2 encrypted downloads start
    await waitForCondition(
      () =>
        decryptGates.length === 1 &&
        received.some((e) => e.remotePath === 'plain.txt'),
    );
    await new Promise((r) => setTimeout(r, 40));

    const encDownloadsSoFar = startedDownloads.filter((name) =>
      name.endsWith('.abenc'),
    );
    assert.equal(
      encDownloadsSoFar.length,
      2,
      `Expected Stage 1 to pause at maxPendingDecryptions=2, got ${encDownloadsSoFar.join(', ')}`,
    );
    assert.equal(countTempEncFiles(outDir), 2);

    // Release decrypts one by one and confirm Stage 1 resumes
    for (let step = 0; step < 5; step += 1) {
      await waitForCondition(() => decryptGates.length > step);
      decryptGates[step]();
    }

    await waitForCondition(() => received.length === 6);
    controller.abort();
    const summary = await watchPromise;

    assert.equal(errors.length, 0);
    assert.equal(summary.downloadsCompleted, 6);
    assert.ok(peakTempEncFiles <= 2);
    assert.equal(countTempEncFiles(outDir), 0);
  });

  it('coalesces queued duplicate paths and serializes overlapping active re-uploads with latest content', async () => {
    const outDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'watch-dedup-'));
    const sockets = [];
    class TrackedSocket extends FakeWebSocket {
      constructor(url) {
        super(url);
        sockets.push(this);
      }
    }

    let version = 1;
    const inFlightPerPath = new Map();
    let maxConcurrentSamePath = 0;
    const downloadCounts = new Map();
    let releaseFirstDup = null;
    const received = [];
    const errors = [];
    const controller = new AbortController();

    const watchPromise = watchFiles({
      baseUrl: 'http://127.0.0.1:5050',
      outDir,
      concurrency: 1,
      overwrite: true,
      WebSocketImpl: TrackedSocket,
      signal: controller.signal,
      fetchImpl: async (url) => {
        const remoteName = decodeURIComponent(String(url).split('/').pop());
        downloadCounts.set(
          remoteName,
          (downloadCounts.get(remoteName) || 0) + 1,
        );
        const current = (inFlightPerPath.get(remoteName) || 0) + 1;
        inFlightPerPath.set(remoteName, current);
        maxConcurrentSamePath = Math.max(maxConcurrentSamePath, current);

        try {
          if (
            remoteName === 'active.txt' &&
            downloadCounts.get(remoteName) === 1
          ) {
            await new Promise((resolve) => {
              releaseFirstDup = resolve;
            });
            return createFakeResponse(200, 'active-v1');
          }
          if (remoteName === 'active.txt') {
            return createFakeResponse(200, `active-v${version}`);
          }
          return createFakeResponse(200, `queued-v${version}`);
        } finally {
          inFlightPerPath.set(
            remoteName,
            (inFlightPerPath.get(remoteName) || 1) - 1,
          );
        }
      },
      onFileReceived: (evt) => received.push(evt),
      onFileError: (evt) => errors.push(evt),
    });

    await waitForCondition(() => sockets.length === 1);
    sockets[0].emit(
      'message',
      JSON.stringify({ type: 'init', clientId: 'cli-dedup', devices: [] }),
    );

    // Event 1: active.txt starts immediately (concurrency=1), queued.txt waits in queue
    sockets[0].emit(
      'message',
      JSON.stringify({
        type: 'files_uploaded',
        isSelfUpload: false,
        sender: 'Sender1',
        files: [
          { name: 'active.txt', relativePath: 'active.txt' },
          { name: 'queued.txt', relativePath: 'queued.txt' },
        ],
      }),
    );

    await waitForCondition(() => typeof releaseFirstDup === 'function');

    // Event 2 & 3 overlap while active.txt is still downloading and queued.txt is still queued
    version = 2;
    sockets[0].emit(
      'message',
      JSON.stringify({
        type: 'files_uploaded',
        isSelfUpload: false,
        sender: 'Sender2',
        files: [
          { name: 'active.txt', relativePath: 'active.txt' },
          { name: 'queued.txt', relativePath: 'queued.txt' },
        ],
      }),
    );
    version = 3;
    sockets[0].emit(
      'message',
      JSON.stringify({
        type: 'files_uploaded',
        isSelfUpload: false,
        sender: 'Sender3',
        files: [
          { name: 'active.txt', relativePath: 'active.txt' },
          { name: 'queued.txt', relativePath: 'queued.txt' },
        ],
      }),
    );

    // Let first active.txt finish; queued.txt runs once (coalesced), active.txt runs one follow-up pass
    releaseFirstDup();

    await waitForCondition(() => received.length === 3);
    controller.abort();
    const summary = await watchPromise;

    assert.equal(errors.length, 0);
    assert.equal(maxConcurrentSamePath, 1);
    assert.equal(downloadCounts.get('queued.txt'), 1);
    assert.equal(downloadCounts.get('active.txt'), 2);
    assert.equal(summary.downloadsCompleted, 3);
    assert.equal(
      fs.readFileSync(path.join(outDir, 'active.txt'), 'utf8'),
      'active-v3',
    );
    assert.equal(
      fs.readFileSync(path.join(outDir, 'queued.txt'), 'utf8'),
      'queued-v3',
    );
  });

  it('preserves overlapping re-uploads under --rename via follow-up pass without concurrent writes', async () => {
    const outDir = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'watch-dedup-rename-'),
    );
    const sockets = [];
    class TrackedSocket extends FakeWebSocket {
      constructor(url) {
        super(url);
        sockets.push(this);
      }
    }

    let attempt = 0;
    let releaseFirst = null;
    let activeForDoc = 0;
    let maxActiveForDoc = 0;
    const received = [];
    const errors = [];
    const controller = new AbortController();

    const watchPromise = watchFiles({
      baseUrl: 'http://127.0.0.1:5050',
      outDir,
      rename: true,
      WebSocketImpl: TrackedSocket,
      signal: controller.signal,
      fetchImpl: async () => {
        attempt += 1;
        const myAttempt = attempt;
        activeForDoc += 1;
        maxActiveForDoc = Math.max(maxActiveForDoc, activeForDoc);
        try {
          if (myAttempt === 1) {
            await new Promise((resolve) => {
              releaseFirst = resolve;
            });
          }
          return createFakeResponse(200, `doc-copy-${myAttempt}`);
        } finally {
          activeForDoc -= 1;
        }
      },
      onFileReceived: (evt) => received.push(evt),
      onFileError: (evt) => errors.push(evt),
    });

    await waitForCondition(() => sockets.length === 1);
    sockets[0].emit(
      'message',
      JSON.stringify({ type: 'init', clientId: 'cli-rename', devices: [] }),
    );

    sockets[0].emit(
      'message',
      JSON.stringify({
        type: 'files_uploaded',
        isSelfUpload: false,
        sender: 'Peer',
        files: [{ name: 'doc.txt', relativePath: 'doc.txt' }],
      }),
    );

    await waitForCondition(() => typeof releaseFirst === 'function');

    // Second event arrives while first transfer of doc.txt is active
    sockets[0].emit(
      'message',
      JSON.stringify({
        type: 'files_uploaded',
        isSelfUpload: false,
        sender: 'Peer',
        files: [{ name: 'doc.txt', relativePath: 'doc.txt' }],
      }),
    );

    releaseFirst();
    await waitForCondition(() => received.length === 2);

    controller.abort();
    const summary = await watchPromise;

    assert.equal(errors.length, 0);
    assert.equal(maxActiveForDoc, 1);
    assert.equal(summary.downloadsCompleted, 2);
    assert.equal(
      fs.readFileSync(path.join(outDir, 'doc.txt'), 'utf8'),
      'doc-copy-1',
    );
    assert.equal(
      fs.readFileSync(path.join(outDir, 'doc (1).txt'), 'utf8'),
      'doc-copy-2',
    );
  });

  it('cancels unstarted queued work and cleans up buffered temp .enc files on mid-burst abort', async () => {
    const outDir = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'watch-abort-burst-'),
    );
    const passphrase = 'abort-burst-passphrase';
    const encPayload = await encryptBufferAesGcm(
      Buffer.from('secret-abort-payload'),
      passphrase,
      { name: 'item.txt' },
    );

    const sockets = [];
    class TrackedSocket extends FakeWebSocket {
      constructor(url) {
        super(url);
        sockets.push(this);
      }
    }

    const startedDownloads = [];
    let activeDecryptEntered = false;
    let decryptCount = 0;
    const received = [];
    const errors = [];
    const controller = new AbortController();

    const watchPromise = watchFiles({
      baseUrl: 'http://127.0.0.1:5050',
      outDir,
      concurrency: 4,
      decryptConcurrency: 1,
      maxPendingDecryptions: 3,
      passphrase,
      WebSocketImpl: TrackedSocket,
      signal: controller.signal,
      fetchImpl: async (url) => {
        const remoteName = decodeURIComponent(String(url).split('/').pop());
        startedDownloads.push(remoteName);
        return createFakeResponse(200, encPayload.bytes);
      },
      decryptFileImpl: async (opts) => {
        decryptCount += 1;
        activeDecryptEntered = true;
        // Wait until aborted, then delegate to real decryptDownloadedFile (which checks signal)
        await new Promise((resolve) => {
          if (opts.signal && opts.signal.aborted) {
            resolve();
            return;
          }
          opts.signal.addEventListener('abort', resolve, { once: true });
        });
        return decryptDownloadedFile(opts);
      },
      onFileReceived: (evt) => received.push(evt),
      onFileError: (evt) => errors.push(evt),
    });

    await waitForCondition(() => sockets.length === 1);
    sockets[0].emit(
      'message',
      JSON.stringify({
        type: 'init',
        clientId: 'cli-abort-burst',
        devices: [],
      }),
    );

    // Send 8 encrypted files: 1 enters decrypt, 2 buffer as temp .enc files, 5 stay unstarted in downloadQueue
    const files = Array.from({ length: 8 }, (_, idx) => ({
      name: `secret-${idx}.txt.abenc`,
      relativePath: `secret-${idx}.txt.abenc`,
    }));
    sockets[0].emit(
      'message',
      JSON.stringify({
        type: 'files_uploaded',
        isSelfUpload: false,
        sender: 'Peer',
        files,
      }),
    );

    await waitForCondition(
      () => activeDecryptEntered && countTempEncFiles(outDir) === 3,
    );

    // Abort mid-burst
    controller.abort();
    const summary = await watchPromise;

    assert.equal(summary.stopped, true);
    assert.equal(summary.downloadsCompleted, 0);
    assert.equal(received.length, 0);
    assert.equal(errors.length, 0);
    assert.equal(decryptCount, 1);
    assert.equal(startedDownloads.length, 3);
    assert.equal(countTempEncFiles(outDir), 0);
    assert.deepEqual(listFilesRecursive(outDir), []);
  });
});
