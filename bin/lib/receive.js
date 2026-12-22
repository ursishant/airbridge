'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const { extractZipStream } = require('./zipExtract');

const DEFAULT_CONCURRENCY = 6;
const PART_SUFFIX = '.airbridge.part';
const META_SUFFIX = '.airbridge.part.meta.json';
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

function normalizeSha256Header(value) {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  return SHA256_HEX_RE.test(normalized) ? normalized : null;
}

function getPartPaths(destPath) {
  return {
    partPath: `${destPath}${PART_SUFFIX}`,
    metaPath: `${destPath}${META_SUFFIX}`,
  };
}

async function computeFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

async function readPartMetadata(metaPath) {
  try {
    const raw = await fs.promises.readFile(metaPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      sha256: normalizeSha256Header(parsed.sha256),
      totalBytes:
        Number.isFinite(Number(parsed.totalBytes)) &&
        Number(parsed.totalBytes) >= 0
          ? Number(parsed.totalBytes)
          : null,
      leaseToken:
        typeof parsed.leaseToken === 'string' && parsed.leaseToken.trim()
          ? parsed.leaseToken.trim()
          : null,
    };
  } catch {
    return null;
  }
}

async function writePartMetadata(metaPath, metadata) {
  try {
    await fs.promises.writeFile(
      metaPath,
      `${JSON.stringify(metadata, null, 2)}\n`,
      'utf8',
    );
  } catch {
    // Best-effort sidecar persistence
  }
}

async function cleanupPartFiles(partPath, metaPath) {
  await Promise.all([
    fs.promises.unlink(partPath).catch(() => {}),
    fs.promises.unlink(metaPath).catch(() => {}),
  ]);
}

function parseTotalBytesFromHeaders(headers, isPartial) {
  if (!headers || typeof headers.get !== 'function') return null;
  if (isPartial) {
    const contentRange = headers.get('content-range') || '';
    const match = /bytes\s+\d+-\d+\/(\d+)/i.exec(contentRange);
    if (match) {
      const total = Number(match[1]);
      if (Number.isFinite(total) && total >= 0) return total;
    }
  }
  const rawLen = headers.get('content-length');
  if (rawLen !== null && rawLen !== undefined && rawLen !== '') {
    const len = Number(rawLen);
    if (Number.isFinite(len) && len >= 0) return len;
  }
  return null;
}

function normalizeConcurrency(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 1) {
    return DEFAULT_CONCURRENCY;
  }
  return Math.max(1, Math.floor(num));
}

async function ensureDirCached(
  dirPath,
  createdDirs = null,
  inFlightDirs = null,
) {
  const resolvedDir = path.resolve(dirPath);
  if (createdDirs && createdDirs.has(resolvedDir)) {
    return;
  }
  if (inFlightDirs && inFlightDirs.has(resolvedDir)) {
    await inFlightDirs.get(resolvedDir);
    return;
  }
  const mkdirPromise = fs.promises.mkdir(resolvedDir, { recursive: true });
  if (inFlightDirs) {
    inFlightDirs.set(resolvedDir, mkdirPromise);
  }
  try {
    await mkdirPromise;
    if (createdDirs) {
      createdDirs.add(resolvedDir);
    }
  } finally {
    if (inFlightDirs) {
      inFlightDirs.delete(resolvedDir);
    }
  }
}

async function runWithConcurrency(items, concurrency, worker) {
  if (!Array.isArray(items) || items.length === 0) {
    return [];
  }
  const limit = Math.min(normalizeConcurrency(concurrency), items.length);
  const results = Array.from({ length: items.length });
  let nextIndex = 0;
  let firstError = null;

  async function runWorker() {
    while (true) {
      if (firstError) return;
      const idx = nextIndex;
      if (idx >= items.length) return;
      nextIndex += 1;
      try {
        results[idx] = await worker(items[idx], idx);
      } catch (err) {
        if (!firstError) {
          firstError = err;
        }
        return;
      }
    }
  }

  const workers = [];
  for (let i = 0; i < limit; i += 1) {
    workers.push(runWorker());
  }
  await Promise.all(workers);

  if (firstError) {
    throw firstError;
  }
  return results;
}

