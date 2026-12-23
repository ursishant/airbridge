const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const VALID_COLLISION_POLICIES = new Set(['auto_suffix', 'overwrite', 'skip']);
const DEFAULT_COLLISION_POLICY = 'auto_suffix';
const MAX_SUFFIX_ATTEMPTS = 1000;

function normalizeCollisionPolicy(value) {
  if (typeof value === 'string') {
    const clean = value.trim().toLowerCase();
    if (VALID_COLLISION_POLICIES.has(clean)) {
      return clean;
    }
  }
  return DEFAULT_COLLISION_POLICY;
}

function isValidCollisionPolicy(value) {
  return (
    typeof value === 'string' &&
    VALID_COLLISION_POLICIES.has(value.trim().toLowerCase())
  );
}

function formatSuffixedFileName(fileName, counter) {
  const safeBaseName = path.basename(String(fileName || 'file'));
  const ext = path.extname(safeBaseName);
  const base = path.basename(safeBaseName, ext);
  return `${base} (${counter})${ext}`;
}

const DEFAULT_CASE_INSENSITIVE =
  process.platform === 'darwin' || process.platform === 'win32';

function normalizeDirEntryName(name, caseInsensitive) {
  return caseInsensitive ? name.normalize('NFC').toLowerCase() : name;
}

async function readDirNameSetAsync(root, resolvedDir, caseInsensitive) {
  if (resolvedDir !== root && !resolvedDir.startsWith(root + path.sep)) {
    throw Object.assign(new Error('Access denied: Path traversal detected'), {
      httpStatus: 403,
      status: 403,
    });
  }
  const names = new Set();
  try {
    const entries = await fs.promises.readdir(resolvedDir);
    for (const entry of entries) {
      names.add(normalizeDirEntryName(entry, caseInsensitive));
    }
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      throw err;
    }
  }
  return names;
}

/**
 * Atomically places a finalized parallel-upload .part file into its destination
 * according to the active collisionPolicy ('auto_suffix' | 'overwrite' | 'skip').
 */
async function placeParallelFileWithPolicy({
  uploadsRoot,
  partPath,
  targetDir,
  baseName,
  finalDest,
  policy,
  caseInsensitive,
}) {
  const root = path.resolve(uploadsRoot);
  const resolvedPart = path.resolve(partPath);
  const resolvedDir = path.resolve(targetDir);
  const safeBaseName = path.basename(String(baseName || 'file'));
  const resolvedFinal = path.resolve(finalDest);
  const effectivePolicy = normalizeCollisionPolicy(policy);
  const effectiveCaseInsensitive =
    typeof caseInsensitive === 'boolean'
      ? caseInsensitive
      : DEFAULT_CASE_INSENSITIVE;

  if (
    !resolvedPart.startsWith(root + path.sep) ||
    !resolvedFinal.startsWith(root + path.sep) ||
    (resolvedDir !== root && !resolvedDir.startsWith(root + path.sep))
  ) {
    throw Object.assign(new Error('Access denied: Path traversal detected'), {
      httpStatus: 403,
    });
  }

  if (effectivePolicy === 'overwrite') {
    try {
      await fs.promises.rename(resolvedPart, resolvedFinal);
    } catch (renameErr) {
      if (
        renameErr &&
        (renameErr.code === 'EPERM' || renameErr.code === 'EEXIST')
      ) {
        await fs.promises.unlink(resolvedFinal).catch(() => {});
        await fs.promises.rename(resolvedPart, resolvedFinal);
      } else {
        throw renameErr;
      }
    }
    return { finalDest: resolvedFinal, skipped: false, suffixed: false };
  }

  if (effectivePolicy === 'skip') {
    try {
      await fs.promises.link(resolvedPart, resolvedFinal);
      await fs.promises.unlink(resolvedPart).catch(() => {});
      return { finalDest: resolvedFinal, skipped: false, suffixed: false };
    } catch (linkErr) {
      if (linkErr && linkErr.code === 'EEXIST') {
        await fs.promises.unlink(resolvedPart).catch(() => {});
        return { finalDest: resolvedFinal, skipped: true, suffixed: false };
      }
      if (
        linkErr &&
        (linkErr.code === 'EXDEV' ||
          linkErr.code === 'EPERM' ||
          linkErr.code === 'ENOTSUP')
      ) {
        try {
          await fs.promises.lstat(resolvedFinal);
          await fs.promises.unlink(resolvedPart).catch(() => {});
          return { finalDest: resolvedFinal, skipped: true, suffixed: false };
        } catch (statErr) {
          if (statErr && statErr.code === 'ENOENT') {
            await fs.promises.rename(resolvedPart, resolvedFinal);
            return {
              finalDest: resolvedFinal,
              skipped: false,
              suffixed: false,
            };
          }
          throw statErr;
        }
      }
      throw linkErr;
    }
  }

  // Default: 'auto_suffix'
  try {
    await fs.promises.link(resolvedPart, resolvedFinal);
    await fs.promises.unlink(resolvedPart).catch(() => {});
    return { finalDest: resolvedFinal, skipped: false, suffixed: false };
  } catch (initialErr) {
    if (!initialErr || initialErr.code !== 'EEXIST') {
      if (
        initialErr &&
        (initialErr.code === 'EXDEV' ||
          initialErr.code === 'EPERM' ||
          initialErr.code === 'ENOTSUP')
      ) {
        const available = await findAvailableSuffixedNameAsync(
          root,
          resolvedDir,
          safeBaseName,
          { caseInsensitive: effectiveCaseInsensitive },
        );
        await fs.promises.rename(resolvedPart, available.fullPath);
        return {
          finalDest: available.fullPath,
          skipped: false,
          suffixed: available.suffixed,
        };
      }
      throw initialErr;
    }
  }

  const existingNames = await readDirNameSetAsync(
    root,
    resolvedDir,
    effectiveCaseInsensitive,
  );

  for (let counter = 2; counter <= MAX_SUFFIX_ATTEMPTS + 1; counter++) {
    const candidateName = formatSuffixedFileName(safeBaseName, counter);
    const normalizedCandidate = normalizeDirEntryName(
      candidateName,
      effectiveCaseInsensitive,
    );
    if (existingNames.has(normalizedCandidate)) {
      continue;
    }
    const candidatePath = path.resolve(resolvedDir, candidateName);
    if (!candidatePath.startsWith(root + path.sep)) {
      throw Object.assign(new Error('Access denied: Path traversal detected'), {
        httpStatus: 403,
      });
    }
    try {
      await fs.promises.link(resolvedPart, candidatePath);
      await fs.promises.unlink(resolvedPart).catch(() => {});
      return { finalDest: candidatePath, skipped: false, suffixed: true };
    } catch (candidateErr) {
      if (candidateErr && candidateErr.code === 'EEXIST') {
        existingNames.add(normalizedCandidate);
        continue;
      }
      throw candidateErr;
    }
  }

  const ext = path.extname(safeBaseName);
  const base = path.basename(safeBaseName, ext);
  const fallbackPath = path.resolve(
    resolvedDir,
    `${base} (${crypto.randomBytes(4).toString('hex')})${ext}`,
  );
  if (!fallbackPath.startsWith(root + path.sep)) {
    throw Object.assign(new Error('Access denied: Path traversal detected'), {
      httpStatus: 403,
    });
  }
  await fs.promises.rename(resolvedPart, fallbackPath);
  return { finalDest: fallbackPath, skipped: false, suffixed: true };
}

