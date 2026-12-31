import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  Download,
  FolderOpen,
  FolderPlus,
  Loader2,
  Lock,
  Search,
  Upload,
  X,
} from 'lucide-react';
import type { VaultFileItem } from '../hooks/useVaultFiles';
import type { TransferTimingRecord } from './FileTransfer';
import type { ShareLinkTarget } from './ShareLinkModal';
import { AccessibleModal } from './AccessibleModal';
import { ConfirmModal } from './ConfirmModal';
import { M3DocumentIcon, M3FolderIcon } from './M3Icons';
import { InteractiveSurface } from './InteractiveSurface';
import { VaultInlineRenameForm } from './VaultInlineRenameForm';
import { VaultItemActionBar } from './VaultItemActionBar';
import {
  buildVaultItemInteractiveSurfaceProps,
  normalizeVaultShareRelPath,
  type VaultDecryptProgressState,
  type VaultDecryptStage,
} from '../utils/vaultItemActions';
import { isAbortError } from '../utils/abortError';
import { isPreviewableFile } from '../utils/filePreview';
import { classifyVaultFile } from '../utils/fileClassification';
import { getAuthHeaders } from '../utils/device';
import { isEncryptedPayloadFilename } from '../utils/e2ee';
import type { TransferJob } from '../utils/transferManager';
import { useActiveDownloadForKey } from '../hooks/useTransferManager';
import { formatByteCount, formatDurationMs } from '../utils/formatDuration';
import { serverUrl } from '../utils/serverUrl';
import { getFallbackLang, useTranslation } from '../i18n';
import type { ShowToastOptions, ToastInfo } from '../hooks/useWebSocket';
import {
  shouldRefreshFolderForFileDeleted,
  shouldRefreshFolderForFilesArrived,
  shouldRefreshFolderForVaultChanged,
  type FileDeletedEventDetail,
  type FilesArrivedEventDetail,
  type VaultChangedEventDetail,
} from '../utils/folderBrowserEvents';
import {
  encodeVaultPathSegments,
  mapFolderManifestEntries,
  prefixUploadRelativePaths,
  removeFolderBrowserEntry,
  validateSubfolderName,
  type FolderManifestPayload,
} from '../utils/folderBrowserPaths';
import {
  extractFilesFromList,
  partitionHiddenFiles,
  scanDataTransferItems,
  type TraversedFile,
} from '../utils/folderUpload';

export interface OpenedFolderState {
  name: string;
  archivePath: string;
  totalBytes: number;
  files: VaultFileItem[];
}

interface FolderBrowserProps {
  folder: OpenedFolderState;
  getActiveDownload?: (trackingKey: string) => TransferJob | undefined;
  localDownloadTimings: Record<string, TransferTimingRecord>;
  isDecrypting?: boolean;
  decryptTargetPath?: string | null;
  decryptStage?: VaultDecryptStage;
  decryptProgress?: VaultDecryptProgressState | null;
  canUpload?: boolean;
  onBack: () => void;
  onUpdateFolder: (updater: (prev: OpenedFolderState | null) => OpenedFolderState | null) => void;
  onDownload: (url: string, filename: string, fileSize?: number, trackingKey?: string) => void;
  onPreviewFile: (file: VaultFileItem) => void;
  onDecryptFile: (target: { path: string; name: string; size?: number }) => void;
  onShareFile?: (target: ShareLinkTarget) => void;
  onUploadFiles?: (files: TraversedFile[]) => unknown;
  onDragStateChange?: (dragging: boolean) => void;
  activeLinkPaths?: Set<string>;
  showToast?: (msg: string, type?: ToastInfo['type'], options?: ShowToastOptions) => void;
  onRefreshVault?: () => void;
}

interface IndexedFolderEntry {
  entry: VaultFileItem;
  isDirectory: boolean;
  nameLower: string;
  leafName: string;
  parentPrefix: string;
  isEncrypted: boolean;
  canPreview: boolean;
  typeLabel: string;
  trackingKey: string;
  renameTargetPath: string;
  shareRelPath: string;
}

function indexFolderEntries(
  folderName: string,
  files: readonly VaultFileItem[]
): IndexedFolderEntry[] {
  const indexed: IndexedFolderEntry[] = new Array(files.length);
  for (let i = 0; i < files.length; i += 1) {
    const entry = files[i];
    const isDirectory = Boolean(entry.isDirectory);
    const lastSlash = entry.name.lastIndexOf('/');
    const leafName = lastSlash >= 0 ? entry.name.slice(lastSlash + 1) || entry.name : entry.name;
    const parentPrefix = lastSlash >= 0 ? entry.name.slice(0, lastSlash + 1) : '';
    const isEncrypted = !isDirectory && isEncryptedPayloadFilename(leafName);
    const canPreview = !isDirectory && isPreviewableFile(leafName, false);
    const typeLabel = isDirectory ? 'FOLDER' : classifyVaultFile(leafName).label;
    const trackingKey = `${folderName}/${entry.name}`;
    const renameTargetPath = trackingKey.replace(/\/+/g, '/');
    const shareRelPath = normalizeVaultShareRelPath(trackingKey);

    indexed[i] = {
      entry,
      isDirectory,
      nameLower: entry.name.toLowerCase(),
      leafName,
      parentPrefix,
      isEncrypted,
      canPreview,
      typeLabel,
      trackingKey,
      renameTargetPath,
      shareRelPath,
    };
  }
  return indexed;
}

interface FolderArchiveDownloadButtonProps {
  folderName: string;
  archivePath: string;
  totalBytes: number;
  isEmpty: boolean;
  label: string;
  getActiveDownload?: (trackingKey: string) => TransferJob | undefined;
  onDownload: (url: string, filename: string, fileSize?: number, trackingKey?: string) => void;
}

const FolderArchiveDownloadButton = React.memo<FolderArchiveDownloadButtonProps>(({
  folderName,
  archivePath,
  totalBytes,
  isEmpty,
  label,
  getActiveDownload,
  onDownload,
}) => {
  const zipFilename = `${folderName}.zip`;
  const activeZipDownload = useActiveDownloadForKey(zipFilename, getActiveDownload);
  const isZipDownloading = Boolean(activeZipDownload);

  const handleClick = useCallback(() => {
    onDownload(archivePath, zipFilename, totalBytes);
  }, [onDownload, archivePath, zipFilename, totalBytes]);

  return (
    <button
      type="button"
      onClick={handleClick}
      disabled={isZipDownloading || isEmpty}
      className="ab-btn ab-btn-primary h-8 px-3 text-xs shrink-0 disabled:opacity-50"
    >
      {isZipDownloading ? (
        <Loader2 className="w-3.5 h-3.5 animate-spin" />
      ) : (
        <Download className="w-3.5 h-3.5" />
      )}
      <span>{label}</span>
    </button>
  );
});
FolderArchiveDownloadButton.displayName = 'FolderArchiveDownloadButton';

