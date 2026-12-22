'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable, Writable } = require('node:stream');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-cli-upload-qr-test-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const { parseArgs, getHelpText } = require('../lib/args');
const {
  createProgressReporter,
  renderProgressLine,
} = require('../lib/progress');
const {
  collectUploadItems,
  compileExcludeMatcher,
  sanitizeStdinFilename,
  uploadItems,
} = require('../lib/upload');
const {
  createShareLinkForUpload,
  extractSharePathsFromUpload,
  parseQrExpireDuration,
  renderQrCode,
  selectLanOrigin,
} = require('../lib/qr');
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
  if (options.isTTY !== undefined) {
    stream.isTTY = options.isTTY;
  }
  if (options.columns !== undefined) {
    stream.columns = options.columns;
  }
  stream.getBuffer = () => Buffer.concat(chunks);
  stream.getText = () => Buffer.concat(chunks).toString('utf8');
  return stream;
}

function createFakeStdin(content, isTTY = false) {
  const buf = Buffer.isBuffer(content)
    ? content
    : Buffer.from(String(content), 'utf8');
  const stream = Readable.from([buf]);
  stream.isTTY = isTTY;
  return stream;
}

describe('Progress reporter (bin/lib/progress.js)', () => {
  it('renders known-total progress with bar, percentage, bytes, speed, ETA, and N/M files', () => {
    const line = renderProgressLine(
      {
        label: 'Uploading',
        transferredBytes: 512 * 1024,
        totalBytes: 1024 * 1024,
        completedFiles: 2,
        totalFiles: 5,
        bytesPerSec: 256 * 1024,
        currentFile: 'dir/file.bin',
      },
      { columns: 140 },
    );
    assert.match(line, /Uploading/);
    assert.match(line, /\[##########----------\] 50\.0%/);
    assert.match(line, /512\.0 KB \/ 1\.0 MB/);
    assert.match(line, /256\.0 KB\/s/);
    assert.match(line, /ETA 2s/);
    assert.match(line, /2\/5 files/);
  });

  it('renders unknown-total progress with bytes and speed without percentage bar', () => {
    const line = renderProgressLine(
      {
        label: 'Uploading',
        transferredBytes: 2048,
        totalBytes: null,
        completedFiles: 0,
        totalFiles: 1,
        bytesPerSec: 1024,
      },
      { columns: 120 },
    );
    assert.match(line, /Uploading/);
    assert.match(line, /2\.0 KB/);
    assert.match(line, /1\.0 KB\/s/);
    assert.doesNotMatch(line, /%/);
    assert.doesNotMatch(line, /ETA/);
  });

  it('throttles updates on TTY stderr, clears cleanly, and stays silent on non-TTY or disabled', () => {
    let clock = 1000;
    const ttyErr = createCaptureStream({ isTTY: true, columns: 120 });
    const reporter = createProgressReporter({
      stream: ttyErr,
      enabled: true,
      label: 'Downloading',
      totalBytes: 1000,
      totalFiles: 2,
      intervalMs: 100,
      now: () => clock,
    });

    assert.equal(reporter.isActive, true);
    assert.equal(reporter.addBytes(250), true);
    clock += 50;
    assert.equal(reporter.addBytes(250), false); // throttled
    clock += 60;
    assert.equal(reporter.addBytes(250), true); // interval elapsed
    reporter.incrementFiles(2, 'done.txt', true);
    reporter.clear();

    const output = ttyErr.getText();
    assert.ok(output.includes('\r\x1b[2K'));
    assert.match(output, /2\/2 files/);
    assert.ok(output.endsWith('\r\x1b[2K'));

    // Non-TTY stderr must stay completely silent
    const nonTtyErr = createCaptureStream({ isTTY: false });
    const silentReporter = createProgressReporter({
      stream: nonTtyErr,
      enabled: true,
      totalBytes: 1000,
    });
    assert.equal(silentReporter.isActive, false);
    silentReporter.addBytes(500, true);
    silentReporter.clear();
    assert.equal(nonTtyErr.getText(), '');

    // Disabled (--no-progress) on TTY must stay completely silent
    const disabledErr = createCaptureStream({ isTTY: true });
    const disabledReporter = createProgressReporter({
      stream: disabledErr,
      enabled: false,
      totalBytes: 1000,
    });
    assert.equal(disabledReporter.isActive, false);
    disabledReporter.addBytes(500, true);
    disabledReporter.clear();
    assert.equal(disabledErr.getText(), '');
  });
});

describe('CLI send, exclude, stdin, progress, and QR argument parsing', () => {
  it('parses --no-progress, --name, --exclude, --exclude-file, --qr, --qr-pin, and --qr-expire', () => {
    const parsed = parseArgs(
      [
        'send',
        '--no-progress',
        '--name',
        'logs.tar.gz',
        '--exclude',
        'node_modules',
        '--exclude=*.log',
        '--exclude-file',
        '.airbridgeignore',
        '--exclude-file=extra.ignore',
        '--qr',
        '--qr-pin',
        '4242',
        '--qr-expire',
        '15m',
        './project',
      ],
      {},
    );
    assert.equal(parsed.command, 'send');
    assert.equal(parsed.progress, false);
    assert.equal(parsed.name, 'logs.tar.gz');
    assert.deepEqual(parsed.exclude, ['node_modules', '*.log']);
    assert.deepEqual(parsed.excludeFiles, ['.airbridgeignore', 'extra.ignore']);
    assert.equal(parsed.qr, true);
    assert.equal(parsed.qrPin, '4242');
    assert.equal(parsed.qrExpire, '15m');
    assert.deepEqual(parsed.paths, ['./project']);

    const stdinDash = parseArgs(['send', '--name=note.txt', '-'], {});
    assert.equal(stdinDash.command, 'send');
    assert.deepEqual(stdinDash.paths, ['-']);
    assert.equal(stdinDash.name, 'note.txt');

    const customExpire = parseArgs(
      ['send', '--qr', '--qr-expire=30m', 'a.txt'],
      {},
    );
    assert.equal(customExpire.qrExpire, 30 * 60 * 1000);
  });

  it('rejects combining stdin "-" with local paths and invalid QR options', () => {
    assert.throws(
      () => parseArgs(['send', '-', 'file.txt'], {}),
      /Cannot combine stdin/,
    );
    assert.throws(
      () => parseArgs(['send', 'file.txt', '-'], {}),
      /Cannot combine stdin/,
    );
    assert.throws(
      () => parseArgs(['send', '--qr', '--qr-pin', '12', 'file.txt'], {}),
      /Invalid PIN/,
    );
    assert.throws(
      () => parseArgs(['send', '--qr', '--qr-expire', '5s', 'file.txt'], {}),
      /Invalid duration/,
    );
    assert.throws(
      () =>
        parseArgs(['send', '--qr', '--qr-expire', 'invalid', 'file.txt'], {}),
      /Invalid duration/,
    );
    assert.throws(
      () => parseArgs(['send', '--exclude'], {}),
      /Missing value for --exclude/,
    );
    assert.throws(
      () => parseArgs(['send', '--name'], {}),
      /Missing value for --name/,
    );
  });

  it('documents new send/progress/QR options in help text', () => {
    const help = getHelpText();
    assert.match(help, /--name/);
    assert.match(help, /--exclude/);
    assert.match(help, /--exclude-file/);
    assert.match(help, /--qr/);
    assert.match(help, /--qr-pin/);
    assert.match(help, /--qr-expire/);
    assert.match(help, /--no-progress/);
  });
});

describe('Exclude glob matching and stdin filename sanitization', () => {
  it('filters excluded directories, wildcards, nested paths, and exclude-files while preserving dot-file and symlink rules', async () => {
    const workDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'exclude-walk-'));
    const projectDir = path.join(workDir, 'project');
    fs.mkdirSync(path.join(projectDir, 'node_modules', 'pkg'), {
      recursive: true,
    });
    fs.mkdirSync(path.join(projectDir, 'dist'), { recursive: true });
    fs.mkdirSync(path.join(projectDir, 'src', 'tmp'), { recursive: true });

    fs.writeFileSync(path.join(projectDir, 'index.js'), 'console.log(1);\n');
    fs.writeFileSync(path.join(projectDir, 'debug.log'), 'log line\n');
    fs.writeFileSync(
      path.join(projectDir, 'node_modules', 'pkg', 'index.js'),
      'dep\n',
    );
    fs.writeFileSync(path.join(projectDir, 'dist', 'bundle.js'), 'bundle\n');
    fs.writeFileSync(
      path.join(projectDir, 'src', 'app.js'),
      'export const ok = true;\n',
    );
    fs.writeFileSync(
      path.join(projectDir, 'src', 'tmp', 'cache.dat'),
      'temp\n',
    );
    fs.writeFileSync(path.join(projectDir, '.secret'), 'hidden\n');
    try {
      fs.symlinkSync(
        path.join(projectDir, 'index.js'),
        path.join(projectDir, 'link.js'),
      );
    } catch {
      // Symlinks may require elevated privileges on some platforms
    }

    const excludeFile = path.join(workDir, 'ignore.txt');
    fs.writeFileSync(
      excludeFile,
      '# Ignore build artifacts\ndist/\nsrc/tmp/**\n\n',
    );

    const collected = await collectUploadItems(['project'], workDir, {
      exclude: ['node_modules', '*.log'],
      excludeFiles: ['ignore.txt'],
    });

    const relPaths = collected.items.map((item) => item.relativePath).sort();
    assert.deepEqual(relPaths, ['project/index.js', 'project/src/app.js']);
    assert.deepEqual(collected.skippedHidden, ['project/.secret']);
  });

  it('validates glob matching edge cases and stdin filenames', () => {
    const matcher = compileExcludeMatcher([
      '*.log',
      'node_modules',
      'sub/*.tmp',
      '**/cache/**',
    ]);
    assert.equal(matcher('dir/app.log', 'app.log', 'app.log'), true);
    assert.equal(
      matcher('dir/node_modules', 'node_modules', 'node_modules'),
      true,
    );
    assert.equal(matcher('dir/sub/a.tmp', 'a.tmp', 'sub/a.tmp'), true);
    assert.equal(matcher('dir/sub/a.txt', 'a.txt', 'sub/a.txt'), false);
    assert.equal(matcher('dir/a/cache/b.bin', 'b.bin', 'a/cache/b.bin'), true);

    assert.equal(sanitizeStdinFilename(null), 'stdin.bin');
    assert.equal(sanitizeStdinFilename('logs.tar.gz'), 'logs.tar.gz');
    assert.throws(
      () => sanitizeStdinFilename('../evil.txt'),
      /Invalid filename/,
    );
    assert.throws(() => sanitizeStdinFilename('a/b.txt'), /Invalid filename/);
    assert.throws(
      () => sanitizeStdinFilename('.hidden'),
      /Hidden dot-prefixed/,
    );
  });
});