function normalizeSafeRelativePath(rawPath) {
  if (typeof rawPath !== 'string') {
    throw new Error('Invalid relative path: expected a non-empty string.');
  }
  if (rawPath.includes('\0')) {
    throw new Error('Invalid relative path: null bytes are not allowed.');
  }

  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new Error('Invalid relative path: path cannot be empty.');
  }
  if (
    /^[a-zA-Z]:/.test(trimmed) ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('\\')
  ) {
    throw new Error(`Unsafe absolute path rejected: ${rawPath}`);
  }

  const unified = trimmed.replace(/\\/g, '/');
  const rawSegments = unified.split('/');
  const cleanSegments = [];

  for (const segment of rawSegments) {
    if (segment === '' || segment === '.') {
      continue;
    }
    if (segment === '..') {
      throw new Error(`Unsafe path traversal segment rejected: ${rawPath}`);
    }
    cleanSegments.push(segment);
  }

  if (cleanSegments.length === 0) {
    throw new Error(`Invalid relative path: ${rawPath}`);
  }

  return cleanSegments.join('/');
}

function resolveSafeOutputPath(outDir, relPath) {
  const safeRel = normalizeSafeRelativePath(relPath);
  const resolvedRoot = path.resolve(outDir);
  const targetPath = path.resolve(resolvedRoot, ...safeRel.split('/'));
  const relativeCheck = path.relative(resolvedRoot, targetPath);

  if (
    !relativeCheck ||
    relativeCheck.startsWith('..') ||
    path.isAbsolute(relativeCheck)
  ) {
    throw new Error(
      `Unsafe output path escapes destination directory: ${relPath}`,
    );
  }

  return {
    safeRel,
    destPath: targetPath,
  };
}

function encodeRemotePath(rawPath) {
  const safeRel = normalizeSafeRelativePath(rawPath);
  return safeRel.split('/').map(encodeURIComponent).join('/');
}

function buildAuthHeaders(pin, extraHeaders = {}) {
  const headers = { ...extraHeaders };
  if (pin) {
    headers['X-AirBridge-Pin'] = pin;
  }
  return headers;
}

async function parseErrorResponse(response, fallbackMessage) {
  let payload = null;
  try {
    const contentType =
      response.headers && typeof response.headers.get === 'function'
        ? response.headers.get('content-type') || ''
        : '';
    if (contentType.includes('application/json')) {
      payload = await response.json();
    } else {
      const text = await response.text();
      if (text) {
        try {
          payload = JSON.parse(text);
        } catch {
          payload = { error: text.trim().slice(0, 200) };
        }
      }
    }
  } catch {
    payload = null;
  }

  const reason =
    (payload && payload.error) ||
    `${fallbackMessage} (HTTP ${response.status})`;
  const err = new Error(reason);
  err.statusCode = response.status;
  return err;
}

function resolveSameOriginApiUrl(baseUrl, rawUrlPath) {
  if (typeof rawUrlPath !== 'string' || !rawUrlPath.startsWith('/api/')) {
    throw new Error(`Unsafe server download URL rejected: ${rawUrlPath}`);
  }
  const base = new URL(baseUrl);
  const resolved = new URL(rawUrlPath, base);
  if (resolved.origin !== base.origin) {
    throw new Error(`Cross-origin server download URL rejected: ${rawUrlPath}`);
  }
  return resolved.toString();
}

async function writeChunkWithBackpressure(stream, chunk) {
  const canContinue = stream.write(chunk);
  if (canContinue) {
    return;
  }
  await new Promise((resolve, reject) => {
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onError = (err) => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      stream.off('drain', onDrain);
      stream.off('error', onError);
    };
    stream.once('drain', onDrain);
    stream.once('error', onError);
  });
}

async function pipeResponseBodyToStream(
  response,
  destinationStream,
  onBytesWritten = null,
) {
  let bytesWritten = 0;

  if (!response.body) {
    if (typeof response.arrayBuffer === 'function') {
      const buf = Buffer.from(await response.arrayBuffer());
      if (buf.length > 0) {
        await writeChunkWithBackpressure(destinationStream, buf);
        bytesWritten += buf.length;
        if (onBytesWritten) onBytesWritten(buf.length);
      }
    }
    return bytesWritten;
  }

  const iterable =
    typeof response.body.getReader === 'function'
      ? Readable.fromWeb(response.body)
      : response.body;

  for await (const chunk of iterable) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (buf.length > 0) {
      await writeChunkWithBackpressure(destinationStream, buf);
      bytesWritten += buf.length;
      if (onBytesWritten) onBytesWritten(buf.length);
    }
  }

  return bytesWritten;
}