interface FolderBrowserRowProps {
  item: IndexedFolderEntry;
  isEditing: boolean;
  isUploadTarget: boolean;
  canUpload: boolean;
  isDecrypting?: boolean;
  decryptStage?: VaultDecryptStage;
  decryptProgress?: VaultDecryptProgressState | null;
  timing?: TransferTimingRecord;
  activeLinkPaths?: Set<string>;
  getActiveDownload?: (trackingKey: string) => TransferJob | undefined;
  onStartRename: (entryName: string) => void;
  onCancelRename: () => void;
  onRenamed: (entryName: string, updatedLeaf: string, isDirectory: boolean) => void;
  onRenameError: (msg: string) => void;
  onPreviewFile: (file: VaultFileItem) => void;
  onDecryptFile: (target: { path: string; name: string; size?: number }) => void;
  onDownload: (url: string, filename: string, fileSize?: number, trackingKey?: string) => void;
  onShareFile?: (target: ShareLinkTarget) => void;
  onDelete: (entry: VaultFileItem) => void;
  onSelectUploadTarget: (entryName: string) => void;
}

const FolderBrowserRow = React.memo<FolderBrowserRowProps>(({
  item,
  isEditing,
  isUploadTarget,
  canUpload,
  isDecrypting = false,
  decryptStage = 'idle',
  decryptProgress = null,
  timing,
  activeLinkPaths,
  getActiveDownload,
  onStartRename,
  onCancelRename,
  onRenamed,
  onRenameError,
  onPreviewFile,
  onDecryptFile,
  onDownload,
  onShareFile,
  onDelete,
  onSelectUploadTarget,
}) => {
  const { t } = useTranslation();
  const {
    entry,
    isDirectory,
    leafName,
    parentPrefix,
    isEncrypted,
    canPreview,
    typeLabel,
    trackingKey,
    renameTargetPath,
    shareRelPath,
  } = item;

  const activeEntryDownload = useActiveDownloadForKey(trackingKey, getActiveDownload);
  const isEntryDownloading = Boolean(activeEntryDownload);

  const handleStartRename = useCallback(() => {
    onStartRename(entry.name);
  }, [onStartRename, entry.name]);

  const handleRenamed = useCallback(
    (updatedLeaf: string) => {
      onRenamed(entry.name, updatedLeaf, isDirectory);
    },
    [onRenamed, entry.name, isDirectory]
  );

  const handlePreview = useCallback(() => {
    onPreviewFile({ ...entry, name: leafName });
  }, [onPreviewFile, entry, leafName]);

  const handleDecrypt = useCallback(() => {
    onDecryptFile({ path: entry.path, name: leafName, size: entry.size });
  }, [onDecryptFile, entry.path, leafName, entry.size]);

  const handleDownload = useCallback(() => {
    onDownload(entry.path, leafName, entry.size, trackingKey);
  }, [onDownload, entry.path, leafName, entry.size, trackingKey]);

  const handleShare = useCallback(() => {
    onShareFile?.({
      relPath: shareRelPath,
      name: leafName,
      size: entry.size,
      isDirectory: false,
    });
  }, [onShareFile, shareRelPath, leafName, entry.size]);

  const handleDelete = useCallback(() => {
    onDelete(entry);
  }, [onDelete, entry]);

  const handleToggleTarget = useCallback(() => {
    onSelectUploadTarget(entry.name);
  }, [onSelectUploadTarget, entry.name]);

  return (
    <div
      className="px-3 sm:px-4 py-2.5 flex items-center justify-between gap-2 transition-colors first:rounded-t-2xl last:rounded-b-2xl"
      style={{
        background: isUploadTarget ? 'var(--accent-soft)' : 'var(--surface)',
        borderColor: 'var(--border)',
      }}
    >
      {isEditing ? (
        <div className="flex items-center gap-2.5 min-w-0 flex-1">
          <div
            className="w-8 h-8 rounded-lg flex items-center justify-center shrink-0"
            style={{
              background: isDirectory
                ? 'rgba(245, 158, 11, 0.12)'
                : isEncrypted
                  ? 'rgba(16, 185, 129, 0.12)'
                  : 'var(--surface-alt)',
              border: `1px solid ${
                isDirectory
                  ? 'rgba(245, 158, 11, 0.28)'
                  : isEncrypted
                    ? 'rgba(16, 185, 129, 0.25)'
                    : 'var(--border)'
              }`,
            }}
          >
            {isDirectory ? (
              <M3FolderIcon className="w-4 h-4 text-amber-500" />
            ) : isEncrypted ? (
              <Lock className="w-4 h-4" style={{ color: 'var(--success)' }} />
            ) : (
              <M3DocumentIcon className="w-4 h-4" style={{ color: 'var(--accent)' }} />
            )}
          </div>
          <div className="min-w-0 flex-1 space-y-1">
            <VaultInlineRenameForm
              targetPath={renameTargetPath}
              initialName={leafName}
              isDirectory={isDirectory}
              parentPrefix={parentPrefix || undefined}
              variant="list"
              testIdPrefix="folder-inline-rename"
              fallbackError={t('folderBrowser.renameFileFailed')}
              onRenamed={handleRenamed}
              onError={onRenameError}
              onCancel={onCancelRename}
            />
            <span className="flex items-center gap-1.5 text-[11px] font-mono tabular-nums truncate" style={{ color: 'var(--text-tertiary)' }}>
              {isDirectory ? (
                <span>{t('folderBrowser.subfolderBadge')}</span>
              ) : (
                <>
                  <span>{isEncrypted ? t('fileTransfer.encryptedLabel') : (typeLabel === 'FILE' ? t('fileTransfer.typeFile') : typeLabel)}</span>
                  <span>·</span>
                  <span>{formatByteCount(entry.size)}</span>
                </>
              )}
            </span>
          </div>
        </div>
      ) : (
        <div className="flex items-center gap-2.5 min-w-0 flex-1">
          <div
            aria-hidden="true"
            className="w-8 h-8 rounded-lg flex items-center justify-center shrink-0"
            style={{
              background: isDirectory
                ? 'rgba(245, 158, 11, 0.12)'
                : isEncrypted
                  ? 'rgba(16, 185, 129, 0.12)'
                  : 'var(--surface-alt)',
              border: `1px solid ${
                isDirectory
                  ? 'rgba(245, 158, 11, 0.28)'
                  : isEncrypted
                    ? 'rgba(16, 185, 129, 0.25)'
                    : 'var(--border)'
              }`,
            }}
          >
            {isDirectory ? (
              <M3FolderIcon className="w-4 h-4 text-amber-500" />
            ) : isEncrypted ? (
              <Lock className="w-4 h-4" style={{ color: 'var(--success)' }} />
            ) : (
              <M3DocumentIcon className="w-4 h-4" style={{ color: 'var(--accent)' }} />
            )}
          </div>
          <div className="min-w-0 flex-1">
            {isDirectory ? (
              <span
                className="block font-display text-xs sm:text-sm font-semibold truncate"
                style={{ color: 'var(--text-primary)' }}
              >
                {entry.name}
              </span>
            ) : (
              <InteractiveSurface
                {...buildVaultItemInteractiveSurfaceProps({
                  name: entry.name,
                  isDirectory: false,
                  canPreview,
                  onPreview: handlePreview,
                  previewLabel: t('fileTransfer.previewItemAria', { name: entry.name }),
                })}
                className="block w-full rounded-lg"
              >
                <span className="block font-display text-xs sm:text-sm font-semibold truncate" style={{ color: 'var(--text-primary)' }}>
                  {entry.name}
                </span>
              </InteractiveSurface>
            )}
            <span
              className="flex items-center gap-1.5 text-[11px] font-mono tabular-nums truncate"
              style={{ color: 'var(--text-tertiary)' }}
            >
              {isDirectory ? (
                <span>{t('folderBrowser.subfolderBadge')}</span>
              ) : isEncrypted ? (
                <>
                  <span>{formatByteCount(entry.size)}</span>
                  <span>·</span>
                  <span style={{ color: 'var(--success)', fontWeight: 600 }}>{t('fileTransfer.encryptedLabel')}</span>
                </>
              ) : (
                <>
                  <span>{typeLabel === 'FILE' ? t('fileTransfer.typeFile') : typeLabel}</span>
                  <span>·</span>
                  <span>{formatByteCount(entry.size)}</span>
                </>
              )}
              {!isDirectory && timing && (
                <>
                  <span>·</span>
                  <span style={{ color: 'var(--success)' }}>
                    <span>{t('fileTransfer.directionDown')}</span> {formatDurationMs(timing.durationMs)}
                    {timing.speedMBs ? ` (${timing.speedMBs} MB/s)` : ''}
                  </span>
                </>
              )}
            </span>
          </div>
        </div>
      )}

      {!isEditing && (
        <div className="flex items-center gap-1 shrink-0">
          {isDirectory && canUpload && (
            <button
              type="button"
              onClick={handleToggleTarget}
              aria-pressed={isUploadTarget}
              aria-label={t('folderBrowser.targetSubfolderAria', { name: entry.name })}
              className={`ab-btn h-8 px-2.5 text-xs ${isUploadTarget ? 'ab-btn-primary' : 'ab-btn-ghost'}`}
            >
              <Upload className="w-3.5 h-3.5" aria-hidden="true" />
              <span>{isUploadTarget ? t('folderBrowser.targetingSubfolder') : t('folderBrowser.targetSubfolder')}</span>
            </button>
          )}
          <VaultItemActionBar
            layout="folder"
            itemName={leafName}
            shareRelPath={shareRelPath}
            isDirectory={isDirectory}
            isEncrypted={isEncrypted}
            canPreview={canPreview}
            isEditing={isEditing}
            isDownloading={isEntryDownloading}
            activeDownload={activeEntryDownload}
            isDecrypting={isDecrypting}
            decryptStage={decryptStage}
            decryptProgress={decryptProgress}
            activeLinkPaths={activeLinkPaths}
            onRename={handleStartRename}
            onPreview={isDirectory ? undefined : handlePreview}
            onDecrypt={isDirectory ? undefined : handleDecrypt}
            onDownload={isDirectory ? undefined : handleDownload}
            onDownloadEncrypted={isDirectory ? undefined : handleDownload}
            onShare={!isDirectory && onShareFile ? handleShare : undefined}
            onDelete={handleDelete}
          />
        </div>
      )}
    </div>
  );
});
FolderBrowserRow.displayName = 'FolderBrowserRow';

