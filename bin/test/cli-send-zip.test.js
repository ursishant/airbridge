'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable, Writable } = require('node:stream');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-cli-send-zip-test-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const { runCli } = require('../airbridge');
const {
  sanitizeZipArchiveName,
  uploadPathsStreaming,
} = require('../lib/upload');
const { extractZipStream } = require('../lib/zipExtract');
const { decryptFileAesGcm } = require('../lib/e2ee');
const {
  computeCrc32,
  writeCompressedZipToStream,
} = require('../../server/lib/fastZip');
const { server, stateStore } = require('../../server/index');
const { clearShareLinks } = require('../../server/security/shareLinks');

let serverUrl = null;
let serverStarted = false;

async function ensureServer() {
  if (serverStarted) return serverUrl;
  await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      serverUrl = `http://127.0.0.1:${addr.port}`;
      serverStarted = true;
      resolve();
    });
  });
  return serverUrl;
}

after(async () => {
  try {
    clearShareLinks();
  } catch {}
  if (serverStarted) {
    try {
      server.closeAllConnections?.();
    } catch {}
    await new Promise((resolve) => server.close(() => resolve()));
  }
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

function listTempSendZips() {
  return fs
    .readdirSync(os.tmpdir())
    .filter((name) => name.startsWith('airbridge-send-zip-'));
}

async function extractZipFileToDir(zipPath, outDir) {
  const ensureDir = async (dir) => {
    await fs.promises.mkdir(dir, { recursive: true });
  };
  const normalizeSafeRelativePath = (rawName) =>
    String(rawName || '')
      .replace(/\\/g, '/')
      .replace(/^\/+/, '');
  const resolveSafeOutputPath = (baseDir, relPath) => {
    const resolved = path.resolve(baseDir, relPath);
    if (
      resolved !== path.resolve(baseDir) &&
      !resolved.startsWith(path.resolve(baseDir) + path.sep)
    ) {
      throw new Error(`Unsafe path: ${relPath}`);
    }
    return { destPath: resolved };
  };
  const stream = fs.createReadStream(zipPath);
  return extractZipStream({
    stream,
    outDir,
    overwrite: true,
    ensureDir,
    normalizeSafeRelativePath,
    resolveSafeOutputPath,
  });
}

describe('fastZip stream writer and CRC32 fallback', () => {
  it('computes identical CRC32 with native and pure-JS fallback paths', () => {
    const sampleA = Buffer.from('Hello AirBridge ZIP bundling! ');
    const sampleB = Buffer.from('Deterministic archive stream test.');
    const combined = Buffer.concat([sampleA, sampleB]);

    const nativeFull = computeCrc32(combined, 0, true);
    const fallbackFull = computeCrc32(combined, 0, false);
    assert.equal(fallbackFull, nativeFull);

    const step1 = computeCrc32(sampleA, 0, false);
    const step2 = computeCrc32(sampleB, step1, false);
    assert.equal(step2, nativeFull);
  });

  it('writes a valid ZIP archive to a file stream and rejects cleanly on abort', async () => {
    const workDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'fastzip-unit-'));
    const fileA = path.join(workDir, 'a.txt');
    const fileB = path.join(workDir, 'b.bin');
    fs.writeFileSync(fileA, 'alpha '.repeat(200));
    fs.writeFileSync(fileB, Buffer.from([0, 1, 2, 3, 254, 255]));

    const zipOut = path.join(workDir, 'out.zip');
    const entries = [
      {
        fullPath: fileA,
        archiveName: 'dir/a.txt',
        size: fs.statSync(fileA).size,
        mtimeMs: fs.statSync(fileA).mtimeMs,
      },
      {
        fullPath: fileB,
        archiveName: 'dir/b.bin',
        size: fs.statSync(fileB).size,
        mtimeMs: fs.statSync(fileB).mtimeMs,
      },
    ];

    const res = await writeCompressedZipToStream(
      entries,
      fs.createWriteStream(zipOut),
    );
    assert.equal(res.entryCount, 2);
    assert.ok(res.totalBytes > 0n);

    const extractDir = path.join(workDir, 'extracted');
    const extracted = await extractZipFileToDir(zipOut, extractDir);
    assert.deepEqual(
      extracted.map((e) => e.remotePath),
      ['dir/a.txt', 'dir/b.bin'],
    );
    assert.equal(
      fs.readFileSync(path.join(extractDir, 'dir/a.txt'), 'utf8'),
      'alpha '.repeat(200),
    );
    assert.deepEqual(
      fs.readFileSync(path.join(extractDir, 'dir/b.bin')),
      Buffer.from([0, 1, 2, 3, 254, 255]),
    );

    const ac = new AbortController();
    ac.abort();
    const abortedOut = path.join(workDir, 'aborted.zip');
    const abortedStream = fs.createWriteStream(abortedOut);
    await assert.rejects(
      () =>
        writeCompressedZipToStream(entries, abortedStream, {
          signal: ac.signal,
        }),
      (err) => err && err.name === 'AbortError',
    );
    abortedStream.destroy();
  });

  it('validates and normalizes custom archive names', () => {
    assert.equal(sanitizeZipArchiveName('release'), 'release.zip');
    assert.equal(sanitizeZipArchiveName('release.zip'), 'release.zip');
    assert.equal(sanitizeZipArchiveName('ARCHIVE.ZIP'), 'ARCHIVE.ZIP');
    assert.throws(() => sanitizeZipArchiveName(''), /Invalid filename/);
    assert.throws(() => sanitizeZipArchiveName('../evil'), /Invalid filename/);
    assert.throws(() => sanitizeZipArchiveName('.hidden'), /Hidden/);
  });
});

