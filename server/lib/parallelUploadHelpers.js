const fs = require('fs');
const path = require('path');

const TRANSFER_FORBIDDEN_ERROR =
  'Forbidden: transfer belongs to another client';

const DIRECT_WRITE_BATCH_BYTES = 1024 * 1024; // 1 MiB writev batch size

/**
 * Writes all buffers to fileHandle starting at offset, handling partial writev calls.
 */
async function writeBuffersFully(fileHandle, buffers, offset) {
  let remainingBuffers = buffers;
  let currentOffset = offset;
  while (remainingBuffers.length > 0) {
    const { bytesWritten } = await fileHandle.writev(
      remainingBuffers,
      currentOffset,
    );
    if (bytesWritten <= 0) {
      throw new Error('Short write to destination file');
    }
    currentOffset += bytesWritten;
    let toSkip = bytesWritten;
    let idx = 0;
    while (
      idx < remainingBuffers.length &&
      toSkip >= remainingBuffers[idx].length
    ) {
      toSkip -= remainingBuffers[idx].length;
      idx++;
    }
    if (idx >= remainingBuffers.length) {
      break;
    }
    if (toSkip > 0) {
      remainingBuffers = [
        remainingBuffers[idx].subarray(toSkip),
        ...remainingBuffers.slice(idx + 1),
      ];
    } else {
      remainingBuffers = remainingBuffers.slice(idx);
    }
  }
}

/**
 * Streams chunk buffers from a readable stream into an open file handle using
 * batched writev flushes, enforcing maxAllowedBytes, truncation, and optional abort checks.
 */
async function streamChunksToFileHandle({
  stream,
  fileHandle,
  baseOffset = 0,
  maxAllowedBytes,
  batchBytes = DIRECT_WRITE_BATCH_BYTES,
  isTruncated = () => false,
  isAborted = null,
}) {
  let bytesWritten = 0;
  let flushedBytes = 0;
  let pendingBuffers = [];
  let pendingBytes = 0;
  let oversized = false;

  const checkAborted = () => Boolean(isAborted && isAborted());
  const checkTruncated = () => Boolean(isTruncated && isTruncated());

  for await (const chunk of stream) {
    if (checkAborted()) {
      continue;
    }
    if (oversized || checkTruncated()) {
      continue;
    }
    if (bytesWritten + chunk.length > maxAllowedBytes) {
      oversized = true;
      pendingBuffers = [];
      pendingBytes = 0;
      continue;
    }
    pendingBuffers.push(chunk);
    pendingBytes += chunk.length;
    bytesWritten += chunk.length;
    if (pendingBytes >= batchBytes) {
      await writeBuffersFully(
        fileHandle,
        pendingBuffers,
        baseOffset + flushedBytes,
      );
      flushedBytes += pendingBytes;
      pendingBuffers = [];
      pendingBytes = 0;
    }
  }

  if (
    !checkAborted() &&
    !oversized &&
    !checkTruncated() &&
    pendingBuffers.length > 0
  ) {
    await writeBuffersFully(
      fileHandle,
      pendingBuffers,
      baseOffset + flushedBytes,
    );
  }

  return { bytesWritten, oversized };
}

/**
 * Records a completed parallel transfer in completedTransfers and removes
 * safeFileId from activeTransfers, returning the stored completion record.
 */
function recordCompletedParallelTransfer({
  safeFileId,
  transfer,
  file,
  completedTransfers,
  activeTransfers,
  completedAt = Date.now(),
}) {
  const record = {
    clientIp: transfer.clientIp,
    ownerIp: transfer.ownerIp,
    isHost: transfer.isHost,
    deviceId: transfer.deviceId,
    sessionId: transfer.sessionId,
    filename: transfer.filename,
    totalChunks: transfer.totalChunks,
    chunkSize: transfer.chunkSize,
    relativePath: transfer.requestedRelativePath,
    fileSize: transfer.fileSize,
    file,
    completedAt,
  };
  completedTransfers.set(safeFileId, record);
  activeTransfers.delete(safeFileId);
  return record;
}

/**
 * Builds the standard 8-field empty status payload for missing or aborted transfers.
 */
function buildEmptyParallelStatusPayload({ aborted = false } = {}) {
  return {
    exists: false,
    completed: false,
    aborted: Boolean(aborted),
    receivedChunks: [],
    totalChunks: 0,
    chunkSize: 0,
    fileSize: null,
    paused: false,
  };
}

