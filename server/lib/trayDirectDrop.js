'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { PIPE_TTL_MS } = require('./directPipe');
const { hasHiddenPathSegment, realpathNativeAsync } = require('./uploadPaths');

const MAX_STAGE_INPUT_PATHS = 500;
const MAX_STAGE_FILES = 20000;

function hasRawTraversalSegment(inputPath) {
  if (typeof inputPath !== 'string' || !inputPath) return true;
  if (inputPath.includes('\0')) return true;
  return inputPath.split(/[\\/]/).some((segment) => segment === '..');
}

function isSameOrSubpath(parentReal, childReal) {
  if (!parentReal || !childReal) return false;
  if (parentReal === childReal) return true;
  const prefix = parentReal.endsWith(path.sep)
    ? parentReal
    : parentReal + path.sep;
  return childReal.startsWith(prefix);
}

async function walkSourceDir(dirPath, prefixPosix, realUploadsDir, state) {
  const entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  const items = [];

  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    if (entry.isSymbolicLink()) continue;
    const fullPath = path.join(dirPath, entry.name);
    const relPosix = `${prefixPosix}/${entry.name}`;
    const st = await fs.promises.lstat(fullPath);
    if (st.isSymbolicLink()) continue;

    if (st.isDirectory()) {
      if (realUploadsDir) {
        const realEntry = await realpathNativeAsync(fullPath);
        if (
          isSameOrSubpath(realEntry, realUploadsDir) ||
          isSameOrSubpath(realUploadsDir, realEntry)
        ) {
          throw new Error(
            'Access denied: source path overlaps the AirBridge vault directory',
          );
        }
      }
      const subItems = await walkSourceDir(
        fullPath,
        relPosix,
        realUploadsDir,
        state,
      );
      items.push(...subItems);
      continue;
    }

    if (!st.isFile()) continue;
    state.fileCount += 1;
    if (state.fileCount > MAX_STAGE_FILES) {
      throw new Error(
        `Staging limit exceeded (maximum ${MAX_STAGE_FILES} files per request)`,
      );
    }
    items.push({
      sourcePath: fullPath,
      relativePath: relPosix,
      fileName: entry.name,
      size: st.size,
    });
  }

  return items;
}

async function collectDirectDropFiles(rawPaths, uploadsDir) {
  if (!Array.isArray(rawPaths) || rawPaths.length === 0) {
    throw new Error('At least one absolute local path is required');
  }
  if (rawPaths.length > MAX_STAGE_INPUT_PATHS) {
    throw new Error(`Too many paths (maximum ${MAX_STAGE_INPUT_PATHS})`);
  }

  let realUploadsDir = '';
  if (typeof uploadsDir === 'string' && uploadsDir.trim()) {
    const resolvedUploads = path.resolve(uploadsDir);
    try {
      realUploadsDir = await realpathNativeAsync(resolvedUploads);
    } catch {
      realUploadsDir = resolvedUploads;
    }
  }

  const state = { fileCount: 0 };
  const collected = [];

  for (const rawInput of rawPaths) {
    if (typeof rawInput !== 'string' || !rawInput.trim()) {
      throw new Error('Each path must be a non-empty string');
    }
    if (hasRawTraversalSegment(rawInput)) {
      throw new Error('Access denied: Path traversal detected');
    }
    if (!path.isAbsolute(rawInput)) {
      throw new Error('Access denied: only absolute host paths are allowed');
    }
    const resolvedSource = path.resolve(rawInput);
    const baseName = path.basename(resolvedSource);
    if (!baseName || baseName === '.' || baseName === '..') {
      throw new Error('Access denied: invalid source path');
    }
    if (hasHiddenPathSegment(baseName)) {
      throw new Error(
        'Access denied: hidden dot-prefixed paths are not allowed',
      );
    }

    const st = await fs.promises.lstat(resolvedSource);
    if (st.isSymbolicLink()) continue;

    if (realUploadsDir) {
      const realSource = await realpathNativeAsync(resolvedSource);
      if (
        isSameOrSubpath(realSource, realUploadsDir) ||
        isSameOrSubpath(realUploadsDir, realSource)
      ) {
        throw new Error(
          'Access denied: source path overlaps the AirBridge vault directory',
        );
      }
    }

    if (st.isDirectory()) {
      const subItems = await walkSourceDir(
        resolvedSource,
        baseName,
        realUploadsDir,
        state,
      );
      collected.push(...subItems);
      continue;
    }

    if (!st.isFile()) continue;
    state.fileCount += 1;
    if (state.fileCount > MAX_STAGE_FILES) {
      throw new Error(
        `Staging limit exceeded (maximum ${MAX_STAGE_FILES} files per request)`,
      );
    }
    collected.push({
      sourcePath: resolvedSource,
      relativePath: baseName,
      fileName: baseName,
      size: st.size,
    });
  }

  return collected;
}

