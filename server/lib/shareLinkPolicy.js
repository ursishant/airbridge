'use strict';

const EXPIRY_PRESETS_MS = Object.freeze({
  '15m': 15 * 60 * 1000,
  '1h': 60 * 60 * 1000,
  '24h': 24 * 60 * 60 * 1000,
  '3d': 3 * 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
});

const EXPIRY_PRESET_KEYS = Object.freeze(Object.keys(EXPIRY_PRESETS_MS));
const DEFAULT_EXPIRY_KEY = '1h';
const MIN_EXPIRY_MS = 60 * 1000;
const MAX_EXPIRY_MS = EXPIRY_PRESETS_MS['7d'];
const MIN_DOWNLOAD_LIMIT = 1;
const MAX_DOWNLOAD_LIMIT = 1000;

function normalizeMaxDownloads(maxDownloads, singleUse) {
  if (maxDownloads !== undefined) {
    if (maxDownloads === null || maxDownloads === '') {
      return { ok: true, value: null };
    }
    const parsed =
      typeof maxDownloads === 'number'
        ? maxDownloads
        : typeof maxDownloads === 'string' && maxDownloads.trim() !== ''
          ? Number(maxDownloads.trim())
          : NaN;
    if (
      !Number.isInteger(parsed) ||
      parsed < MIN_DOWNLOAD_LIMIT ||
      parsed > MAX_DOWNLOAD_LIMIT
    ) {
      return {
        ok: false,
        error: `Download limit must be a whole number between ${MIN_DOWNLOAD_LIMIT} and ${MAX_DOWNLOAD_LIMIT}`,
      };
    }
    return { ok: true, value: parsed };
  }
  if (singleUse !== undefined) {
    return { ok: true, value: singleUse ? 1 : null };
  }
  return { ok: true, value: null };
}

module.exports = {
  EXPIRY_PRESETS_MS,
  EXPIRY_PRESET_KEYS,
  DEFAULT_EXPIRY_KEY,
  MIN_EXPIRY_MS,
  MAX_EXPIRY_MS,
  MIN_DOWNLOAD_LIMIT,
  MAX_DOWNLOAD_LIMIT,
  normalizeMaxDownloads,
};