/**
 * Validates rawFileId and resolves owned parallel transfer state across
 * activeTransfers, inflightTransferInits, and completedTransfers in order.
 */
function resolveOwnedParallelTransfer({
  rawFileId,
  req,
  activeTransfers,
  inflightTransferInits,
  completedTransfers,
  validateStrictFileId,
  isTransferOwner,
  stopAtFirst = false,
}) {
  const safeFileId = validateStrictFileId(rawFileId);
  if (!safeFileId) {
    return { ok: false, status: 400, error: 'Invalid fileId format' };
  }

  const active = activeTransfers ? activeTransfers.get(safeFileId) : undefined;
  if (active) {
    if (!isTransferOwner(active, req)) {
      return { ok: false, status: 403, error: TRANSFER_FORBIDDEN_ERROR };
    }
    if (stopAtFirst) {
      return {
        ok: true,
        safeFileId,
        active,
        pendingInit: null,
        completed: null,
      };
    }
  }

  const pendingInit = inflightTransferInits
    ? inflightTransferInits.get(safeFileId)
    : undefined;
  if (pendingInit) {
    if (!isTransferOwner(pendingInit, req)) {
      return { ok: false, status: 403, error: TRANSFER_FORBIDDEN_ERROR };
    }
    if (stopAtFirst) {
      return {
        ok: true,
        safeFileId,
        active: null,
        pendingInit,
        completed: null,
      };
    }
  }

  const completed = completedTransfers
    ? completedTransfers.get(safeFileId)
    : undefined;
  if (completed) {
    if (!isTransferOwner(completed, req)) {
      return { ok: false, status: 403, error: TRANSFER_FORBIDDEN_ERROR };
    }
    if (stopAtFirst) {
      return {
        ok: true,
        safeFileId,
        active: null,
        pendingInit: null,
        completed,
      };
    }
  }

  return {
    ok: true,
    safeFileId,
    active: active || null,
    pendingInit: pendingInit || null,
    completed: completed || null,
  };
}

/**
 * Asserts that req owns the given transfer record, throwing a 403 HTTP error otherwise.
 */
function assertTransferOwner(record, req, isTransferOwner, createHttpError) {
  if (!isTransferOwner(record, req)) {
    throw createHttpError(403, TRANSFER_FORBIDDEN_ERROR);
  }
}

/**
 * Safely unlinks uploaded batch files within their allowed root directories,
 * respecting collision-skip metadata so skipped files are only removed from safeChunksDir.
 */
async function cleanupBatchUploadFiles(
  files,
  { metaMap, activeUploadsDir, safeChunksDir, fsPromises = fs.promises } = {},
) {
  if (!Array.isArray(files) || files.length === 0) {
    return;
  }

  const resolvedChunksDir = safeChunksDir ? path.resolve(safeChunksDir) : null;
  const resolvedActiveUploadsDir = activeUploadsDir
    ? path.resolve(activeUploadsDir)
    : null;

  await Promise.all(
    files.map(async (f) => {
      if (!f || !f.path) return;
      const resolvedPath = path.resolve(f.path);
      const fMeta = metaMap ? metaMap.get(resolvedPath) : null;
      const baseRoot = fMeta?.uploadsRoot || resolvedActiveUploadsDir;
      const fRoot = baseRoot ? path.resolve(baseRoot) : null;
      const skipEntry = metaMap ? metaMap.get(f.filename) : null;
      if (skipEntry && skipEntry.skipped) {
        if (
          resolvedChunksDir &&
          resolvedPath.startsWith(resolvedChunksDir + path.sep)
        ) {
          await fsPromises.unlink(resolvedPath).catch(() => {});
        }
      } else if (fRoot && resolvedPath.startsWith(fRoot + path.sep)) {
        await fsPromises.unlink(resolvedPath).catch(() => {});
      }
    }),
  );
}

module.exports = {
  TRANSFER_FORBIDDEN_ERROR,
  DIRECT_WRITE_BATCH_BYTES,
  writeBuffersFully,
  streamChunksToFileHandle,
  recordCompletedParallelTransfer,
  buildEmptyParallelStatusPayload,
  resolveOwnedParallelTransfer,
  assertTransferOwner,
  cleanupBatchUploadFiles,
};
