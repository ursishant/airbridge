'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { Readable, Writable } = require('node:stream');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-cli-e2ee-share-test-'),
);
const UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
const DATA_DIR = path.join(TEST_ROOT_DIR, 'data');
fs.mkdirSync(UPLOADS_DIR, { recursive: true });
fs.mkdirSync(DATA_DIR, { recursive: true });
process.env.AIRBRIDGE_UPLOADS_DIR = UPLOADS_DIR;
process.env.AIRBRIDGE_DATA_DIR = DATA_DIR;

const { parseArgs } = require('../lib/args');
const {
  ABENC_MAGIC,
  HEADER_BYTES,
  GCM_TAG_BYTES,
  PBKDF2_ITERATIONS,
  isEncryptedPayloadFilename,
  stripEncryptedExtension,
  getEncryptedFilename,
  hasAbencMagic,
  encryptBufferAesGcm,
  encryptFileAesGcm,
  decryptBufferAesGcm,
  decryptFileAesGcm,
  resolvePassphrase,
} = require('../lib/e2ee');
const {
  parseShareLinkUrl,
  resolveDecryptedOutputPath,
} = require('../lib/receive');
const { runCli } = require('../airbridge');
const { server, stateStore } = require('../../server/index');
const {
  createShareLink,
  decideShareAccessRequest,
  getShareLinkById,
} = require('../../server/security/shareLinks');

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

// Reference WebCrypto ABENC1 helpers matching frontend/src/utils/e2ee.ts
async function webCryptoEncryptAbenc1(bytes, passphrase, name, mimeType) {
  const subtle = crypto.webcrypto.subtle;
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const header = Buffer.concat([ABENC_MAGIC, salt, iv]);

  const baseKey = await subtle.importKey(
    'raw',
    new TextEncoder().encode(passphrase),
    'PBKDF2',
    false,
    ['deriveKey'],
  );
  const key = await subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt,
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256',
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt'],
  );

  const metaBytes = new TextEncoder().encode(
    JSON.stringify({
      name: name || 'file',
      mimeType: mimeType || 'application/octet-stream',
    }),
  );
  const plainBuf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const frame = Buffer.alloc(4 + metaBytes.length + plainBuf.length);
  frame.writeUInt32BE(metaBytes.length, 0);
  Buffer.from(metaBytes).copy(frame, 4);
  plainBuf.copy(frame, 4 + metaBytes.length);

  const ciphertext = new Uint8Array(
    await subtle.encrypt(
      {
        name: 'AES-GCM',
        iv,
        additionalData: header,
        tagLength: 128,
      },
      key,
      frame,
    ),
  );
  return Buffer.concat([header, Buffer.from(ciphertext)]);
}

async function webCryptoDecryptAbenc1(rawBuf, passphrase) {
  const subtle = crypto.webcrypto.subtle;
  const header = rawBuf.subarray(0, HEADER_BYTES);
  const salt = rawBuf.subarray(6, 22);
  const iv = rawBuf.subarray(22, 34);
  const ciphertext = rawBuf.subarray(HEADER_BYTES);

  const baseKey = await subtle.importKey(
    'raw',
    new TextEncoder().encode(passphrase),
    'PBKDF2',
    false,
    ['deriveKey'],
  );
  const key = await subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt,
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256',
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt'],
  );

  const plain = Buffer.from(
    await subtle.decrypt(
      {
        name: 'AES-GCM',
        iv,
        additionalData: header,
        tagLength: 128,
      },
      key,
      ciphertext,
    ),
  );
  const metaLen = plain.readUInt32BE(0);
  const meta = JSON.parse(plain.subarray(4, 4 + metaLen).toString('utf8'));
  return {
    name: meta.name,
    mimeType: meta.mimeType,
    bytes: plain.subarray(4 + metaLen),
  };
}

let baseUrl = '';
let serverPort = 0;

before(async () => {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      const addr = server.address();
      serverPort = addr.port;
      baseUrl = `http://127.0.0.1:${serverPort}`;
      resolve();
    });
  });
});

after(async () => {
  await new Promise((resolve) => {
    server.close(() => resolve());
  });
  try {
    await stateStore?.writeQueue;
  } catch {
    // Ignore cleanup errors
  }
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {
    // Ignore cleanup errors
  }
});

