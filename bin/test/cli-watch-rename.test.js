'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { Writable } = require('node:stream');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-cli-watch-rename-test-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const { parseArgs, getHelpText } = require('../lib/args');
const {
  normalizeSafeRelativePath,
  resolveSafeOutputPath,
  downloadUrlToFile,
} = require('../lib/receive');
const {
  buildRenamedCandidatePath,
  openOutputFileStream,
  closeOutputFileStream,
  extractZipStream,
} = require('../lib/zipExtract');
const {
  ABENC_MAGIC,
  SALT_BYTES,
  IV_BYTES,
  HEADER_BYTES,
  PBKDF2_ITERATIONS,
  isEncryptedPayloadFilename,
} = require('../lib/e2ee');
const {
  computeReconnectDelayMs,
  extractUploadedFilePaths,
  watchFiles,
} = require('../lib/watch');
const { runCli } = require('../airbridge');
const { ZipArchive } = require('../../server/node_modules/archiver');
const {
  WebSocket: WsPackageWebSocket,
  WebSocketServer,
} = require('../../server/node_modules/ws');
const { server, stateStore } = require('../../server/index');

after(async () => {
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

function createCaptureStream() {
  const chunks = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.from(chunk));
      callback();
    },
  });
  stream.getText = () => Buffer.concat(chunks).toString('utf8');
  return stream;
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
    async json() {
      return JSON.parse(buf.toString('utf8'));
    },
    async text() {
      return buf.toString('utf8');
    },
    async arrayBuffer() {
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    },
  };
}

function buildZipBuffer(entries) {
  return new Promise((resolve, reject) => {
    const archive = new ZipArchive({ zlib: { level: 0 } });
    const chunks = [];
    archive.on('data', (chunk) => chunks.push(chunk));
    archive.on('error', reject);
    archive.on('end', () => resolve(Buffer.concat(chunks)));
    for (const entry of entries) {
      archive.append(Buffer.from(entry.content), { name: entry.name });
    }
    archive.finalize();
  });
}