async function listRemoteFiles(options) {
  const { baseUrl, pin = null, fetchImpl = fetch } = options;

  const response = await fetchImpl(`${baseUrl}/api/files`, {
    method: 'GET',
    headers: buildAuthHeaders(pin, { Accept: 'application/json' }),
  });

  if (!response.ok) {
    throw await parseErrorResponse(response, 'Failed to list remote files');
  }

  let payload = null;
  try {
    payload = await response.json();
  } catch {
    throw new Error('Server returned invalid JSON for file listing.');
  }

  const files = Array.isArray(payload && payload.files) ? payload.files : [];
  return { files };
}

async function fetchFolderManifest(options) {
  const { baseUrl, remotePath, pin = null, fetchImpl = fetch } = options;

  const encoded = encodeRemotePath(remotePath);
  const response = await fetchImpl(
    `${baseUrl}/api/folder-manifest/${encoded}`,
    {
      method: 'GET',
      headers: buildAuthHeaders(pin, { Accept: 'application/json' }),
    },
  );

  if (!response.ok) {
    throw await parseErrorResponse(
      response,
      `Failed to read folder manifest for "${remotePath}"`,
    );
  }

  let payload = null;
  try {
    payload = await response.json();
  } catch {
    throw new Error(
      `Server returned invalid JSON for folder manifest "${remotePath}".`,
    );
  }

  return {
    folderName:
      typeof payload?.folderName === 'string'
        ? payload.folderName
        : path.posix.basename(normalizeSafeRelativePath(remotePath)),
    totalBytes: Number(payload?.totalBytes) || 0,
    files: Array.isArray(payload?.files) ? payload.files : [],
  };
}

async function downloadUrlToStream(options) {
  const { url, pin = null, destinationStream, fetchImpl = fetch } = options;

  const response = await fetchImpl(url, {
    method: 'GET',
    headers: buildAuthHeaders(pin),
  });

  if (!response.ok) {
    throw await parseErrorResponse(response, 'Download failed');
  }

  const bytesWritten = await pipeResponseBodyToStream(
    response,
    destinationStream,
  );
  return { bytesWritten };
}

