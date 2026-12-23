'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable, Writable } = require('node:stream');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-cli-throttle-test-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const { parseArgs, getHelpText } = require('../lib/args');
const {
  parseThrottleRate,
  createTokenBucketLimiter,
} = require('../lib/throttle');
const { runCli } = require('../airbridge');
const { server, stateStore } = require('../../server/index');

after(async () => {
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

function createCaptureStream(options = {}) {
  const chunks = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.from(chunk));
      callback();
    },
  });
  stream.isTTY = Boolean(options.isTTY);
  stream.columns = options.columns || 100;
  stream.getBuffer = () => Buffer.concat(chunks);
  stream.getText = () => Buffer.concat(chunks).toString('utf8');
  return stream;
}

describe('CLI --throttle flag parsing and help output', () => {
  it('parses human-readable k/m/g suffixes and raw bytes per second', () => {
    assert.equal(parseThrottleRate('500k'), 500 * 1024);
    assert.equal(parseThrottleRate('500K'), 500 * 1024);
    assert.equal(parseThrottleRate('500kb'), 500 * 1024);
    assert.equal(parseThrottleRate('2m'), 2 * 1024 * 1024);
    assert.equal(parseThrottleRate('2M'), 2 * 1024 * 1024);
    assert.equal(parseThrottleRate('1.5m'), Math.floor(1.5 * 1024 * 1024));
    assert.equal(parseThrottleRate('1g'), 1024 * 1024 * 1024);
    assert.equal(parseThrottleRate('1GB'), 1024 * 1024 * 1024);
    assert.equal(parseThrottleRate('65536'), 65536);
    assert.equal(parseThrottleRate('1024b'), 1024);

    const omitted = parseArgs(['send', 'file.bin'], {});
    assert.equal(omitted.throttleBytesPerSec, null);

    const sendFlag = parseArgs(['send', '--throttle', '500k', 'file.bin'], {});
    assert.equal(sendFlag.command, 'send');
    assert.equal(sendFlag.throttleBytesPerSec, 500 * 1024);

    const getFlagEq = parseArgs(['get', '--throttle=2m', '--all'], {});
    assert.equal(getFlagEq.command, 'get');
    assert.equal(getFlagEq.throttleBytesPerSec, 2 * 1024 * 1024);
  });

  it('rejects invalid, negative, zero, and missing --throttle values with clear usage examples', async () => {
    const invalidValues = [
      '',
      '   ',
      '0',
      '0k',
      '-500k',
      '-1',
      'abc',
      '500x',
      '500t',
      '0.1',
      '1.2.3m',
    ];
    for (const bad of invalidValues) {
      assert.throws(
        () => parseArgs(['send', '--throttle', bad, 'file.bin'], {}),
        (err) => {
          assert.match(err.message, /Invalid throttle rate/i);
          assert.match(err.message, /500k/);
          assert.match(err.message, /5m/);
          return true;
        },
        `Expected "${bad}" to be rejected`,
      );
    }

    assert.throws(
      () => parseArgs(['send', '--throttle'], {}),
      /Missing value for --throttle/,
    );
    assert.throws(
      () => parseArgs(['get', '--throttle='], {}),
      /Invalid throttle rate/i,
    );

    const help = getHelpText();
    assert.match(help, /--throttle <rate>/);
    assert.match(help, /500k/);
    assert.match(help, /5m/);

    // Verify CLI returns non-zero exit code on invalid rate
    const stdout = createCaptureStream();
    const stderr = createCaptureStream();
    const code = await runCli(['send', '--throttle', '0', 'file.bin'], {
      stdout,
      stderr,
      env: {},
    });
    assert.equal(code, 1);
    assert.match(stderr.getText(), /Invalid throttle rate/i);
  });
});

