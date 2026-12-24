'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { createBandwidthLimiter } = require('../../server/lib/bandwidthLimiter');
const { mapWithConcurrency } = require('../../server/lib/concurrency');
const {
  writeChunkWithBackpressure,
  openOutputFileStream,
  closeOutputFileStream,
  cleanupOutputFileStream,
  extractZipStream,
} = require('./zipExtract');
const { SerializableSha256 } = require('./serializableSha256');
const { buildAuthHeaders, parseErrorResponse } = require('./httpHelpers');
const {
  isEncryptedPayloadFilename,
  decryptFileAesGcm,
  promptSecret,
  resolvePassphrase,
} = require('./e2ee');

const DEFAULT_CONCURRENCY = 6;
const DEFAULT_APPROVAL_POLL_MS = 1000;
const DEFAULT_APPROVAL_TIMEOUT_MS = 5 * 60 * 1000;
const RESUME_DECRYPT_ERROR_MESSAGE =
  'Cannot combine --resume with ABENC1 decryption (decryption requires the full header and trailing 16-byte GCM tag). Pass --keep-encrypted to resume raw ciphertext, or omit --resume.';
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const RESUME_SIDECAR_SUFFIX = '.airbridge-resume.json';
const CHECKPOINT_VERSION = 1;
const CHECKPOINT_SUFFIX = '.airbridge-sha256.json';

function resolveReceiveLimiter(bandwidthLimiter, throttleBytesPerSec) {
  if (bandwidthLimiter) return bandwidthLimiter;
  const rate = Number(throttleBytesPerSec) || 0;
  return rate > 0 ? createBandwidthLimiter(rate) : null;
}

function getResumeSidecarPath(destPath) {
  const dir = path.dirname(destPath);
  const base = path.basename(destPath);
  return path.join(dir, `.${base}${RESUME_SIDECAR_SUFFIX}`);
}

