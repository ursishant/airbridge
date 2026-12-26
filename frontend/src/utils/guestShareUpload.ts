import { chunkFileArray, partitionHiddenFiles, type TraversedFile } from './folderUpload';

export const MAX_GUEST_UPLOAD_FILES = 200;
export const GUEST_LARGE_FILE_THRESHOLD = 16 * 1024 * 1024; // 16 MB

export type GuestUploadItemStatus = 'staged' | 'queued' | 'uploading' | 'paused' | 'completed' | 'canceled';

export interface GuestUploadItemProgress {
  status: GuestUploadItemStatus;
  loadedBytes: number;
  totalBytes: number;
  percent: number;
  fileId?: string;
  confirmedChunks?: number[];
  totalChunks?: number;
}

export interface GuestUploadProgress {
  loaded: number;
  total: number;
  percent: number;
  speedBytesPerSec: number | null;
  remainingSeconds: number | null;
  batchIndex?: number;
  totalBatches?: number;
}

export interface GuestUploadSelectionSummary {
  fileCount: number;
  folderCount: number;
  commonRootFolder: string | null;
  totalBytes: number;
}

export interface GuestStageResult {
  nextFiles: TraversedFile[];
  addedCount: number;
  skippedHiddenCount: number;
  limitExceeded: boolean;
  attemptedTotal: number;
}

export type GuestUploadOutcome =
  | { status: 'ok'; uploadedCount: number }
  | { status: 'aborted'; uploadedCount?: number; itemProgress?: GuestUploadItemProgress[] }
  | { status: 'gone'; errorStatus: 'not_found' | 'revoked' | 'expired' | 'exhausted' | 'unavailable' | 'error'; message: string }
  | { status: 'error'; message: string; resumable?: boolean; uploadedCount?: number; itemProgress?: GuestUploadItemProgress[] };

export interface GuestUploadXhrHandle {
  promise: Promise<GuestUploadOutcome>;
  abort: () => void;
}

export interface UploadGuestFilesXhrParams {
  url: string;
  items: TraversedFile[];
  accessToken?: string;
  approvalToken?: string;
  onProgress?: (progress: GuestUploadProgress) => void;
  now?: () => number;
}

export interface UploadGuestFilesBatchedXhrParams {
  url: string;
  items: TraversedFile[];
  accessToken?: string;
  approvalToken?: string;
  resolveApprovalToken?: (batch: TraversedFile[], batchIndex: number, totalBatches: number) => Promise<string | null>;
  batchSize?: number;
  onProgress?: (progress: GuestUploadProgress) => void;
  onItemStatuses?: (statuses: GuestUploadItemStatus[]) => void;
  now?: () => number;
}

/**
 * Summarizes staged files with folder count, optional shared root folder name,
 * and total byte count for the staging queue and progress header.
 */
export function summarizeGuestUploadSelection(items: TraversedFile[]): GuestUploadSelectionSummary {
  let totalBytes = 0;
  const folderPaths = new Set<string>();
  const topLevelFolders = new Set<string>();

  for (const item of items) {
    totalBytes += item.file.size;
    const normalized = (item.relativePath || item.file.name || '').replace(/\\/g, '/');
    const lastSlash = normalized.lastIndexOf('/');
    if (lastSlash > 0) {
      folderPaths.add(normalized.slice(0, lastSlash));
    }
    const firstSlash = normalized.indexOf('/');
    topLevelFolders.add(firstSlash > 0 ? normalized.slice(0, firstSlash) : '');
  }

  let commonRootFolder: string | null = null;
  if (items.length > 0 && topLevelFolders.size === 1 && !topLevelFolders.has('')) {
    commonRootFolder = [...topLevelFolders][0] || null;
  }

  return {
    fileCount: items.length,
    folderCount: folderPaths.size,
    commonRootFolder,
    totalBytes,
  };
}

/**
 * Derives per-item transfer statuses across chunked batches based on
 * completed batches and the active batch's uploaded byte offset.
 */
export function deriveGuestUploadItemStatuses(
  items: TraversedFile[],
  activeBatchIndex: number,
  batchSize: number,
  batchLoadedBytes: number,
  batchTotalBytes: number
): GuestUploadItemStatus[] {
  const safeBatchSize = Math.max(1, batchSize);
  const activeStart = activeBatchIndex * safeBatchSize;
  const activeEnd = Math.min(items.length, activeStart + safeBatchSize);
  const statuses: GuestUploadItemStatus[] = new Array(items.length).fill('queued');

  for (let i = 0; i < Math.min(activeStart, items.length); i++) {
    statuses[i] = 'completed';
  }

  if (activeStart >= items.length) {
    return statuses;
  }

  let activeFilesTotal = 0;
  for (let i = activeStart; i < activeEnd; i++) {
    activeFilesTotal += items[i].file.size;
  }

  const effectiveLoaded =
    batchTotalBytes > 0 && activeFilesTotal > 0
      ? Math.min(activeFilesTotal, (Math.max(0, batchLoadedBytes) / batchTotalBytes) * activeFilesTotal)
      : Math.max(0, batchLoadedBytes);

  let cumulative = 0;
  let uploadingAssigned = false;

  for (let i = activeStart; i < activeEnd; i++) {
    const fileSize = items[i].file.size;
    const isLastInBatch = i === activeEnd - 1;

    if (!uploadingAssigned) {
      if (fileSize > 0 && effectiveLoaded >= cumulative + fileSize && !isLastInBatch) {
        statuses[i] = 'completed';
      } else {
        statuses[i] = 'uploading';
        uploadingAssigned = true;
      }
    } else {
      statuses[i] = 'queued';
    }
    cumulative += fileSize;
  }

  return statuses;
}