describe('Token-bucket limiter unit tests', () => {
  it('paces aggregate throughput within 10% across 4 concurrent workers', async () => {
    const rateBytesPerSec = 200 * 1024; // 200 KiB/s
    const limiter = createTokenBucketLimiter(rateBytesPerSec);
    const totalBytesPerWorker = 25 * 1024; // 4 * 25 KiB = 100 KiB => ~500 ms
    const sliceBytes = 5 * 1024;

    const startMs = performance.now();
    await Promise.all(
      Array.from({ length: 4 }, async () => {
        let sent = 0;
        while (sent < totalBytesPerWorker) {
          const chunk = Math.min(sliceBytes, totalBytesPerWorker - sent);
          await limiter.consume(chunk);
          sent += chunk;
        }
      }),
    );
    const elapsedSec = (performance.now() - startMs) / 1000;
    const totalBytes = 4 * totalBytesPerWorker;
    const observedRate = totalBytes / elapsedSec;

    assert.equal(limiter.pendingCount, 0);
    // Allow small scheduler jitter while asserting tight pacing around 200 KiB/s
    assert.ok(
      observedRate <= rateBytesPerSec * 1.1,
      `Observed rate ${Math.round(observedRate)} B/s exceeded +10% cap of ${rateBytesPerSec} B/s`,
    );
    assert.ok(
      observedRate >= rateBytesPerSec * 0.85,
      `Observed rate ${Math.round(observedRate)} B/s was unexpectedly slow vs ${rateBytesPerSec} B/s`,
    );

    limiter.destroy();
  });

  it('aborts pending reservations immediately via AbortSignal with zero hanging timers', async () => {
    const limiter = createTokenBucketLimiter(10 * 1024); // 10 KiB/s
    const ac = new AbortController();

    // Reserve 50 KiB (would wait 5 seconds without abort)
    const startMs = performance.now();
    const pending = Promise.allSettled([
      limiter.consume(25 * 1024, ac.signal),
      limiter.consume(25 * 1024, ac.signal),
    ]);

    assert.equal(limiter.pendingCount, 2);

    setTimeout(() => ac.abort(), 30);
    const results = await pending;
    const elapsedMs = performance.now() - startMs;

    assert.equal(limiter.pendingCount, 0);
    assert.ok(
      elapsedMs < 200,
      `Expected abort within 200 ms, took ${elapsedMs.toFixed(1)} ms`,
    );
    for (const result of results) {
      assert.equal(result.status, 'rejected');
      assert.equal(result.reason.name, 'AbortError');
    }

    // Immediate rejection if signal is already aborted
    await assert.rejects(
      () => limiter.consume(1024, ac.signal),
      (err) => err.name === 'AbortError',
    );
    assert.equal(limiter.pendingCount, 0);

    limiter.destroy();
  });
});

