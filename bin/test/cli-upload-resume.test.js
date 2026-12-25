'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable, Writable } = require('node:stream');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-cli-upload-resume-test-'),
);
process.env.DISABLE_HTTPS = '1';
process.env.AIRBRIDGE_NO_AUTO_OPEN = '1';
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const { parseArgs, getHelpText } = require('../lib/args');
const {
  getUploadCheckpointsDir,
  computeManifestKey,
  computeFileFingerprint,
  isFingerprintMatch,
  writeManifestAtomic,
  pruneExpiredCheckpoints,
  createUploadCheckpointManager,
} = require('../lib/uploadCheckpoint');
const { uploadFileParallel, uploadPathsStreaming } = require('../lib/upload');
const { runCli } = require('../airbridge');
const { server, stateStore } = require('../../server/index');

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
  stream.getText = () => Buffer.concat(chunks).toString('utf8');
  return stream;
}

function sha256File(filePath) {
  return crypto
    .createHash('sha256')
    .update(fs.readFileSync(filePath))
    .digest('hex');
}

function listFilesRecursive(dirPath) {
  const results = [];
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      results.push(...listFilesRecursive(full));
    } else {
      results.push(full);
    }
  }
  return results;
}

after(async () => {
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    if (server && server.listening) {
      await new Promise((resolve) => server.close(resolve));
    }
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

describe('CLI --resume argument parsing and help text for send', () => {
  it('accepts --resume on send and documents upload/download resume in help text', () => {
    const parsedExplicit = parseArgs(['send', '--resume', './assets'], {});
    assert.equal(parsedExplicit.command, 'send');
    assert.equal(parsedExplicit.resume, true);
    assert.deepEqual(parsedExplicit.paths, ['./assets']);

    const parsedImplicit = parseArgs(['--resume', './video.mp4'], {});
    assert.equal(parsedImplicit.command, 'send');
    assert.equal(parsedImplicit.resume, true);
    assert.deepEqual(parsedImplicit.paths, ['./video.mp4']);

    const help = getHelpText();
    assert.match(help, /--resume.*upload/i);
  });

  it('rejects --resume on explicit "-" stdin target and implicit piped stdin', async () => {
    assert.throws(
      () => parseArgs(['send', '--resume', '-'], {}),
      /Cannot use --resume with piped stdin/i,
    );

    const stdout = createCaptureStream();
    const stderr = createCaptureStream();
    const stdin = Readable.from(['hello piped world']);
    stdin.isTTY = false;

    const code = await runCli(['send', '--resume', '--no-autostart'], {
      stdout,
      stderr,
      stdin,
      env: {},
    });
    assert.equal(code, 1);
    assert.match(stderr.getText(), /Cannot use --resume with piped stdin/i);
  });
});

describe('Upload checkpoint manifest storage, isolation, permissions, and pruning', () => {
  it('resolves checkpoints directory under XDG_CONFIG_HOME on POSIX and APPDATA on Windows', () => {
    const posixDir = getUploadCheckpointsDir({
      platform: 'linux',
      env: { XDG_CONFIG_HOME: '/tmp/custom-xdg' },
      homeDir: '/home/alice',
    });
    assert.equal(
      posixDir,
      path.join('/tmp/custom-xdg', 'airbridge', 'upload-checkpoints'),
    );

    const winDir = getUploadCheckpointsDir({
      platform: 'win32',
      env: { APPDATA: 'C:\\Users\\Alice\\AppData\\Roaming' },
      homeDir: 'C:\\Users\\Alice',
    });
    assert.equal(
      winDir,
      path.join(
        'C:\\Users\\Alice\\AppData\\Roaming',
        'airbridge',
        'upload-checkpoints',
      ),
    );
  });

  it('isolates manifest keys by normalized server URL, resolved paths, and exclude patterns', () => {
    const cwd = path.join(TEST_ROOT_DIR, 'key-cwd');
    const base = computeManifestKey({
      baseUrl: 'http://192.168.1.20:5050/',
      inputPaths: ['./folder'],
      cwd,
      excludePatterns: ['*.tmp'],
    });
    const sameNormalized = computeManifestKey({
      baseUrl: 'http://192.168.1.20:5050',
      inputPaths: [path.resolve(cwd, 'folder')],
      cwd,
      excludePatterns: ['*.tmp'],
    });
    assert.equal(base.key, sameNormalized.key);

    const diffServer = computeManifestKey({
      baseUrl: 'http://192.168.1.21:5050',
      inputPaths: ['./folder'],
      cwd,
      excludePatterns: ['*.tmp'],
    });
    assert.notEqual(base.key, diffServer.key);

    const diffExclude = computeManifestKey({
      baseUrl: 'http://192.168.1.20:5050',
      inputPaths: ['./folder'],
      cwd,
      excludePatterns: ['*.log'],
    });
    assert.notEqual(base.key, diffExclude.key);

    const diffPath = computeManifestKey({
      baseUrl: 'http://192.168.1.20:5050',
      inputPaths: ['./other-folder'],
      cwd,
      excludePatterns: ['*.tmp'],
    });
    assert.notEqual(base.key, diffPath.key);
  });

  it('writes manifests atomically with 0o600 permissions and detects boundary content edits', async () => {
    const dir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'atomic-'));
    const manifestPath = path.join(dir, 'sample.json');
    await writeManifestAtomic(manifestPath, {
      version: 1,
      key: 'abc',
      files: {},
    });

    if (process.platform !== 'win32') {
      const mode = fs.statSync(manifestPath).mode & 0o777;
      assert.equal(mode, 0o600);
    }

    const filePath = path.join(dir, 'large.bin');
    const buf = crypto.randomBytes(300 * 1024);
    fs.writeFileSync(filePath, buf);
    const stat1 = fs.statSync(filePath);
    const fp1 = await computeFileFingerprint(filePath, stat1);
    assert.equal(isFingerprintMatch(fp1, fp1), true);

    // Flip a single byte near the end while preserving file size and mtimeMs
    buf[buf.length - 10] ^= 0xff;
    fs.writeFileSync(filePath, buf);
    fs.utimesSync(filePath, stat1.atime, stat1.mtime);
    const fp2 = await computeFileFingerprint(filePath, {
      size: stat1.size,
      mtimeMs: stat1.mtimeMs,
    });
    assert.equal(isFingerprintMatch(fp1, fp2), false);
  });

  it('prunes expired checkpoint manifests on startup while preserving fresh ones', async () => {
    const checkpointDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'prune-'));
    const now = Date.now();
    const expiredPath = path.join(checkpointDir, 'expired.json');
    const freshPath = path.join(checkpointDir, 'fresh.json');

    await writeManifestAtomic(expiredPath, {
      version: 1,
      key: 'expired',
      updatedAt: new Date(now - 10 * 24 * 60 * 60 * 1000).toISOString(),
      files: {},
    });
    await writeManifestAtomic(freshPath, {
      version: 1,
      key: 'fresh',
      updatedAt: new Date(now - 60 * 1000).toISOString(),
      files: {},
    });

    const result = await pruneExpiredCheckpoints({
      checkpointDir,
      maxAgeMs: 7 * 24 * 60 * 60 * 1000,
      now,
    });
    assert.equal(result.removedCount, 1);
    assert.equal(fs.existsSync(expiredPath), false);
    assert.equal(fs.existsSync(freshPath), true);
  });
});