/**
 * Stages incoming files/folders for guest receive-link uploads:
 * - Filters out dot-prefixed hidden entries via partitionHiddenFiles so the server
 *   does not reject the batch with HTTP 403.
 * - Optionally enforces a maxFiles cap (default 200 for single-use links; pass Infinity for multi-use).
 */
export function stageGuestUploadFiles(
  existing: TraversedFile[],
  incoming: TraversedFile[],
  maxFiles: number = MAX_GUEST_UPLOAD_FILES
): GuestStageResult {
  const { shareable, skippedHidden } = partitionHiddenFiles(incoming);
  const attemptedTotal = existing.length + shareable.length;

  if (Number.isFinite(maxFiles) && attemptedTotal > maxFiles) {
    return {
      nextFiles: existing,
      addedCount: 0,
      skippedHiddenCount: skippedHidden.length,
      limitExceeded: true,
      attemptedTotal,
    };
  }

  return {
    nextFiles: shareable.length > 0 ? [...existing, ...shareable] : existing,
    addedCount: shareable.length,
    skippedHiddenCount: skippedHidden.length,
    limitExceeded: false,
    attemptedTotal,
  };
}

/**
 * Computes smoothed transfer speed using an exponential moving average (EMA)
 * while matching exact average speed on the first qualifying sample.
 */
function computeSmoothedSpeedBytesPerSec(
  prevSpeed: number | null,
  deltaBytes: number,
  deltaMs: number,
  totalLoaded: number,
  totalElapsedMs: number
): number | null {
  if (prevSpeed === null) {
    if (Number.isFinite(totalElapsedMs) && totalElapsedMs >= 100 && totalLoaded > 0) {
      const avg = totalLoaded / (totalElapsedMs / 1000);
      return Number.isFinite(avg) && avg > 0 ? avg : null;
    }
    return null;
  }

  if (Number.isFinite(deltaMs) && deltaMs >= 100 && deltaBytes > 0) {
    const instant = deltaBytes / (deltaMs / 1000);
    if (Number.isFinite(instant) && instant > 0) {
      return 0.35 * instant + 0.65 * prevSpeed;
    }
  }

  return prevSpeed;
}

/**
 * Computes overall upload percentage, throughput, and estimated remaining time.
 */
export function computeGuestUploadProgress(
  loaded: number,
  total: number,
  elapsedMs: number,
  smoothedSpeedOverride?: number | null
): GuestUploadProgress {
  const safeLoaded = Number.isFinite(loaded) && loaded > 0 ? loaded : 0;
  const safeTotal = Number.isFinite(total) && total > 0 ? total : 0;
  const percent = safeTotal > 0 ? Math.min(100, Math.max(0, Math.round((safeLoaded / safeTotal) * 100))) : 0;

  let speedBytesPerSec: number | null = null;
  let remainingSeconds: number | null = null;

  if (typeof smoothedSpeedOverride === 'number' && Number.isFinite(smoothedSpeedOverride) && smoothedSpeedOverride > 0) {
    speedBytesPerSec = smoothedSpeedOverride;
  } else if (Number.isFinite(elapsedMs) && elapsedMs >= 100 && safeLoaded > 0) {
    const rate = safeLoaded / (elapsedMs / 1000);
    if (Number.isFinite(rate) && rate > 0) {
      speedBytesPerSec = rate;
    }
  }

  if (speedBytesPerSec !== null && safeTotal > 0) {
    const remainingBytes = Math.max(0, safeTotal - safeLoaded);
    remainingSeconds = remainingBytes > 0 ? remainingBytes / speedBytesPerSec : 0;
  }

  return {
    loaded: safeLoaded,
    total: safeTotal,
    percent,
    speedBytesPerSec,
    remainingSeconds,
  };
}

/**
 * Formats estimated remaining seconds into compact guest-friendly copy (e.g. "4s left", "1m 12s left").
 */