describe('ABENC1 crypto & cross-compatibility with frontend/src/utils/e2ee.ts', () => {
  it('round-trips WebCrypto -> Node CLI and Node CLI -> WebCrypto with identical metadata and bytes', async () => {
    const passphrase = 'correct-horse-battery-staple!';
    const payload = Buffer.concat([
      Buffer.from('Hello AirBridge ABENC1 UTF-8 🚀\n', 'utf8'),
      crypto.randomBytes(1024),
    ]);

    // Direction 1: WebCrypto encrypt -> Node CLI decrypt (buffer and streaming file)
    const webEncrypted = await webCryptoEncryptAbenc1(
      payload,
      passphrase,
      'quarterly-report.pdf',
      'application/pdf',
    );
    assert.equal(hasAbencMagic(webEncrypted), true);
    assert.ok(webEncrypted.length > HEADER_BYTES + GCM_TAG_BYTES);

    const cliDecrypted = await decryptBufferAesGcm(webEncrypted, passphrase);
    assert.equal(cliDecrypted.name, 'quarterly-report.pdf');
    assert.equal(cliDecrypted.mimeType, 'application/pdf');
    assert.deepEqual(cliDecrypted.bytes, payload);

    // Also test streaming file decryption
    const workDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'crypto-'));
    const encFile = path.join(workDir, 'web.abenc');
    const decFile = path.join(workDir, 'dec.tmp');
    fs.writeFileSync(encFile, webEncrypted);
    const streamDec = await decryptFileAesGcm(encFile, decFile, passphrase);
    assert.equal(streamDec.name, 'quarterly-report.pdf');
    assert.equal(streamDec.mimeType, 'application/pdf');
    assert.equal(streamDec.size, payload.length);
    assert.deepEqual(fs.readFileSync(decFile), payload);

    // Direction 2: Node CLI encrypt (buffer and streaming file) -> WebCrypto decrypt
    const cliEncryptedBuf = await encryptBufferAesGcm(payload, passphrase, {
      name: 'notes.txt',
      mimeType: 'text/plain',
    });
    const webDecFromBuf = await webCryptoDecryptAbenc1(
      cliEncryptedBuf,
      passphrase,
    );
    assert.equal(webDecFromBuf.name, 'notes.txt');
    assert.equal(webDecFromBuf.mimeType, 'text/plain');
    assert.deepEqual(webDecFromBuf.bytes, payload);

    const plainSrc = path.join(workDir, 'notes.txt');
    const cliEncFile = path.join(workDir, 'notes.txt.abenc');
    fs.writeFileSync(plainSrc, payload);
    const encRes = await encryptFileAesGcm(plainSrc, cliEncFile, passphrase, {
      name: 'notes.txt',
      mimeType: 'text/plain',
    });
    assert.equal(encRes.encryptedName, 'notes.txt.abenc');
    const webDecFromFile = await webCryptoDecryptAbenc1(
      fs.readFileSync(cliEncFile),
      passphrase,
    );
    assert.equal(webDecFromFile.name, 'notes.txt');
    assert.equal(webDecFromFile.mimeType, 'text/plain');
    assert.deepEqual(webDecFromFile.bytes, payload);

    // Direct import of frontend/src/utils/e2ee.ts on Node 22+ (native TS support)
    const nodeMajor = Number(process.versions.node.split('.')[0]);
    if (nodeMajor >= 22 && typeof File !== 'undefined') {
      const frontendE2eeUrl = pathToFileURL(
        path.resolve(__dirname, '../../frontend/src/utils/e2ee.ts'),
      ).href;
      const frontendE2ee = await import(frontendE2eeUrl);

      const webFile = new File([payload], 'design.png', { type: 'image/png' });
      const webEncFile = await frontendE2ee.encryptFileAesGcm(
        webFile,
        passphrase,
        1024,
      );
      assert.equal(webEncFile.name, 'design.png.abenc');
      const webEncBytes = Buffer.from(await webEncFile.arrayBuffer());
      assert.equal(hasAbencMagic(webEncBytes), true);

      const decByCli = await decryptBufferAesGcm(webEncBytes, passphrase);
      assert.equal(decByCli.name, 'design.png');
      assert.equal(decByCli.mimeType, 'image/png');
      assert.deepEqual(decByCli.bytes, payload);

      // Verify multi-chunk ABENC2 streaming file decryption & tamper rejection
      const abenc2File = path.join(workDir, 'design.png.abenc');
      const abenc2DecOut = path.join(workDir, 'design.dec.tmp');
      fs.writeFileSync(abenc2File, webEncBytes);
      const streamDecV2 = await decryptFileAesGcm(
        abenc2File,
        abenc2DecOut,
        passphrase,
      );
      assert.equal(streamDecV2.name, 'design.png');
      assert.equal(streamDecV2.mimeType, 'image/png');
      assert.equal(streamDecV2.size, payload.length);
      assert.deepEqual(fs.readFileSync(abenc2DecOut), payload);

      const tamperedV2 = Buffer.from(webEncBytes);
      tamperedV2[tamperedV2.length - 1] ^= 0xff;
      const tamperedV2File = path.join(workDir, 'tampered.abenc');
      const tamperedV2Out = path.join(workDir, 'tampered.dec.tmp');
      fs.writeFileSync(tamperedV2File, tamperedV2);
      await assert.rejects(
        () => decryptFileAesGcm(tamperedV2File, tamperedV2Out, passphrase),
        /Incorrect passphrase or tampered encrypted file/i,
      );
      assert.equal(fs.existsSync(tamperedV2Out), false);

      const decByFrontend = await frontendE2ee.decryptBufferAesGcm(
        new Uint8Array(cliEncryptedBuf),
        passphrase,
      );
      assert.equal(decByFrontend.name, 'notes.txt');
      assert.equal(decByFrontend.mimeType, 'text/plain');
      assert.deepEqual(Buffer.from(decByFrontend.bytes), payload);
    }
  });

  it('handles 0-byte files, rejects wrong passphrase, tampered ciphertext, and bad magic', async () => {
    const emptyEnc = await encryptBufferAesGcm(Buffer.alloc(0), 'pw123', {
      name: 'empty.txt',
      mimeType: 'text/plain',
    });
    const emptyDec = await decryptBufferAesGcm(emptyEnc, 'pw123');
    assert.equal(emptyDec.name, 'empty.txt');
    assert.equal(emptyDec.bytes.length, 0);

    await assert.rejects(
      () => decryptBufferAesGcm(emptyEnc, 'wrong-pw'),
      /Incorrect passphrase or tampered encrypted file/i,
    );

    const tampered = Buffer.from(emptyEnc);
    tampered[tampered.length - 1] ^= 0xff;
    await assert.rejects(
      () => decryptBufferAesGcm(tampered, 'pw123'),
      /Incorrect passphrase or tampered encrypted file/i,
    );

    const badMagic = Buffer.from(emptyEnc);
    badMagic[0] = 0x00;
    await assert.rejects(
      () => decryptBufferAesGcm(badMagic, 'pw123'),
      /Unsupported encrypted file format/i,
    );

    assert.equal(isEncryptedPayloadFilename('foo.ABENC'), true);
    assert.equal(isEncryptedPayloadFilename('foo.txt'), false);
    assert.equal(stripEncryptedExtension('foo.pdf.abenc'), 'foo.pdf');
    assert.equal(getEncryptedFilename('foo.pdf'), 'foo.pdf.abenc');
    assert.equal(getEncryptedFilename('foo.pdf.abenc'), 'foo.pdf.abenc');
  });

  it('refuses to overwrite pre-existing output files or symlinks (O_EXCL)', async () => {
    const workDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'excl-'));
    const plainSrc = path.join(workDir, 'plain.txt');
    const encFile = path.join(workDir, 'plain.txt.abenc');
    const victimFile = path.join(workDir, 'victim.txt');
    const symlinkTarget = path.join(workDir, 'link.tmp');
    fs.writeFileSync(plainSrc, 'secret payload');
    fs.writeFileSync(victimFile, 'DO_NOT_OVERWRITE');
    fs.symlinkSync(victimFile, symlinkTarget);

    await assert.rejects(
      () => encryptFileAesGcm(plainSrc, symlinkTarget, 'pw123'),
      { code: 'EEXIST' },
    );
    assert.equal(fs.readFileSync(victimFile, 'utf8'), 'DO_NOT_OVERWRITE');
    assert.equal(fs.lstatSync(symlinkTarget).isSymbolicLink(), true);

    await encryptFileAesGcm(plainSrc, encFile, 'pw123');
    await assert.rejects(
      () => decryptFileAesGcm(encFile, symlinkTarget, 'pw123'),
      { code: 'EEXIST' },
    );
    assert.equal(fs.readFileSync(victimFile, 'utf8'), 'DO_NOT_OVERWRITE');
    assert.equal(fs.lstatSync(symlinkTarget).isSymbolicLink(), true);
  });
});

