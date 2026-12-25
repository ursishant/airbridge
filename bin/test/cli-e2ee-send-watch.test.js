'use strict';

const { describe, it, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable, Writable } = require('node:stream');
const { pathToFileURL } = require('node:url');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-cli-e2ee-send-watch-test-'),
);
const UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_UPLOADS_DIR = UPLOADS_DIR;
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const { parseArgs, getHelpText } = require('../lib/args');
const {
  ABENC2_MAGIC,
  ABENC2_HEADER_BYTES,
  ABENC2_MIN_CHUNK_SIZE,
  GCM_TAG_BYTES,
  PBKDF2_ITERATIONS,
  SALT_BYTES,
  IV_BYTES,
  detectAbencFormat,
  encryptFileAesGcm,
  encryptStreamAesGcm,
  decryptBufferAesGcm,
  decryptFileAesGcm,
} = require('../lib/e2ee');
const { watchFiles } = require('../lib/watch');
const { runCli } = require('../airbridge');
const {
  WebSocket: WsPackageWebSocket,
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
  stream.getBuffer = () => Buffer.concat(chunks);
  stream.getText = () => Buffer.concat(chunks).toString('utf8');
  return stream;
}

async function loadFrontendE2ee() {
  if (process.features && process.features.typescript) {
    const e2eeUrl = pathToFileURL(
      path.resolve(__dirname, '../../frontend/src/utils/e2ee.ts'),
    ).href;
    return import(e2eeUrl);
  }
  return null;
}

