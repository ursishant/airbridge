import { serverUrl } from './serverUrl';
import type { TraversedFile } from './folderUpload';
import { withTransferGuard } from './transferGuard';

export interface UploadProgressInfo {
  percent: number;
  currentFileName: string;
  fileIndex: number;
  totalFiles: number;
  speedMBs?: number;
  elapsedSecs?: number;
  etaSecs?: number;
}

export interface FailedUploadItem {
  item: TraversedFile;
  fileName: string;
  relativePath: string;
  reason: string;
}

export type UploadOutcomeStatus = 'completed' | 'partial' | 'cancelled' | 'failed';

export interface UploadResult {
  ok: boolean;
  status: UploadOutcomeStatus;
  cancelled: boolean;
  durationMs: number;
  totalBytes: number;
  uploadedBytes: number;
  avgSpeedMBs: number;
  totalFiles: number;
  succeededCount: number;
  failedItems: FailedUploadItem[];
  error?: string;
}

/**
 * Adaptive chunk sizing for maximum LAN Wi-Fi throughput.
 * Massive 1GB+ files use 32MB chunks to avoid thousand-request HTTP overhead.
 */
export function getOptimalChunkSize(fileSize: number): number {
  if (fileSize >= 1024 * 1024 * 1024) return 32 * 1024 * 1024; // 32MB chunks (>= 1GB)
  if (fileSize >= 256 * 1024 * 1024) return 16 * 1024 * 1024;  // 16MB chunks (>= 256MB)
  if (fileSize >= 64 * 1024 * 1024) return 8 * 1024 * 1024;   // 8MB chunks (>= 64MB)
  return 4 * 1024 * 1024; // 4MB chunks for smaller files
}

const MAX_PARALLEL_CHUNKS = 6; // 6 concurrent socket uploads per file
const LARGE_FILE_THRESHOLD = 16 * 1024 * 1024; // 16MB - switch to chunked streaming
const MAX_CONCURRENT_BATCHES = 8; // 8 concurrent file/batch workers for LAN folder uploads
const MAX_CONCURRENT_LARGE_FILES = 3; // Pipeline 3 large files simultaneously
const UPLOAD_IDLE_TIMEOUT_MS = 60000;

class UploadHttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

function createAbortError(message = 'Upload cancelled'): Error {
  if (typeof DOMException !== 'undefined') {
    return new DOMException(message, 'AbortError');
  }
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

export function isUploadAbortError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'name' in err &&
    (err as { name?: unknown }).name === 'AbortError'
  );
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError());
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function uploadError(xhr: XMLHttpRequest, fallback: string): UploadHttpError {
  let detail = '';
  try { detail = JSON.parse(xhr.responseText)?.error || ''; } catch { /* ignore non-JSON body */ }
  return new UploadHttpError(xhr.status, detail || `${fallback} (HTTP ${xhr.status})`);
}

function isRetryableUploadError(err: unknown): boolean {
  if (isUploadAbortError(err)) return false;
  return !(err instanceof UploadHttpError) || err.status === 408 || err.status === 429 || err.status >= 500;
}

function watchUploadActivity(xhr: XMLHttpRequest, reject: (error: Error) => void): () => void {
  let timer: ReturnType<typeof setTimeout>;
  const reset = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      xhr.abort();
      reject(new Error('Upload stopped responding for 60 seconds'));
    }, UPLOAD_IDLE_TIMEOUT_MS);
  };
  xhr.addEventListener('loadend', () => clearTimeout(timer));
  reset();
  return reset;
}

import { getAuthHeaders } from './device';

export interface UploadOptions {
  recipients?: string[];
  maxDownloads?: number;
  expiresMinutes?: number;
  signal?: AbortSignal;
}

function appendUploadOptions(formData: FormData, options?: UploadOptions) {
  if (!options) return;
  if (Array.isArray(options.recipients) && options.recipients.length > 0) {
    formData.append('recipients', JSON.stringify(options.recipients));
  }
  if (options.maxDownloads && options.maxDownloads > 0) {
    formData.append('maxDownloads', String(options.maxDownloads));
  }
  if (options.expiresMinutes && options.expiresMinutes > 0) {
    formData.append('expiresMinutes', String(options.expiresMinutes));
  }
}

