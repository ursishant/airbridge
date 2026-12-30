'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');

const TEST_ROOT = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-file-metadata-test-'),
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

const {
  SAFE_POSIX_MODE_MASK,
  MAX_SAFE_MTIME_MS,
  sanitizePosixMode,
  formatPosixModeOctal,
  sanitizeMtimeMs,
  parseMtimeFromHeaders,
} = require('../lib/fileMetadata');
const {
  buildStoredZipPlan,
  streamStoredZipResponse,
  streamCompressedZipResponse,
} = require('../lib/fastZip');

let appServer = null;
let baseUrl = '';

function parseCentralDirExternalAttrs(zipBuf) {
  const results = new Map();
  let offset = 0;
  while (offset + 46 <= zipBuf.length) {
    if (zipBuf.readUInt32LE(offset) === 0x02014b50) {
      const nameLen = zipBuf.readUInt16LE(offset + 28);
      const extraLen = zipBuf.readUInt16LE(offset + 30);
      const commentLen = zipBuf.readUInt16LE(offset + 32);
      const externalAttrs = zipBuf.readUInt32LE(offset + 38);
      const name = zipBuf
        .subarray(offset + 46, offset + 46 + nameLen)
        .toString('utf8');
      results.set(name, externalAttrs);
      offset += 46 + nameLen + extraLen + commentLen;
      continue;
    }
    offset += 1;
  }
  return results;
}

describe('fileMetadata helper unit tests', () => {
  it('strips setuid, setgid, sticky, world-writable, and file-type bits', () => {
    assert.equal(SAFE_POSIX_MODE_MASK, 0o775);
    assert.equal(sanitizePosixMode(0o755), 0o755);
    assert.equal(sanitizePosixMode(0o644), 0o644);
    assert.equal(sanitizePosixMode(0o100755), 0o755);
    assert.equal(sanitizePosixMode(0o4777), 0o775);
    assert.equal(sanitizePosixMode(0o2777), 0o775);
    assert.equal(sanitizePosixMode(0o1777), 0o775);
    assert.equal(sanitizePosixMode('04777'), 0o775);
    assert.equal(sanitizePosixMode('0o2777'), 0o775);
    assert.equal(sanitizePosixMode('0755'), 0o755);
    assert.equal(sanitizePosixMode(String(0o755)), 0o755);
    assert.equal(sanitizePosixMode(0o002), null);
    assert.equal(sanitizePosixMode(0o000), null);
    assert.equal(sanitizePosixMode('invalid'), null);
    assert.equal(formatPosixModeOctal(0o4755), '0755');
    assert.equal(formatPosixModeOctal(0o2777), '0775');
  });

  it('validates and clamps timestamps safely', () => {
    assert.equal(sanitizeMtimeMs(1700000000123.9), 1700000000123);
    assert.equal(sanitizeMtimeMs('1700000000000'), 1700000000000);
    assert.equal(sanitizeMtimeMs(-5000), null);
    assert.equal(sanitizeMtimeMs(0), null);
    assert.equal(sanitizeMtimeMs(Number.NaN), null);
    assert.equal(sanitizeMtimeMs(Infinity), null);
    assert.equal(
      sanitizeMtimeMs(MAX_SAFE_MTIME_MS + 999999),
      MAX_SAFE_MTIME_MS,
    );
    assert.equal(
      parseMtimeFromHeaders(null, 'Tue, 14 Nov 2023 22:13:20 GMT'),
      Date.parse('Tue, 14 Nov 2023 22:13:20 GMT'),
    );
    assert.equal(
      parseMtimeFromHeaders('1700000000500', 'Tue, 14 Nov 2023 22:13:20 GMT'),
      1700000000500,
    );
  });
});

describe('fastZip central directory POSIX mode encoding', () => {
  it('writes actual sanitized POSIX mode into central directory externalAttrs for stored and compressed ZIPs', async () => {
    const srcDir = path.join(TEST_ROOT, 'zip-src');
    fs.mkdirSync(srcDir, { recursive: true });
    const scriptPath = path.join(srcDir, 'run.sh');
    const craftedPath = path.join(srcDir, 'crafted.txt');
    fs.writeFileSync(scriptPath, '#!/bin/sh\necho hi\n'.repeat(20));
    fs.writeFileSync(craftedPath, 'hello world\n'.repeat(20));

    const targetMtime = 1700000000000;
    const entries = [
      {
        fullPath: scriptPath,
        archiveName: 'run.sh',
        size: fs.statSync(scriptPath).size,
        mtimeMs: targetMtime,
        mode: 0o755,
      },
      {
        fullPath: craftedPath,
        archiveName: 'crafted.txt',
        size: fs.statSync(craftedPath).size,
        mtimeMs: targetMtime,
        mode: 0o4777,
      },
    ];

    // Stored ZIP
    const storedPlan = buildStoredZipPlan(entries);
    const storedChunks = [];
    const storedRes = new PassThrough();
    storedRes.setHeader = () => {};
    storedRes.on('data', (c) => storedChunks.push(c));
    const storedEnd = new Promise((resolve) => storedRes.on('finish', resolve));
    await streamStoredZipResponse(
      storedPlan,
      { method: 'GET', headers: {} },
      storedRes,
    );
    await storedEnd;
    const storedAttrs = parseCentralDirExternalAttrs(
      Buffer.concat(storedChunks),
    );
    assert.equal((storedAttrs.get('run.sh') >>> 16) & 0o177777, 0o100755);
    assert.equal((storedAttrs.get('crafted.txt') >>> 16) & 0o177777, 0o100775);

    // Compressed ZIP
    const compChunks = [];
    const compRes = new PassThrough();
    compRes.setHeader = () => {};
    compRes.on('data', (c) => compChunks.push(c));
    const compEnd = new Promise((resolve) => compRes.on('finish', resolve));
    await streamCompressedZipResponse(
      entries,
      { method: 'GET', headers: {} },
      compRes,
    );
    await compEnd;
    const compAttrs = parseCentralDirExternalAttrs(Buffer.concat(compChunks));
    assert.equal((compAttrs.get('run.sh') >>> 16) & 0o177777, 0o100755);
    assert.equal((compAttrs.get('crafted.txt') >>> 16) & 0o177777, 0o100775);
  });
});

