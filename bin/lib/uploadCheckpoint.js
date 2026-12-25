'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CHECKPOINT_SCHEMA_VERSION = 1;
const BOUNDARY_SAMPLE_BYTES = 64 * 1024; // 64 KiB per boundary sample
const DEFAULT_CHECKPOINT_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const TEMP_FILE_TTL_MS = 60 * 60 * 1000; // 1 hour

/**
 * Resolves the AirBridge CLI user config directory matching bin/lib/hostProfiles.js
 * (`XDG_CONFIG_HOME/airbridge` on POSIX or `APPDATA/airbridge` on Windows).
 */
function getCliConfigDir(options = {}) {
  const platform = options.platform || process.platform;
  const env = options.env || process.env;
  const homeDir = options.homeDir || os.homedir();

  if (platform === 'win32') {
    const appData =
      (options.appDataDir && String(options.appDataDir).trim()) ||
      (env && env.APPDATA && String(env.APPDATA).trim()) ||
      path.join(homeDir, 'AppData', 'Roaming');
    return path.join(appData, 'airbridge');
  }

  const xdgConfigHome =
    (options.xdgConfigHome && String(options.xdgConfigHome).trim()) ||
    (env && env.XDG_CONFIG_HOME && String(env.XDG_CONFIG_HOME).trim()) ||
    path.join(homeDir, '.config');
  return path.join(xdgConfigHome, 'airbridge');
}

function getUploadCheckpointsDir(options = {}) {
  if (options.checkpointDir) {
    return path.resolve(options.checkpointDir);
  }
  return path.join(getCliConfigDir(options), 'upload-checkpoints');
}

function normalizeServerOrigin(rawBaseUrl) {
  const value = String(rawBaseUrl || '').trim();
  if (!value) return '';
  try {
    return new URL(value).origin;
  } catch {
    return value.replace(/\/+$/, '').toLowerCase();
  }
}

function normalizeInputPaths(inputPaths, cwd = process.cwd()) {
  if (!Array.isArray(inputPaths)) return [];
  const resolved = inputPaths.map((p) => path.resolve(cwd, String(p)));
  return Array.from(new Set(resolved)).sort();
}

function normalizeExcludePatterns(excludePatterns) {
  if (!Array.isArray(excludePatterns)) return [];
  return Array.from(
    new Set(excludePatterns.map((p) => String(p).trim()).filter(Boolean)),
  ).sort();
}

function computeManifestKey({
  baseUrl,
  inputPaths,
  cwd = process.cwd(),
  excludePatterns = [],
}) {
  const normalizedBaseUrl = normalizeServerOrigin(baseUrl);
  const canonicalPaths = normalizeInputPaths(inputPaths, cwd);
  const canonicalExcludes = normalizeExcludePatterns(excludePatterns);

  const canonicalPayload = JSON.stringify({
    version: CHECKPOINT_SCHEMA_VERSION,
    baseUrl: normalizedBaseUrl,
    inputPaths: canonicalPaths,
    excludePatterns: canonicalExcludes,
  });

  const digest = crypto
    .createHash('sha256')
    .update(canonicalPayload)
    .digest('hex')
    .slice(0, 32);

  return {
    key: digest,
    baseUrl: normalizedBaseUrl,
    inputPaths: canonicalPaths,
    excludePatterns: canonicalExcludes,
  };
}

async function readRange(fh, offset, length) {
  if (length <= 0) return Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(length);
  let totalRead = 0;
  while (totalRead < length) {
    const { bytesRead } = await fh.read(
      buf,
      totalRead,
      length - totalRead,
      offset + totalRead,
    );
    if (bytesRead === 0) {
      return buf.subarray(0, totalRead);
    }
    totalRead += bytesRead;
  }
  return buf;
}

/**
 * Computes a fast O(1) boundary content hash for a local file.
 * For files <= 128 KiB, hashes the entire file.
 * For larger files, hashes the file size along with the first 64 KiB,
 * middle 64 KiB (when >= 192 KiB), and last 64 KiB.
 */