async function pathExistsAsync(targetPath) {
  try {
    await fs.promises.access(targetPath);
    return true;
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return false;
    }
    throw err;
  }
}

/**
 * Finds an available filename in targetDir under uploadsRoot using numbered suffixes
 * (`report (2).pdf`, `report (3).pdf`, ...) via an initial access check and a single
 * directory listing snapshot on collision.
 * Returns { fileName, fullPath, suffixed }.
 */
async function findAvailableSuffixedNameAsync(
  uploadsRoot,
  targetDir,
  fileName,
  options,
) {
  const root = path.resolve(uploadsRoot);
  const resolvedDir = path.resolve(targetDir);
  const safeBaseName = path.basename(String(fileName || 'file'));
  const initialPath = path.resolve(resolvedDir, safeBaseName);
  const effectiveCaseInsensitive =
    options && typeof options.caseInsensitive === 'boolean'
      ? options.caseInsensitive
      : DEFAULT_CASE_INSENSITIVE;

  if (
    (resolvedDir !== root && !resolvedDir.startsWith(root + path.sep)) ||
    !initialPath.startsWith(root + path.sep)
  ) {
    throw Object.assign(new Error('Access denied: Path traversal detected'), {
      status: 403,
    });
  }

  const dirSnapshotCache =
    options && options.dirSnapshotCache instanceof Map
      ? options.dirSnapshotCache
      : null;
  const cacheKey = normalizeDirEntryName(resolvedDir, effectiveCaseInsensitive);
  const normalizedInitial = normalizeDirEntryName(
    safeBaseName,
    effectiveCaseInsensitive,
  );
  let existingNames = dirSnapshotCache
    ? dirSnapshotCache.get(cacheKey) || null
    : null;

  const initialInSnapshot = Boolean(
    existingNames && existingNames.has(normalizedInitial),
  );
  if (!initialInSnapshot && !(await pathExistsAsync(initialPath))) {
    if (existingNames) {
      existingNames.add(normalizedInitial);
    }
    return { fileName: safeBaseName, fullPath: initialPath, suffixed: false };
  }

  if (!existingNames) {
    existingNames = await readDirNameSetAsync(
      root,
      resolvedDir,
      effectiveCaseInsensitive,
    );
    if (dirSnapshotCache) {
      dirSnapshotCache.set(cacheKey, existingNames);
    }
  }

  for (let counter = 2; counter <= MAX_SUFFIX_ATTEMPTS + 1; counter++) {
    const candidateName = formatSuffixedFileName(safeBaseName, counter);
    const candidatePath = path.resolve(resolvedDir, candidateName);
    if (!candidatePath.startsWith(root + path.sep)) {
      throw Object.assign(new Error('Access denied: Path traversal detected'), {
        status: 403,
      });
    }
    const normalizedCandidate = normalizeDirEntryName(
      candidateName,
      effectiveCaseInsensitive,
    );
    if (!existingNames.has(normalizedCandidate)) {
      existingNames.add(normalizedCandidate);
      return {
        fileName: candidateName,
        fullPath: candidatePath,
        suffixed: true,
      };
    }
  }

  const ext = path.extname(safeBaseName);
  const base = path.basename(safeBaseName, ext);
  const fallbackName = `${base} (${crypto.randomBytes(4).toString('hex')})${ext}`;
  const fallbackPath = path.resolve(resolvedDir, fallbackName);
  if (!fallbackPath.startsWith(root + path.sep)) {
    throw Object.assign(new Error('Access denied: Path traversal detected'), {
      status: 403,
    });
  }
  existingNames.add(
    normalizeDirEntryName(fallbackName, effectiveCaseInsensitive),
  );
  return { fileName: fallbackName, fullPath: fallbackPath, suffixed: true };
}

module.exports = {
  VALID_COLLISION_POLICIES,
  DEFAULT_COLLISION_POLICY,
  normalizeCollisionPolicy,
  isValidCollisionPolicy,
  formatSuffixedFileName,
  findAvailableSuffixedNameAsync,
  placeParallelFileWithPolicy,
};