describe('Node server upload metadata ingest and download headers', () => {
  before(async () => {
    const { app } = require('../index');
    appServer = http.createServer(app);
    await new Promise((resolve) => appServer.listen(0, '127.0.0.1', resolve));
    const addr = appServer.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    if (appServer) {
      appServer.closeAllConnections?.();
      await new Promise((resolve) => appServer.close(resolve));
    }
    fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  });

  it('preserves mtime and strips dangerous mode bits on POST /api/upload and emits download headers', async () => {
    const targetMtimeMs = 1700000000000; // 2023-11-14T22:13:20.000Z
    const form = new FormData();
    form.append(
      'paths',
      JSON.stringify(['deploy.sh', 'crafted-suid.bin', 'bad-mtime.txt']),
    );
    form.append('mtimes', JSON.stringify([targetMtimeMs, targetMtimeMs, -999]));
    form.append('modes', JSON.stringify(['0755', '04777', 'invalid']));
    form.append('files', new Blob(['#!/bin/sh\necho ok\n']), 'deploy.sh');
    form.append('files', new Blob(['binary-payload']), 'crafted-suid.bin');
    form.append('files', new Blob(['fallback']), 'bad-mtime.txt');

    const res = await fetch(`${baseUrl}/api/upload`, {
      method: 'POST',
      body: form,
    });
    assert.equal(res.status, 200);

    const deployStat = fs.statSync(path.join(UPLOADS_DIR, 'deploy.sh'));
    assert.ok(Math.abs(deployStat.mtimeMs - targetMtimeMs) < 1000);
    if (process.platform !== 'win32') {
      assert.equal(deployStat.mode & 0o7777, 0o755);
    }

    const craftedStat = fs.statSync(path.join(UPLOADS_DIR, 'crafted-suid.bin'));
    assert.ok(Math.abs(craftedStat.mtimeMs - targetMtimeMs) < 1000);
    if (process.platform !== 'win32') {
      assert.equal(craftedStat.mode & 0o7002, 0);
      assert.equal(craftedStat.mode & 0o777, 0o775);
    }

    // Malformed metadata does not abort upload
    assert.ok(fs.existsSync(path.join(UPLOADS_DIR, 'bad-mtime.txt')));

    // Single-file download emits Last-Modified, X-AirBridge-Mtime-Ms, X-AirBridge-Mode
    const dlRes = await fetch(`${baseUrl}/api/files/deploy.sh`);
    assert.equal(dlRes.status, 200);
    assert.ok(dlRes.headers.get('last-modified'));
    const headerMs = Number(dlRes.headers.get('x-airbridge-mtime-ms'));
    assert.ok(Math.abs(headerMs - targetMtimeMs) < 1000);
    if (process.platform !== 'win32') {
      assert.equal(dlRes.headers.get('x-airbridge-mode'), '0755');
    }
    await dlRes.arrayBuffer();
  });

  it('preserves mtime and strips dangerous mode bits on POST /api/upload-parallel', async () => {
    const targetMtimeMs = 1690000000000;
    const payload = Buffer.from('parallel-chunk-data-0123456789');
    const chunk0 = payload.subarray(0, 15);
    const chunk1 = payload.subarray(15);
    const fileId = `meta_parallel_${Date.now()}`;

    for (const [idx, buf] of [chunk0, chunk1].entries()) {
      const form = new FormData();
      form.append('fileId', fileId);
      form.append('chunkIndex', String(idx));
      form.append('totalChunks', '2');
      form.append('chunkSize', '15');
      form.append('filename', 'parallel-exec.sh');
      form.append('relativePath', 'parallel-exec.sh');
      form.append('fileSize', String(payload.length));
      form.append('mtimeMs', String(targetMtimeMs));
      form.append('mode', '02755');
      form.append('chunk', new Blob([buf]), 'parallel-exec.sh');

      const res = await fetch(`${baseUrl}/api/upload-parallel`, {
        method: 'POST',
        body: form,
      });
      assert.equal(res.status, 200);
    }

    const st = fs.statSync(path.join(UPLOADS_DIR, 'parallel-exec.sh'));
    assert.ok(Math.abs(st.mtimeMs - targetMtimeMs) < 1000);
    if (process.platform !== 'win32') {
      assert.equal(st.mode & 0o7002, 0);
      assert.equal(st.mode & 0o777, 0o755);
    }
  });

  it('remains backward-compatible when uploads omit metadata fields', async () => {
    const form = new FormData();
    form.append('files', new Blob(['legacy-client-payload']), 'legacy.txt');
    const res = await fetch(`${baseUrl}/api/upload`, {
      method: 'POST',
      body: form,
    });
    assert.equal(res.status, 200);
    assert.equal(
      fs.readFileSync(path.join(UPLOADS_DIR, 'legacy.txt'), 'utf8'),
      'legacy-client-payload',
    );
  });
});