describe('QR handoff helper (bin/lib/qr.js)', () => {
  it('never selects loopback URL when GET /api/info provides LAN httpsUrl, url, or mdnsUrl', () => {
    assert.equal(
      selectLanOrigin(
        {
          httpsUrl: 'https://192.168.1.42:5443',
          url: 'http://192.168.1.42:5050',
          mdnsUrl: 'http://my-mac.local:5050',
        },
        'http://127.0.0.1:5050',
      ),
      'https://192.168.1.42:5443',
    );

    assert.equal(
      selectLanOrigin(
        {
          httpsUrl: 'https://127.0.0.1:5443',
          url: 'http://192.168.1.42:5050',
          mdnsUrl: 'http://my-mac.local:5050',
        },
        'http://127.0.0.1:5050',
      ),
      'http://192.168.1.42:5050',
    );

    assert.equal(
      selectLanOrigin(
        {
          url: 'http://localhost:5050',
          mdnsUrl: 'http://my-mac.local:5050',
        },
        'http://127.0.0.1:5050',
      ),
      'http://my-mac.local:5050',
    );

    assert.equal(
      selectLanOrigin(
        { url: 'http://127.0.0.1:5050' },
        'http://127.0.0.1:5050',
      ),
      'http://127.0.0.1:5050',
    );
  });

  it('renders compact QR code from server/node_modules/qrcode-terminal and degrades gracefully when missing', () => {
    const rendered = renderQrCode('http://192.168.1.42:5050/s/abc123');
    assert.equal(typeof rendered, 'string');
    assert.ok(rendered.length > 20);

    const missing = renderQrCode('http://192.168.1.42:5050/s/abc123', {
      requireFn: () => {
        throw new Error('MODULE_NOT_FOUND');
      },
    });
    assert.equal(missing, null);
  });

  it('parses expiry durations, extracts share paths, and calls /api/share-links + /api/info', async () => {
    assert.equal(parseQrExpireDuration('15m'), '15m');
    assert.equal(parseQrExpireDuration('2h'), 2 * 60 * 60 * 1000);
    assert.deepEqual(
      extractSharePathsFromUpload([
        { relativePath: 'report.pdf', name: 'report.pdf' },
      ]),
      ['report.pdf'],
    );

    const calls = [];
    const fakeFetch = async (url, init) => {
      calls.push({ url, method: init.method, body: init.body });
      if (url.endsWith('/api/share-links')) {
        return {
          ok: true,
          status: 201,
          async json() {
            return {
              id: 'lnk-1',
              sharePath: '/s/tok-xyz',
              expiresAt: 1700000000000,
              requirePin: true,
              pin: '1234',
            };
          },
        };
      }
      if (url.endsWith('/api/info')) {
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              url: 'http://10.0.0.25:5050',
              mdnsUrl: 'http://host.local:5050',
            };
          },
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const result = await createShareLinkForUpload({
      baseUrl: 'http://127.0.0.1:5050',
      paths: ['report.pdf'],
      qrPin: '1234',
      qrExpire: '15m',
      fetchImpl: fakeFetch,
    });
    assert.equal(result.url, 'http://10.0.0.25:5050/s/tok-xyz');
    assert.equal(result.id, 'lnk-1');
    assert.equal(result.requirePin, true);
    assert.equal(result.pin, '1234');
    assert.equal(calls.length, 2);
    const createBody = JSON.parse(calls[0].body);
    assert.deepEqual(createBody, {
      mode: 'send',
      paths: ['report.pdf'],
      requirePin: true,
      pin: '1234',
      expiresIn: '15m',
    });
  });
});