export function formatGuestUploadEta(remainingSeconds: number | null): string {
  if (remainingSeconds === null || !Number.isFinite(remainingSeconds) || remainingSeconds < 0) {
    return '';
  }
  if (remainingSeconds === 0) {
    return '0s left';
  }
  if (remainingSeconds < 1) {
    return '<1s left';
  }
  const rounded = Math.ceil(remainingSeconds);
  if (rounded < 60) {
    return `${rounded}s left`;
  }
  const mins = Math.floor(rounded / 60);
  const secs = rounded % 60;
  if (mins < 60) {
    return secs > 0 ? `${mins}m ${secs}s left` : `${mins}m left`;
  }
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours}h ${remMins}m left` : `${hours}h left`;
}

/**
 * Uploads staged guest files in a single multipart XMLHttpRequest to /api/share/:token/upload.
 * Appends JSON-encoded relative paths before files so multer's shareDropStorage preserves nested folders.
 */
export function uploadGuestFilesXhr({
  url,
  items,
  accessToken,
  approvalToken,
  onProgress,
  now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now()),
}: UploadGuestFilesXhrParams): GuestUploadXhrHandle {
  const xhr = new XMLHttpRequest();
  const totalBytes = items.reduce((sum, item) => sum + item.file.size, 0);
  const startedAt = now();
  let smoothedSpeed: number | null = null;
  let lastSampleLoaded = 0;
  let lastSampleTime = startedAt;

  const promise = new Promise<GuestUploadOutcome>((resolve) => {
    let settled = false;
    const finish = (outcome: GuestUploadOutcome) => {
      if (settled) return;
      settled = true;
      resolve(outcome);
    };

    xhr.open('POST', url, true);
    xhr.setRequestHeader('Accept', 'application/json');
    if (accessToken) {
      xhr.setRequestHeader('x-airbridge-share-access', accessToken);
    }
    if (approvalToken) {
      xhr.setRequestHeader('x-airbridge-share-approval', approvalToken);
    }

    if (xhr.upload) {
      xhr.upload.onprogress = (event) => {
        if (settled || !onProgress) return;
        const currentTime = now();
        const effectiveTotal = event.lengthComputable && event.total > 0 ? event.total : totalBytes;
        const deltaBytes = event.loaded - lastSampleLoaded;
        const deltaMs = currentTime - lastSampleTime;
        const nextSpeed = computeSmoothedSpeedBytesPerSec(
          smoothedSpeed,
          deltaBytes,
          deltaMs,
          event.loaded,
          currentTime - startedAt
        );
        if (nextSpeed !== null) {
          smoothedSpeed = nextSpeed;
        }
        if (deltaMs >= 100 && deltaBytes > 0) {
          lastSampleLoaded = event.loaded;
          lastSampleTime = currentTime;
        }
        const progress = computeGuestUploadProgress(
          event.loaded,
          effectiveTotal,
          currentTime - startedAt,
          smoothedSpeed
        );
        onProgress(progress);
      };
    }

    xhr.onload = () => {
      let data: Record<string, unknown> = {};
      try {
        data = JSON.parse(xhr.responseText || '{}') as Record<string, unknown>;
      } catch {
        data = {};
      }

      if (xhr.status === 410 || xhr.status === 404) {
        const rawStatus = typeof data.status === 'string' ? data.status : undefined;
        const errorStatus =
          rawStatus === 'not_found' ||
          rawStatus === 'revoked' ||
          rawStatus === 'expired' ||
          rawStatus === 'exhausted' ||
          rawStatus === 'unavailable' ||
          rawStatus === 'error'
            ? rawStatus
            : xhr.status === 404
              ? 'not_found'
              : 'expired';
        finish({
          status: 'gone',
          errorStatus,
          message: typeof data.error === 'string' && data.error ? data.error : 'This share link is no longer active',
        });
        return;
      }

      if (xhr.status < 200 || xhr.status >= 300) {
        finish({
          status: 'error',
          message: typeof data.error === 'string' && data.error ? data.error : 'Upload failed',
        });
        return;
      }

      const uploadedCount = Number(data.uploadedCount) || items.length;
      finish({ status: 'ok', uploadedCount });
    };

    xhr.onerror = () => {
      finish({ status: 'error', message: 'Upload failed. Check your connection and try again.' });
    };

    xhr.onabort = () => {
      finish({ status: 'aborted' });
    };

    const formData = new FormData();
    const paths = items.map((item) => item.relativePath);
    // Append paths before files so multer's shareDropStorage sees req.body.paths on the first file.
    formData.append('paths', JSON.stringify(paths));
    for (const item of items) {
      formData.append('files', item.file, item.relativePath);
    }

    xhr.send(formData);
  });

  return {
    promise,
    abort: () => {
      xhr.abort();
    },
  };
}

/**
 * Uploads staged guest files across 200-file batches via chunkFileArray while
 * aggregating byte progress, smoothed transfer speed, ETA, and per-item status
 * under one unified progress bar and single abort handle.
 */
export function uploadGuestFilesBatchedXhr({
  url,
  items,
  accessToken,
  approvalToken,
  resolveApprovalToken,
  batchSize = MAX_GUEST_UPLOAD_FILES,
  onProgress,
  onItemStatuses,
  now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now()),
}: UploadGuestFilesBatchedXhrParams): GuestUploadXhrHandle {
  const safeBatchSize = Math.max(1, batchSize);
  const batches = chunkFileArray(items, safeBatchSize);
  const totalBytes = items.reduce((sum, item) => sum + item.file.size, 0);
  const startedAt = now();

  let aborted = false;
  let activeAbort: (() => void) | null = null;
  let completedBytes = 0;
  let totalUploadedCount = 0;
  let smoothedSpeed: number | null = null;
  let lastSampleLoaded = 0;
  let lastSampleTime = startedAt;

  const promise = (async (): Promise<GuestUploadOutcome> => {
    if (batches.length === 0) {
      return { status: 'ok', uploadedCount: 0 };
    }

    for (let batchIndex = 0; batchIndex < batches.length; batchIndex++) {
      if (aborted) {
        return { status: 'aborted', uploadedCount: totalUploadedCount };
      }

      const batch = batches[batchIndex];
      const batchBytes = batch.reduce((sum, item) => sum + item.file.size, 0);

      let activeApprovalToken = approvalToken;
      if (resolveApprovalToken) {
        const resolved = await resolveApprovalToken(batch, batchIndex, batches.length);
        if (aborted) {
          return { status: 'aborted', uploadedCount: totalUploadedCount };
        }
        if (resolved === null) {
          return { status: 'aborted', uploadedCount: totalUploadedCount };
        }
        activeApprovalToken = resolved;
      }

      onItemStatuses?.(deriveGuestUploadItemStatuses(items, batchIndex, safeBatchSize, 0, batchBytes));

      const handle = uploadGuestFilesXhr({
        url,
        items: batch,
        accessToken,
        approvalToken: activeApprovalToken,
        now,
        onProgress: (batchProgress) => {
          if (aborted) return;
          const currentTime = now();
          const scaledBatchLoaded =
            batchProgress.total > 0 && batchBytes > 0
              ? Math.min(batchBytes, (batchProgress.loaded / batchProgress.total) * batchBytes)
              : Math.min(batchBytes, batchProgress.loaded);
          const aggregateLoaded = Math.min(totalBytes, completedBytes + scaledBatchLoaded);

          const deltaBytes = aggregateLoaded - lastSampleLoaded;
          const deltaMs = currentTime - lastSampleTime;
          const nextSpeed = computeSmoothedSpeedBytesPerSec(
            smoothedSpeed,
            deltaBytes,
            deltaMs,
            aggregateLoaded,
            currentTime - startedAt
          );
          if (nextSpeed !== null) {
            smoothedSpeed = nextSpeed;
          }
          if (deltaMs >= 100 && deltaBytes > 0) {
            lastSampleLoaded = aggregateLoaded;
            lastSampleTime = currentTime;
          }

          const aggregateProgress = computeGuestUploadProgress(
            aggregateLoaded,
            totalBytes,
            currentTime - startedAt,
            smoothedSpeed
          );

          onProgress?.({
            ...aggregateProgress,
            batchIndex,
            totalBatches: batches.length,
          });
          onItemStatuses?.(
            deriveGuestUploadItemStatuses(
              items,
              batchIndex,
              safeBatchSize,
              batchProgress.loaded,
              batchProgress.total
            )
          );
        },
      });

      activeAbort = handle.abort;
      const outcome = await handle.promise;
      if (activeAbort === handle.abort) {
        activeAbort = null;
      }

      if (outcome.status === 'aborted' || aborted) {
        return { status: 'aborted', uploadedCount: totalUploadedCount };
      }
      if (outcome.status !== 'ok') {
        return outcome;
      }

      totalUploadedCount += outcome.uploadedCount;
      completedBytes = Math.min(totalBytes, completedBytes + batchBytes);

      const currentTime = now();
      const aggregateProgress = computeGuestUploadProgress(
        completedBytes,
        totalBytes,
        currentTime - startedAt,
        smoothedSpeed
      );
      onProgress?.({
        ...aggregateProgress,
        batchIndex,
        totalBatches: batches.length,
      });

      const completedStatuses = deriveGuestUploadItemStatuses(
        items,
        batchIndex + 1,
        safeBatchSize,
        0,
        0
      );
      onItemStatuses?.(completedStatuses);
    }

    return { status: 'ok', uploadedCount: totalUploadedCount };
  })();

  return {
    promise,
    abort: () => {
      aborted = true;
      activeAbort?.();
    },
  };
}

/**
 * Returns mobile-safe chunk size (2 MB to 8 MB) matching getOptimalChunkSize in chunkedUpload.ts.
 */
export function getGuestChunkSize(fileSize: number): number {
  if (fileSize >= 256 * 1024 * 1024) return 8 * 1024 * 1024;
  if (fileSize >= 64 * 1024 * 1024) return 4 * 1024 * 1024;
  return 2 * 1024 * 1024;
}

export function createGuestTransferId(prefix = 'g'): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID().replace(/-/g, '')}`;
  }
  const rand = Math.random().toString(36).slice(2, 12);
  return `${prefix}_${Date.now().toString(36)}_${rand}`;
}

