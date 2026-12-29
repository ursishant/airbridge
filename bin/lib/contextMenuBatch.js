'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { normalizeHostAlias } = require('./hostProfiles');

const WINDOWS_CMD_MAX_LENGTH = 8191;
const DEFAULT_QUIET_WINDOW_MS = 250;
const DEFAULT_POLL_INTERVAL_MS = 25;
const DEFAULT_MAX_WAIT_MS = 5000;
const DEFAULT_STALE_LOCK_MS = 10000;
const DEFAULT_STALE_SPOOL_MS = 10000;
const RETRYABLE_FS_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);

function resolveUserScopeKey(options = {}) {
  let username = '';
  if (typeof options.username === 'string' && options.username.trim()) {
    username = options.username.trim();
  } else {
    try {
      username = os.userInfo().username || '';
    } catch {
      username = process.env.USERNAME || process.env.USER || 'user';
    }
  }
  const hostScope = options.hostAlias
    ? normalizeHostAlias(options.hostAlias)
    : 'local';
  const digest = crypto
    .createHash('sha256')
    .update(`${username}\0${hostScope}`)
    .digest('hex')
    .slice(0, 16);
  return digest;
}

function getBatchSpoolPaths(options = {}) {
  const spoolDir =
    options.spoolDir || process.env.TEMP || process.env.TMP || os.tmpdir();
  const scopeKey = resolveUserScopeKey(options);
  const baseName = `airbridge-context-menu-${scopeKey}`;
  return {
    spoolDir,
    spoolPath: path.join(spoolDir, `${baseName}.spool`),
    lockPath: path.join(spoolDir, `${baseName}.lock`),
  };
}

function estimateWindowsArgLength(arg) {
  const str = String(arg);
  let extra = 0;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (ch === '"' || ch === '\\') {
      extra += 1;
    }
  }
  // Leading space + opening/closing quotes + characters + conservative escapes
  return 1 + 2 + str.length + extra;
}

function buildSendCommandArgs(cliPath, paths, hostAlias = null) {
  const args = [cliPath, 'send', '--notify'];
  if (hostAlias) {
    args.push('--host-alias', normalizeHostAlias(hostAlias));
  }
  args.push('--', ...paths);
  return args;
}

function estimateBaseCommandLength(nodePath, cliPath, hostAlias = null) {
  const baseArgs = [nodePath, cliPath, 'send', '--notify'];
  if (hostAlias) {
    baseArgs.push('--host-alias', normalizeHostAlias(hostAlias));
  }
  baseArgs.push('--');
  let total = 0;
  for (let i = 0; i < baseArgs.length; i += 1) {
    total += estimateWindowsArgLength(baseArgs[i]);
  }
  // First arg does not have a leading space
  return Math.max(0, total - 1);
}

function chunkPathsForCommandLine(paths, options = {}) {
  const list = Array.isArray(paths) ? paths : [];
  if (list.length === 0) return [];

  const maxLength =
    typeof options.maxLength === 'number' && options.maxLength > 0
      ? options.maxLength
      : WINDOWS_CMD_MAX_LENGTH;
  const baseCommandLength =
    typeof options.baseCommandLength === 'number' &&
    options.baseCommandLength >= 0
      ? options.baseCommandLength
      : estimateBaseCommandLength(
          options.nodePath || process.execPath,
          options.cliPath || path.resolve(__dirname, '../airbridge.js'),
          options.hostAlias || null,
        );

  const chunks = [];
  let current = [];
  let currentLen = baseCommandLength;

  for (const item of list) {
    const itemLen = estimateWindowsArgLength(item);
    if (current.length > 0 && currentLen + itemLen > maxLength) {
      chunks.push(current);
      current = [item];
      currentLen = baseCommandLength + itemLen;
    } else {
      current.push(item);
      currentLen += itemLen;
    }
  }

  if (current.length > 0) {
    chunks.push(current);
  }

  return chunks;
}

