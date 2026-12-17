import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { serverUrl } from '../utils/serverUrl';
import { getAuthHeaders } from '../utils/device';
import type { VaultFileItem } from './useVaultFiles';

export type FilterCategory = 'all' | 'folders' | 'media' | 'docs';
export type FileCategoryType = 'folder' | 'media' | 'docs';

export interface OpenedFolderState {
  name: string;
  archivePath: string;
  totalBytes: number;
  files: VaultFileItem[];
}

export interface CategoryCounts {
  allCount: number;
  folderCount: number;
  mediaCount: number;
  docCount: number;
}

export interface UseFolderBrowserOptions {
  allFiles: VaultFileItem[];
  activeCategory: FilterCategory;
  searchQuery: string;
  onEnterOrExitFolder?: () => void;
  showToast: (msg: string) => void;
}

const REFRESH_DEBOUNCE_MS = 300;

const IMAGE_EXTS = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'heic', 'svg']);
const VIDEO_EXTS = new Set(['mp4', 'mov', 'mkv', 'webm', 'avi']);
const AUDIO_EXTS = new Set(['mp3', 'm4a', 'wav', 'flac', 'aac']);

export function getFileCategoryType(name: string, isDirectory?: boolean): FileCategoryType {
  if (isDirectory) return 'folder';
  const leaf = name.split('/').pop() || name;
  const ext = leaf.includes('.') ? leaf.split('.').pop()?.toLowerCase() || '' : '';
  if (IMAGE_EXTS.has(ext) || VIDEO_EXTS.has(ext) || AUDIO_EXTS.has(ext)) {
    return 'media';
  }
  return 'docs';
}

export function filterVaultItems(
  items: VaultFileItem[],
  activeCategory: FilterCategory,
  searchQuery: string
): VaultFileItem[] {
  const trimmedQuery = searchQuery.trim().toLowerCase();
  return items.filter((item) => {
    if (activeCategory === 'folders' && !item.isDirectory) return false;
    if (activeCategory === 'media' && getFileCategoryType(item.name, item.isDirectory) !== 'media') return false;
    if (activeCategory === 'docs' && getFileCategoryType(item.name, item.isDirectory) !== 'docs') return false;
    if (trimmedQuery && !item.name.toLowerCase().includes(trimmedQuery)) return false;
    return true;
  });
}

export function computeCategoryCounts(items: VaultFileItem[], isFolderScope: boolean): CategoryCounts {
  let folderCount = 0;
  let mediaCount = 0;
  let docCount = 0;

  for (const item of items) {
    const type = getFileCategoryType(item.name, item.isDirectory);
    if (type === 'folder') {
      if (!isFolderScope) folderCount += 1;
    } else if (type === 'media') {
      mediaCount += 1;
    } else {
      docCount += 1;
    }
  }

  return {
    allCount: items.length,
    folderCount,
    mediaCount,
    docCount,
  };
}

export function getFolderEntryTrackingKey(folderName: string, relativePath: string): string {
  return `${folderName}/${relativePath}`;
}