async function downloadUrlToFile(options) {
  const {
    url,
    destPath,
    overwrite = false,
    resume = false,
    pin = null,
    createdDirs = null,
    inFlightDirs = null,
    fetchImpl = fetch,
  } = options;

  if (!overwrite) {
    let destExists = false;
    try {
      await fs.promises.access(destPath);
      destExists = true;
    } catch {
      destExists = false;
    }
    if (destExists) {
      const existsErr = new Error(
        `Destination file already exists: ${destPath}. Pass --overwrite to replace it.`,
      );
      existsErr.code = 'EEXIST';
      throw existsErr;
    }
  }

  const { partPath, metaPath } = getPartPaths(destPath);
  let resumeOffset = 0;
  let expectedSha256 = null;
  let expectedTotalBytes = null;
  let leaseToken = null;

  if (resume) {
    let existingSize = 0;
    try {
      const stat = await fs.promises.stat(partPath);
      if (stat.isFile() && stat.size > 0) {
        existingSize = stat.size;
      }
    } catch {
      existingSize = 0;
    }

    if (existingSize > 0) {
      const sidecar = await readPartMetadata(metaPath);
      leaseToken = sidecar?.leaseToken || null;
      expectedSha256 = sidecar?.sha256 || null;
      expectedTotalBytes = sidecar?.totalBytes ?? null;

      const headHeaders = buildAuthHeaders(
        pin,
        leaseToken ? { 'X-AirBridge-Download-Lease': leaseToken } : {},
      );
      const headResponse = await fetchImpl(url, {
        method: 'HEAD',
        headers: headHeaders,
      });

      if (!headResponse.ok) {
        throw await parseErrorResponse(headResponse, 'Resume probe failed');
      }

      const remoteSha256 = normalizeSha256Header(
        headResponse.headers && typeof headResponse.headers.get === 'function'
          ? headResponse.headers.get('x-content-sha256')
          : null,
      );
      const remoteTotalBytes = parseTotalBytesFromHeaders(
        headResponse.headers,
        false,
      );
      const renewedLease =
        headResponse.headers && typeof headResponse.headers.get === 'function'
          ? headResponse.headers.get('x-airbridge-download-lease')
          : null;
      if (renewedLease) {
        leaseToken = renewedLease.trim() || leaseToken;
      }

      if (expectedSha256 && remoteSha256 && expectedSha256 !== remoteSha256) {
        const mismatchErr = new Error(
          `Remote file checksum changed (expected ${expectedSha256}, got ${remoteSha256}); cannot safely resume "${destPath}". Remove the partial file or re-run without --resume.`,
        );
        mismatchErr.code = 'ECHECKSUM_MISMATCH';
        throw mismatchErr;
      }

      if (
        remoteTotalBytes !== null &&
        remoteTotalBytes > 0 &&
        existingSize > remoteTotalBytes
      ) {
        const sizeErr = new Error(
          `Local partial file (${existingSize} bytes) exceeds remote size (${remoteTotalBytes} bytes); cannot resume "${destPath}".`,
        );
        sizeErr.code = 'ERESUME_STALE';
        throw sizeErr;
      }

      expectedSha256 = remoteSha256 || expectedSha256;
      if (remoteTotalBytes !== null) {
        expectedTotalBytes = remoteTotalBytes;
      }

      if (
        expectedTotalBytes !== null &&
        expectedTotalBytes > 0 &&
        existingSize === expectedTotalBytes
      ) {
        if (expectedSha256) {
          const actualSha256 = await computeFileSha256(partPath);
          if (actualSha256 !== expectedSha256) {
            await cleanupPartFiles(partPath, metaPath);
            const corruptErr = new Error(
              `Downloaded partial file checksum mismatch for "${destPath}" (expected ${expectedSha256}, got ${actualSha256}).`,
            );
            corruptErr.code = 'ECHECKSUM_MISMATCH';
            throw corruptErr;
          }
        }
        await ensureDirCached(
          path.dirname(destPath),
          createdDirs,
          inFlightDirs,
        );
        await fs.promises.rename(partPath, destPath);
        await fs.promises.unlink(metaPath).catch(() => {});
        return {
          path: destPath,
          bytesWritten: existingSize,
          resumed: true,
        };
      }

      resumeOffset = existingSize;
    }
  }

  const requestHeaders = {
    'X-Request-Content-SHA256': '1',
  };
  if (leaseToken) {
    requestHeaders['X-AirBridge-Download-Lease'] = leaseToken;
  }
  if (resumeOffset > 0) {
    requestHeaders.Range = `bytes=${resumeOffset}-`;
  }

  const response = await fetchImpl(url, {
    method: 'GET',
    headers: buildAuthHeaders(pin, requestHeaders),
  });

  if (!response.ok) {
    throw await parseErrorResponse(response, 'Download failed');
  }

  const responseSha256 = normalizeSha256Header(
    response.headers && typeof response.headers.get === 'function'
      ? response.headers.get('x-content-sha256')
      : null,
  );
  const responseLease =
    response.headers && typeof response.headers.get === 'function'
      ? response.headers.get('x-airbridge-download-lease')
      : null;
  if (responseLease) {
    leaseToken = responseLease.trim() || leaseToken;
  }

  if (resumeOffset > 0) {
    if (expectedSha256 && responseSha256 && expectedSha256 !== responseSha256) {
      if (response.body && typeof response.body.cancel === 'function') {
        response.body.cancel().catch(() => {});
      }
      const mismatchErr = new Error(
        `Remote file checksum changed during resume for "${destPath}" (expected ${expectedSha256}, got ${responseSha256}).`,
      );
      mismatchErr.code = 'ECHECKSUM_MISMATCH';
      throw mismatchErr;
    }
    if (response.status !== 206) {
      resumeOffset = 0;
    }
  }

  const finalExpectedSha256 = responseSha256 || expectedSha256 || null;
  const responseTotalBytes = parseTotalBytesFromHeaders(
    response.headers,
    response.status === 206,
  );
  const finalTotalBytes =
    responseTotalBytes !== null ? responseTotalBytes : expectedTotalBytes;

  await ensureDirCached(path.dirname(destPath), createdDirs, inFlightDirs);

  await writePartMetadata(metaPath, {
    sha256: finalExpectedSha256,
    totalBytes: finalTotalBytes,
    leaseToken: leaseToken || null,
    updatedAt: Date.now(),
  });

  let createdFile = false;
  let writtenNow = 0;
  let fileStream;
  try {
    fileStream = fs.createWriteStream(partPath, {
      flags: resumeOffset > 0 ? 'a' : 'w',
    });

    await new Promise((resolve, reject) => {
      const onOpen = () => {
        createdFile = true;
        cleanup();
        resolve();
      };
      const onError = (err) => {
        cleanup();
        reject(err);
      };
      const cleanup = () => {
        fileStream.off('open', onOpen);
        fileStream.off('error', onError);
      };
      fileStream.once('open', onOpen);
      fileStream.once('error', onError);
    });

    await pipeResponseBodyToStream(response, fileStream, (delta) => {
      writtenNow += delta;
    });

    await new Promise((resolve, reject) => {
      fileStream.once('error', reject);
      fileStream.end(() => resolve());
    });

    if (finalExpectedSha256) {
      const actualSha256 = await computeFileSha256(partPath);
      if (actualSha256 !== finalExpectedSha256) {
        await cleanupPartFiles(partPath, metaPath);
        const corruptErr = new Error(
          `Downloaded file checksum mismatch for "${destPath}" (expected ${finalExpectedSha256}, got ${actualSha256}).`,
        );
        corruptErr.code = 'ECHECKSUM_MISMATCH';
        throw corruptErr;
      }
    }

    await fs.promises.rename(partPath, destPath);
    await fs.promises.unlink(metaPath).catch(() => {});

    return {
      path: destPath,
      bytesWritten: resumeOffset + writtenNow,
      resumed: resumeOffset > 0,
    };
  } catch (err) {
    if (fileStream && !fileStream.destroyed) {
      await new Promise((resolve) => {
        const done = () => resolve();
        fileStream.once('close', done);
        fileStream.once('error', done);
        if (!fileStream.writableEnded) {
          fileStream.end();
        } else {
          fileStream.destroy();
        }
      });
    }
    if (createdFile && resumeOffset === 0 && writtenNow === 0) {
      await cleanupPartFiles(partPath, metaPath);
    }
    throw err;
  }
}