function statOrNull(filePath) {
  try {
    return fs.statSync(filePath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

function unlinkIgnoreMissing(filePath) {
  try {
    fs.unlinkSync(filePath);
    return true;
  } catch (err) {
    if (err && err.code === 'ENOENT') return false;
    throw err;
  }
}

function cleanupStaleSpoolIfIdle(
  spoolPath,
  lockPath,
  staleLockMs,
  staleSpoolMs,
) {
  const lockStat = statOrNull(lockPath);
  const now = Date.now();
  const lockIsActive =
    lockStat !== null && now - lockStat.mtimeMs < staleLockMs;
  if (lockIsActive) {
    return false;
  }

  const spoolStat = statOrNull(spoolPath);
  if (spoolStat !== null && now - spoolStat.mtimeMs >= staleSpoolMs) {
    try {
      unlinkIgnoreMissing(spoolPath);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

async function appendSpoolPaths(spoolPath, paths) {
  const payload =
    paths.map((item) => JSON.stringify(String(item))).join('\n') + '\n';
  await fs.promises.mkdir(path.dirname(spoolPath), {
    recursive: true,
    mode: 0o700,
  });
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      fs.appendFileSync(spoolPath, payload, { encoding: 'utf8', mode: 0o600 });
      return;
    } catch (err) {
      if (err && RETRYABLE_FS_CODES.has(err.code) && attempt < 5) {
        await delay(10 * (attempt + 1));
        continue;
      }
      throw err;
    }
  }
}

function tryAcquireLock(lockPath, staleLockMs) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      try {
        fs.writeFileSync(
          fd,
          `${JSON.stringify({ pid: process.pid, createdAt: Date.now() })}\n`,
          'utf8',
        );
      } finally {
        fs.closeSync(fd);
      }
      return true;
    } catch (err) {
      if (!err || err.code !== 'EEXIST') {
        throw err;
      }

      const stat = statOrNull(lockPath);
      if (!stat) {
        // Released concurrently; retry immediately
        continue;
      }

      if (Date.now() - stat.mtimeMs >= staleLockMs) {
        try {
          unlinkIgnoreMissing(lockPath);
        } catch {
          return false;
        }
        continue;
      }

      return false;
    }
  }
  return false;
}

function getSpoolSignature(spoolPath) {
  const stat = statOrNull(spoolPath);
  if (!stat) return null;
  return `${stat.size}:${stat.mtimeMs}`;
}

async function waitForQuietWindow(spoolPath, options = {}) {
  const quietWindowMs =
    typeof options.quietWindowMs === 'number' && options.quietWindowMs >= 0
      ? options.quietWindowMs
      : DEFAULT_QUIET_WINDOW_MS;
  const pollIntervalMs =
    typeof options.pollIntervalMs === 'number' && options.pollIntervalMs > 0
      ? options.pollIntervalMs
      : DEFAULT_POLL_INTERVAL_MS;
  const maxWaitMs =
    typeof options.maxWaitMs === 'number' && options.maxWaitMs >= quietWindowMs
      ? options.maxWaitMs
      : Math.max(DEFAULT_MAX_WAIT_MS, quietWindowMs);

  const startedAt = Date.now();
  let lastChangeAt = startedAt;
  let lastSignature = getSpoolSignature(spoolPath);

  while (true) {
    const now = Date.now();
    const elapsedQuiet = now - lastChangeAt;
    const elapsedTotal = now - startedAt;
    if (elapsedQuiet >= quietWindowMs || elapsedTotal >= maxWaitMs) {
      break;
    }

    const waitMs = Math.min(
      pollIntervalMs,
      quietWindowMs - elapsedQuiet,
      maxWaitMs - elapsedTotal,
    );
    await delay(Math.max(1, waitMs));

    const nextSignature = getSpoolSignature(spoolPath);
    if (nextSignature !== lastSignature) {
      lastSignature = nextSignature;
      lastChangeAt = Date.now();
    }
  }
}

function parseSpoolContent(rawText) {
  const seen = new Set();
  const collected = [];
  const lines = String(rawText || '').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof parsed !== 'string' || !parsed) continue;
    if (!seen.has(parsed)) {
      seen.add(parsed);
      collected.push(parsed);
    }
  }
  return collected;
}

async function drainSpoolFile(spoolPath) {
  const drainPath = `${spoolPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.drain`;
  let renamed = false;

  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      fs.renameSync(spoolPath, drainPath);
      renamed = true;
      break;
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        return [];
      }
      if (err && RETRYABLE_FS_CODES.has(err.code) && attempt < 5) {
        await delay(15 * (attempt + 1));
        continue;
      }
      throw err;
    }
  }

  if (!renamed) {
    return [];
  }

  try {
    const content = await fs.promises.readFile(drainPath, 'utf8');
    return parseSpoolContent(content);
  } finally {
    try {
      unlinkIgnoreMissing(drainPath);
    } catch {}
  }
}

function defaultDispatchChunk(nodePath, cliPath, hostAlias, chunk) {
  const args = buildSendCommandArgs(cliPath, chunk, hostAlias);
  return new Promise((resolve, reject) => {
    execFile(nodePath, args, { windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
        return;
      }
      resolve({ args, stdout, stderr });
    });
  });
}