export interface AbortGuestChunkedUploadParams {
  chunkBaseUrl: string;
  fileIds: string[];
  sessionId?: string | null;
  accessToken?: string;
  approvalToken?: string;
}

/**
 * Calls the scoped guest chunk abort endpoint to remove uncompleted temporary chunks on the server.
 */
export async function abortGuestChunkedUpload({
  chunkBaseUrl,
  fileIds,
  sessionId,
  accessToken,
  approvalToken,
}: AbortGuestChunkedUploadParams): Promise<void> {
  const validIds = fileIds.filter((id) => typeof id === 'string' && id.trim().length >= 8);
  if (validIds.length === 0 && !sessionId) return;

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
  if (accessToken) headers['x-airbridge-share-access'] = accessToken;
  if (approvalToken) headers['x-airbridge-share-approval'] = approvalToken;

  try {
    await fetch(`${chunkBaseUrl}/abort`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        fileIds: validIds,
        ...(sessionId ? { sessionId } : {}),
      }),
    });
  } catch {
    // Best-effort server cleanup; abandoned chunks are also reaped automatically by chunkReaper.
  }
}

interface GuestChunkXhrResult {
  kind: 'ok' | 'aborted' | 'gone' | 'transient_error' | 'fatal_error';
  status?: number;
  errorStatus?: 'not_found' | 'revoked' | 'expired' | 'exhausted' | 'unavailable' | 'error';
  message?: string;
  completed?: boolean;
  receivedChunks?: number[];
}

function parseGoneErrorStatus(
  httpStatus: number,
  rawStatus: unknown
): 'not_found' | 'revoked' | 'expired' | 'exhausted' | 'unavailable' | 'error' {
  if (
    rawStatus === 'not_found' ||
    rawStatus === 'revoked' ||
    rawStatus === 'expired' ||
    rawStatus === 'exhausted' ||
    rawStatus === 'unavailable' ||
    rawStatus === 'error'
  ) {
    return rawStatus;
  }
  return httpStatus === 404 ? 'not_found' : 'expired';
}

