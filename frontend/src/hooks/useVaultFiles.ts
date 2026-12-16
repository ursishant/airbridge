import { useState, useEffect, useRef, useCallback } from 'react';
import { serverUrl } from '../utils/serverUrl';
import { getAuthHeaders } from '../utils/device';
import { parseJsonResponse } from '../utils/apiResponse';
import type { UploadedFileItem } from './useWebSocket';

export interface VaultFileItem extends UploadedFileItem {
  isDirectory?: boolean;
  fileCount?: number;
}

const CACHED_FILES_KEY = 'airbridge_cached_files';
const REFRESH_DEBOUNCE_MS = 300;

function readCachedFiles(): VaultFileItem[] {
  try {
    const cached = localStorage.getItem(CACHED_FILES_KEY);
    if (cached) {
      const parsed = JSON.parse(cached);
      if (Array.isArray(parsed)) return parsed;
    }
  } catch {
    // Ignore storage/parse errors
  }
  return [];
}

function persistCachedFiles(files: VaultFileItem[]): void {
  try {
    localStorage.setItem(CACHED_FILES_KEY, JSON.stringify(files));
  } catch {
    // Ignore storage quota/access errors
  }
}

export function useVaultFiles(recentUploadedFiles: UploadedFileItem[]) {
  const [files, setFiles] = useState<VaultFileItem[]>(readCachedFiles);
  const [isLoading, setIsLoading] = useState(true);
  const [hasLoadedOnce, setHasLoadedOnce] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isMountedRef = useRef(true);
  const prevRecentFilesRef = useRef<UploadedFileItem[] | null>(null);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inFlightRef = useRef<Promise<void> | null>(null);
  const pendingRefetchRef = useRef(false);

  const fetchFiles = useCallback((): Promise<void> => {
    const runFetch = (): Promise<void> => {
      if (inFlightRef.current) {
        pendingRefetchRef.current = true;
        return inFlightRef.current;
      }

      if (isMountedRef.current) {
        setIsLoading(true);
        setError(null);
      }

      const request = (async () => {
        try {
          const headers = getAuthHeaders();
          const res = await fetch(serverUrl('/api/files'), { headers });
          const result = await parseJsonResponse<{ files?: VaultFileItem[] }>(
            res,
            `Failed to load shared files (HTTP ${res.status})`
          );
          if (!isMountedRef.current) return;
          if (!result.ok) {
            setError(result.error || 'Failed to load shared files');
            return;
          }
          const filesList: VaultFileItem[] = Array.isArray(result.data?.files) ? result.data.files : [];
          persistCachedFiles(filesList);
          setFiles(filesList);
          setHasLoadedOnce(true);
          setError(null);
        } catch (e) {
          console.error('Failed to fetch files:', e);
          if (isMountedRef.current) {
            setError(
              e instanceof Error && e.message && e.message !== 'Failed to fetch'
                ? e.message
                : 'Unable to reach AirBridge server'
            );
          }
        } finally {
          inFlightRef.current = null;
          if (isMountedRef.current) {
            setIsLoading(false);
          }
          if (pendingRefetchRef.current && isMountedRef.current) {
            pendingRefetchRef.current = false;
            if (debounceTimerRef.current) {
              clearTimeout(debounceTimerRef.current);
            }
            debounceTimerRef.current = setTimeout(() => {
              debounceTimerRef.current = null;
              void runFetch();
            }, REFRESH_DEBOUNCE_MS);
          }
        }
      })();

      inFlightRef.current = request;
      return request;
    };

    return runFetch();
  }, []);

  const scheduleRefresh = useCallback(() => {
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current);
    }
    debounceTimerRef.current = setTimeout(() => {
      debounceTimerRef.current = null;
      void fetchFiles();
    }, REFRESH_DEBOUNCE_MS);
  }, [fetchFiles]);

  const removeFilesOptimistically = useCallback((names: string | string[]) => {
    const targets = new Set(Array.isArray(names) ? names : [names]);
    if (targets.size === 0) return;
    setFiles((prev) => {
      const updated = prev.filter((f) => !targets.has(f.name));
      if (updated.length === prev.length) return prev;
      persistCachedFiles(updated);
      return updated;
    });
  }, []);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
    };
  }, []);

  // Fetch immediately on mount; debounce subsequent upload/delete updates
  useEffect(() => {
    if (prevRecentFilesRef.current === null || prevRecentFilesRef.current === recentUploadedFiles) {
      prevRecentFilesRef.current = recentUploadedFiles;
      void fetchFiles();
      return;
    }
    prevRecentFilesRef.current = recentUploadedFiles;
    scheduleRefresh();
  }, [recentUploadedFiles, fetchFiles, scheduleRefresh]);

  // Listen for WebSocket file_deleted broadcasts and coalesce burst refreshes
  useEffect(() => {
    const handleFileDeleted = (e: Event) => {
      const customEvent = e as CustomEvent<{ filename?: string }>;
      const deletedName = customEvent.detail?.filename;
      if (deletedName) {
        removeFilesOptimistically(deletedName);
      }
      scheduleRefresh();
    };
    window.addEventListener('airbridge_file_deleted', handleFileDeleted);
    return () => window.removeEventListener('airbridge_file_deleted', handleFileDeleted);
  }, [removeFilesOptimistically, scheduleRefresh]);

  return {
    files,
    isLoading,
    hasLoadedOnce,
    error,
    removeFilesOptimistically,
    refreshFiles: scheduleRefresh,
    retryFiles: fetchFiles,
  };
}
