import {
  chunkFileArray,
  partitionHiddenFiles,
  type TraversedFile,
} from './folderUpload.ts';
import { normalizeStagedPath } from './stagingQueue.ts';

export const GUEST_UPLOAD_BATCH_SIZE = 200;

export type GuestQueueItemStatus = 'staged' | 'queued' | 'uploading' | 'done' | 'canceled';

export interface GuestQueueItem {
  id: string;
  file: File;
  relativePath: string;
  name: string;
  size: number;
  status: GuestQueueItemStatus;
}

export interface StageGuestFilesResult {
  items: GuestQueueItem[];
  addedCount: number;
  duplicateCount: number;
  skippedHiddenCount: number;
}

export interface GuestQueueSummary {
  fileCount: number;
  totalBytes: number;
  folderCount: number;
  topLevelFolders: string[];
  singleFolderName: string | null;
  batchCount: number;
}

export interface GuestUploadProgress {
  loadedBytes: number;
  totalBytes: number;
  percent: number;
  bytesPerSec: number;
  etaSeconds: number | null;
  currentBatch: number;
  totalBatches: number;
}

export interface XhrLike {
  status: number;
  responseText: string;
  upload: {
    onprogress: ((event: { loaded: number; total: number; lengthComputable?: boolean }) => void) | null;
  };
  onload: (() => void) | null;
  onerror: (() => void) | null;
  onabort: (() => void) | null;
  open: (method: string, url: string, async?: boolean) => void;
  setRequestHeader: (name: string, value: string) => void;
  send: (body: FormData) => void;
  abort: () => void;
}

export interface GuestUploadBatchResult {
  ok: boolean;
  aborted: boolean;
  status: number;
  data: Record<string, unknown>;
  error?: string;
}

export interface GuestUploadQueueResult {
  ok: boolean;
  aborted: boolean;
  uploadedCount: number;
  status?: number;
  data?: Record<string, unknown>;
  error?: string;
}

export interface GuestUploadHandle<T> {
  promise: Promise<T>;
  abort: () => void;
}

let guestItemSeq = 0;

function nextGuestItemId(): string {
  guestItemSeq += 1;
  return `guest_file_${Date.now()}_${guestItemSeq}`;
}

function getBaseName(normalizedPath: string, fallbackName: string): string {
  const slashIdx = normalizedPath.lastIndexOf('/');
  if (slashIdx === -1) return normalizedPath || fallbackName || 'file';
  return normalizedPath.slice(slashIdx + 1) || fallbackName || 'file';
}

function getDedupeKey(relativePath: string, size: number): string {
  return `${relativePath}::${size}`;
}

/**
 * Filters hidden dot-prefixed entries via partitionHiddenFiles, normalizes relative
 * paths, deduplicates against existing items, and appends new staged items.
 */
export function stageGuestFiles(
  existing: GuestQueueItem[],
  incoming: TraversedFile[],
): StageGuestFilesResult {
  if (!incoming || incoming.length === 0) {
    return {
      items: existing,
      addedCount: 0,
      duplicateCount: 0,
      skippedHiddenCount: 0,
    };
  }

  const { shareable, skippedHidden } = partitionHiddenFiles(incoming);
  const seen = new Set<string>();
  for (const item of existing) {
    seen.add(getDedupeKey(item.relativePath, item.size));
  }

  const added: GuestQueueItem[] = [];
  let duplicateCount = 0;

  for (const entry of shareable) {
    if (!entry.file) continue;
    const relativePath = normalizeStagedPath(entry.relativePath, entry.file.name);
    const size = typeof entry.file.size === 'number' ? entry.file.size : 0;
    const key = getDedupeKey(relativePath, size);
    if (seen.has(key)) {
      duplicateCount += 1;
      continue;
    }
    seen.add(key);
    added.push({
      id: nextGuestItemId(),
      file: entry.file,
      relativePath,
      name: getBaseName(relativePath, entry.file.name),
      size,
      status: 'staged',
    });
  }

  return {
    items: added.length > 0 ? [...existing, ...added] : existing,
    addedCount: added.length,
    duplicateCount,
    skippedHiddenCount: skippedHidden.length,
  };
}

/**
 * Summarizes staged or active guest upload items, including top-level folder count
 * and multi-batch count.
 */