async function computeBoundaryHash(fullPath, expectedSize = null) {
  let fh = null;
  try {
    fh = await fs.promises.open(fullPath, 'r');
    const size =
      typeof expectedSize === 'number' && Number.isFinite(expectedSize)
        ? Math.max(0, expectedSize)
        : (await fh.stat()).size;

    const hash = crypto.createHash('sha256');
    hash.update(`${size}:`);

    if (size === 0) {
      return hash.digest('hex');
    }

    if (size <= BOUNDARY_SAMPLE_BYTES * 2) {
      const fullBuf = await readRange(fh, 0, size);
      hash.update(fullBuf);
      return hash.digest('hex');
    }

    const headBuf = await readRange(fh, 0, BOUNDARY_SAMPLE_BYTES);
    hash.update(headBuf);

    if (size >= BOUNDARY_SAMPLE_BYTES * 3) {
      const midOffset = Math.floor((size - BOUNDARY_SAMPLE_BYTES) / 2);
      const midBuf = await readRange(fh, midOffset, BOUNDARY_SAMPLE_BYTES);
      hash.update(midBuf);
    }

    const tailBuf = await readRange(
      fh,
      size - BOUNDARY_SAMPLE_BYTES,
      BOUNDARY_SAMPLE_BYTES,
    );
    hash.update(tailBuf);

    return hash.digest('hex');
  } finally {
    if (fh) {
      await fh.close().catch(() => {});
    }
  }
}

async function computeFileFingerprint(fullPath, itemMeta = {}) {
  let size =
    typeof itemMeta.size === 'number' && Number.isFinite(itemMeta.size)
      ? itemMeta.size
      : null;
  let mtimeMs =
    typeof itemMeta.mtimeMs === 'number' && Number.isFinite(itemMeta.mtimeMs)
      ? itemMeta.mtimeMs
      : null;

  if (size === null || mtimeMs === null) {
    const stat = await fs.promises.stat(fullPath);
    size = stat.size;
    mtimeMs = stat.mtimeMs;
  }

  const boundaryHash = await computeBoundaryHash(fullPath, size);
  return {
    size,
    mtimeMs,
    boundaryHash,
  };
}

function isFingerprintMatch(entry, fingerprint) {
  if (!entry || !fingerprint) return false;
  return (
    entry.size === fingerprint.size &&
    entry.mtimeMs === fingerprint.mtimeMs &&
    typeof entry.boundaryHash === 'string' &&
    entry.boundaryHash.length > 0 &&
    entry.boundaryHash === fingerprint.boundaryHash
  );
}

function sanitizeUploadedFileRecord(fileInfo, fallbackRelativePath, size) {
  if (!fileInfo || typeof fileInfo !== 'object') {
    return {
      name: path.posix.basename(fallbackRelativePath),
      relativePath: fallbackRelativePath,
      size: Math.max(0, Number(size) || 0),
    };
  }
  const safe = {
    name:
      typeof fileInfo.name === 'string' && fileInfo.name
        ? fileInfo.name
        : path.posix.basename(fallbackRelativePath),
    relativePath:
      typeof fileInfo.relativePath === 'string' && fileInfo.relativePath
        ? fileInfo.relativePath
        : fallbackRelativePath,
    size:
      typeof fileInfo.size === 'number' && Number.isFinite(fileInfo.size)
        ? fileInfo.size
        : Math.max(0, Number(size) || 0),
  };
  if (typeof fileInfo.path === 'string' && fileInfo.path) {
    safe.path = fileInfo.path;
  }
  if (typeof fileInfo.folder === 'string' && fileInfo.folder) {
    safe.folder = fileInfo.folder;
  }
  return safe;
}

async function writeManifestAtomic(filePath, manifest, options = {}) {
  const dir = path.dirname(filePath);
  const platform = options.platform || process.platform;
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  if (platform !== 'win32') {
    await fs.promises.chmod(dir, 0o700).catch(() => {});
  }

  const payload = `${JSON.stringify(manifest, null, 2)}\n`;
  const suffix = `${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.tmp-${suffix}`);

  try {
    await fs.promises.writeFile(tmpPath, payload, {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx',
    });
    if (platform !== 'win32') {
      await fs.promises.chmod(tmpPath, 0o600).catch(() => {});
    }
    await fs.promises.rename(tmpPath, filePath);
    if (platform !== 'win32') {
      await fs.promises.chmod(filePath, 0o600).catch(() => {});
    }
  } catch (err) {
    await fs.promises.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

async function readManifestFile(filePath, expectedKey = null) {
  try {
    const raw = await fs.promises.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.version !== CHECKPOINT_SCHEMA_VERSION) return null;
    if (expectedKey && parsed.key !== expectedKey) return null;
    if (!parsed.files || typeof parsed.files !== 'object') return null;
    return parsed;
  } catch {
    return null;
  }
}

