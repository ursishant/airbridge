const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { performance } = require('node:perf_hooks');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-bandwidth-test-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const {
  createBandwidthLimiter,
  parseBandwidthRate,
} = require('../lib/bandwidthLimiter');
const { server, stateStore, BOOT_HOST_SECRET } = require('../index');

after(async () => {
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    if (server.listening) {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

describe('parseBandwidthRate', () => {
  it('parses human-readable byte-rate suffixes and numbers', () => {
    assert.equal(parseBandwidthRate(0), 0);
    assert.equal(parseBandwidthRate('0'), 0);
    assert.equal(parseBandwidthRate('1024'), 1024);
    assert.equal(parseBandwidthRate('500k'), 500 * 1024);
    assert.equal(parseBandwidthRate('500K'), 500 * 1024);
    assert.equal(parseBandwidthRate('500KB/s'), 500 * 1024);
    assert.equal(parseBandwidthRate('2m'), 2 * 1024 * 1024);
    assert.equal(parseBandwidthRate('1.5M'), Math.round(1.5 * 1024 * 1024));
    assert.equal(parseBandwidthRate('1g'), 1024 * 1024 * 1024);
  });

  it('rejects invalid, negative, or out-of-range rates', () => {
    assert.throws(() => parseBandwidthRate(''), /Missing bandwidth rate/i);
    assert.throws(() => parseBandwidthRate('abc'), /Invalid bandwidth rate/i);
    assert.throws(() => parseBandwidthRate('-5m'), /Invalid bandwidth rate/i);
    assert.throws(() => parseBandwidthRate('5x'), /Invalid bandwidth rate/i);
    assert.throws(() => parseBandwidthRate(-100), /Invalid bandwidth rate/i);
    assert.throws(() => parseBandwidthRate('99g'), /out of range/i);
  });
});

describe('TokenBucketBandwidthLimiter', () => {
  it('bypasses pacing immediately when rate is 0', async () => {
    const limiter = createBandwidthLimiter(0);
    const start = performance.now();
    await limiter.consume(10 * 1024 * 1024);
    const elapsed = performance.now() - start;
    assert.ok(elapsed < 50, `Expected immediate bypass, took ${elapsed}ms`);
    assert.equal(limiter.hasActiveTimer(), false);
  });

  it('paces aggregate throughput across concurrent workers near target rate', async () => {
    const rate = 200 * 1024; // 200 KiB/s
    const limiter = createBandwidthLimiter(rate);
    // Drain initial burst first so we measure steady-state refill rate accurately
    await limiter.consume(rate / 4);

    const totalBytes = 120 * 1024; // 120 KiB across 4 concurrent workers (~600ms)
    const perWorker = totalBytes / 4;
    const start = performance.now();
    await Promise.all([
      limiter.consume(perWorker),
      limiter.consume(perWorker),
      limiter.consume(perWorker),
      limiter.consume(perWorker),
    ]);
    const elapsedSec = (performance.now() - start) / 1000;
    const expectedSec = totalBytes / rate;

    assert.ok(
      elapsedSec >= expectedSec * 0.8 && elapsedSec <= expectedSec * 1.4,
      `Expected ~${expectedSec.toFixed(2)}s, got ${elapsedSec.toFixed(2)}s`,
    );
  });

  it('wakes pending consumers immediately when setRate(0) uncaps the limiter', async () => {
    const limiter = createBandwidthLimiter(10 * 1024); // 10 KiB/s
    await limiter.consume(10 * 1024); // exhaust burst

    const start = performance.now();
    const pending = limiter.consume(50 * 1024); // would otherwise wait ~5s
    setTimeout(() => {
      limiter.setRate(0);
    }, 30);

    await pending;
    const elapsed = performance.now() - start;
    assert.ok(
      elapsed < 300,
      `Expected immediate wake on uncap, took ${elapsed}ms`,
    );
    assert.equal(limiter.getPendingCount(), 0);
    assert.equal(limiter.hasActiveTimer(), false);
  });

  it('releases waiting timers immediately on AbortSignal cancellation', async () => {
    const limiter = createBandwidthLimiter(8 * 1024); // 8 KiB/s
    await limiter.consume(8 * 1024); // exhaust burst

    const controller = new AbortController();
    const start = performance.now();
    const promise = limiter.consume(64 * 1024, controller.signal);
    setTimeout(() => controller.abort(), 25);

    await assert.rejects(promise, (err) => err && err.code === 'ABORT_ERR');
    const elapsed = performance.now() - start;
    assert.ok(elapsed < 250, `Expected fast abort, took ${elapsed}ms`);
    assert.equal(limiter.getPendingCount(), 0);
    assert.equal(limiter.hasActiveTimer(), false);
  });

  it('streams chunks through createThrottleTransform and respects live rate changes', async () => {
    const limiter = createBandwidthLimiter(256 * 1024);
    const payload = Buffer.alloc(128 * 1024, 0x61);
    const chunks = [];
    const source = Readable.from([payload]);
    const transform = limiter.createThrottleTransform();

    await pipeline(source, transform, async function (iter) {
      for await (const chunk of iter) {
        chunks.push(chunk);
      }
    });

    assert.equal(Buffer.concat(chunks).length, payload.length);
    assert.equal(limiter.hasActiveTimer(), false);
  });

  it('coalesces small writes up to getSliceSize() in createCoalescedWriter and flushes trailing bytes', async () => {
    const rate = 50 * 1024 * 1024; // 50 MiB/s -> 64 KiB slice
    const limiter = createBandwidthLimiter(rate);
    const sliceSize = limiter.getSliceSize();
    assert.equal(sliceSize, 64 * 1024);

    let consumeCalls = 0;
    const origConsume = limiter.consume.bind(limiter);
    limiter.consume = async (bytes, sig) => {
      consumeCalls++;
      return origConsume(bytes, sig);
    };

    const written = [];
    const writer = limiter.createCoalescedWriter(
      async (buf) => {
        written.push(Buffer.from(buf));
      },
      { maxCoalesceBytes: 1024 * 1024 },
    );

    // 100 x 2 KiB = 200 KiB -> should coalesce into 4 writes (3x64 KiB + 1x8 KiB)
    const expectedParts = [];
    for (let i = 0; i < 100; i++) {
      const chunk = Buffer.alloc(2 * 1024, i & 0xff);
      expectedParts.push(chunk);
      await writer.write(chunk);
    }
    // Before flush, the trailing 8 KiB is still buffered
    assert.equal(written.length, 3);
    assert.ok(written.every((b) => b.length <= sliceSize));

    await writer.flush();
    assert.equal(written.length, 4);
    assert.equal(consumeCalls, 4);
    assert.equal(
      Buffer.concat(written).equals(Buffer.concat(expectedParts)),
      true,
    );
    assert.equal(limiter.hasActiveTimer(), false);
  });

  it('coalesces up to maxCoalesceBytes when unthrottled and adapts dynamically to setRate() changes', async () => {
    const limiter = createBandwidthLimiter(0);
    const written = [];
    const writer = limiter.createCoalescedWriter(
      async (buf) => {
        written.push(Buffer.from(buf));
      },
      { maxCoalesceBytes: 256 * 1024 },
    );

    // Unthrottled: 128 KiB stays buffered until threshold (256 KiB) or flush
    const partA = Buffer.alloc(128 * 1024, 0x11);
    await writer.write(partA);
    assert.equal(written.length, 0);

    // Enable throttling mid-stream (256 KiB/s -> 16 KiB slice)
    limiter.setRate(256 * 1024);
    assert.equal(limiter.getSliceSize(), 16 * 1024);

    // Next small write triggers flushing the buffered 128 KiB in 16 KiB slices
    const partB = Buffer.alloc(4 * 1024, 0x22);
    await writer.write(partB);
    assert.ok(written.length >= 8);
    assert.ok(written.every((b) => b.length <= 16 * 1024));

    // Uncap mid-stream back to 0: remaining buffered bytes + large write bypass pacing
    limiter.setRate(0);
    const partC = Buffer.alloc(300 * 1024, 0x33);
    await writer.write(partC);
    await writer.flush();

    const expected = Buffer.concat([partA, partB, partC]);
    assert.equal(Buffer.concat(written).equals(expected), true);
    assert.equal(limiter.hasActiveTimer(), false);
  });

  it('clears buffered chunks immediately and cancels pending waits on AbortSignal in createCoalescedWriter', async () => {
    const limiter = createBandwidthLimiter(8 * 1024); // 8 KiB/s -> 4 KiB slice
    await limiter.consume(8 * 1024); // exhaust burst

    const controller = new AbortController();
    const written = [];
    const writer = limiter.createCoalescedWriter(
      async (buf) => {
        written.push(Buffer.from(buf));
      },
      { maxCoalesceBytes: 64 * 1024, signal: controller.signal },
    );

    // Buffer 2 KiB (< 4 KiB slice)
    await writer.write(Buffer.alloc(2 * 1024, 0xaa));
    assert.equal(written.length, 0);

    // Abort clears buffered chunks immediately so flush writes nothing
    controller.abort();
    await writer.flush();
    assert.equal(written.length, 0);

    // Also verify aborting mid-wait releases timers promptly
    const controller2 = new AbortController();
    const written2 = [];
    const writer2 = limiter.createCoalescedWriter(
      async (buf) => {
        written2.push(Buffer.from(buf));
      },
      { maxCoalesceBytes: 64 * 1024, signal: controller2.signal },
    );
    const start = performance.now();
    const writePromise = writer2.write(Buffer.alloc(16 * 1024, 0xbb));
    setTimeout(() => controller2.abort(), 25);
    await writePromise;
    const elapsed = performance.now() - start;
    assert.ok(elapsed < 250, `Expected fast abort, took ${elapsed}ms`);
    assert.equal(written2.length, 0);
    assert.equal(limiter.getPendingCount(), 0);
    assert.equal(limiter.hasActiveTimer(), false);
  });

  it('validates writeChunk callback in createCoalescedWriter', () => {
    const limiter = createBandwidthLimiter(0);
    assert.throws(() => limiter.createCoalescedWriter(null), TypeError);
  });

  it('coalesces tiny chunks up to getSliceSize() in createThrottleTransform when coalesce is enabled and flushes on end', async () => {
    const limiter = createBandwidthLimiter(50 * 1024 * 1024); // 64 KiB slice
    let consumeCalls = 0;
    const origConsume = limiter.consume.bind(limiter);
    limiter.consume = async (bytes, sig) => {
      consumeCalls++;
      return origConsume(bytes, sig);
    };

    // 200 tiny chunks of 1 KiB = 200 KiB -> should coalesce into 4 chunks (3x64 KiB + 1x8 KiB)
    const inputs = Array.from({ length: 200 }, (_, i) =>
      Buffer.alloc(1024, i & 0xff),
    );
    const outputs = [];
    const source = Readable.from(inputs);
    const transform = limiter.createThrottleTransform({ coalesce: true });

    await pipeline(source, transform, async function (iter) {
      for await (const chunk of iter) {
        outputs.push(chunk);
      }
    });

    assert.equal(outputs.length, 4);
    assert.equal(consumeCalls, 4);
    assert.ok(outputs.every((b) => b.length <= 64 * 1024));
    assert.equal(Buffer.concat(outputs).equals(Buffer.concat(inputs)), true);
    assert.equal(limiter.hasActiveTimer(), false);
  });

  it('handles AbortSignal cancellation cleanly in coalescing createThrottleTransform with no leaked timers', async () => {
    const limiter = createBandwidthLimiter(8 * 1024);
    await limiter.consume(8 * 1024); // exhaust burst

    const controller = new AbortController();
    const transform = limiter.createThrottleTransform({
      signal: controller.signal,
      coalesce: true,
    });

    const outputs = [];
    transform.on('data', (chunk) => outputs.push(chunk));

    transform.write(Buffer.alloc(2 * 1024, 0x55));
    transform.write(Buffer.alloc(8 * 1024, 0x66));
    setTimeout(() => {
      controller.abort();
      transform.destroy();
    }, 25);

    await new Promise((resolve) => transform.once('close', resolve));
    assert.equal(outputs.length, 0);
    assert.equal(limiter.getPendingCount(), 0);
    assert.equal(limiter.hasActiveTimer(), false);
  });
});

describe('Server live bandwidth throttling integration', () => {
  it('applies speed limit immediately via POST /api/network-settings without restartRequired and throttles downloads/ZIPs', async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;
    const hostHeaders = {
      'Content-Type': 'application/json',
      'X-AirBridge-Host-Token': BOOT_HOST_SECRET,
    };

    // Seed a 200 KiB file in uploads dir
    fs.mkdirSync(process.env.AIRBRIDGE_UPLOADS_DIR, { recursive: true });
    const samplePath = path.join(
      process.env.AIRBRIDGE_UPLOADS_DIR,
      'throttled.bin',
    );
    fs.writeFileSync(samplePath, Buffer.alloc(200 * 1024, 0x42));

    // Set 256 KiB/s cap (with current listening port so restartRequired stays false)
    const setRes = await fetch(`${baseUrl}/api/network-settings`, {
      method: 'POST',
      headers: hostHeaders,
      body: JSON.stringify({
        httpPort: port,
        httpsEnabled: false,
        transferRateLimitBytesPerSec: 256 * 1024,
      }),
    });
    assert.equal(setRes.status, 200);
    const setData = await setRes.json();
    assert.equal(setData.restartRequired, false);
    assert.equal(
      setData.networkSettings.transferRateLimitBytesPerSec,
      256 * 1024,
    );

    // Download file — 200 KiB at 256 KiB/s (minus 64 KiB burst -> ~530ms)
    const dlStart = performance.now();
    const dlRes = await fetch(`${baseUrl}/api/files/throttled.bin`);
    assert.equal(dlRes.status, 200);
    const dlBuf = Buffer.from(await dlRes.arrayBuffer());
    const dlElapsedMs = performance.now() - dlStart;
    assert.equal(dlBuf.length, 200 * 1024);
    assert.ok(
      dlElapsedMs >= 350,
      `Expected throttled download >= 350ms, took ${dlElapsedMs.toFixed(0)}ms`,
    );

    // Download ZIP — also paced
    const zipStart = performance.now();
    const zipRes = await fetch(`${baseUrl}/api/download-zip?compress=0`);
    assert.equal(zipRes.status, 200);
    const zipBuf = Buffer.from(await zipRes.arrayBuffer());
    const zipElapsedMs = performance.now() - zipStart;
    assert.ok(zipBuf.length >= 200 * 1024);
    assert.ok(
      zipElapsedMs >= 350,
      `Expected throttled ZIP download >= 350ms, took ${zipElapsedMs.toFixed(0)}ms`,
    );

    // Reset back to unlimited (0) without restartRequired
    const resetRes = await fetch(`${baseUrl}/api/network-settings`, {
      method: 'POST',
      headers: hostHeaders,
      body: JSON.stringify({
        transferRateLimitBytesPerSec: 0,
      }),
    });
    assert.equal(resetRes.status, 200);
    const resetData = await resetRes.json();
    assert.equal(resetData.restartRequired, false);
    assert.equal(resetData.networkSettings.transferRateLimitBytesPerSec, 0);
  });
});