export function summarizeGuestQueue(
  items: GuestQueueItem[],
  batchSize = GUEST_UPLOAD_BATCH_SIZE,
): GuestQueueSummary {
  let totalBytes = 0;
  const topFolders = new Set<string>();
  let hasLooseRootFile = false;

  for (const item of items) {
    totalBytes += item.size;
    const slashIdx = item.relativePath.indexOf('/');
    if (slashIdx > 0) {
      topFolders.add(item.relativePath.slice(0, slashIdx));
    } else {
      hasLooseRootFile = true;
    }
  }

  const topLevelFolders = Array.from(topFolders);
  const singleFolderName = !hasLooseRootFile && topLevelFolders.length === 1
    ? topLevelFolders[0]
    : null;

  return {
    fileCount: items.length,
    totalBytes,
    folderCount: topLevelFolders.length,
    topLevelFolders,
    singleFolderName,
    batchCount: items.length === 0 ? 0 : Math.ceil(items.length / batchSize),
  };
}

/**
 * Maps cumulative byte progress within an active multipart batch to per-item
 * done / uploading / queued statuses.
 */
export function computeBatchItemStatuses(
  batchItems: GuestQueueItem[],
  batchLoadedBytes: number,
): Map<string, GuestQueueItemStatus> {
  const statuses = new Map<string, GuestQueueItemStatus>();
  if (batchItems.length === 0) return statuses;

  const loaded = Math.max(0, batchLoadedBytes);
  let cumulative = 0;
  let assignedUploading = false;

  for (let i = 0; i < batchItems.length; i += 1) {
    const item = batchItems[i];
    const isLast = i === batchItems.length - 1;
    const end = cumulative + item.size;

    if (loaded <= 0) {
      statuses.set(item.id, i === 0 ? 'uploading' : 'queued');
      if (i === 0) assignedUploading = true;
    } else if (!isLast && loaded >= end && item.size > 0) {
      statuses.set(item.id, 'done');
    } else if (!isLast && item.size === 0 && loaded > cumulative) {
      statuses.set(item.id, 'done');
    } else if (!assignedUploading) {
      statuses.set(item.id, 'uploading');
      assignedUploading = true;
    } else {
      statuses.set(item.id, 'queued');
    }

    cumulative = end;
  }

  return statuses;
}

export interface SpeedEstimator {
  update: (
    loadedBytes: number,
    totalBytes: number,
    nowMs?: number,
  ) => { bytesPerSec: number; etaSeconds: number | null };
}

/**
 * Smooths transfer speed using an exponential moving average over progress events
 * and computes estimated remaining seconds.
 */
export function createSpeedEstimator(startMs = Date.now()): SpeedEstimator {
  let lastTimeMs = startMs;
  let lastLoadedBytes = 0;
  let smoothedBytesPerSec = 0;

  return {
    update(loadedBytes: number, totalBytes: number, nowMs = Date.now()) {
      const safeLoaded = Math.max(0, loadedBytes);
      const safeTotal = Math.max(safeLoaded, totalBytes);
      const elapsedMs = nowMs - lastTimeMs;
      const deltaBytes = safeLoaded - lastLoadedBytes;

      if (elapsedMs >= 150 && deltaBytes > 0) {
        const instantBytesPerSec = (deltaBytes * 1000) / elapsedMs;
        smoothedBytesPerSec = smoothedBytesPerSec > 0
          ? smoothedBytesPerSec * 0.65 + instantBytesPerSec * 0.35
          : instantBytesPerSec;
        lastTimeMs = nowMs;
        lastLoadedBytes = safeLoaded;
      } else if (smoothedBytesPerSec === 0 && elapsedMs > 0 && safeLoaded > 0) {
        const elapsedSinceStartMs = Math.max(1, nowMs - startMs);
        if (elapsedSinceStartMs >= 150) {
          smoothedBytesPerSec = (safeLoaded * 1000) / elapsedSinceStartMs;
          lastTimeMs = nowMs;
          lastLoadedBytes = safeLoaded;
        }
      }

      const remainingBytes = Math.max(0, safeTotal - safeLoaded);
      const etaSeconds = smoothedBytesPerSec > 0 && remainingBytes > 0
        ? remainingBytes / smoothedBytesPerSec
        : null;

      return {
        bytesPerSec: smoothedBytesPerSec,
        etaSeconds,
      };
    },
  };
}

