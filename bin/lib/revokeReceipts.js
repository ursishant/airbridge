'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { getHostsConfigPath, normalizeHostBaseUrl } = require('./hostProfiles');

const RECEIPTS_SCHEMA_VERSION = 1;
const MAX_STORED_RECEIPTS = 200;

function getReceiptsConfigPath(options = {}) {
  if (options.receiptsPath) {
    return path.resolve(options.receiptsPath);
  }
  const hostsPath = getHostsConfigPath(options);
  return path.join(path.dirname(hostsPath), 'receipts.json');
}

function parseTimestampMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string' && value.trim()) {
    const asNumber = Number(value.trim());
    if (Number.isFinite(asNumber)) {
      return asNumber;
    }
    const parsed = Date.parse(value.trim());
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return null;
}

function normalizeReceiptBaseUrl(rawUrl) {
  try {
    return normalizeHostBaseUrl(rawUrl);
  } catch {
    return null;
  }
}

function sanitizeReceiptEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  const revokeToken =
    typeof raw.revokeToken === 'string' ? raw.revokeToken.trim() : '';
  const hostBaseUrl = normalizeReceiptBaseUrl(raw.hostBaseUrl);
  if (!id || !revokeToken || !hostBaseUrl) return null;

  const expiresAt = parseTimestampMs(raw.expiresAt);
  const createdAt = parseTimestampMs(raw.createdAt) ?? Date.now();

  return {
    id,
    hostBaseUrl,
    revokeToken,
    expiresAt,
    createdAt,
  };
}

function isReceiptExpired(receipt, now = Date.now()) {
  if (!receipt) return true;
  if (receipt.expiresAt === null || receipt.expiresAt === undefined) {
    return false;
  }
  return receipt.expiresAt <= now;
}

function saveRevokeReceipts(receipts, options = {}) {
  const filePath = getReceiptsConfigPath(options);
  const dir = path.dirname(filePath);
  const platform = options.platform || process.platform;
  const now = typeof options.now === 'number' ? options.now : Date.now();

  const pruned = (Array.isArray(receipts) ? receipts : [])
    .map(sanitizeReceiptEntry)
    .filter((entry) => entry && !isReceiptExpired(entry, now))
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, MAX_STORED_RECEIPTS);

  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  const payload = `${JSON.stringify(
    {
      version: RECEIPTS_SCHEMA_VERSION,
      receipts: pruned,
    },
    null,
    2,
  )}\n`;

  const suffix = `${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const tmpPath = path.join(dir, `.receipts.json.tmp-${suffix}`);

  try {
    fs.writeFileSync(tmpPath, payload, {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx',
    });
    if (platform !== 'win32') {
      fs.chmodSync(tmpPath, 0o600);
    }
    fs.renameSync(tmpPath, filePath);
    if (platform !== 'win32') {
      fs.chmodSync(filePath, 0o600);
    }
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {}
    throw new Error(
      `Failed to save revoke receipts to ${filePath}: ${err.message}`,
    );
  }

  return filePath;
}

function loadRevokeReceipts(options = {}) {
  const filePath = getReceiptsConfigPath(options);
  const now = typeof options.now === 'number' ? options.now : Date.now();
  let rawText;
  try {
    rawText = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return [];
    }
    throw new Error(
      `Failed to read revoke receipts at ${filePath}: ${err.message}`,
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return [];
  }

  const rawList =
    parsed && Array.isArray(parsed.receipts) ? parsed.receipts : [];
  const valid = [];
  let prunedAny = false;

  for (const item of rawList) {
    const entry = sanitizeReceiptEntry(item);
    if (!entry || isReceiptExpired(entry, now)) {
      prunedAny = true;
      continue;
    }
    valid.push(entry);
  }

  valid.sort((a, b) => b.createdAt - a.createdAt);

  if (prunedAny && options.autoPrunePersist !== false) {
    try {
      saveRevokeReceipts(valid, { ...options, now });
    } catch {
      // Best-effort pruning persistence on read
    }
  }

  return valid;
}

function saveRevokeReceipt(entry, options = {}) {
  const now = typeof options.now === 'number' ? options.now : Date.now();
  const sanitized = sanitizeReceiptEntry({
    ...entry,
    createdAt: entry && entry.createdAt !== undefined ? entry.createdAt : now,
  });
  if (!sanitized) {
    return null;
  }
  if (isReceiptExpired(sanitized, now)) {
    return null;
  }

  const existing = loadRevokeReceipts({
    ...options,
    now,
    autoPrunePersist: false,
  });
  const filtered = existing.filter(
    (item) =>
      !(item.id === sanitized.id && item.hostBaseUrl === sanitized.hostBaseUrl),
  );
  filtered.unshift(sanitized);

  const filePath = saveRevokeReceipts(filtered, { ...options, now });
  return {
    path: filePath,
    receipt: sanitized,
  };
}

function findRevokeReceipt(id, options = {}) {
  const targetId = typeof id === 'string' ? id.trim() : '';
  if (!targetId) return null;
  const receipts = loadRevokeReceipts(options);
  const normalizedHost = options.hostBaseUrl
    ? normalizeReceiptBaseUrl(options.hostBaseUrl)
    : null;

  if (normalizedHost) {
    const exact = receipts.find(
      (item) => item.id === targetId && item.hostBaseUrl === normalizedHost,
    );
    if (exact) return exact;
    if (options.strictHost) return null;
  }

  return receipts.find((item) => item.id === targetId) || null;
}

function getLatestRevokeReceipt(options = {}) {
  const receipts = loadRevokeReceipts(options);
  const normalizedHost = options.hostBaseUrl
    ? normalizeReceiptBaseUrl(options.hostBaseUrl)
    : null;

  if (normalizedHost) {
    return receipts.find((item) => item.hostBaseUrl === normalizedHost) || null;
  }
  return receipts[0] || null;
}

function listRevokeReceipts(options = {}) {
  const receipts = loadRevokeReceipts(options);
  const normalizedHost = options.hostBaseUrl
    ? normalizeReceiptBaseUrl(options.hostBaseUrl)
    : null;
  if (!normalizedHost) {
    return receipts;
  }
  return receipts.filter((item) => item.hostBaseUrl === normalizedHost);
}

function removeRevokeReceipt(id, options = {}) {
  const targetId = typeof id === 'string' ? id.trim() : '';
  if (!targetId) return { removed: false };

  const normalizedHost = options.hostBaseUrl
    ? normalizeReceiptBaseUrl(options.hostBaseUrl)
    : null;
  const existing = loadRevokeReceipts({ ...options, autoPrunePersist: false });
  const next = existing.filter((item) => {
    if (item.id !== targetId) return true;
    if (normalizedHost && item.hostBaseUrl !== normalizedHost) return true;
    return false;
  });

  if (next.length === existing.length) {
    return { removed: false };
  }

  const filePath = saveRevokeReceipts(next, options);
  return { removed: true, path: filePath };
}

module.exports = {
  RECEIPTS_SCHEMA_VERSION,
  getReceiptsConfigPath,
  loadRevokeReceipts,
  saveRevokeReceipts,
  saveRevokeReceipt,
  findRevokeReceipt,
  getLatestRevokeReceipt,
  listRevokeReceipts,
  removeRevokeReceipt,
};