async function waitForCondition(predicate, timeoutMs = 4000, intervalMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition.`);
}

async function encryptAbenc1Payload(fileBytes, fileName, mimeType, passphrase) {
  const bytes = Buffer.isBuffer(fileBytes) ? fileBytes : Buffer.from(fileBytes);
  const salt = crypto.randomBytes(SALT_BYTES);
  const iv = crypto.randomBytes(IV_BYTES);
  const header = Buffer.alloc(HEADER_BYTES);
  ABENC_MAGIC.copy(header, 0);
  salt.copy(header, ABENC_MAGIC.length);
  iv.copy(header, ABENC_MAGIC.length + SALT_BYTES);

  const key = await new Promise((resolve, reject) => {
    crypto.pbkdf2(
      Buffer.from(passphrase, 'utf8'),
      salt,
      PBKDF2_ITERATIONS,
      32,
      'sha256',
      (err, derived) => (err ? reject(err) : resolve(derived)),
    );
  });

  const metaBytes = Buffer.from(
    JSON.stringify({
      name: fileName || 'file',
      mimeType: mimeType || 'application/octet-stream',
    }),
    'utf8',
  );
  const plaintextFrame = Buffer.alloc(4 + metaBytes.length + bytes.length);
  plaintextFrame.writeUInt32BE(metaBytes.length, 0);
  metaBytes.copy(plaintextFrame, 4);
  bytes.copy(plaintextFrame, 4 + metaBytes.length);

  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(header);
  const encryptedBody = Buffer.concat([
    cipher.update(plaintextFrame),
    cipher.final(),
    cipher.getAuthTag(),
  ]);

  const encryptedName = isEncryptedPayloadFilename(fileName)
    ? fileName
    : `${fileName || 'file'}.abenc`;
  return {
    encryptedName,
    encryptedBytes: Buffer.concat([header, encryptedBody]),
  };
}

describe('CLI --rename and watch/receive argument parsing', () => {
  it('parses --rename, watch, and receive alias and documents them in help text', () => {
    const getRename = parseArgs(['get', '--rename', 'notes.txt'], {});
    assert.equal(getRename.command, 'get');
    assert.equal(getRename.rename, true);
    assert.equal(getRename.overwrite, false);
    assert.equal(getRename.resume, false);
    assert.deepEqual(getRename.paths, ['notes.txt']);

    const watchCmd = parseArgs(
      [
        'watch',
        '--rename',
        '--out',
        './incoming',
        '--concurrency',
        '3',
        '--pin',
        '1234',
        '--json',
      ],
      {},
    );
    assert.equal(watchCmd.command, 'watch');
    assert.equal(watchCmd.rename, true);
    assert.equal(watchCmd.out, './incoming');
    assert.equal(watchCmd.concurrency, 3);
    assert.equal(watchCmd.pin, '1234');
    assert.equal(watchCmd.json, true);

    const receiveAlias = parseArgs(
      ['receive', '--overwrite', '-o', './in'],
      {},
    );
    assert.equal(receiveAlias.command, 'watch');
    assert.equal(receiveAlias.overwrite, true);
    assert.equal(receiveAlias.out, './in');

    const help = getHelpText();
    assert.match(help, /airbridge watch\|receive/);
    assert.match(help, /--rename/);
  });

  it('rejects --rename combined with --overwrite or --resume and exits with status 1', async () => {
    assert.throws(
      () => parseArgs(['get', '--rename', '--overwrite', 'a.txt'], {}),
      /Cannot combine --rename with --overwrite/,
    );
    assert.throws(
      () => parseArgs(['get', '--rename', '--resume', 'a.txt'], {}),
      /Cannot combine --rename with --resume/,
    );
    assert.throws(
      () => parseArgs(['watch', '--stdout'], {}),
      /Cannot use --stdout with "watch"/,
    );
    assert.throws(
      () => parseArgs(['watch', 'extra.txt'], {}),
      /Unexpected positional argument/,
    );

    const stderr1 = createCaptureStream();
    const code1 = await runCli(['get', '--rename', '--overwrite', 'a.txt'], {
      stdout: createCaptureStream(),
      stderr: stderr1,
    });
    assert.equal(code1, 1);
    assert.match(stderr1.getText(), /Cannot combine --rename with --overwrite/);

    const stderr2 = createCaptureStream();
    const code2 = await runCli(['get', '--rename', '--resume', 'a.txt'], {
      stdout: createCaptureStream(),
      stderr: stderr2,
    });
    assert.equal(code2, 1);
    assert.match(stderr2.getText(), /Cannot combine --rename with --resume/);
  });
});

describe('Atomic --rename collision handling for files and ZIP streams', () => {
  it('generates suffixed candidate paths, handles sequential collisions, enforces retry cap, and preserves EEXIST message', async () => {
    const dir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'rename-seq-'));
    const notesPath = path.join(dir, 'notes.txt');
    const readmePath = path.join(dir, 'README');
    const envPath = path.join(dir, '.env');

    assert.equal(
      buildRenamedCandidatePath(notesPath, 1),
      path.join(dir, 'notes (1).txt'),
    );
    assert.equal(
      buildRenamedCandidatePath(readmePath, 2),
      path.join(dir, 'README (2)'),
    );
    assert.equal(
      buildRenamedCandidatePath(envPath, 1),
      path.join(dir, '.env (1)'),
    );

    fs.writeFileSync(notesPath, 'original');

    // Without rename or overwrite, EEXIST mentions both --overwrite and --rename
    await assert.rejects(
      () => openOutputFileStream(notesPath, false),
      (err) =>
        err &&
        err.code === 'EEXIST' &&
        /--overwrite/.test(err.message) &&
        /--rename/.test(err.message),
    );

    // With rename: true, creates notes (1).txt and notes (2).txt while keeping notes.txt untouched
    const first = await openOutputFileStream(notesPath, false, {
      rename: true,
    });
    assert.equal(first.localPath, path.join(dir, 'notes (1).txt'));
    first.fileStream.write('copy-1');
    await closeOutputFileStream(first.fileStream);

    const second = await openOutputFileStream(notesPath, false, {
      rename: true,
    });
    assert.equal(second.localPath, path.join(dir, 'notes (2).txt'));
    second.fileStream.write('copy-2');
    await closeOutputFileStream(second.fileStream);

    assert.equal(fs.readFileSync(notesPath, 'utf8'), 'original');
    assert.equal(
      fs.readFileSync(path.join(dir, 'notes (1).txt'), 'utf8'),
      'copy-1',
    );
    assert.equal(
      fs.readFileSync(path.join(dir, 'notes (2).txt'), 'utf8'),
      'copy-2',
    );

    // Exhausting maxRenameAttempts throws EEXIST
    await assert.rejects(
      () =>
        openOutputFileStream(notesPath, false, {
          rename: true,
          maxRenameAttempts: 2,
        }),
      (err) =>
        err && err.code === 'EEXIST' && /2 rename attempts/.test(err.message),
    );
  });

  it('assigns unique atomic wx filenames under concurrent downloads colliding on the same path', async () => {
    const dir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'rename-concurrent-'));
    const destPath = path.join(dir, 'photo.jpg');
    fs.writeFileSync(destPath, 'pre-existing');

    const count = 8;
    const downloads = Array.from({ length: count }, (_, idx) =>
      downloadUrlToFile({
        url: `http://127.0.0.1:5050/api/files/photo.jpg?n=${idx}`,
        destPath,
        rename: true,
        fetchImpl: async () => createFakeResponse(200, `payload-${idx}`),
      }),
    );

    const results = await Promise.all(downloads);
    const localPaths = results.map((r) => r.path);
    const uniquePaths = new Set(localPaths);
    assert.equal(uniquePaths.size, count);
    assert.equal(fs.readFileSync(destPath, 'utf8'), 'pre-existing');

    for (let i = 1; i <= count; i += 1) {
      assert.ok(uniquePaths.has(path.join(dir, `photo (${i}).jpg`)));
    }

    const payloads = results.map((r) => fs.readFileSync(r.path, 'utf8')).sort();
    assert.deepEqual(
      payloads,
      Array.from({ length: count }, (_, idx) => `payload-${idx}`).sort(),
    );
  });

  it('cleans up only the renamed file on mid-stream error, leaving original file untouched', async () => {
    const dir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'rename-cleanup-'));
    const destPath = path.join(dir, 'doc.txt');
    fs.writeFileSync(destPath, 'keep-me');

    await assert.rejects(
      () =>
        downloadUrlToFile({
          url: 'http://127.0.0.1:5050/api/files/doc.txt',
          destPath,
          rename: true,
          fetchImpl: async () => ({
            ok: true,
            status: 200,
            headers: { get: () => null },
            body: {
              async *[Symbol.asyncIterator]() {
                yield Buffer.from('partial');
                throw new Error('simulated network drop');
              },
            },
          }),
        }),
      /simulated network drop/,
    );

    assert.equal(fs.readFileSync(destPath, 'utf8'), 'keep-me');
    assert.equal(fs.existsSync(path.join(dir, 'doc (1).txt')), false);
  });

  it('renames colliding entries during streaming ZIP extraction and reports actual localPath', async () => {
    const dir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'rename-zip-'));
    fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'hello.txt'), 'old-root');
    fs.writeFileSync(path.join(dir, 'sub', 'nested.txt'), 'old-nested');

    const zipBuf = await buildZipBuffer([
      { name: 'hello.txt', content: 'new-root' },
      { name: 'sub/nested.txt', content: 'new-nested' },
      { name: 'fresh.txt', content: 'fresh-content' },
    ]);

    const extracted = await extractZipStream({
      stream: (async function* () {
        yield zipBuf.subarray(0, 32);
        yield zipBuf.subarray(32);
      })(),
      outDir: dir,
      overwrite: false,
      rename: true,
      ensureDir: (d) => fs.promises.mkdir(d, { recursive: true }),
      normalizeSafeRelativePath,
      resolveSafeOutputPath,
    });

    assert.equal(extracted.length, 3);
    assert.equal(extracted[0].localPath, path.join(dir, 'hello (1).txt'));
    assert.equal(
      extracted[1].localPath,
      path.join(dir, 'sub', 'nested (1).txt'),
    );
    assert.equal(extracted[2].localPath, path.join(dir, 'fresh.txt'));

    assert.equal(
      fs.readFileSync(path.join(dir, 'hello.txt'), 'utf8'),
      'old-root',
    );
    assert.equal(
      fs.readFileSync(path.join(dir, 'hello (1).txt'), 'utf8'),
      'new-root',
    );
    assert.equal(
      fs.readFileSync(path.join(dir, 'sub', 'nested.txt'), 'utf8'),
      'old-nested',
    );
    assert.equal(
      fs.readFileSync(path.join(dir, 'sub', 'nested (1).txt'), 'utf8'),
      'new-nested',
    );
    assert.equal(
      fs.readFileSync(path.join(dir, 'fresh.txt'), 'utf8'),
      'fresh-content',
    );
  });
});

