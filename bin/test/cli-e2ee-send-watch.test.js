'use strict';

const { describe, it, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { Readable, Writable } = require('node:stream');
const { pathToFileURL } = require('node:url');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-cli-e2ee-send-watch-test-'),
);
const UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
const DATA_DIR = path.join(TEST_ROOT_DIR, 'data');
process.env.AIRBRIDGE_UPLOADS_DIR = UPLOADS_DIR;
process.env.AIRBRIDGE_DATA_DIR = DATA_DIR;

const { parseArgs, getHelpText } = require('../lib/args');
const {
  ABENC2_MAGIC,
  detectAbencFormat,
  calculateAbenc2EncryptedSize,
  createAbenc2EncryptionSession,
  encryptAbenc2FileRange,
  encryptBufferAesGcm,
  createAbenc2StreamEncryptor,
  decryptFileAesGcm,
  resolvePassphrase,
} = require('../lib/e2ee');
const { watchFiles } = require('../lib/watch');
const { runCli } = require('../airbridge');

const { app, server, stateStore } = require('../../server/index');
const {
  WebSocket: WsPackageWebSocket,
} = require('../../server/node_modules/ws');

after(async () => {
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

beforeEach(() => {
  fs.rmSync(UPLOADS_DIR, { recursive: true, force: true });
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
});

function assertBuffersEqual(actual, expected) {
  const actualBuf = Buffer.isBuffer(actual) ? actual : Buffer.from(actual);
  const expectedBuf = Buffer.isBuffer(expected)
    ? expected
    : Buffer.from(expected);
  assert.equal(actualBuf.length, expectedBuf.length);
  assert.ok(actualBuf.equals(expectedBuf));
}

async function decryptBufferViaFile(cipherBytes, passphrase, fallbackName) {
  const tmpDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'abenc2-dec-'));
  const encPath = path.join(tmpDir, 'payload.abenc');
  const decPath = path.join(tmpDir, 'out.bin');
  fs.writeFileSync(encPath, cipherBytes);
  const result = await decryptFileAesGcm({
    inputPath: encPath,
    tempOutputPath: decPath,
    passphrase,
    fallbackName,
  });
  return {
    ...result,
    bytes: fs.readFileSync(decPath),
  };
}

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

function createPipedStdin(chunks) {
  const list = Array.isArray(chunks) ? chunks : [chunks];
  const stream = Readable.from(list);
  stream.isTTY = false;
  return stream;
}