function createTrayDirectDropHandler({
  directPipeManager,
  hasActiveDevice,
  sendToDevice,
  issueDirectPipeToken,
  getUploadsDir,
  getHostName = () => 'Host',
} = {}) {
  return async function sendDirectDropToPeer({ targetDeviceId, paths, peer }) {
    const peerName =
      (peer && typeof peer.name === 'string' && peer.name.trim()) ||
      targetDeviceId;

    if (
      !targetDeviceId ||
      typeof hasActiveDevice !== 'function' ||
      !hasActiveDevice(targetDeviceId)
    ) {
      return { ok: false, offline: true, peerName };
    }

    let files;
    try {
      const uploadsDir =
        typeof getUploadsDir === 'function' ? getUploadsDir() : '';
      files = await collectDirectDropFiles(paths, uploadsDir);
    } catch (err) {
      return {
        ok: false,
        offline: false,
        peerName,
        error: err && err.message ? err.message : 'Invalid dropped path',
      };
    }

    if (files.length === 0) {
      return {
        ok: false,
        offline: false,
        peerName,
        error: 'No shareable files found',
      };
    }

    const senderName =
      (typeof getHostName === 'function' && getHostName()) || 'Host';
    const batchId =
      files.length > 1 ? `batch_${crypto.randomBytes(8).toString('hex')}` : '';

    const createAndSendOffer = (idx, item) => {
      const fileId = `file_${crypto.randomBytes(6).toString('hex')}`;
      const batch = batchId
        ? {
            id: batchId,
            index: idx + 1,
            total: files.length,
            relativePath: item.relativePath,
            fileId,
          }
        : null;
      const offer = directPipeManager.create({
        senderId: 'host',
        senderName,
        targetId: targetDeviceId,
        filename: item.fileName,
        relativePath:
          item.relativePath !== item.fileName ? item.relativePath : '',
        fileId: batchId || item.relativePath !== item.fileName ? fileId : '',
        contentType: 'application/octet-stream',
        size: item.size,
        batch,
      });
      const downloadToken = issueDirectPipeToken(
        offer.pipeId,
        targetDeviceId,
        PIPE_TTL_MS,
      );
      const delivered = sendToDevice(targetDeviceId, {
        type: 'direct_pipe_offer',
        offer,
        downloadToken,
      });
      if (!delivered) {
        try {
          directPipeManager.decline(offer.pipeId, 'host');
        } catch {}
        return null;
      }
      return offer;
    };

    const streamFile = async (offer, item) => {
      const srcStream = fs.createReadStream(item.sourcePath);
      try {
        await directPipeManager.streamUpload(offer.pipeId, 'host', srcStream);
        await directPipeManager.waitDownload(offer.pipeId);
      } catch {
        // Receiver declined, timed out, or disconnected.
      } finally {
        srcStream.destroy();
      }
    };

    let firstOffer;
    try {
      firstOffer = createAndSendOffer(0, files[0]);
    } catch (err) {
      return {
        ok: false,
        offline: false,
        peerName,
        error: err && err.message ? err.message : 'Failed to create offer',
      };
    }
    if (!firstOffer) {
      return { ok: false, offline: true, peerName };
    }

    // Stream the first file and any remaining batch files asynchronously.
    void (async () => {
      await streamFile(firstOffer, files[0]);
      for (let i = 1; i < files.length; i += 1) {
        if (!hasActiveDevice(targetDeviceId)) break;
        let nextOffer = null;
        try {
          nextOffer = createAndSendOffer(i, files[i]);
        } catch {
          break;
        }
        if (!nextOffer) break;
        await streamFile(nextOffer, files[i]);
      }
    })();

    return {
      ok: true,
      offline: false,
      peerName,
      count: files.length,
      firstFileName: files[0].fileName,
      pipeId: firstOffer.pipeId,
    };
  };
}

module.exports = {
  collectDirectDropFiles,
  createTrayDirectDropHandler,
};