async function pruneExpiredCheckpoints(options = {}) {
  const dir = getUploadCheckpointsDir(options);
  const maxAgeMs =
    typeof options.maxAgeMs === 'number' &&
    Number.isFinite(options.maxAgeMs) &&
    options.maxAgeMs >= 0
      ? options.maxAgeMs
      : DEFAULT_CHECKPOINT_TTL_MS;
  const now =
    typeof options.now === 'number' && Number.isFinite(options.now)
      ? options.now
      : Date.now();

  let entries;
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { removedCount: 0 };
    }
    return { removedCount: 0 };
  }

  let removedCount = 0;
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const fullPath = path.join(dir, entry.name);

    if (entry.name.includes('.tmp-')) {
      try {
        const stat = await fs.promises.stat(fullPath);
        if (now - stat.mtimeMs > Math.min(maxAgeMs, TEMP_FILE_TTL_MS)) {
          await fs.promises.unlink(fullPath);
          removedCount += 1;
        }
      } catch {
        // Ignore cleanup races
      }
      continue;
    }

    if (!entry.name.endsWith('.json')) continue;

    try {
      let timestampMs = null;
      const parsed = await readManifestFile(fullPath);
      if (parsed && typeof parsed.updatedAt === 'string') {
        const parsedTime = Date.parse(parsed.updatedAt);
        if (Number.isFinite(parsedTime)) {
          timestampMs = parsedTime;
        }
      }
      if (timestampMs === null) {
        const stat = await fs.promises.stat(fullPath);
        timestampMs = stat.mtimeMs;
      }

      if (now - timestampMs > maxAgeMs) {
        await fs.promises.unlink(fullPath);
        removedCount += 1;
      }
    } catch {
      // Ignore cleanup races
    }
  }

  return { removedCount };
}

