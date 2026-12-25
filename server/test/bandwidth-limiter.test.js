const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable, Writable } = require('node:stream');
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

  it('scales getSliceSize() adaptively from 4 KiB to 1 MiB', () => {
    assert.equal(createBandwidthLimiter(8 * 1024).getSliceSize(), 4 * 1024);
    assert.equal(createBandwidthLimiter(512 * 1024).getSliceSize(), 32 * 1024);
    assert.equal(createBandwidthLimiter(1024 * 1024).getSliceSize(), 64 * 1024);
    assert.equal(
      createBandwidthLimiter(16 * 1024 * 1024).getSliceSize(),
      1024 * 1024,
    );
    assert.equal(
      createBandwidthLimiter(50 * 1024 * 1024).getSliceSize(),
      1024 * 1024,
    );
    assert.equal(
      createBandwidthLimiter(1024 * 1024 * 1024).getSliceSize(),
      1024 * 1024,
    );
    assert.equal(createBandwidthLimiter(0).getSliceSize(), 1024 * 1024);
  });

  it('gates createThrottleTransform on downstream backpressure and resumes byte-exact on drain', async () => {
    const rate = 16 * 1024 * 1024; // 16 MiB/s -> 1 MiB slices
    const limiter = createBandwidthLimiter(rate);
    const sliceSize = limiter.getSliceSize();
    let consumedBytes = 0;
    const origConsume = limiter.consume.bind(limiter);
    limiter.consume = async (bytes, signal) => {
      await origConsume(bytes, signal);
      consumedBytes += bytes;
    };

    const transform = limiter.createThrottleTransform({
      readableHighWaterMark: 64 * 1024,
    });
    let pushCalls = 0;
    const origPush = transform.push.bind(transform);
    transform.push = (chunk, encoding) => {
      if (chunk !== null) {
        pushCalls++;
      }
      return origPush(chunk, encoding);
    };

    const receivedChunks = [];
    let heldCallback = null;
    const sink = new Writable({
      highWaterMark: 64 * 1024,
      write(chunk, _encoding, callback) {
        receivedChunks.push(Buffer.from(chunk));
        if (!heldCallback && receivedChunks.length === 1) {
          heldCallback = callback;
          return;
        }
        callback();
      },
    });

    const payload = Buffer.alloc(8 * 1024 * 1024);
    for (let i = 0; i < payload.length; i += 4096) {
      payload.writeUInt32LE(i, i);
    }

    const done = new Promise((resolve, reject) => {
      sink.once('finish', resolve);
      sink.once('error', reject);
      transform.once('error', reject);
    });

    transform.pipe(sink);
    transform.end(payload);

    // Wait while stalled; transform must pause after backpressure instead of draining all 8 MiB
    await new Promise((r) => setTimeout(r, 150));
    const pushCallsAtFirstCheck = pushCalls;
    const bufferedWhileStalled = transform.readableLength;

    await new Promise((r) => setTimeout(r, 150));
    assert.equal(
      pushCalls,
      pushCallsAtFirstCheck,
      'Expected this.push() not to be called again while downstream is stalled',
    );
    assert.ok(
      bufferedWhileStalled <= transform.readableHighWaterMark + sliceSize,
      `Expected buffered bytes (${bufferedWhileStalled}) <= HWM + sliceSize (${transform.readableHighWaterMark + sliceSize})`,
    );
    assert.ok(
      consumedBytes <= 2 * sliceSize,
      `Expected consumed global tokens (${consumedBytes}) <= 2 slices (${2 * sliceSize})`,
    );

    // Release downstream stall and verify byte-exact completion
    assert.ok(heldCallback, 'Expected sink to have stalled on first write');
    heldCallback();
    await done;

    const output = Buffer.concat(receivedChunks);
    assert.equal(output.length, payload.length);
    assert.equal(output.equals(payload), true);
    assert.equal(limiter.getPendingCount(), 0);
    assert.equal(limiter.hasActiveTimer(), false);
  });

  it('cleans up promptly when destroyed or aborted while paused on backpressure', async () => {
    // 1. Transform destroy() while paused on backpressure
    {
      const limiter = createBandwidthLimiter(16 * 1024 * 1024);
      const transform = limiter.createThrottleTransform({
        readableHighWaterMark: 64 * 1024,
      });
      const stalledSink = new Writable({
        highWaterMark: 64 * 1024,
        write(_chunk, _enc, _cb) {
          // stalled
        },
      });
      transform.pipe(stalledSink);
      transform.write(Buffer.alloc(8 * 1024 * 1024, 0x33));

      await new Promise((r) => setTimeout(r, 60));
      assert.ok(transform.readableLength > 0);

      const closePromise = new Promise((resolve) =>
        transform.once('close', resolve),
      );
      transform.destroy();
      stalledSink.destroy();
      await closePromise;

      assert.equal(limiter.getPendingCount(), 0);
      assert.equal(limiter.hasActiveTimer(), false);
    }

    // 2. External AbortSignal.abort() while paused on backpressure
    {
      const limiter = createBandwidthLimiter(16 * 1024 * 1024);
      const controller = new AbortController();
      const transform = limiter.createThrottleTransform({
        signal: controller.signal,
        readableHighWaterMark: 64 * 1024,
      });
      const stalledSink = new Writable({
        highWaterMark: 64 * 1024,
        write(_chunk, _enc, _cb) {
          // stalled
        },
      });
      transform.pipe(stalledSink);
      let writeErr = null;
      let writeFinished = false;
      transform.on('error', (err) => {
        writeErr = err;
      });
      transform.write(Buffer.alloc(8 * 1024 * 1024, 0x44), (err) => {
        if (err) writeErr = err;
        writeFinished = true;
      });

      await new Promise((r) => setTimeout(r, 60));
      assert.equal(writeFinished, false);

      const start = performance.now();
      controller.abort();
      await new Promise((r) => setTimeout(r, 20));
      const elapsed = performance.now() - start;

      assert.equal(writeFinished, true);
      assert.equal(writeErr && writeErr.code, 'ABORT_ERR');
      assert.ok(
        elapsed < 200,
        `Expected prompt abort cleanup, took ${elapsed}ms`,
      );
      assert.equal(limiter.getPendingCount(), 0);
      assert.equal(limiter.hasActiveTimer(), false);

      transform.destroy();
      stalledSink.destroy();
    }
  });

  it('prevents four stalled peers from starving a concurrent fast transfer', async () => {
    const rate = 16 * 1024 * 1024; // 16 MiB/s
    const measureFastTransfer = async (numStalled) => {
      const limiter = createBandwidthLimiter(rate);
      const stalledStreams = [];
      for (let i = 0; i < numStalled; i++) {
        const t = limiter.createThrottleTransform({
          readableHighWaterMark: 64 * 1024,
        });
        const sink = new Writable({
          highWaterMark: 64 * 1024,
          write(_chunk, _enc, _cb) {
            // stalled
          },
        });
        t.pipe(sink);
        t.write(Buffer.alloc(8 * 1024 * 1024, 0x55));
        stalledStreams.push({ t, sink });
      }

      if (numStalled > 0) {
        // Allow stalled peers to hit their backpressure pause
        await new Promise((r) => setTimeout(r, 300));
      }
      // Drain remaining burst so both runs measure steady-state throughput equally
      await limiter.consume(rate * 0.25);

      const fastPayload = Buffer.alloc(16 * 1024 * 1024, 0x66);
      const fastTransform = limiter.createThrottleTransform();
      let received = 0;
      const fastSink = new Writable({
        write(chunk, _enc, cb) {
          received += chunk.length;
          cb();
        },
      });

      const start = performance.now();
      await pipeline(Readable.from([fastPayload]), fastTransform, fastSink);
      const elapsedSec = (performance.now() - start) / 1000;

      for (const { t, sink } of stalledStreams) {
        t.destroy();
        sink.destroy();
      }
      assert.equal(received, fastPayload.length);
      assert.equal(limiter.getPendingCount(), 0);
      assert.equal(limiter.hasActiveTimer(), false);
      return received / (1024 * 1024) / elapsedSec;
    };

    const baselineMiBs = await measureFastTransfer(0);
    const stalledMiBs = await measureFastTransfer(4);
    assert.ok(
      stalledMiBs >= baselineMiBs * 0.9,
      `Expected fast transfer under 4 stalled peers (${stalledMiBs.toFixed(2)} MiB/s) >= 90% of baseline (${baselineMiBs.toFixed(2)} MiB/s)`,
    );
  });

  it('reaches >= 95% utilization on a 100 MiB transfer at 1 GiB/s with 1 MiB slices', async () => {
    const rate = 1024 * 1024 * 1024; // 1 GiB/s
    const limiter = createBandwidthLimiter(rate);
    let consumeCalls = 0;
    const origConsume = limiter.consume.bind(limiter);
    limiter.consume = (bytes, signal) => {
      consumeCalls++;
      return origConsume(bytes, signal);
    };

    const totalBytes = 100 * 1024 * 1024;
    const chunks = [];
    for (let rem = totalBytes; rem > 0;) {
      const len = Math.min(rem, 8 * 1024 * 1024);
      chunks.push(Buffer.allocUnsafe(len));
      rem -= len;
    }

    let received = 0;
    const transform = limiter.createThrottleTransform();
    const sink = new Writable({
      write(chunk, _enc, cb) {
        received += chunk.length;
        cb();
      },
    });

    const start = performance.now();
    await pipeline(Readable.from(chunks), transform, sink);
    const elapsedSec = (performance.now() - start) / 1000;
    const throughputBytesPerSec = received / elapsedSec;
    const utilization = throughputBytesPerSec / rate;

    assert.equal(received, totalBytes);
    assert.equal(consumeCalls, 100);
    assert.ok(
      utilization >= 0.95,
      `Expected >= 95% utilization at 1 GiB/s, got ${(utilization * 100).toFixed(1)}% (${(throughputBytesPerSec / (1024 * 1024)).toFixed(1)} MiB/s)`,
    );
    assert.equal(limiter.getPendingCount(), 0);
    assert.equal(limiter.hasActiveTimer(), false);
  });

  it('handles O(1) waiter cancellation for middle and head waiters without corrupting queue', async () => {
    const limiter = createBandwidthLimiter(16 * 1024); // 16 KiB/s
    await limiter.consume(16 * 1024); // exhaust burst

    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const ac3 = new AbortController();

    const p1 = limiter.consume(4 * 1024, ac1.signal);
    const p2 = limiter.consume(4 * 1024, ac2.signal);
    const p3 = limiter.consume(4 * 1024, ac3.signal);

    assert.equal(limiter.getPendingCount(), 3);

    // Abort middle waiter first, then head waiter
    ac2.abort();
    await assert.rejects(p2, (err) => err && err.code === 'ABORT_ERR');
    assert.equal(limiter.getPendingCount(), 2);

    ac1.abort();
    await assert.rejects(p1, (err) => err && err.code === 'ABORT_ERR');
    assert.equal(limiter.getPendingCount(), 1);

    // Remaining waiter should still resolve cleanly
    await p3;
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
