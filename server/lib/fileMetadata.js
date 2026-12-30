'use strict';

const fs = require('fs');

// Keep rwx bits for user/group/other while stripping setuid (0o4000),
// setgid (0o2000), sticky (0o1000), world-writable (0o002), and file-type bits.
const SAFE_POSIX_MODE_MASK = 0o775;

// Clamp timestamps to 9999-12-31T23:59:59.000Z so utimes/HTTP dates never overflow.
const MAX_SAFE_MTIME_MS = 253402300799000;

function sanitizePosixMode(raw) {
  if (
    raw === null ||
    raw === undefined ||
    raw === '' ||
    typeof raw === 'boolean'
  ) {
    return null;
  }

  let parsed = null;
  if (typeof raw === 'number') {
    if (
      !Number.isFinite(raw) ||
      !Number.isInteger(raw) ||
      raw < 0 ||
      raw > 0o177777
    ) {
      return null;
    }
    parsed = raw;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (/^0o[0-7]{1,7}$/i.test(trimmed)) {
      parsed = Number.parseInt(trimmed.slice(2), 8);
    } else if (/^0[0-7]{1,6}$/.test(trimmed)) {
      parsed = Number.parseInt(trimmed, 8);
    } else if (/^[0-9]{1,6}$/.test(trimmed)) {
      parsed = Number.parseInt(trimmed, 10);
    } else {
      return null;
    }
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 0o177777) {
      return null;
    }
  } else {
    return null;
  }

  const safe = parsed & SAFE_POSIX_MODE_MASK;
  if ((safe & 0o400) === 0) {
    return null;
  }
  return safe;
}

function formatPosixModeOctal(mode) {
  const safe = sanitizePosixMode(mode);
  if (safe === null) return null;
  return safe.toString(8).padStart(4, '0');
}

function sanitizeMtimeMs(raw) {
  if (
    raw === null ||
    raw === undefined ||
    raw === '' ||
    typeof raw === 'boolean'
  ) {
    return null;
  }
  const num =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string'
        ? Number(raw.trim())
        : NaN;
  if (!Number.isFinite(num) || num <= 0) {
    return null;
  }
  return Math.min(Math.floor(num), MAX_SAFE_MTIME_MS);
}

function parseMtimeFromHeaders(mtimeMsHeader, lastModifiedHeader) {
  const fromMs = sanitizeMtimeMs(mtimeMsHeader);
  if (fromMs !== null) {
    return fromMs;
  }
  if (typeof lastModifiedHeader === 'string' && lastModifiedHeader.trim()) {
    const parsed = Date.parse(lastModifiedHeader);
    return sanitizeMtimeMs(parsed);
  }
  return null;
}

async function applyFileMetadata(
  filePath,
  { mtimeMs = null, mode = null } = {},
) {
  const safeMode = sanitizePosixMode(mode);
  const safeMtimeMs = sanitizeMtimeMs(mtimeMs);

  let appliedMode = null;
  let appliedMtimeMs = null;

  if (safeMode !== null && process.platform !== 'win32') {
    try {
      await fs.promises.chmod(filePath, safeMode);
      appliedMode = safeMode;
    } catch {
      // Ignore chmod failures on filesystems without POSIX permissions
    }
  }

  if (safeMtimeMs !== null) {
    const mtimeDate = new Date(safeMtimeMs);
    try {
      await fs.promises.utimes(filePath, mtimeDate, mtimeDate);
      appliedMtimeMs = safeMtimeMs;
    } catch {
      // Ignore utimes failures on restricted filesystems
    }
  }

  return { appliedMode, appliedMtimeMs };
}

module.exports = {
  SAFE_POSIX_MODE_MASK,
  MAX_SAFE_MTIME_MS,
  sanitizePosixMode,
  formatPosixModeOctal,
  sanitizeMtimeMs,
  parseMtimeFromHeaders,
  applyFileMetadata,
};
