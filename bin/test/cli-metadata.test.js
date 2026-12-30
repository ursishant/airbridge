'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');

const TEST_ROOT = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-cli-metadata-test-'),
);
const UPLOADS_DIR = path.join(TEST_ROOT, 'uploads');
const DATA_DIR = path.join(TEST_ROOT, 'data');
fs.mkdirSync(UPLOADS_DIR, { recursive: true });
fs.mkdirSync(DATA_DIR, { recursive: true });

process.env.DISABLE_HTTPS = '1';
process.env.AIRBRIDGE_NO_AUTO_OPEN = '1';
process.env.AIRBRIDGE_DISABLE_CLIPBOARD_POLL = '1';
process.env.AIRBRIDGE_DATA_DIR = DATA_DIR;
process.env.AIRBRIDGE_UPLOADS_DIR = UPLOADS_DIR;

const { parseArgs } = require('../lib/args');
const { uploadPathsStreaming } = require('../lib/upload');
const {
  downloadTargets,
  normalizeSafeRelativePath,
  resolveSafeOutputPath,
} = require('../lib/receive');
const { computeCrc32, extractZipStream } = require('../lib/zipExtract');

function buildSyntheticZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const dataBuf = Buffer.from(entry.data || '');
    const crc = computeCrc32(dataBuf);
    const dosTime = entry.dosTime ?? 0;
    const dosDate = entry.dosDate ?? 0;
    const extraBuf = entry.extraBuf || Buffer.alloc(0);
    const hostOS = entry.hostOS ?? 3;
    const externalAttrs = entry.externalAttrs ?? (0o100644 << 16) >>> 0;

    const lfh = Buffer.alloc(30 + nameBuf.length + extraBuf.length);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0x0800, 6);
    lfh.writeUInt16LE(0, 8);
    lfh.writeUInt16LE(dosTime, 10);
    lfh.writeUInt16LE(dosDate, 12);
    lfh.writeUInt32LE(crc >>> 0, 14);
    lfh.writeUInt32LE(dataBuf.length, 18);
    lfh.writeUInt32LE(dataBuf.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(extraBuf.length, 28);
    nameBuf.copy(lfh, 30);
    extraBuf.copy(lfh, 30 + nameBuf.length);

    const cdh = Buffer.alloc(46 + nameBuf.length + extraBuf.length);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE((hostOS << 8) | 20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0x0800, 8);
    cdh.writeUInt16LE(0, 10);
    cdh.writeUInt16LE(dosTime, 12);
    cdh.writeUInt16LE(dosDate, 14);
    cdh.writeUInt32LE(crc >>> 0, 16);
    cdh.writeUInt32LE(dataBuf.length, 20);
    cdh.writeUInt32LE(dataBuf.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(extraBuf.length, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE(externalAttrs >>> 0, 38);
    cdh.writeUInt32LE(offset, 42);
    nameBuf.copy(cdh, 46);
    extraBuf.copy(cdh, 46 + nameBuf.length);

    localParts.push(lfh, dataBuf);
    centralParts.push(cdh);
    offset += lfh.length + dataBuf.length;
  }

  const cdBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function makeExtendedTimestampExtra(unixSec) {
  const buf = Buffer.alloc(9);
  buf.writeUInt16LE(0x5455, 0);
  buf.writeUInt16LE(5, 2);
  buf.writeUInt8(0x01, 4);
  buf.writeInt32LE(unixSec, 5);
  return buf;
}

describe('CLI --no-preserve-meta argument parsing', () => {
  it('defaults preserveMeta to true and disables it when --no-preserve-meta is passed', () => {
    assert.equal(parseArgs(['send', 'a.txt']).preserveMeta, true);
    assert.equal(
      parseArgs(['send', '--no-preserve-meta', 'a.txt']).preserveMeta,
      false,
    );
    assert.equal(parseArgs(['receive']).preserveMeta, true);
    assert.equal(
      parseArgs(['receive', '--no-preserve-meta']).preserveMeta,
      false,
    );
    assert.equal(
      parseArgs(['watch', '--no-preserve-meta']).preserveMeta,
      false,
    );
    assert.equal(
      parseArgs(['get', '--no-preserve-meta', 'a.txt']).preserveMeta,
      false,
    );
  });
});

describe('zipExtract metadata restoration and security guardrails', () => {
  it('restores timestamps and safe POSIX modes, strips special/world-writable bits, and respects preserveMeta=false', async () => {
    const unixSec = 1700000000;
    const extraBuf = makeExtendedTimestampExtra(unixSec);
    const zipBuf = buildSyntheticZip([
      {
        name: 'bin/run.sh',
        data: '#!/bin/sh\necho hi\n',
        extraBuf,
        externalAttrs: (0o100755 << 16) >>> 0,
      },
      {
        name: 'bin/crafted.sh',
        data: 'crafted',
        extraBuf,
        externalAttrs: (0o104777 << 16) >>> 0,
      },
    ]);

    const outPreserve = path.join(TEST_ROOT, 'zip-out-preserve');
    fs.mkdirSync(outPreserve, { recursive: true });
    await extractZipStream({
      stream: Readable.from([zipBuf]),
      outDir: outPreserve,
      overwrite: true,
      preserveMeta: true,
      ensureDir: (dir) => fs.promises.mkdir(dir, { recursive: true }),
      normalizeSafeRelativePath,
      resolveSafeOutputPath,
    });

    const runStat = fs.statSync(path.join(outPreserve, 'bin/run.sh'));
    assert.ok(Math.abs(runStat.mtimeMs - unixSec * 1000) < 1000);
    if (process.platform !== 'win32') {
      assert.equal(runStat.mode & 0o7777, 0o755);
    }

    const craftedStat = fs.statSync(path.join(outPreserve, 'bin/crafted.sh'));
    assert.ok(Math.abs(craftedStat.mtimeMs - unixSec * 1000) < 1000);
    if (process.platform !== 'win32') {
      assert.equal(craftedStat.mode & 0o7002, 0);
      assert.equal(craftedStat.mode & 0o777, 0o775);
    }

    // With preserveMeta: false, timestamps and executable bits are not restored
    const outNoPreserve = path.join(TEST_ROOT, 'zip-out-no-preserve');
    fs.mkdirSync(outNoPreserve, { recursive: true });
    const beforeMs = Date.now() - 2000;
    await extractZipStream({
      stream: Readable.from([zipBuf]),
      outDir: outNoPreserve,
      overwrite: true,
      preserveMeta: false,
      ensureDir: (dir) => fs.promises.mkdir(dir, { recursive: true }),
      normalizeSafeRelativePath,
      resolveSafeOutputPath,
    });
    const noPresStat = fs.statSync(path.join(outNoPreserve, 'bin/run.sh'));
    assert.ok(noPresStat.mtimeMs >= beforeMs);
    if (process.platform !== 'win32') {
      assert.equal(noPresStat.mode & 0o111, 0);
    }
  });

  it('continues rejecting Unix symlink entries in ZIP archives', async () => {
    const symlinkZip = buildSyntheticZip([
      {
        name: 'evil-link',
        data: '/etc/passwd',
        externalAttrs: (0o120777 << 16) >>> 0,
      },
    ]);
    const outDir = path.join(TEST_ROOT, 'zip-out-symlink');
    fs.mkdirSync(outDir, { recursive: true });
    await assert.rejects(
      () =>
        extractZipStream({
          stream: Readable.from([symlinkZip]),
          outDir,
          overwrite: true,
          preserveMeta: true,
          ensureDir: (dir) => fs.promises.mkdir(dir, { recursive: true }),
          normalizeSafeRelativePath,
          resolveSafeOutputPath,
        }),
      /Unsafe symlink entry rejected/,
    );
    assert.equal(fs.existsSync(path.join(outDir, 'evil-link')), false);
  });
});

describe('End-to-end CLI upload -> server -> CLI receive metadata preservation', () => {
  let server = null;
  let baseUrl = '';

  before(async () => {
    const { app } = require('../../server/index');
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    if (server) {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
    fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  });

  it('preserves mtime and 0o755 across single-file, parallel, and folder ZIP round-trips', async () => {
    const srcDir = path.join(TEST_ROOT, 'e2e-src');
    const folderDir = path.join(srcDir, 'scripts');
    fs.mkdirSync(folderDir, { recursive: true });

    const targetMtime = new Date(1700000000000); // 2023-11-14T22:13:20.000Z
    const singleFile = path.join(srcDir, 'hello.sh');
    const parallelFile = path.join(srcDir, 'big-tool.sh');
    const folderFile = path.join(folderDir, 'build.sh');

    fs.writeFileSync(singleFile, '#!/bin/sh\necho single\n');
    fs.writeFileSync(parallelFile, '#!/bin/sh\n' + 'x'.repeat(2048));
    fs.writeFileSync(folderFile, '#!/bin/sh\necho folder\n');

    for (const p of [singleFile, parallelFile, folderFile]) {
      if (process.platform !== 'win32') {
        fs.chmodSync(p, 0o755);
      }
      fs.utimesSync(p, targetMtime, targetMtime);
    }

    // Upload singleFile via small batch, parallelFile via parallel upload (threshold 1024), and folderDir
    await uploadPathsStreaming({
      baseUrl,
      inputPaths: [singleFile, parallelFile, folderDir],
      cwd: srcDir,
      parallelThresholdBytes: 1024,
      chunkSizeBytes: 512,
      preserveMeta: true,
    });

    // Download singleFile and parallelFile via CLI receive
    const outPreserve = path.join(TEST_ROOT, 'e2e-out-preserve');
    fs.mkdirSync(outPreserve, { recursive: true });
    await downloadTargets({
      baseUrl,
      targets: ['hello.sh', 'big-tool.sh'],
      outDir: outPreserve,
      overwrite: true,
      preserveMeta: true,
    });

    for (const name of ['hello.sh', 'big-tool.sh']) {
      const st = fs.statSync(path.join(outPreserve, name));
      assert.ok(Math.abs(st.mtimeMs - targetMtime.getTime()) < 1000);
      if (process.platform !== 'win32') {
        assert.equal(st.mode & 0o7777, 0o755);
      }
    }

    // Download folder via streaming ZIP extraction
    const outZip = path.join(TEST_ROOT, 'e2e-out-zip');
    fs.mkdirSync(outZip, { recursive: true });
    await downloadTargets({
      baseUrl,
      targets: ['scripts'],
      outDir: outZip,
      overwrite: true,
      archiveStream: true,
      preserveMeta: true,
    });

    const zipExtractedStat = fs.statSync(path.join(outZip, 'scripts/build.sh'));
    // DOS timestamps have 2-second granularity; targetMtime is even-second so exact within 2s
    assert.ok(
      Math.abs(zipExtractedStat.mtimeMs - targetMtime.getTime()) <= 2000,
    );
    if (process.platform !== 'win32') {
      assert.equal(zipExtractedStat.mode & 0o7777, 0o755);
    }

    // Download with preserveMeta: false (--no-preserve-meta)
    const outNoPreserve = path.join(TEST_ROOT, 'e2e-out-no-preserve');
    fs.mkdirSync(outNoPreserve, { recursive: true });
    const beforeDownloadMs = Date.now() - 2000;
    await downloadTargets({
      baseUrl,
      targets: ['hello.sh'],
      outDir: outNoPreserve,
      overwrite: true,
      preserveMeta: false,
    });
    const noPresStat = fs.statSync(path.join(outNoPreserve, 'hello.sh'));
    assert.ok(noPresStat.mtimeMs >= beforeDownloadMs);
    if (process.platform !== 'win32') {
      assert.equal(noPresStat.mode & 0o111, 0);
    }
  });

  it('skips sending metadata fields when preserveMeta is false on upload', async () => {
    const srcDir = path.join(TEST_ROOT, 'no-meta-src');
    fs.mkdirSync(srcDir, { recursive: true });
    const filePath = path.join(srcDir, 'script.sh');
    fs.writeFileSync(filePath, '#!/bin/sh\necho no-meta\n');
    const oldDate = new Date(1680000000000);
    if (process.platform !== 'win32') {
      fs.chmodSync(filePath, 0o755);
    }
    fs.utimesSync(filePath, oldDate, oldDate);

    const seenForms = [];
    const mockFetch = async (_url, init) => {
      seenForms.push(init.body);
      return new Response(
        JSON.stringify({
          success: true,
          files: [{ name: 'script.sh', relativePath: 'script.sh', size: 22 }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    await uploadPathsStreaming({
      baseUrl: 'http://127.0.0.1:9999',
      inputPaths: [filePath],
      cwd: srcDir,
      preserveMeta: false,
      fetchImpl: mockFetch,
    });

    assert.equal(seenForms.length, 1);
    assert.equal(seenForms[0].get('mtimes'), null);
    assert.equal(seenForms[0].get('modes'), null);
  });
});