describe('CLI send --zip end-to-end bundling', () => {
  it('bundles a folder into {folderName}.zip, respects --exclude, and extracts cleanly via zipExtract', async () => {
    const baseUrl = await ensureServer();
    const workDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'send-folder-'));
    const projectDir = path.join(workDir, 'my-project');
    fs.mkdirSync(path.join(projectDir, 'nested'), { recursive: true });
    fs.mkdirSync(path.join(projectDir, 'ignored_dir'), { recursive: true });
    fs.writeFileSync(path.join(projectDir, 'z-last.txt'), 'last file content');
    fs.writeFileSync(
      path.join(projectDir, 'a-first.txt'),
      'first file content '.repeat(50),
    );
    fs.writeFileSync(
      path.join(projectDir, 'nested', 'deep.json'),
      JSON.stringify({ ok: true }),
    );
    fs.writeFileSync(path.join(projectDir, 'debug.log'), 'should be excluded');
    fs.writeFileSync(
      path.join(projectDir, 'ignored_dir', 'skip.txt'),
      'also excluded',
    );

    const beforeTmp = new Set(listTempSendZips());
    const stdout = createCaptureStream();
    const stderr = createCaptureStream();

    const code = await runCli(
      [
        'send',
        '--zip',
        '--exclude',
        '*.log',
        '--exclude',
        'ignored_dir',
        '--json',
        '--url',
        baseUrl,
        '--no-autostart',
        'my-project',
      ],
      { cwd: workDir, stdout, stderr, env: {} },
    );

    assert.equal(code, 0, `stderr: ${stderr.getText()}`);
    const payload = JSON.parse(stdout.getText());
    assert.equal(payload.files.length, 1);
    assert.equal(payload.files[0].name, 'my-project.zip');

    // Verify uploaded file on disk extracts cleanly and entries are deterministically sorted
    const uploadedDiskPath = path.join(
      process.env.AIRBRIDGE_UPLOADS_DIR,
      payload.files[0].name,
    );
    assert.ok(fs.existsSync(uploadedDiskPath));

    const extractDir = path.join(workDir, 'extracted');
    const extracted = await extractZipFileToDir(uploadedDiskPath, extractDir);
    assert.deepEqual(
      extracted.map((e) => e.remotePath),
      [
        'my-project/a-first.txt',
        'my-project/nested/deep.json',
        'my-project/z-last.txt',
      ],
    );
    assert.equal(
      fs.readFileSync(
        path.join(extractDir, 'my-project/nested/deep.json'),
        'utf8',
      ),
      JSON.stringify({ ok: true }),
    );

    // No temp files leaked
    const afterTmp = listTempSendZips().filter((n) => !beforeTmp.has(n));
    assert.deepEqual(afterTmp, []);
  });

  it('uses airbridge-bundle.zip for multiple inputs and supports --name override', async () => {
    const baseUrl = await ensureServer();
    const workDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'send-multi-'));
    fs.writeFileSync(path.join(workDir, 'one.txt'), 'file one');
    fs.writeFileSync(path.join(workDir, 'two.txt'), 'file two');

    const stdoutDefault = createCaptureStream();
    const stderrDefault = createCaptureStream();
    const codeDefault = await runCli(
      [
        'send',
        '--zip',
        '--json',
        '--url',
        baseUrl,
        '--no-autostart',
        'one.txt',
        'two.txt',
      ],
      { cwd: workDir, stdout: stdoutDefault, stderr: stderrDefault, env: {} },
    );
    assert.equal(codeDefault, 0, `stderr: ${stderrDefault.getText()}`);
    const defaultPayload = JSON.parse(stdoutDefault.getText());
    assert.equal(defaultPayload.files.length, 1);
    assert.equal(defaultPayload.files[0].name, 'airbridge-bundle.zip');

    const stdoutNamed = createCaptureStream();
    const stderrNamed = createCaptureStream();
    const codeNamed = await runCli(
      [
        'send',
        '--zip',
        '--name',
        'custom-pack',
        '--json',
        '--url',
        baseUrl,
        '--no-autostart',
        'one.txt',
        'two.txt',
      ],
      { cwd: workDir, stdout: stdoutNamed, stderr: stderrNamed, env: {} },
    );
    assert.equal(codeNamed, 0, `stderr: ${stderrNamed.getText()}`);
    const namedPayload = JSON.parse(stdoutNamed.getText());
    assert.equal(namedPayload.files.length, 1);
    assert.equal(namedPayload.files[0].name, 'custom-pack.zip');
  });

  it('supports --qr, --encrypt, and --throttle with send --zip', async () => {
    const baseUrl = await ensureServer();
    const workDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'send-qr-enc-'));
    const folder = path.join(workDir, 'secret-docs');
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'notes.txt'), 'top secret notes');

    const stdout = createCaptureStream();
    const stderr = createCaptureStream();
    const passphrase = 'correct-horse-battery-staple';

    const code = await runCli(
      [
        'send',
        '--zip',
        '--qr',
        '--encrypt',
        '--passphrase',
        passphrase,
        '--throttle',
        '5M',
        '--json',
        '--url',
        baseUrl,
        '--no-autostart',
        'secret-docs',
      ],
      {
        cwd: workDir,
        stdout,
        stderr,
        env: {},
        qrModule: { generate: (_url, _opts, cb) => cb('[QR]') },
      },
    );

    assert.equal(code, 0, `stderr: ${stderr.getText()}`);
    const payload = JSON.parse(stdout.getText());
    assert.equal(payload.files.length, 1);
    assert.equal(payload.files[0].name, 'secret-docs.zip.abenc');
    assert.ok(payload.shareLink && payload.shareLink.url);

    // Decrypt the uploaded .zip.abenc and extract the inner ZIP
    const encDiskPath = path.join(
      process.env.AIRBRIDGE_UPLOADS_DIR,
      payload.files[0].name,
    );
    const decryptedZipPath = path.join(workDir, 'decrypted.zip');
    const decResult = await decryptFileAesGcm({
      inputPath: encDiskPath,
      tempOutputPath: decryptedZipPath,
      passphrase,
    });
    assert.equal(decResult.name, 'secret-docs.zip');

    const extractDir = path.join(workDir, 'extracted');
    const extracted = await extractZipFileToDir(decryptedZipPath, extractDir);
    assert.deepEqual(
      extracted.map((e) => e.remotePath),
      ['secret-docs/notes.txt'],
    );
    assert.equal(
      fs.readFileSync(path.join(extractDir, 'secret-docs/notes.txt'), 'utf8'),
      'top secret notes',
    );
  });

  it('fails cleanly for empty folders or folders where --exclude removes all files', async () => {
    const baseUrl = await ensureServer();
    const workDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'send-empty-'));
    const emptyDir = path.join(workDir, 'empty-dir');
    const filteredDir = path.join(workDir, 'filtered-dir');
    fs.mkdirSync(emptyDir, { recursive: true });
    fs.mkdirSync(filteredDir, { recursive: true });
    fs.writeFileSync(path.join(filteredDir, 'only.tmp'), 'temporary');

    const beforeTmp = new Set(listTempSendZips());

    for (const cliArgs of [
      ['send', '--zip', '--url', baseUrl, '--no-autostart', 'empty-dir'],
      [
        'send',
        '--zip',
        '--exclude',
        '*.tmp',
        '--url',
        baseUrl,
        '--no-autostart',
        'filtered-dir',
      ],
    ]) {
      const stdout = createCaptureStream();
      const stderr = createCaptureStream();
      const code = await runCli(cliArgs, {
        cwd: workDir,
        stdout,
        stderr,
        env: {},
      });
      assert.equal(code, 1);
      assert.match(stderr.getText(), /No transferable files found/);
    }

    const afterTmp = listTempSendZips().filter((n) => !beforeTmp.has(n));
    assert.deepEqual(afterTmp, []);
  });

  it('rejects implicit piped stdin when --zip is set', async () => {
    const stdin = Readable.from([Buffer.from('piped data')]);
    stdin.isTTY = false;
    const stdout = createCaptureStream();
    const stderr = createCaptureStream();

    const code = await runCli(['send', '--zip', '--no-autostart'], {
      stdin,
      stdout,
      stderr,
      env: {},
    });
    assert.equal(code, 1);
    assert.match(stderr.getText(), /Cannot combine --zip with piped stdin/);
  });

  it('cleans up temporary ZIP file on upload failure or abort', async () => {
    const workDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'send-cleanup-'));
    const folder = path.join(workDir, 'cleanup-dir');
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'data.txt'), 'hello world');

    const beforeTmp = new Set(listTempSendZips());

    // 1. Upload error cleanup
    await assert.rejects(
      () =>
        uploadPathsStreaming({
          baseUrl: 'http://127.0.0.1:1',
          inputPaths: ['cleanup-dir'],
          cwd: workDir,
          zip: true,
          fetchImpl: async () => {
            throw new Error('simulated network failure');
          },
        }),
      /simulated network failure/,
    );
    assert.deepEqual(
      listTempSendZips().filter((n) => !beforeTmp.has(n)),
      [],
    );

    // 2. AbortSignal cleanup
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(
      () =>
        uploadPathsStreaming({
          baseUrl: 'http://127.0.0.1:1',
          inputPaths: ['cleanup-dir'],
          cwd: workDir,
          zip: true,
          signal: ac.signal,
          fetchImpl: async () => {
            throw new Error('should not fetch');
          },
        }),
      /Upload cancelled/,
    );
    assert.deepEqual(
      listTempSendZips().filter((n) => !beforeTmp.has(n)),
      [],
    );
  });
});