/**
 * Uploads a single chunk via XHR with automatic retry logic and AbortSignal cancellation.
 */
function uploadOneChunk(
  file: File,
  relativePath: string,
  sender: string,
  fileId: string,
  chunkIndex: number,
  totalChunks: number,
  chunkSize: number,
  onChunkProgress: (loaded: number) => void,
  options?: UploadOptions,
  signalArg?: AbortSignal
): Promise<any> {
  const signal = signalArg ?? options?.signal;
  const start = chunkIndex * chunkSize;
  const end = Math.min(file.size, start + chunkSize);
  const chunkBlob = file.slice(start, end);

  let attempts = 0;

  const tryOnce = (): Promise<any> =>
    new Promise<any>((resolve, reject) => {
      if (signal?.aborted) {
        reject(createAbortError());
        return;
      }

      attempts++;
      let settled = false;
      const formData = new FormData();
      formData.append('fileId', fileId);
      formData.append('chunkIndex', String(chunkIndex));
      formData.append('totalChunks', String(totalChunks));
      formData.append('chunkSize', String(chunkSize));
      formData.append('filename', file.name);
      formData.append('relativePath', relativePath);
      formData.append('sender', sender);
      formData.append('fileSize', String(file.size));
      appendUploadOptions(formData, options);
      formData.append('chunk', chunkBlob, file.name);

      const xhr = new XMLHttpRequest();

      const onAbort = () => {
        if (settled) return;
        settled = true;
        xhr.abort();
        reject(createAbortError());
      };

      const finishResolve = (val: any) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        resolve(val);
      };

      const finishReject = (err: Error) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        reject(err);
      };

      signal?.addEventListener('abort', onAbort, { once: true });

      xhr.open('POST', serverUrl('/api/upload-parallel'));
      const markActivity = watchUploadActivity(xhr, finishReject);

      xhr.upload.onprogress = (e) => {
        markActivity();
        if (e.lengthComputable) {
          onChunkProgress(Math.min(chunkBlob.size, e.loaded));
        }
      };

      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          try {
            finishResolve(JSON.parse(xhr.responseText));
          } catch {
            finishResolve({ success: true });
          }
        } else {
          finishReject(uploadError(xhr, 'Chunk upload failed'));
        }
      };

      xhr.onerror = () => finishReject(new Error('Network error during chunk upload'));
      xhr.ontimeout = () => finishReject(new Error('Chunk upload timed out'));
      xhr.onabort = () => {
        if (signal?.aborted) {
          finishReject(createAbortError());
        } else {
          finishReject(new Error('Chunk upload aborted'));
        }
      };

      Object.entries(getAuthHeaders()).forEach(([key, val]) => {
        xhr.setRequestHeader(key, val);
      });

      xhr.send(formData);
    });

  const attempt = async (): Promise<any> => {
    if (signal?.aborted) {
      throw createAbortError();
    }
    try {
      return await tryOnce();
    } catch (err) {
      onChunkProgress(0);
      if (signal?.aborted || isUploadAbortError(err)) {
        throw createAbortError();
      }
      console.warn(`Retry chunk ${chunkIndex + 1}/${totalChunks} (attempt ${attempts}):`, err);
      if (!isRetryableUploadError(err)) throw err;
      if (attempts >= 3) {
        throw new Error(`Failed to upload ${file.name} at chunk ${chunkIndex + 1}/${totalChunks}: ${err instanceof Error ? err.message : 'network error'}`);
      }
      await sleepWithSignal(Math.min(3000, 200 * Math.pow(1.4, attempts)), signal);
      return attempt();
    }
  };

  return attempt();
}

/**
 * Uploads a single large file using adaptive chunk sizing and a concurrent worker pool.
 */
