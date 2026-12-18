const crypto = require('crypto');
const { verifyPinTimingSafe } = require('./session');
const { getNormalizedRemoteAddress } = require('./networkOrigin');

// Dedicated per-boot secret strictly isolated from SESSION_SECRET so share
// tokens and PIN access grants can never be verified as office_user sessions.
const SHARE_LINK_SECRET = crypto.randomBytes(32).toString('hex');

const EXPIRY_PRESETS_MS = Object.freeze({
  '15m': 15 * 60 * 1000,
  '1h': 60 * 60 * 1000,
  '24h': 24 * 60 * 60 * 1000,
});

const DEFAULT_EXPIRY_KEY = '1h';
const MIN_EXPIRY_MS = 60 * 1000;
const MAX_EXPIRY_MS = 24 * 60 * 60 * 1000;
const SHARE_DOWNLOAD_LEASE_TTL_MS = 5 * 60 * 1000;
const SHARE_PIN_GRANT_TTL_MS = 15 * 60 * 1000;
const SHARE_APPROVAL_GRANT_TTL_MS = 5 * 60 * 1000;
const PENDING_REQUEST_TTL_MS = 2 * 60 * 1000;
const MAX_PENDING_REQUESTS_PER_LINK = 50;
const MAX_ACTIVE_LINKS = 2000;

/** @type {Map<string, object>} */
const shareLinksById = new Map();

/** @type {Map<string, { expiresAt: number, ranges: Array<[number, number]> }>} */
const activeShareDownloadGrants = new Map();

function prunePendingRequestsForLink(link, now = Date.now()) {
  if (!link || !(link.pendingRequests instanceof Map)) return;
  for (const [reqId, reqRec] of link.pendingRequests.entries()) {
    if (reqRec.status === 'pending' && reqRec.expiresAt <= now) {
      reqRec.status = 'expired';
      reqRec.decidedAt = now;
    }
    const staleAfter = (reqRec.decidedAt || reqRec.expiresAt || reqRec.createdAt) + PENDING_REQUEST_TTL_MS;
    if (reqRec.status !== 'pending' && staleAfter <= now) {
      link.pendingRequests.delete(reqId);
    }
  }
}

// Periodic cleanup of expired download leases and pending approval requests
setInterval(() => {
  const now = Date.now();
  for (const [key, grant] of activeShareDownloadGrants.entries()) {
    if (grant.expiresAt <= now) {
      activeShareDownloadGrants.delete(key);
    }
  }
  for (const link of shareLinksById.values()) {
    prunePendingRequestsForLink(link, now);
  }
}, 30 * 1000).unref?.();

function normalizeCanonicalRelPath(relPath) {
  if (typeof relPath !== 'string') return '';
  const normalized = relPath.replaceAll('\\', '/');
  let start = 0;
  let end = normalized.length;
  while (start < end && normalized[start] === '/') start++;
  while (end > start && normalized[end - 1] === '/') end--;
  return normalized.slice(start, end);
}

function resolveExpiryDuration(expiresIn) {
  if (typeof expiresIn === 'string') {
    const key = expiresIn.trim().toLowerCase();
    if (Object.prototype.hasOwnProperty.call(EXPIRY_PRESETS_MS, key)) {
      return { key, ms: EXPIRY_PRESETS_MS[key] };
    }
  }
  if (typeof expiresIn === 'number' && Number.isFinite(expiresIn)) {
    const clamped = Math.max(MIN_EXPIRY_MS, Math.min(MAX_EXPIRY_MS, Math.floor(expiresIn)));
    const matchedKey = Object.entries(EXPIRY_PRESETS_MS).find(([, ms]) => ms === clamped)?.[0] || 'custom';
    return { key: matchedKey, ms: clamped };
  }
  return { key: DEFAULT_EXPIRY_KEY, ms: EXPIRY_PRESETS_MS[DEFAULT_EXPIRY_KEY] };
}