describe('CLI E2EE & share-link argument parsing and helpers', () => {
  it('parses E2EE flags and rejects conflicting combinations', () => {
    const sendParsed = parseArgs(
      ['send', '--encrypt', '--passphrase-env', 'MY_PASS', 'a.txt'],
      {},
    );
    assert.equal(sendParsed.encrypt, true);
    assert.equal(sendParsed.passphraseEnv, 'MY_PASS');

    const getParsed = parseArgs(
      ['get', '--keep-encrypted', '--passphrase-file=./secret.key', 'a.abenc'],
      {},
    );
    assert.equal(getParsed.keepEncrypted, true);
    assert.equal(getParsed.passphraseFile, './secret.key');

    assert.throws(
      () => parseArgs(['get', '--decrypt', '--keep-encrypted', 'a.abenc'], {}),
      /Cannot combine --decrypt with --keep-encrypted/i,
    );

    assert.throws(
      () =>
        parseArgs(
          ['send', '--encrypt', '--passphrase', 'a', '--passphrase-env', 'B'],
          {},
        ),
      /Specify only one of --passphrase, --passphrase-env, or --passphrase-file/i,
    );

    assert.throws(
      () => parseArgs(['get', '--resume', '--decrypt', 'a.abenc'], {}),
      /Cannot combine --resume with ABENC1 decryption/i,
    );
  });

  it('resolves passphrases from env, file, and promptImpl without leaking', async () => {
    const fromEnv = await resolvePassphrase({
      passphraseEnv: 'TEST_SECRET_ENV',
      env: { TEST_SECRET_ENV: 'env-pass-42' },
    });
    assert.equal(fromEnv, 'env-pass-42');

    const keyFile = path.join(TEST_ROOT_DIR, 'pass.txt');
    fs.writeFileSync(keyFile, 'file-pass-99\n', 'utf8');
    const fromFile = await resolvePassphrase({
      passphraseFile: keyFile,
      env: {},
    });
    assert.equal(fromFile, 'file-pass-99');

    const fromPrompt = await resolvePassphrase({
      env: {},
      promptImpl: async () => 'tty-pass-77',
    });
    assert.equal(fromPrompt, 'tty-pass-77');

    await assert.rejects(
      () =>
        resolvePassphrase({
          env: {},
          stdin: { isTTY: false },
        }),
      /Passphrase required/i,
    );
  });

  it('parses share-link URLs and rejects path-traversal metadata filenames', () => {
    const parsed = parseShareLinkUrl('http://192.168.1.5:5050/s/abc123?item=2');
    assert.deepEqual(parsed, {
      origin: 'http://192.168.1.5:5050',
      token: 'abc123',
      itemIndex: 2,
      url: 'http://192.168.1.5:5050/s/abc123?item=2',
    });
    assert.equal(parseShareLinkUrl('folder/report.pdf'), null);
    assert.equal(
      parseShareLinkUrl('http://192.168.1.5:5050/api/files/a'),
      null,
    );

    const outDir = path.join(TEST_ROOT_DIR, 'safe-out');
    assert.throws(
      () => resolveDecryptedOutputPath(outDir, '../evil.txt'),
      /Unsafe decrypted filename rejected/i,
    );
    assert.throws(
      () => resolveDecryptedOutputPath(outDir, '/etc/passwd'),
      /Unsafe decrypted filename rejected/i,
    );
    assert.throws(
      () => resolveDecryptedOutputPath(outDir, 'sub/evil.txt'),
      /Unsafe decrypted filename rejected/i,
    );
    const safe = resolveDecryptedOutputPath(outDir, 'clean-report.pdf');
    assert.equal(safe.safeName, 'clean-report.pdf');
    assert.equal(safe.destPath, path.join(outDir, 'clean-report.pdf'));
  });
});

