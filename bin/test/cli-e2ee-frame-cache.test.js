'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  ABENC2_DEFAULT_CHUNK_SIZE,
  ABENC2_DEFAULT_FRAME_CACHE_MAX_ENTRIES,
  createAbenc2EncryptionSession,
  encryptAbenc2FileRange,
  decryptFileAesGcm,
} = require('../lib/e2ee');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-e2ee-frame-cache-test-'),
);

after(() => {
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function createSpyHandle(fh, options = {}) {
  const { delayMs = 0, onRead = null } = options;
  let readCalls = 0;
  let readBytes = 0;
  const readPositions = [];

  return {
    get stats() {
      return { readCalls, readBytes, readPositions };
    },
    async read(buffer, offset, length, position) {
      readCalls += 1;
      readPositions.push({ position, length });
      if (typeof onRead === 'function') {
        await onRead({ readCalls, position, length });
      }
      if (delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
      const res = await fh.read(buffer, offset, length, position);
      readBytes += res.bytesRead;
      return res;
    },
  };
}

function cloneUncachedSession(session) {
  return {
    ...session,
    frameCache: {
      maxEntries: 0,
      entries: new Map(),
      inFlight: new Map(),
      generation: 0,
    },
  };
}

function withCipherSpy(fn) {
  const original = crypto.createCipheriv;
  let cipherCalls = 0;
  crypto.createCipheriv = function spiedCreateCipheriv(...args) {
    cipherCalls += 1;
    return original.apply(this, args);
  };
  return Promise.resolve()
    .then(() => fn(() => cipherCalls))
    .finally(() => {
      crypto.createCipheriv = original;
    });
}

describe('ABENC2 session boundary-frame cache', () => {
  it('initializes a bounded per-session frame cache with default cap of 8', async () => {
    const session = await createAbenc2EncryptionSession({
      name: 'sample.bin',
      plainFileSize: 16 * 1024 * 1024,
      passphrase: 'cache-init-passphrase',
    });

    assert.equal(ABENC2_DEFAULT_FRAME_CACHE_MAX_ENTRIES, 8);
    assert.ok(session.frameCache);
    assert.equal(session.frameCache.maxEntries, 8);
    assert.equal(session.frameCache.entries.size, 0);
    assert.equal(session.frameCache.inFlight.size, 0);
    assert.equal(typeof session.clearCache, 'function');
  });

  it('reuses boundary frames for 1.0x disk reads and frame encryptions with exact SHA-256 parity and round-trip decryption', async () => {
    const tmpDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'parity-'));
    const uploadChunkSize = 4 * 1024 * 1024;
    const passphrase = 'boundary-parity-passphrase';

    const cases = [
      {
        label: '0-byte',
        size: 0,
        abencChunkSize: ABENC2_DEFAULT_CHUNK_SIZE,
        chunkSize: uploadChunkSize,
      },
      {
        label: 'unaligned-non-multiple',
        size: 5 * 64 * 1024 + 1379,
        abencChunkSize: 64 * 1024,
        chunkSize: 256 * 1024,
      },
      {
        label: '8-MiB-aligned',
        size: 8 * 1024 * 1024,
        abencChunkSize: ABENC2_DEFAULT_CHUNK_SIZE,
        chunkSize: uploadChunkSize,
      },
    ];

    for (const tc of cases) {
      const plainBytes = crypto.randomBytes(tc.size);
      const plainPath = path.join(tmpDir, `${tc.label}.bin`);
      fs.writeFileSync(plainPath, plainBytes);

      const session = await createAbenc2EncryptionSession({
        name: `${tc.label}.bin`,
        plainFileSize: plainBytes.length,
        passphrase,
        plaintextChunkSize: tc.abencChunkSize,
      });
      const uncachedSession = cloneUncachedSession(session);

      const fh = await fs.promises.open(plainPath, 'r');
      try {
        const uncachedSpy = createSpyHandle(fh);
        const uncachedParts = [];
        let uncachedCipherCalls = 0;

        await withCipherSpy(async (getCalls) => {
          for (
            let offset = 0;
            offset < uncachedSession.totalEncryptedSize;
            offset += tc.chunkSize
          ) {
            const end = Math.min(
              uncachedSession.totalEncryptedSize,
              offset + tc.chunkSize,
            );
            uncachedParts.push(
              await encryptAbenc2FileRange(
                uncachedSpy,
                uncachedSession,
                offset,
                end,
              ),
            );
          }
          uncachedCipherCalls = getCalls();
        });

        const cachedSpy = createSpyHandle(fh);
        const cachedParts = [];
        let cachedCipherCalls = 0;
        let peakCacheSize = 0;

        await withCipherSpy(async (getCalls) => {
          for (
            let offset = 0;
            offset < session.totalEncryptedSize;
            offset += tc.chunkSize
          ) {
            const end = Math.min(
              session.totalEncryptedSize,
              offset + tc.chunkSize,
            );
            cachedParts.push(
              await encryptAbenc2FileRange(cachedSpy, session, offset, end),
            );
            peakCacheSize = Math.max(
              peakCacheSize,
              session.frameCache.entries.size,
            );
          }
          cachedCipherCalls = getCalls();
        });

        const uncachedCipher = Buffer.concat(uncachedParts);
        const cachedCipher = Buffer.concat(cachedParts);

        assert.equal(
          sha256(cachedCipher),
          sha256(uncachedCipher),
          `SHA-256 mismatch for ${tc.label}`,
        );
        assert.equal(
          cachedCipherCalls,
          session.numDataChunks,
          `Expected 1.0x frame encryptions for ${tc.label}`,
        );
        assert.equal(
          cachedSpy.stats.readBytes,
          plainBytes.length,
          `Expected 1.0x disk read bytes for ${tc.label}`,
        );
        assert.equal(
          session.frameCache.entries.size,
          0,
          `Expected empty cache after consuming all chunks for ${tc.label}`,
        );
        assert.ok(peakCacheSize <= session.frameCache.maxEntries);

        if (tc.size >= 8 * 1024 * 1024) {
          assert.ok(
            uncachedCipherCalls > cachedCipherCalls,
            `Expected uncached baseline (${uncachedCipherCalls}) to exceed cached (${cachedCipherCalls})`,
          );
          assert.equal(uncachedCipherCalls, 10);
          assert.equal(cachedCipherCalls, 8);
        }

        // Round-trip decryption via decryptFileAesGcm
        const encPath = path.join(tmpDir, `${tc.label}.bin.abenc`);
        const decPath = path.join(tmpDir, `${tc.label}.decrypted.bin`);
        fs.writeFileSync(encPath, cachedCipher);
        const dec = await decryptFileAesGcm({
          inputPath: encPath,
          tempOutputPath: decPath,
          passphrase,
          fallbackName: session.encryptedName,
        });
        assert.equal(dec.name, `${tc.label}.bin`);
        const decBytes = fs.readFileSync(decPath);
        assert.equal(sha256(decBytes), sha256(plainBytes));
      } finally {
        await fh.close();
      }
    }
  });

  it('deduplicates concurrent adjacent chunk reads so shared boundary frames are read and encrypted once', async () => {
    const tmpDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'concurrent-'));
    const abencChunkSize = 64 * 1024;
    const uploadChunkSize = 4 * abencChunkSize; // 256 KiB chunks over 64 KiB frames
    const plainBytes = crypto.randomBytes(16 * abencChunkSize); // 1 MiB -> 16 frames
    const plainPath = path.join(tmpDir, 'parallel.bin');
    fs.writeFileSync(plainPath, plainBytes);

    const session = await createAbenc2EncryptionSession({
      name: 'parallel.bin',
      plainFileSize: plainBytes.length,
      passphrase: 'concurrent-passphrase',
      plaintextChunkSize: abencChunkSize,
    });
    const uncachedSession = cloneUncachedSession(session);

    const fh = await fs.promises.open(plainPath, 'r');
    try {
      const baseline = await encryptAbenc2FileRange(
        fh,
        uncachedSession,
        0,
        uncachedSession.totalEncryptedSize,
      );

      // Simulate 4 parallel workers starting on chunks 0, 1, 2, 3 concurrently with I/O delay
      const spy = createSpyHandle(fh, { delayMs: 8 });
      const totalChunks = Math.ceil(
        session.totalEncryptedSize / uploadChunkSize,
      );
      const results = Array.from({ length: totalChunks });
      let cursor = 0;
      let peakCacheSize = 0;
      let cipherCalls = 0;

      await withCipherSpy(async (getCalls) => {
        async function worker() {
          while (cursor < totalChunks) {
            const cIndex = cursor;
            cursor += 1;
            const start = cIndex * uploadChunkSize;
            const end = Math.min(
              session.totalEncryptedSize,
              start + uploadChunkSize,
            );
            results[cIndex] = await encryptAbenc2FileRange(
              spy,
              session,
              start,
              end,
            );
            peakCacheSize = Math.max(
              peakCacheSize,
              session.frameCache.entries.size,
            );
          }
        }

        await Promise.all([worker(), worker(), worker(), worker()]);
        cipherCalls = getCalls();
      });

      const assembled = Buffer.concat(results);
      assert.equal(sha256(assembled), sha256(baseline));
      assert.equal(cipherCalls, session.numDataChunks);
      assert.equal(spy.stats.readCalls, session.numDataChunks);
      assert.equal(spy.stats.readBytes, plainBytes.length);
      assert.equal(session.frameCache.entries.size, 0);
      assert.equal(session.frameCache.inFlight.size, 0);
      assert.ok(peakCacheSize <= session.frameCache.maxEntries);
    } finally {
      await fh.close();
    }
  });

  it('enforces strict oldest-entry cache cap under out-of-order and retried reads', async () => {
    const tmpDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'bounded-'));
    const abencChunkSize = 16 * 1024;
    const plainBytes = crypto.randomBytes(12 * abencChunkSize);
    const plainPath = path.join(tmpDir, 'bounded.bin');
    fs.writeFileSync(plainPath, plainBytes);

    const session = await createAbenc2EncryptionSession({
      name: 'bounded.bin',
      plainFileSize: plainBytes.length,
      passphrase: 'bounded-passphrase',
      plaintextChunkSize: abencChunkSize,
      maxCachedFrames: 3,
    });
    const uncachedSession = cloneUncachedSession(session);

    const fh = await fs.promises.open(plainPath, 'r');
    try {
      const prefixLen = session.prefixBytes.length;
      const frameSize = session.encryptedFrameSize;

      // Read only the first 100 bytes of 8 different frames out of order
      const order = [0, 5, 2, 7, 1, 9, 4, 11];
      for (const frameIdx of order) {
        const start = prefixLen + frameIdx * frameSize;
        await encryptAbenc2FileRange(fh, session, start, start + 100);
        assert.ok(
          session.frameCache.entries.size <= 3,
          `Cache size ${session.frameCache.entries.size} exceeded cap 3`,
        );
      }

      // Oldest entries (0, 5, 2, 7, 1) must have been evicted; only [9, 4, 11] remain
      assert.deepEqual([...session.frameCache.entries.keys()], [9, 4, 11]);

      // Retrying evicted frame 0 must deterministically re-read and match uncached output
      const frame0Start = prefixLen;
      const frame0End = prefixLen + frameSize;
      const expectedFrame0 = await encryptAbenc2FileRange(
        fh,
        uncachedSession,
        frame0Start,
        frame0End,
      );
      const retriedPrefix = await encryptAbenc2FileRange(
        fh,
        session,
        frame0Start,
        frame0Start + 500,
      );
      assert.ok(session.frameCache.entries.size <= 3);
      const retriedSuffix = await encryptAbenc2FileRange(
        fh,
        session,
        frame0Start + 500,
        frame0End,
      );
      assert.equal(
        sha256(Buffer.concat([retriedPrefix, retriedSuffix])),
        sha256(expectedFrame0),
      );
      // Frame 0 was fully consumed across prefix + suffix, so it was evicted immediately
      assert.equal(session.frameCache.entries.has(0), false);
    } finally {
      await fh.close();
    }
  });

  it('removes failed in-flight promises on read error and recovers on retry', async () => {
    const tmpDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'error-'));
    const abencChunkSize = 16 * 1024;
    const plainBytes = crypto.randomBytes(4 * abencChunkSize);
    const plainPath = path.join(tmpDir, 'retry.bin');
    fs.writeFileSync(plainPath, plainBytes);

    const session = await createAbenc2EncryptionSession({
      name: 'retry.bin',
      plainFileSize: plainBytes.length,
      passphrase: 'retry-passphrase',
      plaintextChunkSize: abencChunkSize,
    });
    const uncachedSession = cloneUncachedSession(session);

    const fh = await fs.promises.open(plainPath, 'r');
    try {
      const prefixLen = session.prefixBytes.length;
      const frameSize = session.encryptedFrameSize;
      const expectedFrame1 = await encryptAbenc2FileRange(
        fh,
        uncachedSession,
        prefixLen + frameSize,
        prefixLen + 2 * frameSize,
      );

      let shouldFail = true;
      const flakyHandle = createSpyHandle(fh, {
        delayMs: 5,
        onRead: async () => {
          if (shouldFail) {
            shouldFail = false;
            throw new Error('Simulated transient disk read error');
          }
        },
      });

      // Two concurrent callers hit frame 1 while the read fails
      const results = await Promise.allSettled([
        encryptAbenc2FileRange(
          flakyHandle,
          session,
          prefixLen + frameSize,
          prefixLen + frameSize + 512,
        ),
        encryptAbenc2FileRange(
          flakyHandle,
          session,
          prefixLen + frameSize + 512,
          prefixLen + 2 * frameSize,
        ),
      ]);

      assert.equal(results[0].status, 'rejected');
      assert.equal(results[1].status, 'rejected');
      assert.equal(session.frameCache.inFlight.size, 0);
      assert.equal(session.frameCache.entries.size, 0);

      // Retry succeeds cleanly from disk
      const partA = await encryptAbenc2FileRange(
        flakyHandle,
        session,
        prefixLen + frameSize,
        prefixLen + frameSize + 512,
      );
      const partB = await encryptAbenc2FileRange(
        flakyHandle,
        session,
        prefixLen + frameSize + 512,
        prefixLen + 2 * frameSize,
      );
      assert.equal(
        sha256(Buffer.concat([partA, partB])),
        sha256(expectedFrame1),
      );
      assert.equal(session.frameCache.entries.size, 0);
      assert.equal(session.frameCache.inFlight.size, 0);
    } finally {
      await fh.close();
    }
  });

  it('clearCache releases cached frames and prevents stale in-flight reads from repopulating the cache', async () => {
    const tmpDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'clear-'));
    const abencChunkSize = 16 * 1024;
    const plainBytes = crypto.randomBytes(3 * abencChunkSize);
    const plainPath = path.join(tmpDir, 'clear.bin');
    fs.writeFileSync(plainPath, plainBytes);

    const session = await createAbenc2EncryptionSession({
      name: 'clear.bin',
      plainFileSize: plainBytes.length,
      passphrase: 'clear-passphrase',
      plaintextChunkSize: abencChunkSize,
    });

    const fh = await fs.promises.open(plainPath, 'r');
    try {
      const prefixLen = session.prefixBytes.length;

      // Partially consume frame 0 so it sits in the cache
      await encryptAbenc2FileRange(fh, session, prefixLen, prefixLen + 100);
      assert.equal(session.frameCache.entries.size, 1);

      // Start an in-flight read for frame 1, then call clearCache() before it finishes
      let releaseRead;
      const slowHandle = createSpyHandle(fh, {
        onRead: () =>
          new Promise((resolve) => {
            releaseRead = resolve;
          }),
      });

      const pending = encryptAbenc2FileRange(
        slowHandle,
        session,
        prefixLen + session.encryptedFrameSize,
        prefixLen + session.encryptedFrameSize + 100,
      );

      // Wait a tick so the read is in-flight
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(session.frameCache.inFlight.size, 1);

      session.clearCache();
      assert.equal(session.frameCache.entries.size, 0);
      assert.equal(session.frameCache.inFlight.size, 0);

      releaseRead();
      await pending;

      // Stale in-flight read must not have repopulated the cleared cache
      assert.equal(session.frameCache.entries.size, 0);
      assert.equal(session.frameCache.inFlight.size, 0);
    } finally {
      await fh.close();
    }
  });
});
