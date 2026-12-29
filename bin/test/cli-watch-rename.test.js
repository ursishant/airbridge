'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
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
  computeReconnectDelayMs,
  extractUploadedFiles,
  extractUploadedFilePaths,
  formatReceivePrompt,
  watchFiles,
} = require('../lib/watch');
const { PassThrough } = require('node:stream');
const { encryptBufferAesGcm } = require('../lib/e2ee');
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

  it('rejects --throttle with watch/receive and clarifies help text', async () => {
    const rejectedCases = [
      {
        args: ['watch', '--throttle', '500k'],
        pattern: /Cannot use --throttle with "watch".*airbridge get/s,
      },
      {
        args: ['watch', '--throttle=0'],
        pattern: /Cannot use --throttle with "watch".*airbridge get/s,
      },
      {
        args: ['receive', '--throttle', '1m'],
        pattern: /Cannot use --throttle with "watch".*airbridge get/s,
      },
      {
        args: ['watch', '--encrypt'],
        pattern: /--encrypt is only supported with "send"/,
      },
    ];

    for (const { args, pattern } of rejectedCases) {
      assert.throws(() => parseArgs(args, {}), pattern);
    }

    for (const { args, pattern } of [
      {
        args: ['watch', '--throttle', '500k'],
        pattern: /Cannot use --throttle with "watch".*airbridge get/s,
      },
      {
        args: ['watch', '--encrypt'],
        pattern: /--encrypt is only supported with "send"/,
      },
    ]) {
      const stderr = createCaptureStream();
      const code = await runCli(args, {
        stdout: createCaptureStream(),
        stderr,
      });
      assert.equal(code, 1);
      assert.match(stderr.getText(), pattern);
    }

    // Watch supports E2EE decryption flags
    const watchDecryptParsed = parseArgs(
      ['watch', '--decrypt', '--passphrase-env', 'AIRBRIDGE_PASS'],
      {},
    );
    assert.equal(watchDecryptParsed.command, 'watch');
    assert.equal(watchDecryptParsed.decrypt, true);
    assert.equal(watchDecryptParsed.passphraseEnv, 'AIRBRIDGE_PASS');

    const watchKeepParsed = parseArgs(['watch', '--keep-encrypted'], {});
    assert.equal(watchKeepParsed.command, 'watch');
    assert.equal(watchKeepParsed.keepEncrypted, true);

    const help = getHelpText();
    assert.match(help, /--throttle <rate>\s+.*for "send"\/"get"/);
    assert.match(help, /--encrypt\s+.*ABENC2/);
    assert.match(help, /--decrypt\s+.*ABENC1\/ABENC2/);
    assert.match(help, /--keep-encrypted\s+.*for "get"\/"watch"/);
    assert.match(help, /--passphrase <passphrase>\s+.*encrypting\/decrypting/);
    assert.match(help, /--passphrase-env <var>\s+.*encryption\/decryption/);
    assert.match(help, /--passphrase-file <path>\s+.*encryption\/decryption/);
  });

  it('parses watch --prompt, --yes/-y, repeatable --filter and --from, and rejects --prompt with --yes', async () => {
    const parsedPrompt = parseArgs(
      [
        'watch',
        '--prompt',
        '--resume',
        '--filter',
        '*.pdf',
        '--filter=docs/*.md',
        '--from',
        'Pixel',
        '--from=dev-macbook',
      ],
      {},
    );
    assert.equal(parsedPrompt.command, 'watch');
    assert.equal(parsedPrompt.prompt, true);
    assert.equal(parsedPrompt.yes, false);
    assert.equal(parsedPrompt.resume, true);
    assert.deepEqual(parsedPrompt.filter, ['*.pdf', 'docs/*.md']);
    assert.deepEqual(parsedPrompt.from, ['Pixel', 'dev-macbook']);

    const parsedYesShort = parseArgs(['watch', '-y'], {});
    assert.equal(parsedYesShort.yes, true);
    assert.equal(parsedYesShort.prompt, false);

    const parsedYesLong = parseArgs(['watch', '--yes'], {});
    assert.equal(parsedYesLong.yes, true);

    assert.throws(
      () => parseArgs(['watch', '--prompt', '--yes'], {}),
      /Cannot combine --prompt with --yes/,
    );
    assert.throws(
      () => parseArgs(['watch', '--prompt', '-y'], {}),
      /Cannot combine --prompt with --yes/,
    );

    const stderr = createCaptureStream();
    const code = await runCli(['watch', '--prompt', '--yes'], {
      stdout: createCaptureStream(),
      stderr,
    });
    assert.equal(code, 1);
    assert.match(stderr.getText(), /Cannot combine --prompt with --yes/);

    const help = getHelpText();
    assert.match(help, /--prompt/);
    assert.match(help, /-y, --yes/);
    assert.match(help, /--filter <pattern>/);
    assert.match(help, /--from <sender>/);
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

    assert.deepEqual(
      extractUploadedFiles([
        { name: 'a.txt', size: 1536 },
        { name: 'b.txt', relativePath: 'dir/b.txt', size: 0 },
        { name: 'c.txt', size: 'invalid' },
        'd.txt',
      ]),
      [
        { path: 'a.txt', size: 1536 },
        { path: 'dir/b.txt', size: 0 },
        { path: 'c.txt', size: null },
        { path: 'd.txt', size: null },
      ],
    );

    assert.equal(
      formatReceivePrompt({
        remotePath: 'report.pdf',
        size: 1536,
        sender: 'Pixel',
        senderDeviceId: 'dev-1',
      }),
      'Receive report.pdf (1.5 KB) from Pixel? [Y/n] ',
    );
  });

  it('filters incoming files by --from sender/deviceId and --filter glob patterns', async () => {
    const outDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'watch-filter-'));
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

    const received = [];
    const controller = new AbortController();
    const watchPromise = watchFiles({
      baseUrl: 'http://127.0.0.1:5050',
      outDir,
      from: ['pixel', 'dev-ipad'],
      filter: ['*.pdf', 'docs/*.md'],
      WebSocketImpl: FakeWebSocket,
      signal: controller.signal,
      fetchImpl: async (url) => createFakeResponse(200, `body:${url}`),
      onFileReceived: (evt) => received.push(evt),
    });

    await waitForCondition(() => sockets.length === 1);
    sockets[0].emit(
      'message',
      JSON.stringify({ type: 'init', clientId: 'cli-filter', devices: [] }),
    );

    // Ignored sender
    sockets[0].emit(
      'message',
      JSON.stringify({
        type: 'files_uploaded',
        isSelfUpload: false,
        sender: 'Stranger',
        senderDeviceId: 'dev-stranger',
        files: [{ name: 'invoice.pdf', relativePath: 'invoice.pdf', size: 10 }],
      }),
    );

    // Allowed by display name (case-insensitive), mixed matching/non-matching paths
    sockets[0].emit(
      'message',
      JSON.stringify({
        type: 'files_uploaded',
        isSelfUpload: false,
        sender: 'Pixel',
        senderDeviceId: 'dev-pixel',
        files: [
          { name: 'report.pdf', relativePath: 'report.pdf', size: 120 },
          { name: 'ignore.txt', relativePath: 'ignore.txt', size: 50 },
        ],
      }),
    );

    // Allowed by device ID
    sockets[0].emit(
      'message',
      JSON.stringify({
        type: 'files_uploaded',
        isSelfUpload: false,
        sender: 'Tablet',
        senderDeviceId: 'dev-ipad',
        files: [
          { name: 'guide.md', relativePath: 'docs/guide.md', size: 64 },
          { name: 'notes.md', relativePath: 'other/notes.md', size: 64 },
        ],
      }),
    );

    await waitForCondition(() => received.length === 2);
    const remotes = received.map((r) => r.remotePath).sort();
    assert.deepEqual(remotes, ['docs/guide.md', 'report.pdf']);
    assert.equal(fs.existsSync(path.join(outDir, 'invoice.pdf')), false);
    assert.equal(fs.existsSync(path.join(outDir, 'ignore.txt')), false);
    assert.equal(fs.existsSync(path.join(outDir, 'other', 'notes.md')), false);

    controller.abort();
    const summary = await watchPromise;
    assert.equal(summary.downloadsCompleted, 2);
  });

  it('prompts on TTY by default, respects --yes/--json/--prompt, and serializes concurrent prompts in FIFO order', async () => {
    class FakeWebSocket extends EventEmitter {
      constructor(url) {
        super();
        this.url = url;
        this.readyState = 1;
        FakeWebSocket.last = this;
      }
      close() {
        this.readyState = 3;
      }
      terminate() {
        this.readyState = 3;
      }
    }

    // 1. TTY default prompts and serializes concurrent files_uploaded broadcasts in FIFO order
    const ttyOutDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'watch-tty-'));
    const ttyStdin = new PassThrough();
    ttyStdin.isTTY = true;
    const ttyStderr = createCaptureStream();
    const received = [];
    const skipped = [];
    const controller = new AbortController();

    const watchPromise = watchFiles({
      baseUrl: 'http://127.0.0.1:5050',
      outDir: ttyOutDir,
      stdin: ttyStdin,
      stderr: ttyStderr,
      WebSocketImpl: FakeWebSocket,
      signal: controller.signal,
      fetchImpl: async (url) => createFakeResponse(200, `data:${url}`),
      onFileReceived: (evt) => received.push(evt),
      onFileSkipped: (evt) => skipped.push(evt),
    });

    await waitForCondition(() => Boolean(FakeWebSocket.last));
    const ws = FakeWebSocket.last;
    ws.emit(
      'message',
      JSON.stringify({ type: 'init', clientId: 'cli-tty', devices: [] }),
    );

    // Emit two concurrent files_uploaded broadcasts before answering
    ws.emit(
      'message',
      JSON.stringify({
        type: 'files_uploaded',
        isSelfUpload: false,
        sender: 'Alice',
        files: [{ name: 'first.txt', relativePath: 'first.txt', size: 2048 }],
      }),
    );
    ws.emit(
      'message',
      JSON.stringify({
        type: 'files_uploaded',
        isSelfUpload: false,
        sender: 'Bob',
        files: [{ name: 'second.txt', relativePath: 'second.txt', size: 512 }],
      }),
    );

    // Only the first prompt should be displayed until answered
    await waitForCondition(() =>
      ttyStderr.getText().includes('Receive first.txt (2.0 KB) from Alice?'),
    );
    assert.equal(
      ttyStderr.getText().includes('Receive second.txt'),
      false,
      'Second prompt must wait in FIFO queue until first is answered',
    );

    // Decline first, then accept second
    ttyStdin.write('n\n');
    await waitForCondition(() =>
      ttyStderr.getText().includes('Receive second.txt (512 B) from Bob?'),
    );
    ttyStdin.write('y\n');

    await waitForCondition(() => received.length === 1 && skipped.length === 1);
    assert.equal(skipped[0].remotePath, 'first.txt');
    assert.equal(received[0].remotePath, 'second.txt');
    assert.equal(fs.existsSync(path.join(ttyOutDir, 'first.txt')), false);
    assert.equal(fs.existsSync(path.join(ttyOutDir, 'second.txt')), true);

    controller.abort();
    await watchPromise;

    // 2. --yes and --json suppress prompts even when stdin.isTTY is true
    for (const extraOpts of [{ yes: true }, { json: true }]) {
      FakeWebSocket.last = null;
      const autoDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'watch-auto-'));
      const autoStdin = new PassThrough();
      autoStdin.isTTY = true;
      const autoStderr = createCaptureStream();
      const autoReceived = [];
      const autoCtrl = new AbortController();

      const autoPromise = watchFiles({
        baseUrl: 'http://127.0.0.1:5050',
        outDir: autoDir,
        stdin: autoStdin,
        stderr: autoStderr,
        ...extraOpts,
        WebSocketImpl: FakeWebSocket,
        signal: autoCtrl.signal,
        fetchImpl: async () => createFakeResponse(200, 'auto-body'),
        onFileReceived: (evt) => autoReceived.push(evt),
      });

      await waitForCondition(() => Boolean(FakeWebSocket.last));
      FakeWebSocket.last.emit(
        'message',
        JSON.stringify({ type: 'init', clientId: 'cli-auto', devices: [] }),
      );
      FakeWebSocket.last.emit(
        'message',
        JSON.stringify({
          type: 'files_uploaded',
          isSelfUpload: false,
          sender: 'Alice',
          files: [{ name: 'auto.txt', relativePath: 'auto.txt', size: 9 }],
        }),
      );

      await waitForCondition(() => autoReceived.length === 1);
      assert.equal(autoStderr.getText(), '');
      autoCtrl.abort();
      await autoPromise;
    }

    // 3. --prompt forces prompting even on non-TTY stdin
    FakeWebSocket.last = null;
    const forcedDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'watch-prompt-'));
    const nonTtyStdin = new PassThrough();
    nonTtyStdin.isTTY = false;
    const forcedStderr = createCaptureStream();
    const forcedReceived = [];
    const forcedCtrl = new AbortController();

    const forcedPromise = watchFiles({
      baseUrl: 'http://127.0.0.1:5050',
      outDir: forcedDir,
      prompt: true,
      stdin: nonTtyStdin,
      stderr: forcedStderr,
      WebSocketImpl: FakeWebSocket,
      signal: forcedCtrl.signal,
      fetchImpl: async () => createFakeResponse(200, 'forced-body'),
      onFileReceived: (evt) => forcedReceived.push(evt),
    });

    await waitForCondition(() => Boolean(FakeWebSocket.last));
    FakeWebSocket.last.emit(
      'message',
      JSON.stringify({ type: 'init', clientId: 'cli-forced', devices: [] }),
    );
    FakeWebSocket.last.emit(
      'message',
      JSON.stringify({
        type: 'files_uploaded',
        isSelfUpload: false,
        sender: 'Carol',
        files: [{ name: 'forced.txt', relativePath: 'forced.txt', size: 11 }],
      }),
    );

    await waitForCondition(() =>
      forcedStderr.getText().includes('Receive forced.txt (11 B) from Carol?'),
    );
    nonTtyStdin.write('\n'); // Empty enter accepts default Y
    await waitForCondition(() => forcedReceived.length === 1);
    assert.equal(
      fs.readFileSync(path.join(forcedDir, 'forced.txt'), 'utf8'),
      'forced-body',
    );
    forcedCtrl.abort();
    await forcedPromise;
  });

  it('forwards --resume through watch CLI and resumes partial encrypted .abenc.part downloads', async () => {
    const outDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'watch-resume-'));
    const { bytes: fullEncBytes } = await encryptBufferAesGcm(
      Buffer.from('resumed-watch-secret-payload', 'utf8'),
      'watch-resume-pass',
      { name: 'secret.txt' },
    );

    // Pre-seed first half of ciphertext in deterministic .part staging file
    const splitAt = Math.floor(fullEncBytes.length / 2);
    const partPath = path.join(outDir, 'secret.txt.abenc.part');
    fs.writeFileSync(partPath, fullEncBytes.subarray(0, splitAt));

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

    const seenRanges = [];
    const rangeServer = http.createServer((req, res) => {
      if (req.url === '/api/health' || req.url === '/api/info') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'ok',
            hostname: 'test-host',
            primaryIp: '127.0.0.1',
            allIps: ['127.0.0.1'],
            platform: 'linux',
            officeSecurity: { enabled: false },
            roomSettings: { roomName: 'Test Room' },
          }),
        );
        return;
      }
      if (req.url === '/api/files/secret.txt.abenc') {
        const rangeHeader = req.headers.range || null;
        seenRanges.push(rangeHeader);
        if (rangeHeader === `bytes=${splitAt}-`) {
          const rest = fullEncBytes.subarray(splitAt);
          res.writeHead(206, {
            'Content-Type': 'application/octet-stream',
            'Content-Range': `bytes ${splitAt}-${fullEncBytes.length - 1}/${fullEncBytes.length}`,
            'Content-Length': String(rest.length),
          });
          res.end(rest);
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(fullEncBytes.length),
        });
        res.end(fullEncBytes);
        return;
      }
      res.writeHead(404);
      res.end('Not found');
    });

    await new Promise((resolve) => rangeServer.listen(0, '127.0.0.1', resolve));
    const rangePort = rangeServer.address().port;
    const rangeBaseUrl = `http://127.0.0.1:${rangePort}`;

    const stdout = createCaptureStream();
    const stderr = createCaptureStream();
    const controller = new AbortController();

    try {
      const cliPromise = runCli(
        [
          'watch',
          '--resume',
          '--yes',
          '--no-autostart',
          '--url',
          rangeBaseUrl,
          '--out',
          outDir,
          '--passphrase-env',
          'AB_WATCH_PASS',
        ],
        {
          stdout,
          stderr,
          env: { AB_WATCH_PASS: 'watch-resume-pass' },
          signal: controller.signal,
          WebSocketImpl: FakeWebSocket,
        },
      );

      await waitForCondition(() => sockets.length === 1);
      sockets[0].emit(
        'message',
        JSON.stringify({ type: 'init', clientId: 'cli-resume', devices: [] }),
      );
      sockets[0].emit(
        'message',
        JSON.stringify({
          type: 'files_uploaded',
          isSelfUpload: false,
          sender: 'Phone',
          files: [
            {
              name: 'secret.txt.abenc',
              relativePath: 'secret.txt.abenc',
              size: fullEncBytes.length,
            },
          ],
        }),
      );

      await waitForCondition(() =>
        fs.existsSync(path.join(outDir, 'secret.txt')),
      );
      assert.deepEqual(seenRanges, [`bytes=${splitAt}-`]);
      assert.equal(
        fs.readFileSync(path.join(outDir, 'secret.txt'), 'utf8'),
        'resumed-watch-secret-payload',
      );
      assert.equal(
        fs.existsSync(partPath),
        false,
        '.part staging file must be deleted after successful decryption',
      );

      controller.abort();
      const exitCode = await cliPromise;
      assert.equal(exitCode, 0, stderr.getText());
    } finally {
      rangeServer.closeAllConnections?.();
      await new Promise((resolve) => rangeServer.close(resolve));
    }
  });

  it('emits Skipped message on stderr and file_skipped NDJSON when declining a prompt via runCli', async () => {
    const outDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'watch-cli-skip-'));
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

    const downloadCalls = [];
    const probeServer = http.createServer((req, res) => {
      if (req.url === '/api/health' || req.url === '/api/info') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'ok',
            hostname: 'test-host',
            primaryIp: '127.0.0.1',
            allIps: ['127.0.0.1'],
            platform: 'linux',
            officeSecurity: { enabled: false },
            roomSettings: { roomName: 'Test Room' },
          }),
        );
        return;
      }
      downloadCalls.push(req.url);
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end('should-not-download');
    });
    await new Promise((resolve) => probeServer.listen(0, '127.0.0.1', resolve));
    const probeBaseUrl = `http://127.0.0.1:${probeServer.address().port}`;

    try {
      // Text mode: declining writes "Skipped secret.txt" to stderr
      const textStdout = createCaptureStream();
      const textStderr = createCaptureStream();
      const textStdin = new PassThrough();
      const textController = new AbortController();

      const textPromise = runCli(
        [
          'watch',
          '--prompt',
          '--no-autostart',
          '--url',
          probeBaseUrl,
          '--out',
          outDir,
        ],
        {
          stdin: textStdin,
          stdout: textStdout,
          stderr: textStderr,
          signal: textController.signal,
          WebSocketImpl: FakeWebSocket,
        },
      );

      await waitForCondition(() => sockets.length === 1);
      sockets[0].emit(
        'message',
        JSON.stringify({
          type: 'init',
          clientId: 'cli-skip-text',
          devices: [],
        }),
      );
      sockets[0].emit(
        'message',
        JSON.stringify({
          type: 'files_uploaded',
          isSelfUpload: false,
          sender: 'Pixel',
          senderDeviceId: 'dev-pixel',
          files: [
            { name: 'secret.txt', relativePath: 'secret.txt', size: 128 },
          ],
        }),
      );

      await waitForCondition(() =>
        textStderr.getText().includes('Receive secret.txt'),
      );
      textStdin.write('n\n');
      await waitForCondition(() =>
        textStderr.getText().includes('Skipped secret.txt\n'),
      );

      textController.abort();
      const textExit = await textPromise;
      assert.equal(textExit, 0, textStderr.getText());
      assert.equal(downloadCalls.length, 0);
      assert.equal(fs.existsSync(path.join(outDir, 'secret.txt')), false);

      // JSON mode with explicit --prompt: declining emits file_skipped NDJSON on stdout
      const jsonStdout = createCaptureStream();
      const jsonStderr = createCaptureStream();
      const jsonStdin = new PassThrough();
      const jsonController = new AbortController();

      const jsonPromise = runCli(
        [
          'watch',
          '--prompt',
          '--json',
          '--no-autostart',
          '--url',
          probeBaseUrl,
          '--out',
          outDir,
        ],
        {
          stdin: jsonStdin,
          stdout: jsonStdout,
          stderr: jsonStderr,
          signal: jsonController.signal,
          WebSocketImpl: FakeWebSocket,
        },
      );

      await waitForCondition(() => sockets.length === 2);
      sockets[1].emit(
        'message',
        JSON.stringify({
          type: 'init',
          clientId: 'cli-skip-json',
          devices: [],
        }),
      );
      sockets[1].emit(
        'message',
        JSON.stringify({
          type: 'files_uploaded',
          isSelfUpload: false,
          sender: 'Pixel',
          senderDeviceId: 'dev-pixel',
          files: [{ name: 'notes.txt', relativePath: 'notes.txt', size: 64 }],
        }),
      );

      await waitForCondition(() =>
        jsonStderr.getText().includes('Receive notes.txt'),
      );
      jsonStdin.write('n\n');
      await waitForCondition(() =>
        jsonStdout.getText().includes('"type":"file_skipped"'),
      );

      jsonController.abort();
      const jsonExit = await jsonPromise;
      assert.equal(jsonExit, 0, jsonStderr.getText());
      const events = jsonStdout
        .getText()
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      const skippedEvent = events.find((e) => e.type === 'file_skipped');
      assert.deepEqual(skippedEvent, {
        type: 'file_skipped',
        remotePath: 'notes.txt',
        size: 64,
        sender: 'Pixel',
        senderDeviceId: 'dev-pixel',
        reason: 'declined',
      });
      assert.equal(downloadCalls.length, 0);
    } finally {
      probeServer.closeAllConnections?.();
      await new Promise((resolve) => probeServer.close(resolve));
    }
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

  it('aborts in-flight downloads immediately when signal fires, cleans up partial files, and suppresses AbortError', async () => {
    const outDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'watch-abort-'));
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
    const errorEvents = [];
    const receivedEvents = [];
    let receivedSignal = null;
    let firstChunkSent = false;

    const watchPromise = watchFiles({
      baseUrl: 'http://127.0.0.1:5050',
      outDir,
      WebSocketImpl: FakeWebSocket,
      signal: controller.signal,
      fetchImpl: async (_url, init) => {
        receivedSignal = init && init.signal ? init.signal : null;
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          body: {
            async *[Symbol.asyncIterator]() {
              firstChunkSent = true;
              yield Buffer.from('partial-bytes');
              await new Promise((_resolve, reject) => {
                if (receivedSignal && receivedSignal.aborted) {
                  const err = new Error('The operation was aborted.');
                  err.name = 'AbortError';
                  reject(err);
                  return;
                }
                if (receivedSignal) {
                  receivedSignal.addEventListener(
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
      JSON.stringify({ type: 'init', clientId: 'cli-abort', devices: [] }),
    );
    sockets[0].emit(
      'message',
      JSON.stringify({
        type: 'files_uploaded',
        isSelfUpload: false,
        sender: 'Sender',
        files: [{ name: 'big.bin', relativePath: 'big.bin' }],
      }),
    );

    const partialPath = path.join(outDir, 'big.bin');
    await waitForCondition(
      () => firstChunkSent && fs.existsSync(partialPath) && receivedSignal,
    );
    assert.equal(receivedSignal, controller.signal);

    controller.abort();
    const summary = await watchPromise;

    assert.equal(summary.stopped, true);
    assert.equal(summary.downloadsCompleted, 0);
    assert.equal(receivedEvents.length, 0);
    assert.equal(errorEvents.length, 0);
    assert.equal(fs.existsSync(partialPath), false);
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

  it('aborts an active slow HTTP download immediately on io.signal and SIGINT without stderr download errors', async () => {
    const activeResponses = new Set();
    const slowServer = http.createServer((req, res) => {
      if (req.url === '/api/health' || req.url === '/api/info') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'ok',
            hostname: 'test-host',
            primaryIp: '127.0.0.1',
            allIps: ['127.0.0.1'],
            platform: 'linux',
            officeSecurity: { enabled: false },
            roomSettings: { roomName: 'Test Room' },
          }),
        );
        return;
      }
      if (req.url === '/api/files/slow.bin') {
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(1024 * 1024 * 10),
        });
        res.write(Buffer.alloc(16 * 1024, 0x61));
        activeResponses.add(res);
        res.on('close', () => {
          activeResponses.delete(res);
        });
        return;
      }
      res.writeHead(404);
      res.end('Not found');
    });

    const slowWss = new WebSocketServer({ server: slowServer, path: '/ws' });
    slowWss.on('connection', (ws) => {
      ws.send(
        JSON.stringify({ type: 'init', clientId: 'slow-cli', devices: [] }),
      );
      ws.send(
        JSON.stringify({
          type: 'files_uploaded',
          isSelfUpload: false,
          sender: 'Phone',
          files: [{ name: 'slow.bin', relativePath: 'slow.bin' }],
        }),
      );
    });

    await new Promise((resolve) => slowServer.listen(0, '127.0.0.1', resolve));
    const slowPort = slowServer.address().port;
    const slowBaseUrl = `http://127.0.0.1:${slowPort}`;

    try {
      // 1. In-process runCli with io.signal abort during active HTTP transfer
      const signalOutDir = fs.mkdtempSync(
        path.join(TEST_ROOT_DIR, 'e2e-abort-signal-'),
      );
      const signalPartialPath = path.join(signalOutDir, 'slow.bin');
      const stdout = createCaptureStream();
      const stderr = createCaptureStream();
      const controller = new AbortController();

      const cliPromise = runCli(
        [
          'watch',
          '--no-autostart',
          '--url',
          slowBaseUrl,
          '--out',
          signalOutDir,
        ],
        {
          stdout,
          stderr,
          signal: controller.signal,
          WebSocketImpl: WsPackageWebSocket,
        },
      );

      await waitForCondition(
        () =>
          fs.existsSync(signalPartialPath) &&
          fs.statSync(signalPartialPath).size > 0,
      );

      controller.abort();
      const exitCode = await cliPromise;
      assert.equal(exitCode, 0, stderr.getText());
      assert.doesNotMatch(stderr.getText(), /Error downloading/);
      assert.equal(fs.existsSync(signalPartialPath), false);

      // 2. Real child process receiving SIGINT during active HTTP transfer
      const sigintOutDir = fs.mkdtempSync(
        path.join(TEST_ROOT_DIR, 'e2e-abort-sigint-'),
      );
      const sigintPartialPath = path.join(sigintOutDir, 'slow.bin');
      const cliScript = path.resolve(__dirname, '../airbridge.js');
      const child = spawn(
        process.execPath,
        [
          cliScript,
          'watch',
          '--no-autostart',
          '--url',
          slowBaseUrl,
          '--out',
          sigintOutDir,
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );

      let stderrText = '';
      child.stderr.on('data', (chunk) => {
        stderrText += chunk.toString('utf8');
      });

      await waitForCondition(
        () =>
          fs.existsSync(sigintPartialPath) &&
          fs.statSync(sigintPartialPath).size > 0,
      );

      child.kill('SIGINT');
      const exitResult = await new Promise((resolve, reject) => {
        const timer = setTimeout(
          () =>
            reject(
              new Error(
                'Child process hung instead of aborting download on SIGINT',
              ),
            ),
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
        `Expected exit 0 on SIGINT, got code=${exitResult.code} signal=${exitResult.signal} stderr=${stderrText}`,
      );
      assert.doesNotMatch(stderrText, /Error downloading/);
      assert.equal(fs.existsSync(sigintPartialPath), false);
    } finally {
      for (const res of activeResponses) {
        res.destroy();
      }
      for (const client of slowWss.clients) {
        client.terminate();
      }
      await new Promise((resolve) => slowWss.close(resolve));
      slowServer.closeAllConnections?.();
      await new Promise((resolve) => slowServer.close(resolve));
    }
  });
});