const MANIFEST_REFRESH_DEBOUNCE_MS = 250;
const SEARCH_ANNOUNCE_DEBOUNCE_MS = 300;

export const FolderBrowser: React.FC<FolderBrowserProps> = ({
  folder,
  getActiveDownload,
  localDownloadTimings,
  isDecrypting = false,
  decryptTargetPath = null,
  decryptStage = 'idle',
  decryptProgress = null,
  canUpload = true,
  onBack,
  onUpdateFolder,
  onDownload,
  onPreviewFile,
  onDecryptFile,
  onShareFile,
  onUploadFiles,
  onDragStateChange,
  activeLinkPaths,
  showToast,
  onRefreshVault,
}) => {
  const { t, locale } = useTranslation();
  const [folderSearchQuery, setFolderSearchQuery] = useState('');
  const [renamingEntry, setRenamingEntry] = useState<string | null>(null);
  const [searchStatusMessage, setSearchStatusMessage] = useState('');
  const [deleteTarget, setDeleteTarget] = useState<VaultFileItem | null>(null);
  const [selectedUploadSubfolder, setSelectedUploadSubfolder] = useState('');
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);
  const [showMkdirModal, setShowMkdirModal] = useState(false);
  const [newSubfolderName, setNewSubfolderName] = useState('');
  const [mkdirError, setMkdirError] = useState<string | null>(null);
  const [isCreatingSubfolder, setIsCreatingSubfolder] = useState(false);

  const hasSearchedRef = useRef(false);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const mkdirInputRef = useRef<HTMLInputElement | null>(null);
  const dragDepthRef = useRef(0);
  const mkdirTitleId = useId();
  const mkdirInputId = useId();

  const onBackRef = useRef(onBack);
  const onUpdateFolderRef = useRef(onUpdateFolder);
  const onDragStateChangeRef = useRef(onDragStateChange);
  useEffect(() => {
    onBackRef.current = onBack;
    onUpdateFolderRef.current = onUpdateFolder;
    onDragStateChangeRef.current = onDragStateChange;
  }, [onBack, onUpdateFolder, onDragStateChange]);

  useEffect(() => {
    return () => {
      onDragStateChangeRef.current?.(false);
    };
  }, []);

  useEffect(() => {
    const targetFolderName = folder.name;
    let isDisposed = false;

    const refreshManifest = async () => {
      if (isDisposed) return;
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
      const controller = new AbortController();
      abortControllerRef.current = controller;

      try {
        const res = await fetch(serverUrl(`/api/folder-manifest/${encodeURIComponent(targetFolderName)}`), {
          headers: getAuthHeaders({ Accept: 'application/json' }),
          signal: controller.signal,
        });
        if (isDisposed || controller.signal.aborted) return;
        if (res.status === 404) {
          onBackRef.current();
          return;
        }
        if (!res.ok) return;

        const data = (await res.json()) as FolderManifestPayload;
        if (isDisposed || controller.signal.aborted) return;

        const mappedFiles = mapFolderManifestEntries(data);

        onUpdateFolderRef.current((prev) => {
          if (!prev || prev.name !== targetFolderName) return prev;
          return {
            ...prev,
            name: data.folderName || prev.name,
            totalBytes: Number.isFinite(Number(data.totalBytes)) ? Number(data.totalBytes) : 0,
            directories: undefined,
            files: mappedFiles,
          };
        });
      } catch (err: unknown) {
        if (isAbortError(err)) {
          return;
        }
      } finally {
        if (abortControllerRef.current === controller) {
          abortControllerRef.current = null;
        }
      }
    };

    const scheduleManifestRefresh = () => {
      if (isDisposed) return;
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current);
      }
      debounceTimerRef.current = setTimeout(() => {
        debounceTimerRef.current = null;
        void refreshManifest();
      }, MANIFEST_REFRESH_DEBOUNCE_MS);
    };

    const handleVaultChanged = (ev: Event) => {
      const detail = (ev as CustomEvent<VaultChangedEventDetail>).detail;
      if (shouldRefreshFolderForVaultChanged(detail, targetFolderName)) {
        scheduleManifestRefresh();
      }
    };

    const handleFileDeleted = (ev: Event) => {
      const detail = (ev as CustomEvent<FileDeletedEventDetail>).detail;
      if (shouldRefreshFolderForFileDeleted(detail, targetFolderName)) {
        scheduleManifestRefresh();
      }
    };

    const handleFilesArrived = (ev: Event) => {
      const detail = (ev as CustomEvent<FilesArrivedEventDetail>).detail;
      if (shouldRefreshFolderForFilesArrived(detail, targetFolderName)) {
        scheduleManifestRefresh();
      }
    };

    window.addEventListener('airbridge_vault_changed', handleVaultChanged);
    window.addEventListener('airbridge_file_deleted', handleFileDeleted);
    window.addEventListener('airbridge_files_arrived', handleFilesArrived);

    return () => {
      isDisposed = true;
      window.removeEventListener('airbridge_vault_changed', handleVaultChanged);
      window.removeEventListener('airbridge_file_deleted', handleFileDeleted);
      window.removeEventListener('airbridge_files_arrived', handleFilesArrived);
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
        abortControllerRef.current = null;
      }
    };
  }, [folder.name]);

  const indexedEntries = useMemo(
    () => indexFolderEntries(folder.name, folder.files),
    [folder.name, folder.files]
  );

  const regularFileCount = useMemo(
    () => folder.files.reduce((count, item) => count + (item.isDirectory ? 0 : 1), 0),
    [folder.files]
  );

  const activeUploadTargetPath = selectedUploadSubfolder
    ? `${folder.name}/${selectedUploadSubfolder}`
    : folder.name;

  const trimmedQuery = folderSearchQuery.trim();
  const filteredEntries = useMemo(() => {
    if (!trimmedQuery) return indexedEntries;
    const needle = trimmedQuery.toLowerCase();
    return indexedEntries.filter((item) => item.nameLower.includes(needle));
  }, [indexedEntries, trimmedQuery]);

  useEffect(() => {
    if (!trimmedQuery) {
      if (!hasSearchedRef.current) return;
      const timer = window.setTimeout(() => {
        hasSearchedRef.current = false;
        setSearchStatusMessage(
          t(
            folder.files.length === 1
              ? 'folderBrowser.searchClearedSingle'
              : 'folderBrowser.searchClearedPlural',
            { count: folder.files.length, folder: folder.name }
          )
        );
      }, SEARCH_ANNOUNCE_DEBOUNCE_MS);
      return () => window.clearTimeout(timer);
    }

    hasSearchedRef.current = true;
    const timer = window.setTimeout(() => {
      if (filteredEntries.length === 0) {
        setSearchStatusMessage(
          t('folderBrowser.searchNoMatches', { folder: folder.name, query: trimmedQuery })
        );
      } else {
        setSearchStatusMessage(
          t(
            filteredEntries.length === 1
              ? 'folderBrowser.searchMatchesSingle'
              : 'folderBrowser.searchMatchesPlural',
            { count: filteredEntries.length, folder: folder.name }
          )
        );
      }
    }, SEARCH_ANNOUNCE_DEBOUNCE_MS);

    return () => window.clearTimeout(timer);
  }, [trimmedQuery, filteredEntries.length, folder.files.length, folder.name, t]);

  const handleStartRename = useCallback((entryName: string) => {
    setRenamingEntry(entryName);
  }, []);

  const handleCancelRename = useCallback(() => {
    setRenamingEntry(null);
  }, []);

  const handleRenameError = useCallback(
    (msg: string) => {
      const fallbackError = t('folderBrowser.renameFileFailed');
      showToast?.(
        msg,
        'error',
        msg === fallbackError ? undefined : { lang: getFallbackLang(locale, true) }
      );
    },
    [locale, showToast, t]
  );

  const handleEntryRenamed = useCallback(
    (entryRelName: string, updatedLeaf: string, isDirectory: boolean) => {
      const parentPrefix = entryRelName.includes('/')
        ? entryRelName.slice(0, entryRelName.lastIndexOf('/') + 1)
        : '';
      const updatedEntryRelName = `${parentPrefix}${updatedLeaf}`;
      const oldPrefix = `${entryRelName}/`;
      const newPrefix = `${updatedEntryRelName}/`;

      setRenamingEntry(null);
      if (isDirectory && selectedUploadSubfolder) {
        if (selectedUploadSubfolder === entryRelName) {
          setSelectedUploadSubfolder(updatedEntryRelName);
        } else if (selectedUploadSubfolder.startsWith(oldPrefix)) {
          setSelectedUploadSubfolder(
            `${newPrefix}${selectedUploadSubfolder.slice(oldPrefix.length)}`
          );
        }
      }

      onUpdateFolder((prev) => {
        if (!prev || prev.name !== folder.name) return prev;
        return {
          ...prev,
          files: prev.files.map((item) => {
            if (item.name === entryRelName) {
              const updatedUrlPath = item.isDirectory
                ? ''
                : `/api/files/${encodeVaultPathSegments(`${folder.name}/${updatedEntryRelName}`)}`;
              return { ...item, name: updatedEntryRelName, path: updatedUrlPath };
            }
            if (isDirectory && item.name.startsWith(oldPrefix)) {
              const renamedChild = `${newPrefix}${item.name.slice(oldPrefix.length)}`;
              const updatedUrlPath = item.isDirectory
                ? ''
                : `/api/files/${encodeVaultPathSegments(`${folder.name}/${renamedChild}`)}`;
              return { ...item, name: renamedChild, path: updatedUrlPath };
            }
            return item;
          }),
        };
      });
      showToast?.(t('fileTransfer.renamedTo', { name: updatedLeaf }), 'success');
      onRefreshVault?.();
    },
    [folder.name, selectedUploadSubfolder, onUpdateFolder, showToast, onRefreshVault, t]
  );

  const handleSelectUploadTarget = useCallback((subfolderName: string) => {
    setSelectedUploadSubfolder((prev) => (prev === subfolderName ? '' : subfolderName));
  }, []);

  const handleRequestDelete = useCallback((entry: VaultFileItem) => {
    setDeleteTarget(entry);
  }, []);

  const executeNestedDelete = useCallback(
    async (target: VaultFileItem): Promise<boolean> => {
      const fallbackError = t('fileTransfer.deleteFileFailed');
      const fullRelPath = `${folder.name}/${target.name}`.replace(/\/+/g, '/');
      const encodedPath = encodeVaultPathSegments(fullRelPath);
      const leafName = target.name.includes('/')
        ? target.name.slice(target.name.lastIndexOf('/') + 1)
        : target.name;

      try {
        const res = await fetch(serverUrl(`/api/files/${encodedPath}`), {
          method: 'DELETE',
          headers: getAuthHeaders(),
        });

        if (res.ok) {
          onUpdateFolder((prev) => {
            if (!prev || prev.name !== folder.name) return prev;
            const { files, totalBytes } = removeFolderBrowserEntry(
              prev.files,
              target.name,
              Boolean(target.isDirectory)
            );
            return {
              ...prev,
              files,
              totalBytes,
            };
          });
          if (target.isDirectory && selectedUploadSubfolder) {
            if (
              selectedUploadSubfolder === target.name ||
              selectedUploadSubfolder.startsWith(`${target.name}/`)
            ) {
              setSelectedUploadSubfolder('');
            }
          }
          showToast?.(t('fileTransfer.removedItem', { name: leafName }), 'info');
          onRefreshVault?.();
          return true;
        }

        const data = await res.json().catch(() => ({}));
        const serverError =
          typeof data.error === 'string' && data.error.trim() ? data.error.trim() : '';
        const errorMsg = serverError || fallbackError;
        showToast?.(
          errorMsg,
          'error',
          serverError ? { lang: getFallbackLang(locale, true) } : undefined
        );
        throw new Error(errorMsg);
      } catch (err) {
        if (err instanceof Error && err.message) {
          throw err;
        }
        showToast?.(fallbackError, 'error');
        throw new Error(fallbackError);
      }
    },
    [folder.name, locale, onRefreshVault, onUpdateFolder, selectedUploadSubfolder, showToast, t]
  );

  const dispatchFolderUpload = useCallback(
    (items: TraversedFile[]) => {
      if (!canUpload) {
        showToast?.(t('folderBrowser.uploadsDisabled'), 'error');
        return;
      }
      if (!onUploadFiles || items.length === 0) return;
      const { shareable, skippedHidden } = partitionHiddenFiles(items);
      if (shareable.length === 0) {
        showToast?.(t('app.hiddenFilesBlocked'), 'error');
        return;
      }
      if (skippedHidden.length > 0) {
        showToast?.(
          t(skippedHidden.length === 1 ? 'app.skippedHiddenOne' : 'app.skippedHiddenMany', {
            count: skippedHidden.length.toLocaleString(),
          }),
          'info'
        );
      }
      const prefixed = prefixUploadRelativePaths(shareable, activeUploadTargetPath);
      onUploadFiles(prefixed);
    },
    [activeUploadTargetPath, canUpload, onUploadFiles, showToast, t]
  );

  const handleUploadButtonClick = useCallback(() => {
    if (!canUpload) {
      showToast?.(t('folderBrowser.uploadsDisabled'), 'error');
      return;
    }
    fileInputRef.current?.click();
  }, [canUpload, showToast, t]);

  const handleFileInputChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const files = e.target.files;
      if (files && files.length > 0) {
        dispatchFolderUpload(extractFilesFromList(files));
      }
      e.target.value = '';
    },
    [dispatchFolderUpload]
  );

  const handleDragEnter = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
      if (!canUpload || !onUploadFiles) return;
      if (!e.dataTransfer?.types?.includes('Files')) return;
      e.preventDefault();
      e.stopPropagation();
      dragDepthRef.current += 1;
      if (dragDepthRef.current === 1) {
        setIsDraggingFiles(true);
        onDragStateChange?.(true);
      }
    },
    [canUpload, onDragStateChange, onUploadFiles]
  );

  const handleDragOver = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
      if (!canUpload || !onUploadFiles) return;
      if (!e.dataTransfer?.types?.includes('Files')) return;
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = 'copy';
    },
    [canUpload, onUploadFiles]
  );

  const handleDragLeave = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
      if (!canUpload || !onUploadFiles) return;
      e.preventDefault();
      e.stopPropagation();
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
      if (dragDepthRef.current === 0) {
        setIsDraggingFiles(false);
        onDragStateChange?.(false);
      }
    },
    [canUpload, onDragStateChange, onUploadFiles]
  );

  const handleDrop = useCallback(
    async (e: React.DragEvent<HTMLDivElement>) => {
      if (!canUpload || !onUploadFiles) return;
      e.preventDefault();
      e.stopPropagation();
      dragDepthRef.current = 0;
      setIsDraggingFiles(false);
      onDragStateChange?.(false);

      if (!e.dataTransfer) return;
      try {
        const scanned = await scanDataTransferItems(e.dataTransfer.items);
        if (scanned.length > 0) {
          dispatchFolderUpload(scanned);
          return;
        }
        if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
          dispatchFolderUpload(extractFilesFromList(e.dataTransfer.files));
        }
      } catch (error) {
        if (error instanceof Error && error.message.trim()) {
          showToast?.(error.message, 'error', { lang: getFallbackLang(locale, true) });
        } else {
          showToast?.(t('app.droppedFilesReadError'), 'error');
        }
      }
    },
    [canUpload, dispatchFolderUpload, locale, onDragStateChange, onUploadFiles, showToast, t]
  );

  const handleOpenMkdirModal = useCallback(() => {
    if (!canUpload) {
      showToast?.(t('folderBrowser.uploadsDisabled'), 'error');
      return;
    }
    setNewSubfolderName('');
    setMkdirError(null);
    setShowMkdirModal(true);
  }, [canUpload, showToast, t]);

  const handleCloseMkdirModal = useCallback(() => {
    if (isCreatingSubfolder) return;
    setShowMkdirModal(false);
    setMkdirError(null);
  }, [isCreatingSubfolder]);

  const resolveValidationErrorMessage = useCallback(
    (code: 'required' | 'tooLong' | 'noSlashes' | 'noLeadingDot' | 'invalid') => {
      switch (code) {
        case 'required':
          return t('folderBrowser.subfolderNameRequired');
        case 'tooLong':
          return t('folderBrowser.subfolderNameTooLong');
        case 'noSlashes':
          return t('folderBrowser.subfolderNameNoSlashes');
        case 'noLeadingDot':
          return t('folderBrowser.subfolderNameNoLeadingDot');
        default:
          return t('folderBrowser.subfolderNameInvalid');
      }
    },
    [t]
  );

  const handleCreateSubfolder = useCallback(
    async (e: React.SubmitEvent<HTMLFormElement>) => {
      e.preventDefault();
      if (isCreatingSubfolder) return;

      const validated = validateSubfolderName(newSubfolderName);
      if (!validated.ok) {
        const msg = resolveValidationErrorMessage(validated.error);
        setMkdirError(msg);
        showToast?.(msg, 'error');
        return;
      }

      setIsCreatingSubfolder(true);
      setMkdirError(null);
      const fallbackError = t('folderBrowser.createSubfolderFailed');

      try {
        const res = await fetch(serverUrl('/api/files/mkdir'), {
          method: 'POST',
          headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({
            parentPath: activeUploadTargetPath,
            name: validated.name,
          }),
        });

        const data = (await res.json().catch(() => ({}))) as {
          name?: string;
          path?: string;
          error?: string;
        };

        if (!res.ok) {
          const serverError =
            typeof data.error === 'string' && data.error.trim() ? data.error.trim() : '';
          const errorMsg = serverError || fallbackError;
          setMkdirError(errorMsg);
          showToast?.(
            errorMsg,
            'error',
            serverError ? { lang: getFallbackLang(locale, true) } : undefined
          );
          return;
        }

        const createdLeaf = data.name || validated.name;
        const createdEntryRel = selectedUploadSubfolder
          ? `${selectedUploadSubfolder}/${createdLeaf}`
          : createdLeaf;

        onUpdateFolder((prev) => {
          if (!prev || prev.name !== folder.name) return prev;
          if (prev.files.some((item) => item.isDirectory && item.name === createdEntryRel)) {
            return prev;
          }
          const dirs = prev.files.filter((item) => item.isDirectory);
          const regularFiles = prev.files.filter((item) => !item.isDirectory);
          dirs.push({
            name: createdEntryRel,
            size: 0,
            path: '',
            isDirectory: true,
          });
          dirs.sort((a, b) => a.name.localeCompare(b.name));
          return {
            ...prev,
            files: [...dirs, ...regularFiles],
          };
        });

        setShowMkdirModal(false);
        setNewSubfolderName('');
        setMkdirError(null);
        showToast?.(t('folderBrowser.subfolderCreated', { name: createdLeaf }), 'success');
        onRefreshVault?.();
      } catch {
        setMkdirError(fallbackError);
        showToast?.(fallbackError, 'error');
      } finally {
        setIsCreatingSubfolder(false);
      }
    },
    [
      activeUploadTargetPath,
      folder.name,
      isCreatingSubfolder,
      locale,
      newSubfolderName,
      onRefreshVault,
      onUpdateFolder,
      resolveValidationErrorMessage,
      selectedUploadSubfolder,
      showToast,
      t,
    ]
  );

  return (
    <div
      className="relative space-y-3"
      data-testid="folder-browser"
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={(e) => void handleDrop(e)}
    >
      <input
        ref={fileInputRef}
        type="file"
        multiple
        onChange={handleFileInputChange}
        className="hidden"
        aria-hidden="true"
        tabIndex={-1}
        data-testid="folder-browser-file-input"
      />

      {isDraggingFiles && (
        <div
          data-testid="folder-browser-drop-overlay"
          className="absolute inset-0 z-20 rounded-2xl flex flex-col items-center justify-center gap-2 backdrop-blur-xs pointer-events-none"
          style={{
            background: 'color-mix(in srgb, var(--surface) 88%, transparent)',
            border: '2px dashed var(--accent)',
          }}
        >
          <div
            className="w-12 h-12 rounded-2xl flex items-center justify-center"
            style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
          >
            <Upload className="w-6 h-6" aria-hidden="true" />
          </div>
          <p className="font-display text-sm font-semibold text-center px-4" style={{ color: 'var(--text-primary)' }}>
            {t('folderBrowser.dropFilesHint', { target: activeUploadTargetPath })}
          </p>
        </div>
      )}

      <div
        className="p-3 rounded-xl flex flex-wrap items-center justify-between gap-2"
        style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
      >
        <div className="flex items-center gap-2 min-w-0">
          <button
            type="button"
            onClick={onBack}
            className="ab-btn ab-btn-ghost h-8 px-2.5 text-xs shrink-0"
          >
            <ArrowLeft className="w-3.5 h-3.5 rtl:rotate-180" />
            <span>{t('common.back')}</span>
          </button>
          <M3FolderIcon className="w-4 h-4 text-amber-500 shrink-0" />
          <div className="min-w-0">
            <p className="font-display text-xs sm:text-sm font-bold truncate" style={{ color: 'var(--text-primary)' }}>
              {folder.name}
            </p>
            <p className="text-[11px] font-mono tabular-nums" style={{ color: 'var(--text-tertiary)' }}>
              {regularFileCount} {regularFileCount === 1 ? t('common.file') : t('common.files')} · {formatByteCount(folder.totalBytes)}
              {trimmedQuery ? ` · ${filteredEntries.length}` : ''}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={handleOpenMkdirModal}
            disabled={!canUpload}
            title={!canUpload ? t('folderBrowser.uploadsDisabled') : undefined}
            className="ab-btn ab-btn-ghost h-8 px-2.5 text-xs shrink-0 disabled:opacity-50"
            data-testid="folder-browser-new-subfolder-btn"
          >
            <FolderPlus className="w-3.5 h-3.5" aria-hidden="true" />
            <span>{t('folderBrowser.newSubfolder')}</span>
          </button>

          {onUploadFiles && (
            <button
              type="button"
              onClick={handleUploadButtonClick}
              disabled={!canUpload}
              title={!canUpload ? t('folderBrowser.uploadsDisabled') : undefined}
              className="ab-btn ab-btn-ghost h-8 px-2.5 text-xs shrink-0 disabled:opacity-50"
              data-testid="folder-browser-upload-btn"
            >
              <Upload className="w-3.5 h-3.5" aria-hidden="true" />
              <span>{t('folderBrowser.uploadFiles')}</span>
            </button>
          )}

          <FolderArchiveDownloadButton
            folderName={folder.name}
            archivePath={folder.archivePath}
            totalBytes={folder.totalBytes}
            isEmpty={regularFileCount === 0}
            label={t('folderBrowser.downloadFolder')}
            getActiveDownload={getActiveDownload}
            onDownload={onDownload}
          />
        </div>
      </div>

      {selectedUploadSubfolder && (
        <div
          className="px-3 py-2 rounded-xl flex items-center justify-between gap-2 text-xs"
          style={{ background: 'var(--accent-soft)', border: '1px solid var(--border)', color: 'var(--text-primary)' }}
          data-testid="folder-browser-upload-target-banner"
        >
          <span className="truncate font-mono">
            <span className="font-sans font-medium me-1.5" style={{ color: 'var(--text-secondary)' }}>
              {t('folderBrowser.uploadTargetLabel')}
            </span>
            {activeUploadTargetPath}
          </span>
          <button
            type="button"
            onClick={() => setSelectedUploadSubfolder('')}
            className="w-6 h-6 rounded-md flex items-center justify-center shrink-0"
            style={{ color: 'var(--text-secondary)' }}
            aria-label={t('folderBrowser.resetUploadTarget')}
          >
            <X className="w-3.5 h-3.5" aria-hidden="true" />
          </button>
        </div>
      )}

      {folder.files.length > 0 && (
        <div className="relative w-full sm:w-72">
          <Search
            className="pointer-events-none absolute start-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5"
            style={{ color: 'var(--text-tertiary)' }}
          />
          <input
            type="text"
            placeholder={t('folderBrowser.searchInFolder')}
            aria-label={t('folder.searchAriaLabel', { name: folder.name })}
            value={folderSearchQuery}
            onChange={(e) => setFolderSearchQuery(e.target.value)}
            className="ab-input ps-9 pe-9 h-9 text-xs w-full"
          />
          {folderSearchQuery && (
            <button
              type="button"
              onClick={() => setFolderSearchQuery('')}
              className="absolute end-1 top-1/2 -translate-y-1/2 w-7 h-7 min-w-6 min-h-6 rounded-md flex items-center justify-center"
              style={{ color: 'var(--text-tertiary)' }}
              aria-label={t('folder.clearSearch')}
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
          <span
            role="status"
            aria-live="polite"
            aria-atomic="true"
            className="sr-only"
            data-testid="folder-search-status"
          >
            {searchStatusMessage}
          </span>
        </div>
      )}

      {folder.files.length === 0 ? (
        <div
          className="py-10 px-4 text-center rounded-2xl flex flex-col items-center gap-2"
          style={{ background: 'var(--surface)', border: '1px solid var(--border)' }}
        >
          <div
            className="w-10 h-10 rounded-xl flex items-center justify-center mb-1"
            style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
          >
            <FolderOpen className="w-5 h-5" style={{ color: 'var(--text-tertiary)' }} />
          </div>
          <p className="text-sm font-medium" style={{ color: 'var(--text-secondary)' }}>
            {t('folderBrowser.emptyFolder')}
          </p>
          <p className="text-xs max-w-sm" style={{ color: 'var(--text-tertiary)' }}>
            {folder.name}
          </p>
          <div className="flex flex-wrap items-center justify-center gap-2 mt-2">
            {onUploadFiles && (
              <button
                type="button"
                onClick={handleUploadButtonClick}
                disabled={!canUpload}
                title={!canUpload ? t('folderBrowser.uploadsDisabled') : undefined}
                className="ab-btn ab-btn-primary h-8 px-3 text-xs disabled:opacity-50"
                data-testid="folder-browser-empty-upload-btn"
              >
                <Upload className="w-3.5 h-3.5" aria-hidden="true" />
                <span>{t('folderBrowser.uploadFiles')}</span>
              </button>
            )}
            <button
              type="button"
              onClick={handleOpenMkdirModal}
              disabled={!canUpload}
              title={!canUpload ? t('folderBrowser.uploadsDisabled') : undefined}
              className="ab-btn ab-btn-ghost h-8 px-3 text-xs disabled:opacity-50"
              data-testid="folder-browser-empty-new-subfolder-btn"
            >
              <FolderPlus className="w-3.5 h-3.5" aria-hidden="true" />
              <span>{t('folderBrowser.newSubfolder')}</span>
            </button>
            <button
              type="button"
              onClick={onBack}
              className="ab-btn ab-btn-ghost h-8 px-3 text-xs"
            >
              <ArrowLeft className="w-3.5 h-3.5 rtl:rotate-180" />
              <span>{t('folderBrowser.backToVault')}</span>
            </button>
          </div>
        </div>
      ) : filteredEntries.length === 0 ? (
        <div
          className="py-10 px-4 text-center rounded-2xl flex flex-col items-center gap-2"
          style={{ background: 'var(--surface)', border: '1px solid var(--border)' }}
        >
          <div
            className="w-10 h-10 rounded-xl flex items-center justify-center mb-1"
            style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
          >
            <Search className="w-5 h-5" style={{ color: 'var(--text-tertiary)' }} />
          </div>
          <p className="text-sm font-medium" style={{ color: 'var(--text-secondary)' }}>
            {t('folderBrowser.noMatchingFilesTitle')}
          </p>
          <p className="text-xs max-w-sm" style={{ color: 'var(--text-tertiary)' }}>
            {t('folderBrowser.noMatchingFilesDesc', { folder: folder.name, query: trimmedQuery })}
          </p>
          <button
            type="button"
            onClick={() => setFolderSearchQuery('')}
            className="ab-btn ab-btn-ghost h-8 px-3 text-xs mt-2"
          >
            <X className="w-3.5 h-3.5" />
            <span>{t('common.clear')}</span>
          </button>
        </div>
      ) : (
        <div
          className="rounded-2xl divide-y"
          style={{ border: '1px solid var(--border)', borderColor: 'var(--border)' }}
        >
          {filteredEntries.map((item) => {
            const isRowDecrypting = Boolean(isDecrypting && decryptTargetPath === item.entry.path);
            return (
              <FolderBrowserRow
                key={`${item.isDirectory ? 'dir' : 'file'}:${item.entry.name}`}
                item={item}
                isEditing={renamingEntry === item.entry.name}
                isUploadTarget={item.isDirectory && selectedUploadSubfolder === item.entry.name}
                canUpload={canUpload && Boolean(onUploadFiles)}
                isDecrypting={isRowDecrypting}
                decryptStage={isRowDecrypting ? decryptStage : 'idle'}
                decryptProgress={isRowDecrypting ? decryptProgress : null}
                timing={localDownloadTimings[item.trackingKey]}
                activeLinkPaths={activeLinkPaths}
                getActiveDownload={getActiveDownload}
                onStartRename={handleStartRename}
                onCancelRename={handleCancelRename}
                onRenamed={handleEntryRenamed}
                onRenameError={handleRenameError}
                onPreviewFile={onPreviewFile}
                onDecryptFile={onDecryptFile}
                onDownload={onDownload}
                onShareFile={onShareFile}
                onDelete={handleRequestDelete}
                onSelectUploadTarget={handleSelectUploadTarget}
              />
            );
          })}
        </div>
      )}

      <ConfirmModal
        isOpen={Boolean(deleteTarget)}
        title={
          deleteTarget?.isDirectory
            ? t('fileTransfer.deleteFolderTitle')
            : t('fileTransfer.deleteFileTitle')
        }
        message={
          deleteTarget?.isDirectory
            ? t('fileTransfer.deleteFolderMessage')
            : t('fileTransfer.deleteFileMessage')
        }
        itemName={deleteTarget?.name}
        itemType={deleteTarget?.isDirectory ? 'folder' : 'file'}
        confirmLabel={
          deleteTarget?.isDirectory
            ? t('fileTransfer.deleteFolderConfirm')
            : t('fileTransfer.deleteFileConfirm')
        }
        pendingLabel={t('fileTransfer.deleting')}
        onConfirm={async () => {
          if (!deleteTarget) return true;
          return executeNestedDelete(deleteTarget);
        }}
        onClose={() => setDeleteTarget(null)}
      />

      <AccessibleModal
        isOpen={showMkdirModal}
        onClose={handleCloseMkdirModal}
        ariaLabelledBy={mkdirTitleId}
        initialFocusRef={mkdirInputRef}
        dismissible={!isCreatingSubfolder}
        className="w-full max-w-md rounded-2xl p-5 shadow-2xl space-y-4"
      >
        <div data-testid="folder-browser-mkdir-modal" className="space-y-4">
        <div className="flex items-start justify-between gap-3">
          <div className="space-y-1 min-w-0">
            <h3
              id={mkdirTitleId}
              className="font-display text-base font-bold"
              style={{ color: 'var(--text-primary)' }}
            >
              {t('folderBrowser.newSubfolderTitle')}
            </h3>
            <p className="text-xs font-mono truncate" style={{ color: 'var(--text-tertiary)' }}>
              {t('folderBrowser.newSubfolderParent', { parent: activeUploadTargetPath })}
            </p>
          </div>
          <button
            type="button"
            onClick={handleCloseMkdirModal}
            disabled={isCreatingSubfolder}
            className="w-7 h-7 rounded-lg flex items-center justify-center shrink-0"
            style={{ color: 'var(--text-tertiary)' }}
            aria-label={t('common.close')}
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        <form onSubmit={(e) => void handleCreateSubfolder(e)} className="space-y-3">
          <div className="space-y-1.5">
            <label
              htmlFor={mkdirInputId}
              className="block text-xs font-medium"
              style={{ color: 'var(--text-secondary)' }}
            >
              {t('folderBrowser.subfolderNameLabel')}
            </label>
            <input
              ref={mkdirInputRef}
              id={mkdirInputId}
              type="text"
              value={newSubfolderName}
              onChange={(e) => {
                setNewSubfolderName(e.target.value);
                if (mkdirError) setMkdirError(null);
              }}
              placeholder={t('folderBrowser.subfolderNamePlaceholder')}
              disabled={isCreatingSubfolder}
              className="ab-input w-full h-9 px-3 text-sm"
              data-testid="folder-browser-mkdir-input"
            />
            {mkdirError && (
              <p
                role="alert"
                className="text-xs font-medium"
                style={{ color: 'var(--danger, #ef4444)' }}
                data-testid="folder-browser-mkdir-error"
              >
                {mkdirError}
              </p>
            )}
          </div>

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={handleCloseMkdirModal}
              disabled={isCreatingSubfolder}
              className="ab-btn ab-btn-ghost h-9 px-3.5 text-xs"
            >
              {t('common.cancel')}
            </button>
            <button
              type="submit"
              disabled={isCreatingSubfolder}
              className="ab-btn ab-btn-primary h-9 px-3.5 text-xs"
              data-testid="folder-browser-mkdir-submit"
            >
              {isCreatingSubfolder ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                  <span>{t('folderBrowser.creatingSubfolder')}</span>
                </>
              ) : (
                <>
                  <FolderPlus className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>{t('folderBrowser.createSubfolderConfirm')}</span>
                </>
              )}
            </button>
          </div>
        </form>
        </div>
      </AccessibleModal>
    </div>
  );
};