export function useFolderBrowser({
  allFiles,
  activeCategory,
  searchQuery,
  onEnterOrExitFolder,
  showToast,
}: UseFolderBrowserOptions) {
  const [openedFolder, setOpenedFolder] = useState<OpenedFolderState | null>(null);
  const [loadingFolderName, setLoadingFolderName] = useState<string | null>(null);
  const [isRefreshing, setIsRefreshing] = useState(false);

  const isMountedRef = useRef(true);
  const abortControllerRef = useRef<AbortController | null>(null);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const openedFolderRef = useRef<OpenedFolderState | null>(null);
  const showToastRef = useRef(showToast);
  const onEnterOrExitFolderRef = useRef(onEnterOrExitFolder);

  useEffect(() => {
    openedFolderRef.current = openedFolder;
  }, [openedFolder]);

  useEffect(() => {
    showToastRef.current = showToast;
  }, [showToast]);

  useEffect(() => {
    onEnterOrExitFolderRef.current = onEnterOrExitFolder;
  }, [onEnterOrExitFolder]);

  const clearPendingWork = useCallback(() => {
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
  }, []);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      clearPendingWork();
    };
  }, [clearPendingWork]);

  const fetchFolderManifest = useCallback(
    async (
      folderName: string,
      archivePath: string,
      fallbackSize: number,
      mode: 'open' | 'refresh'
    ) => {
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
      const controller = new AbortController();
      abortControllerRef.current = controller;

      if (mode === 'open') {
        setLoadingFolderName(folderName);
      } else {
        setIsRefreshing(true);
      }

      try {
        const res = await fetch(
          serverUrl(`/api/folder-manifest/${encodeURIComponent(folderName)}`),
          {
            headers: getAuthHeaders({ Accept: 'application/json' }),
            signal: controller.signal,
          }
        );

        if (controller.signal.aborted || !isMountedRef.current) return;

        if (!res.ok) {
          if (res.status === 404 && mode === 'refresh') {
            setOpenedFolder(null);
            onEnterOrExitFolderRef.current?.();
            showToastRef.current(`Folder "${folderName}" is no longer available`);
            return;
          }
          if (mode === 'open') {
            const errData = await res.json().catch(() => ({}));
            showToastRef.current(errData.error || 'Could not open folder');
          }
          return;
        }

        const data = (await res.json()) as {
          folderName: string;
          totalBytes: number;
          files: Array<{ relativePath: string; size: number; url: string }>;
        };

        if (controller.signal.aborted || !isMountedRef.current) return;

        const mappedFiles: VaultFileItem[] = (Array.isArray(data.files) ? data.files : []).map(
          (entry) => ({
            name: entry.relativePath,
            size: entry.size,
            path: entry.url,
            isDirectory: false,
          })
        );

        const parsedTotal = Number(data.totalBytes);
        setOpenedFolder({
          name: data.folderName || folderName,
          archivePath,
          totalBytes: Number.isFinite(parsedTotal) ? parsedTotal : fallbackSize,
          files: mappedFiles,
        });

        if (mode === 'open') {
          onEnterOrExitFolderRef.current?.();
        }
      } catch (err: unknown) {
        if (controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
          return;
        }
        if (mode === 'open' && isMountedRef.current) {
          showToastRef.current('Could not load folder contents');
        }
      } finally {
        if (abortControllerRef.current === controller) {
          abortControllerRef.current = null;
        }
        if (isMountedRef.current) {
          if (mode === 'open') {
            setLoadingFolderName((prev) => (prev === folderName ? null : prev));
          } else {
            setIsRefreshing(false);
          }
        }
      }
    },
    []
  );

  const openFolder = useCallback(
    async (folder: VaultFileItem) => {
      if (!folder.isDirectory) return;
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
      await fetchFolderManifest(folder.name, folder.path, folder.size || 0, 'open');
    },
    [fetchFolderManifest]
  );

  const closeFolder = useCallback(() => {
    clearPendingWork();
    setOpenedFolder(null);
    setIsRefreshing(false);
    onEnterOrExitFolderRef.current?.();
  }, [clearPendingWork]);

  const folderStillExists =
    !openedFolder ||
    allFiles.some((f) => f.isDirectory && f.name === openedFolder.name);
  const activeOpenedFolder = folderStillExists ? openedFolder : null;

  // Close folder if it disappears from root allFiles
  useEffect(() => {
    if (!openedFolder || folderStillExists) return;
    const removedName = openedFolder.name;
    clearPendingWork();
    const timer = setTimeout(() => {
      if (!isMountedRef.current) return;
      setOpenedFolder((prev) => (prev && prev.name === removedName ? null : prev));
      setIsRefreshing(false);
      onEnterOrExitFolderRef.current?.();
      showToastRef.current(`Folder "${removedName}" was removed`);
    }, 0);
    return () => clearTimeout(timer);
  }, [openedFolder, folderStillExists, clearPendingWork]);

  // Subscribe to live vault events with 300ms debounce and AbortController cancellation
  useEffect(() => {
    const scheduleRefresh = () => {
      const current = openedFolderRef.current;
      if (!current) return;
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current);
      }
      debounceTimerRef.current = setTimeout(() => {
        debounceTimerRef.current = null;
        const latest = openedFolderRef.current;
        if (!latest || !isMountedRef.current) return;
        void fetchFolderManifest(latest.name, latest.archivePath, latest.totalBytes, 'refresh');
      }, REFRESH_DEBOUNCE_MS);
    };

    window.addEventListener('airbridge_vault_changed', scheduleRefresh);
    window.addEventListener('airbridge_file_deleted', scheduleRefresh);
    window.addEventListener('airbridge_files_arrived', scheduleRefresh);
    return () => {
      window.removeEventListener('airbridge_vault_changed', scheduleRefresh);
      window.removeEventListener('airbridge_file_deleted', scheduleRefresh);
      window.removeEventListener('airbridge_files_arrived', scheduleRefresh);
    };
  }, [fetchFolderManifest]);

  const filteredFolderFiles = useMemo(() => {
    if (!activeOpenedFolder) return [];
    return filterVaultItems(activeOpenedFolder.files, activeCategory, searchQuery);
  }, [activeOpenedFolder, activeCategory, searchQuery]);

  const folderCategoryCounts = useMemo(
    () => computeCategoryCounts(activeOpenedFolder?.files ?? [], true),
    [activeOpenedFolder]
  );

  return {
    openedFolder: activeOpenedFolder,
    loadingFolderName,
    isRefreshing,
    openFolder,
    closeFolder,
    filteredFolderFiles,
    folderCategoryCounts,
  };
}
