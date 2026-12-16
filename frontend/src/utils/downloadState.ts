import type { DownloadProgressInfo, DownloadResult } from './download';
import { formatDurationMs } from './formatDuration';

export interface ActiveDownloadEntry {
  key: string;
  filename: string;
  progress: DownloadProgressInfo | null;
}

export type ActiveDownloadsMap = Record<string, ActiveDownloadEntry>;

export interface DownloadToastFeedback {
  message: string;
  type: 'info' | 'success' | 'error' | 'warning';
}

export function startDownloadEntry(
  current: ActiveDownloadsMap,
  key: string,
  filename: string
): ActiveDownloadsMap {
  return {
    ...current,
    [key]: {
      key,
      filename,
      progress: null,
    },
  };
}

export function updateDownloadEntryProgress(
  current: ActiveDownloadsMap,
  key: string,
  progress: DownloadProgressInfo
): ActiveDownloadsMap {
  const existing = current[key];
  if (!existing) return current;
  return {
    ...current,
    [key]: {
      ...existing,
      progress,
    },
  };
}

export function removeDownloadEntry(
  current: ActiveDownloadsMap,
  key: string
): ActiveDownloadsMap {
  if (!(key in current)) return current;
  const next = { ...current };
  delete next[key];
  return next;
}

export function getDownloadResultToast(
  filename: string,
  result: DownloadResult
): DownloadToastFeedback {
  switch (result.status) {
    case 'saved': {
      if (result.stats && result.stats.mode !== 'native') {
        const timeStr = formatDurationMs(result.stats.durationMs);
        const speedStr = result.stats.avgSpeedMBs ? ` (${result.stats.avgSpeedMBs} MB/s)` : '';
        return {
          message: `Saved ${filename} in ${timeStr}${speedStr}`,
          type: 'success',
        };
      }
      return {
        message: `Saved ${filename}`,
        type: 'success',
      };
    }
    case 'native_started':
      return {
        message: `Download started in browser: ${filename}`,
        type: 'info',
      };
    case 'cancelled':
      return {
        message: `Download cancelled: ${filename}`,
        type: 'info',
      };
    case 'failed':
      return {
        message: result.error
          ? `Download failed (${filename}): ${result.error}`
          : `Download failed for ${filename}`,
        type: 'error',
      };
  }
}