describe('CLI watch unit tests (backoff, files_uploaded dispatch, fatal errors)', () => {
  it('computes bounded exponential reconnect delays and extracts uploaded file paths', () => {
    assert.equal(
      computeReconnectDelayMs(0, { initialDelayMs: 500, maxDelayMs: 4000 }),
      500,
    );
    assert.equal(
      computeReconnectDelayMs(1, { initialDelayMs: 500, maxDelayMs: 4000 }),
      1000,
    );
    assert.equal(
      computeReconnectDelayMs(2, { initialDelayMs: 500, maxDelayMs: 4000 }),
      2000,
    );
    assert.equal(
      computeReconnectDelayMs(3, { initialDelayMs: 500, maxDelayMs: 4000 }),
      4000,
    );
    assert.equal(
      computeReconnectDelayMs(10, { initialDelayMs: 500, maxDelayMs: 4000 }),
      4000,
    );

    assert.deepEqual(
      extractUploadedFilePaths([
        { name: 'a.txt' },
        { name: 'b.txt', relativePath: 'dir/b.txt' },
        'c.txt',
        null,
        {},
      ]),
      ['a.txt', 'dir/b.txt', 'c.txt'],
    );
  });

  it('reconnects with exponential backoff on transient disconnects, resets after init, and dispatches files_uploaded', async () => {
    const outDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'watch-unit-'));
    fs.writeFileSync(path.join(outDir, 'notes.txt'), 'existing-local');

    const sockets = [];
    class FakeWebSocket extends EventEmitter {
      constructor(url) {
        super();
        this.url = url;
        this.readyState = 1;
        this.closedWith = null;
        sockets.push(this);
      }
      close(code, reason) {
        this.readyState = 3;
        this.closedWith = { code, reason };
      }
      terminate() {
        this.readyState = 3;
      }
    }

    const scheduledDelays = [];
    const receivedEvents = [];
    const errorEvents = [];
    const connectedEvents = [];
    const controller = new AbortController();

    const watchPromise = watchFiles({
      baseUrl: 'http://127.0.0.1:5050',
      outDir,
      rename: true,
      pin: '4242',
      WebSocketImpl: FakeWebSocket,
      signal: controller.signal,
      initialReconnectDelayMs: 25,
      maxReconnectDelayMs: 100,
      fetchImpl: async (url) => {
        if (url.endsWith('/api/files/notes.txt')) {
          return createFakeResponse(200, 'incoming-notes');
        }
        if (url.endsWith('/api/files/folder/report.csv')) {
          return createFakeResponse(200, 'col1,col2\n1,2\n');
        }
        return createFakeResponse(404, { error: 'Not found' });
      },
      onConnected: (evt) => connectedEvents.push(evt),
      onFileReceived: (evt) => receivedEvents.push(evt),
      onFileError: (evt) => errorEvents.push(evt),
      onReconnecting: (evt) => scheduledDelays.push(evt.delayMs),
    });

    // Connection 1 connects, receives init, then drops unexpectedly
    await waitForCondition(() => sockets.length === 1);
    assert.match(sockets[0].url, /^ws:\/\/127\.0\.0\.1:5050\/ws\?/);
    assert.match(sockets[0].url, /pin=4242/);

    sockets[0].emit(
      'message',
      JSON.stringify({ type: 'init', clientId: 'cli-1', devices: [] }),
    );
    await waitForCondition(() => connectedEvents.length === 1);
    assert.equal(connectedEvents[0].reconnected, false);

    // Drop connection 1 -> backoff 25ms
    sockets[0].emit('close', { code: 1006, reason: '' });
    await waitForCondition(() => sockets.length === 2);

    // Drop connection 2 before init -> backoff 50ms
    sockets[1].emit('error', { message: 'ECONNREFUSED' });
    sockets[1].emit('close', { code: 1006, reason: '' });
    await waitForCondition(() => sockets.length === 3);

    assert.deepEqual(scheduledDelays, [25, 50]);

    // Connection 3 succeeds with init -> resets backoff
    sockets[2].emit(
      'message',
      JSON.stringify({ type: 'init', clientId: 'cli-2', devices: [] }),
    );
    await waitForCondition(() => connectedEvents.length === 2);
    assert.equal(connectedEvents[1].reconnected, true);

    // Self-upload batch must be ignored
    sockets[2].emit(
      'message',
      JSON.stringify({
        type: 'files_uploaded',
        isSelfUpload: true,
        sender: 'Self',
        files: [{ name: 'notes.txt', relativePath: 'notes.txt' }],
      }),
    );

    // Remote upload batch with valid files + unsafe traversal entry
    sockets[2].emit(
      'message',
      JSON.stringify({
        type: 'files_uploaded',
        isSelfUpload: false,
        sender: 'Pixel',
        senderDeviceId: 'dev-pixel',
        files: [
          { name: 'notes.txt', relativePath: 'notes.txt' },
          { name: 'report.csv', relativePath: 'folder/report.csv' },
          { name: 'evil.txt', relativePath: '../evil.txt' },
        ],
      }),
    );

    await waitForCondition(
      () => receivedEvents.length === 2 && errorEvents.length === 1,
    );

    const byRemote = new Map(receivedEvents.map((e) => [e.remotePath, e]));
    assert.equal(
      byRemote.get('notes.txt').localPath,
      path.join(outDir, 'notes (1).txt'),
    );
    assert.equal(byRemote.get('notes.txt').renamed, true);
    assert.equal(byRemote.get('notes.txt').sender, 'Pixel');
    assert.equal(
      byRemote.get('folder/report.csv').localPath,
      path.join(outDir, 'folder', 'report.csv'),
    );
    assert.equal(byRemote.get('folder/report.csv').renamed, false);

    assert.equal(
      fs.readFileSync(path.join(outDir, 'notes.txt'), 'utf8'),
      'existing-local',
    );
    assert.equal(
      fs.readFileSync(path.join(outDir, 'notes (1).txt'), 'utf8'),
      'incoming-notes',
    );
    assert.equal(
      fs.readFileSync(path.join(outDir, 'folder', 'report.csv'), 'utf8'),
      'col1,col2\n1,2\n',
    );
    assert.match(errorEvents[0].error.message, /Unsafe path traversal/);

    // Abort closes socket cleanly and resolves
    controller.abort();
    const summary = await watchPromise;
    assert.equal(summary.stopped, true);
    assert.equal(summary.downloadsCompleted, 2);
    assert.deepEqual(sockets[2].closedWith, {
      code: 1000,
      reason: 'Watch stopped',
    });
  });

  it('rejects immediately on fatal auth_required and room_full frames without reconnecting', async () => {
    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise((resolve) => wss.once('listening', resolve));
    const port = wss.address().port;
    let mode = 'auth_required';

    wss.on('connection', (ws) => {
      if (mode === 'auth_required') {
        ws.send(JSON.stringify({ type: 'auth_required' }));
      } else {
        ws.send(
          JSON.stringify({
            type: 'room_full',
            currentCount: 10,
            maxParticipants: 10,
          }),
        );
      }
    });

    try {
      await assert.rejects(
        () =>
          watchFiles({
            baseUrl: `http://127.0.0.1:${port}`,
            outDir: TEST_ROOT_DIR,
            WebSocketImpl: WsPackageWebSocket,
          }),
        /Office Security PIN is required/,
      );

      mode = 'room_full';
      await assert.rejects(
        () =>
          watchFiles({
            baseUrl: `http://127.0.0.1:${port}`,
            outDir: TEST_ROOT_DIR,
            WebSocketImpl: WsPackageWebSocket,
          }),
        /Room is full/,
      );
    } finally {
      for (const client of wss.clients) {
        client.terminate();
      }
      await new Promise((resolve) => wss.close(resolve));
    }
  });
});