async function waitForCondition(predicate, timeoutMs = 5000, intervalMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition.`);
}

async function withLiveServer(fn) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await fn({ baseUrl, port });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function craftRawAbenc2Payload({
  rawMetaName,
  mimeType = 'text/plain',
  bodyBytes,
  passphrase,
  chunkSize = ABENC2_MIN_CHUNK_SIZE,
}) {
  const salt = crypto.randomBytes(SALT_BYTES);
  const baseNonce = crypto.randomBytes(IV_BYTES);
  const header = Buffer.alloc(ABENC2_HEADER_BYTES);
  ABENC2_MAGIC.copy(header, 0);
  salt.copy(header, ABENC2_MAGIC.length);
  baseNonce.copy(header, ABENC2_MAGIC.length + SALT_BYTES);
  header.writeUInt32BE(chunkSize, ABENC2_MAGIC.length + SALT_BYTES + IV_BYTES);

  const key = crypto.pbkdf2Sync(
    Buffer.from(passphrase, 'utf8'),
    salt,
    PBKDF2_ITERATIONS,
    32,
    'sha256',
  );

  const deriveNonce = (idx) => {
    const n = Buffer.from(baseNonce);
    let v = BigInt(idx);
    for (let i = IV_BYTES - 1; i >= 4; i -= 1) {
      n[i] ^= Number(v & 0xffn);
      v >>= 8n;
    }
    return n;
  };
  const buildAad = (idx, isFinal) => {
    const aad = Buffer.alloc(ABENC2_HEADER_BYTES + 9);
    header.copy(aad, 0);
    aad.writeBigUInt64BE(BigInt(idx), ABENC2_HEADER_BYTES);
    aad[ABENC2_HEADER_BYTES + 8] = isFinal ? 1 : 0;
    return aad;
  };
  const encFrame = (idx, isFinal, plain) => {
    const c = crypto.createCipheriv('aes-256-gcm', key, deriveNonce(idx));
    c.setAAD(buildAad(idx, isFinal));
    return Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]);
  };

  const metaBuf = Buffer.from(
    JSON.stringify({ name: rawMetaName, mimeType }),
    'utf8',
  );
  const metaEnc = encFrame(0, false, metaBuf);
  const metaLenBuf = Buffer.alloc(4);
  metaLenBuf.writeUInt32BE(metaEnc.length, 0);
  const dataEnc = encFrame(1, true, Buffer.from(bodyBytes));
  return Buffer.concat([header, metaLenBuf, metaEnc, dataEnc]);
}

describe('CLI --encrypt argument parsing and help text', () => {
  it('parses --encrypt on send and implicit send and documents E2EE flags in help text', () => {
    const explicit = parseArgs(
      ['send', '--encrypt', './report.pdf', '--passphrase-env', 'AB_PASS'],
      {},
    );
    assert.equal(explicit.command, 'send');
    assert.equal(explicit.encrypt, true);
    assert.equal(explicit.passphraseEnv, 'AB_PASS');
    assert.deepEqual(explicit.paths, ['./report.pdf']);

    const implicit = parseArgs(['--encrypt', './notes.txt'], {});
    assert.equal(implicit.command, 'send');
    assert.equal(implicit.encrypt, true);

    const stdinSend = parseArgs(
      ['send', '--encrypt', '--name', 'dump.sql', '-'],
      {},
    );
    assert.equal(stdinSend.command, 'send');
    assert.equal(stdinSend.encrypt, true);
    assert.equal(stdinSend.name, 'dump.sql');
    assert.deepEqual(stdinSend.paths, ['-']);

    const help = getHelpText();
    assert.match(help, /--encrypt/);
    assert.match(help, /ABENC1\/ABENC2/);
  });

  it('rejects invalid --encrypt combinations and updates --resume decryption error text for ABENC1/ABENC2', () => {
    assert.throws(
      () => parseArgs(['send', '--encrypt', '--decrypt', './a.txt'], {}),
      /Cannot combine --encrypt with --decrypt or --keep-encrypted/,
    );
    assert.throws(
      () => parseArgs(['send', '--encrypt', '--keep-encrypted', './a.txt'], {}),
      /Cannot combine --encrypt with --decrypt or --keep-encrypted/,
    );
    assert.throws(
      () => parseArgs(['get', '--encrypt', 'a.txt'], {}),
      /--encrypt is only valid with the "send" command/,
    );
    assert.throws(
      () => parseArgs(['watch', '--encrypt'], {}),
      /--encrypt is only valid with the "send" command/,
    );
    assert.throws(
      () => parseArgs(['get', '--resume', '--decrypt', 'a.txt.abenc'], {}),
      /ABENC1\/ABENC2/,
    );
  });
});

describe('ABENC2 CLI encryption helpers (encryptFileAesGcm & encryptStreamAesGcm)', () => {
  it('encrypts multi-chunk, exact-multiple, and empty files byte-compatibly with frontend/src/utils/e2ee.ts', async () => {
    const workDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'enc-unit-'));
    const passphrase = 'correct-horse-battery-staple';
    const frontendE2ee = await loadFrontendE2ee();

    const testCases = [
      {
        name: 'empty.txt',
        bytes: Buffer.alloc(0),
        chunkSize: ABENC2_MIN_CHUNK_SIZE,
      },
      {
        name: 'exact-two-chunks.bin',
        bytes: crypto.randomBytes(ABENC2_MIN_CHUNK_SIZE * 2),
        chunkSize: ABENC2_MIN_CHUNK_SIZE,
      },
      {
        name: 'multi-chunk-notes.txt',
        bytes: crypto.randomBytes(ABENC2_MIN_CHUNK_SIZE * 2 + 317),
        chunkSize: ABENC2_MIN_CHUNK_SIZE,
      },
    ];

    for (const tc of testCases) {
      const inPath = path.join(workDir, tc.name);
      const outPath = path.join(workDir, `${tc.name}.abenc`);
      fs.writeFileSync(inPath, tc.bytes);

      const enc = await encryptFileAesGcm({
        inputPath: inPath,
        outputPath: outPath,
        passphrase,
        originalName: tc.name,
        mimeType: 'application/octet-stream',
        plaintextChunkSize: tc.chunkSize,
      });

      assert.equal(enc.encryptedName, `${tc.name}.abenc`);
      assert.equal(enc.plaintextBytes, tc.bytes.length);

      if (process.platform !== 'win32') {
        const mode = fs.statSync(outPath).mode & 0o777;
        assert.equal(mode, 0o600);
      }

      const encryptedBuf = fs.readFileSync(outPath);
      assert.equal(detectAbencFormat(encryptedBuf), 'ABENC2');

      // Decrypt with CLI buffer and file decryptors
      const cliDecBuf = await decryptBufferAesGcm(
        encryptedBuf,
        passphrase,
        enc.encryptedName,
      );
      assert.equal(cliDecBuf.name, tc.name);
      assert.deepEqual(cliDecBuf.bytes, tc.bytes);

      const cliDecFilePath = path.join(workDir, `dec-${tc.name}`);
      const cliDecFile = await decryptFileAesGcm({
        inputPath: outPath,
        tempOutputPath: cliDecFilePath,
        passphrase,
        fallbackName: enc.encryptedName,
      });
      assert.equal(cliDecFile.name, tc.name);
      assert.deepEqual(fs.readFileSync(cliDecFilePath), tc.bytes);

      // Cross-verify against frontend/src/utils/e2ee.ts on Node 22+
      if (frontendE2ee) {
        const frontendDec = await frontendE2ee.decryptBufferAesGcm(
          new Uint8Array(encryptedBuf),
          passphrase,
          enc.encryptedName,
        );
        assert.equal(frontendDec.name, tc.name);
        assert.deepEqual(Buffer.from(frontendDec.bytes), tc.bytes);
      }
    }
  });

  it('encrypts streams (empty, exact multiple, and irregular chunk boundaries) compatibly with ABENC2', async () => {
    const workDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'enc-stream-'));
    const passphrase = 'stream-passphrase-2026';
    const frontendE2ee = await loadFrontendE2ee();

    const cases = [
      { name: 'empty.sql', chunks: [] },
      {
        name: 'exact.sql',
        chunks: [
          crypto.randomBytes(500),
          crypto.randomBytes(524),
          crypto.randomBytes(1024),
        ],
      },
      {
        name: 'dump.sql',
        chunks: [
          Buffer.from('-- header\n'),
          crypto.randomBytes(2500),
          Buffer.from('\n-- footer\n'),
        ],
      },
    ];

    for (const tc of cases) {
      const expected = Buffer.concat(tc.chunks);
      const outPath = path.join(workDir, `${tc.name}.abenc`);
      const inputStream = Readable.from(tc.chunks);

      const enc = await encryptStreamAesGcm({
        inputStream,
        outputPath: outPath,
        passphrase,
        originalName: tc.name,
        plaintextChunkSize: ABENC2_MIN_CHUNK_SIZE,
      });

      assert.equal(enc.encryptedName, `${tc.name}.abenc`);
      assert.equal(enc.plaintextBytes, expected.length);

      if (process.platform !== 'win32') {
        const mode = fs.statSync(outPath).mode & 0o777;
        assert.equal(mode, 0o600);
      }

      const encryptedBuf = fs.readFileSync(outPath);
      const expectedNumFrames = Math.max(
        1,
        Math.ceil(expected.length / ABENC2_MIN_CHUNK_SIZE),
      );
      const metaCipherLen = encryptedBuf.readUInt32BE(ABENC2_HEADER_BYTES);
      assert.equal(
        encryptedBuf.length,
        ABENC2_HEADER_BYTES +
          4 +
          metaCipherLen +
          expected.length +
          expectedNumFrames * GCM_TAG_BYTES,
      );

      const dec = await decryptBufferAesGcm(
        encryptedBuf,
        passphrase,
        enc.encryptedName,
      );
      assert.equal(dec.name, tc.name);
      assert.deepEqual(dec.bytes, expected);

      if (frontendE2ee) {
        const frontendDec = await frontendE2ee.decryptBufferAesGcm(
          new Uint8Array(encryptedBuf),
          passphrase,
          enc.encryptedName,
        );
        assert.equal(frontendDec.name, tc.name);
        assert.deepEqual(Buffer.from(frontendDec.bytes), expected);
      }
    }
  });

  it('cleans up partial output file on AbortSignal cancellation and surfaces actionable ENOSPC error', async () => {
    const workDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'enc-err-'));
    const inPath = path.join(workDir, 'big.bin');
    fs.writeFileSync(inPath, crypto.randomBytes(ABENC2_MIN_CHUNK_SIZE * 3));

    const ac = new AbortController();
    ac.abort();
    const abortedOut = path.join(workDir, 'aborted.abenc');
    await assert.rejects(
      () =>
        encryptFileAesGcm({
          inputPath: inPath,
          outputPath: abortedOut,
          passphrase: 'secret',
          signal: ac.signal,
        }),
      (err) => err && err.name === 'AbortError',
    );
    assert.equal(fs.existsSync(abortedOut), false);

    // Simulate ENOSPC during write
    const origOpen = fs.promises.open;
    const enospcOut = path.join(workDir, 'enospc.abenc');
    fs.promises.open = async (target, flags, mode) => {
      const handle = await origOpen(target, flags, mode);
      if (target === enospcOut) {
        const origWrite = handle.write.bind(handle);
        let calls = 0;
        handle.write = async (...args) => {
          calls += 1;
          if (calls >= 2) {
            const err = new Error('no space left on device');
            err.code = 'ENOSPC';
            throw err;
          }
          return origWrite(...args);
        };
      }
      return handle;
    };

    try {
      await assert.rejects(
        () =>
          encryptFileAesGcm({
            inputPath: inPath,
            outputPath: enospcOut,
            passphrase: 'secret',
            originalName: 'big.bin',
            plaintextChunkSize: ABENC2_MIN_CHUNK_SIZE,
          }),
        (err) =>
          err &&
          err.code === 'ENOSPC' &&
          /Insufficient disk space in temporary storage/i.test(err.message),
      );
      assert.equal(fs.existsSync(enospcOut), false);
    } finally {
      fs.promises.open = origOpen;
    }
  });
});

describe('Live server E2E: airbridge send --encrypt and airbridge watch auto-decryption', () => {
  beforeEach(() => {
    fs.rmSync(UPLOADS_DIR, { recursive: true, force: true });
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
  });

  it('encrypts files, nested folders with --exclude, and stdin; bypasses /api/host/stage; decrypts cleanly via get and frontend', async () => {
    await withLiveServer(async ({ baseUrl }) => {
      const workDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'send-e2e-'));
      const passphrase = 'super-secret-e2ee-passphrase';
      const passFile = path.join(workDir, 'key.txt');
      fs.writeFileSync(passFile, `${passphrase}\n`, 'utf8');

      // Prepare nested folder with excluded and hidden files
      const reportsDir = path.join(workDir, 'reports');
      fs.mkdirSync(path.join(reportsDir, 'q1'), { recursive: true });
      const summaryBytes = Buffer.from('Q1 confidential summary\n', 'utf8');
      const dataBytes = crypto.randomBytes(4096);
      fs.writeFileSync(
        path.join(reportsDir, 'q1', 'summary.txt'),
        summaryBytes,
      );
      fs.writeFileSync(path.join(reportsDir, 'data.bin'), dataBytes);
      fs.writeFileSync(path.join(reportsDir, 'ignore.tmp'), 'temporary');
      fs.writeFileSync(path.join(reportsDir, '.hidden'), 'dotfile');

      const seenTempDirs = [];
      let stageCalled = false;
      const wrappedFetch = async (url, init) => {
        if (String(url).includes('/api/host/stage')) {
          stageCalled = true;
        }
        return fetch(url, init);
      };

      // 1. Send encrypted folder with --exclude
      const stdout1 = createCaptureStream();
      const stderr1 = createCaptureStream();
      const code1 = await runCli(
        [
          'send',
          '--encrypt',
          reportsDir,
          '--exclude',
          '*.tmp',
          '--url',
          baseUrl,
          '--passphrase-env',
          'AB_E2EE_KEY',
          '--no-progress',
        ],
        {
          stdout: stdout1,
          stderr: stderr1,
          env: { AB_E2EE_KEY: passphrase },
          fetchImpl: wrappedFetch,
          e2eeChunkSize: ABENC2_MIN_CHUNK_SIZE,
          onTempEncryptDirCreated: (dir) => {
            seenTempDirs.push(dir);
            if (process.platform !== 'win32') {
              assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
            }
          },
        },
      );
      assert.equal(code1, 0, stderr1.getText());
      assert.equal(stageCalled, false, '/api/host/stage must never be called');
      assert.equal(seenTempDirs.length, 1);
      assert.equal(
        fs.existsSync(seenTempDirs[0]),
        false,
        'temp directory must be cleaned up after send',
      );
      assert.equal(stdout1.getText().includes(passphrase), false);
      assert.equal(stderr1.getText().includes(passphrase), false);

      // Verify encrypted files on server (no plaintext, excluded .tmp absent)
      const serverSummaryEnc = path.join(
        UPLOADS_DIR,
        'reports',
        'q1',
        'summary.txt.abenc',
      );
      assert.equal(fs.existsSync(serverSummaryEnc), true);
      assert.equal(
        fs.existsSync(path.join(UPLOADS_DIR, 'reports', 'ignore.tmp.abenc')),
        false,
      );
      const rawServerCipher = fs.readFileSync(serverSummaryEnc);
      assert.equal(detectAbencFormat(rawServerCipher), 'ABENC2');
      assert.equal(rawServerCipher.includes(summaryBytes), false);

      // 2. Send encrypted piped stdin with --name and --passphrase-file
      const stdinPayload = Buffer.from(
        'SELECT * FROM secrets;\n'.repeat(120),
        'utf8',
      );
      const stdinStream = Readable.from([
        stdinPayload.subarray(0, 500),
        stdinPayload.subarray(500),
      ]);
      stdinStream.isTTY = false;

      const stdout2 = createCaptureStream();
      const stderr2 = createCaptureStream();
      const code2 = await runCli(
        [
          'send',
          '--encrypt',
          '--name',
          'dump.sql',
          '--passphrase-file',
          passFile,
          '--url',
          baseUrl,
          '--no-progress',
        ],
        {
          stdin: stdinStream,
          stdout: stdout2,
          stderr: stderr2,
          env: {},
          fetchImpl: wrappedFetch,
          e2eeChunkSize: ABENC2_MIN_CHUNK_SIZE,
          onTempEncryptDirCreated: (dir) => seenTempDirs.push(dir),
        },
      );
      assert.equal(code2, 0, stderr2.getText());
      assert.equal(seenTempDirs.length, 2);
      assert.equal(fs.existsSync(seenTempDirs[1]), false);
      assert.equal(
        fs.existsSync(path.join(UPLOADS_DIR, 'dump.sql.abenc')),
        true,
      );

      // 3. Download and decrypt both via `airbridge get`
      const outDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'get-e2e-'));
      const stdout3 = createCaptureStream();
      const stderr3 = createCaptureStream();
      const code3 = await runCli(
        [
          'get',
          '--all',
          '--out',
          outDir,
          '--url',
          baseUrl,
          '--passphrase-env',
          'AB_E2EE_KEY',
          '--no-progress',
        ],
        {
          stdout: stdout3,
          stderr: stderr3,
          env: { AB_E2EE_KEY: passphrase },
        },
      );
      assert.equal(code3, 0, stderr3.getText());
      assert.deepEqual(
        fs.readFileSync(path.join(outDir, 'reports', 'q1', 'summary.txt')),
        summaryBytes,
      );
      assert.deepEqual(
        fs.readFileSync(path.join(outDir, 'reports', 'data.bin')),
        dataBytes,
      );
      assert.deepEqual(
        fs.readFileSync(path.join(outDir, 'dump.sql')),
        stdinPayload,
      );

      // 4. Verify frontend/src/utils/e2ee.ts decrypts server payload cleanly
      const frontendE2ee = await loadFrontendE2ee();
      if (frontendE2ee) {
        const dumpCipher = fs.readFileSync(
          path.join(UPLOADS_DIR, 'dump.sql.abenc'),
        );
        const frontDec = await frontendE2ee.decryptBufferAesGcm(
          new Uint8Array(dumpCipher),
          passphrase,
          'dump.sql.abenc',
        );
        assert.equal(frontDec.name, 'dump.sql');
        assert.deepEqual(Buffer.from(frontDec.bytes), stdinPayload);
      }
    });
  });

  it('cleans up temp directory when upload fails or is aborted via signal', async () => {
    await withLiveServer(async ({ baseUrl }) => {
      const workDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'cleanup-e2e-'));
      const filePath = path.join(workDir, 'secret.txt');
      fs.writeFileSync(filePath, 'top secret content');

      // Failure during upload
      let failedTempDir = null;
      const stderrFail = createCaptureStream();
      const codeFail = await runCli(
        [
          'send',
          '--encrypt',
          filePath,
          '--url',
          baseUrl,
          '--passphrase',
          'pw123',
          '--no-progress',
        ],
        {
          stdout: createCaptureStream(),
          stderr: stderrFail,
          env: {},
          onTempEncryptDirCreated: (dir) => {
            failedTempDir = dir;
          },
          fetchImpl: async (url, init) => {
            if (String(url).includes('/api/upload')) {
              throw new Error('Simulated network failure');
            }
            return fetch(url, init);
          },
        },
      );
      assert.equal(codeFail, 1);
      assert.ok(failedTempDir);
      assert.equal(
        fs.existsSync(failedTempDir),
        false,
        'temp dir must be removed after upload failure',
      );

      // Abort via signal during upload
      let abortedTempDir = null;
      const ac = new AbortController();
      const codeAbort = await runCli(
        [
          'send',
          '--encrypt',
          filePath,
          '--url',
          baseUrl,
          '--passphrase',
          'pw123',
          '--no-progress',
        ],
        {
          stdout: createCaptureStream(),
          stderr: createCaptureStream(),
          env: {},
          signal: ac.signal,
          onTempEncryptDirCreated: (dir) => {
            abortedTempDir = dir;
          },
          fetchImpl: async (url, init) => {
            if (String(url).includes('/api/upload')) {
              ac.abort();
              const err = new Error('Upload cancelled.');
              err.name = 'AbortError';
              err.code = 'ABORT_ERR';
              throw err;
            }
            return fetch(url, init);
          },
        },
      );
      assert.equal(codeAbort, 1);
      assert.ok(abortedTempDir);
      assert.equal(
        fs.existsSync(abortedTempDir),
        false,
        'temp dir must be removed after abort',
      );
    });
  });

  it('auto-decrypts incoming .abenc files in airbridge watch and preserves raw ciphertext with --keep-encrypted', async () => {
    await withLiveServer(async ({ baseUrl }) => {
      const workDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'watch-e2e-'));
      const inboxDecrypt = path.join(workDir, 'inbox-decrypt');
      const inboxKeep = path.join(workDir, 'inbox-keep');
      fs.mkdirSync(inboxDecrypt, { recursive: true });
      fs.mkdirSync(inboxKeep, { recursive: true });

      const passphrase = 'watch-auto-decrypt-key';
      const secretFile = path.join(workDir, 'invoice.txt');
      const secretBytes = Buffer.from('Invoice #42: $1000\n', 'utf8');
      fs.writeFileSync(secretFile, secretBytes);

      const watchDecryptAbort = new AbortController();
      const watchKeepAbort = new AbortController();
      const watchDecryptStdout = createCaptureStream();
      const watchDecryptStderr = createCaptureStream();
      const watchKeepStdout = createCaptureStream();
      const watchKeepStderr = createCaptureStream();

      const watchDecryptPromise = runCli(
        [
          'watch',
          '--out',
          inboxDecrypt,
          '--url',
          baseUrl,
          '--passphrase-env',
          'AB_WATCH_PASS',
          '--json',
        ],
        {
          stdout: watchDecryptStdout,
          stderr: watchDecryptStderr,
          env: { AB_WATCH_PASS: passphrase },
          WebSocketImpl: WsPackageWebSocket,
          signal: watchDecryptAbort.signal,
        },
      );

      const watchKeepPromise = runCli(
        [
          'watch',
          '--out',
          inboxKeep,
          '--url',
          baseUrl,
          '--keep-encrypted',
          '--json',
        ],
        {
          stdout: watchKeepStdout,
          stderr: watchKeepStderr,
          env: {},
          WebSocketImpl: WsPackageWebSocket,
          signal: watchKeepAbort.signal,
        },
      );

      await waitForCondition(
        () =>
          watchDecryptStdout.getText().includes('"type":"connected"') &&
          watchKeepStdout.getText().includes('"type":"connected"'),
      );

      // Send encrypted file while both watchers are connected
      const sendCode = await runCli(
        [
          'send',
          '--encrypt',
          secretFile,
          '--url',
          baseUrl,
          '--passphrase-env',
          'AB_WATCH_PASS',
          '--no-progress',
        ],
        {
          stdout: createCaptureStream(),
          stderr: createCaptureStream(),
          env: { AB_WATCH_PASS: passphrase },
        },
      );
      assert.equal(sendCode, 0);

      await waitForCondition(
        () =>
          watchDecryptStdout.getText().includes('"type":"file_received"') &&
          watchKeepStdout.getText().includes('"type":"file_received"'),
      );

      watchDecryptAbort.abort();
      watchKeepAbort.abort();
      assert.equal(await watchDecryptPromise, 0, watchDecryptStderr.getText());
      assert.equal(await watchKeepPromise, 0, watchKeepStderr.getText());

      // Auto-decrypted watcher wrote plaintext invoice.txt and cleaned up .abenc
      assert.deepEqual(
        fs.readFileSync(path.join(inboxDecrypt, 'invoice.txt')),
        secretBytes,
      );
      assert.deepEqual(fs.readdirSync(inboxDecrypt), ['invoice.txt']);
      const decryptEvents = watchDecryptStdout
        .getText()
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      const receivedEvt = decryptEvents.find((e) => e.type === 'file_received');
      assert.equal(receivedEvt.decrypted, true);
      assert.equal(receivedEvt.remotePath, 'invoice.txt.abenc');
      assert.equal(watchDecryptStdout.getText().includes(passphrase), false);

      // --keep-encrypted watcher saved raw ABENC2 ciphertext
      const keptPath = path.join(inboxKeep, 'invoice.txt.abenc');
      assert.equal(fs.existsSync(keptPath), true);
      assert.equal(detectAbencFormat(fs.readFileSync(keptPath)), 'ABENC2');
      assert.equal(fs.existsSync(path.join(inboxKeep, 'invoice.txt')), false);
    });
  });

  it('supports watch --rename on colliding decrypted files and rejects path-traversal metadata', async () => {
    const workDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'watch-edge-'));
    const outDir = path.join(workDir, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'note.txt'), 'existing file');

    const passphrase = 'edge-passphrase';
    const goodPayload = craftRawAbenc2Payload({
      rawMetaName: 'note.txt',
      bodyBytes: Buffer.from('new decrypted content'),
      passphrase,
    });
    const evilPayload = craftRawAbenc2Payload({
      rawMetaName: '../../escape.txt',
      bodyBytes: Buffer.from('evil'),
      passphrase,
    });

    const received = [];
    const errors = [];
    const ac = new AbortController();

    class FakeWs {
      constructor() {
        this.listeners = new Map();
        setImmediate(() => {
          this.emit('message', {
            data: JSON.stringify({ type: 'init', clientId: 'w1' }),
          });
          this.emit('message', {
            data: JSON.stringify({
              type: 'files_uploaded',
              files: ['note.txt.abenc', 'evil.abenc'],
              sender: 'Sender',
            }),
          });
        });
      }
      addEventListener(type, fn) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type).add(fn);
      }
      removeEventListener(type, fn) {
        this.listeners.get(type)?.delete(fn);
      }
      emit(type, payload) {
        for (const fn of this.listeners.get(type) || []) fn(payload);
      }
      close() {}
    }

    const watchPromise = watchFiles({
      baseUrl: 'http://127.0.0.1:5050',
      outDir,
      rename: true,
      passphrase,
      WebSocketImpl: FakeWs,
      signal: ac.signal,
      fetchImpl: async (url) => {
        const buf = String(url).includes('evil.abenc')
          ? evilPayload
          : goodPayload;
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          body: {
            async *[Symbol.asyncIterator]() {
              yield buf;
            },
          },
        };
      },
      onFileReceived: (evt) => received.push(evt),
      onFileError: (evt) => errors.push(evt),
    });

    await waitForCondition(() => received.length === 1 && errors.length === 1);
    ac.abort();
    await watchPromise;

    assert.equal(received[0].decrypted, true);
    assert.equal(received[0].renamed, true);
    assert.equal(path.basename(received[0].localPath), 'note (1).txt');
    assert.equal(
      fs.readFileSync(path.join(outDir, 'note (1).txt'), 'utf8'),
      'new decrypted content',
    );
    assert.equal(
      fs.readFileSync(path.join(outDir, 'note.txt'), 'utf8'),
      'existing file',
    );

    assert.match(errors[0].error.message, /Unsafe path traversal segment/);
    assert.equal(
      fs.existsSync(path.resolve(outDir, '../../escape.txt')),
      false,
    );
    assert.deepEqual(fs.readdirSync(outDir).sort(), [
      'note (1).txt',
      'note.txt',
    ]);
  });
});