async function downloadArchiveToDir(options) {
  const {
    url,
    outDir,
    overwrite = false,
    pin = null,
    createdDirs = null,
    inFlightDirs = null,
    fetchImpl = fetch,
  } = options;

  const response = await fetchImpl(url, {
    method: 'GET',
    headers: buildAuthHeaders(pin),
  });

  if (!response.ok) {
    const err = await parseErrorResponse(response, 'Archive download failed');
    if (
      response.status === 404 ||
      response.status === 405 ||
      response.status === 501
    ) {
      err.archiveStreamUnsupported = true;
    }
    throw err;
  }

  const contentType =
    response.headers && typeof response.headers.get === 'function'
      ? (response.headers.get('content-type') || '').toLowerCase()
      : '';
  if (
    contentType &&
    !contentType.includes('application/zip') &&
    !contentType.includes('application/octet-stream') &&
    !contentType.includes('application/x-zip')
  ) {
    if (response.body && typeof response.body.cancel === 'function') {
      response.body.cancel().catch(() => {});
    }
    const err = new Error(
      `Archive endpoint returned unexpected content-type: ${contentType}`,
    );
    err.archiveStreamUnsupported = true;
    throw err;
  }

  let stream = response.body;
  if (!stream) {
    if (typeof response.arrayBuffer === 'function') {
      const buf = Buffer.from(await response.arrayBuffer());
      stream = Readable.from([buf]);
    } else {
      throw new Error('Archive response has no readable body.');
    }
  }

  try {
    return await extractZipStream({
      stream,
      outDir,
      overwrite,
      ensureDir: (dirPath) =>
        ensureDirCached(dirPath, createdDirs, inFlightDirs),
      normalizeSafeRelativePath,
      resolveSafeOutputPath,
    });
  } catch (err) {
    if (response.body && typeof response.body.cancel === 'function') {
      response.body.cancel().catch(() => {});
    }
    throw err;
  }
}