describe('End-to-end CLI --rename and watch against live AirBridge server', () => {
  it('supports get --rename, get --all --rename (streaming ZIP), and watch --rename (text & NDJSON) + SIGINT/SIGTERM exit 0', async () => {
    const uploadsDir = process.env.AIRBRIDGE_UPLOADS_DIR;
    fs.mkdirSync(path.join(uploadsDir, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(uploadsDir, 'notes.txt'), 'server-notes-v1');
    fs.writeFileSync(path.join(uploadsDir, 'docs', 'guide.md'), '# Guide\n');

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // 1. airbridge get --rename <file> keeps original untouched and saves notes (1).txt
      const getOutDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'e2e-get-'));
      fs.writeFileSync(path.join(getOutDir, 'notes.txt'), 'local-original');

      const getOut = createCaptureStream();
      const getErr = createCaptureStream();
      const getCode = await runCli(
        [
          'get',
          '--rename',
          '--no-autostart',
          '--no-progress',
          '--url',
          baseUrl,
          '--out',
          getOutDir,
          'notes.txt',
        ],
        { stdout: getOut, stderr: getErr },
      );
      assert.equal(getCode, 0, getErr.getText());
      assert.equal(
        fs.readFileSync(path.join(getOutDir, 'notes.txt'), 'utf8'),
        'local-original',
      );
      assert.equal(
        fs.readFileSync(path.join(getOutDir, 'notes (1).txt'), 'utf8'),
        'server-notes-v1',
      );
      assert.match(getOut.getText(), /notes\.txt -> notes \(1\)\.txt/);

      // 2. airbridge get --all --rename with streaming ZIP extraction enabled
      const allOutDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'e2e-all-'));
      fs.mkdirSync(path.join(allOutDir, 'docs'), { recursive: true });
      fs.writeFileSync(path.join(allOutDir, 'notes.txt'), 'keep-root');
      fs.writeFileSync(path.join(allOutDir, 'docs', 'guide.md'), 'keep-guide');

      const allOut = createCaptureStream();
      const allErr = createCaptureStream();
      const allCode = await runCli(
        [
          'get',
          '--all',
          '--rename',
          '--json',
          '--no-autostart',
          '--url',
          baseUrl,
          '--out',
          allOutDir,
        ],
        { stdout: allOut, stderr: allErr },
      );
      assert.equal(allCode, 0, allErr.getText());
      const allJson = JSON.parse(allOut.getText());
      const localSet = new Set(allJson.files.map((f) => f.localPath));
      assert.ok(localSet.has(path.join(allOutDir, 'notes (1).txt')));
      assert.ok(localSet.has(path.join(allOutDir, 'docs', 'guide (1).md')));
      assert.equal(
        fs.readFileSync(path.join(allOutDir, 'notes.txt'), 'utf8'),
        'keep-root',
      );
      assert.equal(
        fs.readFileSync(path.join(allOutDir, 'notes (1).txt'), 'utf8'),
        'server-notes-v1',
      );
      assert.equal(
        fs.readFileSync(path.join(allOutDir, 'docs', 'guide.md'), 'utf8'),
        'keep-guide',
      );
      assert.equal(
        fs.readFileSync(path.join(allOutDir, 'docs', 'guide (1).md'), 'utf8'),
        '# Guide\n',
      );

      // 3. airbridge watch --rename --out <dir> receiving real HTTP upload via /ws
      const watchDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'e2e-watch-'));
      fs.writeFileSync(path.join(watchDir, 'drop.txt'), 'pre-existing-drop');

      const watchOut = createCaptureStream();
      const watchErr = createCaptureStream();
      const watchController = new AbortController();
      const watchPromise = runCli(
        [
          'watch',
          '--rename',
          '--no-autostart',
          '--url',
          baseUrl,
          '--out',
          watchDir,
        ],
        {
          stdout: watchOut,
          stderr: watchErr,
          signal: watchController.signal,
          WebSocketImpl: WsPackageWebSocket,
        },
      );

      await waitForCondition(() =>
        watchOut.getText().includes(`Watching ${baseUrl}`),
      );

      // Upload a file via server HTTP /api/upload so server broadcasts files_uploaded on /ws
      const form = new FormData();
      form.append(
        'files',
        new Blob(['hello-from-phone'], { type: 'text/plain' }),
        'drop.txt',
      );
      form.append('sender', 'Phone');
      const uploadRes = await fetch(`${baseUrl}/api/upload`, {
        method: 'POST',
        body: form,
      });
      assert.equal(uploadRes.status, 200);

      await waitForCondition(() =>
        fs.existsSync(path.join(watchDir, 'drop (1).txt')),
      );
      assert.equal(
        fs.readFileSync(path.join(watchDir, 'drop.txt'), 'utf8'),
        'pre-existing-drop',
      );
      assert.equal(
        fs.readFileSync(path.join(watchDir, 'drop (1).txt'), 'utf8'),
        'hello-from-phone',
      );
      await waitForCondition(() =>
        watchOut.getText().includes('drop.txt -> drop (1).txt'),
      );

      watchController.abort();
      const watchCode = await watchPromise;
      assert.equal(watchCode, 0, watchErr.getText());

      // 4. airbridge watch --json emits NDJSON and child process exits 0 on SIGINT and SIGTERM
      for (const sig of ['SIGINT', 'SIGTERM']) {
        const procOutDir = fs.mkdtempSync(
          path.join(TEST_ROOT_DIR, `e2e-sig-${sig}-`),
        );
        const cliScript = path.resolve(__dirname, '../airbridge.js');
        const child = spawn(
          process.execPath,
          [
            cliScript,
            'watch',
            '--rename',
            '--json',
            '--no-autostart',
            '--url',
            baseUrl,
            '--out',
            procOutDir,
          ],
          { stdio: ['ignore', 'pipe', 'pipe'] },
        );

        let stdoutText = '';
        let stderrText = '';
        child.stdout.on('data', (chunk) => {
          stdoutText += chunk.toString('utf8');
        });
        child.stderr.on('data', (chunk) => {
          stderrText += chunk.toString('utf8');
        });

        await waitForCondition(() => stdoutText.includes('"type":"connected"'));
        const connectedLine = JSON.parse(stdoutText.trim().split('\n')[0]);
        assert.equal(connectedLine.type, 'connected');
        assert.equal(connectedLine.baseUrl, baseUrl);

        child.kill(sig);
        const exitResult = await new Promise((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error(`Child did not exit after ${sig}`)),
            5000,
          );
          child.once('exit', (code, signal) => {
            clearTimeout(timer);
            resolve({ code, signal });
          });
        });

        assert.equal(
          exitResult.code,
          0,
          `Expected exit 0 on ${sig}, got code=${exitResult.code} signal=${exitResult.signal} stderr=${stderrText}`,
        );
      }
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('CLI watch E2EE decryption, --keep-encrypted, --throttle, and mid-download abort', () => {
  class ScriptedWebSocket extends EventEmitter {
    constructor(url, registry) {
      super();
      this.url = url;
      this.readyState = 1;
      this.closedWith = null;
      registry.push(this);
    }
    close(code, reason) {
      this.readyState = 3;
      this.closedWith = { code, reason };
    }
    terminate() {
      this.readyState = 3;
    }
  }

  const readyProbe = async () => ({
    status: 'ready',
    info: { hostname: 'test-host' },
  });

  function createWebSocketFactory() {
    const sockets = [];
    class BoundWebSocket extends ScriptedWebSocket {
      constructor(url) {
        super(url, sockets);
      }
    }
    return { sockets, WebSocketImpl: BoundWebSocket };
  }

  it('decrypts incoming .abenc files with --passphrase-env, --passphrase-file, and --passphrase/--decrypt and formats text & JSON output', async () => {
    const passphrase = 'correct-horse-battery-staple';
    const secretPayload = await encryptAbenc1Payload(
      'top-secret-watch-content',
      'secret.txt',
      'text/plain',
      passphrase,
    );
    const forcedPayload = await encryptAbenc1Payload(
      'forced-decrypt-content',
      'opaque.txt',
      'text/plain',
      passphrase,
    );

    // 1. --passphrase-env with text output showing ", decrypted"
    {
      const outDir = fs.mkdtempSync(
        path.join(TEST_ROOT_DIR, 'watch-e2ee-env-'),
      );
      const { sockets, WebSocketImpl } = createWebSocketFactory();
      const stdout = createCaptureStream();
      const stderr = createCaptureStream();
      const controller = new AbortController();

      const cliPromise = runCli(
        [
          'watch',
          '--no-autostart',
          '--url',
          'http://127.0.0.1:5050',
          '--out',
          outDir,
          '--passphrase-env',
          'AIRBRIDGE_WATCH_PASS',
        ],
        {
          stdout,
          stderr,
          env: { AIRBRIDGE_WATCH_PASS: passphrase },
          signal: controller.signal,
          probeImpl: readyProbe,
          WebSocketImpl,
          fetchImpl: async (url) => {
            if (url.endsWith('/api/files/secret.txt.abenc')) {
              return createFakeResponse(200, secretPayload.encryptedBytes);
            }
            return createFakeResponse(404, { error: 'Not found' });
          },
        },
      );

      await waitForCondition(() => sockets.length === 1);
      sockets[0].emit(
        'message',
        JSON.stringify({ type: 'init', clientId: 'cli-e2ee-1' }),
      );
      await waitForCondition(() => stdout.getText().includes('Watching '));

      sockets[0].emit(
        'message',
        JSON.stringify({
          type: 'files_uploaded',
          isSelfUpload: false,
          sender: 'Phone',
          senderDeviceId: 'dev-1',
          files: [
            { name: 'secret.txt.abenc', relativePath: 'secret.txt.abenc' },
          ],
        }),
      );

      await waitForCondition(() =>
        fs.existsSync(path.join(outDir, 'secret.txt')),
      );
      assert.equal(
        fs.readFileSync(path.join(outDir, 'secret.txt'), 'utf8'),
        'top-secret-watch-content',
      );
      assert.deepEqual(fs.readdirSync(outDir), ['secret.txt']);
      await waitForCondition(() =>
        stdout.getText().includes(', decrypted) from Phone'),
      );
      assert.match(
        stdout.getText(),
        /Received secret\.txt \(24 B, decrypted\) from Phone/,
      );

      controller.abort();
      const code = await cliPromise;
      assert.equal(code, 0, stderr.getText());
      assert.equal(stderr.getText(), '');
    }

    // 2. --passphrase-file with --json output showing decrypted: true
    {
      const outDir = fs.mkdtempSync(
        path.join(TEST_ROOT_DIR, 'watch-e2ee-file-'),
      );
      const passFile = path.join(TEST_ROOT_DIR, 'watch-pass.txt');
      fs.writeFileSync(passFile, `${passphrase}\n`, 'utf8');
      const { sockets, WebSocketImpl } = createWebSocketFactory();
      const stdout = createCaptureStream();
      const stderr = createCaptureStream();
      const controller = new AbortController();

      const cliPromise = runCli(
        [
          'watch',
          '--json',
          '--no-autostart',
          '--url',
          'http://127.0.0.1:5050',
          '--out',
          outDir,
          '--passphrase-file',
          passFile,
        ],
        {
          stdout,
          stderr,
          signal: controller.signal,
          probeImpl: readyProbe,
          WebSocketImpl,
          fetchImpl: async (url) => {
            if (url.endsWith('/api/files/secret.txt.abenc')) {
              return createFakeResponse(200, secretPayload.encryptedBytes);
            }
            return createFakeResponse(404, { error: 'Not found' });
          },
        },
      );

      await waitForCondition(() => sockets.length === 1);
      sockets[0].emit(
        'message',
        JSON.stringify({ type: 'init', clientId: 'cli-e2ee-2' }),
      );
      await waitForCondition(() => stdout.getText().includes('"connected"'));

      sockets[0].emit(
        'message',
        JSON.stringify({
          type: 'files_uploaded',
          isSelfUpload: false,
          sender: 'Tablet',
          senderDeviceId: 'dev-2',
          files: [
            { name: 'secret.txt.abenc', relativePath: 'secret.txt.abenc' },
          ],
        }),
      );

      await waitForCondition(() =>
        stdout.getText().includes('"file_received"'),
      );
      const events = stdout
        .getText()
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      const fileEvent = events.find((e) => e.type === 'file_received');
      assert.ok(fileEvent);
      assert.equal(fileEvent.remotePath, 'secret.txt');
      assert.equal(fileEvent.localPath, path.join(outDir, 'secret.txt'));
      assert.equal(fileEvent.decrypted, true);
      assert.equal(fileEvent.renamed, false);
      assert.equal(fileEvent.sender, 'Tablet');
      assert.equal(
        fs.readFileSync(path.join(outDir, 'secret.txt'), 'utf8'),
        'top-secret-watch-content',
      );

      controller.abort();
      const code = await cliPromise;
      assert.equal(code, 0, stderr.getText());
    }

    // 3. --decrypt + --passphrase forces decryption even without .abenc extension
    {
      const outDir = fs.mkdtempSync(
        path.join(TEST_ROOT_DIR, 'watch-e2ee-force-'),
      );
      const { sockets, WebSocketImpl } = createWebSocketFactory();
      const received = [];
      const controller = new AbortController();

      const watchPromise = watchFiles({
        baseUrl: 'http://127.0.0.1:5050',
        outDir,
        decrypt: true,
        passphrase,
        WebSocketImpl,
        signal: controller.signal,
        fetchImpl: async (url) => {
          if (url.endsWith('/api/files/opaque.bin')) {
            return createFakeResponse(200, forcedPayload.encryptedBytes);
          }
          return createFakeResponse(404, { error: 'Not found' });
        },
        onFileReceived: (evt) => received.push(evt),
      });

      await waitForCondition(() => sockets.length === 1);
      sockets[0].emit(
        'message',
        JSON.stringify({ type: 'init', clientId: 'cli-e2ee-3' }),
      );
      sockets[0].emit(
        'message',
        JSON.stringify({
          type: 'files_uploaded',
          isSelfUpload: false,
          files: [{ name: 'opaque.bin', relativePath: 'opaque.bin' }],
        }),
      );

      await waitForCondition(() => received.length === 1);
      assert.equal(received[0].decrypted, true);
      assert.equal(received[0].remotePath, 'opaque.txt');
      assert.equal(
        fs.readFileSync(path.join(outDir, 'opaque.txt'), 'utf8'),
        'forced-decrypt-content',
      );

      controller.abort();
      await watchPromise;
    }
  });

  it('skips passphrase resolution with --keep-encrypted and stores raw .abenc files', async () => {
    const outDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'watch-keep-enc-'));
    const encrypted = await encryptAbenc1Payload(
      'vault-secret',
      'vault.txt',
      'text/plain',
      'unused-passphrase',
    );
    const { sockets, WebSocketImpl } = createWebSocketFactory();
    const stdout = createCaptureStream();
    const stderr = createCaptureStream();
    const controller = new AbortController();
    let promptCalls = 0;

    const cliPromise = runCli(
      [
        'watch',
        '--keep-encrypted',
        '--no-autostart',
        '--url',
        'http://127.0.0.1:5050',
        '--out',
        outDir,
        '--passphrase-env',
        'UNSET_ENV_SHOULD_BE_IGNORED',
      ],
      {
        stdout,
        stderr,
        env: {},
        signal: controller.signal,
        probeImpl: readyProbe,
        WebSocketImpl,
        promptPassphrase: async () => {
          promptCalls += 1;
          return 'should-not-prompt';
        },
        fetchImpl: async (url) => {
          if (url.endsWith('/api/files/vault.txt.abenc')) {
            return createFakeResponse(200, encrypted.encryptedBytes);
          }
          return createFakeResponse(404, { error: 'Not found' });
        },
      },
    );

    await waitForCondition(() => sockets.length === 1);
    sockets[0].emit(
      'message',
      JSON.stringify({ type: 'init', clientId: 'cli-keep-enc' }),
    );
    await waitForCondition(() => stdout.getText().includes('Watching '));

    sockets[0].emit(
      'message',
      JSON.stringify({
        type: 'files_uploaded',
        isSelfUpload: false,
        files: [{ name: 'vault.txt.abenc', relativePath: 'vault.txt.abenc' }],
      }),
    );

    const savedPath = path.join(outDir, 'vault.txt.abenc');
    await waitForCondition(() => fs.existsSync(savedPath));
    assert.deepEqual(fs.readFileSync(savedPath), encrypted.encryptedBytes);
    assert.equal(promptCalls, 0);
    assert.doesNotMatch(stdout.getText(), /, decrypted/);

    controller.abort();
    const code = await cliPromise;
    assert.equal(code, 0, stderr.getText());
  });

  it('validates --passphrase-env and --passphrase-file eagerly on watch startup and keeps watcher alive on per-file decryption errors', async () => {
    const { sockets, WebSocketImpl } = createWebSocketFactory();

    // Missing --passphrase-env fails before opening WebSocket
    await assert.rejects(
      () =>
        watchFiles({
          baseUrl: 'http://127.0.0.1:5050',
          outDir: TEST_ROOT_DIR,
          passphraseEnv: 'MISSING_WATCH_PASS_ENV',
          env: {},
          WebSocketImpl,
        }),
      /MISSING_WATCH_PASS_ENV/,
    );
    assert.equal(sockets.length, 0);

    // Missing --passphrase-file fails before opening WebSocket
    await assert.rejects(
      () =>
        watchFiles({
          baseUrl: 'http://127.0.0.1:5050',
          outDir: TEST_ROOT_DIR,
          passphraseFile: path.join(TEST_ROOT_DIR, 'does-not-exist.pass'),
          WebSocketImpl,
        }),
      /Failed to read passphrase file/,
    );
    assert.equal(sockets.length, 0);

    // Per-file decryption error (wrong passphrase) + non-interactive missing passphrase keep watcher alive
    const outDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'watch-e2ee-err-'));
    const encrypted = await encryptAbenc1Payload(
      'secret-body',
      'bad.txt',
      'text/plain',
      'right-passphrase',
    );
    const received = [];
    const errors = [];
    const controller = new AbortController();

    const watchPromise = watchFiles({
      baseUrl: 'http://127.0.0.1:5050',
      outDir,
      passphrase: 'wrong-passphrase',
      WebSocketImpl,
      signal: controller.signal,
      fetchImpl: async (url) => {
        if (url.endsWith('/api/files/bad.txt.abenc')) {
          return createFakeResponse(200, encrypted.encryptedBytes);
        }
        if (url.endsWith('/api/files/plain.txt')) {
          return createFakeResponse(200, 'still-alive');
        }
        return createFakeResponse(404, { error: 'Not found' });
      },
      onFileReceived: (evt) => received.push(evt),
      onFileError: (evt) => errors.push(evt),
    });

    await waitForCondition(() => sockets.length === 1);
    sockets[0].emit(
      'message',
      JSON.stringify({ type: 'init', clientId: 'cli-err-1' }),
    );
    sockets[0].emit(
      'message',
      JSON.stringify({
        type: 'files_uploaded',
        isSelfUpload: false,
        files: [{ name: 'bad.txt.abenc', relativePath: 'bad.txt.abenc' }],
      }),
    );

    await waitForCondition(() => errors.length === 1);
    assert.equal(errors[0].remotePath, 'bad.txt.abenc');
    // No orphaned .enc or .dec temp files
    assert.deepEqual(fs.readdirSync(outDir), []);

    // Subsequent plain upload still succeeds on the same watch session
    sockets[0].emit(
      'message',
      JSON.stringify({
        type: 'files_uploaded',
        isSelfUpload: false,
        files: [{ name: 'plain.txt', relativePath: 'plain.txt' }],
      }),
    );
    await waitForCondition(() => received.length === 1);
    assert.equal(
      fs.readFileSync(path.join(outDir, 'plain.txt'), 'utf8'),
      'still-alive',
    );

    controller.abort();
    await watchPromise;

    // Non-interactive without passphrase flag reports clear e2ee error per file without crashing watcher
    const outDir2 = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'watch-non-interactive-'),
    );
    const { sockets: sockets2, WebSocketImpl: Ws2 } = createWebSocketFactory();
    const errors2 = [];
    const received2 = [];
    const controller2 = new AbortController();
    const nonTtyStdin = Object.assign(new EventEmitter(), { isTTY: false });

    const watchPromise2 = watchFiles({
      baseUrl: 'http://127.0.0.1:5050',
      outDir: outDir2,
      stdin: nonTtyStdin,
      stderr: createCaptureStream(),
      WebSocketImpl: Ws2,
      signal: controller2.signal,
      fetchImpl: async (url) => {
        if (url.endsWith('/api/files/bad.txt.abenc')) {
          return createFakeResponse(200, encrypted.encryptedBytes);
        }
        if (url.endsWith('/api/files/ok.txt')) {
          return createFakeResponse(200, 'ok-after-err');
        }
        return createFakeResponse(404, { error: 'Not found' });
      },
      onFileReceived: (evt) => received2.push(evt),
      onFileError: (evt) => errors2.push(evt),
    });

    await waitForCondition(() => sockets2.length === 1);
    sockets2[0].emit(
      'message',
      JSON.stringify({ type: 'init', clientId: 'cli-ni-1' }),
    );
    sockets2[0].emit(
      'message',
      JSON.stringify({
        type: 'files_uploaded',
        isSelfUpload: false,
        files: [{ name: 'bad.txt.abenc', relativePath: 'bad.txt.abenc' }],
      }),
    );
    await waitForCondition(() => errors2.length === 1);
    assert.match(
      errors2[0].error.message,
      /Passphrase required to decrypt \.abenc file in non-interactive mode/,
    );
    assert.deepEqual(fs.readdirSync(outDir2), []);

    sockets2[0].emit(
      'message',
      JSON.stringify({
        type: 'files_uploaded',
        isSelfUpload: false,
        files: [{ name: 'ok.txt', relativePath: 'ok.txt' }],
      }),
    );
    await waitForCondition(() => received2.length === 1);
    assert.equal(
      fs.readFileSync(path.join(outDir2, 'ok.txt'), 'utf8'),
      'ok-after-err',
    );

    controller2.abort();
    await watchPromise2;
  });

  it('enforces a single shared --throttle cap across concurrent watch downloads', async () => {
    const outDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'watch-throttle-'));
    const { sockets, WebSocketImpl } = createWebSocketFactory();
    const received = [];
    const controller = new AbortController();

    // Two 48 KB files concurrently at 128 KB/s => ~96 KB total, burst is ~32 KB,
    // remaining ~64 KB at 128 KB/s should take >= 250ms under a shared limiter.
    const chunkA = Buffer.alloc(48 * 1024, 0x61);
    const chunkB = Buffer.alloc(48 * 1024, 0x62);
    const throttleBytesPerSec = 128 * 1024;

    const watchPromise = watchFiles({
      baseUrl: 'http://127.0.0.1:5050',
      outDir,
      concurrency: 2,
      throttleBytesPerSec,
      WebSocketImpl,
      signal: controller.signal,
      fetchImpl: async (url) => {
        if (url.endsWith('/api/files/a.bin')) {
          return createFakeResponse(200, chunkA);
        }
        if (url.endsWith('/api/files/b.bin')) {
          return createFakeResponse(200, chunkB);
        }
        return createFakeResponse(404, { error: 'Not found' });
      },
      onFileReceived: (evt) => received.push(evt),
    });

    await waitForCondition(() => sockets.length === 1);
    sockets[0].emit(
      'message',
      JSON.stringify({ type: 'init', clientId: 'cli-throttle' }),
    );

    const startedAt = performance.now();
    sockets[0].emit(
      'message',
      JSON.stringify({
        type: 'files_uploaded',
        isSelfUpload: false,
        files: [
          { name: 'a.bin', relativePath: 'a.bin' },
          { name: 'b.bin', relativePath: 'b.bin' },
        ],
      }),
    );

    await waitForCondition(() => received.length === 2, 5000);
    const elapsedMs = performance.now() - startedAt;
    assert.ok(
      elapsedMs >= 200,
      `Expected shared --throttle to pace concurrent watch downloads (>=200ms), got ${Math.round(elapsedMs)}ms`,
    );
    assert.equal(fs.statSync(path.join(outDir, 'a.bin')).size, chunkA.length);
    assert.equal(fs.statSync(path.join(outDir, 'b.bin')).size, chunkB.length);

    controller.abort();
    await watchPromise;
  });

  it('aborts in-flight downloads immediately on signal abort, cleans up partial files, and emits no spurious error', async () => {
    const outDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'watch-abort-'));
    const { sockets, WebSocketImpl } = createWebSocketFactory();
    const stdout = createCaptureStream();
    const stderr = createCaptureStream();
    const controller = new AbortController();
    let fetchStarted = false;
    let fetchAborted = false;

    const cliPromise = runCli(
      [
        'watch',
        '--no-autostart',
        '--url',
        'http://127.0.0.1:5050',
        '--out',
        outDir,
      ],
      {
        stdout,
        stderr,
        signal: controller.signal,
        probeImpl: readyProbe,
        WebSocketImpl,
        fetchImpl: async (_url, init) => {
          fetchStarted = true;
          const reqSignal = init && init.signal;
          assert.ok(reqSignal, 'Expected AbortSignal to be passed to fetch');
          return {
            ok: true,
            status: 200,
            headers: { get: () => null },
            body: {
              async *[Symbol.asyncIterator]() {
                yield Buffer.from('partial-data-before-abort');
                await new Promise((_resolve, reject) => {
                  const onAbort = () => {
                    fetchAborted = true;
                    const err = new Error('The operation was aborted.');
                    err.name = 'AbortError';
                    err.code = 'ABORT_ERR';
                    reject(err);
                  };
                  if (reqSignal.aborted) {
                    onAbort();
                  } else {
                    reqSignal.addEventListener('abort', onAbort, {
                      once: true,
                    });
                  }
                });
              },
            },
          };
        },
      },
    );

    await waitForCondition(() => sockets.length === 1);
    sockets[0].emit(
      'message',
      JSON.stringify({ type: 'init', clientId: 'cli-abort' }),
    );
    await waitForCondition(() => stdout.getText().includes('Watching '));

    sockets[0].emit(
      'message',
      JSON.stringify({
        type: 'files_uploaded',
        isSelfUpload: false,
        files: [{ name: 'huge.bin', relativePath: 'huge.bin' }],
      }),
    );

    await waitForCondition(() => fetchStarted);
    // Give the first chunk a brief moment to be written so cleanup is exercised
    await new Promise((r) => setTimeout(r, 30));

    const abortStart = performance.now();
    controller.abort();
    const code = await cliPromise;
    const abortElapsedMs = performance.now() - abortStart;

    assert.equal(code, 0, stderr.getText());
    assert.equal(fetchAborted, true);
    assert.ok(
      abortElapsedMs < 1000,
      `Expected prompt abort resolution (<1000ms), took ${Math.round(abortElapsedMs)}ms`,
    );
    assert.equal(
      stderr.getText(),
      '',
      `Expected no spurious error on abort, got: ${stderr.getText()}`,
    );
    assert.deepEqual(
      fs.readdirSync(outDir),
      [],
      'Expected partial file to be cleaned up on abort',
    );
  });
});