async function batchSendPaths(paths, options = {}) {
  const normalizedPaths = (Array.isArray(paths) ? paths : [])
    .map((p) => String(p))
    .filter((p) => p.length > 0);

  if (normalizedPaths.length === 0) {
    return {
      leader: false,
      queued: false,
      dispatched: [],
    };
  }

  const hostAlias =
    options.hostAlias !== undefined && options.hostAlias !== null
      ? normalizeHostAlias(options.hostAlias)
      : null;
  const nodePath = options.nodePath || process.execPath;
  const cliPath = options.cliPath || path.resolve(__dirname, '../airbridge.js');
  const staleLockMs =
    typeof options.staleLockMs === 'number' && options.staleLockMs > 0
      ? options.staleLockMs
      : DEFAULT_STALE_LOCK_MS;
  const staleSpoolMs =
    typeof options.staleSpoolMs === 'number' && options.staleSpoolMs > 0
      ? options.staleSpoolMs
      : DEFAULT_STALE_SPOOL_MS;
  const maxCommandLength =
    typeof options.maxCommandLength === 'number' && options.maxCommandLength > 0
      ? options.maxCommandLength
      : WINDOWS_CMD_MAX_LENGTH;

  const { spoolPath, lockPath } = getBatchSpoolPaths({
    spoolDir: options.spoolDir,
    username: options.username,
    hostAlias,
  });

  cleanupStaleSpoolIfIdle(spoolPath, lockPath, staleLockMs, staleSpoolMs);
  await appendSpoolPaths(spoolPath, normalizedPaths);

  const dispatchImpl =
    typeof options.dispatchImpl === 'function'
      ? options.dispatchImpl
      : (chunk) => defaultDispatchChunk(nodePath, cliPath, hostAlias, chunk);

  let becameLeader = false;
  const dispatched = [];

  while (tryAcquireLock(lockPath, staleLockMs)) {
    becameLeader = true;
    try {
      await waitForQuietWindow(spoolPath, {
        quietWindowMs: options.quietWindowMs,
        pollIntervalMs: options.pollIntervalMs,
        maxWaitMs: options.maxWaitMs,
      });

      const collected = await drainSpoolFile(spoolPath);
      if (collected.length > 0) {
        const chunks = chunkPathsForCommandLine(collected, {
          nodePath,
          cliPath,
          hostAlias,
          maxLength: maxCommandLength,
        });
        for (const chunk of chunks) {
          const cmdArgs = buildSendCommandArgs(cliPath, chunk, hostAlias);
          await dispatchImpl(chunk, cmdArgs);
          dispatched.push(chunk);
        }
      }
    } finally {
      try {
        unlinkIgnoreMissing(lockPath);
      } catch {}
    }

    // Re-check after releasing the lock so paths appended right before unlock are never orphaned.
    if (!statOrNull(spoolPath)) {
      break;
    }
  }

  return {
    leader: becameLeader,
    queued: true,
    dispatched,
    spoolPath,
    lockPath,
  };
}

function parseBatchCliArgs(argv) {
  const result = {
    cliPath: path.resolve(__dirname, '../airbridge.js'),
    hostAlias: null,
    spoolDir: null,
    quietWindowMs: DEFAULT_QUIET_WINDOW_MS,
    paths: [],
  };

  let positionalOnly = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (positionalOnly) {
      result.paths.push(arg);
      continue;
    }
    if (arg === '--') {
      positionalOnly = true;
      continue;
    }
    if (arg === '--cli' && i + 1 < argv.length) {
      result.cliPath = argv[i + 1];
      i += 1;
      continue;
    }
    if (arg === '--host-alias' && i + 1 < argv.length) {
      result.hostAlias = normalizeHostAlias(argv[i + 1]);
      i += 1;
      continue;
    }
    if (arg === '--spool-dir' && i + 1 < argv.length) {
      result.spoolDir = argv[i + 1];
      i += 1;
      continue;
    }
    if (arg === '--quiet-ms' && i + 1 < argv.length) {
      const parsed = Number(argv[i + 1]);
      if (Number.isFinite(parsed) && parsed >= 0) {
        result.quietWindowMs = parsed;
      }
      i += 1;
      continue;
    }
    result.paths.push(arg);
  }

  return result;
}

if (require.main === module) {
  const parsed = parseBatchCliArgs(process.argv.slice(2));
  batchSendPaths(parsed.paths, {
    cliPath: parsed.cliPath,
    hostAlias: parsed.hostAlias,
    spoolDir: parsed.spoolDir || undefined,
    quietWindowMs: parsed.quietWindowMs,
  }).catch((err) => {
    process.stderr.write(
      `AirBridge context-menu batch error: ${err && err.message ? err.message : String(err)}\n`,
    );
    process.exitCode = 1;
  });
}

module.exports = {
  WINDOWS_CMD_MAX_LENGTH,
  DEFAULT_QUIET_WINDOW_MS,
  DEFAULT_STALE_LOCK_MS,
  DEFAULT_STALE_SPOOL_MS,
  getBatchSpoolPaths,
  buildSendCommandArgs,
  estimateWindowsArgLength,
  estimateBaseCommandLength,
  chunkPathsForCommandLine,
  batchSendPaths,
  parseBatchCliArgs,
};