async function readResumeSidecar(sidecarPath, expectedUrl) {
  try {
    const raw = await fs.promises.readFile(sidecarPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    if (typeof parsed.resumeToken !== 'string' || !parsed.resumeToken.trim()) {
      return null;
    }
    if (typeof parsed.url === 'string' && parsed.url !== expectedUrl) {
      return null;
    }
    return {
      url: typeof parsed.url === 'string' ? parsed.url : null,
      resumeToken: parsed.resumeToken.trim(),
      sha256: normalizeSha256Header(parsed.sha256),
    };
  } catch {
    return null;
  }
}

async function writeResumeSidecar(sidecarPath, { url, resumeToken, sha256 }) {
  if (typeof resumeToken !== 'string' || !resumeToken.trim()) return;
  const payload = {
    version: 1,
    url: String(url || ''),
    resumeToken: resumeToken.trim(),
    sha256: normalizeSha256Header(sha256),
    updatedAt: new Date().toISOString(),
  };
  await fs.promises.writeFile(sidecarPath, JSON.stringify(payload), {
    encoding: 'utf8',
    mode: 0o600,
  });
  try {
    await fs.promises.chmod(sidecarPath, 0o600);
  } catch {
    // Ignore chmod failures on filesystems without POSIX permissions
  }
}

async function removeResumeSidecar(sidecarPath) {
  try {
    await fs.promises.unlink(sidecarPath);
  } catch {
    // Ignore ENOENT or cleanup failures
  }
}

function normalizeSha256Header(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  return SHA256_HEX_RE.test(trimmed) ? trimmed : null;
}

function computeLocalFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function getSha256CheckpointPath(destPath) {
  return `${destPath}${CHECKPOINT_SUFFIX}`;
}

async function removeSha256Checkpoint(destPath) {
  try {
    await fs.promises.unlink(getSha256CheckpointPath(destPath));
  } catch {
    // Ignore ENOENT and cleanup failures
  }
}

async function writeSha256Checkpoint(
  destPath,
  { hasher, expectedSize = null, serverSha256 = null },
) {
  if (!hasher || typeof hasher.exportState !== 'function') {
    return false;
  }
  const checkpointPath = getSha256CheckpointPath(destPath);
  let tmpPath = null;
  try {
    const st = await fs.promises.stat(destPath);
    if (!st.isFile() || st.size <= 0 || st.size !== hasher.totalBytes) {
      await removeSha256Checkpoint(destPath);
      return false;
    }

    const exportedState = hasher.exportState();
    const payload = {
      version: CHECKPOINT_VERSION,
      size: st.size,
      mtimeMs: st.mtimeMs,
      expectedSize:
        typeof expectedSize === 'number' &&
        Number.isSafeInteger(expectedSize) &&
        expectedSize >= 0
          ? expectedSize
          : null,
      serverSha256: normalizeSha256Header(serverSha256),
      state: {
        h: exportedState.h,
        buffer: exportedState.buffer,
        totalBytes: st.size,
      },
    };

    tmpPath = `${checkpointPath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    await fs.promises.writeFile(tmpPath, JSON.stringify(payload), {
      encoding: 'utf8',
      mode: 0o600,
    });
    await fs.promises.rename(tmpPath, checkpointPath);
    tmpPath = null;
    return true;
  } catch {
    if (tmpPath) {
      try {
        await fs.promises.unlink(tmpPath);
      } catch {
        // Ignore temp file cleanup failures
      }
    }
    return false;
  }
}

async function loadSha256Checkpoint(
  destPath,
  fileStat,
  { expectedSize = null, serverSha256 = null } = {},
) {
  if (!fileStat || !fileStat.isFile() || fileStat.size <= 0) {
    return null;
  }
  const checkpointPath = getSha256CheckpointPath(destPath);
  let raw = null;
  try {
    raw = await fs.promises.readFile(checkpointPath, 'utf8');
  } catch {
    return null;
  }

  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }
  if (parsed.version !== CHECKPOINT_VERSION) {
    return null;
  }
  if (
    typeof parsed.size !== 'number' ||
    !Number.isSafeInteger(parsed.size) ||
    parsed.size <= 0 ||
    parsed.size !== fileStat.size
  ) {
    return null;
  }
  if (
    typeof parsed.mtimeMs !== 'number' ||
    !Number.isFinite(parsed.mtimeMs) ||
    parsed.mtimeMs !== fileStat.mtimeMs
  ) {
    return null;
  }
  if (
    parsed.expectedSize !== null &&
    (typeof parsed.expectedSize !== 'number' ||
      !Number.isSafeInteger(parsed.expectedSize) ||
      parsed.expectedSize < 0)
  ) {
    return null;
  }
  if (
    parsed.expectedSize !== null &&
    typeof expectedSize === 'number' &&
    Number.isSafeInteger(expectedSize) &&
    parsed.expectedSize !== expectedSize
  ) {
    return null;
  }
  if (
    parsed.serverSha256 !== null &&
    (typeof parsed.serverSha256 !== 'string' ||
      !SHA256_HEX_RE.test(parsed.serverSha256))
  ) {
    return null;
  }
  if (
    parsed.serverSha256 !== null &&
    serverSha256 !== null &&
    parsed.serverSha256 !== serverSha256
  ) {
    return null;
  }

  try {
    const hasher = SerializableSha256.fromState(parsed.state);
    if (hasher.totalBytes !== fileStat.size) {
      return null;
    }
    return hasher;
  } catch {
    return null;
  }
}

function hashFilePrefix(filePath, byteLength) {
  return new Promise((resolve, reject) => {
    const hasher = new SerializableSha256();
    if (!Number.isSafeInteger(byteLength) || byteLength <= 0) {
      resolve(hasher);
      return;
    }
    const stream = fs.createReadStream(filePath, {
      start: 0,
      end: byteLength - 1,
    });
    stream.on('data', (chunk) => {
      hasher.update(chunk);
    });
    stream.on('error', reject);
    stream.on('end', () => {
      if (hasher.totalBytes !== byteLength) {
        reject(
          new Error(
            `Expected ${byteLength} prefix bytes in "${filePath}", read ${hasher.totalBytes}.`,
          ),
        );
        return;
      }
      resolve(hasher);
    });
  });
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

function parseShareLinkUrl(rawTarget) {
  if (typeof rawTarget !== 'string') return null;
  const trimmed = rawTarget.trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;

  let urlObj;
  try {
    urlObj = new URL(trimmed);
  } catch {
    return null;
  }

  if (urlObj.protocol !== 'http:' && urlObj.protocol !== 'https:') {
    return null;
  }

  const match = /^\/s\/([^/]+)\/?$/.exec(urlObj.pathname);
  if (!match) return null;

  let token;
  try {
    token = decodeURIComponent(match[1]).trim();
  } catch {
    return null;
  }
  if (!token) return null;

  let itemIndex = null;
  const rawItem = urlObj.searchParams.get('item');
  if (rawItem !== null && rawItem !== '') {
    if (/^\d+$/.test(rawItem)) {
      itemIndex = Number(rawItem);
    }
  }

  return {
    origin: urlObj.origin,
    token,
    itemIndex,
    url: trimmed,
  };
}

function resolveDecryptedOutputPath(parentDir, rawMetadataName) {
  if (typeof rawMetadataName !== 'string') {
    throw new Error('Unsafe decrypted filename rejected: expected a string.');
  }
  if (rawMetadataName.includes('\0')) {
    throw new Error(
      `Unsafe decrypted filename rejected (null byte): ${rawMetadataName}`,
    );
  }
  const trimmed = rawMetadataName.trim();
  if (
    !trimmed ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    /^[a-zA-Z]:/.test(trimmed)
  ) {
    throw new Error(`Unsafe decrypted filename rejected: ${rawMetadataName}`);
  }

  const { safeRel, destPath } = resolveSafeOutputPath(parentDir, trimmed);
  if (safeRel.includes('/')) {
    throw new Error(`Unsafe decrypted filename rejected: ${rawMetadataName}`);
  }

  return {
    safeName: safeRel,
    destPath,
  };
}

async function commitTempFileToDest(
  tempPath,
  destPath,
  { overwrite = false, createdDirs = null, inFlightDirs = null } = {},
) {
  await ensureDirCached(path.dirname(destPath), createdDirs, inFlightDirs);

  if (!overwrite) {
    try {
      await fs.promises.access(destPath);
      const err = new Error(
        `File already exists: ${destPath} (pass --overwrite to replace it).`,
      );
      err.code = 'EEXIST';
      throw err;
    } catch (err) {
      if (!err || err.code !== 'ENOENT') {
        throw err;
      }
    }
  }

  try {
    await fs.promises.rename(tempPath, destPath);
  } catch (err) {
    if (!err || err.code !== 'EXDEV') {
      throw err;
    }
    const readStream = fs.createReadStream(tempPath);
    const { fileStream, createdFile } = await openOutputFileStream(
      destPath,
      overwrite,
      { flags: overwrite ? 'w' : 'wx', isAppend: false },
    );
    try {
      for await (const chunk of readStream) {
        await writeChunkWithBackpressure(fileStream, chunk);
      }
      await closeOutputFileStream(fileStream);
      await fs.promises.unlink(tempPath).catch(() => {});
    } catch (copyErr) {
      if (!readStream.destroyed) {
        readStream.destroy();
      }
      await cleanupOutputFileStream(fileStream, destPath, {
        createdFile,
        overwrite,
        preservePartial: false,
      });
      throw copyErr;
    }
  }
}

function createPassphraseCache(passphraseOptions = {}) {
  let cachedPromise = null;
  return () => {
    if (!cachedPromise) {
      cachedPromise = resolvePassphrase(passphraseOptions).catch((err) => {
        cachedPromise = null;
        throw err;
      });
    }
    return cachedPromise;
  };
}

async function createPrivateTempFile(prefix, filename) {
  const tempDir = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), `${prefix}-`),
  );
  return {
    tempDir,
    tempPath: path.join(tempDir, filename),
    cleanup: () =>
      fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => {}),
  };
}

async function decryptEncryptedTempToFile({
  encryptedPath,
  parentDir,
  fallbackName,
  overwrite = false,
  getPassphrase,
  createdDirs = null,
  inFlightDirs = null,
}) {
  const passphrase = await getPassphrase();
  const { tempPath: tempPlainPath, cleanup } = await createPrivateTempFile(
    'airbridge-dec-plain',
    'payload.tmp',
  );
  try {
    const decrypted = await decryptFileAesGcm(
      encryptedPath,
      tempPlainPath,
      passphrase,
      fallbackName,
    );
    const { safeName, destPath } = resolveDecryptedOutputPath(
      parentDir,
      decrypted.name,
    );
    await commitTempFileToDest(tempPlainPath, destPath, {
      overwrite,
      createdDirs,
      inFlightDirs,
    });
    return {
      name: safeName,
      localPath: destPath,
      size: decrypted.size,
      mimeType: decrypted.mimeType,
      decrypted: true,
    };
  } finally {
    await cleanup();
  }
}

async function decryptEncryptedTempToStdout({
  encryptedPath,
  fallbackName,
  getPassphrase,
  stdout,
}) {
  const passphrase = await getPassphrase();
  const { tempPath: tempPlainPath, cleanup } = await createPrivateTempFile(
    'airbridge-dec-stdout',
    'payload.tmp',
  );
  try {
    const decrypted = await decryptFileAesGcm(
      encryptedPath,
      tempPlainPath,
      passphrase,
      fallbackName,
    );
    const stream = fs.createReadStream(tempPlainPath);
    for await (const chunk of stream) {
      await writeChunkWithBackpressure(stdout, chunk);
    }
    return {
      name: decrypted.name,
      size: decrypted.size,
      mimeType: decrypted.mimeType,
      decrypted: true,
    };
  } finally {
    await cleanup();
  }
}

async function maybeDecryptDownloadedEntries({
  entries,
  outDir,
  decrypt = false,
  keepEncrypted = false,
  resume = false,
  overwrite = false,
  getPassphrase,
  createdDirs = null,
  inFlightDirs = null,
}) {
  if (keepEncrypted || !Array.isArray(entries) || entries.length === 0) {
    return entries;
  }

  const results = [];
  const resolvedRoot = path.resolve(outDir);

  for (const entry of entries) {
    const targetName =
      (entry && (entry.remotePath || path.basename(entry.localPath || ''))) ||
      '';
    const shouldDecrypt =
      Boolean(decrypt) || isEncryptedPayloadFilename(targetName);
    if (!shouldDecrypt || !entry || !entry.localPath) {
      results.push(entry);
      continue;
    }

    if (resume) {
      throw new Error(RESUME_DECRYPT_ERROR_MESSAGE);
    }

    const parentDir = path.dirname(entry.localPath);
    const decrypted = await decryptEncryptedTempToFile({
      encryptedPath: entry.localPath,
      parentDir,
      fallbackName: path.basename(targetName),
      overwrite,
      getPassphrase,
      createdDirs,
      inFlightDirs,
    });

    if (path.resolve(decrypted.localPath) !== path.resolve(entry.localPath)) {
      await fs.promises.unlink(entry.localPath).catch(() => {});
    }

    const relFromOutDir = path
      .relative(resolvedRoot, decrypted.localPath)
      .replace(/\\/g, '/');

    results.push({
      remotePath: relFromOutDir || decrypted.name,
      localPath: decrypted.localPath,
      size: decrypted.size,
      decrypted: true,
    });
  }

  return results;
}

function encodeRemotePath(rawPath) {
  const safeRel = normalizeSafeRelativePath(rawPath);
  return safeRel.split('/').map(encodeURIComponent).join('/');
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

function parseContentLength(headers) {
  if (!headers || typeof headers.get !== 'function') return null;
  const raw = headers.get('content-length');
  if (!raw) return null;
  const num = Number(String(raw).trim());
  if (!Number.isFinite(num) || num < 0) return null;
  return Math.floor(num);
}

async function pipeResponseBodyToStream(
  response,
  destinationStream,
  onBytes = null,
  options = {},
) {
  const isLegacyHasher =
    options && typeof options.update === 'function' && !options.hasher;
  const hasher = isLegacyHasher
    ? options
    : options && options.hasher
      ? options.hasher
      : null;
  const bandwidthLimiter =
    !isLegacyHasher && options && options.bandwidthLimiter
      ? options.bandwidthLimiter
      : null;
  const signal =
    !isLegacyHasher && options && options.signal ? options.signal : null;
  let bytesWritten = 0;

  const writeBufferPaced = async (buf) => {
    if (!buf || buf.length === 0) return;
    if (!bandwidthLimiter || bandwidthLimiter.getRate() <= 0) {
      await writeChunkWithBackpressure(destinationStream, buf);
      if (hasher) {
        hasher.update(buf);
      }
      bytesWritten += buf.length;
      if (typeof onBytes === 'function') {
        onBytes(buf.length);
      }
      return;
    }

    let offset = 0;
    while (offset < buf.length) {
      const sliceSize =
        typeof bandwidthLimiter.getSliceSize === 'function'
          ? bandwidthLimiter.getSliceSize()
          : 64 * 1024;
      const end = Math.min(buf.length, offset + sliceSize);
      const slice =
        offset === 0 && end === buf.length ? buf : buf.subarray(offset, end);
      await bandwidthLimiter.consume(slice.length, signal);
      await writeChunkWithBackpressure(destinationStream, slice);
      if (hasher) {
        hasher.update(slice);
      }
      bytesWritten += slice.length;
      if (typeof onBytes === 'function') {
        onBytes(slice.length);
      }
      offset = end;
    }
  };

  if (!response.body) {
    if (typeof response.arrayBuffer === 'function') {
      const buf = Buffer.from(await response.arrayBuffer());
      if (buf.length > 0) {
        await writeBufferPaced(buf);
      }
    }
    return bytesWritten;
  }

  const iterable =
    typeof response.body.getReader === 'function'
      ? Readable.fromWeb(response.body)
      : response.body;

  for await (const chunk of iterable) {
    if (signal && signal.aborted) {
      const err = new Error('Download cancelled.');
      err.name = 'AbortError';
      err.code = 'ABORT_ERR';
      throw err;
    }
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (buf.length > 0) {
      await writeBufferPaced(buf);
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
  const {
    url,
    pin = null,
    extraHeaders = {},
    destinationStream,
    fetchImpl = fetch,
    progress = null,
    label = '',
    throttleBytesPerSec = 0,
    bandwidthLimiter = null,
    signal = null,
  } = options;

  const limiter = resolveReceiveLimiter(bandwidthLimiter, throttleBytesPerSec);

  const response = await fetchImpl(url, {
    method: 'GET',
    headers: buildAuthHeaders(pin, extraHeaders),
    ...(signal ? { signal } : {}),
  });

  if (!response.ok) {
    throw await parseErrorResponse(response, 'Download failed');
  }

  const contentLength = parseContentLength(response.headers);
  if (progress && contentLength !== null) {
    progress.addTotalBytes(contentLength);
  }

  const bytesWritten = await pipeResponseBodyToStream(
    response,
    destinationStream,
    progress ? (delta) => progress.addBytes(delta, label) : null,
    { bandwidthLimiter: limiter, signal },
  );
  return { bytesWritten, contentLength };
}

async function downloadUrlToFile(options) {
  const {
    url,
    destPath,
    overwrite = false,
    rename = false,
    resume = false,
    pin = null,
    extraHeaders: callerExtraHeaders = {},
    resumeToken = null,
    createdDirs = null,
    inFlightDirs = null,
    fetchImpl = fetch,
    progress = null,
    label = '',
    addTotalFromHeader = false,
    throttleBytesPerSec = 0,
    bandwidthLimiter = null,
    signal = null,
  } = options;

  if (rename && overwrite) {
    throw new Error('Cannot combine --rename with --overwrite.');
  }
  if (rename && resume) {
    throw new Error('Cannot combine --rename with --resume.');
  }

  const limiter = resolveReceiveLimiter(bandwidthLimiter, throttleBytesPerSec);
  const sidecarPath = getResumeSidecarPath(destPath);
  let existingSize = 0;
  let existingFileExists = false;
  let existingStat = null;
  if (resume) {
    try {
      const st = await fs.promises.stat(destPath);
      if (st.isFile()) {
        existingFileExists = true;
        if (st.size > 0) {
          existingSize = st.size;
          existingStat = st;
        }
      }
    } catch (err) {
      if (!err || err.code !== 'ENOENT') {
        throw err;
      }
    }
  }

  let effectiveResumeToken =
    typeof resumeToken === 'string' && resumeToken.trim()
      ? resumeToken.trim()
      : null;
  if (resume && !effectiveResumeToken && existingSize > 0) {
    const sidecar = await readResumeSidecar(sidecarPath, url);
    if (sidecar && sidecar.resumeToken) {
      effectiveResumeToken = sidecar.resumeToken;
    }
  }

  const extraHeaders = { ...callerExtraHeaders };
  if (resume) {
    extraHeaders['X-Request-Content-SHA256'] = '1';
    extraHeaders.Range = `bytes=${existingSize}-`;
    if (effectiveResumeToken) {
      extraHeaders['X-AirBridge-Resume-Token'] = effectiveResumeToken;
    }
  }

  const response = await fetchImpl(url, {
    method: 'GET',
    headers: buildAuthHeaders(pin, extraHeaders),
    ...(signal ? { signal } : {}),
  });

  const getHeader = (name) =>
    response.headers && typeof response.headers.get === 'function'
      ? response.headers.get(name)
      : null;

  const serverSha256 = normalizeSha256Header(getHeader('x-content-sha256'));
  const rawResponseResumeToken = getHeader('x-airbridge-resume-token');
  const responseResumeToken =
    typeof rawResponseResumeToken === 'string' && rawResponseResumeToken.trim()
      ? rawResponseResumeToken.trim()
      : null;

  if (resume && response.status === 416) {
    const contentRange = getHeader('content-range') || '';
    const match = /^bytes \*\/(\d+)$/i.exec(contentRange.trim());
    if (match && Number(match[1]) === existingSize) {
      if (existingSize === 0 && !existingFileExists) {
        await ensureDirCached(
          path.dirname(destPath),
          createdDirs,
          inFlightDirs,
        );
        const { fileStream } = await openOutputFileStream(destPath, overwrite, {
          flags: overwrite ? 'w' : 'wx',
          isAppend: false,
        });
        await closeOutputFileStream(fileStream);
        await removeResumeSidecar(sidecarPath);
        await removeSha256Checkpoint(destPath);
        if (progress) {
          progress.incrementFiles(label);
        }
        return {
          path: destPath,
          bytesWritten: 0,
          contentLength: 0,
        };
      }

      if (serverSha256) {
        const checkpointHasher = await loadSha256Checkpoint(
          destPath,
          existingStat,
          {
            expectedSize: existingSize,
            serverSha256,
          },
        );
        const localSha256 = checkpointHasher
          ? checkpointHasher.digest('hex')
          : await computeLocalFileSha256(destPath);
        if (localSha256 !== serverSha256) {
          try {
            await fs.promises.unlink(destPath);
          } catch {
            // Ignore cleanup failures
          }
          await removeResumeSidecar(sidecarPath);
          await removeSha256Checkpoint(destPath);
          const checksumErr = new Error(
            'Source file changed on host during pause (SHA-256 mismatch). Discarded stale partial file; please restart download from 0%.',
          );
          checksumErr.code = 'ECHECKSUM';
          throw checksumErr;
        }
      }
      await removeResumeSidecar(sidecarPath);
      await removeSha256Checkpoint(destPath);
      if (progress) {
        if (addTotalFromHeader && existingSize > 0) {
          progress.addTotalBytes(existingSize);
        }
        if (
          existingSize > 0 &&
          typeof progress.addPreexistingBytes === 'function'
        ) {
          progress.addPreexistingBytes(existingSize, label);
        }
        progress.incrementFiles(label);
      }
      return {
        path: destPath,
        bytesWritten: existingSize,
        contentLength: existingSize,
        resumed: true,
        alreadyComplete: true,
      };
    }
    await removeResumeSidecar(sidecarPath);
    await removeSha256Checkpoint(destPath);
    const rangeErr = new Error(
      `Local partial file (${existingSize} bytes) does not match remote file; source file may have changed. Restart from 0% with --overwrite.`,
    );
    rangeErr.statusCode = 416;
    throw rangeErr;
  }

  if (!response.ok) {
    throw await parseErrorResponse(response, 'Download failed');
  }

  const isPartialAppend = resume && existingSize > 0 && response.status === 206;
  const isZeroByteResume206 =
    resume &&
    existingSize === 0 &&
    existingFileExists &&
    response.status === 206;
  let expectedTotalSize = null;

  if (isPartialAppend) {
    const contentRange = getHeader('content-range') || '';
    const rangeMatch = /^bytes (\d+)-(\d+)\/(\d+|\*)$/i.exec(
      contentRange.trim(),
    );
    if (!rangeMatch || Number(rangeMatch[1]) !== existingSize) {
      throw new Error(
        `Server returned unexpected Content-Range "${contentRange}" for resume offset ${existingSize}.`,
      );
    }
    if (rangeMatch[3] !== '*') {
      const parsedTotal = Number(rangeMatch[3]);
      if (Number.isSafeInteger(parsedTotal) && parsedTotal >= 0) {
        expectedTotalSize = parsedTotal;
      }
    }
  } else if (resume && existingSize === 0 && response.status === 206) {
    const contentRange = getHeader('content-range') || '';
    if (contentRange.trim()) {
      const rangeMatch = /^bytes (\d+)-(\d+)\/(\d+|\*)$/i.exec(
        contentRange.trim(),
      );
      if (!rangeMatch || Number(rangeMatch[1]) !== 0) {
        throw new Error(
          `Server returned unexpected Content-Range "${contentRange}" for resume offset 0.`,
        );
      }
      if (rangeMatch[3] !== '*') {
        const parsedTotal = Number(rangeMatch[3]);
        if (Number.isSafeInteger(parsedTotal) && parsedTotal >= 0) {
          expectedTotalSize = parsedTotal;
        }
      }
    }
  }

  const contentLength = parseContentLength(response.headers);
  if (
    !isPartialAppend &&
    expectedTotalSize === null &&
    contentLength !== null
  ) {
    expectedTotalSize = contentLength;
  }

  await ensureDirCached(path.dirname(destPath), createdDirs, inFlightDirs);

  const flags =
    isPartialAppend || isZeroByteResume206 ? 'a' : overwrite ? 'w' : 'wx';
  const { fileStream, createdFile, localPath } = await openOutputFileStream(
    destPath,
    overwrite,
    { flags, isAppend: isPartialAppend || isZeroByteResume206, rename },
  );
  let hasher = null;
  let bytesWrittenThisAttempt = 0;
  try {
    if (resume) {
      if (isPartialAppend) {
        hasher = await loadSha256Checkpoint(destPath, existingStat, {
          expectedSize: expectedTotalSize,
          serverSha256,
        });
        if (!hasher && serverSha256) {
          hasher = await hashFilePrefix(destPath, existingSize);
        }
      } else {
        await removeSha256Checkpoint(destPath);
        hasher = crypto.createHash('sha256');
      }
    }

    if (resume && responseResumeToken) {
      await writeResumeSidecar(sidecarPath, {
        url,
        resumeToken: responseResumeToken,
        sha256: serverSha256,
      });
    }

    if (progress) {
      if (addTotalFromHeader) {
        if (isPartialAppend) {
          const fullTotal =
            contentLength !== null
              ? existingSize + contentLength
              : expectedTotalSize;
          if (fullTotal !== null && fullTotal > 0) {
            progress.addTotalBytes(fullTotal);
          }
        } else if (contentLength !== null) {
          progress.addTotalBytes(contentLength);
        }
      }
      if (
        isPartialAppend &&
        existingSize > 0 &&
        typeof progress.addPreexistingBytes === 'function'
      ) {
        progress.addPreexistingBytes(existingSize, label);
      }
    }

    const bytesWritten = await pipeResponseBodyToStream(
      response,
      fileStream,
      (delta) => {
        bytesWrittenThisAttempt += delta;
        if (progress) {
          progress.addBytes(delta, label);
        }
      },
      { bandwidthLimiter: limiter, signal, hasher },
    );
    await closeOutputFileStream(fileStream);

    if (resume && serverSha256) {
      const localSha256 = hasher
        ? hasher.digest('hex')
        : await computeLocalFileSha256(localPath);
      if (localSha256 !== serverSha256) {
        try {
          await fs.promises.unlink(localPath);
        } catch {
          // Ignore cleanup failures
        }
        await removeResumeSidecar(sidecarPath);
        await removeSha256Checkpoint(destPath);
        const checksumErr = new Error(
          'Source file changed on host during pause (SHA-256 mismatch). Discarded stale partial file; please restart download from 0%.',
        );
        checksumErr.code = 'ECHECKSUM';
        throw checksumErr;
      }
    }

    if (resume) {
      await removeResumeSidecar(sidecarPath);
      await removeSha256Checkpoint(destPath);
    }

    if (progress) {
      progress.incrementFiles(label);
    }

    return {
      path: localPath,
      bytesWritten: isPartialAppend
        ? existingSize + bytesWritten
        : bytesWritten,
      contentLength,
      ...(isPartialAppend ? { resumed: true } : {}),
    };
  } catch (err) {
    await cleanupOutputFileStream(fileStream, localPath, {
      createdFile,
      overwrite,
      preservePartial: resume,
    });
    if (
      resume &&
      bytesWrittenThisAttempt > 0 &&
      (!err || err.code !== 'ECHECKSUM')
    ) {
      let checkpointHasher =
        hasher && typeof hasher.exportState === 'function' ? hasher : null;
      if (!checkpointHasher) {
        try {
          const st = await fs.promises.stat(destPath);
          if (st.isFile() && st.size > 0) {
            checkpointHasher = await hashFilePrefix(destPath, st.size);
          }
        } catch {
          checkpointHasher = null;
        }
      }
      if (checkpointHasher) {
        await writeSha256Checkpoint(destPath, {
          hasher: checkpointHasher,
          expectedSize: expectedTotalSize,
          serverSha256,
        });
      }
    }
    throw err;
  }
}

async function downloadArchiveToDir(options) {
  const {
    url,
    outDir,
    overwrite = false,
    rename = false,
    pin = null,
    extraHeaders = {},
    createdDirs = null,
    inFlightDirs = null,
    fetchImpl = fetch,
    progress = null,
    throttleBytesPerSec = 0,
    bandwidthLimiter = null,
    signal = null,
  } = options;

  const limiter = resolveReceiveLimiter(bandwidthLimiter, throttleBytesPerSec);

  const response = await fetchImpl(url, {
    method: 'GET',
    headers: buildAuthHeaders(pin, extraHeaders),
    ...(signal ? { signal } : {}),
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

  const contentLength = parseContentLength(response.headers);
  if (progress && contentLength !== null) {
    progress.addTotalBytes(contentLength);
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

  let throttleTransform = null;
  if (limiter && limiter.getRate() > 0) {
    const nodeStream =
      typeof stream.getReader === 'function'
        ? Readable.fromWeb(stream)
        : stream;
    throttleTransform = limiter.createThrottleTransform({ signal });
    nodeStream.pipe(throttleTransform);
    stream = throttleTransform;
  }

  try {
    return await extractZipStream({
      stream,
      outDir,
      overwrite,
      rename,
      ensureDir: (dirPath) =>
        ensureDirCached(dirPath, createdDirs, inFlightDirs),
      normalizeSafeRelativePath,
      resolveSafeOutputPath,
      onBytes: progress ? (delta) => progress.addBytes(delta) : null,
      onEntry: progress
        ? (entry) => progress.incrementFiles(entry.remotePath)
        : null,
    });
  } catch (err) {
    if (throttleTransform && !throttleTransform.destroyed) {
      throttleTransform.destroy();
    }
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
    rename = false,
    resume = false,
    concurrency = DEFAULT_CONCURRENCY,
    pin = null,
    createdDirs = new Set(),
    inFlightDirs = new Map(),
    fetchImpl = fetch,
    progress = null,
    bandwidthLimiter = null,
    signal = null,
  } = options;

  const manifest = await fetchFolderManifest({
    baseUrl,
    remotePath,
    pin,
    fetchImpl,
  });

  if (progress) {
    if (manifest.totalBytes > 0) {
      progress.addTotalBytes(manifest.totalBytes);
    }
    if (manifest.files.length > 0) {
      progress.update({ totalFiles: manifest.files.length }, false);
    }
  }

  const safeFolderName = normalizeSafeRelativePath(
    manifest.folderName || remotePath,
  );

  const downloaded = await mapWithConcurrency(
    manifest.files,
    normalizeConcurrency(concurrency),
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
        rename,
        resume,
        pin,
        createdDirs,
        inFlightDirs,
        fetchImpl,
        progress,
        label: combinedRel,
        addTotalFromHeader: manifest.totalBytes <= 0,
        bandwidthLimiter,
        signal,
      });
      return {
        remotePath: combinedRel,
        localPath: res.path,
        size: res.bytesWritten,
        ...(res.resumed ? { resumed: true } : {}),
        ...(res.alreadyComplete ? { alreadyComplete: true } : {}),
      };
    },
    { abortOnError: true },
  );

  return downloaded;
}

async function downloadFolder(options) {
  const {
    baseUrl,
    remotePath,
    outDir,
    overwrite = false,
    rename = false,
    resume = false,
    concurrency = DEFAULT_CONCURRENCY,
    archiveStream = true,
    pin = null,
    createdDirs = new Set(),
    inFlightDirs = new Map(),
    fetchImpl = fetch,
    progress = null,
    bandwidthLimiter = null,
    signal = null,
  } = options;

  if (archiveStream && !resume) {
    const archiveUrl = `${baseUrl}/api/download-folder/${encodeRemotePath(remotePath)}?compress=0`;
    try {
      return await downloadArchiveToDir({
        url: archiveUrl,
        outDir,
        overwrite,
        rename,
        pin,
        createdDirs,
        inFlightDirs,
        fetchImpl,
        progress,
        bandwidthLimiter,
        signal,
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
    rename,
    resume,
    concurrency,
    pin,
    createdDirs,
    inFlightDirs,
    fetchImpl,
    progress,
    bandwidthLimiter,
    signal,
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
    rename = false,
    resume = false,
    concurrency = DEFAULT_CONCURRENCY,
    archiveStream = true,
    pin = null,
    stdout = process.stdout,
    stderr = process.stderr,
    stdin = process.stdin,
    fetchImpl = fetch,
    progress = null,
    throttleBytesPerSec = 0,
    bandwidthLimiter = null,
    signal = null,
    decrypt = false,
    keepEncrypted = false,
    passphrase = null,
    passphraseEnv = null,
    passphraseFile = null,
    env = process.env,
    cwd = process.cwd(),
    promptImpl = null,
  } = options;

  if (rename && overwrite) {
    throw new Error('Cannot combine --rename with --overwrite.');
  }

  if (rename && resume) {
    throw new Error('Cannot combine --rename with --resume.');
  }

  const limiter = resolveReceiveLimiter(bandwidthLimiter, throttleBytesPerSec);
  const getPassphrase = createPassphraseCache({
    passphrase,
    passphraseEnv,
    passphraseFile,
    env,
    cwd,
    promptIfMissing: true,
    promptLabel: 'Passphrase: ',
    stdin,
    stderr,
    promptImpl,
  });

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

  if (resume && zip) {
    throw new Error(
      'Cannot combine --resume with --zip (ZIP archives are streamed dynamically and do not support byte-range resumption). Omit --zip to resume individual files, or pass --overwrite without --resume to replace an existing archive.',
    );
  }

  if (decrypt && keepEncrypted) {
    throw new Error('Cannot combine --decrypt with --keep-encrypted.');
  }

  if (resume && !keepEncrypted && decrypt) {
    throw new Error(RESUME_DECRYPT_ERROR_MESSAGE);
  }

  const activeProgress = toStdout ? null : progress;
  if (activeProgress) {
    activeProgress.start({
      phase: 'Downloading',
      totalBytes: null,
      totalFiles: null,
    });
  }

  const createdDirs = new Set();
  const inFlightDirs = new Map();
  const downloaded = [];

  const downloadTargetFolder = (remotePath, useArchiveStream = archiveStream) =>
    downloadFolder({
      baseUrl,
      remotePath,
      outDir,
      overwrite,
      rename,
      resume,
      concurrency,
      archiveStream: useArchiveStream,
      pin,
      createdDirs,
      inFlightDirs,
      fetchImpl,
      progress: activeProgress,
      bandwidthLimiter: limiter,
      signal,
    });

  try {
    if (all) {
      if (zip) {
        const url = `${baseUrl}/api/download-zip`;
        if (toStdout) {
          const res = await downloadUrlToStream({
            url,
            pin,
            destinationStream: stdout,
            fetchImpl,
            bandwidthLimiter: limiter,
            signal,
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
        const { destPath } = resolveSafeOutputPath(
          outDir,
          'AirBridge_Files.zip',
        );
        const res = await downloadUrlToFile({
          url,
          destPath,
          overwrite,
          rename,
          resume,
          pin,
          createdDirs,
          inFlightDirs,
          fetchImpl,
          progress: activeProgress,
          label: 'AirBridge_Files.zip',
          addTotalFromHeader: true,
          bandwidthLimiter: limiter,
          signal,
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
            rename,
            pin,
            createdDirs,
            inFlightDirs,
            fetchImpl,
            progress: activeProgress,
            bandwidthLimiter: limiter,
            signal,
          });
          const finalized = await maybeDecryptDownloadedEntries({
            entries: extracted,
            outDir,
            decrypt,
            keepEncrypted,
            resume,
            overwrite,
            getPassphrase,
            createdDirs,
            inFlightDirs,
          });
          const totalBytes = finalized.reduce(
            (sum, f) => sum + (Number(f.size) || 0),
            0,
          );
          return {
            mode: 'files',
            outDir: path.resolve(outDir),
            files: finalized,
            totalBytes,
          };
        } catch (err) {
          if (!err || !err.archiveStreamUnsupported) {
            throw err;
          }
        }
      }

      const { files } = await listRemoteFiles({ baseUrl, pin, fetchImpl });
      const perItemResults = await mapWithConcurrency(
        files,
        normalizeConcurrency(concurrency),
        async (item) => {
          const safeName = normalizeSafeRelativePath(item.name);
          if (item.isDirectory) {
            return downloadTargetFolder(safeName, false);
          }
          const { destPath } = resolveSafeOutputPath(outDir, safeName);
          const url = `${baseUrl}/api/files/${encodeRemotePath(safeName)}`;
          const res = await downloadUrlToFile({
            url,
            destPath,
            overwrite,
            rename,
            resume,
            pin,
            createdDirs,
            inFlightDirs,
            fetchImpl,
            progress: activeProgress,
            label: safeName,
            addTotalFromHeader: true,
            bandwidthLimiter: limiter,
            signal,
          });
          return [
            {
              remotePath: safeName,
              localPath: res.path,
              size: res.bytesWritten,
              ...(res.resumed ? { resumed: true } : {}),
              ...(res.alreadyComplete ? { alreadyComplete: true } : {}),
            },
          ];
        },
        { abortOnError: true },
      );

      for (const batch of perItemResults) {
        downloaded.push(...batch);
      }

      const finalizedAll = await maybeDecryptDownloadedEntries({
        entries: downloaded,
        outDir,
        decrypt,
        keepEncrypted,
        resume,
        overwrite,
        getPassphrase,
        createdDirs,
        inFlightDirs,
      });

      const totalBytes = finalizedAll.reduce(
        (sum, f) => sum + (Number(f.size) || 0),
        0,
      );
      return {
        mode: 'files',
        outDir: path.resolve(outDir),
        files: finalizedAll,
        totalBytes,
      };
    }

    if (toStdout) {
      const safeTarget = normalizeSafeRelativePath(targets[0]);
      const encodedTarget = encodeRemotePath(safeTarget);

      if (zip) {
        const url = `${baseUrl}/api/download-folder/${encodedTarget}`;
        const res = await downloadUrlToStream({
          url,
          pin,
          destinationStream: stdout,
          fetchImpl,
          bandwidthLimiter: limiter,
          signal,
        });
        return {
          mode: 'stdout',
          files: [
            { remotePath: safeTarget, localPath: '-', size: res.bytesWritten },
          ],
          totalBytes: res.bytesWritten,
        };
      }

      const shouldDecryptStdout =
        !keepEncrypted && (decrypt || isEncryptedPayloadFilename(safeTarget));
      if (resume && shouldDecryptStdout) {
        throw new Error(RESUME_DECRYPT_ERROR_MESSAGE);
      }

      const fileUrl = `${baseUrl}/api/files/${encodedTarget}`;
      if (shouldDecryptStdout) {
        const { tempPath: tempEncPath, cleanup } = await createPrivateTempFile(
          'airbridge-dl-enc',
          'payload.abenc',
        );
        try {
          await downloadUrlToFile({
            url: fileUrl,
            destPath: tempEncPath,
            overwrite: true,
            resume: false,
            pin,
            fetchImpl,
            bandwidthLimiter: limiter,
            signal,
          });
          const decRes = await decryptEncryptedTempToStdout({
            encryptedPath: tempEncPath,
            fallbackName: path.posix.basename(safeTarget),
            getPassphrase,
            stdout,
          });
          return {
            mode: 'stdout',
            files: [
              {
                remotePath: decRes.name,
                localPath: '-',
                size: decRes.size,
                decrypted: true,
              },
            ],
            totalBytes: decRes.size,
          };
        } catch (err) {
          if (
            err &&
            err.statusCode === 400 &&
            /not a file/i.test(err.message)
          ) {
            throw new Error(
              `Cannot stream directory "${safeTarget}" to stdout without --zip.`,
            );
          }
          throw err;
        } finally {
          await cleanup();
        }
      }

      try {
        const res = await downloadUrlToStream({
          url: fileUrl,
          pin,
          destinationStream: stdout,
          fetchImpl,
          bandwidthLimiter: limiter,
          signal,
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

    const perTargetResults = await mapWithConcurrency(
      targets,
      normalizeConcurrency(concurrency),
      async (rawTarget) => {
        const safeTarget = normalizeSafeRelativePath(rawTarget);
        const encodedTarget = encodeRemotePath(safeTarget);

        if (zip) {
          const url = `${baseUrl}/api/download-folder/${encodedTarget}`;
          const zipName = `${path.posix.basename(safeTarget)}.zip`;
          const { destPath } = resolveSafeOutputPath(outDir, zipName);
          const res = await downloadUrlToFile({
            url,
            destPath,
            overwrite,
            rename,
            resume,
            pin,
            createdDirs,
            inFlightDirs,
            fetchImpl,
            progress: activeProgress,
            label: zipName,
            addTotalFromHeader: true,
            bandwidthLimiter: limiter,
            signal,
          });
          return [
            {
              remotePath: safeTarget,
              localPath: res.path,
              size: res.bytesWritten,
            },
          ];
        }

        const shouldDecryptTarget =
          !keepEncrypted && (decrypt || isEncryptedPayloadFilename(safeTarget));
        if (resume && shouldDecryptTarget) {
          throw new Error(RESUME_DECRYPT_ERROR_MESSAGE);
        }

        // Target is either a file or a directory (top-level or nested)
        const fileUrl = `${baseUrl}/api/files/${encodedTarget}`;
        const { destPath } = resolveSafeOutputPath(outDir, safeTarget);

        if (shouldDecryptTarget) {
          const { tempPath: tempEncPath, cleanup } =
            await createPrivateTempFile('airbridge-dl-enc', 'payload.abenc');
          try {
            await downloadUrlToFile({
              url: fileUrl,
              destPath: tempEncPath,
              overwrite: true,
              resume: false,
              pin,
              fetchImpl,
              progress: activeProgress,
              label: safeTarget,
              addTotalFromHeader: true,
              bandwidthLimiter: limiter,
              signal,
            });
            const decrypted = await decryptEncryptedTempToFile({
              encryptedPath: tempEncPath,
              parentDir: path.dirname(destPath),
              fallbackName: path.posix.basename(safeTarget),
              overwrite,
              getPassphrase,
              createdDirs,
              inFlightDirs,
            });
            const relFromOutDir = path
              .relative(path.resolve(outDir), decrypted.localPath)
              .replace(/\\/g, '/');
            return [
              {
                remotePath: relFromOutDir || decrypted.name,
                localPath: decrypted.localPath,
                size: decrypted.size,
                decrypted: true,
              },
            ];
          } catch (err) {
            if (
              err &&
              err.statusCode === 400 &&
              /not a file/i.test(err.message)
            ) {
              const folderEntries = await downloadTargetFolder(safeTarget);
              return maybeDecryptDownloadedEntries({
                entries: folderEntries,
                outDir,
                decrypt,
                keepEncrypted,
                resume,
                overwrite,
                getPassphrase,
                createdDirs,
                inFlightDirs,
              });
            }
            throw err;
          } finally {
            await cleanup();
          }
        }

        try {
          const res = await downloadUrlToFile({
            url: fileUrl,
            destPath,
            overwrite,
            rename,
            resume,
            pin,
            createdDirs,
            inFlightDirs,
            fetchImpl,
            progress: activeProgress,
            label: safeTarget,
            addTotalFromHeader: true,
            bandwidthLimiter: limiter,
            signal,
          });
          return [
            {
              remotePath: safeTarget,
              localPath: res.path,
              size: res.bytesWritten,
              ...(res.resumed ? { resumed: true } : {}),
              ...(res.alreadyComplete ? { alreadyComplete: true } : {}),
            },
          ];
        } catch (err) {
          if (
            err &&
            err.statusCode === 400 &&
            /not a file/i.test(err.message)
          ) {
            const folderEntries = await downloadTargetFolder(safeTarget);
            return maybeDecryptDownloadedEntries({
              entries: folderEntries,
              outDir,
              decrypt,
              keepEncrypted,
              resume,
              overwrite,
              getPassphrase,
              createdDirs,
              inFlightDirs,
            });
          }
          throw err;
        }
      },
      { abortOnError: true },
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
  } finally {
    if (activeProgress) {
      activeProgress.finish();
    }
  }
}

function sleepWithAbort(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      const err = new Error('Download cancelled.');
      err.name = 'AbortError';
      err.code = 'ABORT_ERR';
      reject(err);
      return;
    }
    const timer = setTimeout(() => {
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      const err = new Error('Download cancelled.');
      err.name = 'AbortError';
      err.code = 'ABORT_ERR';
      reject(err);
    };
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

async function fetchShareLinkMeta({
  origin,
  token,
  fetchImpl = fetch,
  signal = null,
}) {
  const metaUrl = `${origin}/api/share/${encodeURIComponent(token)}/meta`;
  const response = await fetchImpl(metaUrl, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    ...(signal ? { signal } : {}),
  });
  if (!response.ok) {
    throw await parseErrorResponse(
      response,
      'Failed to fetch share link metadata',
    );
  }
  try {
    return await response.json();
  } catch {
    throw new Error('Server returned invalid JSON for share link metadata.');
  }
}

async function verifyShareLinkPin({
  origin,
  token,
  pin = null,
  stdin = process.stdin,
  stderr = process.stderr,
  promptImpl = null,
  fetchImpl = fetch,
  signal = null,
}) {
  let effectivePin =
    typeof pin === 'string' && pin.trim().length > 0 ? pin.trim() : null;
  if (!effectivePin) {
    const prompted = await promptSecret({
      prompt: 'Share PIN: ',
      stdin,
      stderr,
      promptImpl,
    });
    if (typeof prompted === 'string' && prompted.trim().length > 0) {
      effectivePin = prompted.trim();
    }
  }
  if (!effectivePin) {
    throw new Error(
      'This share link requires a PIN. Pass --pin <pin>, set AIRBRIDGE_PIN, or run in an interactive terminal.',
    );
  }

  const verifyUrl = `${origin}/api/share/${encodeURIComponent(token)}/verify`;
  const response = await fetchImpl(verifyUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({ pin: effectivePin }),
    ...(signal ? { signal } : {}),
  });

  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }

  if (!response.ok) {
    const baseMsg =
      (payload && typeof payload.error === 'string' && payload.error) ||
      `Share PIN verification failed (HTTP ${response.status})`;
    const suffix =
      response.status === 401 &&
      payload &&
      typeof payload.remainingAttempts === 'number'
        ? ` (${payload.remainingAttempts} attempt(s) remaining)`
        : '';
    const err = new Error(`${baseMsg}${suffix}`);
    err.statusCode = response.status;
    if (payload && payload.locked) {
      err.locked = true;
    }
    throw err;
  }

  return {
    verified: Boolean(payload && payload.verified),
    accessToken:
      payload && typeof payload.accessToken === 'string'
        ? payload.accessToken
        : '',
  };
}

async function requestShareLinkApproval({
  origin,
  token,
  itemIndex = null,
  shareHeaders = {},
  sender = null,
  stderr = process.stderr,
  quiet = false,
  fetchImpl = fetch,
  signal = null,
  approvalPollIntervalMs = DEFAULT_APPROVAL_POLL_MS,
  approvalTimeoutMs = DEFAULT_APPROVAL_TIMEOUT_MS,
}) {
  const requestUrl = `${origin}/api/share/${encodeURIComponent(token)}/request-access`;
  const reqBody = {
    deviceLabel:
      typeof sender === 'string' && sender.trim()
        ? sender.trim()
        : `AirBridge CLI (${os.hostname()})`,
  };
  if (itemIndex !== null && itemIndex !== undefined) {
    reqBody.itemIndex = itemIndex;
  }

  const response = await fetchImpl(requestUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...shareHeaders,
    },
    body: JSON.stringify(reqBody),
    ...(signal ? { signal } : {}),
  });

  if (!response.ok) {
    throw await parseErrorResponse(
      response,
      'Failed to request download access from host',
    );
  }

  let reqPayload;
  try {
    reqPayload = await response.json();
  } catch {
    throw new Error('Server returned invalid JSON for access request.');
  }

  if (reqPayload && reqPayload.status === 'approved') {
    return reqPayload.approvalToken || '';
  }
  if (!reqPayload || reqPayload.status !== 'pending' || !reqPayload.requestId) {
    throw new Error(
      `Host rejected download access (status: ${(reqPayload && reqPayload.status) || 'unknown'}).`,
    );
  }

  if (!quiet && stderr && typeof stderr.write === 'function') {
    stderr.write('Waiting for host approval...\n');
  }

  const pollInterval = Math.max(
    20,
    Number(approvalPollIntervalMs) || DEFAULT_APPROVAL_POLL_MS,
  );
  const timeoutMs = Math.max(
    100,
    Number(approvalTimeoutMs) || DEFAULT_APPROVAL_TIMEOUT_MS,
  );
  const deadline = Date.now() + timeoutMs;
  const statusUrl = `${origin}/api/share/${encodeURIComponent(token)}/request-status/${encodeURIComponent(reqPayload.requestId)}`;

  while (Date.now() < deadline) {
    await sleepWithAbort(pollInterval, signal);
    const statusRes = await fetchImpl(statusUrl, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        ...shareHeaders,
      },
      ...(signal ? { signal } : {}),
    });

    if (!statusRes.ok) {
      throw await parseErrorResponse(
        statusRes,
        'Failed to poll host approval status',
      );
    }

    let statusPayload;
    try {
      statusPayload = await statusRes.json();
    } catch {
      throw new Error('Server returned invalid JSON for approval status.');
    }

    if (statusPayload && statusPayload.status === 'approved') {
      return statusPayload.approvalToken || '';
    }
    if (
      statusPayload &&
      (statusPayload.status === 'declined' ||
        statusPayload.status === 'denied' ||
        statusPayload.status === 'rejected')
    ) {
      throw new Error('Download request was denied by the host.');
    }
    if (statusPayload && statusPayload.status === 'expired') {
      throw new Error('Download approval request expired.');
    }
  }

  throw new Error('Timed out waiting for host approval.');
}

async function downloadShareLinks(options) {
  const {
    shareLinks = [],
    outDir = process.cwd(),
    toStdout = false,
    zip = false,
    overwrite = false,
    resume = false,
    pin = null,
    sender = null,
    json = false,
    stdout = process.stdout,
    stderr = process.stderr,
    stdin = process.stdin,
    fetchImpl = fetch,
    progress = null,
    throttleBytesPerSec = 0,
    bandwidthLimiter = null,
    signal = null,
    decrypt = false,
    keepEncrypted = false,
    passphrase = null,
    passphraseEnv = null,
    passphraseFile = null,
    env = process.env,
    cwd = process.cwd(),
    promptImpl = null,
    approvalPollIntervalMs = DEFAULT_APPROVAL_POLL_MS,
    approvalTimeoutMs = DEFAULT_APPROVAL_TIMEOUT_MS,
  } = options;

  if (!Array.isArray(shareLinks) || shareLinks.length === 0) {
    throw new Error('At least one share-link URL is required.');
  }
  if (toStdout && shareLinks.length > 1) {
    throw new Error('Cannot stream multiple share links to stdout.');
  }
  if (decrypt && keepEncrypted) {
    throw new Error('Cannot combine --decrypt with --keep-encrypted.');
  }
  if (resume && !keepEncrypted && decrypt) {
    throw new Error(RESUME_DECRYPT_ERROR_MESSAGE);
  }

  const limiter = resolveReceiveLimiter(bandwidthLimiter, throttleBytesPerSec);
  const getPassphrase = createPassphraseCache({
    passphrase,
    passphraseEnv,
    passphraseFile,
    env,
    cwd,
    promptIfMissing: true,
    promptLabel: 'Passphrase: ',
    stdin,
    stderr,
    promptImpl,
  });

  const activeProgress = toStdout ? null : progress;
  if (activeProgress) {
    activeProgress.start({
      phase: 'Downloading',
      totalBytes: null,
      totalFiles: null,
    });
  }

  const createdDirs = new Set();
  const inFlightDirs = new Map();
  const downloaded = [];

  try {
    for (const share of shareLinks) {
      const { origin, token, itemIndex } = share;
      const meta = await fetchShareLinkMeta({
        origin,
        token,
        fetchImpl,
        signal,
      });

      if (meta && meta.mode === 'receive') {
        throw new Error(
          'This share link is configured for receiving uploads only and cannot be downloaded.',
        );
      }

      const shareHeaders = {};
      if (meta && meta.requirePin && !meta.verified) {
        const verified = await verifyShareLinkPin({
          origin,
          token,
          pin,
          stdin,
          stderr,
          promptImpl,
          fetchImpl,
          signal,
        });
        if (verified.accessToken) {
          shareHeaders['x-airbridge-share-access'] = verified.accessToken;
        }
      }

      if (meta && meta.autoAccept === false) {
        const approvalToken = await requestShareLinkApproval({
          origin,
          token,
          itemIndex,
          shareHeaders,
          sender,
          stderr,
          quiet: Boolean(json || toStdout),
          fetchImpl,
          signal,
          approvalPollIntervalMs,
          approvalTimeoutMs,
        });
        if (approvalToken) {
          shareHeaders['x-airbridge-share-approval'] = approvalToken;
        }
      }

      const selectedItem =
        itemIndex !== null &&
        Array.isArray(meta && meta.items) &&
        meta.items[itemIndex]
          ? meta.items[itemIndex]
          : null;

      const isArchivePayload = selectedItem
        ? Boolean(selectedItem.isDirectory)
        : Boolean(
            (meta && meta.isDirectory) ||
            (meta &&
              meta.isBundle &&
              Array.isArray(meta.items) &&
              meta.items.length > 1),
          );

      const targetName = selectedItem
        ? selectedItem.name
        : (meta && meta.name) ||
          (Array.isArray(meta && meta.items) &&
            meta.items[0] &&
            meta.items[0].name) ||
          `share-${token.slice(0, 8)}`;

      const downloadUrl =
        itemIndex !== null
          ? `${origin}/api/share/${encodeURIComponent(token)}/download?item=${itemIndex}`
          : `${origin}/api/share/${encodeURIComponent(token)}/download`;

      if (isArchivePayload) {
        if (resume) {
          throw new Error(
            'Cannot combine --resume with folder or bundle share links (ZIP archives are streamed dynamically and do not support byte-range resumption).',
          );
        }

        if (toStdout) {
          const res = await downloadUrlToStream({
            url: downloadUrl,
            extraHeaders: shareHeaders,
            destinationStream: stdout,
            fetchImpl,
            bandwidthLimiter: limiter,
            signal,
          });
          return {
            mode: 'stdout',
            files: [
              {
                remotePath: targetName,
                localPath: '-',
                size: res.bytesWritten,
              },
            ],
            totalBytes: res.bytesWritten,
          };
        }

        if (zip) {
          const safeBase = normalizeSafeRelativePath(targetName).replace(
            /\//g,
            '_',
          );
          const zipName = safeBase.toLowerCase().endsWith('.zip')
            ? safeBase
            : `${safeBase}.zip`;
          const { destPath } = resolveSafeOutputPath(outDir, zipName);
          const res = await downloadUrlToFile({
            url: downloadUrl,
            destPath,
            overwrite,
            resume: false,
            extraHeaders: shareHeaders,
            createdDirs,
            inFlightDirs,
            fetchImpl,
            progress: activeProgress,
            label: zipName,
            addTotalFromHeader: true,
            bandwidthLimiter: limiter,
            signal,
          });
          downloaded.push({
            remotePath: zipName,
            localPath: res.path,
            size: res.bytesWritten,
          });
          continue;
        }

        const extracted = await downloadArchiveToDir({
          url: downloadUrl,
          outDir,
          overwrite,
          extraHeaders: shareHeaders,
          createdDirs,
          inFlightDirs,
          fetchImpl,
          progress: activeProgress,
          bandwidthLimiter: limiter,
          signal,
        });
        const finalized = await maybeDecryptDownloadedEntries({
          entries: extracted,
          outDir,
          decrypt,
          keepEncrypted,
          resume: false,
          overwrite,
          getPassphrase,
          createdDirs,
          inFlightDirs,
        });
        downloaded.push(...finalized);
        continue;
      }

      // Single-file share link
      const shouldDecryptFile =
        !keepEncrypted && (decrypt || isEncryptedPayloadFilename(targetName));
      if (resume && shouldDecryptFile) {
        throw new Error(RESUME_DECRYPT_ERROR_MESSAGE);
      }

      if (toStdout) {
        if (shouldDecryptFile) {
          const { tempPath: tempEncPath, cleanup } =
            await createPrivateTempFile('airbridge-share-enc', 'payload.abenc');
          try {
            await downloadUrlToFile({
              url: downloadUrl,
              destPath: tempEncPath,
              overwrite: true,
              resume: false,
              extraHeaders: shareHeaders,
              fetchImpl,
              bandwidthLimiter: limiter,
              signal,
            });
            const decRes = await decryptEncryptedTempToStdout({
              encryptedPath: tempEncPath,
              fallbackName: path.basename(targetName),
              getPassphrase,
              stdout,
            });
            return {
              mode: 'stdout',
              files: [
                {
                  remotePath: decRes.name,
                  localPath: '-',
                  size: decRes.size,
                  decrypted: true,
                },
              ],
              totalBytes: decRes.size,
            };
          } finally {
            await cleanup();
          }
        }

        const res = await downloadUrlToStream({
          url: downloadUrl,
          extraHeaders: shareHeaders,
          destinationStream: stdout,
          fetchImpl,
          bandwidthLimiter: limiter,
          signal,
        });
        return {
          mode: 'stdout',
          files: [
            { remotePath: targetName, localPath: '-', size: res.bytesWritten },
          ],
          totalBytes: res.bytesWritten,
        };
      }

      if (shouldDecryptFile) {
        const { tempPath: tempEncPath, cleanup } = await createPrivateTempFile(
          'airbridge-share-enc',
          'payload.abenc',
        );
        try {
          await downloadUrlToFile({
            url: downloadUrl,
            destPath: tempEncPath,
            overwrite: true,
            resume: false,
            extraHeaders: shareHeaders,
            fetchImpl,
            progress: activeProgress,
            label: targetName,
            addTotalFromHeader: true,
            bandwidthLimiter: limiter,
            signal,
          });
          const decrypted = await decryptEncryptedTempToFile({
            encryptedPath: tempEncPath,
            parentDir: path.resolve(outDir),
            fallbackName: path.basename(targetName),
            overwrite,
            getPassphrase,
            createdDirs,
            inFlightDirs,
          });
          downloaded.push({
            remotePath: decrypted.name,
            localPath: decrypted.localPath,
            size: decrypted.size,
            decrypted: true,
          });
        } finally {
          await cleanup();
        }
        continue;
      }

      const { safeRel, destPath } = resolveSafeOutputPath(outDir, targetName);
      const res = await downloadUrlToFile({
        url: downloadUrl,
        destPath,
        overwrite,
        resume,
        extraHeaders: shareHeaders,
        createdDirs,
        inFlightDirs,
        fetchImpl,
        progress: activeProgress,
        label: safeRel,
        addTotalFromHeader: true,
        bandwidthLimiter: limiter,
        signal,
      });
      downloaded.push({
        remotePath: safeRel,
        localPath: res.path,
        size: res.bytesWritten,
        ...(res.resumed ? { resumed: true } : {}),
        ...(res.alreadyComplete ? { alreadyComplete: true } : {}),
      });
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
  } finally {
    if (activeProgress) {
      activeProgress.finish();
    }
  }
}

module.exports = {
  DEFAULT_CONCURRENCY,
  getResumeSidecarPath,
  getSha256CheckpointPath,
  normalizeSafeRelativePath,
  resolveSafeOutputPath,
  resolveDecryptedOutputPath,
  parseShareLinkUrl,
  encodeRemotePath,
  ensureDirCached,
  listRemoteFiles,
  downloadUrlToFile,
  downloadTargets,
  downloadShareLinks,
};
