import { useState, useEffect, useRef, useCallback } from 'react';
import { serverUrl } from '../utils/serverUrl';
import { getAuthHeaders } from '../utils/device';
import { formatVaultFetchError } from '../utils/vaultState';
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
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isMountedRef = useRef(true);
  const hasLoadedOnceRef = useRef(false);
  const filesCountRef = useRef(files.length);
  const lastUploadedFilesRef = useRef<UploadedFileItem[] | null>(null);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inFlightRef = useRef<Promise<void> | null>(null);
  const pendingRefetchRef = useRef(false);

  const fetchFiles = useCallback((): Promise<void> => {
    const runFetch = (): Promise<void> => {
      if (inFlightRef.current) {
        pendingRefetchRef.current = true;
        return inFlightRef.current;
      }

      const request = (async () => {
        try {
          const headers = getAuthHeaders();
          const res = await fetch(serverUrl('/api/files'), { headers });
          if (res.ok) {
            const data = await res.json();
            const filesList: VaultFileItem[] = Array.isArray(data.files) ? data.files : [];
            persistCachedFiles(filesList);
            filesCountRef.current = filesList.length;
            if (isMountedRef.current) {
              setFiles(filesList);
              setError(null);
            }
          } else {
            const errPayload = await res.json().catch(() => null);
            const message = formatVaultFetchError(res.status, errPayload);
            if (isMountedRef.current) {
              setError(message);
            }
          }
        } catch (e) {
          console.error('Failed to fetch files:', e);
          if (isMountedRef.current) {
            setError(formatVaultFetchError(null));
          }
        } finally {
          hasLoadedOnceRef.current = true;
          inFlightRef.current = null;
          if (isMountedRef.current) {
            setIsLoading(false);
            setIsRefreshing(false);
          }
          if (pendingRefetchRef.current && isMountedRef.current) {
            pendingRefetchRef.current = false;
            if (debounceTimerRef.current) {
              clearTimeout(debounceTimerRef.current);
            }
            debounceTimerRef.current = setTimeout(() => {
              debounceTimerRef.current = null;
              if (isMountedRef.current && hasLoadedOnceRef.current) {
                setIsRefreshing(true);
              }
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
      if (isMountedRef.current && hasLoadedOnceRef.current) {
        setIsRefreshing(true);
      }
      void fetchFiles();
    }, REFRESH_DEBOUNCE_MS);
  }, [fetchFiles]);

  const retryFetch = useCallback(() => {
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    if (filesCountRef.current === 0) {
      setError(null);
      setIsLoading(true);
    } else {
      setIsRefreshing(true);
    }
    void fetchFiles();
  }, [fetchFiles]);

  const removeFilesOptimistically = useCallback((names: string | string[]) => {
    const targets = new Set(Array.isArray(names) ? names : [names]);
    if (targets.size === 0) return;
    setFiles((prev) => {
      const updated = prev.filter((f) => !targets.has(f.name));
      if (updated.length === prev.length) return prev;
      filesCountRef.current = updated.length;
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

  // Fetch immediately on mount; debounce subsequent upload/delete updates to recentUploadedFiles
  useEffect(() => {
    if (lastUploadedFilesRef.current === null) {
      lastUploadedFilesRef.current = recentUploadedFiles;
      void fetchFiles();
      return;
    }
    if (lastUploadedFilesRef.current !== recentUploadedFiles) {
      lastUploadedFilesRef.current = recentUploadedFiles;
      scheduleRefresh();
    }
  }, [recentUploadedFiles, fetchFiles, scheduleRefresh]);

  // Listen for WebSocket file_deleted / files_deleted broadcasts and coalesce burst refreshes
  useEffect(() => {
    const handleFileDeleted = (e: Event) => {
      const customEvent = e as CustomEvent<{ filename?: string; filenames?: string[] }>;
      const deletedNames = Array.isArray(customEvent.detail?.filenames)
        ? customEvent.detail.filenames
        : customEvent.detail?.filename
          ? [customEvent.detail.filename]
          : [];
      if (deletedNames.length > 0) {
        removeFilesOptimistically(deletedNames);
      }
      scheduleRefresh();
    };
    const handleVaultChanged = () => {
      scheduleRefresh();
    };
    window.addEventListener('airbridge_file_deleted', handleFileDeleted);
    window.addEventListener('airbridge_vault_changed', handleVaultChanged);
    return () => {
      window.removeEventListener('airbridge_file_deleted', handleFileDeleted);
      window.removeEventListener('airbridge_vault_changed', handleVaultChanged);
    };
  }, [removeFilesOptimistically, scheduleRefresh]);

  return {
    files,
    isLoading,
    isRefreshing,
    error,
    removeFilesOptimistically,
    refreshFiles: scheduleRefresh,
    retryFetch,
  };
}
