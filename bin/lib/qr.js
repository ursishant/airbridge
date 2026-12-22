'use strict';

const path = require('node:path');
const { isLoopbackHost } = require('./serverControl');

const DEFAULT_SERVER_QR_PATH = path.resolve(
  __dirname,
  '../../server/node_modules/qrcode-terminal',
);

const QR_EXPIRE_PRESETS = new Set(['15m', '1h', '24h']);
const MIN_EXPIRE_MS = 60 * 1000;
const MAX_EXPIRE_MS = 24 * 60 * 60 * 1000;
const MAX_SHARE_BUNDLE_ITEMS = 50;

function resolveQrCodeTerminal(options = {}) {
  const requireFn = options.requireFn || require;
  const qrModulePath = options.qrModulePath || DEFAULT_SERVER_QR_PATH;

  try {
    const mod = requireFn(qrModulePath);
    if (mod && typeof mod.generate === 'function') {
      return mod;
    }
  } catch {
    // Optional dependency not installed
  }

  return null;
}

function renderQrCode(text, options = {}) {
  const qrMod =
    options.qrModule !== undefined
      ? options.qrModule
      : resolveQrCodeTerminal(options);
  if (!qrMod || typeof qrMod.generate !== 'function') {
    return null;
  }

  let output = null;
  qrMod.generate(String(text), { small: true }, (rendered) => {
    output = rendered;
  });
  return output;
}

function parseQrExpireDuration(rawValue) {
  if (rawValue === undefined || rawValue === null) {
    return undefined;
  }
  const trimmed = String(rawValue).trim().toLowerCase();
  if (!trimmed) {
    throw new Error('Missing value for --qr-expire');
  }
  if (QR_EXPIRE_PRESETS.has(trimmed)) {
    return trimmed;
  }

  const match = /^(\d+)([smhd])$/.exec(trimmed);
  if (!match) {
    throw new Error(
      `Invalid duration for --qr-expire: ${rawValue} (expected e.g. 15m, 1h, 24h, or <number><s|m|h>)`,
    );
  }

  const amount = Number(match[1]);
  const unit = match[2];
  const multiplier =
    unit === 's'
      ? 1000
      : unit === 'm'
        ? 60 * 1000
        : unit === 'h'
          ? 60 * 60 * 1000
          : 24 * 60 * 60 * 1000;
  const ms = amount * multiplier;

  if (!Number.isFinite(ms) || ms < MIN_EXPIRE_MS || ms > MAX_EXPIRE_MS) {
    throw new Error(
      `Invalid duration for --qr-expire: ${rawValue} (must be between 1m and 24h)`,
    );
  }
  return ms;
}

function isLoopbackUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return true;
  }
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return true;
    }
    return isLoopbackHost(parsed.hostname);
  } catch {
    return true;
  }
}

function normalizeOrigin(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

function selectLanOrigin(info, fallbackBaseUrl) {
  const candidates =
    info && typeof info === 'object'
      ? [info.httpsUrl, info.url, info.mdnsHttpsUrl, info.mdnsUrl]
      : [];

  for (const candidate of candidates) {
    if (typeof candidate === 'string' && !isLoopbackUrl(candidate)) {
      const origin = normalizeOrigin(candidate);
      if (origin) {
        return origin;
      }
    }
  }

  const fallback = normalizeOrigin(fallbackBaseUrl);
  if (fallback) {
    return fallback;
  }
  return String(fallbackBaseUrl || '').replace(/\/+$/, '');
}

function extractSharePathsFromUpload(uploadedFiles) {
  if (!Array.isArray(uploadedFiles) || uploadedFiles.length === 0) {
    return [];
  }

  const rawPaths = [];
  const seen = new Set();
  for (const file of uploadedFiles) {
    const candidate =
      (file && typeof file.relativePath === 'string' && file.relativePath) ||
      (file && typeof file.name === 'string' && file.name) ||
      '';
    const normalized = candidate.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      rawPaths.push(normalized);
    }
  }

  if (rawPaths.length <= MAX_SHARE_BUNDLE_ITEMS) {
    return rawPaths;
  }

  // Collapse large folder uploads into unique top-level entries to stay within bundle limits
  const topLevel = [];
  const topSeen = new Set();
  for (const rel of rawPaths) {
    const firstSegment = rel.split('/')[0];
    if (firstSegment && !topSeen.has(firstSegment)) {
      topSeen.add(firstSegment);
      topLevel.push(firstSegment);
    }
  }
  return topLevel;
}

async function createShareLinkForUpload(options) {
  const {
    baseUrl,
    paths,
    pin = null,
    qrPin = null,
    qrExpire = undefined,
    fetchImpl = fetch,
  } = options;

  if (!Array.isArray(paths) || paths.length === 0) {
    throw new Error('Cannot create share link: no uploaded paths available.');
  }

  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
  if (pin) {
    headers['X-AirBridge-Pin'] = pin;
  }

  const body = {
    mode: 'send',
    paths,
  };
  if (qrPin) {
    body.requirePin = true;
    body.pin = qrPin;
  }
  if (qrExpire !== undefined && qrExpire !== null) {
    body.expiresIn = qrExpire;
  }

  const shareResp = await fetchImpl(`${baseUrl}/api/share-links`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });

  let sharePayload = null;
  try {
    sharePayload = await shareResp.json();
  } catch {
    sharePayload = null;
  }

  if (!shareResp.ok) {
    const reason =
      (sharePayload && sharePayload.error) ||
      `Failed to create share link (HTTP ${shareResp.status})`;
    const err = new Error(reason);
    err.statusCode = shareResp.status;
    throw err;
  }

  if (!sharePayload || typeof sharePayload.sharePath !== 'string') {
    throw new Error('Server returned an invalid share link response.');
  }

  let infoPayload = null;
  try {
    const infoHeaders = { Accept: 'application/json' };
    if (pin) {
      infoHeaders['X-AirBridge-Pin'] = pin;
    }
    const infoResp = await fetchImpl(`${baseUrl}/api/info`, {
      method: 'GET',
      headers: infoHeaders,
    });
    if (infoResp.ok) {
      infoPayload = await infoResp.json();
    }
  } catch {
    infoPayload = null;
  }

  const lanOrigin = selectLanOrigin(infoPayload, baseUrl);
  const sharePath = sharePayload.sharePath.startsWith('/')
    ? sharePayload.sharePath
    : `/${sharePayload.sharePath}`;

  return {
    url: `${lanOrigin}${sharePath}`,
    id: sharePayload.id,
    expiresAt: sharePayload.expiresAt,
    requirePin: Boolean(sharePayload.requirePin),
    pin: sharePayload.pin || null,
    sharePath,
  };
}

module.exports = {
  DEFAULT_SERVER_QR_PATH,
  resolveQrCodeTerminal,
  renderQrCode,
  parseQrExpireDuration,
  isLoopbackUrl,
  selectLanOrigin,
  extractSharePathsFromUpload,
  createShareLinkForUpload,
};