async function downloadFolderViaManifest(options) {
  const {
    baseUrl,
    remotePath,
    outDir,
    overwrite = false,
    resume = false,
    concurrency = DEFAULT_CONCURRENCY,
    pin = null,
    createdDirs = new Set(),
    inFlightDirs = new Map(),
    fetchImpl = fetch,
  } = options;

  const manifest = await fetchFolderManifest({
    baseUrl,
    remotePath,
    pin,
    fetchImpl,
  });

  const safeFolderName = normalizeSafeRelativePath(
    manifest.folderName || remotePath,
  );

  const downloaded = await runWithConcurrency(
    manifest.files,
    concurrency,
    async (entry) => {
      const safeEntryRel = normalizeSafeRelativePath(
        entry && entry.relativePath,
      );
      const combinedRel =
        safeEntryRel === safeFolderName ||
        safeEntryRel.startsWith(`${safeFolderName}/`)
          ? safeEntryRel
          : `${safeFolderName}/${safeEntryRel}`;
      const { destPath } = resolveSafeOutputPath(outDir, combinedRel);

      const fileUrl =
        entry && typeof entry.url === 'string'
          ? resolveSameOriginApiUrl(baseUrl, entry.url)
          : `${baseUrl}/api/files/${encodeRemotePath(combinedRel)}`;

      const res = await downloadUrlToFile({
        url: fileUrl,
        destPath,
        overwrite,
        resume,
        pin,
        createdDirs,
        inFlightDirs,
        fetchImpl,
      });
      return {
        remotePath: combinedRel,
        localPath: res.path,
        size: res.bytesWritten,
      };
    },
  );

  return downloaded;
}

async function downloadFolder(options) {
  const {
    baseUrl,
    remotePath,
    outDir,
    overwrite = false,
    resume = false,
    concurrency = DEFAULT_CONCURRENCY,
    archiveStream = true,
    pin = null,
    createdDirs = new Set(),
    inFlightDirs = new Map(),
    fetchImpl = fetch,
  } = options;

  if (archiveStream && !resume) {
    const archiveUrl = `${baseUrl}/api/download-folder/${encodeRemotePath(remotePath)}?compress=0`;
    try {
      return await downloadArchiveToDir({
        url: archiveUrl,
        outDir,
        overwrite,
        pin,
        createdDirs,
        inFlightDirs,
        fetchImpl,
      });
    } catch (err) {
      if (!err || !err.archiveStreamUnsupported) {
        throw err;
      }
    }
  }

  return downloadFolderViaManifest({
    baseUrl,
    remotePath,
    outDir,
    overwrite,
    resume,
    concurrency,
    pin,
    createdDirs,
    inFlightDirs,
    fetchImpl,
  });
}

