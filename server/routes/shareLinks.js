const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const rateLimit = require('express-rate-limit');
const {
  isSafeVaultPath,
  isSafeVaultPathAsync,
  canonicalizeVaultPathAsync,
  resolveUploadTarget,
  getCachedUploadPaths,
  hasHiddenPathSegment,
} = require('../lib/uploadPaths');
const { collectArchiveEntriesAsync } = require('../lib/fastZip');
const {
  isHostRequest,
  getNormalizedRemoteAddress,
  getClientDeviceId,
  isClientPermittedForFile,
  getPinLockoutInfo,
  recordFailedPinAttempt,
  resetPinAttempts,
  getCookie,
  recordSecurityEvent,
} = require('../middleware/auth');
const {
  normalizeCanonicalRelPath,
  createShareLink,
  getShareLinkById,
  resolveShareToken,
  verifyShareLinkPin,
  issueSharePinAccessToken,
  verifySharePinAccessToken,
  verifyShareApprovalToken,
  createShareAccessRequest,
  getShareAccessRequestStatus,
  decideShareAccessRequest,
  updateShareLink,
  consumeShareDownload,
  consumeShareUpload,
  revokeShareLink,
  listShareLinks,
  serializeShareLinkForOwner,
} = require('../security/shareLinks');

const MAX_BUNDLE_ITEMS = 500;
const shareUploadContextMap = new WeakMap();
const shareUploadFileTargetMap = new WeakMap();

