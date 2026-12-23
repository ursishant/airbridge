'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DEFAULT_RESUME_STATE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_RESUME_ENTRIES = 500;
const STORE_FILENAME = 'cli-resume-state.json';

const writeQueuesByPath = new Map();

function getCliStateDir(options = {}) {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const homeDir = options.homeDir || os.homedir();

  if (env && env.AIRBRIDGE_CLI_STATE_DIR) {
    return path.resolve(env.AIRBRIDGE_CLI_STATE_DIR);
  }
  if (env && env.AIRBRIDGE_DATA_DIR) {
    return path.resolve(env.AIRBRIDGE_DATA_DIR);
  }
  if (platform === 'darwin') {
    return path.join(homeDir, 'Library', 'Application Support', 'AirBridge');
  }
  if (platform === 'win32') {
    const appData =
      (env && env.APPDATA) || path.join(homeDir, 'AppData', 'Roaming');
    return path.join(appData, 'AirBridge');
  }
  const xdgConfig =
    (env && env.XDG_CONFIG_HOME) || path.join(homeDir, '.config');
  return path.join(xdgConfig, 'airbridge');
}

function getResumeStorePath(options = {}) {
  if (options.storePath) {
    return path.resolve(options.storePath);
  }
  return path.join(getCliStateDir(options), STORE_FILENAME);
}

function buildResumeKey(url, destPath) {
  const normalizedUrl = String(url || '').trim();
  const resolvedDest = path.resolve(String(destPath || ''));
  return crypto
    .createHash('sha256')
    .update(`${normalizedUrl}\0${resolvedDest}`)
    .digest('hex');
}

function pruneEntriesObject(rawEntries, now, maxEntries = MAX_RESUME_ENTRIES) {
  const entries =
    rawEntries && typeof rawEntries === 'object' ? rawEntries : {};
  const valid = [];
  let changed = false;

  for (const [key, entry] of Object.entries(entries)) {
    if (
      !entry ||
      typeof entry !== 'object' ||
      typeof entry.url !== 'string' ||
      typeof entry.destPath !== 'string'
    ) {
      changed = true;
      continue;
    }
    const expiresAt = Number(entry.expiresAt);
    if (Number.isFinite(expiresAt) && expiresAt <= now) {
      changed = true;
      continue;
    }
    valid.push([key, entry]);
  }

  if (valid.length > maxEntries) {
    valid.sort(
      (a, b) => (Number(b[1].updatedAt) || 0) - (Number(a[1].updatedAt) || 0),
    );
    valid.length = maxEntries;
    changed = true;
  }

  return {
    entries: Object.fromEntries(valid),
    changed,
  };
}

function enqueuePathWrite(storePath, fn) {
  const prev = writeQueuesByPath.get(storePath) || Promise.resolve();
  const next = prev.then(fn, fn);
  const settled = next.finally(() => {
    if (writeQueuesByPath.get(storePath) === settled) {
      writeQueuesByPath.delete(storePath);
    }
  });
  writeQueuesByPath.set(storePath, settled);
  return next;
}

async function readStoreFile(storePath) {
  try {
    const raw = await fs.promises.readFile(storePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed === 'object' &&
      parsed.entries &&
      typeof parsed.entries === 'object'
    ) {
      return parsed.entries;
    }
    return {};
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return {};
    }
    return {};
  }
}

async function writeStoreFileAtomic(storePath, entries) {
  const dir = path.dirname(storePath);
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${storePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const payload = JSON.stringify({ version: 1, entries }, null, 2);
  await fs.promises.writeFile(tmpPath, payload, {
    encoding: 'utf8',
    mode: 0o600,
  });
  try {
    await fs.promises.chmod(tmpPath, 0o600);
  } catch {
    // Ignore chmod errors on platforms/filesystems without POSIX modes
  }
  try {
    await fs.promises.rename(tmpPath, storePath);
  } catch (err) {
    try {
      await fs.promises.unlink(tmpPath);
    } catch {
      // Ignore temp cleanup failures
    }
    throw err;
  }
  try {
    await fs.promises.chmod(storePath, 0o600);
  } catch {
    // Ignore chmod errors on platforms/filesystems without POSIX modes
  }
}

function createResumeStore(options = {}) {
  const storePath = getResumeStorePath(options);
  const ttlMs =
    Number.isFinite(Number(options.ttlMs)) && Number(options.ttlMs) > 0
      ? Number(options.ttlMs)
      : DEFAULT_RESUME_STATE_TTL_MS;
  const nowFn = typeof options.now === 'function' ? options.now : Date.now;

  async function get(url, destPath) {
    const key = buildResumeKey(url, destPath);
    return enqueuePathWrite(storePath, async () => {
      const now = nowFn();
      const rawEntries = await readStoreFile(storePath);
      const { entries, changed } = pruneEntriesObject(rawEntries, now);
      if (changed) {
        try {
          await writeStoreFileAtomic(storePath, entries);
        } catch {
          // Non-fatal if store prune write fails during read
        }
      }
      return entries[key] ? { ...entries[key] } : null;
    });
  }

  async function set(url, destPath, record = {}) {
    const key = buildResumeKey(url, destPath);
    const resolvedDest = path.resolve(String(destPath || ''));
    const resolvedPart = record.partPath
      ? path.resolve(String(record.partPath))
      : `${resolvedDest}.airbridge-part`;

    return enqueuePathWrite(storePath, async () => {
      const now = nowFn();
      const rawEntries = await readStoreFile(storePath);
      const { entries } = pruneEntriesObject(rawEntries, now);
      const existing = entries[key] || {};

      const nextEntry = {
        resumeToken:
          typeof record.resumeToken === 'string' && record.resumeToken.trim()
            ? record.resumeToken.trim()
            : existing.resumeToken || null,
        url: String(url || '').trim(),
        destPath: resolvedDest,
        partPath: resolvedPart,
        serverSha256:
          typeof record.serverSha256 === 'string' && record.serverSha256.trim()
            ? record.serverSha256.trim().toLowerCase()
            : existing.serverSha256 || null,
        updatedAt: now,
        expiresAt:
          Number.isFinite(Number(record.expiresAt)) &&
          Number(record.expiresAt) > 0
            ? Number(record.expiresAt)
            : now + ttlMs,
      };

      entries[key] = nextEntry;
      await writeStoreFileAtomic(storePath, entries);
      return { ...nextEntry };
    });
  }

  async function remove(url, destPath) {
    const key = buildResumeKey(url, destPath);
    return enqueuePathWrite(storePath, async () => {
      const now = nowFn();
      const rawEntries = await readStoreFile(storePath);
      const { entries, changed } = pruneEntriesObject(rawEntries, now);
      const hadKey = Object.prototype.hasOwnProperty.call(entries, key);
      if (!hadKey && !changed) {
        return false;
      }
      delete entries[key];
      await writeStoreFileAtomic(storePath, entries);
      return hadKey;
    });
  }

  async function prune() {
    return enqueuePathWrite(storePath, async () => {
      const now = nowFn();
      const rawEntries = await readStoreFile(storePath);
      const { entries, changed } = pruneEntriesObject(rawEntries, now);
      if (changed) {
        await writeStoreFileAtomic(storePath, entries);
      }
      return Object.keys(entries).length;
    });
  }

  return {
    storePath,
    get,
    set,
    delete: remove,
    prune,
  };
}

module.exports = {
  DEFAULT_RESUME_STATE_TTL_MS,
  MAX_RESUME_ENTRIES,
  STORE_FILENAME,
  getCliStateDir,
  getResumeStorePath,
  buildResumeKey,
  createResumeStore,
};