async function downloadTargets(options) {
  const {
    baseUrl,
    targets = [],
    outDir = process.cwd(),
    toStdout = false,
    zip = false,
    all = false,
    overwrite = false,
    resume = false,
    concurrency = DEFAULT_CONCURRENCY,
    archiveStream = true,
    pin = null,
    stdout = process.stdout,
    fetchImpl = fetch,
  } = options;

  if (all && targets.length > 0) {
    throw new Error('Cannot specify both --all and explicit remote paths.');
  }

  if (!all && targets.length === 0) {
    throw new Error(
      'At least one remote file or folder path is required (or pass --all).',
    );
  }

  if (toStdout && !all && targets.length > 1) {
    throw new Error('Cannot stream multiple targets to stdout.');
  }

  if (toStdout && all && !zip) {
    throw new Error('Cannot stream --all to stdout without --zip.');
  }

  const createdDirs = new Set();
  const inFlightDirs = new Map();
  const downloaded = [];

  if (all) {
    if (zip) {
      const url = `${baseUrl}/api/download-zip`;
      if (toStdout) {
        const res = await downloadUrlToStream({
          url,
          pin,
          destinationStream: stdout,
          fetchImpl,
        });
        return {
          mode: 'stdout',
          files: [
            {
              remotePath: 'AirBridge_Files.zip',
              localPath: '-',
              size: res.bytesWritten,
            },
          ],
          totalBytes: res.bytesWritten,
        };
      }
      const { destPath } = resolveSafeOutputPath(outDir, 'AirBridge_Files.zip');
      const res = await downloadUrlToFile({
        url,
        destPath,
        overwrite,
        pin,
        createdDirs,
        inFlightDirs,
        fetchImpl,
      });
      downloaded.push({
        remotePath: 'AirBridge_Files.zip',
        localPath: res.path,
        size: res.bytesWritten,
      });
      return {
        mode: 'files',
        outDir: path.resolve(outDir),
        files: downloaded,
        totalBytes: res.bytesWritten,
      };
    }

    if (archiveStream && !resume) {
      try {
        const extracted = await downloadArchiveToDir({
          url: `${baseUrl}/api/download-zip?compress=0`,
          outDir,
          overwrite,
          pin,
          createdDirs,
          inFlightDirs,
          fetchImpl,
        });
        const totalBytes = extracted.reduce(
          (sum, f) => sum + (Number(f.size) || 0),
          0,
        );
        return {
          mode: 'files',
          outDir: path.resolve(outDir),
          files: extracted,
          totalBytes,
        };
      } catch (err) {
        if (!err || !err.archiveStreamUnsupported) {
          throw err;
        }
      }
    }

    const { files } = await listRemoteFiles({ baseUrl, pin, fetchImpl });
    const perItemResults = await runWithConcurrency(
      files,
      concurrency,
      async (item) => {
        const safeName = normalizeSafeRelativePath(item.name);
        if (item.isDirectory) {
          return downloadFolder({
            baseUrl,
            remotePath: safeName,
            outDir,
            overwrite,
            resume,
            concurrency,
            archiveStream: false,
            pin,
            createdDirs,
            inFlightDirs,
            fetchImpl,
          });
        }
        const { destPath } = resolveSafeOutputPath(outDir, safeName);
        const url = `${baseUrl}/api/files/${encodeRemotePath(safeName)}`;
        const res = await downloadUrlToFile({
          url,
          destPath,
          overwrite,
          resume,
          pin,
          createdDirs,
          inFlightDirs,
          fetchImpl,
        });
        return [
          { remotePath: safeName, localPath: res.path, size: res.bytesWritten },
        ];
      },
    );

    for (const batch of perItemResults) {
      downloaded.push(...batch);
    }

    const totalBytes = downloaded.reduce(
      (sum, f) => sum + (Number(f.size) || 0),
      0,
    );
    return {
      mode: 'files',
      outDir: path.resolve(outDir),
      files: downloaded,
      totalBytes,
    };
  }

  // Fetch top-level listing to detect top-level directories cleanly before downloading
  let topLevelMap = null;
  try {
    const { files } = await listRemoteFiles({ baseUrl, pin, fetchImpl });
    topLevelMap = new Map(files.map((item) => [item.name, item]));
  } catch {
    topLevelMap = null;
  }

  if (toStdout) {
    const safeTarget = normalizeSafeRelativePath(targets[0]);
    const encodedTarget = encodeRemotePath(safeTarget);
    const topLevelEntry =
      topLevelMap && !safeTarget.includes('/')
        ? topLevelMap.get(safeTarget)
        : null;
    const isKnownDir = Boolean(topLevelEntry && topLevelEntry.isDirectory);

    if (zip) {
      const url = `${baseUrl}/api/download-folder/${encodedTarget}`;
      const res = await downloadUrlToStream({
        url,
        pin,
        destinationStream: stdout,
        fetchImpl,
      });
      return {
        mode: 'stdout',
        files: [
          { remotePath: safeTarget, localPath: '-', size: res.bytesWritten },
        ],
        totalBytes: res.bytesWritten,
      };
    }

    if (isKnownDir) {
      throw new Error(
        `Cannot stream directory "${safeTarget}" to stdout without --zip.`,
      );
    }

    const fileUrl = `${baseUrl}/api/files/${encodedTarget}`;
    try {
      const res = await downloadUrlToStream({
        url: fileUrl,
        pin,
        destinationStream: stdout,
        fetchImpl,
      });
      return {
        mode: 'stdout',
        files: [
          { remotePath: safeTarget, localPath: '-', size: res.bytesWritten },
        ],
        totalBytes: res.bytesWritten,
      };
    } catch (err) {
      if (err && err.statusCode === 400 && /not a file/i.test(err.message)) {
        throw new Error(
          `Cannot stream directory "${safeTarget}" to stdout without --zip.`,
        );
      }
      throw err;
    }
  }

  const perTargetResults = await runWithConcurrency(
    targets,
    concurrency,
    async (rawTarget) => {
      const safeTarget = normalizeSafeRelativePath(rawTarget);
      const encodedTarget = encodeRemotePath(safeTarget);
      const topLevelEntry =
        topLevelMap && !safeTarget.includes('/')
          ? topLevelMap.get(safeTarget)
          : null;

      const isKnownDir = Boolean(topLevelEntry && topLevelEntry.isDirectory);

      if (isKnownDir) {
        if (zip) {
          const url = `${baseUrl}/api/download-folder/${encodedTarget}`;
          const zipName = `${path.posix.basename(safeTarget)}.zip`;
          const { destPath } = resolveSafeOutputPath(outDir, zipName);
          const res = await downloadUrlToFile({
            url,
            destPath,
            overwrite,
            pin,
            createdDirs,
            inFlightDirs,
            fetchImpl,
          });
          return [
            {
              remotePath: safeTarget,
              localPath: res.path,
              size: res.bytesWritten,
            },
          ];
        }

        return downloadFolder({
          baseUrl,
          remotePath: safeTarget,
          outDir,
          overwrite,
          resume,
          concurrency,
          archiveStream,
          pin,
          createdDirs,
          inFlightDirs,
          fetchImpl,
        });
      }

      // Target is either a file or a nested path (could be a nested file or nested directory)
      if (zip) {
        const url = `${baseUrl}/api/download-folder/${encodedTarget}`;
        const zipName = `${path.posix.basename(safeTarget)}.zip`;
        const { destPath } = resolveSafeOutputPath(outDir, zipName);
        const res = await downloadUrlToFile({
          url,
          destPath,
          overwrite,
          pin,
          createdDirs,
          inFlightDirs,
          fetchImpl,
        });
        return [
          {
            remotePath: safeTarget,
            localPath: res.path,
            size: res.bytesWritten,
          },
        ];
      }

      const fileUrl = `${baseUrl}/api/files/${encodedTarget}`;
      const { destPath } = resolveSafeOutputPath(outDir, safeTarget);
      try {
        const res = await downloadUrlToFile({
          url: fileUrl,
          destPath,
          overwrite,
          resume,
          pin,
          createdDirs,
          inFlightDirs,
          fetchImpl,
        });
        return [
          {
            remotePath: safeTarget,
            localPath: res.path,
            size: res.bytesWritten,
          },
        ];
      } catch (err) {
        if (err && err.statusCode === 400 && /not a file/i.test(err.message)) {
          return downloadFolder({
            baseUrl,
            remotePath: safeTarget,
            outDir,
            overwrite,
            resume,
            concurrency,
            archiveStream,
            pin,
            createdDirs,
            inFlightDirs,
            fetchImpl,
          });
        }
        throw err;
      }
    },
  );

  for (const batch of perTargetResults) {
    downloaded.push(...batch);
  }

  const totalBytes = downloaded.reduce(
    (sum, f) => sum + (Number(f.size) || 0),
    0,
  );
  return {
    mode: 'files',
    outDir: path.resolve(outDir),
    files: downloaded,
    totalBytes,
  };
}

module.exports = {
  DEFAULT_CONCURRENCY,
  PART_SUFFIX,
  META_SUFFIX,
  getPartPaths,
  normalizeSafeRelativePath,
  resolveSafeOutputPath,
  encodeRemotePath,
  ensureDirCached,
  runWithConcurrency,
  listRemoteFiles,
  fetchFolderManifest,
  downloadUrlToStream,
  downloadUrlToFile,
  downloadArchiveToDir,
  downloadFolderViaManifest,
  downloadFolder,
  downloadTargets,
};