async function uploadSingleFileChunked(
  item: TraversedFile,
  sender: string,
  onChunkProgress: (totalLoadedBytes: number, totalChunks: number) => void,
  options?: UploadOptions,
  signalArg?: AbortSignal
): Promise<any> {
  const signal = signalArg ?? options?.signal;
  if (signal?.aborted) throw createAbortError();

  const file = item.file;
  const chunkSize = getOptimalChunkSize(file.size);
  const totalChunks = Math.max(1, Math.ceil(file.size / chunkSize));
  const fileId = `chunk_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;

  const chunkLoaded = new Float64Array(totalChunks);
  let loadedBytes = 0;
  let cursor = 0;
  let completedResponse: any = null;

  const worker = async (): Promise<void> => {
    while (cursor < totalChunks) {
      if (signal?.aborted) throw createAbortError();
      const idx = cursor++;
      const res = await uploadOneChunk(
        file,
        item.relativePath || file.name,
        sender,
        fileId,
        idx,
        totalChunks,
        chunkSize,
        (loaded) => {
          loadedBytes += loaded - chunkLoaded[idx];
          chunkLoaded[idx] = loaded;
          onChunkProgress(loadedBytes, totalChunks);
        },
        options,
        signal
      );
      const thisChunkSize = Math.min(chunkSize, file.size - idx * chunkSize);
      loadedBytes += thisChunkSize - chunkLoaded[idx];
      chunkLoaded[idx] = thisChunkSize;
      if (res?.completed === true) completedResponse = res;
    }
  };

  const workerCount = Math.min(MAX_PARALLEL_CHUNKS, totalChunks);
  const workers: Promise<void>[] = [];
  for (let w = 0; w < workerCount; w++) {
    workers.push(worker());
  }
  const workerResults = await Promise.allSettled(workers);
  if (signal?.aborted) throw createAbortError();
  const failedWorker = workerResults.find((result) => result.status === 'rejected');
  if (failedWorker?.status === 'rejected') throw failedWorker.reason;

  if (!completedResponse) throw new Error(`Server did not confirm completion of ${file.name}`);
  if (completedResponse.file?.size !== file.size) {
    throw new Error(`Server received an unexpected size for ${file.name}. Expected ${file.size} bytes.`);
  }
  return completedResponse;
}

/**
 * Uploads a batch of small/medium files in a single fast multipart POST.
 */
function uploadSmallBatch(
  batch: TraversedFile[],
  sender: string,
  onProgress: (loaded: number) => void,
  options?: UploadOptions,
  signalArg?: AbortSignal
): Promise<void> {
  const signal = signalArg ?? options?.signal;
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError());
      return;
    }

    let settled = false;
    const formData = new FormData();
    const paths = batch.map((item) => item.relativePath);
    formData.append('paths', JSON.stringify(paths));
    formData.append('sender', sender);
    appendUploadOptions(formData, options);
    batch.forEach(({ file, relativePath }) => {
      formData.append('files', file, relativePath);
    });

    const xhr = new XMLHttpRequest();

    const onAbort = () => {
      if (settled) return;
      settled = true;
      xhr.abort();
      reject(createAbortError());
    };

    const finishResolve = () => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      resolve();
    };

    const finishReject = (err: Error) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      reject(err);
    };

    signal?.addEventListener('abort', onAbort, { once: true });

    xhr.open('POST', serverUrl('/api/upload'));
    const markActivity = watchUploadActivity(xhr, finishReject);

    xhr.upload.onprogress = (e) => {
      markActivity();
      if (e.lengthComputable) {
        onProgress(e.loaded);
      }
    };

    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        finishResolve();
      } else {
        finishReject(uploadError(xhr, 'Batch upload failed'));
      }
    };

    xhr.onerror = () => finishReject(new Error('Network error during batch upload'));
    xhr.ontimeout = () => finishReject(new Error('Batch upload timed out'));
    xhr.onabort = () => {
      if (signal?.aborted) {
        finishReject(createAbortError());
      } else {
        finishReject(new Error('Batch upload aborted'));
      }
    };

    Object.entries(getAuthHeaders()).forEach(([key, val]) => {
      xhr.setRequestHeader(key, val);
    });

    xhr.send(formData);
  });
}

function buildFailureSummary(failedItems: FailedUploadItem[]): string {
  const names = failedItems.slice(0, 3).map((entry) => entry.relativePath || entry.fileName).join(', ');
  const firstReason = failedItems[0]?.reason ? `${failedItems[0].reason}. ` : '';
  return `Failed to upload ${failedItems.length} file(s): ${names}${failedItems.length > 3 ? ', …' : ''}. ${firstReason}`.trim();
}

/**
 * High-End Parallel Multi-File Uploader.
 * - Massive files (>= 16MB) use adaptive 8-32MB parallel chunk streaming.
 * - Small/medium files are batched and uploaded concurrently across multiple workers.
 * - Supports immediate AbortSignal cancellation and structured partial-failure recovery payloads.
 */
export async function uploadFilesSmartly(
  items: TraversedFile[],
  sender: string,
  onProgress: (info: UploadProgressInfo) => void,
  options?: UploadOptions,
  signalArg?: AbortSignal
): Promise<UploadResult> {
  const signal = signalArg ?? options?.signal;

  if (!items || items.length === 0) {
    return {
      ok: false,
      status: 'failed',
      cancelled: false,
      durationMs: 0,
      totalBytes: 0,
      uploadedBytes: 0,
      avgSpeedMBs: 0,
      totalFiles: 0,
      succeededCount: 0,
      failedItems: [],
      error: 'No files selected',
    };
  }

  return withTransferGuard(async () => {
  const totalBytesAll = items.reduce((acc, curr) => acc + (curr.file.size || 0), 0);
  const startTime = performance.now();

  if (signal?.aborted) {
    return {
      ok: false,
      status: 'cancelled',
      cancelled: true,
      durationMs: 0,
      totalBytes: totalBytesAll,
      uploadedBytes: 0,
      avgSpeedMBs: 0,
      totalFiles: items.length,
      succeededCount: 0,
      failedItems: [],
    };
  }

  // Fast path: Single small file (< 16MB)
  if (items.length === 1 && items[0].file.size < LARGE_FILE_THRESHOLD) {
    let loadedBytes = 0;
    try {
      await uploadSmallBatch(items, sender, (loaded) => {
        loadedBytes = loaded;
        const percent = totalBytesAll > 0 ? Math.min(99, Math.round((loadedBytes / totalBytesAll) * 100)) : 50;
        const elapsedSecs = (performance.now() - startTime) / 1000;
        const bytesPerSec = elapsedSecs > 0.05 ? loadedBytes / elapsedSecs : 0;
        const speedMBs = bytesPerSec > 0 ? parseFloat((bytesPerSec / (1024 * 1024)).toFixed(1)) : 0;
        const etaSecs = bytesPerSec > 0 && totalBytesAll > loadedBytes
          ? (totalBytesAll - loadedBytes) / bytesPerSec
          : undefined;
        onProgress({
          percent,
          currentFileName: items[0].file.name,
          fileIndex: 1,
          totalFiles: 1,
          speedMBs,
          elapsedSecs,
          etaSecs,
        });
      }, options, signal);
    } catch (err) {
      const durationMs = Math.max(1, performance.now() - startTime);
      if (signal?.aborted || isUploadAbortError(err)) {
        return {
          ok: false,
          status: 'cancelled',
          cancelled: true,
          durationMs,
          totalBytes: totalBytesAll,
          uploadedBytes: 0,
          avgSpeedMBs: 0,
          totalFiles: 1,
          succeededCount: 0,
          failedItems: [],
        };
      }
      const reason = err instanceof Error ? err.message : 'Upload failed';
      const failedItems: FailedUploadItem[] = [
        {
          item: items[0],
          fileName: items[0].file.name,
          relativePath: items[0].relativePath || items[0].file.name,
          reason,
        },
      ];
      return {
        ok: false,
        status: 'failed',
        cancelled: false,
        durationMs,
        totalBytes: totalBytesAll,
        uploadedBytes: 0,
        avgSpeedMBs: 0,
        totalFiles: 1,
        succeededCount: 0,
        failedItems,
        error: reason,
      };
    }

    const durationMs = Math.max(1, performance.now() - startTime);
    const elapsedSecs = durationMs / 1000;
    const avgSpeedMBs = totalBytesAll > 0 ? parseFloat((totalBytesAll / (1024 * 1024 * elapsedSecs)).toFixed(1)) : 0;
    onProgress({
      percent: 100,
      currentFileName: 'Complete',
      fileIndex: 1,
      totalFiles: 1,
      speedMBs: avgSpeedMBs,
      elapsedSecs,
      etaSecs: 0,
    });
    return {
      ok: true,
      status: 'completed',
      cancelled: false,
      durationMs,
      totalBytes: totalBytesAll,
      uploadedBytes: totalBytesAll,
      avgSpeedMBs,
      totalFiles: 1,
      succeededCount: 1,
      failedItems: [],
    };
  }

  // Partition files: large files stream chunked; small files are batched together
  const largeFiles: TraversedFile[] = [];
  const smallFiles: TraversedFile[] = [];

  for (const item of items) {
    if (item.file.size >= LARGE_FILE_THRESHOLD) {
      largeFiles.push(item);
    } else {
      smallFiles.push(item);
    }
  }

  // Group small files into efficient bundles (up to 200 files or 100MB total per bundle for LAN speed)
  const batches: TraversedFile[][] = [];
  let currentBatch: TraversedFile[] = [];
  let currentBatchBytes = 0;

  for (const item of smallFiles) {
    const size = item.file.size || 0;
    if (currentBatch.length >= 200 || (currentBatchBytes + size > 100 * 1024 * 1024 && currentBatch.length > 0)) {
      batches.push(currentBatch);
      currentBatch = [];
      currentBatchBytes = 0;
    }
    currentBatch.push(item);
    currentBatchBytes += size;
  }
  if (currentBatch.length > 0) {
    batches.push(currentBatch);
  }

  // Track progress atomically across all work items
  let cumulativeLoadedBytes = 0;
  let succeededCount = 0;
  const failedItems: FailedUploadItem[] = [];
  const activeBytes = new Map<string, number>();

  const updateProgress = (key: string, extraLoaded: number, label: string, index: number) => {
    if (signal?.aborted) return;
    activeBytes.set(key, extraLoaded);
    const totalSoFar = cumulativeLoadedBytes + Array.from(activeBytes.values()).reduce((sum, bytes) => sum + bytes, 0);
    const percent = totalBytesAll > 0 ? Math.min(99, Math.round((totalSoFar / totalBytesAll) * 100)) : 50;
    const elapsedSecs = (performance.now() - startTime) / 1000;
    const bytesPerSec = elapsedSecs > 0.05 ? totalSoFar / elapsedSecs : 0;
    const speedMBs = bytesPerSec > 0 ? parseFloat((bytesPerSec / (1024 * 1024)).toFixed(1)) : 0;
    const etaSecs = bytesPerSec > 0 && totalBytesAll > totalSoFar
      ? (totalBytesAll - totalSoFar) / bytesPerSec
      : undefined;

    onProgress({
      percent,
      currentFileName: label,
      fileIndex: index,
      totalFiles: items.length,
      speedMBs,
      elapsedSecs,
      etaSecs,
    });
  };

  // 1. Process Large Files with Parallel Chunking (pipeline multiple large files simultaneously)
  if (largeFiles.length > 0 && !signal?.aborted) {
    const largeQueue = largeFiles.map((item) => ({ item }));
    let completedLargeCount = 0;

    const largeWorker = async (): Promise<void> => {
      while (largeQueue.length > 0) {
        if (signal?.aborted) break;
        const { item } = largeQueue.shift()!;
        const key = `large:${item.relativePath}`;
        try {
          await uploadSingleFileChunked(item, sender, (loadedBytes, totalChunks) => {
            updateProgress(key, Math.min(item.file.size, loadedBytes), `${item.file.name} (${totalChunks} parallel chunks)`, completedLargeCount + 1);
          }, options, signal);
        } catch (err) {
          activeBytes.delete(key);
          if (signal?.aborted || isUploadAbortError(err)) {
            break;
          }
          console.warn(`Failed to upload ${item.file.name}, continuing rest of batch:`, err);
          failedItems.push({
            item,
            fileName: item.file.name,
            relativePath: item.relativePath || item.file.name,
            reason: err instanceof Error ? err.message : 'Upload failed',
          });
          completedLargeCount++;
          continue;
        }
        cumulativeLoadedBytes += (item.file.size || 0);
        succeededCount++;
        activeBytes.delete(key);
        completedLargeCount++;
        updateProgress(key, 0, item.file.name, completedLargeCount);
        activeBytes.delete(key);
      }
    };

    const largeWorkerCount = Math.min(MAX_CONCURRENT_LARGE_FILES, largeFiles.length);
    const largeWorkers: Promise<void>[] = [];
    for (let w = 0; w < largeWorkerCount; w++) {
      largeWorkers.push(largeWorker());
    }
    await Promise.all(largeWorkers);
  }

  // 2. Process Small File Batches in Parallel with Retry Guards
  if (batches.length > 0 && !signal?.aborted) {
    const batchQueue = batches.map((b, idx) => ({ batch: b, id: idx }));
    const batchWorker = async (): Promise<void> => {
      while (batchQueue.length > 0) {
        if (signal?.aborted) break;
        const { batch, id } = batchQueue.shift()!;
        const batchSize = batch.reduce((acc, curr) => acc + (curr.file.size || 0), 0);
        const key = `batch:${id}`;
        let batchLoaded = 0;

        let batchAttempts = 0;
        let uploaded = false;
        let lastBatchError = '';
        while (batchAttempts < 3) {
          if (signal?.aborted) break;
          try {
            batchAttempts++;
            await uploadSmallBatch(batch, sender, (loaded) => {
              batchLoaded = loaded;
              const display = batch.length === 1 ? batch[0].file.name : `Batch ${id + 1} (${batch.length} files)`;
              updateProgress(key, Math.min(batchSize, batchLoaded), display, largeFiles.length + id + 1);
            }, options, signal);
            uploaded = true;
            break;
          } catch (err) {
            activeBytes.delete(key);
            if (signal?.aborted || isUploadAbortError(err)) {
              break;
            }
            lastBatchError = err instanceof Error ? err.message : 'Batch upload failed';
            console.warn(`Batch ${id + 1} attempt ${batchAttempts} failed:`, err);
            if (!isRetryableUploadError(err) || batchAttempts >= 3) {
              console.error(`Batch ${id + 1} failed, continuing next batch:`, err);
              break;
            }
            try {
              await sleepWithSignal(1200, signal);
            } catch (sleepErr) {
              if (signal?.aborted || isUploadAbortError(sleepErr)) {
                break;
              }
            }
          }
        }

        if (signal?.aborted) break;

        if (!uploaded) {
          const reason = lastBatchError || 'Batch upload failed';
          for (const item of batch) {
            failedItems.push({
              item,
              fileName: item.file.name,
              relativePath: item.relativePath || item.file.name,
              reason,
            });
          }
          continue;
        }
        cumulativeLoadedBytes += batchSize;
        succeededCount += batch.length;
        activeBytes.delete(key);
        updateProgress(key, 0, `Batch ${id + 1} completed`, largeFiles.length + id + 1);
        activeBytes.delete(key);
      }
    };

    const workerCount = Math.min(MAX_CONCURRENT_BATCHES, batches.length);
    const workers: Promise<void>[] = [];
    for (let w = 0; w < workerCount; w++) {
      workers.push(batchWorker());
    }
    await Promise.all(workers);
  }

  const durationMs = Math.max(1, performance.now() - startTime);
  const elapsedSecs = durationMs / 1000;
  const avgSpeedMBs = cumulativeLoadedBytes > 0
    ? parseFloat((cumulativeLoadedBytes / (1024 * 1024 * elapsedSecs)).toFixed(1))
    : 0;

  if (signal?.aborted) {
    return {
      ok: false,
      status: 'cancelled',
      cancelled: true,
      durationMs,
      totalBytes: totalBytesAll,
      uploadedBytes: cumulativeLoadedBytes,
      avgSpeedMBs,
      totalFiles: items.length,
      succeededCount,
      failedItems,
    };
  }

  if (failedItems.length > 0) {
    const status: UploadOutcomeStatus = succeededCount > 0 ? 'partial' : 'failed';
    return {
      ok: false,
      status,
      cancelled: false,
      durationMs,
      totalBytes: totalBytesAll,
      uploadedBytes: cumulativeLoadedBytes,
      avgSpeedMBs,
      totalFiles: items.length,
      succeededCount,
      failedItems,
      error: buildFailureSummary(failedItems),
    };
  }

  onProgress({
    percent: 100,
    currentFileName: 'Complete',
    fileIndex: items.length,
    totalFiles: items.length,
    speedMBs: avgSpeedMBs,
    elapsedSecs,
    etaSecs: 0,
  });

  return {
    ok: true,
    status: 'completed',
    cancelled: false,
    durationMs,
    totalBytes: totalBytesAll,
    uploadedBytes: totalBytesAll,
    avgSpeedMBs,
    totalFiles: items.length,
    succeededCount,
    failedItems: [],
  };
  });
}