function uploadSingleGuestChunkXhr({
  chunkBaseUrl,
  fileId,
  sessionId,
  relativePath,
  fileSize,
  mimetype,
  chunkIndex,
  totalChunks,
  chunkSize,
  chunkBlob,
  accessToken,
  approvalToken,
  onChunkProgress,
}: {
  chunkBaseUrl: string;
  fileId: string;
  sessionId: string;
  relativePath: string;
  fileSize: number;
  mimetype: string;
  chunkIndex: number;
  totalChunks: number;
  chunkSize: number;
  chunkBlob: Blob;
  accessToken?: string;
  approvalToken?: string;
  onChunkProgress?: (loaded: number, total: number) => void;
}): { promise: Promise<GuestChunkXhrResult>; abort: () => void } {
  const xhr = new XMLHttpRequest();

  const promise = new Promise<GuestChunkXhrResult>((resolve) => {
    let settled = false;
    const finish = (res: GuestChunkXhrResult) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };

    xhr.open('POST', chunkBaseUrl, true);
    xhr.setRequestHeader('Accept', 'application/json');
    if (accessToken) xhr.setRequestHeader('x-airbridge-share-access', accessToken);
    if (approvalToken) xhr.setRequestHeader('x-airbridge-share-approval', approvalToken);

    if (xhr.upload && onChunkProgress) {
      xhr.upload.onprogress = (event) => {
        if (settled) return;
        const effectiveTotal = event.lengthComputable && event.total > 0 ? event.total : chunkBlob.size;
        onChunkProgress(event.loaded, effectiveTotal);
      };
    }

    xhr.onload = () => {
      let data: Record<string, unknown> = {};
      try {
        data = JSON.parse(xhr.responseText || '{}') as Record<string, unknown>;
      } catch {
        data = {};
      }

      if (xhr.status === 410 || xhr.status === 404) {
        finish({
          kind: 'gone',
          status: xhr.status,
          errorStatus: parseGoneErrorStatus(xhr.status, data.status),
          message:
            typeof data.error === 'string' && data.error
              ? data.error
              : 'This share link is no longer active',
        });
        return;
      }

      if (xhr.status === 429 || xhr.status === 502 || xhr.status === 503 || xhr.status === 504 || xhr.status === 0) {
        finish({
          kind: 'transient_error',
          status: xhr.status,
          message:
            typeof data.error === 'string' && data.error
              ? data.error
              : 'Connection interrupted. Resume when back online.',
        });
        return;
      }

      if (xhr.status < 200 || xhr.status >= 300) {
        finish({
          kind: 'fatal_error',
          status: xhr.status,
          message: typeof data.error === 'string' && data.error ? data.error : 'Upload failed',
        });
        return;
      }

      const receivedChunks = Array.isArray(data.receivedChunks)
        ? data.receivedChunks.filter((n): n is number => typeof n === 'number' && Number.isInteger(n))
        : undefined;
      finish({
        kind: 'ok',
        status: xhr.status,
        completed: Boolean(data.completed),
        receivedChunks,
      });
    };

    xhr.onerror = () => {
      finish({
        kind: 'transient_error',
        message: 'Connection lost during upload. Tap Resume Upload to continue.',
      });
    };

    xhr.ontimeout = () => {
      finish({
        kind: 'transient_error',
        message: 'Connection timed out during upload. Tap Resume Upload to continue.',
      });
    };

    xhr.onabort = () => {
      finish({ kind: 'aborted' });
    };

    const formData = new FormData();
    formData.append('fileId', fileId);
    formData.append('sessionId', sessionId);
    formData.append('relativePath', relativePath);
    formData.append('fileSize', String(fileSize));
    formData.append('mimetype', mimetype || 'application/octet-stream');
    formData.append('chunkIndex', String(chunkIndex));
    formData.append('totalChunks', String(totalChunks));
    formData.append('chunkSize', String(chunkSize));
    formData.append('chunk', chunkBlob, `chunk_${chunkIndex}.bin`);

    xhr.send(formData);
  });

  return {
    promise,
    abort: () => {
      xhr.abort();
    },
  };
}

function computeConfirmedBytesForFile(
  fileSize: number,
  chunkSize: number,
  totalChunks: number,
  confirmedChunks: Set<number>
): number {
  if (fileSize <= 0) return confirmedChunks.size > 0 ? 0 : 0;
  let bytes = 0;
  for (const idx of confirmedChunks) {
    if (idx < 0 || idx >= totalChunks) continue;
    const start = idx * chunkSize;
    const end = Math.min(fileSize, start + chunkSize);
    bytes += Math.max(0, end - start);
  }
  return Math.min(fileSize, bytes);
}

export interface UploadGuestFilesResumableParams {
  uploadUrl: string;
  chunkBaseUrl: string;
  items: TraversedFile[];
  sessionId?: string;
  initialItemProgress?: GuestUploadItemProgress[];
  accessToken?: string;
  approvalToken?: string;
  largeFileThreshold?: number;
  chunkSizeOverride?: number;
  maxChunkRetries?: number;
  retryBaseDelayMs?: number;
  onProgress?: (progress: GuestUploadProgress) => void;
  onItemStatuses?: (statuses: GuestUploadItemStatus[]) => void;
  onItemProgress?: (items: GuestUploadItemProgress[]) => void;
  now?: () => number;
}

/**
 * Resumable guest upload orchestrator:
 * - For small-only fresh selections (all files <= largeFileThreshold and no prior chunk state),
 *   uses the fast batched multipart endpoint while preserving per-file statuses on error.
 * - Whenever any file exceeds largeFileThreshold (default 16 MB) or resuming a chunked transfer,
 *   splits large files into mobile-safe 2–8 MB chunks, retries transient errors with backoff,
 *   queries confirmed chunks on resume, and preserves completed files + partial offsets on disconnect.
 */