describe('Bounded per-chunk retries with exponential backoff', () => {
  it('retries transient network errors, HTTP 408, HTTP 429, and HTTP 503, but fails immediately on HTTP 400', async () => {
    const dir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'retry-'));
    const filePath = path.join(dir, 'chunked.bin');
    const payload = crypto.randomBytes(128 * 1024);
    fs.writeFileSync(filePath, payload);
    const item = {
      fullPath: filePath,
      relativePath: 'chunked.bin',
      filename: 'chunked.bin',
      size: payload.length,
    };

    const attemptsByChunk = new Map();
    const result = await uploadFileParallel({
      baseUrl: 'http://127.0.0.1:5050',
      item,
      chunkSizeBytes: 32 * 1024, // 4 chunks
      concurrency: 1,
      chunkMaxRetries: 3,
      chunkRetryBaseDelayMs: 5,
      chunkRetryMaxDelayMs: 25,
      fetchImpl: async (_url, init) => {
        const cIndex = Number(init.body.get('chunkIndex'));
        const count = (attemptsByChunk.get(cIndex) || 0) + 1;
        attemptsByChunk.set(cIndex, count);

        if (cIndex === 0 && count === 1) {
          throw new TypeError('fetch failed');
        }
        if (cIndex === 1 && count === 1) {
          return new Response(JSON.stringify({ error: 'Request Timeout' }), {
            status: 408,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (cIndex === 2 && count === 1) {
          return new Response(JSON.stringify({ error: 'Too Many Requests' }), {
            status: 429,
            headers: {
              'Content-Type': 'application/json',
              'Retry-After': '0.01',
            },
          });
        }
        if (cIndex === 3 && count <= 2) {
          return new Response(
            JSON.stringify({ error: 'Service Unavailable' }),
            {
              status: 503,
              headers: { 'Content-Type': 'application/json' },
            },
          );
        }

        const isLast = cIndex === 3;
        return new Response(
          JSON.stringify({
            success: true,
            completed: isLast,
            ...(isLast
              ? {
                  file: {
                    name: 'chunked.bin',
                    relativePath: 'chunked.bin',
                    size: payload.length,
                  },
                }
              : {}),
          }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          },
        );
      },
    });

    assert.equal(result.name, 'chunked.bin');
    assert.equal(attemptsByChunk.get(0), 2);
    assert.equal(attemptsByChunk.get(1), 2);
    assert.equal(attemptsByChunk.get(2), 2);
    assert.equal(attemptsByChunk.get(3), 3);

    // Non-retryable HTTP 400 must fail immediately without retrying
    let badReqAttempts = 0;
    await assert.rejects(
      () =>
        uploadFileParallel({
          baseUrl: 'http://127.0.0.1:5050',
          item,
          chunkSizeBytes: 64 * 1024,
          concurrency: 1,
          chunkMaxRetries: 3,
          chunkRetryBaseDelayMs: 5,
          fetchImpl: async (url) => {
            if (String(url).endsWith('/api/upload-parallel')) {
              badReqAttempts += 1;
              return new Response(JSON.stringify({ error: 'Bad chunk' }), {
                status: 400,
                headers: { 'Content-Type': 'application/json' },
              });
            }
            return new Response(JSON.stringify({ success: true }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          },
        }),
      /Bad chunk/,
    );
    assert.equal(badReqAttempts, 1);
  });
});

describe('End-to-end resumable multi-file folder uploads against live AirBridge server', () => {
  let baseUrl = null;
  let port = null;

  async function ensureServerListening() {
    if (baseUrl) return baseUrl;
    await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    port = server.address().port;
    baseUrl = `http://127.0.0.1:${port}`;
    return baseUrl;
  }

  it('pauses on interruption, skips completed files, resumes in-progress large file from persisted chunk, and cleans up manifest', async () => {
    const url = await ensureServerListening();
    const xdgConfigHome = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'xdg-e2e-'));
    const workDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'folder-e2e-'));
    const folderDir = path.join(workDir, 'project-assets');
    fs.mkdirSync(folderDir, { recursive: true });

    // 2 small files (sorted before large files) + 2 large files
    fs.writeFileSync(path.join(folderDir, 'a-small-1.txt'), 'alpha-small-1');
    fs.writeFileSync(path.join(folderDir, 'b-small-2.txt'), 'beta-small-2');
    const large1Path = path.join(folderDir, 'c-video-1.bin');
    const large2Path = path.join(folderDir, 'd-video-2.bin');
    fs.writeFileSync(large1Path, crypto.randomBytes(200 * 1024)); // 4 chunks @ 64 KiB
    fs.writeFileSync(large2Path, crypto.randomBytes(140 * 1024)); // 3 chunks @ 64 KiB

    const sourceFilesBefore = listFilesRecursive(folderDir).sort();

    // Run 1: abort after chunk 1 of c-video-1.bin succeeds
    const abort1 = new AbortController();
    const run1Events = {
      smallUploads: [],
      parallelChunks: [],
      pauseCalls: [],
      abortCalls: [],
    };
    const stdout1 = createCaptureStream();
    const stderr1 = createCaptureStream();

    const testPin = '987654-secret-pin';
    const code1 = await runCli(
      [
        'send',
        '--resume',
        '--no-autostart',
        '--concurrency',
        '1',
        '--url',
        url,
        '--pin',
        testPin,
        folderDir,
      ],
      {
        cwd: workDir,
        stdout: stdout1,
        stderr: stderr1,
        env: { XDG_CONFIG_HOME: xdgConfigHome },
        signal: abort1.signal,
        parallelThresholdBytes: 100 * 1024,
        chunkSizeBytes: 64 * 1024,
        concurrency: 1,
        chunkMaxRetries: 0,
        fetchImpl: async (reqUrl, init) => {
          const urlStr = String(reqUrl);
          if (urlStr.endsWith('/api/upload')) {
            const paths = JSON.parse(init.body.get('paths'));
            run1Events.smallUploads.push(...paths);
          } else if (urlStr.endsWith('/api/upload-parallel')) {
            const relPath = init.body.get('relativePath');
            const cIndex = Number(init.body.get('chunkIndex'));
            const res = await fetch(reqUrl, init);
            run1Events.parallelChunks.push({ relPath, cIndex });
            if (relPath === 'project-assets/c-video-1.bin' && cIndex === 1) {
              abort1.abort();
            }
            return res;
          } else if (urlStr.endsWith('/pause')) {
            run1Events.pauseCalls.push(urlStr);
          } else if (urlStr.endsWith('/abort')) {
            run1Events.abortCalls.push(urlStr);
          }
          return fetch(reqUrl, init);
        },
      },
    );

    assert.equal(code1, 1);
    assert.match(stderr1.getText(), /Re-run with --resume/i);
    assert.deepEqual(run1Events.smallUploads.sort(), [
      'project-assets/a-small-1.txt',
      'project-assets/b-small-2.txt',
    ]);
    assert.equal(run1Events.pauseCalls.length, 1);
    assert.equal(run1Events.abortCalls.length, 0);

    // Ensure no checkpoint clutter inside user source folder
    assert.deepEqual(listFilesRecursive(folderDir).sort(), sourceFilesBefore);

    // Inspect persisted manifest in XDG config dir
    const checkpointsDir = path.join(
      xdgConfigHome,
      'airbridge',
      'upload-checkpoints',
    );
    const manifestFiles = fs
      .readdirSync(checkpointsDir)
      .filter((f) => f.endsWith('.json'));
    assert.equal(manifestFiles.length, 1);
    const manifestPath = path.join(checkpointsDir, manifestFiles[0]);

    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(manifestPath).mode & 0o777, 0o600);
    }

    const rawManifest = fs.readFileSync(manifestPath, 'utf8');
    // Must not store PIN or credentials
    assert.equal(rawManifest.includes(testPin), false);
    const manifest = JSON.parse(rawManifest);
    const collectKeys = (obj) => {
      if (!obj || typeof obj !== 'object') return [];
      const keys = Object.keys(obj);
      for (const value of Object.values(obj)) {
        if (value && typeof value === 'object') {
          keys.push(...collectKeys(value));
        }
      }
      return keys;
    };
    for (const key of collectKeys(manifest)) {
      assert.equal(
        /^(pin|passphrase|authorization|token|secret)$/i.test(key),
        false,
        `Unexpected credential key "${key}" in checkpoint manifest`,
      );
    }
    assert.equal(
      manifest.files['project-assets/a-small-1.txt'].state,
      'completed',
    );
    assert.equal(
      manifest.files['project-assets/b-small-2.txt'].state,
      'completed',
    );
    assert.equal(
      manifest.files['project-assets/c-video-1.bin'].state,
      'in_progress',
    );
    assert.ok(manifest.files['project-assets/c-video-1.bin'].fileId);
    assert.equal(
      manifest.files['project-assets/c-video-1.bin'].chunkSize,
      64 * 1024,
    );

    // Run 2: resume transfer and verify skipping + chunk status probe + cleanup
    const run2Events = {
      smallUploads: [],
      statusProbes: [],
      parallelChunks: [],
    };
    const stdout2 = createCaptureStream();
    const stderr2 = createCaptureStream();

    const code2 = await runCli(
      [
        'send',
        '--resume',
        '--no-autostart',
        '--concurrency',
        '1',
        '--url',
        url,
        '--pin',
        testPin,
        folderDir,
      ],
      {
        cwd: workDir,
        stdout: stdout2,
        stderr: stderr2,
        env: { XDG_CONFIG_HOME: xdgConfigHome },
        parallelThresholdBytes: 100 * 1024,
        chunkSizeBytes: 64 * 1024,
        concurrency: 1,
        fetchImpl: async (reqUrl, init) => {
          const urlStr = String(reqUrl);
          if (urlStr.endsWith('/api/upload')) {
            const paths = JSON.parse(init.body.get('paths'));
            run2Events.smallUploads.push(...paths);
          } else if (urlStr.endsWith('/status')) {
            run2Events.statusProbes.push(urlStr);
          } else if (urlStr.endsWith('/api/upload-parallel')) {
            run2Events.parallelChunks.push({
              relPath: init.body.get('relativePath'),
              cIndex: Number(init.body.get('chunkIndex')),
              fileId: init.body.get('fileId'),
            });
          }
          return fetch(reqUrl, init);
        },
      },
    );

    assert.equal(code2, 0, stderr2.getText());
    // Completed small files were skipped
    assert.deepEqual(run2Events.smallUploads, []);
    // Server status was probed for c-video-1.bin
    assert.equal(run2Events.statusProbes.length, 1);
    assert.ok(
      run2Events.statusProbes[0].includes(
        manifest.files['project-assets/c-video-1.bin'].fileId,
      ),
    );
    // Only chunks 2 and 3 of c-video-1.bin were uploaded (0 and 1 skipped)
    const video1Chunks = run2Events.parallelChunks
      .filter((c) => c.relPath === 'project-assets/c-video-1.bin')
      .map((c) => c.cIndex)
      .sort((a, b) => a - b);
    assert.deepEqual(video1Chunks, [2, 3]);
    // All 3 chunks of d-video-2.bin were uploaded
    const video2Chunks = run2Events.parallelChunks
      .filter((c) => c.relPath === 'project-assets/d-video-2.bin')
      .map((c) => c.cIndex)
      .sort((a, b) => a - b);
    assert.deepEqual(video2Chunks, [0, 1, 2]);

    // Checkpoint manifest automatically deleted on completion
    assert.equal(fs.existsSync(manifestPath), false);

    // Verify server files match local files byte-for-byte
    const uploadsDir = process.env.AIRBRIDGE_UPLOADS_DIR;
    assert.equal(
      sha256File(path.join(uploadsDir, 'project-assets', 'c-video-1.bin')),
      sha256File(large1Path),
    );
    assert.equal(
      sha256File(path.join(uploadsDir, 'project-assets', 'd-video-2.bin')),
      sha256File(large2Path),
    );
  });

  it('invalidates stale checkpoint entries when local files are modified between runs', async () => {
    const url = await ensureServerListening();
    const checkpointDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'edit-cp-'));
    const workDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'edit-src-'));
    const folderDir = path.join(workDir, 'edited-pack');
    fs.mkdirSync(folderDir, { recursive: true });

    const smallPath = path.join(folderDir, 'a-note.txt');
    const largePath = path.join(folderDir, 'b-clip.bin');
    fs.writeFileSync(smallPath, 'version-1');
    fs.writeFileSync(largePath, crypto.randomBytes(150 * 1024));

    // Run 1: interrupt after chunk 0 of b-clip.bin
    const abort1 = new AbortController();
    await assert.rejects(
      () =>
        uploadPathsStreaming({
          baseUrl: url,
          inputPaths: [folderDir],
          cwd: workDir,
          resume: true,
          checkpointOptions: { checkpointDir },
          parallelThresholdBytes: 100 * 1024,
          chunkSizeBytes: 64 * 1024,
          concurrency: 1,
          chunkMaxRetries: 0,
          signal: abort1.signal,
          fetchImpl: async (reqUrl, init) => {
            const res = await fetch(reqUrl, init);
            if (
              String(reqUrl).endsWith('/api/upload-parallel') &&
              Number(init.body.get('chunkIndex')) === 0
            ) {
              abort1.abort();
            }
            return res;
          },
        }),
      /cancelled/i,
    );

    // Edit both the completed small file and the in-progress large file
    fs.writeFileSync(smallPath, 'version-2-updated');
    const newLargeBuf = crypto.randomBytes(150 * 1024);
    fs.writeFileSync(largePath, newLargeBuf);

    const run2Small = [];
    const run2LargeChunks = [];
    const run2StatusCalls = [];

    const result = await uploadPathsStreaming({
      baseUrl: url,
      inputPaths: [folderDir],
      cwd: workDir,
      resume: true,
      checkpointOptions: { checkpointDir },
      parallelThresholdBytes: 100 * 1024,
      chunkSizeBytes: 64 * 1024,
      concurrency: 1,
      fetchImpl: async (reqUrl, init) => {
        const urlStr = String(reqUrl);
        if (urlStr.endsWith('/api/upload')) {
          run2Small.push(...JSON.parse(init.body.get('paths')));
        } else if (urlStr.endsWith('/status')) {
          run2StatusCalls.push(urlStr);
        } else if (urlStr.endsWith('/api/upload-parallel')) {
          run2LargeChunks.push(Number(init.body.get('chunkIndex')));
        }
        return fetch(reqUrl, init);
      },
    });

    assert.equal(result.success, true);
    assert.deepEqual(run2Small, ['edited-pack/a-note.txt']);
    // Stale in-progress entry was discarded before probing server status
    assert.equal(run2StatusCalls.length, 0);
    // All 3 chunks (0, 1, 2) were uploaded cleanly from byte 0
    assert.deepEqual(
      run2LargeChunks.sort((a, b) => a - b),
      [0, 1, 2],
    );
    assert.equal(
      sha256File(
        path.join(
          process.env.AIRBRIDGE_UPLOADS_DIR,
          'edited-pack',
          'b-clip.bin',
        ),
      ),
      sha256File(largePath),
    );
  });

  it('recovers cleanly when server lost partial transfer state (restart / TTL expiry)', async () => {
    const url = await ensureServerListening();
    const checkpointDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'stale-cp-'));
    const workDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'stale-src-'));
    const filePath = path.join(workDir, 'stale-restart.bin');
    fs.writeFileSync(filePath, crypto.randomBytes(150 * 1024));

    // Seed a manifest with an in_progress fileId that the server does NOT have
    const manager = createUploadCheckpointManager({
      checkpointDir,
      baseUrl: url,
      inputPaths: [filePath],
      cwd: workDir,
      excludePatterns: [],
    });
    const fp = await computeFileFingerprint(filePath);
    manager.setInProgress('stale-restart.bin', fp, {
      fileId: 'cli_deadbeef0000111122223333',
      chunkSize: 64 * 1024,
    });
    await manager.flush();

    const statusProbes = [];
    const uploadedChunks = [];
    const usedFileIds = new Set();

    const result = await uploadPathsStreaming({
      baseUrl: url,
      inputPaths: [filePath],
      cwd: workDir,
      resume: true,
      checkpointOptions: { checkpointDir },
      parallelThresholdBytes: 100 * 1024,
      chunkSizeBytes: 64 * 1024,
      concurrency: 1,
      fetchImpl: async (reqUrl, init) => {
        const urlStr = String(reqUrl);
        if (urlStr.endsWith('/status')) {
          statusProbes.push(urlStr);
        } else if (urlStr.endsWith('/api/upload-parallel')) {
          uploadedChunks.push(Number(init.body.get('chunkIndex')));
          usedFileIds.add(init.body.get('fileId'));
        }
        return fetch(reqUrl, init);
      },
    });

    assert.equal(result.success, true);
    assert.equal(statusProbes.length, 1);
    assert.ok(statusProbes[0].includes('cli_deadbeef0000111122223333'));
    // Restarted cleanly from byte 0 with a fresh fileId
    assert.deepEqual(
      uploadedChunks.sort((a, b) => a - b),
      [0, 1, 2],
    );
    assert.equal(usedFileIds.has('cli_deadbeef0000111122223333'), false);
    // Manifest deleted on completion
    assert.equal(fs.existsSync(manager.getFilePath()), false);
  });
});