async function waitForCondition(predicate, timeoutMs = 6000, intervalMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition.`);
}

async function withLiveHttpServer(fn) {
  const srv = http.createServer(app);
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await fn({ baseUrl, port });
  } finally {
    if (typeof srv.closeAllConnections === 'function') {
      srv.closeAllConnections();
    }
    await new Promise((resolve) => srv.close(resolve));
  }
}

async function withLiveHttpAndWsServer(fn) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await fn({ baseUrl, port });
  } finally {
    if (typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
    await new Promise((resolve) => server.close(resolve));
  }
}

async function loadFrontendE2eeIfSupported() {
  if (!(process.features && process.features.typescript)) {
    return null;
  }
  const e2eeUrl = pathToFileURL(
    path.resolve(__dirname, '../../frontend/src/utils/e2ee.ts'),
  ).href;
  return import(e2eeUrl);
}

describe('ABENC2 CLI encryption primitives & browser interoperability', () => {
  it('round-trips 0-byte, small, exact-chunk-boundary, multi-chunk, and Unicode payloads', async () => {
    const chunkSize = 1024;
    const frontendE2ee = await loadFrontendE2eeIfSupported();

    const cases = [
      {
        name: 'empty.txt',
        mimeType: 'text/plain',
        bytes: Buffer.alloc(0),
        passphrase: 'empty-file-passphrase',
      },
      {
        name: 'exact-boundary.bin',
        mimeType: 'application/octet-stream',
        bytes: crypto.randomBytes(chunkSize),
        passphrase: 'exact-boundary-pass',
      },
      {
        name: 'multi-chunk-日本語.dat',
        mimeType: 'application/octet-stream',
        bytes: crypto.randomBytes(chunkSize * 3 + 173),
        passphrase: 'p@ss with spaces & unicode 🔑',
      },
    ];

    for (const sample of cases) {
      const encrypted = await encryptBufferAesGcm(
        sample.bytes,
        sample.passphrase,
        {
          name: sample.name,
          mimeType: sample.mimeType,
          plaintextChunkSize: chunkSize,
        },
      );

      assert.equal(encrypted.encryptedName, `${sample.name}.abenc`);
      assert.equal(detectAbencFormat(encrypted.bytes), 'ABENC2');
      assert.ok(encrypted.bytes.subarray(0, 6).equals(ABENC2_MAGIC));

      // Decrypt with CLI streaming file helper
      const tmpDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'abenc2-rt-'));
      const encPath = path.join(tmpDir, encrypted.encryptedName);
      const decPath = path.join(tmpDir, 'out.bin');
      fs.writeFileSync(encPath, encrypted.bytes);
      const fileDecrypted = await decryptFileAesGcm({
        inputPath: encPath,
        tempOutputPath: decPath,
        passphrase: sample.passphrase,
        fallbackName: encrypted.encryptedName,
      });
      assert.equal(fileDecrypted.name, sample.name);
      assert.equal(fileDecrypted.mimeType, sample.mimeType);
      assert.equal(fileDecrypted.bytesWritten, sample.bytes.length);
      assertBuffersEqual(fs.readFileSync(decPath), sample.bytes);

      // Bidirectional compatibility with frontend/src/utils/e2ee.ts on Node 22+
      if (frontendE2ee) {
        const browserDec = await frontendE2ee.decryptBufferAesGcm(
          new Uint8Array(encrypted.bytes),
          sample.passphrase,
          encrypted.encryptedName,
        );
        assert.equal(browserDec.name, sample.name);
        assert.equal(browserDec.mimeType, sample.mimeType);
        assertBuffersEqual(browserDec.bytes, sample.bytes);
      }
    }
  });

  it('encryptAbenc2FileRange slices unaligned virtual byte ranges identically to full encryption', async () => {
    const tmpDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'abenc2-range-'));
    const plainBytes = crypto.randomBytes(4096 + 519);
    const plainPath = path.join(tmpDir, 'range-sample.bin');
    fs.writeFileSync(plainPath, plainBytes);

    const passphrase = 'range-test-passphrase';
    const session = await createAbenc2EncryptionSession({
      name: 'range-sample.bin',
      plainFileSize: plainBytes.length,
      passphrase,
      plaintextChunkSize: 1024,
    });

    const fh = await fs.promises.open(plainPath, 'r');
    try {
      const fullCipher = await encryptAbenc2FileRange(
        fh,
        session,
        0,
        session.totalEncryptedSize,
      );
      assert.equal(fullCipher.length, session.totalEncryptedSize);

      // Slice with intentionally odd, unaligned step size (137 bytes) spanning prefix + frames
      const slicedParts = [];
      for (let pos = 0; pos < session.totalEncryptedSize; pos += 137) {
        const end = Math.min(session.totalEncryptedSize, pos + 137);
        const part = await encryptAbenc2FileRange(fh, session, pos, end);
        assert.equal(part.length, end - pos);
        slicedParts.push(part);
      }
      const reassembled = Buffer.concat(slicedParts);
      assert.ok(reassembled.equals(fullCipher));

      const decrypted = await decryptBufferViaFile(
        reassembled,
        passphrase,
        session.encryptedName,
      );
      assert.equal(decrypted.name, 'range-sample.bin');
      assertBuffersEqual(decrypted.bytes, plainBytes);
    } finally {
      await fh.close();
    }
  });

  it('createAbenc2StreamEncryptor produces valid ABENC2 for 0-byte, exact-boundary, and fragmented streams', async () => {
    const passphrase = 'stream-encryptor-pass';
    const frontendE2ee = await loadFrontendE2eeIfSupported();

    for (const totalLen of [0, 1, 1024, 1025, 3500]) {
      const plain = crypto.randomBytes(totalLen);
      const enc = await createAbenc2StreamEncryptor({
        name: `stream-${totalLen}.bin`,
        passphrase,
        plaintextChunkSize: 1024,
      });
      const out = [enc.prefixBytes];
      // Feed in small irregular slices
      for (let i = 0; i < plain.length; i += 193) {
        const frames = enc.pushPlaintext(
          plain.subarray(i, Math.min(plain.length, i + 193)),
        );
        out.push(...frames);
      }
      out.push(enc.finish());
      const cipher = Buffer.concat(out);

      const dec = await decryptBufferViaFile(
        cipher,
        passphrase,
        enc.encryptedName,
      );
      assert.equal(dec.name, `stream-${totalLen}.bin`);
      assertBuffersEqual(dec.bytes, plain);

      if (frontendE2ee) {
        const browserDec = await frontendE2ee.decryptBufferAesGcm(
          new Uint8Array(cipher),
          passphrase,
          enc.encryptedName,
        );
        assert.equal(browserDec.name, `stream-${totalLen}.bin`);
        assertBuffersEqual(browserDec.bytes, plain);
      }
    }
  });
});

describe('CLI --encrypt argument parsing & validation', () => {
  it('parses --encrypt on send, documents it in help text, and updates --resume guard message', () => {
    const sendEnc = parseArgs(
      ['send', '--encrypt', '--passphrase-env', 'AB_PASS', 'secret.txt'],
      {},
    );
    assert.equal(sendEnc.command, 'send');
    assert.equal(sendEnc.encrypt, true);
    assert.equal(sendEnc.passphraseEnv, 'AB_PASS');

    const implicitSend = parseArgs(['--encrypt', 'secret.txt'], {});
    assert.equal(implicitSend.command, 'send');
    assert.equal(implicitSend.encrypt, true);

    assert.throws(
      () => parseArgs(['get', '--encrypt', 'secret.txt'], {}),
      /--encrypt is only supported with "send"/,
    );
    assert.throws(
      () => parseArgs(['watch', '--encrypt'], {}),
      /--encrypt is only supported with "send"/,
    );

    assert.throws(
      () => parseArgs(['get', '--resume', '--decrypt', 'a.abenc'], {}),
      (err) =>
        /Cannot combine --resume with decryption/.test(err.message) &&
        !/ABENC1/.test(err.message),
    );

    const help = getHelpText();
    assert.match(help, /--encrypt/);
    assert.match(help, /ABENC1\/ABENC2/);
  });

  it('fails fast when --encrypt is used with piped stdin without a non-interactive passphrase source', async () => {
    const stdout = createCaptureStream();
    const stderr = createCaptureStream();
    const code = await runCli(
      ['send', '--encrypt', '--name', 'pipe.txt', '-'],
      {
        stdin: createPipedStdin(Buffer.from('sensitive data')),
        stdout,
        stderr,
        env: {},
      },
    );
    assert.equal(code, 1);
    assert.match(
      stderr.getText(),
      /Cannot prompt for an encryption passphrase when reading piped stdin/,
    );
  });
});

describe('Live server E2E: airbridge send --encrypt & airbridge watch auto-decrypt', () => {
  it('encrypts single file, multi-file folder (bypassing /api/host/stage), large parallel file, and piped stdin', async () => {
    const frontendE2ee = await loadFrontendE2eeIfSupported();
    const passphrase = 'super-secret-e2ee-passphrase-42';
    const srcDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'send-src-'));
    const outDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'get-out-'));

    // 1. Single file & nested folder
    const singleFile = path.join(srcDir, 'report.txt');
    const singleContent = Buffer.from(
      'Confidential quarterly numbers: 987654321\n',
      'utf8',
    );
    fs.writeFileSync(singleFile, singleContent);

    const folderDir = path.join(srcDir, 'docs');
    fs.mkdirSync(path.join(folderDir, 'nested'), { recursive: true });
    const nestedFile = path.join(folderDir, 'nested', 'plan.md');
    const nestedContent = Buffer.from('# Secret Launch Plan\nTop secret.\n');
    fs.writeFileSync(nestedFile, nestedContent);

    // 2. Large file to exercise uploadFileParallel with unaligned chunk boundaries
    const largeFile = path.join(srcDir, 'archive.bin');
    const largeContent = crypto.randomBytes(10 * 1024 + 333);
    fs.writeFileSync(largeFile, largeContent);

    await withLiveHttpServer(async ({ baseUrl }) => {
      // Spy on fetch to assert /api/host/stage is NEVER called when --encrypt is active
      let stageCalls = 0;
      let parallelCalls = 0;
      const wrappedFetch = async (url, init) => {
        const urlStr = String(url);
        if (urlStr.includes('/api/host/stage')) {
          stageCalls += 1;
        }
        if (urlStr.includes('/api/upload-parallel')) {
          parallelCalls += 1;
        }
        return fetch(url, init);
      };

      // Send single file + folder + large file with --encrypt and --qr
      const sendOut = createCaptureStream();
      const sendErr = createCaptureStream();
      const sendCode = await runCli(
        [
          'send',
          '--encrypt',
          '--passphrase-env',
          'AB_SEND_PASS',
          '--url',
          baseUrl,
          '--no-autostart',
          '--no-progress',
          '--qr',
          '--json',
          singleFile,
          folderDir,
          largeFile,
        ],
        {
          stdout: sendOut,
          stderr: sendErr,
          env: { AB_SEND_PASS: passphrase },
          fetchImpl: wrappedFetch,
          parallelThresholdBytes: 4096,
          chunkSizeBytes: 1500, // intentionally unaligned with abencChunkSize
          abencChunkSize: 2048,
        },
      );

      assert.equal(sendCode, 0, `send stderr: ${sendErr.getText()}`);
      assert.equal(
        stageCalls,
        0,
        '/api/host/stage must be bypassed for --encrypt',
      );
      assert.ok(
        parallelCalls > 1,
        'Expected uploadFileParallel to be exercised',
      );

      // Passphrase must never leak into stdout or stderr
      assert.ok(!sendOut.getText().includes(passphrase));
      assert.ok(!sendErr.getText().includes(passphrase));

      const sendJson = JSON.parse(sendOut.getText());
      assert.ok(sendJson.shareLink && sendJson.shareLink.url);

      // Verify stored files on server are .abenc ABENC2 ciphertext with zero plaintext
      const storedSingle = path.join(UPLOADS_DIR, 'report.txt.abenc');
      const storedNested = path.join(
        UPLOADS_DIR,
        'docs',
        'nested',
        'plan.md.abenc',
      );
      const storedLarge = path.join(UPLOADS_DIR, 'archive.bin.abenc');
      for (const p of [storedSingle, storedNested, storedLarge]) {
        assert.ok(fs.existsSync(p), `Expected encrypted file on server: ${p}`);
        assert.equal(detectAbencFormat(fs.readFileSync(p)), 'ABENC2');
      }
      assert.ok(
        !fs.readFileSync(storedSingle).includes(singleContent),
        'Plaintext bytes must not exist in encrypted payload',
      );

      // Decrypt in browser module (frontend/src/utils/e2ee.ts) if Node 22+
      if (frontendE2ee) {
        const decLargeBrowser = await frontendE2ee.decryptBufferAesGcm(
          new Uint8Array(fs.readFileSync(storedLarge)),
          passphrase,
          'archive.bin.abenc',
        );
        assert.equal(decLargeBrowser.name, 'archive.bin');
        assertBuffersEqual(decLargeBrowser.bytes, largeContent);
      }

      // Decrypt via `airbridge get`
      const getOut = createCaptureStream();
      const getErr = createCaptureStream();
      const getCode = await runCli(
        [
          'get',
          '--url',
          baseUrl,
          '--no-autostart',
          '--no-progress',
          '--out',
          outDir,
          '--passphrase-env',
          'AB_GET_PASS',
          'report.txt.abenc',
          'archive.bin.abenc',
          'docs/nested/plan.md.abenc',
        ],
        {
          stdout: getOut,
          stderr: getErr,
          env: { AB_GET_PASS: passphrase },
        },
      );
      assert.equal(getCode, 0, `get stderr: ${getErr.getText()}`);
      assertBuffersEqual(
        fs.readFileSync(path.join(outDir, 'report.txt')),
        singleContent,
      );
      assertBuffersEqual(
        fs.readFileSync(path.join(outDir, 'archive.bin')),
        largeContent,
      );
      assertBuffersEqual(
        fs.readFileSync(path.join(outDir, 'docs', 'nested', 'plan.md')),
        nestedContent,
      );

      // 3. Piped stdin: small (in-memory) AND large (> threshold, spilled ciphertext)
      const smallStdinData = Buffer.from('small piped backup payload\n');
      const stdinSmallOut = createCaptureStream();
      const stdinSmallErr = createCaptureStream();
      const stdinSmallCode = await runCli(
        [
          'send',
          '--encrypt',
          '--name',
          'small-backup.tar.gz',
          '--passphrase-env',
          'AB_PASS',
          '--url',
          baseUrl,
          '--no-autostart',
          '--no-progress',
        ],
        {
          stdin: createPipedStdin(smallStdinData),
          stdout: stdinSmallOut,
          stderr: stdinSmallErr,
          env: { AB_PASS: passphrase },
          parallelThresholdBytes: 4096,
          abencChunkSize: 1024,
        },
      );
      assert.equal(
        stdinSmallCode,
        0,
        `small stdin stderr: ${stdinSmallErr.getText()}`,
      );

      const largeStdinData = crypto.randomBytes(7500);
      const stdinLargeOut = createCaptureStream();
      const stdinLargeErr = createCaptureStream();
      const stdinLargeCode = await runCli(
        [
          'send',
          '--encrypt',
          '--name',
          'large-backup.tar.gz',
          '--passphrase-env',
          'AB_PASS',
          '--url',
          baseUrl,
          '--no-autostart',
          '--no-progress',
        ],
        {
          stdin: createPipedStdin([
            largeStdinData.subarray(0, 2000),
            largeStdinData.subarray(2000, 5100),
            largeStdinData.subarray(5100),
          ]),
          stdout: stdinLargeOut,
          stderr: stdinLargeErr,
          env: { AB_PASS: passphrase },
          parallelThresholdBytes: 4096,
          chunkSizeBytes: 1500,
          abencChunkSize: 1024,
        },
      );
      assert.equal(
        stdinLargeCode,
        0,
        `large stdin stderr: ${stdinLargeErr.getText()}`,
      );

      const smallStored = fs.readFileSync(
        path.join(UPLOADS_DIR, 'small-backup.tar.gz.abenc'),
      );
      const decSmallStdin = await decryptBufferViaFile(
        smallStored,
        passphrase,
        'small-backup.tar.gz.abenc',
      );
      assert.equal(decSmallStdin.name, 'small-backup.tar.gz');
      assertBuffersEqual(decSmallStdin.bytes, smallStdinData);

      const largeStored = fs.readFileSync(
        path.join(UPLOADS_DIR, 'large-backup.tar.gz.abenc'),
      );
      const decLargeStdin = await decryptBufferViaFile(
        largeStored,
        passphrase,
        'large-backup.tar.gz.abenc',
      );
      assert.equal(decLargeStdin.name, 'large-backup.tar.gz');
      assertBuffersEqual(decLargeStdin.bytes, largeStdinData);
    });
  });

  it('auto-decrypts incoming .abenc files in watch mode, preserves raw .abenc with --keep-encrypted, and survives wrong passphrases', async () => {
    const passphrase = 'watch-mode-passphrase';
    const wrongPassphrase = 'different-passphrase';
    const srcDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'watch-src-'));
    const inboxDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'watch-inbox-'));
    const keepDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'watch-keep-'));
    const passFile = path.join(srcDir, 'pass.txt');
    fs.writeFileSync(passFile, `${passphrase}\n`, { mode: 0o600 });

    const plainFile = path.join(srcDir, 'hello.txt');
    const plainBytes = Buffer.from('Plaintext greeting\n');
    fs.writeFileSync(plainFile, plainBytes);

    const secretFile = path.join(srcDir, 'secret-note.txt');
    const secretBytes = Buffer.from(
      'Encrypted secret content for watch mode\n',
    );
    fs.writeFileSync(secretFile, secretBytes);

    const wrongFile = path.join(srcDir, 'other-key.txt');
    const wrongBytes = Buffer.from('Encrypted with a different passphrase\n');
    fs.writeFileSync(wrongFile, wrongBytes);

    await withLiveHttpAndWsServer(async ({ baseUrl }) => {
      // Watcher 1: auto-decrypt via runCli with --passphrase-file and --json
      const watchAbort = new AbortController();
      const watchOut = createCaptureStream();
      const watchErr = createCaptureStream();
      const watchPromise = runCli(
        [
          'watch',
          '--url',
          baseUrl,
          '--no-autostart',
          '--out',
          inboxDir,
          '--passphrase-file',
          passFile,
          '--rename',
          '--json',
        ],
        {
          stdout: watchOut,
          stderr: watchErr,
          signal: watchAbort.signal,
          WebSocketImpl: WsPackageWebSocket,
        },
      );

      // Watcher 2: keepEncrypted via watchFiles
      const keepAbort = new AbortController();
      const keepReceived = [];
      let keepConnected = false;
      const keepPromise = watchFiles({
        baseUrl,
        outDir: keepDir,
        keepEncrypted: true,
        WebSocketImpl: WsPackageWebSocket,
        signal: keepAbort.signal,
        onConnected: () => {
          keepConnected = true;
        },
        onFileReceived: (evt) => {
          keepReceived.push(evt);
        },
      });

      try {
        const parseEvents = () =>
          watchOut
            .getText()
            .trim()
            .split('\n')
            .filter(Boolean)
            .map((line) => JSON.parse(line));

        await waitForCondition(
          () =>
            keepConnected && parseEvents().some((e) => e.type === 'connected'),
        );

        // 1) Send plaintext file
        assert.equal(
          await runCli(
            [
              'send',
              '--url',
              baseUrl,
              '--no-autostart',
              '--no-progress',
              plainFile,
            ],
            {
              stdout: createCaptureStream(),
              stderr: createCaptureStream(),
              disableLocalStage: true,
            },
          ),
          0,
        );

        // 2) Send .abenc with WRONG passphrase
        assert.equal(
          await runCli(
            [
              'send',
              '--encrypt',
              '--passphrase',
              wrongPassphrase,
              '--url',
              baseUrl,
              '--no-autostart',
              '--no-progress',
              wrongFile,
            ],
            {
              stdout: createCaptureStream(),
              stderr: createCaptureStream(),
            },
          ),
          0,
        );

        // 3) Send .abenc with MATCHING passphrase
        assert.equal(
          await runCli(
            [
              'send',
              '--encrypt',
              '--passphrase-env',
              'AB_PASS',
              '--url',
              baseUrl,
              '--no-autostart',
              '--no-progress',
              secretFile,
            ],
            {
              stdout: createCaptureStream(),
              stderr: createCaptureStream(),
              env: { AB_PASS: passphrase },
            },
          ),
          0,
        );

        // Wait until watcher 1 has received plaintext + errored on wrongFile + decrypted secretFile
        await waitForCondition(() => {
          const events = parseEvents();
          const receivedPlain = events.some(
            (e) => e.type === 'file_received' && e.remotePath === 'hello.txt',
          );
          const erroredWrong = events.some(
            (e) =>
              e.type === 'download_error' &&
              e.remotePath === 'other-key.txt.abenc',
          );
          const receivedSecret = events.some(
            (e) =>
              e.type === 'file_received' &&
              e.remotePath === 'secret-note.txt.abenc' &&
              e.decrypted === true,
          );
          return receivedPlain && erroredWrong && receivedSecret;
        }).catch((err) => {
          throw new Error(
            `${err.message}\nwatchOut=${watchOut.getText()}\nwatchErr=${watchErr.getText()}`,
          );
        });

        // Wait until watcher 2 (--keep-encrypted) received raw secret-note.txt.abenc
        await waitForCondition(() =>
          keepReceived.some((e) => e.remotePath === 'secret-note.txt.abenc'),
        );

        watchAbort.abort();
        keepAbort.abort();
        assert.equal(await watchPromise, 0);
        await keepPromise;

        const events = parseEvents();
        const secretEvt = events.find(
          (e) =>
            e.type === 'file_received' &&
            e.remotePath === 'secret-note.txt.abenc',
        );
        assert.equal(
          secretEvt.localPath,
          path.join(inboxDir, 'secret-note.txt'),
        );
        assert.equal(secretEvt.size, secretBytes.length);
        assert.equal(secretEvt.decrypted, true);

        // Decrypted plaintext exists, raw .abenc was removed in inboxDir
        assertBuffersEqual(
          fs.readFileSync(path.join(inboxDir, 'secret-note.txt')),
          secretBytes,
        );
        assert.equal(
          fs.existsSync(path.join(inboxDir, 'secret-note.txt.abenc')),
          false,
        );
        assert.equal(
          fs.existsSync(path.join(inboxDir, 'other-key.txt')),
          false,
        );
        assertBuffersEqual(
          fs.readFileSync(path.join(inboxDir, 'hello.txt')),
          plainBytes,
        );

        // In keepDir (--keep-encrypted), raw .abenc file is preserved intact
        const keptPath = path.join(keepDir, 'secret-note.txt.abenc');
        assert.ok(fs.existsSync(keptPath));
        assert.equal(detectAbencFormat(fs.readFileSync(keptPath)), 'ABENC2');
        assert.equal(
          fs.existsSync(path.join(keepDir, 'secret-note.txt')),
          false,
        );
      } finally {
        watchAbort.abort();
        keepAbort.abort();
        await Promise.allSettled([watchPromise, keepPromise]);
      }
    });
  });

  it('calculateAbenc2EncryptedSize matches actual ABENC2 ciphertext byte lengths', async () => {
    const chunkSize = 1024;
    const cases = [
      { name: 'empty.txt', mimeType: 'text/plain', size: 0 },
      { name: 'small.bin', mimeType: 'application/octet-stream', size: 17 },
      {
        name: 'exact-chunk.bin',
        mimeType: 'application/octet-stream',
        size: chunkSize,
      },
      {
        name: 'multi-chunk-日本語.dat',
        mimeType: 'application/octet-stream',
        size: chunkSize * 3 + 173,
      },
    ];

    for (const sample of cases) {
      const predicted = calculateAbenc2EncryptedSize({
        name: sample.name,
        mimeType: sample.mimeType,
        plainFileSize: sample.size,
        plaintextChunkSize: chunkSize,
      });
      const encrypted = await encryptBufferAesGcm(
        crypto.randomBytes(sample.size),
        'size-check-passphrase',
        {
          name: sample.name,
          mimeType: sample.mimeType,
          plaintextChunkSize: chunkSize,
        },
      );
      assert.equal(predicted, encrypted.bytes.length);
    }
  });

  it('confirms interactive encryption passphrases on send --encrypt while keeping non-interactive and decryption prompts single-entry', async () => {
    // Default resolvePassphrase (decryption) prompts only once
    const decryptPrompts = [];
    const decryptedPass = await resolvePassphrase({
      promptPassphrase: async ({ prompt }) => {
        decryptPrompts.push(prompt);
        return 'decrypt-pass';
      },
    });
    assert.equal(decryptedPass, 'decrypt-pass');
    assert.equal(decryptPrompts.length, 1);

    // confirm: true rejects mismatching interactive passphrases
    const mismatchPrompts = [];
    await assert.rejects(
      () =>
        resolvePassphrase({
          confirm: true,
          promptLabel: 'Enter encryption passphrase: ',
          confirmPromptLabel: 'Confirm encryption passphrase: ',
          mismatchError: 'Encryption passphrases do not match.',
          promptPassphrase: async ({ prompt }) => {
            mismatchPrompts.push(prompt);
            return mismatchPrompts.length === 1 ? 'secret-one' : 'secret-two';
          },
        }),
      /Encryption passphrases do not match\./,
    );
    assert.deepEqual(mismatchPrompts, [
      'Enter encryption passphrase: ',
      'Confirm encryption passphrase: ',
    ]);

    // Non-interactive sources skip confirmation prompts even when confirm: true
    let unexpectedPromptCalls = 0;
    const fromEnv = await resolvePassphrase({
      confirm: true,
      passphraseEnv: 'AB_TEST_PASS',
      env: { AB_TEST_PASS: 'env-secret' },
      promptPassphrase: async () => {
        unexpectedPromptCalls += 1;
        return 'should-not-run';
      },
    });
    assert.equal(fromEnv, 'env-secret');
    assert.equal(unexpectedPromptCalls, 0);

    // airbridge send --encrypt fails before contacting server when interactive passphrases mismatch
    const srcDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'confirm-pass-'));
    const secretPath = path.join(srcDir, 'secret.txt');
    fs.writeFileSync(secretPath, 'top secret payload');

    let probeCalls = 0;
    const cliMismatchPrompts = [];
    const stderr1 = createCaptureStream();
    const code1 = await runCli(
      ['send', '--encrypt', '--url', 'http://127.0.0.1:5050', secretPath],
      {
        cwd: srcDir,
        stdout: createCaptureStream(),
        stderr: stderr1,
        probeImpl: async () => {
          probeCalls += 1;
          return { status: 'ready', info: {} };
        },
        promptPassphrase: async ({ prompt }) => {
          cliMismatchPrompts.push(prompt);
          return cliMismatchPrompts.length === 1 ? 'correct-pass' : 'typo-pass';
        },
      },
    );
    assert.equal(code1, 1);
    assert.equal(probeCalls, 0);
    assert.deepEqual(cliMismatchPrompts, [
      'Enter encryption passphrase: ',
      'Confirm encryption passphrase: ',
    ]);
    assert.match(stderr1.getText(), /Encryption passphrases do not match\./);

    // Matching interactive passphrases succeed and upload encrypted payload
    await withLiveHttpServer(async ({ baseUrl }) => {
      const cliMatchPrompts = [];
      const stdout2 = createCaptureStream();
      const stderr2 = createCaptureStream();
      const code2 = await runCli(
        ['send', '--encrypt', '--url', baseUrl, '--no-autostart', secretPath],
        {
          cwd: srcDir,
          stdout: stdout2,
          stderr: stderr2,
          promptPassphrase: async ({ prompt }) => {
            cliMatchPrompts.push(prompt);
            return 'confirmed-passphrase';
          },
        },
      );
      assert.equal(code2, 0, stderr2.getText());
      assert.deepEqual(cliMatchPrompts, [
        'Enter encryption passphrase: ',
        'Confirm encryption passphrase: ',
      ]);
      assert.ok(fs.existsSync(path.join(UPLOADS_DIR, 'secret.txt.abenc')));
    });
  });
});