function createUploadCheckpointManager(options = {}) {
  const {
    baseUrl,
    inputPaths,
    cwd = process.cwd(),
    excludePatterns = [],
  } = options;

  const keyInfo = computeManifestKey({
    baseUrl,
    inputPaths,
    cwd,
    excludePatterns,
  });
  const dir = getUploadCheckpointsDir(options);
  const filePath = path.join(dir, `${keyInfo.key}.json`);
  const nowIso = () => new Date().toISOString();

  let manifest = {
    version: CHECKPOINT_SCHEMA_VERSION,
    key: keyInfo.key,
    baseUrl: keyInfo.baseUrl,
    inputPaths: keyInfo.inputPaths,
    excludePatterns: keyInfo.excludePatterns,
    createdAt: nowIso(),
    updatedAt: nowIso(),
    files: Object.create(null),
  };

  let dirty = false;
  let hasPersistedData = false;
  let writeQueue = Promise.resolve();

  function enqueueWrite(task) {
    const next = writeQueue.then(task, task);
    writeQueue = next.catch(() => {});
    return next;
  }

  function cloneManifestSnapshot() {
    const filesCopy = {};
    for (const relPath of Object.keys(manifest.files)) {
      const entry = manifest.files[relPath];
      filesCopy[relPath] = { ...entry };
      if (entry.uploadedFile && typeof entry.uploadedFile === 'object') {
        filesCopy[relPath].uploadedFile = { ...entry.uploadedFile };
      }
    }
    return {
      version: CHECKPOINT_SCHEMA_VERSION,
      key: manifest.key,
      baseUrl: manifest.baseUrl,
      inputPaths: [...manifest.inputPaths],
      excludePatterns: [...manifest.excludePatterns],
      createdAt: manifest.createdAt,
      updatedAt: manifest.updatedAt,
      files: filesCopy,
    };
  }

  return {
    getKey() {
      return keyInfo.key;
    },

    getFilePath() {
      return filePath;
    },

    hasState() {
      return hasPersistedData || Object.keys(manifest.files).length > 0;
    },

    async load() {
      await pruneExpiredCheckpoints(options).catch(() => {});
      const existing = await readManifestFile(filePath, keyInfo.key);
      if (existing) {
        const filesMap = Object.create(null);
        for (const [relPath, entry] of Object.entries(existing.files || {})) {
          if (entry && typeof entry === 'object') {
            filesMap[relPath] = { ...entry };
          }
        }
        manifest = {
          version: CHECKPOINT_SCHEMA_VERSION,
          key: keyInfo.key,
          baseUrl: keyInfo.baseUrl,
          inputPaths: keyInfo.inputPaths,
          excludePatterns: keyInfo.excludePatterns,
          createdAt:
            typeof existing.createdAt === 'string'
              ? existing.createdAt
              : nowIso(),
          updatedAt:
            typeof existing.updatedAt === 'string'
              ? existing.updatedAt
              : nowIso(),
          files: filesMap,
        };
        hasPersistedData = true;
        return true;
      }
      return false;
    },

    getEntry(relativePath) {
      if (!relativePath) return null;
      return Object.prototype.hasOwnProperty.call(manifest.files, relativePath)
        ? manifest.files[relativePath]
        : null;
    },

    setPending(relativePath, fingerprint) {
      const ts = nowIso();
      manifest.files[relativePath] = {
        relativePath,
        size: fingerprint.size,
        mtimeMs: fingerprint.mtimeMs,
        boundaryHash: fingerprint.boundaryHash,
        fileId: null,
        chunkSize: null,
        state: 'pending',
        updatedAt: ts,
      };
      manifest.updatedAt = ts;
      dirty = true;
    },

    setInProgress(relativePath, fingerprint, { fileId, chunkSize }) {
      const ts = nowIso();
      manifest.files[relativePath] = {
        relativePath,
        size: fingerprint.size,
        mtimeMs: fingerprint.mtimeMs,
        boundaryHash: fingerprint.boundaryHash,
        fileId: typeof fileId === 'string' && fileId ? fileId : null,
        chunkSize:
          typeof chunkSize === 'number' && Number.isFinite(chunkSize)
            ? chunkSize
            : null,
        state: 'in_progress',
        updatedAt: ts,
      };
      manifest.updatedAt = ts;
      dirty = true;
    },

    setCompleted(relativePath, fingerprint, uploadedFile = null) {
      const ts = nowIso();
      const prev = this.getEntry(relativePath);
      manifest.files[relativePath] = {
        relativePath,
        size: fingerprint.size,
        mtimeMs: fingerprint.mtimeMs,
        boundaryHash: fingerprint.boundaryHash,
        fileId: prev && prev.fileId ? prev.fileId : null,
        chunkSize: prev && prev.chunkSize ? prev.chunkSize : null,
        state: 'completed',
        uploadedFile: sanitizeUploadedFileRecord(
          uploadedFile,
          relativePath,
          fingerprint.size,
        ),
        updatedAt: ts,
      };
      manifest.updatedAt = ts;
      dirty = true;
    },

    resetEntry(relativePath, fingerprint) {
      this.setPending(relativePath, fingerprint);
    },

    async flush() {
      if (!dirty && !hasPersistedData) {
        return false;
      }
      if (!dirty) {
        await writeQueue;
        return hasPersistedData;
      }
      dirty = false;
      const snapshot = cloneManifestSnapshot();
      await enqueueWrite(async () => {
        await writeManifestAtomic(filePath, snapshot, options);
        hasPersistedData = true;
      });
      return true;
    },

    async remove() {
      dirty = false;
      await enqueueWrite(async () => {
        try {
          await fs.promises.unlink(filePath);
        } catch (err) {
          if (!err || err.code !== 'ENOENT') {
            throw err;
          }
        }
        hasPersistedData = false;
      });
    },
  };
}

module.exports = {
  CHECKPOINT_SCHEMA_VERSION,
  BOUNDARY_SAMPLE_BYTES,
  DEFAULT_CHECKPOINT_TTL_MS,
  getCliConfigDir,
  getUploadCheckpointsDir,
  normalizeServerOrigin,
  computeManifestKey,
  computeBoundaryHash,
  computeFileFingerprint,
  isFingerprintMatch,
  writeManifestAtomic,
  readManifestFile,
  pruneExpiredCheckpoints,
  createUploadCheckpointManager,
};