function formatBytesCompact(bytes) {
  const num = Number(bytes) || 0;
  if (num < 1024) return `${num} B`;
  if (num < 1024 * 1024) return `${(num / 1024).toFixed(1)} KB`;
  if (num < 1024 * 1024 * 1024) return `${(num / (1024 * 1024)).toFixed(1)} MB`;
  return `${(num / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function parseDeviceLabelFromUserAgent(uaHeader) {
  const ua = typeof uaHeader === 'string' ? uaHeader : '';
  if (!ua) return 'Guest Device';

  let osLabel = 'Device';
  if (ua.includes('iPhone')) osLabel = 'iPhone';
  else if (ua.includes('iPad')) osLabel = 'iPad';
  else if (ua.includes('Android')) osLabel = 'Android';
  else if (ua.includes('Macintosh') || ua.includes('Mac OS X')) osLabel = 'Mac';
  else if (ua.includes('Windows')) osLabel = 'Windows';
  else if (ua.includes('Linux')) osLabel = 'Linux';

  let browserLabel = 'Browser';
  if (ua.includes('Edg/')) browserLabel = 'Edge';
  else if (ua.includes('Firefox/')) browserLabel = 'Firefox';
  else if (ua.includes('Chrome/') || ua.includes('CriOS/')) browserLabel = 'Chrome';
  else if (ua.includes('Safari/')) browserLabel = 'Safari';

  return `${osLabel} · ${browserLabel}`;
}

async function computeDirectoryStats(dirPath, rootDir) {
  let totalSize = 0;
  let fileCount = 0;
  const stack = [dirPath];

  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = await fs.promises.readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === 'Thumbs.db' || entry.name.endsWith('.part')) {
        continue;
      }
      const fullPath = path.join(current, entry.name);
      if (!(await isSafeVaultPathAsync(rootDir, fullPath))) continue;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile()) {
        try {
          const st = await fs.promises.stat(fullPath);
          totalSize += st.size;
          fileCount += 1;
        } catch {
          // Ignore unreadable entry
        }
      }
    }
  }

  return { totalSize, fileCount };
}

async function resolveVaultTarget(uploadsDir, rawRelPath) {
  const ROOT = path.resolve(uploadsDir);
  if (typeof rawRelPath !== 'string' || !rawRelPath.trim()) {
    return { ok: false, status: 400, error: 'Target path is required' };
  }
  const normalizedInput = rawRelPath.replace(/\\/g, '/').trim();
  if (normalizedInput.includes('\0') || normalizedInput.startsWith('/') || /(^|\/)\.\.(\/|$)/.test(normalizedInput)) {
    return { ok: false, status: 403, error: 'Invalid path' };
  }
  if (hasHiddenPathSegment(normalizedInput)) {
    return { ok: false, status: 403, error: 'Forbidden' };
  }
  const cleanRel = normalizeCanonicalRelPath(path.posix.normalize(normalizedInput));
  if (!cleanRel || cleanRel === '.' || cleanRel.startsWith('..')) {
    return { ok: false, status: 403, error: 'Invalid path' };
  }
  if (hasHiddenPathSegment(cleanRel)) {
    return { ok: false, status: 403, error: 'Forbidden' };
  }
  const fullPath = path.resolve(ROOT, cleanRel);
  const rel = path.relative(ROOT, fullPath);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || fullPath === ROOT || !fullPath.startsWith(ROOT + path.sep)) {
    return { ok: false, status: 403, error: 'Access denied: Invalid path' };
  }
  if (!(await isSafeVaultPathAsync(ROOT, fullPath))) {
    return { ok: false, status: 403, error: 'Forbidden: symbolic links are not allowed', symlinkBlocked: true };
  }
  const canonical = await canonicalizeVaultPathAsync(ROOT, fullPath);
  if (!canonical.ok) {
    return {
      ok: false,
      status: 403,
      error: canonical.symlinkBlocked ? 'Forbidden: symbolic links are not allowed' : 'Access denied: Invalid path',
      symlinkBlocked: Boolean(canonical.symlinkBlocked),
    };
  }
  const canonicalRel = canonical.relFromUploads || rel.replace(/\\/g, '/');
  if (hasHiddenPathSegment(canonicalRel)) {
    return { ok: false, status: 403, error: 'Forbidden' };
  }
  return {
    ok: true,
    ROOT,
    fullPath: canonical.canonicalFullPath || fullPath,
    relPath: canonicalRel,
  };
}

function extractSharePinAccess(req, linkId) {
  if (req.query && typeof req.query.access === 'string' && req.query.access.trim()) {
    return req.query.access.trim();
  }
  if (req.headers && typeof req.headers['x-airbridge-share-access'] === 'string' && req.headers['x-airbridge-share-access'].trim()) {
    return req.headers['x-airbridge-share-access'].trim();
  }
  const cookieName = `airbridge_share_${linkId}`;
  const cookieVal = getCookie(req.headers?.cookie, cookieName);
  return cookieVal || '';
}

function extractShareApproval(req) {
  if (req.query && typeof req.query.approval === 'string' && req.query.approval.trim()) {
    return req.query.approval.trim();
  }
  if (req.headers && typeof req.headers['x-airbridge-share-approval'] === 'string' && req.headers['x-airbridge-share-approval'].trim()) {
    return req.headers['x-airbridge-share-approval'].trim();
  }
  return '';
}

function createShareLinksManagementRouter({ UPLOADS_DIR, stateStore }) {
  const router = express.Router();

  // Create a new scoped share link (send single, send bundle, or receive dropbox; requires office auth)
  router.post('/', async (req, res) => {
    const body = req.body || {};
    const mode = body.mode === 'receive' ? 'receive' : 'send';

    const requirePin = Boolean(body.requirePin);
    const customPin = typeof body.pin === 'string' ? body.pin.trim() : null;
    if (requirePin && customPin && !/^\d{4}$/.test(customPin)) {
      return res.status(400).json({ error: 'PIN must be exactly 4 digits' });
    }

    const isSimulatedPeer = Boolean(req.headers && req.headers['x-airbridge-simulated-peer']);
    const isHost = isHostRequest(req) && !isSimulatedPeer;
    const autoAccept = body.autoAccept === undefined ? true : Boolean(body.autoAccept);

    if (mode === 'receive') {
      const link = createShareLink({
        mode: 'receive',
        name: typeof body.name === 'string' && body.name.trim() ? body.name.trim().slice(0, 80) : 'Guest Dropbox',
        expiresIn: body.expiresIn,
        requirePin,
        pin: customPin,
        singleUse: Boolean(body.singleUse),
        autoAccept,
        createdBy: {
          isHost,
          deviceId: getClientDeviceId(req),
          ip: getNormalizedRemoteAddress(req),
        },
      });

      recordSecurityEvent('share_link_created', {
        ip: getNormalizedRemoteAddress(req),
        detail: `Created Receive-via-Link dropbox (${link.dropFolder})`,
      });

      return res.status(201).json(serializeShareLinkForOwner(link));
    }

    // Send mode: support either `paths` array (multi-file bundle) or legacy single `path`
    let rawPaths = [];
    if (Array.isArray(body.paths) && body.paths.length > 0) {
      rawPaths = body.paths;
    } else if (typeof body.path === 'string' && body.path.trim()) {
      rawPaths = [body.path];
    } else {
      return res.status(400).json({ error: 'Target path is required' });
    }

    if (rawPaths.length > MAX_BUNDLE_ITEMS) {
      return res.status(400).json({ error: `Cannot share more than ${MAX_BUNDLE_ITEMS} items in one bundle` });
    }

    const resolvedItems = [];
    const seenRelPaths = new Set();

    for (const candidatePath of rawPaths) {
      const rawPath = typeof candidatePath === 'string' ? candidatePath : '';
      const resolved = await resolveVaultTarget(UPLOADS_DIR, rawPath);
      if (!resolved.ok) {
        if (resolved.symlinkBlocked) {
          recordSecurityEvent('symlink_blocked', {
            ip: getNormalizedRemoteAddress(req),
            detail: `Share link creation blocked: ${rawPath.slice(0, 80)}`,
          });
        }
        return res.status(resolved.status).json({ error: resolved.error });
      }

      if (seenRelPaths.has(resolved.relPath)) continue;
      seenRelPaths.add(resolved.relPath);

      let stat;
      try {
        stat = await fs.promises.lstat(resolved.fullPath);
      } catch (err) {
        if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
          return res.status(404).json({ error: 'File or folder not found' });
        }
        return res.status(500).json({ error: 'Failed to inspect target item' });
      }

      if (stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory())) {
        return res.status(403).json({ error: 'Only regular files and folders can be shared' });
      }

      if (!isHost) {
        if (stat.isDirectory()) {
          const entries = await collectArchiveEntriesAsync(resolved.fullPath, '');
          for (const entry of entries) {
            const entryRel = path.relative(resolved.ROOT, entry.fullPath).replace(/\\/g, '/');
            const entryAccess = isClientPermittedForFile(req, stateStore, entryRel);
            if (!entryAccess.permitted) {
              return res.status(403).json({ error: entryAccess.reason || 'Folder contains restricted targeted files' });
            }
            if (entryAccess.targetInfo && (entryAccess.targetInfo.maxDownloads || entryAccess.targetInfo.expiresAt)) {
              return res.status(403).json({ error: 'Folder contains limited or expiring targeted files that cannot be shared via public link' });
            }
          }
        } else {
          const access = isClientPermittedForFile(req, stateStore, resolved.relPath);
          if (!access.permitted) {
            return res.status(403).json({ error: access.reason || 'Forbidden' });
          }
          if (access.targetInfo && (access.targetInfo.maxDownloads || access.targetInfo.expiresAt)) {
            return res.status(403).json({ error: 'Limited or expiring targeted files cannot be re-shared via public link' });
          }
        }
      }

      let size = stat.size;
      let fileCount = null;
      if (stat.isDirectory()) {
        const stats = await computeDirectoryStats(resolved.fullPath, resolved.ROOT);
        size = stats.totalSize;
        fileCount = stats.fileCount;
      }

      resolvedItems.push({
        relPath: resolved.relPath,
        name: path.basename(resolved.fullPath),
        isDirectory: stat.isDirectory(),
        size,
        fileCount,
      });
    }

    if (resolvedItems.length === 0) {
      return res.status(400).json({ error: 'Target path is required' });
    }

    const link = createShareLink({
      mode: 'send',
      items: resolvedItems,
      expiresIn: body.expiresIn,
      requirePin,
      pin: customPin,
      singleUse: Boolean(body.singleUse),
      autoAccept,
      createdBy: {
        isHost,
        deviceId: getClientDeviceId(req),
        ip: getNormalizedRemoteAddress(req),
      },
    });

    recordSecurityEvent('share_link_created', {
      ip: getNormalizedRemoteAddress(req),
      detail: resolvedItems.length > 1
        ? `Created scoped share bundle (${resolvedItems.length} items)`
        : `Created scoped share link for ${resolvedItems[0].relPath.slice(0, 80)}`,
    });

    return res.status(201).json(serializeShareLinkForOwner(link));
  });

  // List active scoped share links
  router.get('/', (req, res) => {
    const isSimulatedPeer = Boolean(req.headers && req.headers['x-airbridge-simulated-peer']);
    const isHost = isHostRequest(req) && !isSimulatedPeer;
    const deviceId = getClientDeviceId(req);
    const filterPath = typeof req.query?.path === 'string' ? req.query.path : null;
    const filterMode = typeof req.query?.mode === 'string' ? req.query.mode : null;

    const links = listShareLinks({ relPath: filterPath, mode: filterMode, isHost, deviceId });
    return res.json({ links });
  });

  // Get a single share link with live incoming requests queue
  router.get('/:id', (req, res) => {
    const isSimulatedPeer = Boolean(req.headers && req.headers['x-airbridge-simulated-peer']);
    const isHost = isHostRequest(req) && !isSimulatedPeer;
    const deviceId = getClientDeviceId(req);
    const link = getShareLinkById(req.params.id);

    if (!link) {
      return res.status(404).json({ error: 'Share link not found' });
    }
    if (!isHost && (!deviceId || link.createdBy.deviceId !== deviceId)) {
      return res.status(403).json({ error: 'Only the host or link creator can inspect this share link' });
    }
    if (link.revoked || Date.now() > link.expiresAt) {
      return res.status(410).json({ error: 'This share link is no longer active' });
    }

    return res.json(serializeShareLinkForOwner(link));
  });

  // Update share link settings in place (preserves link URL & QR code)
  router.patch('/:id', (req, res) => {
    const isSimulatedPeer = Boolean(req.headers && req.headers['x-airbridge-simulated-peer']);
    const isHost = isHostRequest(req) && !isSimulatedPeer;
    const deviceId = getClientDeviceId(req);
    const result = updateShareLink(req.params.id, req.body || {}, { isHost, deviceId });

    if (!result.ok) {
      return res.status(result.status).json({ error: result.error });
    }

    return res.json(serializeShareLinkForOwner(result.link));
  });

  // Accept or decline an incoming guest request for a share link
  router.post('/:id/requests/:requestId/decision', (req, res) => {
    const isSimulatedPeer = Boolean(req.headers && req.headers['x-airbridge-simulated-peer']);
    const isHost = isHostRequest(req) && !isSimulatedPeer;
    const deviceId = getClientDeviceId(req);
    const decision = req.body && req.body.decision;

    const result = decideShareAccessRequest(req.params.id, req.params.requestId, decision, {
      isHost,
      deviceId,
    });

    if (!result.ok) {
      return res.status(result.status).json({ error: result.error });
    }

    return res.json({
      success: true,
      request: result.request,
      link: serializeShareLinkForOwner(result.link),
    });
  });

  // Revoke a share link by ID
  router.delete('/:id', (req, res) => {
    const isSimulatedPeer = Boolean(req.headers && req.headers['x-airbridge-simulated-peer']);
    const isHost = isHostRequest(req) && !isSimulatedPeer;
    const deviceId = getClientDeviceId(req);
    const result = revokeShareLink(req.params.id, { isHost, deviceId });

    if (!result.ok) {
      return res.status(result.status).json({ error: result.error });
    }

    recordSecurityEvent('share_link_revoked', {
      ip: getNormalizedRemoteAddress(req),
      detail: `Revoked scoped share link ${result.link.id}`,
    });

    return res.json({ success: true, id: result.link.id });
  });

  return router;
}

function createShareLinksPublicRouter({
  UPLOADS_DIR,
  serveScopedFile,
  streamScopedFolderZip,
  streamScopedBundleZip,
  hasSufficientDiskSpace,
  invalidateCache,
  broadcastFilesUploaded,
}) {
  const router = express.Router();

  const verifyPinLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: 20,
    standardHeaders: true,
    legacyHeaders: false,
    validate: { trustProxy: false },
    skip: (req) => isHostRequest(req) && !Boolean(req.headers && req.headers['x-airbridge-simulated-peer']),
  });

  const requestAccessLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: 60,
    standardHeaders: true,
    legacyHeaders: false,
    validate: { trustProxy: false },
    skip: (req) => isHostRequest(req) && !Boolean(req.headers && req.headers['x-airbridge-simulated-peer']),
  });

  const shareDropStorage = multer.diskStorage({
    destination: function (req, file, cb) {
      const ctx = shareUploadContextMap.get(req);
      if (!ctx || !ctx.dropDir || !ctx.ROOT) {
        const err = new Error('Upload context missing');
        err.status = 400;
        return cb(err);
      }

      let rawRel = file.originalname || '';
      const pathsArray = getCachedUploadPaths(req);
      if (pathsArray && pathsArray[ctx.fileCounter]) {
        rawRel = pathsArray[ctx.fileCounter];
      }
      ctx.fileCounter += 1;

      const rawStr = String(rawRel || '').replace(/\\/g, '/').trim();
      const rawSegments = rawStr.split('/');
      if (
        !rawStr ||
        rawStr.includes('\0') ||
        rawStr.startsWith('/') ||
        /^[a-zA-Z]:/.test(rawStr) ||
        rawSegments.some((seg) => seg === '..')
      ) {
        const err = new Error('Access denied: Invalid upload path');
        err.status = 403;
        return cb(err);
      }

      if (hasHiddenPathSegment(rawStr)) {
        const err = new Error('Access denied: hidden dot-prefixed paths are not allowed');
        err.status = 403;
        return cb(err);
      }

      const target = resolveUploadTarget(ctx.dropDir, rawStr);
      if (hasHiddenPathSegment(target.cleanRel)) {
        const err = new Error('Access denied: hidden dot-prefixed paths are not allowed');
        err.status = 403;
        return cb(err);
      }

      const resolvedTargetDir = path.resolve(target.targetDir);
      const resolvedTargetFile = path.resolve(resolvedTargetDir, target.fileName);
      if (
        (resolvedTargetDir !== ctx.dropDir && !resolvedTargetDir.startsWith(ctx.dropDir + path.sep)) ||
        !resolvedTargetFile.startsWith(ctx.dropDir + path.sep) ||
        !resolvedTargetFile.startsWith(ctx.ROOT + path.sep)
      ) {
        const err = new Error('Access denied: Invalid upload path');
        err.status = 403;
        return cb(err);
      }

      if (!isSafeVaultPath(ctx.ROOT, resolvedTargetFile)) {
        recordSecurityEvent('symlink_blocked', {
          ip: getNormalizedRemoteAddress(req),
          detail: `Receive-via-Link upload blocked symlink: ${rawStr.slice(0, 80)}`,
        });
        const err = new Error('Access denied: symbolic links are not allowed');
        err.status = 403;
        return cb(err);
      }

      try {
        fs.mkdirSync(resolvedTargetDir, { recursive: true });
        shareUploadFileTargetMap.set(file, {
          targetDir: resolvedTargetDir,
          fileName: target.fileName,
          cleanRel: target.cleanRel,
        });
        return cb(null, resolvedTargetDir);
      } catch (err) {
        return cb(err);
      }
    },
    filename: function (req, file, cb) {
      const ctx = shareUploadContextMap.get(req);
      const meta = shareUploadFileTargetMap.get(file);
      if (!ctx || !meta) {
        const err = new Error('Upload target missing');
        err.status = 400;
        return cb(err);
      }

      let finalName = meta.fileName;
      const relKey = meta.cleanRel.toLowerCase();
      if (ctx.link.uploadedNames.has(relKey)) {
        const ext = path.extname(finalName);
        const base = path.basename(finalName, ext);
        finalName = `${base}_${Date.now()}_${crypto.randomBytes(2).toString('hex')}${ext}`;
      }
      ctx.link.uploadedNames.add(`${path.relative(ctx.dropDir, meta.targetDir).replace(/\\/g, '/')}/${finalName}`.toLowerCase());
      return cb(null, finalName);
    },
  });

  const shareDropUpload = multer({
    storage: shareDropStorage,
    limits: {
      fieldSize: 10 * 1024 * 1024,
      files: 200,
    },
  });

  async function validateLiveTarget(link, req) {
    if (link.mode === 'receive') {
      return { ok: true, items: [] };
    }

    const itemsToCheck = Array.isArray(link.items) && link.items.length > 0
      ? link.items
      : [{ relPath: link.relPath, name: link.name, isDirectory: link.isDirectory, size: link.size, fileCount: link.fileCount }];

    const validatedItems = [];

    for (const item of itemsToCheck) {
      const resolved = await resolveVaultTarget(UPLOADS_DIR, item.relPath);
      if (!resolved.ok) {
        if (resolved.symlinkBlocked) {
          recordSecurityEvent('symlink_blocked', {
            ip: getNormalizedRemoteAddress(req),
            detail: `Scoped share blocked symlink: ${item.relPath.slice(0, 80)}`,
          });
        }
        revokeShareLink(link.id, { isHost: true, reason: 'target_removed' });
        return { ok: false, httpStatus: 410, status: 'unavailable', error: 'The shared item is no longer available' };
      }

      let stat;
      try {
        stat = await fs.promises.lstat(resolved.fullPath);
      } catch {
        revokeShareLink(link.id, { isHost: true, reason: 'target_removed' });
        return { ok: false, httpStatus: 410, status: 'unavailable', error: 'The shared item is no longer available' };
      }

      if (stat.isSymbolicLink() || (item.isDirectory ? !stat.isDirectory() : !stat.isFile())) {
        revokeShareLink(link.id, { isHost: true, reason: 'target_removed' });
        return { ok: false, httpStatus: 410, status: 'unavailable', error: 'The shared item is no longer available' };
      }

      validatedItems.push({ item, resolved, stat });
    }

    return { ok: true, items: validatedItems };
  }

  // Public metadata endpoint (strictly scoped to shared items or receive dropbox)
  router.get('/:token/meta', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    const resolvedToken = resolveShareToken(req.params.token);
    if (!resolvedToken.ok) {
      return res.status(resolvedToken.httpStatus).json({
        error: resolvedToken.error,
        status: resolvedToken.status,
      });
    }

    const { link } = resolvedToken;
    const live = await validateLiveTarget(link, req);
    if (!live.ok) {
      return res.status(live.httpStatus).json({
        error: live.error,
        status: live.status,
      });
    }

    const clientIp = getNormalizedRemoteAddress(req);
    const pinAccess = extractSharePinAccess(req, link.id);
    const verified = !link.requirePin || verifySharePinAccessToken(pinAccess, link.id, clientIp);

    if (link.mode === 'receive') {
      return res.json({
        mode: 'receive',
        name: link.name,
        isDirectory: false,
        isBundle: false,
        size: 0,
        fileCount: null,
        items: [],
        expiresAt: link.expiresAt,
        requirePin: link.requirePin,
        singleUse: link.singleUse,
        autoAccept: Boolean(link.autoAccept),
        downloadCount: 0,
        uploadCount: link.uploadCount || 0,
        verified,
      });
    }

    let totalSize = 0;
    let totalFileCount = 0;
    const publicItems = [];

    for (let i = 0; i < live.items.length; i++) {
      const entry = live.items[i];
      let itemSize = entry.stat.size;
      let itemFileCount = entry.item.fileCount;
      if (entry.item.isDirectory) {
        const stats = await computeDirectoryStats(entry.resolved.fullPath, entry.resolved.ROOT);
        itemSize = stats.totalSize;
        itemFileCount = stats.fileCount;
        totalFileCount += itemFileCount;
      } else {
        totalFileCount += 1;
      }
      totalSize += itemSize;
      publicItems.push({
        index: i,
        name: entry.item.name,
        isDirectory: entry.item.isDirectory,
        size: itemSize,
        fileCount: entry.item.isDirectory ? itemFileCount : null,
      });
    }

    const singleFileCount = link.isBundle
      ? totalFileCount
      : (link.isDirectory ? publicItems[0].fileCount : null);

    return res.json({
      mode: 'send',
      name: link.name,
      isDirectory: link.isDirectory,
      isBundle: Boolean(link.isBundle),
      size: totalSize,
      fileCount: singleFileCount,
      items: publicItems,
      expiresAt: link.expiresAt,
      requirePin: link.requirePin,
      singleUse: link.singleUse,
      autoAccept: Boolean(link.autoAccept),
      downloadCount: link.downloadCount,
      uploadCount: 0,
      verified,
    });
  });

  // Public PIN verification endpoint with per-IP rate limiting & lockout matching office.js
  router.post('/:token/verify', verifyPinLimiter, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    const ip = getNormalizedRemoteAddress(req);
    const lockout = getPinLockoutInfo(ip);

    if (lockout.locked) {
      return res.status(429).json({
        error: `Too many PIN verification attempts. Please wait ${lockout.waitSeconds} seconds.`,
        locked: true,
        waitSeconds: lockout.waitSeconds,
        remainingAttempts: 0,
      });
    }

    const resolvedToken = resolveShareToken(req.params.token);
    if (!resolvedToken.ok) {
      return res.status(resolvedToken.httpStatus).json({
        error: resolvedToken.error,
        status: resolvedToken.status,
      });
    }

    const { link } = resolvedToken;
    const live = await validateLiveTarget(link, req);
    if (!live.ok) {
      return res.status(live.httpStatus).json({
        error: live.error,
        status: live.status,
      });
    }

    if (!link.requirePin) {
      return res.json({ verified: true });
    }

    const rawPin = req.body && req.body.pin !== undefined ? String(req.body.pin).trim() : '';
    if (verifyShareLinkPin(link, rawPin)) {
      resetPinAttempts(ip);
      const accessToken = issueSharePinAccessToken(link, ip);
      const remainingMs = Math.max(1000, Math.min(15 * 60 * 1000, link.expiresAt - Date.now()));
      res.cookie(`airbridge_share_${link.id}`, accessToken, {
        httpOnly: true,
        sameSite: 'strict',
        path: `/api/share/${encodeURIComponent(link.token)}`,
        maxAge: remainingMs,
      });
      return res.json({ verified: true, accessToken });
    }

    const updatedLockout = recordFailedPinAttempt(ip);
    if (updatedLockout.failedAttempts >= 5) {
      return res.status(429).json({
        error: 'Too many PIN verification attempts. Please wait 15 minutes.',
        locked: true,
        remainingAttempts: 0,
      });
    }

    return res.status(401).json({
      error: 'Incorrect PIN',
      verified: false,
      remainingAttempts: Math.max(0, 5 - updatedLockout.failedAttempts),
    });
  });

  // Public guest request-access endpoint for host approval queue
  router.post('/:token/request-access', requestAccessLimiter, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    const resolvedToken = resolveShareToken(req.params.token);
    if (!resolvedToken.ok) {
      return res.status(resolvedToken.httpStatus).json({
        error: resolvedToken.error,
        status: resolvedToken.status,
      });
    }

    const { link } = resolvedToken;
    const live = await validateLiveTarget(link, req);
    if (!live.ok) {
      return res.status(live.httpStatus).json({
        error: live.error,
        status: live.status,
      });
    }

    const clientIp = getNormalizedRemoteAddress(req);
    if (link.requirePin) {
      const pinAccess = extractSharePinAccess(req, link.id);
      if (!verifySharePinAccessToken(pinAccess, link.id, clientIp)) {
        return res.status(401).json({
          error: 'PIN verification required',
          requirePin: true,
        });
      }
    }

    const body = req.body || {};
    const action = link.mode === 'receive' ? 'upload' : 'download';
    let itemIndex = null;
    let summary = '';

    if (action === 'download') {
      if (body.itemIndex !== undefined && body.itemIndex !== null && body.itemIndex !== '') {
        const parsedIdx = Number(body.itemIndex);
        if (!Number.isInteger(parsedIdx) || parsedIdx < 0 || parsedIdx >= live.items.length) {
          return res.status(400).json({ error: 'Invalid item index' });
        }
        itemIndex = parsedIdx;
        const targetEntry = live.items[parsedIdx];
        summary = `${targetEntry.item.name} (${formatBytesCompact(targetEntry.item.size)})`;
      } else if (link.isBundle) {
        summary = `Download All (${live.items.length} ${live.items.length === 1 ? 'file' : 'files'})`;
      } else {
        const single = live.items[0];
        summary = `${single.item.name} (${formatBytesCompact(single.item.size)})`;
      }
    } else {
      const fileNames = Array.isArray(body.fileNames)
        ? body.fileNames.filter((n) => typeof n === 'string' && n.trim()).slice(0, 50)
        : [];
      const fileCount = fileNames.length || (Number.isInteger(body.fileCount) && body.fileCount > 0 ? body.fileCount : 1);
      const totalSize = Number(body.totalSize) || 0;
      if (fileCount === 1 && fileNames.length === 1) {
        summary = totalSize > 0
          ? `Upload ${fileNames[0].slice(0, 60)} (${formatBytesCompact(totalSize)})`
          : `Upload ${fileNames[0].slice(0, 60)}`;
      } else {
        summary = totalSize > 0
          ? `Upload ${fileCount} files (${formatBytesCompact(totalSize)})`
          : `Upload ${fileCount} files`;
      }
    }

    const deviceLabel = typeof body.deviceLabel === 'string' && body.deviceLabel.trim()
      ? body.deviceLabel.trim().slice(0, 80)
      : parseDeviceLabelFromUserAgent(req.headers['user-agent']);

    const created = createShareAccessRequest(link, {
      clientIp,
      deviceLabel,
      action,
      itemIndex,
      summary,
    });

    if (!created.ok) {
      return res.status(created.status).json({ error: created.error });
    }

    return res.status(created.request.status === 'approved' ? 200 : 202).json(created.request);
  });

  // Public guest request-status polling endpoint
  router.get('/:token/request-status/:requestId', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    const resolvedToken = resolveShareToken(req.params.token);
    if (!resolvedToken.ok) {
      return res.status(resolvedToken.httpStatus).json({
        error: resolvedToken.error,
        status: resolvedToken.status,
      });
    }

    const { link } = resolvedToken;
    const live = await validateLiveTarget(link, req);
    if (!live.ok) {
      return res.status(live.httpStatus).json({
        error: live.error,
        status: live.status,
      });
    }

    const clientIp = getNormalizedRemoteAddress(req);
    if (link.requirePin) {
      const pinAccess = extractSharePinAccess(req, link.id);
      if (!verifySharePinAccessToken(pinAccess, link.id, clientIp)) {
        return res.status(401).json({
          error: 'PIN verification required',
          requirePin: true,
        });
      }
    }

    const statusResult = getShareAccessRequestStatus(link, req.params.requestId, clientIp);
    if (!statusResult.ok) {
      return res.status(statusResult.status).json({ error: statusResult.error });
    }

    return res.json(statusResult.request);
  });

  // Public scoped download endpoint (supports single file, single folder ZIP, multi-file bundle ZIP, and ?item=<index>)
  const handleScopedDownload = async (req, res) => {
    const resolvedToken = resolveShareToken(req.params.token, {
      allowExhaustedWithLease: true,
      req,
    });
    if (!resolvedToken.ok) {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
      return res.status(resolvedToken.httpStatus).json({
        error: resolvedToken.error,
        status: resolvedToken.status,
      });
    }

    const { link } = resolvedToken;
    if (link.mode === 'receive') {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
      return res.status(400).json({ error: 'This link is configured for receiving uploads only' });
    }

    const live = await validateLiveTarget(link, req);
    if (!live.ok) {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
      return res.status(live.httpStatus).json({
        error: live.error,
        status: live.status,
      });
    }

    const clientIp = getNormalizedRemoteAddress(req);
    if (link.requirePin) {
      const pinAccess = extractSharePinAccess(req, link.id);
      if (!verifySharePinAccessToken(pinAccess, link.id, clientIp)) {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
        return res.status(401).json({
          error: 'PIN verification required',
          requirePin: true,
        });
      }
    }

    let requestedItemIndex = null;
    if (req.query && req.query.item !== undefined && req.query.item !== '') {
      const parsed = Number(req.query.item);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed >= live.items.length) {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
        return res.status(400).json({ error: 'Invalid item index' });
      }
      requestedItemIndex = parsed;
    }

    if (!link.autoAccept) {
      const approvalToken = extractShareApproval(req);
      if (!verifyShareApprovalToken(approvalToken, link.id, clientIp, 'download', requestedItemIndex)) {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
        return res.status(403).json({
          error: 'Host approval required before downloading',
          requireApproval: true,
        });
      }
    }

    const onConsumeDownload = (request, rangeInfo) => consumeShareDownload(request, link, rangeInfo);

    if (requestedItemIndex !== null) {
      const selected = live.items[requestedItemIndex];
      if (selected.item.isDirectory) {
        return streamScopedFolderZip(req, res, selected.resolved.fullPath, selected.item.name, { onConsumeDownload });
      }
      return serveScopedFile(req, res, selected.item.relPath, { onConsumeDownload });
    }

    if (link.isBundle && live.items.length > 1) {
      const explicitEntries = [];
      for (const entry of live.items) {
        if (entry.item.isDirectory) {
          const dirEntries = await collectArchiveEntriesAsync(entry.resolved.fullPath, '');
          for (const nested of dirEntries) {
            if (!(await isSafeVaultPathAsync(entry.resolved.ROOT, nested.fullPath))) continue;
            explicitEntries.push({
              fullPath: nested.fullPath,
              archiveName: `${entry.item.relPath}/${nested.archiveName}`,
              relFromUploads: `${entry.item.relPath}/${nested.archiveName}`,
              filename: path.basename(nested.fullPath),
              size: nested.size,
              mtimeMs: nested.mtimeMs,
            });
          }
        } else {
          explicitEntries.push({
            fullPath: entry.resolved.fullPath,
            archiveName: entry.item.relPath,
            relFromUploads: entry.item.relPath,
            filename: entry.item.name,
            size: entry.stat.size,
            mtimeMs: entry.stat.mtimeMs,
          });
        }
      }

      if (explicitEntries.length === 0) {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
        return res.status(404).json({ error: 'No files available in shared bundle' });
      }

      const bundleZipName = `AirBridge_Share_${link.id}`;
      return streamScopedBundleZip(req, res, explicitEntries, bundleZipName, { onConsumeDownload });
    }

    const single = live.items[0];
    if (single.item.isDirectory) {
      return streamScopedFolderZip(req, res, single.resolved.fullPath, single.item.name, { onConsumeDownload });
    }

    return serveScopedFile(req, res, single.item.relPath, { onConsumeDownload });
  };

  router.get('/:token/download', handleScopedDownload);
  router.head('/:token/download', handleScopedDownload);

  // Public scoped Receive-via-Link upload endpoint (strictly isolated drop folder, never mints office_user session)
  router.post('/:token/upload', async (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    const resolvedToken = resolveShareToken(req.params.token);
    if (!resolvedToken.ok) {
      return res.status(resolvedToken.httpStatus).json({
        error: resolvedToken.error,
        status: resolvedToken.status,
      });
    }

    const { link } = resolvedToken;
    if (link.mode !== 'receive' || !link.dropFolder) {
      return res.status(400).json({ error: 'This share link does not accept uploads' });
    }

    const clientIp = getNormalizedRemoteAddress(req);
    if (link.requirePin) {
      const pinAccess = extractSharePinAccess(req, link.id);
      if (!verifySharePinAccessToken(pinAccess, link.id, clientIp)) {
        return res.status(401).json({
          error: 'PIN verification required',
          requirePin: true,
        });
      }
    }

    if (!link.autoAccept) {
      const approvalToken = extractShareApproval(req);
      if (!verifyShareApprovalToken(approvalToken, link.id, clientIp, 'upload', null)) {
        return res.status(403).json({
          error: 'Host approval required before uploading',
          requireApproval: true,
        });
      }
    }

    const contentLength = parseInt(req.headers['content-length'] || '0', 10) || 0;
    if (typeof hasSufficientDiskSpace === 'function' && !(await hasSufficientDiskSpace(contentLength))) {
      return res.status(507).json({ error: 'Insufficient disk space on host storage' });
    }

    const ROOT = path.resolve(UPLOADS_DIR);
    const dropDir = path.resolve(ROOT, link.dropFolder);
    if (!dropDir.startsWith(ROOT + path.sep) || !(await isSafeVaultPathAsync(ROOT, dropDir))) {
      return res.status(403).json({ error: 'Forbidden: invalid drop folder' });
    }

    shareUploadContextMap.set(req, {
      link,
      ROOT,
      dropDir,
      fileCounter: 0,
    });

    return shareDropUpload.array('files')(req, res, (err) => {
      if (err) {
        const status = err.status || (err.code === 'LIMIT_FILE_COUNT' ? 400 : 400);
        return res.status(status).json({ error: err.message || 'Upload failed' });
      }
      return next();
    });
  }, async (req, res) => {
    const ctx = shareUploadContextMap.get(req);
    if (!ctx) {
      return res.status(500).json({ error: 'Upload session context unavailable' });
    }

    const { link, ROOT } = ctx;
    if (!req.files || req.files.length === 0) {
      return res.status(400).json({ error: 'No files uploaded' });
    }

    const cleanupUploadedFiles = async () => {
      await Promise.all(req.files.map(async (f) => {
        if (!f || !f.path) return;
        const resolvedPath = path.resolve(f.path);
        const rel = path.relative(ROOT, resolvedPath);
        if (rel && !rel.startsWith('..') && !path.isAbsolute(rel) && resolvedPath.startsWith(ROOT + path.sep)) {
          await fs.promises.unlink(resolvedPath).catch(() => {});
        }
      }));
    };

    if (typeof hasSufficientDiskSpace === 'function' && !(await hasSufficientDiskSpace())) {
      await cleanupUploadedFiles();
      return res.status(507).json({ error: 'Insufficient disk space on host storage' });
    }

    if (!consumeShareUpload(link)) {
      await cleanupUploadedFiles();
      return res.status(410).json({
        error: 'This single-use receive link has already been used',
        status: 'exhausted',
      });
    }

    const uploadedFiles = [];
    for (const file of req.files) {
      const canonical = await canonicalizeVaultPathAsync(ROOT, file.path);
      if (!canonical.ok) {
        await cleanupUploadedFiles();
        return res.status(403).json({ error: 'Forbidden: symbolic links are not allowed' });
      }
      const relFromUploads = canonical.relFromUploads || path.relative(ROOT, file.path).replace(/\\/g, '/');
      if (hasHiddenPathSegment(relFromUploads)) {
        await cleanupUploadedFiles();
        return res.status(403).json({ error: 'Forbidden: hidden dot-prefixed paths are not allowed' });
      }
      uploadedFiles.push({
        name: file.filename,
        originalName: file.originalname,
        relativePath: relFromUploads,
        folder: link.dropFolder,
        size: file.size,
        mimetype: file.mimetype,
        path: `/api/files/${relFromUploads.split('/').map(encodeURIComponent).join('/')}`,
        uploadedAt: Date.now(),
        targeted: false,
      });
    }

    if (typeof invalidateCache === 'function') {
      invalidateCache([link.dropFolder]);
    }

    const senderLabel = (req.body && typeof req.body.sender === 'string' && req.body.sender.trim())
      ? req.body.sender.trim().slice(0, 60)
      : `Guest (${parseDeviceLabelFromUserAgent(req.headers['user-agent'])})`;

    if (typeof broadcastFilesUploaded === 'function') {
      broadcastFilesUploaded(uploadedFiles, senderLabel, null);
    }

    return res.status(201).json({
      success: true,
      uploadedCount: uploadedFiles.length,
      files: uploadedFiles.map((f) => ({
        name: f.name,
        originalName: f.originalName,
        size: f.size,
      })),
    });
  });

  return router;
}

module.exports = {
  createShareLinksManagementRouter,
  createShareLinksPublicRouter,
};