describe('CLI end-to-end throttled uploads, downloads, and cancellation', () => {
  it('throttles uploadFileParallel, uploadSmallBatch, uploadStdin, and single/stdout/multi/all pulls', async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    const workDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'e2e-'));
    const outDir = path.join(workDir, 'downloads');
    fs.mkdirSync(outDir, { recursive: true });

    try {
      // 1. Throttled parallel chunked upload (uploadFileParallel)
      const largeBytes = 128 * 1024; // 128 KiB
      const largeBuf = crypto.randomBytes(largeBytes);
      const largePath = path.join(workDir, 'parallel.bin');
      fs.writeFileSync(largePath, largeBuf);

      const parallelRate = '400k'; // 400 KiB/s => 128 KiB takes ~320 ms
      const sendParallelOut = createCaptureStream();
      const sendParallelErr = createCaptureStream();
      const tParallelStart = performance.now();
      const sendParallelCode = await runCli(
        [
          'send',
          '--url',
          baseUrl,
          '--no-autostart',
          '--no-progress',
          '--throttle',
          parallelRate,
          largePath,
        ],
        {
          cwd: workDir,
          stdout: sendParallelOut,
          stderr: sendParallelErr,
          env: {},
          parallelThresholdBytes: 64 * 1024,
          chunkSizeBytes: 32 * 1024,
        },
      );
      const parallelElapsedMs = performance.now() - tParallelStart;
      assert.equal(
        sendParallelCode,
        0,
        `parallel upload failed: ${sendParallelErr.getText()}`,
      );
      assert.ok(
        parallelElapsedMs >= 250,
        `Expected throttled parallel upload >= 250 ms, got ${parallelElapsedMs.toFixed(1)} ms`,
      );
      const uploadedParallelPath = path.join(
        process.env.AIRBRIDGE_UPLOADS_DIR,
        'parallel.bin',
      );
      assert.deepEqual(fs.readFileSync(uploadedParallelPath), largeBuf);

      // 2. Throttled small batch upload (uploadSmallBatch)
      const smallBytes = 64 * 1024;
      const smallBuf = crypto.randomBytes(smallBytes);
      const smallPath = path.join(workDir, 'small.bin');
      fs.writeFileSync(smallPath, smallBuf);

      const sendSmallOut = createCaptureStream();
      const sendSmallErr = createCaptureStream();
      const tSmallStart = performance.now();
      const sendSmallCode = await runCli(
        [
          'send',
          '--url',
          baseUrl,
          '--no-autostart',
          '--no-progress',
          '--throttle=300k',
          smallPath,
        ],
        {
          cwd: workDir,
          stdout: sendSmallOut,
          stderr: sendSmallErr,
          env: {},
        },
      );
      const smallElapsedMs = performance.now() - tSmallStart;
      assert.equal(
        sendSmallCode,
        0,
        `small upload failed: ${sendSmallErr.getText()}`,
      );
      assert.ok(
        smallElapsedMs >= 160,
        `Expected throttled small upload >= 160 ms, got ${smallElapsedMs.toFixed(1)} ms`,
      );
      assert.deepEqual(
        fs.readFileSync(
          path.join(process.env.AIRBRIDGE_UPLOADS_DIR, 'small.bin'),
        ),
        smallBuf,
      );

      // 3. Throttled stdin upload (uploadStdin)
      const stdinBuf = crypto.randomBytes(64 * 1024);
      const stdinStream = Readable.from([stdinBuf]);
      stdinStream.isTTY = false;
      const sendStdinOut = createCaptureStream();
      const sendStdinErr = createCaptureStream();
      const tStdinStart = performance.now();
      const sendStdinCode = await runCli(
        [
          'send',
          '--url',
          baseUrl,
          '--no-autostart',
          '--no-progress',
          '--name',
          'piped.bin',
          '--throttle',
          '300k',
          '-',
        ],
        {
          cwd: workDir,
          stdin: stdinStream,
          stdout: sendStdinOut,
          stderr: sendStdinErr,
          env: {},
        },
      );
      const stdinElapsedMs = performance.now() - tStdinStart;
      assert.equal(
        sendStdinCode,
        0,
        `stdin upload failed: ${sendStdinErr.getText()}`,
      );
      assert.ok(
        stdinElapsedMs >= 160,
        `Expected throttled stdin upload >= 160 ms, got ${stdinElapsedMs.toFixed(1)} ms`,
      );
      assert.deepEqual(
        fs.readFileSync(
          path.join(process.env.AIRBRIDGE_UPLOADS_DIR, 'piped.bin'),
        ),
        stdinBuf,
      );

      // 4. Throttled single-file download
      const getSingleOut = createCaptureStream();
      const getSingleErr = createCaptureStream();
      const tGetSingleStart = performance.now();
      const getSingleCode = await runCli(
        [
          'get',
          '--url',
          baseUrl,
          '--no-autostart',
          '--no-progress',
          '--throttle',
          '400k',
          '-o',
          outDir,
          'parallel.bin',
        ],
        {
          cwd: workDir,
          stdout: getSingleOut,
          stderr: getSingleErr,
          env: {},
        },
      );
      const getSingleElapsedMs = performance.now() - tGetSingleStart;
      assert.equal(
        getSingleCode,
        0,
        `single download failed: ${getSingleErr.getText()}`,
      );
      assert.ok(
        getSingleElapsedMs >= 250,
        `Expected throttled single download >= 250 ms, got ${getSingleElapsedMs.toFixed(1)} ms`,
      );
      assert.deepEqual(
        fs.readFileSync(path.join(outDir, 'parallel.bin')),
        largeBuf,
      );

      // 5. Throttled stdout download
      const getStdout = createCaptureStream();
      const getStdoutErr = createCaptureStream();
      const tStdoutStart = performance.now();
      const getStdoutCode = await runCli(
        [
          'get',
          '--url',
          baseUrl,
          '--no-autostart',
          '--throttle',
          '300k',
          '--stdout',
          'small.bin',
        ],
        {
          cwd: workDir,
          stdout: getStdout,
          stderr: getStdoutErr,
          env: {},
        },
      );
      const getStdoutElapsedMs = performance.now() - tStdoutStart;
      assert.equal(
        getStdoutCode,
        0,
        `stdout download failed: ${getStdoutErr.getText()}`,
      );
      assert.ok(
        getStdoutElapsedMs >= 160,
        `Expected throttled stdout download >= 160 ms, got ${getStdoutElapsedMs.toFixed(1)} ms`,
      );
      assert.deepEqual(getStdout.getBuffer(), smallBuf);

      // 6. Throttled multi-file concurrent pull (--no-archive-stream)
      const multiDir = path.join(workDir, 'multi');
      fs.mkdirSync(multiDir, { recursive: true });
      const getMultiOut = createCaptureStream();
      const getMultiErr = createCaptureStream();
      const tMultiStart = performance.now();
      // Total = 128 + 64 + 64 = 256 KiB at 512 KiB/s => ~500 ms
      const getMultiCode = await runCli(
        [
          'get',
          '--url',
          baseUrl,
          '--no-autostart',
          '--no-progress',
          '--no-archive-stream',
          '--concurrency',
          '3',
          '--throttle',
          '512k',
          '-o',
          multiDir,
          'parallel.bin',
          'small.bin',
          'piped.bin',
        ],
        {
          cwd: workDir,
          stdout: getMultiOut,
          stderr: getMultiErr,
          env: {},
        },
      );
      const getMultiElapsedMs = performance.now() - tMultiStart;
      assert.equal(
        getMultiCode,
        0,
        `multi-file download failed: ${getMultiErr.getText()}`,
      );
      assert.ok(
        getMultiElapsedMs >= 420,
        `Expected throttled concurrent pull >= 420 ms, got ${getMultiElapsedMs.toFixed(1)} ms`,
      );
      assert.deepEqual(
        fs.readFileSync(path.join(multiDir, 'parallel.bin')),
        largeBuf,
      );
      assert.deepEqual(
        fs.readFileSync(path.join(multiDir, 'small.bin')),
        smallBuf,
      );
      assert.deepEqual(
        fs.readFileSync(path.join(multiDir, 'piped.bin')),
        stdinBuf,
      );

      // 7. Throttled --all streaming archive pull
      const allDir = path.join(workDir, 'all');
      fs.mkdirSync(allDir, { recursive: true });
      const getAllOut = createCaptureStream();
      const getAllErr = createCaptureStream();
      const tAllStart = performance.now();
      const getAllCode = await runCli(
        [
          'get',
          '--url',
          baseUrl,
          '--no-autostart',
          '--no-progress',
          '--throttle',
          '512k',
          '--all',
          '-o',
          allDir,
        ],
        {
          cwd: workDir,
          stdout: getAllOut,
          stderr: getAllErr,
          env: {},
        },
      );
      const getAllElapsedMs = performance.now() - tAllStart;
      assert.equal(
        getAllCode,
        0,
        `--all download failed: ${getAllErr.getText()}`,
      );
      assert.ok(
        getAllElapsedMs >= 420,
        `Expected throttled --all pull >= 420 ms, got ${getAllElapsedMs.toFixed(1)} ms`,
      );
      assert.deepEqual(
        fs.readFileSync(path.join(allDir, 'parallel.bin')),
        largeBuf,
      );

      // 8. Cancellation of a slow throttled upload exits within 200 ms
      const abortUploadController = new AbortController();
      setTimeout(() => abortUploadController.abort(), 50);
      const abortUpOut = createCaptureStream();
      const abortUpErr = createCaptureStream();
      const tAbortUpStart = performance.now();
      const abortUpCode = await runCli(
        [
          'send',
          '--url',
          baseUrl,
          '--no-autostart',
          '--no-progress',
          '--throttle',
          '16k',
          largePath,
        ],
        {
          cwd: workDir,
          stdout: abortUpOut,
          stderr: abortUpErr,
          env: {},
          signal: abortUploadController.signal,
          parallelThresholdBytes: 64 * 1024,
          chunkSizeBytes: 32 * 1024,
        },
      );
      const abortUpElapsedMs = performance.now() - tAbortUpStart;
      assert.equal(abortUpCode, 1);
      assert.match(abortUpErr.getText(), /cancelled/i);
      assert.ok(
        abortUpElapsedMs < 250,
        `Expected cancelled upload to exit quickly (< 250 ms including 50 ms delay), took ${abortUpElapsedMs.toFixed(1)} ms`,
      );

      // 9. Cancellation of a slow throttled download exits within 200 ms
      const abortDownDir = path.join(workDir, 'abort-download');
      fs.mkdirSync(abortDownDir, { recursive: true });
      const abortDownController = new AbortController();
      setTimeout(() => abortDownController.abort(), 50);
      const abortDownOut = createCaptureStream();
      const abortDownErr = createCaptureStream();
      const tAbortDownStart = performance.now();
      const abortDownCode = await runCli(
        [
          'get',
          '--url',
          baseUrl,
          '--no-autostart',
          '--no-progress',
          '--throttle',
          '16k',
          '-o',
          abortDownDir,
          'parallel.bin',
        ],
        {
          cwd: workDir,
          stdout: abortDownOut,
          stderr: abortDownErr,
          env: {},
          signal: abortDownController.signal,
        },
      );
      const abortDownElapsedMs = performance.now() - tAbortDownStart;
      assert.equal(abortDownCode, 1);
      assert.match(abortDownErr.getText(), /cancelled/i);
      assert.ok(
        abortDownElapsedMs < 250,
        `Expected cancelled download to exit quickly (< 250 ms including 50 ms delay), took ${abortDownElapsedMs.toFixed(1)} ms`,
      );
    } finally {
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