describe('CLI E2EE send + share-link get integration', () => {
  it('airbridge send --encrypt bypasses stageLocalPaths, avoids double-encrypting .abenc, and works with --qr + stdin', async () => {
    const srcDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'send-src-'));
    const secretFile = path.join(srcDir, 'secret.txt');
    const secretContent = Buffer.from('top-secret-payload-content', 'utf8');
    fs.writeFileSync(secretFile, secretContent);

    // Even if a host runtime token file existed, --encrypt must bypass stageLocalPaths
    const stdout = createCaptureStream();
    const stderr = createCaptureStream();
    const exitCode = await runCli(
      [
        'send',
        '--encrypt',
        '--qr',
        '--passphrase-env',
        'AB_PASS',
        '--url',
        baseUrl,
        '--json',
        secretFile,
      ],
      {
        stdout,
        stderr,
        env: { ...process.env, AB_PASS: 'my-secret-pass' },
        qrModule: null,
      },
    );
    assert.equal(exitCode, 0, stderr.getText());
    const output = JSON.parse(stdout.getText());
    assert.notEqual(output.staged, true);
    assert.equal(output.files.length, 1);
    assert.equal(output.files[0].name, 'secret.txt.abenc');
    assert.ok(output.shareLink && output.shareLink.token);
    assert.match(output.shareLink.url, /\/s\/[^/]+$/);
    assert.equal(stdout.getText().includes('my-secret-pass'), false);
    assert.equal(stderr.getText().includes('my-secret-pass'), false);

    // Verify stored vault file is real ABENC1 ciphertext
    const storedBytes = fs.readFileSync(
      path.join(UPLOADS_DIR, 'secret.txt.abenc'),
    );
    assert.equal(hasAbencMagic(storedBytes), true);
    assert.equal(storedBytes.includes(secretContent), false);

    // Pull via the generated share link URL (using local origin to hit test server)
    const shareUrl = `${baseUrl}/s/${output.shareLink.token}`;
    const dlDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'dl-share-'));
    const getOut = createCaptureStream();
    const getErr = createCaptureStream();
    const getCode = await runCli(
      [
        'get',
        shareUrl,
        '--out',
        dlDir,
        '--passphrase-env',
        'AB_PASS',
        '--no-progress',
      ],
      {
        stdout: getOut,
        stderr: getErr,
        env: { AB_PASS: 'my-secret-pass' },
      },
    );
    assert.equal(getCode, 0, getErr.getText());
    assert.deepEqual(
      fs.readFileSync(path.join(dlDir, 'secret.txt')),
      secretContent,
    );
    assert.equal(fs.existsSync(path.join(dlDir, 'secret.txt.abenc')), false);

    // Already-encrypted .abenc file must NOT be double-encrypted
    const preEncPath = path.join(srcDir, 'already.abenc');
    fs.writeFileSync(preEncPath, storedBytes);
    const preOut = createCaptureStream();
    const preErr = createCaptureStream();
    const preCode = await runCli(
      [
        'send',
        '--encrypt',
        '--passphrase-env',
        'AB_PASS',
        '--url',
        baseUrl,
        '--json',
        preEncPath,
      ],
      {
        stdout: preOut,
        stderr: preErr,
        env: { ...process.env, AB_PASS: 'my-secret-pass' },
      },
    );
    assert.equal(preCode, 0, preErr.getText());
    const preJson = JSON.parse(preOut.getText());
    assert.equal(preJson.files[0].name, 'already.abenc');
    assert.deepEqual(
      fs.readFileSync(path.join(UPLOADS_DIR, 'already.abenc')),
      storedBytes,
    );

    // Stdin encryption
    const stdinStream = Readable.from([Buffer.from('piped-secret-data')]);
    stdinStream.isTTY = false;
    const stdinOut = createCaptureStream();
    const stdinErr = createCaptureStream();
    const stdinCode = await runCli(
      [
        'send',
        '--encrypt',
        '--name',
        'piped.txt',
        '--passphrase-env',
        'AB_PASS',
        '--url',
        baseUrl,
        '--json',
        '-',
      ],
      {
        stdin: stdinStream,
        stdout: stdinOut,
        stderr: stdinErr,
        env: { ...process.env, AB_PASS: 'my-secret-pass' },
      },
    );
    assert.equal(stdinCode, 0, stdinErr.getText());
    const stdinJson = JSON.parse(stdinOut.getText());
    assert.equal(stdinJson.files[0].name, 'piped.txt.abenc');
    const decStdin = await decryptBufferAesGcm(
      fs.readFileSync(path.join(UPLOADS_DIR, 'piped.txt.abenc')),
      'my-secret-pass',
    );
    assert.equal(decStdin.name, 'piped.txt');
    assert.equal(decStdin.bytes.toString('utf8'), 'piped-secret-data');
  });

  it('airbridge get handles vault .abenc auto-decrypt, --stdout, --keep-encrypted, --resume rejection, wrong passphrase, and path-traversal metadata', async () => {
    const pass = 'vault-secret-pass';
    const plainBytes = Buffer.from('vault decrypted content 12345', 'utf8');
    const encBytes = await encryptBufferAesGcm(plainBytes, pass, {
      name: 'report.txt',
      mimeType: 'text/plain',
    });
    fs.writeFileSync(path.join(UPLOADS_DIR, 'report.txt.abenc'), encBytes);

    // 1. Default auto-decrypt to disk
    const out1 = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'vault-dec-'));
    const s1 = createCaptureStream();
    const e1 = createCaptureStream();
    const c1 = await runCli(
      [
        'get',
        'report.txt.abenc',
        '--out',
        out1,
        '--url',
        baseUrl,
        '--passphrase-env',
        'P',
        '--no-progress',
      ],
      { stdout: s1, stderr: e1, env: { P: pass } },
    );
    assert.equal(c1, 0, e1.getText());
    assert.deepEqual(
      fs.readFileSync(path.join(out1, 'report.txt')),
      plainBytes,
    );
    assert.equal(fs.existsSync(path.join(out1, 'report.txt.abenc')), false);

    // 2. --stdout outputs decrypted plaintext
    const s2 = createCaptureStream();
    const e2 = createCaptureStream();
    const c2 = await runCli(
      [
        'get',
        'report.txt.abenc',
        '--stdout',
        '--url',
        baseUrl,
        '--passphrase-env',
        'P',
      ],
      { stdout: s2, stderr: e2, env: { P: pass } },
    );
    assert.equal(c2, 0, e2.getText());
    assert.deepEqual(s2.getBuffer(), plainBytes);

    // 3. --keep-encrypted writes raw ciphertext
    const out3 = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'vault-keep-'));
    const s3 = createCaptureStream();
    const e3 = createCaptureStream();
    const c3 = await runCli(
      [
        'get',
        'report.txt.abenc',
        '--keep-encrypted',
        '--out',
        out3,
        '--url',
        baseUrl,
        '--no-progress',
      ],
      { stdout: s3, stderr: e3, env: {} },
    );
    assert.equal(c3, 0, e3.getText());
    assert.deepEqual(
      fs.readFileSync(path.join(out3, 'report.txt.abenc')),
      encBytes,
    );

    // 4. --resume combined with decryption is rejected
    const s4 = createCaptureStream();
    const e4 = createCaptureStream();
    const c4 = await runCli(
      [
        'get',
        '--resume',
        'report.txt.abenc',
        '--out',
        out3,
        '--url',
        baseUrl,
        '--passphrase-env',
        'P',
      ],
      { stdout: s4, stderr: e4, env: { P: pass } },
    );
    assert.equal(c4, 1);
    assert.match(
      e4.getText(),
      /Cannot combine --resume with ABENC1 decryption/i,
    );

    // 5. Wrong passphrase exits non-zero and leaves no partial file
    const out5 = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'vault-wrong-'));
    const s5 = createCaptureStream();
    const e5 = createCaptureStream();
    const c5 = await runCli(
      [
        'get',
        'report.txt.abenc',
        '--out',
        out5,
        '--url',
        baseUrl,
        '--passphrase-env',
        'P',
        '--no-progress',
      ],
      { stdout: s5, stderr: e5, env: { P: 'wrong-passphrase' } },
    );
    assert.equal(c5, 1);
    assert.match(e5.getText(), /Incorrect passphrase/i);
    assert.deepEqual(fs.readdirSync(out5), []);

    // 6. Path-traversal metadata name inside valid ABENC1 payload is rejected before writing
    const evilBytes = await encryptBufferAesGcm(
      Buffer.from('evil-payload'),
      pass,
      { name: '../evil.txt', mimeType: 'text/plain' },
    );
    fs.writeFileSync(path.join(UPLOADS_DIR, 'trap.abenc'), evilBytes);
    const out6Parent = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'vault-trap-'));
    const out6 = path.join(out6Parent, 'nested');
    fs.mkdirSync(out6);
    const s6 = createCaptureStream();
    const e6 = createCaptureStream();
    const c6 = await runCli(
      [
        'get',
        'trap.abenc',
        '--out',
        out6,
        '--url',
        baseUrl,
        '--passphrase-env',
        'P',
        '--no-progress',
      ],
      { stdout: s6, stderr: e6, env: { P: pass } },
    );
    assert.equal(c6, 1);
    assert.match(e6.getText(), /Unsafe decrypted filename rejected/i);
    assert.equal(fs.existsSync(path.join(out6Parent, 'evil.txt')), false);
    assert.deepEqual(fs.readdirSync(out6), []);
  });

  it('airbridge get pulls folders, bundles, PIN-protected links (including lockout), approval-gated links, and rejects dropbox links', async () => {
    // Seed folder and bundle files in UPLOADS_DIR
    const folderDir = path.join(UPLOADS_DIR, 'shared-docs');
    fs.mkdirSync(folderDir, { recursive: true });
    fs.writeFileSync(path.join(folderDir, 'readme.txt'), 'folder readme');
    const encInsideFolder = await encryptBufferAesGcm(
      Buffer.from('secret inside folder'),
      'folder-pw',
      { name: 'private.txt', mimeType: 'text/plain' },
    );
    fs.writeFileSync(
      path.join(folderDir, 'private.txt.abenc'),
      encInsideFolder,
    );

    fs.writeFileSync(path.join(UPLOADS_DIR, 'bundle-a.txt'), 'bundle A');
    fs.writeFileSync(path.join(UPLOADS_DIR, 'bundle-b.txt'), 'bundle B');

    // 1. Folder share link (extracts + auto-decrypts inner .abenc)
    const folderLink = createShareLink({
      mode: 'send',
      items: [
        { relPath: 'shared-docs', name: 'shared-docs', isDirectory: true },
      ],
      expiresIn: '1h',
      autoAccept: true,
    });
    const folderOutDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'dl-folder-'));
    const fsOut = createCaptureStream();
    const fsErr = createCaptureStream();
    const folderCode = await runCli(
      [
        'get',
        `${baseUrl}/s/${folderLink.token}`,
        '--out',
        folderOutDir,
        '--passphrase-env',
        'FPW',
        '--no-progress',
      ],
      { stdout: fsOut, stderr: fsErr, env: { FPW: 'folder-pw' } },
    );
    assert.equal(folderCode, 0, fsErr.getText());
    assert.equal(
      fs.readFileSync(
        path.join(folderOutDir, 'shared-docs', 'readme.txt'),
        'utf8',
      ),
      'folder readme',
    );
    assert.equal(
      fs.readFileSync(
        path.join(folderOutDir, 'shared-docs', 'private.txt'),
        'utf8',
      ),
      'secret inside folder',
    );

    // 2. Multi-file bundle share link
    const bundleLink = createShareLink({
      mode: 'send',
      items: [
        {
          relPath: 'bundle-a.txt',
          name: 'bundle-a.txt',
          isDirectory: false,
          size: 8,
        },
        {
          relPath: 'bundle-b.txt',
          name: 'bundle-b.txt',
          isDirectory: false,
          size: 8,
        },
      ],
      expiresIn: '1h',
      autoAccept: true,
    });
    const bundleOutDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'dl-bundle-'));
    const bsOut = createCaptureStream();
    const bsErr = createCaptureStream();
    const bundleCode = await runCli(
      [
        'get',
        `${baseUrl}/s/${bundleLink.token}`,
        '--out',
        bundleOutDir,
        '--no-progress',
      ],
      { stdout: bsOut, stderr: bsErr, env: {} },
    );
    assert.equal(bundleCode, 0, bsErr.getText());
    assert.equal(
      fs.readFileSync(path.join(bundleOutDir, 'bundle-a.txt'), 'utf8'),
      'bundle A',
    );
    assert.equal(
      fs.readFileSync(path.join(bundleOutDir, 'bundle-b.txt'), 'utf8'),
      'bundle B',
    );

    // 3. PIN-protected share link (prompt works, wrong PIN & lockout surface errors)
    const pinLink = createShareLink({
      mode: 'send',
      items: [
        {
          relPath: 'bundle-a.txt',
          name: 'bundle-a.txt',
          isDirectory: false,
          size: 8,
        },
      ],
      expiresIn: '1h',
      requirePin: true,
      pin: '4321',
      autoAccept: true,
    });
    const pinOutDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'dl-pin-'));
    const pinStdout = createCaptureStream();
    const pinStderr = createCaptureStream();
    const pinCode = await runCli(
      [
        'get',
        `${baseUrl}/s/${pinLink.token}`,
        '--out',
        pinOutDir,
        '--json',
        '--no-progress',
      ],
      {
        stdout: pinStdout,
        stderr: pinStderr,
        env: {},
        promptImpl: async () => '4321',
      },
    );
    assert.equal(pinCode, 0, pinStderr.getText());
    assert.equal(
      fs.readFileSync(path.join(pinOutDir, 'bundle-a.txt'), 'utf8'),
      'bundle A',
    );
    assert.equal(pinStdout.getText().includes('4321'), false);

    // Wrong PIN lockout test on a separate PIN link
    const lockLink = createShareLink({
      mode: 'send',
      items: [
        {
          relPath: 'bundle-a.txt',
          name: 'bundle-a.txt',
          isDirectory: false,
          size: 8,
        },
      ],
      expiresIn: '1h',
      requirePin: true,
      pin: '9876',
      autoAccept: true,
    });
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const ws = createCaptureStream();
      const we = createCaptureStream();
      const wc = await runCli(
        [
          'get',
          `${baseUrl}/s/${lockLink.token}`,
          '--pin',
          '0000',
          '--out',
          pinOutDir,
          '--no-progress',
        ],
        { stdout: ws, stderr: we, env: {} },
      );
      assert.equal(wc, 1);
      if (attempt < 5) {
        assert.match(we.getText(), /Incorrect PIN/i);
      } else {
        assert.match(we.getText(), /Too many PIN verification attempts/i);
      }
    }

    // 4. Host-approval-gated share link (pending -> approved)
    const approvalLink = createShareLink({
      mode: 'send',
      items: [
        {
          relPath: 'bundle-b.txt',
          name: 'bundle-b.txt',
          isDirectory: false,
          size: 8,
        },
      ],
      expiresIn: '1h',
      autoAccept: false,
    });
    const approvalOutDir = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'dl-approve-'),
    );
    const approveTimer = setInterval(() => {
      const liveLink = getShareLinkById(approvalLink.id);
      if (
        liveLink &&
        liveLink.pendingRequests &&
        liveLink.pendingRequests.size > 0
      ) {
        for (const reqId of liveLink.pendingRequests.keys()) {
          decideShareAccessRequest(approvalLink.id, reqId, 'approve', {
            isHost: true,
          });
        }
        clearInterval(approveTimer);
      }
    }, 30);

    const apStdout = createCaptureStream();
    const apStderr = createCaptureStream();
    const apCode = await runCli(
      [
        'get',
        `${baseUrl}/s/${approvalLink.token}`,
        '--out',
        approvalOutDir,
        '--no-progress',
      ],
      {
        stdout: apStdout,
        stderr: apStderr,
        env: {},
        approvalPollIntervalMs: 30,
        approvalTimeoutMs: 5000,
      },
    );
    clearInterval(approveTimer);
    assert.equal(apCode, 0, apStderr.getText());
    assert.match(apStderr.getText(), /Waiting for host approval/i);
    assert.equal(
      fs.readFileSync(path.join(approvalOutDir, 'bundle-b.txt'), 'utf8'),
      'bundle B',
    );

    // 5. Host-approval-gated share link (pending -> denied)
    const denyLink = createShareLink({
      mode: 'send',
      items: [
        {
          relPath: 'bundle-b.txt',
          name: 'bundle-b.txt',
          isDirectory: false,
          size: 8,
        },
      ],
      expiresIn: '1h',
      autoAccept: false,
    });
    const denyTimer = setInterval(() => {
      const liveLink = getShareLinkById(denyLink.id);
      if (
        liveLink &&
        liveLink.pendingRequests &&
        liveLink.pendingRequests.size > 0
      ) {
        for (const reqId of liveLink.pendingRequests.keys()) {
          decideShareAccessRequest(denyLink.id, reqId, 'decline', {
            isHost: true,
          });
        }
        clearInterval(denyTimer);
      }
    }, 30);
    const dnStdout = createCaptureStream();
    const dnStderr = createCaptureStream();
    const dnCode = await runCli(
      [
        'get',
        `${baseUrl}/s/${denyLink.token}`,
        '--out',
        approvalOutDir,
        '--no-progress',
      ],
      {
        stdout: dnStdout,
        stderr: dnStderr,
        env: {},
        approvalPollIntervalMs: 30,
        approvalTimeoutMs: 5000,
      },
    );
    clearInterval(denyTimer);
    assert.equal(dnCode, 1);
    assert.match(dnStderr.getText(), /denied by the host/i);

    // 6. Receive-only dropbox link is rejected with a clear error
    const dropboxLink = createShareLink({
      mode: 'receive',
      name: 'Guest Dropbox',
      expiresIn: '1h',
    });
    const dbStdout = createCaptureStream();
    const dbStderr = createCaptureStream();
    const dbCode = await runCli(
      [
        'get',
        `${baseUrl}/s/${dropboxLink.token}`,
        '--out',
        approvalOutDir,
        '--no-progress',
      ],
      { stdout: dbStdout, stderr: dbStderr, env: {} },
    );
    assert.equal(dbCode, 1);
    assert.match(dbStderr.getText(), /receiving uploads only/i);
  });
});