export function uploadGuestFilesResumable({
  uploadUrl,
  chunkBaseUrl,
  items,
  sessionId: providedSessionId,
  initialItemProgress,
  accessToken,
  approvalToken,
  largeFileThreshold = GUEST_LARGE_FILE_THRESHOLD,
  chunkSizeOverride,
  maxChunkRetries = 3,
  retryBaseDelayMs = 500,
  onProgress,
  onItemStatuses,
  onItemProgress,
  now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now()),
}: UploadGuestFilesResumableParams): GuestUploadXhrHandle {
  const sessionId = providedSessionId || createGuestTransferId('gsess');
  const totalBytes = items.reduce((sum, item) => sum + item.file.size, 0);
  const startedAt = now();

  const itemStates: GuestUploadItemProgress[] = items.map((item, idx) => {
    const prev = initialItemProgress?.[idx];
    if (prev && prev.totalBytes === item.file.size) {
      return {
        ...prev,
        confirmedChunks: prev.confirmedChunks ? [...prev.confirmedChunks] : undefined,
      };
    }
    return {
      status: 'queued',
      loadedBytes: 0,
      totalBytes: item.file.size,
      percent: 0,
    };
  });

  let aborted = false;
  let activeAbort: (() => void) | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let resolveRetryWait: (() => void) | null = null;
  let smoothedSpeed: number | null = null;
  let lastSampleLoaded = itemStates.reduce((sum, s) => sum + s.loadedBytes, 0);
  let lastSampleTime = startedAt;

  const emitSnapshots = (currentLoaded?: number) => {
    const aggregateLoaded = Math.min(
      totalBytes,
      currentLoaded ?? itemStates.reduce((sum, s) => sum + s.loadedBytes, 0)
    );
    const currentTime = now();
    const deltaBytes = aggregateLoaded - lastSampleLoaded;
    const deltaMs = currentTime - lastSampleTime;
    const nextSpeed = computeSmoothedSpeedBytesPerSec(
      smoothedSpeed,
      deltaBytes,
      deltaMs,
      aggregateLoaded,
      currentTime - startedAt
    );
    if (nextSpeed !== null) {
      smoothedSpeed = nextSpeed;
    }
    if (deltaMs >= 100 && deltaBytes > 0) {
      lastSampleLoaded = aggregateLoaded;
      lastSampleTime = currentTime;
    }
    const progress = computeGuestUploadProgress(
      aggregateLoaded,
      totalBytes,
      currentTime - startedAt,
      smoothedSpeed
    );
    onProgress?.(progress);
    onItemStatuses?.(itemStates.map((s) => s.status));
    onItemProgress?.(itemStates.map((s) => ({ ...s, confirmedChunks: s.confirmedChunks ? [...s.confirmedChunks] : undefined })));
  };

  const sleepAbortable = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      if (aborted || ms <= 0) {
        resolve();
        return;
      }
      resolveRetryWait = resolve;
      retryTimer = setTimeout(() => {
        retryTimer = null;
        resolveRetryWait = null;
        resolve();
      }, ms);
    });

  const hasLargeOrChunkedItem =
    items.some((item) => item.file.size > largeFileThreshold) ||
    itemStates.some((s) => Boolean(s.fileId));

  const promise = (async (): Promise<GuestUploadOutcome> => {
    if (items.length === 0) {
      return { status: 'ok', uploadedCount: 0 };
    }

    // Fast path for small-only batches without chunk state
    if (!hasLargeOrChunkedItem) {
      const remainingIndices: number[] = [];
      const remainingItems: TraversedFile[] = [];
      let completedCount = 0;
      for (let i = 0; i < items.length; i++) {
        if (itemStates[i].status === 'completed') {
          completedCount += 1;
        } else {
          remainingIndices.push(i);
          remainingItems.push(items[i]);
        }
      }
      if (remainingItems.length === 0) {
        return { status: 'ok', uploadedCount: completedCount };
      }

      const handle = uploadGuestFilesBatchedXhr({
        url: uploadUrl,
        items: remainingItems,
        accessToken,
        approvalToken,
        batchSize: MAX_GUEST_UPLOAD_FILES,
        now,
        onProgress: (batchProg) => {
          const completedBytesBefore = itemStates.reduce(
            (sum, s, idx) => (remainingIndices.includes(idx) ? sum : sum + s.loadedBytes),
            0
          );
          emitSnapshots(completedBytesBefore + batchProg.loaded);
        },
        onItemStatuses: (subStatuses) => {
          for (let j = 0; j < remainingIndices.length; j++) {
            const origIdx = remainingIndices[j];
            const st = subStatuses[j] || 'queued';
            itemStates[origIdx].status = st;
            if (st === 'completed') {
              itemStates[origIdx].loadedBytes = itemStates[origIdx].totalBytes;
              itemStates[origIdx].percent = 100;
            }
          }
          onItemStatuses?.(itemStates.map((s) => s.status));
          onItemProgress?.(itemStates.map((s) => ({ ...s })));
        },
      });
      activeAbort = handle.abort;
      const outcome = await handle.promise;
      if (activeAbort === handle.abort) activeAbort = null;

      if (outcome.status === 'ok') {
        for (const s of itemStates) {
          s.status = 'completed';
          s.loadedBytes = s.totalBytes;
          s.percent = 100;
        }
        emitSnapshots(totalBytes);
        return { status: 'ok', uploadedCount: completedCount + outcome.uploadedCount };
      }
      if (outcome.status === 'aborted') {
        const persisted = completedCount + (outcome.uploadedCount ?? 0);
        for (let i = 0; i < itemStates.length; i++) {
          if (itemStates[i].status !== 'completed') {
            itemStates[i].status = 'canceled';
          }
        }
        emitSnapshots();
        return {
          status: 'aborted',
          uploadedCount: persisted,
          itemProgress: itemStates.map((s) => ({ ...s })),
        };
      }
      if (outcome.status === 'gone') {
        return outcome;
      }
      // Preserve completed items and mark active item paused on network error
      const isNetworkErr = /connection|network|try again/i.test(outcome.message);
      for (let i = 0; i < itemStates.length; i++) {
        if (itemStates[i].status === 'uploading') {
          itemStates[i].status = isNetworkErr ? 'paused' : 'queued';
        }
      }
      emitSnapshots();
      return {
        status: 'error',
        message: outcome.message,
        resumable: isNetworkErr,
        uploadedCount: completedCount,
        itemProgress: itemStates.map((s) => ({ ...s })),
      };
    }

    // Resumable chunked path
    let completedFilesCount = itemStates.filter((s) => s.status === 'completed').length;

    const queryChunkStatus = async (
      fileId: string
    ): Promise<{ completed: boolean; receivedChunks: number[]; aborted: boolean } | null> => {
      const headers: Record<string, string> = { Accept: 'application/json' };
      if (accessToken) headers['x-airbridge-share-access'] = accessToken;
      try {
        const res = await fetch(`${chunkBaseUrl}/${encodeURIComponent(fileId)}/status`, {
          method: 'GET',
          headers,
        });
        if (!res.ok) return null;
        const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        const receivedChunks = Array.isArray(data.receivedChunks)
          ? data.receivedChunks.filter((n): n is number => typeof n === 'number' && Number.isInteger(n))
          : [];
        return {
          completed: Boolean(data.completed),
          receivedChunks,
          aborted: Boolean(data.aborted),
        };
      } catch {
        return null;
      }
    };

    for (let i = 0; i < items.length; i++) {
      if (aborted) {
        return {
          status: 'aborted',
          uploadedCount: completedFilesCount,
          itemProgress: itemStates.map((s) => ({ ...s })),
        };
      }

      if (itemStates[i].status === 'completed') {
        continue;
      }

      const item = items[i];
      const fileSize = item.file.size;
      const effectiveChunkSize =
        fileSize === 0
          ? 0
          : chunkSizeOverride && chunkSizeOverride > 0
            ? Math.min(chunkSizeOverride, fileSize)
            : fileSize > largeFileThreshold
              ? getGuestChunkSize(fileSize)
              : fileSize;
      const totalChunks = fileSize === 0 ? 1 : Math.max(1, Math.ceil(fileSize / effectiveChunkSize));

      const hadExistingFileId = Boolean(itemStates[i].fileId);
      const fileId = itemStates[i].fileId || createGuestTransferId('gf');
      itemStates[i].fileId = fileId;
      itemStates[i].totalChunks = totalChunks;
      itemStates[i].status = 'uploading';

      const confirmedSet = new Set<number>(itemStates[i].confirmedChunks || []);

      // On resume, ask the server which chunk indices are already confirmed so we skip them
      if (hadExistingFileId) {
        const serverStatus = await queryChunkStatus(fileId);
        if (aborted) {
          return {
            status: 'aborted',
            uploadedCount: completedFilesCount,
            itemProgress: itemStates.map((s) => ({ ...s })),
          };
        }
        if (serverStatus) {
          if (serverStatus.completed) {
            itemStates[i].status = 'completed';
            itemStates[i].loadedBytes = fileSize;
            itemStates[i].percent = 100;
            itemStates[i].confirmedChunks = Array.from({ length: totalChunks }, (_, idx) => idx);
            completedFilesCount += 1;
            emitSnapshots();
            continue;
          }
          if (!serverStatus.aborted) {
            confirmedSet.clear();
            for (const idx of serverStatus.receivedChunks) {
              confirmedSet.add(idx);
            }
          }
        }
      }

      const initialConfirmedBytes = computeConfirmedBytesForFile(
        fileSize,
        effectiveChunkSize,
        totalChunks,
        confirmedSet
      );
      itemStates[i].loadedBytes = initialConfirmedBytes;
      itemStates[i].percent = fileSize > 0 ? Math.min(99, Math.round((initialConfirmedBytes / fileSize) * 100)) : 0;
      itemStates[i].confirmedChunks = [...confirmedSet].sort((a, b) => a - b);
      emitSnapshots();

      let fileCompleted = false;

      for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex++) {
        if (aborted) {
          return {
            status: 'aborted',
            uploadedCount: completedFilesCount,
            itemProgress: itemStates.map((s) => ({ ...s })),
          };
        }
        if (confirmedSet.has(chunkIndex)) {
          continue;
        }

        const start = fileSize === 0 ? 0 : chunkIndex * effectiveChunkSize;
        const end = fileSize === 0 ? 0 : Math.min(fileSize, start + effectiveChunkSize);
        const chunkBlob = fileSize === 0 ? new Blob([]) : item.file.slice(start, end);
        const expectedChunkLen = end - start;

        let attempt = 0;
        let chunkSucceeded = false;

        while (!chunkSucceeded) {
          if (aborted) {
            return {
              status: 'aborted',
              uploadedCount: completedFilesCount,
              itemProgress: itemStates.map((s) => ({ ...s })),
            };
          }

          const baseConfirmedBytes = computeConfirmedBytesForFile(
            fileSize,
            effectiveChunkSize,
            totalChunks,
            confirmedSet
          );

          const chunkHandle = uploadSingleGuestChunkXhr({
            chunkBaseUrl,
            fileId,
            sessionId,
            relativePath: item.relativePath,
            fileSize,
            mimetype: item.file.type || 'application/octet-stream',
            chunkIndex,
            totalChunks,
            chunkSize: effectiveChunkSize,
            chunkBlob,
            accessToken,
            approvalToken,
            onChunkProgress: (loaded, total) => {
              if (aborted) return;
              const scaled =
                total > 0 && expectedChunkLen > 0
                  ? Math.min(expectedChunkLen, (loaded / total) * expectedChunkLen)
                  : Math.min(expectedChunkLen, loaded);
              const fileLoaded = Math.min(fileSize, baseConfirmedBytes + scaled);
              itemStates[i].loadedBytes = fileLoaded;
              itemStates[i].percent =
                fileSize > 0 ? Math.min(99, Math.round((fileLoaded / fileSize) * 100)) : 0;
              emitSnapshots();
            },
          });

          activeAbort = chunkHandle.abort;
          const res = await chunkHandle.promise;
          if (activeAbort === chunkHandle.abort) activeAbort = null;

          if (res.kind === 'aborted' || aborted) {
            return {
              status: 'aborted',
              uploadedCount: completedFilesCount,
              itemProgress: itemStates.map((s) => ({ ...s })),
            };
          }

          if (res.kind === 'gone') {
            return {
              status: 'gone',
              errorStatus: res.errorStatus || 'expired',
              message: res.message || 'This share link is no longer active',
            };
          }

          if (res.kind === 'ok') {
            confirmedSet.add(chunkIndex);
            if (res.receivedChunks) {
              for (const idx of res.receivedChunks) confirmedSet.add(idx);
            }
            const confirmedBytes = computeConfirmedBytesForFile(
              fileSize,
              effectiveChunkSize,
              totalChunks,
              confirmedSet
            );
            itemStates[i].confirmedChunks = [...confirmedSet].sort((a, b) => a - b);
            itemStates[i].loadedBytes = res.completed ? fileSize : confirmedBytes;
            itemStates[i].percent = res.completed
              ? 100
              : fileSize > 0
                ? Math.min(99, Math.round((confirmedBytes / fileSize) * 100))
                : 100;
            if (res.completed) {
              fileCompleted = true;
            }
            chunkSucceeded = true;
            emitSnapshots();
            break;
          }

          if (res.kind === 'transient_error') {
            attempt += 1;
            if (attempt <= maxChunkRetries) {
              const delayMs = retryBaseDelayMs * Math.pow(2, attempt - 1);
              await sleepAbortable(delayMs);
              continue;
            }
            // Pause safely at last confirmed byte offset
            const confirmedBytes = computeConfirmedBytesForFile(
              fileSize,
              effectiveChunkSize,
              totalChunks,
              confirmedSet
            );
            itemStates[i].status = 'paused';
            itemStates[i].loadedBytes = confirmedBytes;
            itemStates[i].percent =
              fileSize > 0 ? Math.min(99, Math.round((confirmedBytes / fileSize) * 100)) : 0;
            itemStates[i].confirmedChunks = [...confirmedSet].sort((a, b) => a - b);
            emitSnapshots();
            return {
              status: 'error',
              message: res.message || 'Connection lost during upload. Tap Resume Upload to continue.',
              resumable: true,
              uploadedCount: completedFilesCount,
              itemProgress: itemStates.map((s) => ({
                ...s,
                confirmedChunks: s.confirmedChunks ? [...s.confirmedChunks] : undefined,
              })),
            };
          }

          // Fatal non-retryable error (e.g. 403, 400, 507)
          const confirmedBytes = computeConfirmedBytesForFile(
            fileSize,
            effectiveChunkSize,
            totalChunks,
            confirmedSet
          );
          itemStates[i].status = 'paused';
          itemStates[i].loadedBytes = confirmedBytes;
          itemStates[i].percent =
            fileSize > 0 ? Math.min(99, Math.round((confirmedBytes / fileSize) * 100)) : 0;
          emitSnapshots();
          return {
            status: 'error',
            message: res.message || 'Upload failed',
            resumable: false,
            uploadedCount: completedFilesCount,
            itemProgress: itemStates.map((s) => ({
              ...s,
              confirmedChunks: s.confirmedChunks ? [...s.confirmedChunks] : undefined,
            })),
          };
        }
      }

      if (fileCompleted || confirmedSet.size >= totalChunks) {
        itemStates[i].status = 'completed';
        itemStates[i].loadedBytes = fileSize;
        itemStates[i].percent = 100;
        completedFilesCount += 1;
        emitSnapshots();
      }
    }

    // Finalize the multi-file chunked upload session (consumes single-use link & approval token)
    const completeHeaders: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };
    if (accessToken) completeHeaders['x-airbridge-share-access'] = accessToken;
    if (approvalToken) completeHeaders['x-airbridge-share-approval'] = approvalToken;

    try {
      const completeRes = await fetch(`${chunkBaseUrl}/complete`, {
        method: 'POST',
        headers: completeHeaders,
        body: JSON.stringify({ sessionId }),
      });
      const completeData = (await completeRes.json().catch(() => ({}))) as Record<string, unknown>;
      if (completeRes.status === 410 || completeRes.status === 404) {
        return {
          status: 'gone',
          errorStatus: parseGoneErrorStatus(completeRes.status, completeData.status),
          message:
            typeof completeData.error === 'string' && completeData.error
              ? completeData.error
              : 'This share link is no longer active',
        };
      }
      if (!completeRes.ok) {
        return {
          status: 'error',
          message:
            typeof completeData.error === 'string' && completeData.error
              ? completeData.error
              : 'Failed to finalize upload session',
          resumable: completeRes.status >= 500 || completeRes.status === 429,
          uploadedCount: completedFilesCount,
          itemProgress: itemStates.map((s) => ({ ...s })),
        };
      }
    } catch {
      return {
        status: 'error',
        message: 'Connection lost while finalizing upload. Tap Resume Upload to finish.',
        resumable: true,
        uploadedCount: completedFilesCount,
        itemProgress: itemStates.map((s) => ({ ...s })),
      };
    }

    emitSnapshots(totalBytes);
    return { status: 'ok', uploadedCount: completedFilesCount };
  })();

  return {
    promise,
    abort: () => {
      aborted = true;
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      if (resolveRetryWait) {
        const fn = resolveRetryWait;
        resolveRetryWait = null;
        fn();
      }
      activeAbort?.();
    },
  };
}