describe('End-to-end CLI send (progress, stdin, excludes, QR) and get progress against unmodified server', () => {
  let baseUrl = null;
  let serverListening = false;

  after(async () => {
    if (serverListening) {
      await new Promise((resolve) => server.close(resolve));
      serverListening = false;
    }
  });

  async function ensureTestServer() {
    if (serverListening) return baseUrl;
    await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        serverListening = true;
        resolve();
      });
    });
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
    return baseUrl;
  }

  it('streams stdin uploads (explicit "-" and implicit piped stdin) directly to /api/upload with stderr progress', async () => {
    const url = await ensureTestServer();
    const payload = Buffer.from(
      'piped stream payload from stdin\n'.repeat(100),
    );

    // Explicit "-" with --name and TTY stderr
    const out1 = createCaptureStream();
    const err1 = createCaptureStream({ isTTY: true, columns: 120 });
    const code1 = await runCli(
      ['send', '--url', url, '--no-autostart', '--name', 'note.txt', '-'],
      {
        stdout: out1,
        stderr: err1,
        stdin: createFakeStdin(payload, false),
      },
    );
    assert.equal(code1, 0, err1.getText());
    assert.match(out1.getText(), /Uploaded 1 file\(s\)/);
    assert.match(out1.getText(), /note\.txt/);
    // Progress rendered to stderr and cleared cleanly
    assert.match(err1.getText(), /Uploading/);
    assert.ok(err1.getText().endsWith('\r\x1b[2K'));

    // Verify uploaded file bytes on server vault
    const uploadedPath = path.join(
      process.env.AIRBRIDGE_UPLOADS_DIR,
      'note.txt',
    );
    assert.deepEqual(fs.readFileSync(uploadedPath), payload);

    // Implicit piped stdin (no path argument, non-TTY stdin) with --no-progress
    const out2 = createCaptureStream();
    const err2 = createCaptureStream({ isTTY: true, columns: 120 });
    const code2 = await runCli(
      [
        'send',
        '--url',
        url,
        '--no-autostart',
        '--no-progress',
        '--name',
        'implicit.txt',
      ],
      {
        stdout: out2,
        stderr: err2,
        stdin: createFakeStdin('implicit piped content', false),
      },
    );
    assert.equal(code2, 0, err2.getText());
    assert.equal(err2.getText(), '');
    assert.match(out2.getText(), /implicit\.txt/);
    assert.equal(
      fs.readFileSync(
        path.join(process.env.AIRBRIDGE_UPLOADS_DIR, 'implicit.txt'),
        'utf8',
      ),
      'implicit piped content',
    );
  });

  it('uploads filtered folders with --exclude and displays live TTY progress with N/M counts', async () => {
    const url = await ensureTestServer();
    const srcRoot = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'send-folder-'));
    const dir = path.join(srcRoot, 'demo-proj');
    fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'nested'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'keep1.txt'), 'a'.repeat(4096));
    fs.writeFileSync(path.join(dir, 'nested', 'keep2.txt'), 'b'.repeat(4096));
    fs.writeFileSync(path.join(dir, 'skip.log'), 'should be excluded');
    fs.writeFileSync(
      path.join(dir, 'node_modules', 'dep.js'),
      'should be excluded',
    );

    const out = createCaptureStream();
    const err = createCaptureStream({ isTTY: true, columns: 140 });
    const code = await runCli(
      [
        'send',
        '--url',
        url,
        '--no-autostart',
        '--exclude',
        '*.log',
        '--exclude',
        'node_modules',
        'demo-proj',
      ],
      {
        cwd: srcRoot,
        stdout: out,
        stderr: err,
        stdin: createFakeStdin('', true),
      },
    );

    assert.equal(code, 0, err.getText());
    assert.match(out.getText(), /Uploaded 2 file\(s\)/);
    assert.match(out.getText(), /demo-proj\/keep1\.txt/);
    assert.match(out.getText(), /demo-proj\/nested\/keep2\.txt/);
    assert.doesNotMatch(out.getText(), /skip\.log/);
    assert.doesNotMatch(out.getText(), /node_modules/);

    // Verify TTY stderr progress showed bar, percentage, N/M file count, and cleared
    const errText = err.getText();
    assert.match(errText, /Uploading/);
    assert.match(errText, /100\.0%/);
    assert.match(errText, /2\/2 files/);
    assert.ok(errText.endsWith('\r\x1b[2K'));
  });

  it('creates scoped share link and renders terminal QR for --qr, and emits shareLink metadata without QR art in --json', async () => {
    const url = await ensureTestServer();
    const srcDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'send-qr-'));
    fs.writeFileSync(path.join(srcDir, 'report.pdf'), 'PDF-CONTENT-DATA');

    // Text mode with --qr, --qr-pin, --qr-expire
    const outText = createCaptureStream();
    const errText = createCaptureStream({ isTTY: false });
    const codeText = await runCli(
      [
        'send',
        '--url',
        url,
        '--no-autostart',
        '--qr',
        '--qr-pin',
        '7373',
        '--qr-expire',
        '15m',
        'report.pdf',
      ],
      {
        cwd: srcDir,
        stdout: outText,
        stderr: errText,
        stdin: createFakeStdin('', true),
      },
    );
    assert.equal(codeText, 0, errText.getText());
    const stdoutStr = outText.getText();
    assert.match(
      stdoutStr,
      /Share link:\s+https?:\/\/[^\s]+\/s\/[A-Za-z0-9_.-]+/,
    );
    assert.match(stdoutStr, /Share PIN:\s+7373/);
    // Compact QR uses Unicode half-block characters
    assert.match(stdoutStr, /[\u2580\u2584\u2588]/);

    // Fallback when qrcode-terminal is unavailable
    const outFallback = createCaptureStream();
    const errFallback = createCaptureStream({ isTTY: false });
    const codeFallback = await runCli(
      ['send', '--url', url, '--no-autostart', '--qr', 'report.pdf'],
      {
        cwd: srcDir,
        stdout: outFallback,
        stderr: errFallback,
        stdin: createFakeStdin('', true),
        qrRequireFn: () => {
          throw new Error('MODULE_NOT_FOUND');
        },
      },
    );
    assert.equal(codeFallback, 0, errFallback.getText());
    assert.match(outFallback.getText(), /Share link:/);
    assert.match(outFallback.getText(), /cd server && npm install/);

    // JSON mode with --qr: includes shareLink metadata, omits ASCII QR art
    const outJson = createCaptureStream();
    const errJson = createCaptureStream({ isTTY: false });
    const codeJson = await runCli(
      [
        'send',
        '--url',
        url,
        '--no-autostart',
        '--qr',
        '--qr-pin',
        '9191',
        '--json',
        'report.pdf',
      ],
      {
        cwd: srcDir,
        stdout: outJson,
        stderr: errJson,
        stdin: createFakeStdin('', true),
      },
    );
    assert.equal(codeJson, 0, errJson.getText());
    assert.doesNotMatch(outJson.getText(), /[\u2580\u2584\u2588]/);
    const parsedJson = JSON.parse(outJson.getText());
    assert.ok(parsedJson.shareLink);
    assert.match(
      parsedJson.shareLink.url,
      /^https?:\/\/.+\/s\/[A-Za-z0-9_.-]+$/,
    );
    assert.equal(typeof parsedJson.shareLink.id, 'string');
    assert.equal(typeof parsedJson.shareLink.expiresAt, 'number');
    assert.equal(parsedJson.shareLink.requirePin, true);
  });

  it('displays live stderr progress for airbridge get (single file, archive stream, manifest fallback, --all --zip) while keeping --stdout and --json byte-clean', async () => {
    const url = await ensureTestServer();
    const dlDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'get-progress-'));

    // 1. Single file get with TTY stderr
    const outSingle = createCaptureStream();
    const errSingle = createCaptureStream({ isTTY: true, columns: 140 });
    const codeSingle = await runCli(
      [
        'get',
        '--url',
        url,
        '--no-autostart',
        '-o',
        path.join(dlDir, 'single'),
        'note.txt',
      ],
      { stdout: outSingle, stderr: errSingle },
    );
    assert.equal(codeSingle, 0, errSingle.getText());
    assert.match(errSingle.getText(), /Downloading/);
    assert.ok(errSingle.getText().endsWith('\r\x1b[2K'));
    assert.match(outSingle.getText(), /Downloaded 1 file\(s\)/);

    // 2. Folder archive stream (?compress=0) with TTY stderr
    const outArchive = createCaptureStream();
    const errArchive = createCaptureStream({ isTTY: true, columns: 140 });
    const codeArchive = await runCli(
      [
        'get',
        '--url',
        url,
        '--no-autostart',
        '-o',
        path.join(dlDir, 'archive'),
        'demo-proj',
      ],
      { stdout: outArchive, stderr: errArchive },
    );
    assert.equal(codeArchive, 0, errArchive.getText());
    assert.match(errArchive.getText(), /Downloading/);
    assert.ok(errArchive.getText().endsWith('\r\x1b[2K'));
    assert.match(outArchive.getText(), /Downloaded 2 file\(s\)/);

    // 3. Manifest fallback (--no-archive-stream) with TTY stderr
    const outManifest = createCaptureStream();
    const errManifest = createCaptureStream({ isTTY: true, columns: 140 });
    const codeManifest = await runCli(
      [
        'get',
        '--url',
        url,
        '--no-autostart',
        '--no-archive-stream',
        '-o',
        path.join(dlDir, 'manifest'),
        'demo-proj',
      ],
      { stdout: outManifest, stderr: errManifest },
    );
    assert.equal(codeManifest, 0, errManifest.getText());
    assert.match(errManifest.getText(), /Downloading/);
    assert.ok(errManifest.getText().endsWith('\r\x1b[2K'));
    assert.match(outManifest.getText(), /Downloaded 2 file\(s\)/);

    // 4. --all --zip with --json on TTY stderr: stdout stays valid JSON
    const outZipJson = createCaptureStream();
    const errZipJson = createCaptureStream({ isTTY: true, columns: 140 });
    const codeZipJson = await runCli(
      [
        'get',
        '--url',
        url,
        '--no-autostart',
        '--all',
        '--zip',
        '--json',
        '-o',
        path.join(dlDir, 'all-zip'),
      ],
      { stdout: outZipJson, stderr: errZipJson },
    );
    assert.equal(codeZipJson, 0, errZipJson.getText());
    assert.match(errZipJson.getText(), /Downloading/);
    assert.ok(errZipJson.getText().endsWith('\r\x1b[2K'));
    const zipJson = JSON.parse(outZipJson.getText());
    assert.equal(zipJson.files.length, 1);
    assert.equal(zipJson.files[0].remotePath, 'AirBridge_Files.zip');

    // 5. --stdout on TTY stderr: stdout bytes match exact file bytes with zero escape codes
    const outRaw = createCaptureStream();
    const errRaw = createCaptureStream({ isTTY: true, columns: 140 });
    const codeRaw = await runCli(
      ['get', '--url', url, '--no-autostart', '--stdout', 'implicit.txt'],
      { stdout: outRaw, stderr: errRaw },
    );
    assert.equal(codeRaw, 0, errRaw.getText());
    assert.equal(outRaw.getText(), 'implicit piped content');
    assert.match(errRaw.getText(), /Downloading/);
    assert.ok(errRaw.getText().endsWith('\r\x1b[2K'));
  });

  it('reports per-chunk upload progress callbacks directly from uploadItems()', async () => {
    const url = await ensureTestServer();
    const events = [];
    const payload = Buffer.alloc(128 * 1024, 0x61);
    const stream = Readable.from([
      payload.subarray(0, 64 * 1024),
      payload.subarray(64 * 1024),
    ]);

    const res = await uploadItems({
      baseUrl: url,
      items: [
        {
          stream,
          relativePath: 'chunked-direct.bin',
          filename: 'chunked-direct.bin',
          size: null,
        },
      ],
      onProgress: (info) => {
        events.push({ ...info });
      },
    });

    assert.ok(Array.isArray(res.files));
    assert.equal(res.files.length, 1);
    assert.ok(events.length >= 2);
    const last = events[events.length - 1];
    assert.equal(last.transferredBytes, payload.length);
    assert.equal(last.totalBytes, null);
    assert.equal(last.completedFiles, 1);
    assert.equal(last.totalFiles, 1);
  });
});