function generateSharePin() {
  return String(crypto.randomInt(1000, 10000));
}

function signLinkId(id) {
  return crypto
    .createHmac('sha256', SHARE_LINK_SECRET)
    .update(`share_link:${id}`)
    .digest('base64url')
    .slice(0, 16);
}

function verifyLinkSignature(id, sig) {
  if (typeof id !== 'string' || typeof sig !== 'string' || !id || !sig) return false;
  const expected = signLinkId(id);
  const sigBuf = Buffer.from(sig, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  return sigBuf.length === expectedBuf.length && crypto.timingSafeEqual(sigBuf, expectedBuf);
}

function pruneStaleLinks(now = Date.now()) {
  if (shareLinksById.size < MAX_ACTIVE_LINKS) return;
  for (const [id, rec] of shareLinksById.entries()) {
    if (rec.revoked || rec.expiresAt <= now) {
      shareLinksById.delete(id);
    }
  }
  while (shareLinksById.size >= MAX_ACTIVE_LINKS) {
    const oldest = shareLinksById.keys().next().value;
    if (!oldest) break;
    shareLinksById.delete(oldest);
  }
}

function createShareLink({
  mode = 'send',
  relPath,
  items = null,
  isDirectory = false,
  name,
  size = 0,
  fileCount = null,
  expiresIn = DEFAULT_EXPIRY_KEY,
  requirePin = false,
  pin = null,
  singleUse = false,
  autoAccept = true,
  createdBy = null,
}) {
  const normalizedMode = mode === 'receive' ? 'receive' : 'send';
  let normalizedItems = [];

  if (normalizedMode === 'send') {
    if (Array.isArray(items) && items.length > 0) {
      const seen = new Set();
      for (const rawItem of items) {
        const canonical = normalizeCanonicalRelPath(rawItem && rawItem.relPath);
        if (!canonical || seen.has(canonical)) continue;
        seen.add(canonical);
        const itemIsDir = Boolean(rawItem.isDirectory);
        normalizedItems.push({
          relPath: canonical,
          name: (rawItem.name && String(rawItem.name)) || canonical.split('/').pop() || canonical,
          isDirectory: itemIsDir,
          size: Number(rawItem.size) || 0,
          fileCount: itemIsDir ? (Number.isFinite(rawItem.fileCount) ? Number(rawItem.fileCount) : 0) : null,
        });
      }
      if (normalizedItems.length === 0) {
        throw new Error('Invalid share target path');
      }
    } else {
      const canonicalRelPath = normalizeCanonicalRelPath(relPath);
      if (!canonicalRelPath) {
        throw new Error('Invalid share target path');
      }
      normalizedItems = [
        {
          relPath: canonicalRelPath,
          name: name || canonicalRelPath.split('/').pop() || canonicalRelPath,
          isDirectory: Boolean(isDirectory),
          size: Number(size) || 0,
          fileCount: Boolean(isDirectory) ? (Number.isFinite(fileCount) ? Number(fileCount) : 0) : null,
        },
      ];
    }
  }

  const now = Date.now();
  pruneStaleLinks(now);

  const { key: expiresInKey, ms: ttlMs } = resolveExpiryDuration(expiresIn);

  let resolvedPin = null;
  if (requirePin) {
    if (typeof pin === 'string' && /^\d{4}$/.test(pin.trim())) {
      resolvedPin = pin.trim();
    } else {
      resolvedPin = generateSharePin();
    }
  }

  const id = crypto.randomBytes(6).toString('base64url');
  const sig = signLinkId(id);
  const token = `${id}.${sig}`;

  const isBundle = normalizedMode === 'send' && normalizedItems.length > 1;
  const primaryItem = normalizedItems[0] || null;
  const totalSize = normalizedMode === 'send'
    ? normalizedItems.reduce((sum, item) => sum + (Number(item.size) || 0), 0)
    : 0;
  const resolvedFileCount = normalizedMode === 'receive'
    ? null
    : isBundle
      ? normalizedItems.reduce((sum, item) => sum + (item.isDirectory ? (Number(item.fileCount) || 0) : 1), 0)
      : (primaryItem && primaryItem.isDirectory ? (Number.isFinite(primaryItem.fileCount) ? Number(primaryItem.fileCount) : 0) : null);

  const resolvedName = normalizedMode === 'receive'
    ? (name || 'Guest Dropbox')
    : (name || (isBundle ? `${normalizedItems.length} selected files` : primaryItem.name));

  const record = {
    id,
    token,
    mode: normalizedMode,
    relPath: primaryItem ? primaryItem.relPath : '',
    items: normalizedItems,
    isBundle,
    dropFolder: normalizedMode === 'receive' ? `Guest_Drop_${id}` : null,
    name: resolvedName,
    isDirectory: normalizedMode === 'send' && !isBundle && Boolean(primaryItem && primaryItem.isDirectory),
    size: totalSize,
    fileCount: resolvedFileCount,
    createdAt: now,
    expiresAt: now + ttlMs,
    expiresIn: expiresInKey,
    requirePin: Boolean(resolvedPin),
    pin: resolvedPin,
    singleUse: Boolean(singleUse),
    autoAccept: autoAccept === undefined ? true : Boolean(autoAccept),
    downloadCount: 0,
    uploadCount: 0,
    uploadedNames: new Set(),
    pendingRequests: new Map(),
    revoked: false,
    revokedReason: null,
    createdBy: {
      isHost: Boolean(createdBy && createdBy.isHost),
      deviceId: createdBy && createdBy.deviceId ? String(createdBy.deviceId) : null,
      ip: createdBy && createdBy.ip ? String(createdBy.ip) : null,
    },
  };

  shareLinksById.set(id, record);
  return record;
}

function getShareLinkById(id) {
  if (typeof id !== 'string' || !id) return null;
  return shareLinksById.get(id) || null;
}

/**
 * Cryptographically verifies a share link token and evaluates its status.
 * Returns { ok: true, link } or { ok: false, status: 'not_found'|'revoked'|'expired'|'exhausted', httpStatus, error }.
 */
function resolveShareToken(token, { allowExhaustedWithLease = false, req = null } = {}) {
  if (typeof token !== 'string' || !token) {
    return { ok: false, status: 'not_found', httpStatus: 404, error: 'Share link not found' };
  }
  const parts = token.split('.');
  if (parts.length !== 2) {
    return { ok: false, status: 'not_found', httpStatus: 404, error: 'Share link not found' };
  }
  const [id, sig] = parts;
  if (!verifyLinkSignature(id, sig)) {
    return { ok: false, status: 'not_found', httpStatus: 404, error: 'Share link not found' };
  }

  const link = shareLinksById.get(id);
  if (!link) {
    return { ok: false, status: 'not_found', httpStatus: 404, error: 'Share link not found' };
  }

  if (link.revoked) {
    const isUnavailable = link.revokedReason === 'target_removed';
    return {
      ok: false,
      status: isUnavailable ? 'unavailable' : 'revoked',
      httpStatus: 410,
      error: isUnavailable ? 'The shared item is no longer available' : 'This share link has been revoked',
    };
  }

  if (Date.now() > link.expiresAt) {
    return { ok: false, status: 'expired', httpStatus: 410, error: 'This share link has expired' };
  }

  if (link.mode === 'receive') {
    if (link.singleUse && link.uploadCount >= 1) {
      return {
        ok: false,
        status: 'exhausted',
        httpStatus: 410,
        error: 'This single-use receive link has already been used',
      };
    }
  } else if (link.singleUse && link.downloadCount >= 1) {
    if (allowExhaustedWithLease && req && hasActiveShareDownloadLease(req, link.id)) {
      return { ok: true, link };
    }
    return {
      ok: false,
      status: 'exhausted',
      httpStatus: 410,
      error: 'This single-use share link has already been downloaded',
    };
  }

  return { ok: true, link };
}

function verifyShareLinkPin(link, candidatePin) {
  if (!link || !link.requirePin || !link.pin) return true;
  return verifyPinTimingSafe(candidatePin, link.pin);
}

function normalizeIpForGrant(ip) {
  if (!ip) return '';
  return String(ip).trim().toLowerCase().replace(/^::ffff:/, '');
}

/**
 * Issues a short-lived signed PIN verification token scoped strictly to one share link and client IP.
 * Never mints an office_user session.
 */
function issueSharePinAccessToken(link, clientIp) {
  const now = Date.now();
  const payload = {
    sub: 'share_pin_grant',
    linkId: link.id,
    ip: normalizeIpForGrant(clientIp) || null,
    iat: now,
    exp: Math.min(link.expiresAt, now + SHARE_PIN_GRANT_TTL_MS),
  };
  const raw = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto
    .createHmac('sha256', SHARE_LINK_SECRET)
    .update(`share_pin_grant:${raw}`)
    .digest('base64url');
  return `${raw}.${sig}`;
}

function verifySharePinAccessToken(accessToken, expectedLinkId, clientIp) {
  if (typeof accessToken !== 'string' || !accessToken || !expectedLinkId) return false;
  try {
    const parts = accessToken.split('.');
    if (parts.length !== 2) return false;
    const [raw, sig] = parts;
    if (!raw || !sig) return false;

    const expectedSig = crypto
      .createHmac('sha256', SHARE_LINK_SECRET)
      .update(`share_pin_grant:${raw}`)
      .digest('base64url');
    const sigBuf = Buffer.from(sig, 'utf8');
    const expectedBuf = Buffer.from(expectedSig, 'utf8');
    if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
      return false;
    }

    const payload = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (!payload || payload.sub !== 'share_pin_grant') return false;
    if (payload.linkId !== expectedLinkId) return false;
    if (typeof payload.exp !== 'number' || Date.now() > payload.exp) return false;
    if (payload.ip && clientIp && normalizeIpForGrant(payload.ip) !== normalizeIpForGrant(clientIp)) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function getShareDownloadLeaseKey(req, linkId) {
  const ip = getNormalizedRemoteAddress(req) || 'anon';
  return `${ip}|${linkId}`;
}

function hasActiveShareDownloadLease(req, linkId) {
  const key = getShareDownloadLeaseKey(req, linkId);
  const grant = activeShareDownloadGrants.get(key);
  return Boolean(grant && grant.expiresAt > Date.now());
}

/**
 * Single-use download quota consumer matching consumeTargetedDownload in server/routes/files.js.
 * Groups parallel non-overlapping HTTP Range requests from the same client into 1 logical download lease.
 */
function consumeShareDownload(req, link, range = null) {
  if (!link) return false;
  if (req && req.method === 'HEAD') return true;
  if (!link.singleUse) {
    link.downloadCount = (link.downloadCount || 0) + 1;
    return true;
  }

  const leaseKey = getShareDownloadLeaseKey(req, link.id);
  const grant = activeShareDownloadGrants.get(leaseKey);

  if (
    range &&
    grant &&
    grant.expiresAt > Date.now() &&
    !grant.ranges.some(([start, end]) => range.start <= end && range.end >= start)
  ) {
    grant.ranges.push([range.start, range.end]);
    grant.expiresAt = Date.now() + SHARE_DOWNLOAD_LEASE_TTL_MS;
    return true;
  }

  if (link.downloadCount >= 1) {
    return false;
  }

  link.downloadCount = (link.downloadCount || 0) + 1;
  if (range) {
    activeShareDownloadGrants.set(leaseKey, {
      expiresAt: Date.now() + SHARE_DOWNLOAD_LEASE_TTL_MS,
      ranges: [[range.start, range.end]],
    });
  }
  return true;
}

function consumeShareUpload(link) {
  if (!link) return false;
  if (link.singleUse && link.uploadCount >= 1) {
    return false;
  }
  link.uploadCount = (link.uploadCount || 0) + 1;
  return true;
}

/**
 * Issues a short-lived signed host-approval token scoped strictly to one share link,
 * request, client IP, action, and optional bundle item index.
 * Never mints an office_user session.
 */
function issueShareApprovalToken(link, request) {
  const now = Date.now();
  const payload = {
    sub: 'share_approval_grant',
    linkId: link.id,
    requestId: request.id,
    ip: normalizeIpForGrant(request.clientIp) || null,
    action: request.action === 'upload' ? 'upload' : 'download',
    itemIndex: Number.isInteger(request.itemIndex) ? request.itemIndex : null,
    iat: now,
    exp: Math.min(link.expiresAt, now + SHARE_APPROVAL_GRANT_TTL_MS),
  };
  const raw = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto
    .createHmac('sha256', SHARE_LINK_SECRET)
    .update(`share_approval_grant:${raw}`)
    .digest('base64url');
  return `${raw}.${sig}`;
}

function verifyShareApprovalToken(approvalToken, expectedLinkId, clientIp, expectedAction, expectedItemIndex = null) {
  if (typeof approvalToken !== 'string' || !approvalToken || !expectedLinkId) return false;
  try {
    const parts = approvalToken.split('.');
    if (parts.length !== 2) return false;
    const [raw, sig] = parts;
    if (!raw || !sig) return false;

    const expectedSig = crypto
      .createHmac('sha256', SHARE_LINK_SECRET)
      .update(`share_approval_grant:${raw}`)
      .digest('base64url');
    const sigBuf = Buffer.from(sig, 'utf8');
    const expectedBuf = Buffer.from(expectedSig, 'utf8');
    if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
      return false;
    }

    const payload = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (!payload || payload.sub !== 'share_approval_grant') return false;
    if (payload.linkId !== expectedLinkId) return false;
    if (typeof payload.exp !== 'number' || Date.now() > payload.exp) return false;
    if (payload.ip && clientIp && normalizeIpForGrant(payload.ip) !== normalizeIpForGrant(clientIp)) {
      return false;
    }
    if (expectedAction && payload.action !== expectedAction) return false;
    const normExpectedIdx = Number.isInteger(expectedItemIndex) ? expectedItemIndex : null;
    const normPayloadIdx = Number.isInteger(payload.itemIndex) ? payload.itemIndex : null;
    if (normPayloadIdx !== normExpectedIdx) return false;
    return true;
  } catch {
    return false;
  }
}

function serializeAccessRequestForOwner(reqRec) {
  return {
    id: reqRec.id,
    deviceLabel: reqRec.deviceLabel,
    action: reqRec.action,
    itemIndex: reqRec.itemIndex,
    summary: reqRec.summary,
    status: reqRec.status,
    createdAt: reqRec.createdAt,
    expiresAt: reqRec.expiresAt,
  };
}

function createShareAccessRequest(link, { clientIp = '', deviceLabel = 'Guest Device', action = 'download', itemIndex = null, summary = '' } = {}) {
  const now = Date.now();
  prunePendingRequestsForLink(link, now);

  const normalizedAction = action === 'upload' ? 'upload' : 'download';
  const normalizedItemIndex = Number.isInteger(itemIndex) ? itemIndex : null;
  const reqId = crypto.randomBytes(8).toString('base64url');
  const reqRecord = {
    id: reqId,
    linkId: link.id,
    clientIp: normalizeIpForGrant(clientIp),
    deviceLabel: String(deviceLabel || 'Guest Device').trim().slice(0, 80) || 'Guest Device',
    action: normalizedAction,
    itemIndex: normalizedItemIndex,
    summary: String(summary || '').trim().slice(0, 140),
    status: link.autoAccept ? 'approved' : 'pending',
    createdAt: now,
    expiresAt: now + PENDING_REQUEST_TTL_MS,
    decidedAt: link.autoAccept ? now : null,
    approvalToken: null,
  };

  if (link.autoAccept) {
    reqRecord.approvalToken = issueShareApprovalToken(link, reqRecord);
    return {
      ok: true,
      request: {
        requestId: reqRecord.id,
        status: 'approved',
        approvalToken: reqRecord.approvalToken,
        expiresAt: reqRecord.expiresAt,
      },
    };
  }

  let activePendingCount = 0;
  for (const existing of link.pendingRequests.values()) {
    if (existing.status === 'pending' && existing.expiresAt > now) {
      activePendingCount++;
    }
  }
  if (activePendingCount >= MAX_PENDING_REQUESTS_PER_LINK) {
    return {
      ok: false,
      status: 429,
      error: 'Too many pending approval requests for this share link',
    };
  }

  while (link.pendingRequests.size >= MAX_PENDING_REQUESTS_PER_LINK) {
    const oldestKey = link.pendingRequests.keys().next().value;
    if (!oldestKey) break;
    link.pendingRequests.delete(oldestKey);
  }

  link.pendingRequests.set(reqId, reqRecord);
  return {
    ok: true,
    request: {
      requestId: reqRecord.id,
      status: 'pending',
      expiresAt: reqRecord.expiresAt,
    },
  };
}

function getShareAccessRequestStatus(link, requestId, clientIp = '') {
  if (!link || typeof requestId !== 'string' || !requestId) {
    return { ok: false, status: 404, error: 'Access request not found' };
  }
  const now = Date.now();
  prunePendingRequestsForLink(link, now);

  const reqRec = link.pendingRequests.get(requestId);
  if (!reqRec) {
    return { ok: false, status: 404, error: 'Access request not found' };
  }

  const normalizedIp = normalizeIpForGrant(clientIp);
  if (reqRec.clientIp && normalizedIp && reqRec.clientIp !== normalizedIp) {
    return { ok: false, status: 404, error: 'Access request not found' };
  }

  if (reqRec.status === 'pending' && reqRec.expiresAt <= now) {
    reqRec.status = 'expired';
    reqRec.decidedAt = now;
  }

  const response = {
    requestId: reqRec.id,
    status: reqRec.status,
    expiresAt: reqRec.expiresAt,
  };
  if (reqRec.status === 'approved' && reqRec.approvalToken) {
    response.approvalToken = reqRec.approvalToken;
  }
  return { ok: true, request: response };
}

function decideShareAccessRequest(linkId, requestId, decision, { isHost = false, deviceId = null } = {}) {
  const link = getShareLinkById(linkId);
  if (!link) {
    return { ok: false, status: 404, error: 'Share link not found' };
  }
  if (!isHost && (!deviceId || link.createdBy.deviceId !== deviceId)) {
    return { ok: false, status: 403, error: 'Only the host or link creator can manage requests for this share link' };
  }
  if (link.revoked || Date.now() > link.expiresAt) {
    return { ok: false, status: 410, error: 'This share link is no longer active' };
  }

  const now = Date.now();
  prunePendingRequestsForLink(link, now);

  const reqRec = link.pendingRequests.get(requestId);
  if (!reqRec) {
    return { ok: false, status: 404, error: 'Access request not found' };
  }
  if (reqRec.status === 'expired' || (reqRec.status === 'pending' && reqRec.expiresAt <= now)) {
    reqRec.status = 'expired';
    reqRec.decidedAt = now;
    return { ok: false, status: 410, error: 'Access request has expired' };
  }

  const normalizedDecision = String(decision || '').trim().toLowerCase();
  if (normalizedDecision === 'accept' || normalizedDecision === 'approve') {
    reqRec.status = 'approved';
    reqRec.decidedAt = now;
    reqRec.approvalToken = issueShareApprovalToken(link, reqRec);
  } else if (normalizedDecision === 'decline' || normalizedDecision === 'reject') {
    reqRec.status = 'declined';
    reqRec.decidedAt = now;
    reqRec.approvalToken = null;
  } else {
    return { ok: false, status: 400, error: 'Decision must be accept or decline' };
  }

  return {
    ok: true,
    request: serializeAccessRequestForOwner(reqRec),
    link,
  };
}

function updateShareLink(id, updates = {}, { isHost = false, deviceId = null } = {}) {
  const link = getShareLinkById(id);
  if (!link) {
    return { ok: false, status: 404, error: 'Share link not found' };
  }
  if (!isHost && (!deviceId || link.createdBy.deviceId !== deviceId)) {
    return { ok: false, status: 403, error: 'Only the host or link creator can update this share link' };
  }
  if (link.revoked) {
    return { ok: false, status: 410, error: 'This share link has been revoked' };
  }
  const now = Date.now();
  if (now > link.expiresAt) {
    return { ok: false, status: 410, error: 'This share link has expired' };
  }

  if (updates.expiresIn !== undefined) {
    const { key: expiresInKey, ms: ttlMs } = resolveExpiryDuration(updates.expiresIn);
    link.expiresIn = expiresInKey;
    link.expiresAt = now + ttlMs;
  }

  if (updates.requirePin !== undefined) {
    const nextRequirePin = Boolean(updates.requirePin);
    if (nextRequirePin) {
      const customPin = typeof updates.pin === 'string' ? updates.pin.trim() : null;
      if (customPin && !/^\d{4}$/.test(customPin)) {
        return { ok: false, status: 400, error: 'PIN must be exactly 4 digits' };
      }
      if (customPin) {
        link.pin = customPin;
      } else if (updates.regeneratePin || !link.pin) {
        link.pin = generateSharePin();
      }
      link.requirePin = true;
    } else {
      link.requirePin = false;
      link.pin = null;
    }
  } else if (updates.regeneratePin && link.requirePin) {
    link.pin = generateSharePin();
  }

  if (updates.singleUse !== undefined) {
    link.singleUse = Boolean(updates.singleUse);
  }

  if (updates.autoAccept !== undefined) {
    const nextAutoAccept = Boolean(updates.autoAccept);
    link.autoAccept = nextAutoAccept;
    if (nextAutoAccept) {
      prunePendingRequestsForLink(link, now);
      for (const reqRec of link.pendingRequests.values()) {
        if (reqRec.status === 'pending' && reqRec.expiresAt > now) {
          reqRec.status = 'approved';
          reqRec.decidedAt = now;
          reqRec.approvalToken = issueShareApprovalToken(link, reqRec);
        }
      }
    }
  }

  return { ok: true, link };
}

function clearLeasesForLink(linkId) {
  const suffix = `|${linkId}`;
  for (const key of activeShareDownloadGrants.keys()) {
    if (key.endsWith(suffix)) {
      activeShareDownloadGrants.delete(key);
    }
  }
}

function revokeShareLink(id, { isHost = false, deviceId = null, reason = 'revoked' } = {}) {
  const link = getShareLinkById(id);
  if (!link) {
    return { ok: false, status: 404, error: 'Share link not found' };
  }
  if (!isHost) {
    if (!deviceId || link.createdBy.deviceId !== deviceId) {
      return { ok: false, status: 403, error: 'Only the host or link creator can revoke this share link' };
    }
  }
  link.revoked = true;
  link.revokedReason = reason;
  clearLeasesForLink(link.id);
  return { ok: true, link };
}

function invalidateShareLinksForPath(relPath) {
  const target = normalizeCanonicalRelPath(relPath);
  if (!target) return 0;
  let invalidated = 0;
  for (const link of shareLinksById.values()) {
    if (link.revoked || link.mode === 'receive') continue;
    const matchesItem = Array.isArray(link.items) && link.items.length > 0
      ? link.items.some((item) => item.relPath === target || item.relPath.startsWith(`${target}/`))
      : (link.relPath === target || link.relPath.startsWith(`${target}/`));
    if (matchesItem) {
      link.revoked = true;
      link.revokedReason = 'target_removed';
      clearLeasesForLink(link.id);
      invalidated++;
    }
  }
  return invalidated;
}

function listShareLinks({ relPath = null, mode = null, isHost = false, deviceId = null } = {}) {
  const now = Date.now();
  const filterPath = relPath ? normalizeCanonicalRelPath(relPath) : null;
  const filterMode = mode === 'send' || mode === 'receive' ? mode : null;
  const results = [];

  for (const link of shareLinksById.values()) {
    if (link.revoked) continue;
    if (link.expiresAt <= now) continue;
    if (link.mode === 'receive') {
      if (link.singleUse && link.uploadCount >= 1) continue;
    } else if (link.singleUse && link.downloadCount >= 1) {
      continue;
    }
    if (filterMode && link.mode !== filterMode) continue;
    if (filterPath && (link.isBundle || link.mode === 'receive' || link.relPath !== filterPath)) continue;
    if (!isHost && (!deviceId || link.createdBy.deviceId !== deviceId)) continue;
    results.push(serializeShareLinkForOwner(link));
  }

  results.sort((a, b) => b.createdAt - a.createdAt);
  return results;
}

function serializeShareLinkForOwner(link) {
  const now = Date.now();
  prunePendingRequestsForLink(link, now);
  const activePending = [];
  if (link.pendingRequests instanceof Map) {
    for (const reqRec of link.pendingRequests.values()) {
      if (reqRec.status === 'pending' && reqRec.expiresAt > now) {
        activePending.push(serializeAccessRequestForOwner(reqRec));
      }
    }
  }
  activePending.sort((a, b) => a.createdAt - b.createdAt);

  return {
    id: link.id,
    token: link.token,
    sharePath: `/s/${link.token}`,
    mode: link.mode || 'send',
    path: link.relPath,
    items: Array.isArray(link.items) ? link.items.map((item, index) => ({
      index,
      relPath: item.relPath,
      name: item.name,
      isDirectory: item.isDirectory,
      size: item.size,
      fileCount: item.fileCount,
    })) : [],
    isBundle: Boolean(link.isBundle),
    dropFolder: link.dropFolder || null,
    name: link.name,
    isDirectory: link.isDirectory,
    size: link.size,
    fileCount: link.fileCount,
    createdAt: link.createdAt,
    expiresAt: link.expiresAt,
    expiresIn: link.expiresIn,
    requirePin: link.requirePin,
    pin: link.pin,
    singleUse: link.singleUse,
    autoAccept: Boolean(link.autoAccept),
    downloadCount: link.downloadCount,
    uploadCount: link.uploadCount || 0,
    pendingRequests: activePending,
    revoked: link.revoked,
  };
}

function clearShareLinks() {
  shareLinksById.clear();
  activeShareDownloadGrants.clear();
}

module.exports = {
  EXPIRY_PRESETS_MS,
  PENDING_REQUEST_TTL_MS,
  MAX_PENDING_REQUESTS_PER_LINK,
  normalizeCanonicalRelPath,
  createShareLink,
  getShareLinkById,
  resolveShareToken,
  verifyShareLinkPin,
  issueSharePinAccessToken,
  verifySharePinAccessToken,
  issueShareApprovalToken,
  verifyShareApprovalToken,
  createShareAccessRequest,
  getShareAccessRequestStatus,
  decideShareAccessRequest,
  updateShareLink,
  hasActiveShareDownloadLease,
  consumeShareDownload,
  consumeShareUpload,
  revokeShareLink,
  invalidateShareLinksForPath,
  listShareLinks,
  serializeShareLinkForOwner,
  clearShareLinks,
};