export function formatTransferSpeed(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return '0 B/s';
  if (bytesPerSec < 1024) return `${Math.round(bytesPerSec)} B/s`;
  if (bytesPerSec < 1024 * 1024) return `${(bytesPerSec / 1024).toFixed(1)} KB/s`;
  if (bytesPerSec < 1024 * 1024 * 1024) return `${(bytesPerSec / (1024 * 1024)).toFixed(1)} MB/s`;
  return `${(bytesPerSec / (1024 * 1024 * 1024)).toFixed(2)} GB/s`;
}

export function formatEtaSeconds(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '<1s';
  if (seconds < 1) return '<1s';
  const rounded = Math.ceil(seconds);
  if (rounded < 60) return `${rounded}s`;
  const mins = Math.floor(rounded / 60);
  const remSecs = rounded % 60;
  if (mins < 60) return remSecs > 0 ? `${mins}m ${remSecs}s` : `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
}

export interface UploadGuestBatchOptions {
  url: string;
  items: GuestQueueItem[];
  headers?: Record<string, string>;
  onProgress?: (loaded: number, total: number) => void;
  xhrFactory?: () => XhrLike;
}

/**
 * Uploads a single multipart batch (<= 200 files) via XMLHttpRequest, serializing
 * relative paths in the `paths` JSON array field before appending file parts.
 */
export function uploadGuestBatchXhr(
  options: UploadGuestBatchOptions,
): GuestUploadHandle<GuestUploadBatchResult> {
  const { url, items, headers = {}, onProgress, xhrFactory } = options;
  const xhr: XhrLike = xhrFactory ? xhrFactory() : (new XMLHttpRequest() as unknown as XhrLike);
  let settled = false;

  const promise = new Promise<GuestUploadBatchResult>((resolve) => {
    const finish = (result: GuestUploadBatchResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const formData = new FormData();
    formData.append('paths', JSON.stringify(items.map((item) => item.relativePath)));
    for (const item of items) {
      formData.append('files', item.file, item.name);
    }

    xhr.open('POST', url, true);
    for (const [key, value] of Object.entries(headers)) {
      if (value) {
        xhr.setRequestHeader(key, value);
      }
    }

    if (xhr.upload) {
      xhr.upload.onprogress = (ev) => {
        if (!settled && onProgress) {
          onProgress(ev.loaded, ev.total);
        }
      };
    }

    xhr.onload = () => {
      let data: Record<string, unknown> = {};
      try {
        if (xhr.responseText) {
          const parsed = JSON.parse(xhr.responseText);
          if (parsed && typeof parsed === 'object') {
            data = parsed as Record<string, unknown>;
          }
        }
      } catch {
        // Ignore non-JSON error bodies
      }
      const ok = xhr.status >= 200 && xhr.status < 300;
      finish({
        ok,
        aborted: false,
        status: xhr.status,
        data,
        error: ok ? undefined : (typeof data.error === 'string' ? data.error : 'Upload failed'),
      });
    };

    xhr.onerror = () => {
      finish({
        ok: false,
        aborted: false,
        status: xhr.status || 0,
        data: {},
        error: 'Network error during upload',
      });
    };

    xhr.onabort = () => {
      finish({
        ok: false,
        aborted: true,
        status: 0,
        data: {},
        error: 'Upload canceled',
      });
    };

    xhr.send(formData);
  });

  return {
    promise,
    abort: () => {
      if (!settled) {
        xhr.abort();
      }
    },
  };
}

export interface RunGuestUploadQueueOptions {
  url: string;
  items: GuestQueueItem[];
  headers?: Record<string, string>;
  batchSize?: number;
  onProgress?: (progress: GuestUploadProgress) => void;
  onItemStatuses?: (updates: Map<string, GuestQueueItemStatus>) => void;
  xhrFactory?: () => XhrLike;
  now?: () => number;
}

/**
 * Uploads queued guest items in 200-file batches over XHR with unified byte progress,
 * smoothed speed/ETA telemetry, per-item status transitions, and instant cancellation.
 */
export function runGuestUploadQueue(
  options: RunGuestUploadQueueOptions,
): GuestUploadHandle<GuestUploadQueueResult> {
  const {
    url,
    items,
    headers = {},
    batchSize = GUEST_UPLOAD_BATCH_SIZE,
    onProgress,
    onItemStatuses,
    xhrFactory,
    now = () => Date.now(),
  } = options;

  let canceled = false;
  let activeBatchHandle: GuestUploadHandle<GuestUploadBatchResult> | null = null;

  const promise = (async (): Promise<GuestUploadQueueResult> => {
    if (items.length === 0) {
      return { ok: true, aborted: false, uploadedCount: 0 };
    }

    const batches = chunkFileArray(items, batchSize);
    const totalBytes = items.reduce((sum, item) => sum + item.size, 0);
    const estimator = createSpeedEstimator(now());
    let completedBytes = 0;
    let uploadedCount = 0;

    // Mark all items queued initially
    if (onItemStatuses) {
      const initialStatuses = new Map<string, GuestQueueItemStatus>();
      for (const item of items) {
        initialStatuses.set(item.id, 'queued');
      }
      onItemStatuses(initialStatuses);
    }

    onProgress?.({
      loadedBytes: 0,
      totalBytes,
      percent: 0,
      bytesPerSec: 0,
      etaSeconds: null,
      currentBatch: 1,
      totalBatches: batches.length,
    });

    const markRemainingCanceled = (startBatchIdx: number) => {
      if (!onItemStatuses) return;
      const updates = new Map<string, GuestQueueItemStatus>();
      for (let i = startBatchIdx; i < batches.length; i += 1) {
        for (const item of batches[i]) {
          updates.set(item.id, 'canceled');
        }
      }
      onItemStatuses(updates);
    };

    for (let batchIdx = 0; batchIdx < batches.length; batchIdx += 1) {
      if (canceled) {
        markRemainingCanceled(batchIdx);
        return { ok: false, aborted: true, uploadedCount };
      }

      const batch = batches[batchIdx];
      const batchBytes = batch.reduce((sum, item) => sum + item.size, 0);

      onItemStatuses?.(computeBatchItemStatuses(batch, 0));

      const handle = uploadGuestBatchXhr({
        url,
        items: batch,
        headers,
        xhrFactory,
        onProgress: (xhrLoaded, xhrTotal) => {
          if (canceled) return;
          const scaledBatchLoaded = xhrTotal > 0 && batchBytes > 0
            ? Math.min(batchBytes, Math.round((xhrLoaded / xhrTotal) * batchBytes))
            : Math.min(batchBytes, xhrLoaded);
          const overallLoaded = Math.min(totalBytes, completedBytes + scaledBatchLoaded);
          const rawPercent = totalBytes > 0
            ? Math.round((overallLoaded / totalBytes) * 100)
            : Math.round(((batchIdx + 0.5) / batches.length) * 100);
          // Cap at 99% until server confirms completion of final batch
          const percent = Math.min(99, Math.max(0, rawPercent));
          const { bytesPerSec, etaSeconds } = estimator.update(overallLoaded, totalBytes, now());

          onProgress?.({
            loadedBytes: overallLoaded,
            totalBytes,
            percent,
            bytesPerSec,
            etaSeconds,
            currentBatch: batchIdx + 1,
            totalBatches: batches.length,
          });
          onItemStatuses?.(computeBatchItemStatuses(batch, scaledBatchLoaded));
        },
      });
      activeBatchHandle = handle;

      const result = await handle.promise;
      activeBatchHandle = null;

      if (canceled || result.aborted) {
        markRemainingCanceled(batchIdx);
        return { ok: false, aborted: true, uploadedCount };
      }

      if (!result.ok) {
        return {
          ok: false,
          aborted: false,
          uploadedCount,
          status: result.status,
          data: result.data,
          error: result.error || 'Upload failed',
        };
      }

      completedBytes += batchBytes;
      uploadedCount += Number(result.data?.uploadedCount) || batch.length;

      if (onItemStatuses) {
        const doneMap = new Map<string, GuestQueueItemStatus>();
        for (const item of batch) {
          doneMap.set(item.id, 'done');
        }
        onItemStatuses(doneMap);
      }

      const isFinalBatch = batchIdx === batches.length - 1;
      const { bytesPerSec, etaSeconds } = estimator.update(completedBytes, totalBytes, now());
      onProgress?.({
        loadedBytes: isFinalBatch ? totalBytes : completedBytes,
        totalBytes,
        percent: isFinalBatch ? 100 : (totalBytes > 0 ? Math.min(99, Math.round((completedBytes / totalBytes) * 100)) : Math.round(((batchIdx + 1) / batches.length) * 100)),
        bytesPerSec,
        etaSeconds: isFinalBatch ? 0 : etaSeconds,
        currentBatch: batchIdx + 1,
        totalBatches: batches.length,
      });
    }

    return { ok: true, aborted: false, uploadedCount };
  })();

  return {
    promise,
    abort: () => {
      canceled = true;
      activeBatchHandle?.abort();
    },
  };
}
