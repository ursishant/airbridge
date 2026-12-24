const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const { CHUNKS_TEMP_DIR } = require('./chunkReaper');
const {
  normalizeCollisionPolicy,
  createDirectoryNameAllocator,
  findAvailableSuffixedNameAsync,
} = require('./collisionPolicy');
const {
  resolveUploadTarget,
  isSafeVaultPathAsync,
  resolveVaultRealRootAsync,
  canonicalizeVaultPathAsync,
  hasHiddenPathSegment,
} = require('./uploadPaths');
const { isClientPermittedForFile } = require('../middleware/auth');

const uploadSessions = new WeakMap();

function createHttpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function markDirHierarchyVerified(verifiedDirs, uploadsRoot, targetDir) {
  const base = path.resolve(uploadsRoot);
  const resolvedTarget = path.resolve(targetDir);
  const rel = path.relative(base, resolvedTarget);
  if (
    !rel ||
    rel === '..' ||
    rel.startsWith('..' + path.sep) ||
    path.isAbsolute(rel)
  ) {
    return;
  }
  const segments = rel.split(path.sep).filter(Boolean);
  let current = base;
  for (const segment of segments) {
    current = path.join(current, segment);
    verifiedDirs.add(current);
  }
}

function createUploadSession(initialDeps = {}) {
  const deps = {
    getUploadsDir: initialDeps.getUploadsDir || null,
    chunksTempDir: initialDeps.chunksTempDir || CHUNKS_TEMP_DIR,
    stateStore: initialDeps.stateStore || null,
    isClientPermittedForFile:
      initialDeps.isClientPermittedForFile || isClientPermittedForFile,
    fsImpl: initialDeps.fsImpl || fs,
    resolveUploadTarget: initialDeps.resolveUploadTarget || resolveUploadTarget,
    isSafeVaultPathAsync:
      initialDeps.isSafeVaultPathAsync || isSafeVaultPathAsync,
    resolveVaultRealRootAsync:
      initialDeps.resolveVaultRealRootAsync || resolveVaultRealRootAsync,
    canonicalizeVaultPathAsync:
      initialDeps.canonicalizeVaultPathAsync || canonicalizeVaultPathAsync,
    hasHiddenPathSegment:
      initialDeps.hasHiddenPathSegment || hasHiddenPathSegment,
    normalizeCollisionPolicy:
      initialDeps.normalizeCollisionPolicy || normalizeCollisionPolicy,
    createDirectoryNameAllocator:
      initialDeps.createDirectoryNameAllocator || createDirectoryNameAllocator,
    findAvailableSuffixedNameAsync:
      initialDeps.findAvailableSuffixedNameAsync ||
      findAvailableSuffixedNameAsync,
  };

  const metaMap = new Map();
  const allocatorsByRoot = new Map();
  const rootContextByPath = new Map();
  let chunksTempDirReady = false;
  let chunksTempDirPromise = null;

  function mergeDeps(nextDeps) {
    if (!nextDeps || typeof nextDeps !== 'object') {
      return;
    }
    if (!deps.getUploadsDir && nextDeps.getUploadsDir) {
      deps.getUploadsDir = nextDeps.getUploadsDir;
    }
    if (!deps.stateStore && nextDeps.stateStore) {
      deps.stateStore = nextDeps.stateStore;
    }
    if (
      nextDeps.chunksTempDir &&
      deps.chunksTempDir === CHUNKS_TEMP_DIR &&
      !chunksTempDirReady &&
      !chunksTempDirPromise
    ) {
      deps.chunksTempDir = nextDeps.chunksTempDir;
    }
    if (
      nextDeps.isClientPermittedForFile &&
      deps.isClientPermittedForFile === isClientPermittedForFile
    ) {
      deps.isClientPermittedForFile = nextDeps.isClientPermittedForFile;
    }
    if (nextDeps.fsImpl && deps.fsImpl === fs) {
      deps.fsImpl = nextDeps.fsImpl;
    }
  }

  function isCaseInsensitive() {
    return Boolean(deps.stateStore && deps.stateStore.caseInsensitive);
  }

  function toDestKey(fullPath) {
    const resolved = path.resolve(fullPath);
    return isCaseInsensitive() ? resolved.toLowerCase() : resolved;
  }

  function resolveDefaultUploadsRoot() {
    if (typeof deps.getUploadsDir === 'function') {
      return path.resolve(deps.getUploadsDir());
    }
    throw new Error(
      'Upload session requires getUploadsDir or an explicit uploadsRoot',
    );
  }

  function getRootContext(uploadsRoot) {
    const resolvedRoot = path.resolve(uploadsRoot);
    let ctx = rootContextByPath.get(resolvedRoot);
    if (!ctx) {
      ctx = {
        realRootPromise: null,
        verifiedDirs: new Set(),
        createdDirs: new Set(),
        seenDestPaths: new Set(),
        _mkdirInFlight: new Map(),
      };
      rootContextByPath.set(resolvedRoot, ctx);
    }
    return ctx;
  }

  function getRealRoot(rootCtx, resolvedRoot) {
    if (!rootCtx.realRootPromise) {
      rootCtx.realRootPromise = deps
        .resolveVaultRealRootAsync(resolvedRoot, deps.fsImpl)
        .catch(() => null);
    }
    return rootCtx.realRootPromise;
  }

  function getNameAllocator(uploadsRoot) {
    const resolvedRoot = path.resolve(uploadsRoot);
    let allocator = allocatorsByRoot.get(resolvedRoot);
    if (!allocator) {
      allocator = deps.createDirectoryNameAllocator({
        uploadsRoot: resolvedRoot,
        caseInsensitive: isCaseInsensitive(),
      });
      allocatorsByRoot.set(resolvedRoot, allocator);
    }
    return allocator;
  }

  async function ensureChunksTempDir() {
    if (chunksTempDirReady) {
      return;
    }
    if (!chunksTempDirPromise) {
      chunksTempDirPromise = deps.fsImpl.promises
        .mkdir(deps.chunksTempDir, { recursive: true })
        .then(() => {
          chunksTempDirReady = true;
        })
        .finally(() => {
          chunksTempDirPromise = null;
        });
    }
    await chunksTempDirPromise;
  }

  async function ensureDirCreated(rootCtx, targetDir, resolvedRoot) {
    const resolvedDir = path.resolve(targetDir);
    if (rootCtx.createdDirs.has(resolvedDir)) {
      return;
    }
    let pending = rootCtx._mkdirInFlight.get(resolvedDir);
    if (!pending) {
      pending = deps.fsImpl.promises
        .mkdir(resolvedDir, { recursive: true })
        .then(() => {
          rootCtx.createdDirs.add(resolvedDir);
          markDirHierarchyVerified(
            rootCtx.verifiedDirs,
            resolvedRoot,
            resolvedDir,
          );
        })
        .finally(() => {
          rootCtx._mkdirInFlight.delete(resolvedDir);
        });
      rootCtx._mkdirInFlight.set(resolvedDir, pending);
    }
    await pending;
  }

  function getSkipEntry(file) {
    if (!file) return null;
    const byFile = metaMap.get(file);
    if (byFile && byFile.skipped) return byFile;
    if (file.filename) {
      const byName = metaMap.get(file.filename);
      if (byName && byName.skipped) return byName;
    }
    return null;
  }

  async function prepareDestination(fileIndex, file, preflight = {}) {
    if (preflight && preflight.ok === false) {
      throw createHttpError(
        preflight.status || 400,
        preflight.error || 'Upload preflight rejected',
      );
    }

    let uploadsRoot = preflight?.uploadsRoot
      ? path.resolve(preflight.uploadsRoot)
      : resolveDefaultUploadsRoot();
    let rawRel =
      preflight && preflight.rawRel !== undefined
        ? preflight.rawRel
        : file?.originalname || '';

    if (preflight && preflight.approvedFile) {
      uploadsRoot = path.resolve(preflight.approvedFile.uploadsRoot);
      rawRel = preflight.approvedFile.relativePath;
    }

    const policy =
      (preflight && preflight.policy) ||
      deps.normalizeCollisionPolicy(
        deps.stateStore?.getState?.()?.roomSettings?.collisionPolicy,
      );

    const normalizedRaw = rawRel
      ? path.posix
          .normalize(String(rawRel).replace(/\\/g, '/'))
          .replace(/^(\.\.\/)+/, '')
          .replace(/^\/+/, '')
      : '';
    const target = deps.resolveUploadTarget(uploadsRoot, rawRel);
    if (file && typeof file === 'object') {
      file._cleanRelPath = target.cleanRel;
    }

    if (
      deps.hasHiddenPathSegment(normalizedRaw) ||
      deps.hasHiddenPathSegment(target.cleanRel)
    ) {
      throw createHttpError(
        403,
        'Access denied: hidden dot-prefixed paths are not allowed',
      );
    }

    const initialDestPath = path.resolve(target.targetDir, target.fileName);
    if (!initialDestPath.startsWith(uploadsRoot + path.sep)) {
      throw createHttpError(403, 'Access denied: Path traversal detected');
    }

    const rootCtx = getRootContext(uploadsRoot);
    const isSafe = await deps.isSafeVaultPathAsync(
      uploadsRoot,
      initialDestPath,
      {
        fsImpl: deps.fsImpl,
        verifiedDirs: rootCtx.verifiedDirs,
      },
    );
    if (!isSafe) {
      throw createHttpError(
        403,
        'Access denied: symbolic links are not allowed',
      );
    }

    const destKey = toDestKey(initialDestPath);
    let destExists = rootCtx.seenDestPaths.has(destKey);
    if (!destExists) {
      try {
        await deps.fsImpl.promises.access(initialDestPath);
        destExists = true;
      } catch (err) {
        if (!err || err.code !== 'ENOENT') {
          throw err;
        }
      }
    }

    if (policy === 'skip' && destExists) {
      rootCtx.seenDestPaths.add(destKey);
      await ensureChunksTempDir();
      const tempName = `.skip_${Date.now()}_${crypto.randomBytes(6).toString('hex')}.tmp`;
      const entry = {
        uploadsRoot,
        cleanRel: target.cleanRel,
        skipped: true,
        tempName,
        existingRelPath: target.cleanRel,
        existingFileName: target.fileName,
        target,
        destPath: initialDestPath,
        destExists: true,
      };
      metaMap.set(fileIndex, entry);
      metaMap.set(file, entry);
      return deps.chunksTempDir;
    }

    await ensureDirCreated(rootCtx, target.targetDir, uploadsRoot);
    rootCtx.seenDestPaths.add(destKey);

    const entry = {
      uploadsRoot,
      cleanRel: target.cleanRel,
      skipped: false,
      policy,
      target,
      destPath: initialDestPath,
      destExists,
    };
    metaMap.set(fileIndex, entry);
    metaMap.set(file, entry);
    return target.targetDir;
  }

  async function resolveFilename(file, req) {
    const entry = metaMap.get(file);
    const uploadsRoot = entry?.uploadsRoot || resolveDefaultUploadsRoot();

    if (entry && entry.skipped) {
      metaMap.set(entry.tempName, entry);
      return entry.tempName;
    }

    const target =
      entry?.target ||
      deps.resolveUploadTarget(
        uploadsRoot,
        entry?.cleanRel || file?._cleanRelPath || file?.originalname || 'file',
      );
    const targetDir = target.targetDir;
    const policy =
      entry?.policy ||
      deps.normalizeCollisionPolicy(
        deps.stateStore?.getState?.()?.roomSettings?.collisionPolicy,
      );

    let finalName = target.fileName;
    const destPath = entry?.destPath || path.resolve(targetDir, finalName);
    if (!destPath.startsWith(uploadsRoot + path.sep)) {
      throw createHttpError(403, 'Access denied: Path traversal detected');
    }

    const rootCtx = getRootContext(uploadsRoot);
    let destExists = false;
    if (entry && typeof entry.destExists === 'boolean') {
      destExists = entry.destExists;
    } else {
      try {
        await deps.fsImpl.promises.access(destPath);
        destExists = true;
      } catch (err) {
        if (!err || err.code !== 'ENOENT') {
          throw err;
        }
      }
    }

    if (destExists && (target.isNested || policy === 'overwrite')) {
      const realRoot = await getRealRoot(rootCtx, uploadsRoot);
      const canonical = await deps.canonicalizeVaultPathAsync(
        uploadsRoot,
        destPath,
        {
          fsImpl: deps.fsImpl,
          realRoot,
          verifiedDirs: rootCtx.verifiedDirs,
        },
      );
      if (!canonical.ok) {
        throw createHttpError(
          403,
          'Access denied: symbolic links are not allowed',
        );
      }
      const relFromUploads =
        canonical.relFromUploads ||
        path.relative(uploadsRoot, destPath).replace(/\\/g, '/');
      const access = deps.isClientPermittedForFile(
        req,
        deps.stateStore,
        relFromUploads,
      );
      if (!access.permitted) {
        throw createHttpError(
          403,
          access.reason ||
            "Forbidden: cannot overwrite another recipient's targeted file",
        );
      }
    }

    if (policy === 'auto_suffix') {
      const allocator = getNameAllocator(uploadsRoot);
      if (!destExists && !allocator.isReserved(targetDir, finalName)) {
        allocator.reserve(targetDir, finalName);
        if (entry) {
          entry.suffixed = false;
        }
      } else {
        const available = await deps.findAvailableSuffixedNameAsync(
          uploadsRoot,
          targetDir,
          finalName,
          allocator,
        );
        finalName = available.fileName;
        if (entry) {
          entry.suffixed = available.suffixed;
        }
      }
    }

    const finalDestPath = path.resolve(targetDir, finalName);
    rootCtx.seenDestPaths.add(toDestKey(finalDestPath));
    if (entry) {
      metaMap.set(finalDestPath, entry);
    }
    return finalName;
  }

  async function finalizeUploadedFile(file, activeUploadsDir, options = {}) {
    const resolvedFilePath = path.resolve(file.path);
    const lookupMetaMap = options.metaMap || metaMap;
    const fileMeta = lookupMetaMap
      ? lookupMetaMap.get(resolvedFilePath) || lookupMetaMap.get(file) || null
      : null;
    const fileUploadsRoot = path.resolve(
      fileMeta?.uploadsRoot || activeUploadsDir || resolveDefaultUploadsRoot(),
    );
    const rootCtx = getRootContext(fileUploadsRoot);
    const realRoot = await getRealRoot(rootCtx, fileUploadsRoot);
    const canonical = await deps.canonicalizeVaultPathAsync(
      fileUploadsRoot,
      resolvedFilePath,
      {
        fsImpl: deps.fsImpl,
        realRoot,
        verifiedDirs: rootCtx.verifiedDirs,
        includeStat: true,
      },
    );
    const relFromUploads =
      canonical.ok && canonical.relFromUploads
        ? canonical.relFromUploads
        : path.relative(fileUploadsRoot, resolvedFilePath).replace(/\\/g, '/');

    return {
      canonical,
      relFromUploads,
      stat: canonical.ok ? canonical.stat || null : null,
      fileUploadsRoot,
      fileMeta,
      resolvedFilePath,
    };
  }

  return {
    metaMap,
    allocatorsByRoot,
    rootContextByPath,
    mergeDeps,
    getRootContext,
    getNameAllocator,
    getSkipEntry,
    prepareDestination,
    resolveFilename,
    finalizeUploadedFile,
  };
}

function getUploadSession(req, deps) {
  if (!req || (typeof req !== 'object' && typeof req !== 'function')) {
    return createUploadSession(deps);
  }
  let session = uploadSessions.get(req);
  if (!session) {
    session = createUploadSession(deps);
    uploadSessions.set(req, session);
  } else if (deps) {
    session.mergeDeps(deps);
  }
  return session;
}

module.exports = {
  createUploadSession,
  getUploadSession,
};
