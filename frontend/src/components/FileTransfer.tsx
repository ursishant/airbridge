import { serverUrl } from '../utils/serverUrl';
import React, { useState, useMemo, useEffect, useCallback, Suspense } from 'react';
import { m, AnimatePresence } from 'framer-motion';
import {
  Download,
  Trash2,
  Loader2,
  Search,
  LayoutGrid,
  List,
  CheckSquare,
  Square,
  FolderOpen,
  Zap,
  Lock,
  Link2,
  Folder,
  ChevronDown,
  FilePlus2,
} from 'lucide-react';
import type { CollisionPolicy, RoomSettings, ServerInfo } from '../hooks/useWebSocket';
import { useTabList } from '../hooks/useTabList';
import type { VaultAsyncStatus, VaultFileItem } from '../hooks/useVaultFiles';
import { AsyncStateNotice } from './AsyncStateNotice';
import { requestHostAction } from '../utils/hostActions';
import { M3FolderIcon, M3DocumentIcon } from './M3Icons';
import type { OpenedFolderState } from './FolderBrowser';
import { ConfirmModal } from './ConfirmModal';
import { SlidingIndicator } from './SlidingIndicator';
import { VaultInlineRenameForm } from './VaultInlineRenameForm';
import { VaultItemActionBar } from './VaultItemActionBar';
import {
  indexVaultFiles,
  type VaultFilterCategory,
} from '../utils/fileClassification';
import {
  buildVaultEntryMetadata,
  createVaultItemHandlers,
  filterVaultEntryMetadata,
  type VaultRowActions,
  type VaultRowMetadata,
} from '../utils/vaultListMetadata';
import type { ShareLinkModalConfig, ShareLinkTarget } from './ShareLinkModal';
import { countPendingShareRequests } from '../hooks/useShareLinks';
import { ShareLinksContext, useShareLinksContext } from '../hooks/useShareLinksContext';
import {
  buildVaultItemInteractiveSurfaceProps,
  getDecryptProgressBarWidth,
  type VaultDecryptProgressState,
  type VaultDecryptStage,
} from '../utils/vaultItemActions';

import { ModalLoadingShell, TabLoadingShell } from './LoadingShells';
import {
  LazyActiveLinksDrawer,
  LazyFilePreviewModal,
  LazyFolderBrowser,
  LazyShareLinkModal,
  LazyTextSnippetModal,
  LazyVaultDecryptModal,
  LazyVaultFolderModal,
  createPrefetchHandlers,
} from '../utils/lazyRegistry';

const FilePreviewModal = LazyFilePreviewModal.Component;
const FolderBrowser = LazyFolderBrowser.Component;
const ShareLinkModal = LazyShareLinkModal.Component;
const ActiveLinksDrawer = LazyActiveLinksDrawer.Component;
const TextSnippetModal = LazyTextSnippetModal.Component;
const VaultDecryptModal = LazyVaultDecryptModal.Component;
const VaultFolderModal = LazyVaultFolderModal.Component;
import { InteractiveSurface } from './InteractiveSurface';
import { getAuthHeaders, ensureDownloadToken, appendAuthQueryParams } from '../utils/device';
import {
  GRID_THUMBNAIL_WIDTH,
  GRID_THUMBNAIL_HEIGHT,
  canFallbackToRawThumbnail,
  buildGridThumbnailPath,
} from '../utils/thumbnailGuard';
import { useEncryptedFileDecrypt } from '../hooks/useEncryptedFileDecrypt';
import {
  getMobileSaveHint,
  isIosDevice,
  isMobileDevice,
  supportsServiceWorkerStream,
} from '../utils/downloadCapabilities';
import type { TransferEncryptedSource, TransferJob } from '../utils/transferManager';
import {
  useActiveDownloadForKey,
  useTransferManagerActions,
} from '../hooks/useTransferManager';
import {
  useResponsiveGridColumns,
  useWindowVirtualizer,
} from '../hooks/useWindowVirtualizer';
import { formatDurationMs, formatByteCount } from '../utils/formatDuration';
import { useTranslation } from '../i18n';

export interface TransferTimingRecord {
  kind: 'upload' | 'download';
  durationMs: number;
  speedMBs?: number;
}

interface FileTransferProps {
  isMac: boolean;
  isWindows?: boolean;
  serverInfo?: ServerInfo | null;
  files: VaultFileItem[];
  vaultStatus?: VaultAsyncStatus;
  vaultError?: string | null;
  isRefreshingVault?: boolean;
  onOptimisticRemove: (names: string | string[]) => void;
  onRefreshFiles: () => void;
  onRetryVault?: () => void;
  transferTimings?: Record<string, TransferTimingRecord>;
  autoReceiveDrops: boolean;
  onToggleAutoReceiveDrops: () => void;
  mobileTurboParallel: boolean;
  onToggleMobileTurboParallel: () => void;
  encryptEnabled?: boolean;
  showToast: (msg: string, type?: 'info' | 'success' | 'error' | 'warning') => void;
  decryptTarget?: TransferEncryptedSource | null;
  onDecryptTargetChange?: (target: TransferEncryptedSource | null) => void;
  previewFile?: VaultFileItem | null;
  onPreviewFileChange?: (file: VaultFileItem | null) => void;
  pendingFolderToOpen?: VaultFileItem | null;
  onPendingFolderConsumed?: () => void;
  roomSettings?: RoomSettings;
  onUpdateRoomSettings?: (patch: Partial<RoomSettings>) => Promise<boolean>;
  onUpdateVaultDestination?: (destination: string) => Promise<{ ok: boolean; downloadsDir?: string; error?: string }>;
}

type FilterCategory = VaultFilterCategory;

const MAX_BULK_DELETE_FILES = 500;
const TABLE_ROW_ESTIMATE_PX = 60;
const TABLE_ROW_OVERSCAN = 6;
const GRID_ROW_ESTIMATE_PX = 248;
const GRID_ROW_GAP_PX = 12;
const GRID_ROW_OVERSCAN = 3;

interface DownloadAllZipButtonProps {
  totalVaultSize: number;
  label: string;
  getActiveDownloadForKey: (trackingKey: string) => TransferJob | undefined;
  onDownloadAll: () => void;
}

const DownloadAllZipButton: React.FC<DownloadAllZipButtonProps> = React.memo(
  ({ totalVaultSize, label, getActiveDownloadForKey, onDownloadAll }) => {
    const activeAllDownload = useActiveDownloadForKey(
      'AirBridge_Files.zip',
      getActiveDownloadForKey
    );
    const isAllDownloading = Boolean(activeAllDownload);

    return (
      <button
        onClick={onDownloadAll}
        disabled={isAllDownloading}
        className="ab-btn ab-btn-ghost h-8 px-3 text-xs"
      >
        {isAllDownloading ? (
          <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
        ) : (
          <Download className="w-3.5 h-3.5 shrink-0" />
        )}
        <span>{label} ({formatByteCount(totalVaultSize)})</span>
      </button>
    );
  }
);
DownloadAllZipButton.displayName = 'DownloadAllZipButton';

interface VaultTableRowProps {
  meta: VaultRowMetadata;
  isFirst: boolean;
  isLast: boolean;
  isSelected: boolean;
  isEditing: boolean;
  isOpeningFolder: boolean;
  isDecrypting: boolean;
  decryptStage: VaultDecryptStage;
  decryptProgress: VaultDecryptProgressState | null;
  timing?: TransferTimingRecord;
  activeLinkPaths: Set<string>;
  encryptedMenuCloseSignal: number;
  revealTitle: string;
  canRevealInFileManager: boolean;
  actions: VaultRowActions;
  measureRef: (node: HTMLDivElement | null) => void;
}

const VaultTableRow: React.FC<VaultTableRowProps> = React.memo(
  ({
    meta,
    isFirst,
    isLast,
    isSelected,
    isEditing,
    isOpeningFolder,
    isDecrypting,
    decryptStage,
    decryptProgress,
    timing,
    activeLinkPaths,
    encryptedMenuCloseSignal,
    revealTitle,
    canRevealInFileManager,
    actions,
    measureRef,
  }) => {
    const { t } = useTranslation();
    const { file, isDirectory, isEncrypted, canPreview, typeLabel, trackingKey, shareRelPath } = meta;
    const activeDownload = useActiveDownloadForKey(trackingKey, actions.getActiveDownloadForKey);
    const isThisDownloading = Boolean(activeDownload);

    const h = useMemo(() => createVaultItemHandlers(actions, meta), [actions, meta]);

    const cornerClasses = `${isFirst ? 'rounded-t-2xl' : ''} ${isLast ? 'rounded-b-2xl' : ''}`.trim();

    return (
      <div
        ref={measureRef}
        data-vault-item={file.name}
        className={`px-3 sm:px-4 py-2.5 sm:py-3 flex flex-col gap-2 transition-colors group ${cornerClasses}`}
        style={{
          background: isSelected ? 'var(--accent-soft)' : 'var(--surface)',
          borderTop: isFirst ? undefined : '1px solid var(--border)',
        }}
      >
        <div className="flex items-center justify-between gap-2 sm:gap-3">
          <div className="flex items-center gap-2 sm:gap-3 min-w-0 flex-1">
            <button
              onClick={h.select}
              className={`w-6 h-6 flex items-center justify-center rounded-md transition-opacity shrink-0 ${
                isSelected ? 'opacity-100' : 'opacity-40 group-hover:opacity-100'
              }`}
              style={{ color: isSelected ? 'var(--accent)' : 'var(--text-tertiary)' }}
              title={isSelected ? t('fileTransfer.deselectItem') : t('fileTransfer.selectItem')}
            >
              {isSelected ? <CheckSquare className="w-4 h-4" /> : <Square className="w-4 h-4" />}
            </button>

            <div
              className="w-8 h-8 sm:w-9 sm:h-9 rounded-lg flex items-center justify-center shrink-0"
              style={{
                background: isEncrypted ? 'rgba(16, 185, 129, 0.12)' : 'var(--surface-alt)',
                border: `1px solid ${isEncrypted ? 'rgba(16, 185, 129, 0.25)' : 'var(--border)'}`,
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

            {isEditing ? (
              <div className="min-w-0 flex-1 space-y-1">
                <VaultInlineRenameForm
                  targetPath={file.name}
                  initialName={file.name}
                  isDirectory={isDirectory}
                  variant="list"
                  testIdPrefix="inline-rename"
                  fallbackError="Failed to rename item"
                  onRenamed={h.renamed}
                  onError={actions.onRenameError}
                  onCancel={actions.onCancelRename}
                />
                <span className="flex items-center gap-1.5 text-[11px] font-mono tabular-nums truncate" style={{ color: 'var(--text-tertiary)' }}>
                  <span>{isEncrypted ? 'Encrypted' : typeLabel}</span>
                  <span>·</span>
                  {isDirectory ? (
                    <span className="truncate">
                      {file.fileCount || 0} items · {formatByteCount(file.size)}
                    </span>
                  ) : (
                    <span>{formatByteCount(file.size)}</span>
                  )}
                </span>
              </div>
            ) : (
              <InteractiveSurface
                {...buildVaultItemInteractiveSurfaceProps({
                  name: file.name,
                  isDirectory,
                  canPreview,
                  onOpenFolder: h.open,
                  onPreview: h.preview,
                  openFolderLabel: t('fileTransfer.openFolderAria', { name: file.name }),
                  previewLabel: t('fileTransfer.previewItemAria', { name: file.name }),
                })}
                className="min-w-0 flex-1 rounded-lg"
              >
                <span className="block font-display text-xs sm:text-sm font-semibold truncate" style={{ color: 'var(--text-primary)' }}>
                  {file.name}
                </span>
                <span className="flex items-center gap-1.5 text-[11px] font-mono tabular-nums truncate" style={{ color: 'var(--text-tertiary)' }}>
                  {isEncrypted ? (
                    <>
                      <span>{formatByteCount(file.size)}</span>
                      <span>·</span>
                      <span style={{ color: 'var(--success)', fontWeight: 600 }}>Encrypted</span>
                    </>
                  ) : (
                    <>
                      <span>{typeLabel}</span>
                      <span>·</span>
                      {isDirectory ? (
                        <span className="truncate">
                          {file.fileCount || 0} items · {formatByteCount(file.size)}
                        </span>
                      ) : (
                        <span>{formatByteCount(file.size)}</span>
                      )}
                    </>
                  )}
                  {timing && (
                    <>
                      <span>·</span>
                      <span style={{ color: 'var(--success)' }}>
                        {timing.kind === 'upload' ? 'Up' : 'Down'} {formatDurationMs(timing.durationMs)}
                        {timing.speedMBs ? ` (${timing.speedMBs} MB/s)` : ''}
                      </span>
                    </>
                  )}
                </span>
              </InteractiveSurface>
            )}
          </div>

          <VaultItemActionBar
            layout="list"
            itemName={file.name}
            shareRelPath={shareRelPath}
            isDirectory={isDirectory}
            isEncrypted={isEncrypted}
            canPreview={canPreview}
            isEditing={isEditing}
            isOpeningFolder={isOpeningFolder}
            isDownloading={isThisDownloading}
            activeDownload={activeDownload}
            isDecrypting={isDecrypting}
            decryptStage={isDecrypting ? decryptStage : 'idle'}
            decryptProgress={isDecrypting ? decryptProgress : null}
            activeLinkPaths={activeLinkPaths}
            encryptedMenuCloseSignal={encryptedMenuCloseSignal}
            revealTitle={revealTitle}
            onRename={h.rename}
            onOpenFolder={h.open}
            onPreview={h.preview}
            onDecrypt={h.decrypt}
            onDownload={h.download}
            onDownloadEncrypted={h.downloadEncrypted}
            onShare={h.share}
            onReveal={canRevealInFileManager ? h.reveal : undefined}
            onDelete={h.del}
          />
        </div>

        {isDecrypting && (
          <div className="w-full h-1.5 rounded-full overflow-hidden" style={{ background: 'var(--surface-alt)' }}>
            <div
              className="h-full rounded-full transition-all duration-200"
              style={{
                background: 'var(--success)',
                width: getDecryptProgressBarWidth(decryptStage, decryptProgress),
              }}
            />
          </div>
        )}
      </div>
    );
  }
);

interface VaultGridCardProps {
  meta: VaultRowMetadata;
  isSelected: boolean;
  isEditing: boolean;
  isOpeningFolder: boolean;
  isDecrypting: boolean;
  decryptStage: VaultDecryptStage;
  decryptProgress: VaultDecryptProgressState | null;
  timing?: TransferTimingRecord;
  useRawFallback: boolean;
  isBrokenImage: boolean;
  activeLinkPaths: Set<string>;
  encryptedMenuCloseSignal: number;
  actions: VaultRowActions;
}

const VaultGridCard: React.FC<VaultGridCardProps> = React.memo(
  ({
    meta,
    isSelected,
    isEditing,
    isOpeningFolder,
    isDecrypting,
    decryptStage,
    decryptProgress,
    timing,
    useRawFallback,
    isBrokenImage,
    activeLinkPaths,
    encryptedMenuCloseSignal,
    actions,
  }) => {
    const { t } = useTranslation();
    const {
      file,
      isDirectory,
      isEncrypted,
      canPreview,
      typeLabel,
      trackingKey,
      shareRelPath,
      canRequestThumbnail,
    } = meta;
    const activeDownload = useActiveDownloadForKey(trackingKey, actions.getActiveDownloadForKey);
    const isThisDownloading = Boolean(activeDownload);
    const isImg = canRequestThumbnail && !isBrokenImage;
    const thumbnailSrc = isImg
      ? useRawFallback
        ? appendAuthQueryParams(serverUrl(file.path))
        : appendAuthQueryParams(
            serverUrl(buildGridThumbnailPath(file.name, file.modifiedAt, file.size, GRID_THUMBNAIL_WIDTH))
          )
      : '';

    const h = useMemo(() => createVaultItemHandlers(actions, meta), [actions, meta]);
    const handleImgErr = useCallback(
      () => actions.onImageError(meta, useRawFallback),
      [actions, meta, useRawFallback]
    );

    return (
      <div
        data-vault-item={file.name}
        className="rounded-xl p-3.5 flex flex-col justify-between transition-colors"
        style={{
          background: isSelected ? 'var(--accent-soft)' : 'var(--surface-alt)',
          border: `1px solid ${isSelected ? 'var(--accent)' : 'var(--border)'}`,
        }}
      >
        {/* Uniform Visual Top Preview Area (Thumbnail or Folder/File Emblem) */}
        {isImg ? (
          <InteractiveSurface
            {...buildVaultItemInteractiveSurfaceProps({
              name: file.name,
              isDirectory: false,
              canPreview,
              onPreview: h.preview,
              previewLabel: t('fileTransfer.previewItemAria', { name: file.name }),
            })}
            className="relative block w-full h-28 mb-3 rounded-lg overflow-hidden bg-black/5 dark:bg-black/20"
            style={{ border: '1px solid var(--border)' }}
          >
            <img
              src={thumbnailSrc}
              alt={file.name}
              className="w-full h-full object-cover"
              loading="lazy"
              decoding="async"
              width={GRID_THUMBNAIL_WIDTH}
              height={GRID_THUMBNAIL_HEIGHT}
              onError={handleImgErr}
            />
          </InteractiveSurface>
        ) : (
          <InteractiveSurface
            {...buildVaultItemInteractiveSurfaceProps({
              name: file.name,
              isDirectory,
              canPreview,
              onOpenFolder: h.open,
              onPreview: h.preview,
              openFolderLabel: t('fileTransfer.openFolderAria', { name: file.name }),
              previewLabel: t('fileTransfer.previewItemAria', { name: file.name }),
            })}
            className="relative w-full h-28 mb-3 rounded-lg flex flex-col items-center justify-center gap-1.5"
            style={{ background: 'var(--surface)', border: '1px solid var(--border)' }}
          >
            {isDirectory ? (
              <M3FolderIcon className="w-7 h-7 text-amber-500" />
            ) : isEncrypted ? (
              <Lock className="w-7 h-7" style={{ color: 'var(--success)' }} />
            ) : (
              <M3DocumentIcon className="w-7 h-7" style={{ color: 'var(--accent)' }} />
            )}
            <span
              className="text-[11px] font-mono font-semibold px-2 py-0.5 rounded-full"
              style={{ background: 'var(--surface-alt)', color: 'var(--text-secondary)' }}
            >
              {formatByteCount(file.size)}
            </span>
          </InteractiveSurface>
        )}

        <div className="flex items-center gap-2.5 min-w-0">
          <button
            onClick={h.select}
            className="w-6 h-6 min-w-6 min-h-6 flex items-center justify-center shrink-0"
            style={{ color: isSelected ? 'var(--accent)' : 'var(--text-tertiary)' }}
            title={isSelected ? t('fileTransfer.deselectItem') : t('fileTransfer.selectItem')}
          >
            {isSelected ? <CheckSquare className="w-4 h-4" /> : <Square className="w-4 h-4 opacity-50" />}
          </button>

          <div className="min-w-0 flex-1">
            {isEditing ? (
              <VaultInlineRenameForm
                targetPath={file.name}
                initialName={file.name}
                isDirectory={isDirectory}
                variant="grid"
                testIdPrefix="inline-rename"
                fallbackError="Failed to rename item"
                onRenamed={h.renamed}
                onError={actions.onRenameError}
                onCancel={actions.onCancelRename}
              />
            ) : (
              <p className="text-xs font-semibold truncate" style={{ color: 'var(--text-primary)' }} title={file.name}>
                {file.name}
              </p>
            )}
            <p className="text-[11px] font-mono tabular-nums mt-0.5 truncate" style={{ color: 'var(--text-tertiary)' }}>
              {typeLabel} ·{' '}
              {isDirectory
                ? `${file.fileCount || 0} items · ${formatByteCount(file.size)}`
                : formatByteCount(file.size)}
              {timing ? ` · ${timing.kind === 'upload' ? 'Up' : 'Down'} ${formatDurationMs(timing.durationMs)}` : ''}
            </p>
          </div>
        </div>

        <VaultItemActionBar
          layout="grid"
          itemName={file.name}
          shareRelPath={shareRelPath}
          isDirectory={isDirectory}
          isEncrypted={isEncrypted}
          canPreview={canPreview}
          isEditing={isEditing}
          isOpeningFolder={isOpeningFolder}
          isDownloading={isThisDownloading}
          activeDownload={activeDownload}
          isDecrypting={isDecrypting}
          decryptStage={isDecrypting ? decryptStage : 'idle'}
          decryptProgress={isDecrypting ? decryptProgress : null}
          activeLinkPaths={activeLinkPaths}
          encryptedMenuCloseSignal={encryptedMenuCloseSignal}
          onRename={h.rename}
          onOpenFolder={h.open}
          onPreview={h.preview}
          onDecrypt={h.decrypt}
          onDownload={h.download}
          onDownloadEncrypted={h.downloadEncrypted}
          onShare={h.share}
          onDelete={h.del}
        />
      </div>
    );
  }
);

interface VaultListRenderState {
  entries: readonly VaultRowMetadata[];
  tabPanelProps: React.HTMLAttributes<HTMLDivElement>;
  selectedFiles: Set<string>;
  renamingItem: string | null;
  loadingFolderName: string | null;
  isDecrypting: boolean;
  decryptTargetPath: string | null;
  decryptStage: VaultDecryptStage;
  decryptProgress: VaultDecryptProgressState | null;
  mergedDownloadTimings: Record<string, TransferTimingRecord>;
  activeLinkPaths: Set<string>;
  encryptedMenuCloseSignal: number;
  actions: VaultRowActions;
}

interface VirtualizedVaultTableProps {
  state: VaultListRenderState;
  revealTitle: string;
  canRevealInFileManager: boolean;
}

const VirtualizedVaultTable: React.FC<VirtualizedVaultTableProps> = ({
  state,
  revealTitle,
  canRevealInFileManager,
}) => {
  const { entries } = state;
  const getItemKey = useCallback(
    (index: number) => entries[index]?.file.name ?? index,
    [entries]
  );

  const { containerRef, virtualItems, paddingTop, paddingBottom, measureElement } =
    useWindowVirtualizer({
      count: entries.length,
      estimateSize: TABLE_ROW_ESTIMATE_PX,
      overscan: TABLE_ROW_OVERSCAN,
      getItemKey,
    });

  return (
    <div
      ref={containerRef}
      {...state.tabPanelProps}
      data-testid="vault-virtual-table"
      className="rounded-2xl"
      style={{
        border: '1px solid var(--border)',
        background: 'var(--surface)',
        paddingTop,
        paddingBottom,
      }}
    >
      {virtualItems.map((virtualItem) => {
        const meta = entries[virtualItem.index];
        if (!meta) return null;
        const { file, trackingKey } = meta;
        const isThisDecrypting = state.isDecrypting && state.decryptTargetPath === file.path;

        return (
          <VaultTableRow
            key={file.name}
            meta={meta}
            isFirst={virtualItem.index === 0}
            isLast={virtualItem.index === entries.length - 1}
            isSelected={state.selectedFiles.has(file.name)}
            isEditing={state.renamingItem === file.name}
            isOpeningFolder={state.loadingFolderName === file.name}
            isDecrypting={isThisDecrypting}
            decryptStage={isThisDecrypting ? state.decryptStage : 'idle'}
            decryptProgress={isThisDecrypting ? state.decryptProgress : null}
            timing={state.mergedDownloadTimings[trackingKey] || state.mergedDownloadTimings[file.name]}
            activeLinkPaths={state.activeLinkPaths}
            encryptedMenuCloseSignal={state.encryptedMenuCloseSignal}
            revealTitle={revealTitle}
            canRevealInFileManager={canRevealInFileManager}
            actions={state.actions}
            measureRef={measureElement(virtualItem.key)}
          />
        );
      })}
    </div>
  );
};

interface VirtualizedVaultGridProps {
  state: VaultListRenderState;
  rawFallbackImages: Set<string>;
  brokenImages: Set<string>;
}

const VirtualizedVaultGrid: React.FC<VirtualizedVaultGridProps> = ({
  state,
  rawFallbackImages,
  brokenImages,
}) => {
  const { entries } = state;
  const columnCount = useResponsiveGridColumns();
  const rowCount = Math.ceil(entries.length / columnCount);

  const getRowKey = useCallback(
    (rowIndex: number) => `${columnCount}:${rowIndex}`,
    [columnCount]
  );

  const { containerRef, virtualItems, paddingTop, paddingBottom, measureElement } =
    useWindowVirtualizer({
      count: rowCount,
      estimateSize: GRID_ROW_ESTIMATE_PX,
      gap: GRID_ROW_GAP_PX,
      overscan: GRID_ROW_OVERSCAN,
      getItemKey: getRowKey,
    });

  return (
    <div
      ref={containerRef}
      {...state.tabPanelProps}
      data-testid="vault-virtual-grid"
      data-grid-columns={columnCount}
      className="flex flex-col gap-3"
      style={{
        paddingTop,
        paddingBottom,
      }}
    >
      {virtualItems.map((virtualRow) => {
        const startItemIdx = virtualRow.index * columnCount;
        const rowEntries = entries.slice(startItemIdx, startItemIdx + columnCount);
        return (
          <div
            key={virtualRow.key}
            ref={measureElement(virtualRow.key)}
            className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3"
          >
            {rowEntries.map((meta) => {
              const { file, trackingKey, gridImageKey } = meta;
              const isThisDecrypting = state.isDecrypting && state.decryptTargetPath === file.path;
              return (
                <VaultGridCard
                  key={file.name}
                  meta={meta}
                  isSelected={state.selectedFiles.has(file.name)}
                  isEditing={state.renamingItem === file.name}
                  isOpeningFolder={state.loadingFolderName === file.name}
                  isDecrypting={isThisDecrypting}
                  decryptStage={isThisDecrypting ? state.decryptStage : 'idle'}
                  decryptProgress={isThisDecrypting ? state.decryptProgress : null}
                  timing={state.mergedDownloadTimings[trackingKey] || state.mergedDownloadTimings[file.name]}
                  useRawFallback={rawFallbackImages.has(gridImageKey)}
                  isBrokenImage={brokenImages.has(gridImageKey)}
                  activeLinkPaths={state.activeLinkPaths}
                  encryptedMenuCloseSignal={state.encryptedMenuCloseSignal}
                  actions={state.actions}
                />
              );
            })}
          </div>
        );
      })}
    </div>
  );
};

export const FileTransfer: React.FC<FileTransferProps> = ({
  isMac,
  isWindows = false,
  serverInfo,
  files: allFiles,
  vaultStatus = 'ready',
  vaultError = null,
  isRefreshingVault = false,
  onOptimisticRemove,
  onRefreshFiles,
  onRetryVault,
  transferTimings = {},
  autoReceiveDrops,
  onToggleAutoReceiveDrops,
  mobileTurboParallel,
  onToggleMobileTurboParallel,
  encryptEnabled = false,
  showToast,
  decryptTarget: controlledDecryptTarget,
  onDecryptTargetChange,
  previewFile: controlledPreviewFile,
  onPreviewFileChange,
  pendingFolderToOpen = null,
  onPendingFolderConsumed,
  roomSettings,
  onUpdateRoomSettings,
  onUpdateVaultDestination,
}) => {
  const { t } = useTranslation();
  const { enqueueDownload, recordCompletedDownload, getActiveDownloadForKey } =
    useTransferManagerActions();
  const shareLinksContext = useShareLinksContext({ standaloneFetch: true });
  const {
    links: activeShareLinks,
    activeLinkPaths,
    setOpenShareModalLinkId,
  } = shareLinksContext;
  const pendingShareRequestCount = useMemo(
    () => countPendingShareRequests(activeShareLinks),
    [activeShareLinks]
  );
  const [isActiveLinksOpen, setIsActiveLinksOpen] = useState(false);
  const [localPreviewFile, setLocalPreviewFile] = useState<VaultFileItem | null>(null);
  const previewFile =
    onPreviewFileChange !== undefined ? (controlledPreviewFile ?? null) : localPreviewFile;
  const setPreviewFile = useCallback(
    (file: VaultFileItem | null) => {
      if (onPreviewFileChange) {
        onPreviewFileChange(file);
      } else {
        setLocalPreviewFile(file);
      }
    },
    [onPreviewFileChange]
  );
  const [localDownloadTimings] = useState<Record<string, TransferTimingRecord>>({});
  const mergedDownloadTimings = useMemo(
    () => ({ ...transferTimings, ...localDownloadTimings }),
    [transferTimings, localDownloadTimings]
  );
  const [viewMode, setViewMode] = useState<'table' | 'grid'>('table');
  const [activeCategory, setActiveCategory] = useState<FilterCategory>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [deleteTarget, setDeleteTarget] = useState<{ name: string; isDirectory?: boolean } | null>(null);
  const [selectedFiles, setSelectedFiles] = useState<Set<string>>(new Set());
  const [brokenImages, setBrokenImages] = useState<Set<string>>(new Set());
  const [rawFallbackImages, setRawFallbackImages] = useState<Set<string>>(new Set());
  const [isBulkDeleting, setIsBulkDeleting] = useState(false);
  const [showBulkConfirm, setShowBulkConfirm] = useState(false);
  const isMobile = isMobileDevice();
  const isIos = isIosDevice();
  const mobileSaveHint = getMobileSaveHint();
  const [openedFolder, setOpenedFolder] = useState<OpenedFolderState | null>(null);
  const [loadingFolderName, setLoadingFolderName] = useState<string | null>(null);
  const [localDecryptTarget, setLocalDecryptTarget] = useState<TransferEncryptedSource | null>(null);
  const decryptTarget =
    onDecryptTargetChange !== undefined ? (controlledDecryptTarget ?? null) : localDecryptTarget;
  const setDecryptTarget = useCallback(
    (target: TransferEncryptedSource | null) => {
      if (onDecryptTargetChange) {
        onDecryptTargetChange(target);
      } else {
        setLocalDecryptTarget(target);
      }
    },
    [onDecryptTargetChange]
  );
  const [shareModalConfig, setShareModalConfig] = useState<ShareLinkModalConfig | null>(null);
  const [showSnippetModal, setShowSnippetModal] = useState(false);
  const canCreateSnippet = Boolean(serverInfo?.isHost) || roomSettings?.allowUploads !== false;

  const openSingleShareModal = useCallback((item: ShareLinkTarget) => {
    setShareModalConfig({ mode: 'send', items: [item] });
  }, []);

  const openBulkShareModal = () => {
    const selectedItems: ShareLinkTarget[] = allFiles
      .filter((f) => selectedFiles.has(f.name))
      .map((f) => ({
        relPath: f.name,
        name: f.name,
        size: f.size,
        isDirectory: f.isDirectory,
        fileCount: f.fileCount,
      }));
    if (selectedItems.length === 0) return;
    setShareModalConfig({ mode: 'send', items: selectedItems });
  };
  const {
    passphrase: decryptPassphrase,
    setPassphrase: setDecryptPassphrase,
    isDecrypting,
    decryptStage,
    decryptProgress,
    decryptError,
    webCryptoReady,
    httpsSwitchUrl,
    reset: resetDecrypt,
    decryptAndSave,
  } = useEncryptedFileDecrypt({
    httpsPort: serverInfo?.httpsPort,
    resetKey: decryptTarget?.path ?? null,
  });
  const [encryptedMenuCloseSignal, setEncryptedMenuCloseSignal] = useState(0);

  const openDecryptModal = useCallback(
    (target: { path: string; name: string; size?: number }) => {
      setEncryptedMenuCloseSignal((prev) => prev + 1);
      resetDecrypt();
      setDecryptTarget(target);
    },
    [resetDecrypt, setDecryptTarget]
  );

  const closeDecryptModal = () => {
    if (isDecrypting) return;
    setDecryptTarget(null);
    resetDecrypt();
  };

  // Dynamic host save-folder modal state
  const [showFolderModal, setShowFolderModal] = useState(false);

  // Host collision policy selector state
  const [isUpdatingPolicy, setIsUpdatingPolicy] = useState(false);
  const collisionPolicy: CollisionPolicy = roomSettings?.collisionPolicy || 'auto_suffix';

  // Inline rename state
  const [renamingItem, setRenamingItem] = useState<string | null>(null);

  const openFolderModal = () => {
    setShowFolderModal(true);
  };

  const handleCollisionPolicyChange = async (nextPolicy: CollisionPolicy) => {
    if (!onUpdateRoomSettings || nextPolicy === collisionPolicy) return;
    setIsUpdatingPolicy(true);
    try {
      const ok = await onUpdateRoomSettings({ collisionPolicy: nextPolicy });
      if (ok) {
        const label = nextPolicy === 'auto_suffix' ? 'Auto-Suffix' : nextPolicy === 'overwrite' ? 'Overwrite' : 'Skip';
        showToast(`Collision policy set to ${label}`);
      } else {
        showToast('Failed to update collision policy');
      }
    } finally {
      setIsUpdatingPolicy(false);
    }
  };

  const handleItemRenamed = useCallback(
    (originalName: string, updatedName: string) => {
      setRenamingItem(null);
      setSelectedFiles((prev) => {
        if (!prev.has(originalName)) return prev;
        const next = new Set(prev);
        next.delete(originalName);
        next.add(updatedName);
        return next;
      });
      showToast(`Renamed to ${updatedName}`);
      onRefreshFiles();
    },
    [showToast, onRefreshFiles]
  );

  const handleStartRename = useCallback((filename: string) => {
    setRenamingItem(filename);
  }, []);

  const handleCancelRename = useCallback(() => {
    setRenamingItem(null);
  }, []);

  const handleRequestDelete = useCallback(
    (target: { name: string; isDirectory?: boolean }) => {
      setDeleteTarget(target);
    },
    []
  );

  const handleBackFromFolder = useCallback(() => {
    setOpenedFolder(null);
  }, []);

  const handleGridImageError = useCallback((meta: VaultRowMetadata, useRawFallback: boolean) => {
    const { file, isDirectory, gridImageKey } = meta;
    if (!useRawFallback && canFallbackToRawThumbnail(file.name, file.size, isDirectory)) {
      setRawFallbackImages((prev) => {
        const next = new Set(prev);
        next.add(gridImageKey);
        return next;
      });
      return;
    }
    setBrokenImages((prev) => {
      const next = new Set(prev);
      next.add(gridImageKey);
      return next;
    });
  }, []);

  const executeDelete = async (filename: string) => {
    try {
      const headers = getAuthHeaders({ 'Content-Type': 'application/json' });
      let res = await fetch(serverUrl('/api/files/delete'), {
        method: 'POST',
        headers,
        body: JSON.stringify({ filename }),
      });

      if (!res.ok) {
        res = await fetch(serverUrl(`/api/files/${encodeURIComponent(filename)}`), {
          method: 'DELETE',
          headers,
        });
      }

      if (res.ok) {
        showToast(`Removed ${filename}`);
        onOptimisticRemove(filename);
        onRefreshFiles();
      } else {
        const data = await res.json().catch(() => ({}));
        showToast(data.error || 'Failed to delete file');
      }
    } catch {
      showToast('Failed to delete file');
    }
  };

  const toggleSelectFile = useCallback((filename: string) => {
    setSelectedFiles((prev) => {
      const next = new Set(prev);
      if (next.has(filename)) next.delete(filename);
      else next.add(filename);
      return next;
    });
  }, []);

  const toggleSelectAll = () => {
    if (selectedFiles.size === filteredFiles.length && filteredFiles.length > 0) {
      setSelectedFiles(new Set());
    } else {
      setSelectedFiles(new Set(filteredFiles.map((f) => f.name)));
    }
  };

  const executeBulkDelete = async () => {
    if (selectedFiles.size === 0) return;
    setIsBulkDeleting(true);
    const toDelete = Array.from(selectedFiles);
    let totalDeleted = 0;
    const deletedNames: string[] = [];
    let failedError: string | null = null;
    try {
      const headers = getAuthHeaders({ 'Content-Type': 'application/json' });
      for (let i = 0; i < toDelete.length; i += MAX_BULK_DELETE_FILES) {
        const chunk = toDelete.slice(i, i + MAX_BULK_DELETE_FILES);
        const res = await fetch(serverUrl('/api/files/bulk-delete'), {
          method: 'POST',
          headers,
          body: JSON.stringify({ filenames: chunk }),
        });

        if (res.ok) {
          const data = await res.json();
          const chunkDeleted = Array.isArray(data.deleted) ? data.deleted : chunk;
          deletedNames.push(...chunkDeleted);
          totalDeleted += typeof data.deletedCount === 'number' ? data.deletedCount : chunkDeleted.length;
        } else {
          const data = await res.json().catch(() => ({}));
          failedError = data.error || 'Failed to bulk delete items';
          break;
        }
      }

      if (deletedNames.length > 0) {
        onOptimisticRemove(deletedNames);
        setSelectedFiles((prev) => {
          const next = new Set(prev);
          for (const name of deletedNames) next.delete(name);
          return next;
        });
      }

      if (!failedError || deletedNames.length > 0) {
        onRefreshFiles();
      }

      if (failedError) {
        showToast(
          totalDeleted > 0
            ? `Deleted ${totalDeleted} item(s), then failed: ${failedError}`
            : failedError
        );
      } else {
        showToast(`Deleted ${totalDeleted || toDelete.length} item(s)`);
        setSelectedFiles(new Set());
      }
    } catch {
      if (deletedNames.length > 0) {
        onOptimisticRemove(deletedNames);
        setSelectedFiles((prev) => {
          const next = new Set(prev);
          for (const name of deletedNames) next.delete(name);
          return next;
        });
        onRefreshFiles();
      }
      showToast('Error during bulk deletion');
    } finally {
      setIsBulkDeleting(false);
      setShowBulkConfirm(false);
    }
  };

  const canRevealInFileManager = Boolean(
    serverInfo?.isHost && (isMac || isWindows || serverInfo?.isWindows)
  );

  const handleOpenInFinder = useCallback(async (filename?: string) => {
    const isWin = isWindows || serverInfo?.isWindows || serverInfo?.platform === 'win32';
    const result = await requestHostAction(
      '/api/open-in-finder',
      filename ? { filename } : {},
      {
        forbiddenError: 'Only the host machine can reveal files in local file manager',
        fallbackError: isWin ? 'Failed to reveal in Explorer' : 'Failed to reveal in Finder',
        networkError: 'Failed to open file manager',
      }
    );
    if (result.ok) {
      showToast(isWin ? 'Revealed in Explorer' : 'Revealed in Finder');
    } else {
      showToast(result.error || 'Failed to open file manager', 'error');
    }
  }, [isWindows, serverInfo?.isWindows, serverInfo?.platform, showToast]);

  const activeOpenedFolder =
    openedFolder && allFiles.some((f) => f.isDirectory && f.name === openedFolder.name)
      ? openedFolder
      : null;

  const handleOpenFolder = useCallback(
    async (folder: VaultFileItem) => {
      if (!folder.isDirectory) return;
      setLoadingFolderName(folder.name);
      try {
        const res = await fetch(serverUrl(`/api/folder-manifest/${encodeURIComponent(folder.name)}`), {
          headers: getAuthHeaders({ Accept: 'application/json' }),
        });
        if (!res.ok) {
          const errData = await res.json().catch(() => ({}));
          showToast(errData.error || 'Could not open folder');
          return;
        }
        const data = await res.json() as {
          folderName: string;
          totalBytes: number;
          files: Array<{ relativePath: string; size: number; url: string }>;
        };
        const mappedFiles: VaultFileItem[] = (Array.isArray(data.files) ? data.files : []).map((entry) => ({
          name: entry.relativePath,
          size: entry.size,
          path: entry.url,
          isDirectory: false,
        }));
        setSelectedFiles(new Set());
        setShowBulkConfirm(false);
        setOpenedFolder({
          name: data.folderName || folder.name,
          archivePath: folder.path,
          totalBytes: Number.isFinite(Number(data.totalBytes)) ? Number(data.totalBytes) : (folder.size || 0),
          files: mappedFiles,
        });
      } catch {
        showToast('Could not load folder contents');
      } finally {
        setLoadingFolderName(null);
      }
    },
    [showToast]
  );

  useEffect(() => {
    if (!pendingFolderToOpen || !pendingFolderToOpen.isDirectory) return;
    let cancelled = false;
    const folder = pendingFolderToOpen;
    fetch(serverUrl(`/api/folder-manifest/${encodeURIComponent(folder.name)}`), {
      headers: getAuthHeaders({ Accept: 'application/json' }),
    })
      .then(async (res) => {
        if (cancelled) return;
        if (!res.ok) {
          const errData = await res.json().catch(() => ({}));
          showToast(errData.error || 'Could not open folder');
          return;
        }
        const data = (await res.json()) as {
          folderName: string;
          totalBytes: number;
          files: Array<{ relativePath: string; size: number; url: string }>;
        };
        if (cancelled) return;
        const mappedFiles: VaultFileItem[] = (Array.isArray(data.files) ? data.files : []).map(
          (entry) => ({
            name: entry.relativePath,
            size: entry.size,
            path: entry.url,
            isDirectory: false,
          })
        );
        setSelectedFiles(new Set());
        setShowBulkConfirm(false);
        setOpenedFolder({
          name: data.folderName || folder.name,
          archivePath: folder.path,
          totalBytes: Number.isFinite(Number(data.totalBytes))
            ? Number(data.totalBytes)
            : folder.size || 0,
          files: mappedFiles,
        });
      })
      .catch(() => {
        if (!cancelled) {
          showToast('Could not load folder contents');
        }
      })
      .finally(() => {
        if (!cancelled) {
          onPendingFolderConsumed?.();
        }
      });
    return () => {
      cancelled = true;
    };
  }, [pendingFolderToOpen, onPendingFolderConsumed, showToast]);

  const handleSafeDownload = useCallback(
    (
      url: string,
      filename: string,
      fileSize?: number,
      trackingKey?: string
    ) => {
      enqueueDownload({
        path: url,
        filename,
        fileSize,
        trackingKey: trackingKey || filename,
        mobileTurboParallel,
      });
    },
    [enqueueDownload, mobileTurboParallel]
  );

  const handleDecryptAndSave = async (e: React.SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!decryptTarget) return;
    const target = decryptTarget;

    await decryptAndSave({
      cacheKey: target.path,
      fallbackName: target.name,
      fallbackTotalBytes: target.size,
      emptyPassphraseError: 'Enter the passphrase used to encrypt this file.',
      fallbackDecryptError: 'Decryption failed',
      fetchCiphertext: async () => {
        const dlToken = await ensureDownloadToken().catch(() => '');
        const separator = target.path.includes('?') ? '&' : '?';
        const fetchPath = dlToken
          ? `${target.path}${separator}dlToken=${encodeURIComponent(dlToken)}`
          : target.path;
        const res = await fetch(serverUrl(fetchPath), { headers: getAuthHeaders() });
        if (!res.ok) {
          throw new Error(`Failed to fetch encrypted file (${res.status})`);
        }
        return res;
      },
      onSuccess: ({ decrypted, blobUrl, durationMs, totalBytes, deliveryMode }) => {
        recordCompletedDownload({
          filename: decrypted.name,
          totalBytes: totalBytes ?? decrypted.bytes.byteLength,
          durationMs,
          mode: deliveryMode === 'direct_disk' ? 'disk' : 'parallel',
          blobUrl: blobUrl || undefined,
          mimeType: decrypted.mimeType,
          saveHint: deliveryMode === 'direct_disk'
            ? 'Saved to chosen location'
            : (isMobile ? mobileSaveHint : 'Browser Downloads folder'),
          isEncryptedSource: true,
          encryptedSource: {
            path: target.path,
            name: target.name,
            size: target.size,
          },
        });
        showToast(`Unlocked & saved ${decrypted.name}`);
        resetDecrypt();
        setDecryptTarget(null);
      },
    });
  };

  const vaultFileIndex = useMemo(() => indexVaultFiles(allFiles), [allFiles]);
  const { folderCount, mediaCount, docCount } = vaultFileIndex;

  const vaultRowMetadata = useMemo(
    () => buildVaultEntryMetadata(vaultFileIndex.entries),
    [vaultFileIndex.entries]
  );

  const hasEncryptedFiles = useMemo(
    () => vaultRowMetadata.some((entry) => entry.isEncrypted),
    [vaultRowMetadata]
  );

  const { filteredEntries, filteredFiles } = useMemo(() => {
    const entries = filterVaultEntryMetadata(
      vaultRowMetadata,
      activeCategory,
      searchQuery
    );
    return {
      filteredEntries: entries,
      filteredFiles:
        entries === vaultRowMetadata
          ? allFiles
          : entries.map((entry) => entry.file),
    };
  }, [vaultRowMetadata, activeCategory, searchQuery, allFiles]);

  const totalVaultSize = useMemo(
    () => allFiles.reduce((sum, f) => sum + (Number(f.size) || 0), 0),
    [allFiles]
  );

  const handleDownloadAllZip = useCallback(() => {
    handleSafeDownload('/api/download-zip', 'AirBridge_Files.zip', totalVaultSize);
  }, [handleSafeDownload, totalVaultSize]);

  const revealTitle =
    isWindows || serverInfo?.isWindows
      ? t('fileTransfer.revealInExplorer')
      : t('fileTransfer.revealInFinder');

  const rowActions = useMemo<VaultRowActions>(
    () => ({
      getActiveDownloadForKey,
      onImageError: handleGridImageError,
      onToggleSelect: toggleSelectFile,
      onStartRename: handleStartRename,
      onCancelRename: handleCancelRename,
      onItemRenamed: handleItemRenamed,
      onRenameError: showToast,
      onOpenFolder: handleOpenFolder,
      onPreview: setPreviewFile,
      onDecrypt: openDecryptModal,
      onDownload: handleSafeDownload,
      onShare: openSingleShareModal,
      onReveal: handleOpenInFinder,
      onRequestDelete: handleRequestDelete,
    }),
    [
      getActiveDownloadForKey,
      handleGridImageError,
      toggleSelectFile,
      handleStartRename,
      handleCancelRename,
      handleItemRenamed,
      showToast,
      handleOpenFolder,
      setPreviewFile,
      openDecryptModal,
      handleSafeDownload,
      openSingleShareModal,
      handleOpenInFinder,
      handleRequestDelete,
    ]
  );

  const filterTabs: { id: FilterCategory; label: string }[] = [
    { id: 'all', label: `All (${allFiles.length})` },
    ...(folderCount > 0 ? [{ id: 'folders' as const, label: `Folders (${folderCount})` }] : []),
    ...(mediaCount > 0 ? [{ id: 'media' as const, label: `Media (${mediaCount})` }] : []),
    ...(docCount > 0 ? [{ id: 'docs' as const, label: `Docs (${docCount})` }] : []),
  ];
  const hasFolders = folderCount > 0;
  const hasMedia = mediaCount > 0;
  const hasDocs = docCount > 0;
  const filterTabIds = useMemo<FilterCategory[]>(
    () => [
      'all',
      ...(hasFolders ? (['folders'] as const) : []),
      ...(hasMedia ? (['media'] as const) : []),
      ...(hasDocs ? (['docs'] as const) : []),
    ],
    [hasFolders, hasMedia, hasDocs]
  );
  const activeFilterTabId: FilterCategory = filterTabIds.includes(activeCategory)
    ? activeCategory
    : 'all';
  const hasFilterTabs = !activeOpenedFolder && allFiles.length > 0;

  const {
    getTabListProps: getFilterTabListProps,
    getTabProps: getFilterTabProps,
    getTabPanelProps: getFilterTabPanelProps,
  } = useTabList<FilterCategory>({
    tabs: filterTabIds,
    activeTab: activeFilterTabId,
    onChange: setActiveCategory,
    labelKey: 'fileTransfer.filterTabsAria',
    panelMode: 'shared',
  });

  const vaultPathLabel = (serverInfo?.downloadsDir || '~/Downloads/AirBridge')
    .replace(/^\/Users\/[^/]+/, '~')
    .replace(/^[a-zA-Z]:\\Users\\[^\\]+/i, '~');

  const listRenderState: VaultListRenderState = {
    entries: filteredEntries,
    tabPanelProps: hasFilterTabs ? getFilterTabPanelProps() : {},
    selectedFiles,
    renamingItem,
    loadingFolderName,
    isDecrypting,
    decryptTargetPath: decryptTarget?.path ?? null,
    decryptStage,
    decryptProgress,
    mergedDownloadTimings,
    activeLinkPaths,
    encryptedMenuCloseSignal,
    actions: rowActions,
  };

  return (
    <div className="w-full space-y-4">
      {/* Header Row: shows item count + total size + save folder pill + host controls */}
      <div className="flex flex-col gap-2.5">
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-2 min-w-0">
          <h2 className="font-display text-sm font-bold tracking-tight" style={{ color: 'var(--text-primary)' }}>
            {t('fileTransfer.sharedVault')}
          </h2>
          <span className="text-xs font-mono tabular-nums" style={{ color: 'var(--text-tertiary)' }}>
            {t('fileTransfer.itemsCount', { count: allFiles.length })}
            {allFiles.length > 0 ? ` · ${formatByteCount(totalVaultSize)}` : ''}
          </span>
          {serverInfo?.isHost && onUpdateVaultDestination ? (
            <button
              type="button"
              onClick={openFolderModal}
              data-testid="vault-folder-pill"
              className="inline-flex items-center gap-2 h-8 px-2.5 rounded-lg text-xs font-mono transition-colors max-w-full cursor-pointer"
              style={{
                background: 'var(--surface-alt)',
                border: '1px solid var(--border)',
                color: 'var(--text-secondary)',
              }}
              title={t('fileTransfer.hostSaveFolderTitle', { folder: serverInfo.downloadsDir || vaultPathLabel })}
            >
              <Folder className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--text-tertiary)' }} />
              <span dir="ltr" className="truncate max-w-[180px] sm:max-w-[260px]" style={{ color: 'var(--text-primary)' }}>
                {vaultPathLabel}
              </span>
              <span
                className="px-1.5 py-0.5 rounded text-[11px] font-sans font-medium shrink-0"
                style={{
                  background: 'var(--surface)',
                  border: '1px solid var(--border)',
                  color: 'var(--text-secondary)',
                }}
              >
                {t('header.changeFolder')}
              </span>
            </button>
          ) : (
            <span
              className="hidden md:inline-flex items-center gap-1.5 h-7 px-2.5 rounded-lg text-xs font-mono truncate max-w-[260px]"
              style={{
                background: 'var(--surface-alt)',
                border: '1px solid var(--border)',
                color: 'var(--text-tertiary)',
              }}
              title={serverInfo?.downloadsDir || vaultPathLabel}
            >
              <Folder className="w-3.5 h-3.5 shrink-0" />
              <span dir="ltr" className="truncate">{vaultPathLabel}</span>
            </span>
          )}
          {isMobile && (
            <span className="w-full text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
              Saves to: {mobileSaveHint}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 flex-wrap">
          <button
            type="button"
            onClick={() => setIsActiveLinksOpen((prev) => !prev)}
            {...createPrefetchHandlers(LazyActiveLinksDrawer.preload)}
            aria-expanded={isActiveLinksOpen}
            className="apple-press inline-flex items-center gap-2 h-8 px-3 rounded-full text-xs font-semibold transition-colors"
            style={
              activeShareLinks.length > 0 || isActiveLinksOpen
                ? {
                    background: 'var(--accent-soft)',
                    color: 'var(--accent)',
                    border: '1px solid var(--accent)',
                  }
                : {
                    background: 'var(--surface-alt)',
                    color: 'var(--text-secondary)',
                    border: '1px solid var(--border)',
                  }
            }
            title={t('shareLink.activeLinks')}
          >
            <span
              className={`w-2 h-2 rounded-full ${
                activeShareLinks.length > 0 ? 'bg-emerald-500' : 'bg-zinc-400'
              }`}
              aria-hidden="true"
            />
            <span>{t('fileTransfer.activeLinks')} ({activeShareLinks.length})</span>
            {pendingShareRequestCount > 0 && (
              <span
                className="inline-flex items-center px-1.5 py-0.5 rounded-full text-[10px] font-semibold leading-none"
                style={{
                  background: 'rgba(245, 158, 11, 0.16)',
                  border: '1px solid rgba(245, 158, 11, 0.35)',
                  color: 'var(--status-warning-text)',
                }}
              >
                {pendingShareRequestCount} pending
              </span>
            )}
          </button>

          {serverInfo?.isHost && onUpdateRoomSettings && (
            <label
              data-testid="collision-policy-control"
              className="relative inline-flex items-center gap-1.5 h-8 px-2.5 rounded-lg text-xs cursor-pointer transition-colors"
              style={{
                background: 'var(--surface-alt)',
                border: '1px solid var(--border)',
                color: 'var(--text-secondary)',
              }}
              title={t('fileTransfer.collisionPolicyTitle')}
            >
              <span className="shrink-0" style={{ color: 'var(--text-tertiary)' }}>
                {t('fileTransfer.collisionsLabel')}
              </span>
              <select
                aria-label={t('fileTransfer.collisionPolicyAria')}
                data-testid="collision-policy-select"
                value={collisionPolicy}
                disabled={isUpdatingPolicy}
                onChange={(e) => handleCollisionPolicyChange(e.target.value as CollisionPolicy)}
                className="appearance-none bg-transparent pe-4 font-medium outline-none cursor-pointer"
                style={{ color: 'var(--text-primary)' }}
              >
                <option value="auto_suffix">{t('fileTransfer.collisionAutoSuffix')}</option>
                <option value="overwrite">{t('fileTransfer.collisionOverwrite')}</option>
                <option value="skip">{t('fileTransfer.collisionSkip')}</option>
              </select>
              <ChevronDown
                className="pointer-events-none w-3.5 h-3.5 absolute end-2"
                style={{ color: 'var(--text-tertiary)' }}
              />
            </label>
          )}

          {canRevealInFileManager && (
            <button
              type="button"
              onClick={() => handleOpenInFinder()}
              className="ab-btn ab-btn-ghost h-8 px-2.5 text-xs"
              title={isWindows || serverInfo?.isWindows ? t('fileTransfer.revealInExplorer') : t('fileTransfer.revealInFinder')}
            >
              <FolderOpen className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--accent)' }} />
              <span>{isWindows || serverInfo?.isWindows ? 'Explorer' : 'Finder'}</span>
            </button>
          )}

          {allFiles.length > 0 && (
            <DownloadAllZipButton
              totalVaultSize={totalVaultSize}
              label={t('fileTransfer.downloadZip')}
              getActiveDownloadForKey={getActiveDownloadForKey}
              onDownloadAll={handleDownloadAllZip}
            />
          )}

          <button
            type="button"
            onClick={() => setShareModalConfig({ mode: 'receive' })}
            {...createPrefetchHandlers(LazyShareLinkModal.preload)}
            className="ab-btn ab-btn-ghost h-8 px-3 text-xs"
            title={t('shareLink.receiveTitle')}
          >
            <Download className="w-3.5 h-3.5 shrink-0" />
            <span>{t('fileTransfer.receiveLink')}</span>
          </button>

          <button
            type="button"
            onClick={() => setShowSnippetModal(true)}
            disabled={!canCreateSnippet}
            {...createPrefetchHandlers(() =>
              Promise.all([
                LazyTextSnippetModal.preload(),
                LazyShareLinkModal.preload(),
              ]).then(() => undefined)
            )}
            data-testid="new-text-snippet-btn"
            className="ab-btn ab-btn-ghost h-8 px-3 text-xs disabled:opacity-50 disabled:cursor-not-allowed"
            style={
              canCreateSnippet
                ? {
                    background: 'var(--accent-soft)',
                    borderColor: 'var(--border)',
                    color: 'var(--accent)',
                  }
                : undefined
            }
            title={
              canCreateSnippet
                ? t('textSnippet.toolbarTitle')
                : t('textSnippet.uploadsDisabledTitle')
            }
          >
            <FilePlus2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            <span>{t('fileTransfer.newTextSnippet')}</span>
          </button>

          <button
            type="button"
            onClick={onToggleAutoReceiveDrops}
            aria-pressed={autoReceiveDrops}
            className="ab-btn ab-btn-ghost h-8 px-3 text-xs"
            style={autoReceiveDrops ? { borderColor: 'var(--success)', color: 'var(--success)' } : undefined}
            title={t('fileTransfer.autoSaveTitle')}
          >
            <span className={`w-1.5 h-1.5 rounded-full ${autoReceiveDrops ? 'bg-emerald-500' : 'bg-zinc-400'}`} />
            <span>{autoReceiveDrops ? t('fileTransfer.autoSaveOn') : t('fileTransfer.autoSaveOff')}</span>
          </button>

          {isMobile && !isIos && (() => {
            const canSwStream = supportsServiceWorkerStream();
            const modeTooltip = canSwStream
              ? 'Switch between fast parallel downloads (streamed via Service Worker) and your browser download manager'
              : 'Switch between fast parallel downloads (up to 128 MB) and your browser download manager';
            return (
              <button
                type="button"
                onClick={onToggleMobileTurboParallel}
                aria-pressed={mobileTurboParallel}
                className="ab-btn ab-btn-ghost h-8 px-3 text-xs rounded-full"
                style={
                  mobileTurboParallel
                    ? {
                        background: 'var(--accent-soft)',
                        borderColor: 'var(--accent)',
                        color: 'var(--accent)',
                      }
                    : undefined
                }
                title={modeTooltip}
              >
                <Zap className="w-3.5 h-3.5 shrink-0" />
                <span>{mobileTurboParallel ? 'Fast downloads' : 'Browser download'}</span>
              </button>
            );
          })()}

          {!activeOpenedFolder && allFiles.length > 0 && (
            <div
              className="relative flex items-center p-0.5 rounded-lg ms-auto sm:ms-0"
              style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
            >
              <SlidingIndicator
                activeKey={viewMode}
                className="rounded-md"
                style={{ background: 'var(--surface)' }}
                stiffness={520}
                damping={36}
              />
              <button
                onClick={() => setViewMode('table')}
                data-sliding-active={viewMode === 'table' ? 'true' : undefined}
                className="relative z-10 w-7 h-7 rounded-md flex items-center justify-center transition-colors"
                style={{
                  color: viewMode === 'table' ? 'var(--text-primary)' : 'var(--text-tertiary)',
                }}
                title={t('fileTransfer.listView')}
              >
                <List className="w-3.5 h-3.5 relative z-10" />
              </button>
              <button
                onClick={() => setViewMode('grid')}
                data-sliding-active={viewMode === 'grid' ? 'true' : undefined}
                className="relative z-10 w-7 h-7 rounded-md flex items-center justify-center transition-colors"
                style={{
                  color: viewMode === 'grid' ? 'var(--text-primary)' : 'var(--text-tertiary)',
                }}
                title={t('fileTransfer.gridView')}
              >
                <LayoutGrid className="w-3.5 h-3.5 relative z-10" />
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Filter Tabs + Search (only shown in root vault when files exist) */}
      {hasFilterTabs && (
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div
            {...getFilterTabListProps()}
            className="relative flex items-center gap-4 border-b sm:border-b-0 overflow-x-auto scrollbar-none pb-1 sm:pb-0"
            style={{ borderColor: 'var(--border)' }}
          >
            <SlidingIndicator
              activeKey={activeFilterTabId}
              measureKey={filterTabs.map((tab) => `${tab.id}:${tab.label}`).join('|')}
              variant="underline"
              className="rounded-full"
              style={{ background: 'var(--text-primary)' }}
              stiffness={520}
              damping={36}
            />
            {filterTabs.map((tab) => {
              const active = activeFilterTabId === tab.id;
              return (
                <button
                  key={tab.id}
                  {...getFilterTabProps(tab.id)}
                  data-sliding-active={active ? 'true' : undefined}
                  className="relative z-10 pb-2 text-xs transition-colors shrink-0"
                  style={{
                    color: active ? 'var(--text-primary)' : 'var(--text-tertiary)',
                    fontWeight: active ? 600 : 500,
                  }}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>

          <div className="relative w-full sm:w-60 shrink-0">
            <Search
              className="pointer-events-none absolute start-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5"
              style={{ color: 'var(--text-tertiary)' }}
            />
            <input
              type="text"
              placeholder={t('fileTransfer.searchPlaceholder')}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="ab-input ps-9 pe-3 h-9 text-xs"
            />
          </div>
        </div>
      )}

      {/* Contextual Bulk Action Bar (root vault only) */}
      <AnimatePresence>
      {!activeOpenedFolder && selectedFiles.size > 0 && (
        <m.div
          initial={{ opacity: 0, y: -6 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: -6 }}
          transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
          className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2 rounded-xl"
          style={{ background: 'var(--accent-soft)', border: '1px solid var(--border)' }}
        >
          <button
            onClick={toggleSelectAll}
            className="flex items-center gap-2 text-xs font-medium"
            style={{ color: 'var(--text-primary)' }}
          >
            <CheckSquare className="w-4 h-4 shrink-0" style={{ color: 'var(--accent)' }} />
            <span>{t('fileTransfer.selectedCount', { count: selectedFiles.size })}</span>
          </button>

          <div className="flex items-center gap-2">
            <button
              onClick={() => setSelectedFiles(new Set())}
              className="text-xs font-medium px-2 py-1"
              style={{ color: 'var(--text-secondary)' }}
            >
              {t('common.clear')}
            </button>
            <button
              type="button"
              onClick={openBulkShareModal}
              {...createPrefetchHandlers(LazyShareLinkModal.preload)}
              className="apple-press flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-blue-600 hover:bg-blue-500 text-white shadow-sm transition-colors"
            >
              <Link2 className="w-3.5 h-3.5" />
              <span>{t('common.share')} ({selectedFiles.size})</span>
            </button>
            <button
              onClick={() => setShowBulkConfirm(true)}
              disabled={isBulkDeleting}
              className="apple-press flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-rose-600 hover:bg-rose-700 text-white disabled:opacity-50"
            >
              {isBulkDeleting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Trash2 className="w-3.5 h-3.5" />}
              <span>{t('common.delete')} ({selectedFiles.size})</span>
            </button>
          </div>
        </m.div>
      )}
      </AnimatePresence>

      {/* HTTP Speed Tip for Mobile HTTPS (encryption-aware) */}
      {typeof window !== 'undefined' &&
        window.location.protocol === 'https:' &&
        !serverInfo?.isHost &&
        serverInfo?.primaryIp &&
        /^\d{1,3}(?:\.\d{1,3}){3}$/.test(serverInfo.primaryIp) &&
        Number.isInteger(Number(serverInfo.port)) && (
        encryptEnabled || hasEncryptedFiles ? (
          <div
            className="mb-3 px-3 py-2 rounded-xl flex items-center gap-2 text-xs"
            style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
          >
            <Lock className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--success)' }} />
            <span style={{ color: 'var(--text-secondary)' }}>
              HTTPS stays active for encrypted transfers.
            </span>
          </div>
        ) : (
          <div
            className="mb-3 px-3 py-2 rounded-xl flex items-center justify-between gap-2 text-xs"
            style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
          >
            <span style={{ color: 'var(--text-secondary)' }}>
              Using self-signed HTTPS (slower over LAN & may block phone OS Downloads). Switch to HTTP for full speed.
            </span>
            <a
              href={`http://${encodeURIComponent(serverInfo.primaryIp)}:${Number(serverInfo.port)}`}
              className="font-semibold text-ab-accent hover:underline flex-shrink-0"
            >
              Switch to HTTP
            </a>
          </div>
        )
      )}

      {/* Stale-cache error banner when showing cached vault items */}
      {!activeOpenedFolder && vaultStatus === 'stale_error' && (
        <AsyncStateNotice
          variant="stale"
          title={t('fileTransfer.vaultStaleErrorTitle')}
          description={t('fileTransfer.vaultStaleErrorHint')}
          detail={vaultError}
          onRetry={onRetryVault ?? onRefreshFiles}
          isRetrying={isRefreshingVault}
          testId="vault-stale-error-banner"
        />
      )}

      {/* Folder Browser (extracted self-contained component) */}
      {activeOpenedFolder ? (
        <Suspense
          fallback={
            <TabLoadingShell
              title={activeOpenedFolder.name}
              onCancel={() => setOpenedFolder(null)}
              cancelLabel={t('folderBrowser.backToVault')}
            />
          }
        >
          <FolderBrowser
            key={activeOpenedFolder.name}
            folder={activeOpenedFolder}
            getActiveDownload={getActiveDownloadForKey}
            localDownloadTimings={mergedDownloadTimings}
            onBack={handleBackFromFolder}
            onUpdateFolder={setOpenedFolder}
            onDownload={handleSafeDownload}
            onPreviewFile={setPreviewFile}
            onDecryptFile={openDecryptModal}
            onShareFile={openSingleShareModal}
            activeLinkPaths={activeLinkPaths}
            showToast={showToast}
            onRefreshVault={onRefreshFiles}
          />
        </Suspense>
      ) : vaultStatus === 'loading' && allFiles.length === 0 ? (
        <AsyncStateNotice
          variant="skeleton"
          title={t('fileTransfer.vaultLoading')}
          skeletonLayout={viewMode === 'grid' ? 'grid' : 'list'}
          testId="vault-loading-skeleton"
        />
      ) : vaultStatus === 'error' && allFiles.length === 0 ? (
        <AsyncStateNotice
          variant="error"
          title={t('fileTransfer.vaultLoadErrorTitle')}
          detail={vaultError}
          onRetry={onRetryVault ?? onRefreshFiles}
          isRetrying={isRefreshingVault}
          testId="vault-error-card"
        />
      ) : filteredFiles.length === 0 ? (
        <div {...(hasFilterTabs ? getFilterTabPanelProps() : {})}>
          <AsyncStateNotice
            variant="empty"
            title={searchQuery ? t('commandPalette.noResults') : t('fileTransfer.vaultEmpty')}
            description={t('fileTransfer.vaultEmptyHint')}
            testId="vault-empty-state"
          />
        </div>
      ) : viewMode === 'table' ? (
        <VirtualizedVaultTable
          state={listRenderState}
          revealTitle={revealTitle}
          canRevealInFileManager={canRevealInFileManager}
        />
      ) : (
        <VirtualizedVaultGrid
          state={listRenderState}
          rawFallbackImages={rawFallbackImages}
          brokenImages={brokenImages}
        />
      )}

      {previewFile && (
        <Suspense
          fallback={
            <ModalLoadingShell
              title={t('filePreview.title')}
              onClose={() => setPreviewFile(null)}
            />
          }
        >
          <FilePreviewModal
            file={previewFile}
            files={activeOpenedFolder ? activeOpenedFolder.files.map((entry) => ({ ...entry, name: entry.name.split('/').pop() || entry.name })) : filteredFiles}
            onSelectFile={setPreviewFile}
            onDownload={(f) => handleSafeDownload(f.path, f.isDirectory ? `${f.name}.zip` : f.name, f.size)}
            onClose={() => setPreviewFile(null)}
            showToast={showToast}
          />
        </Suspense>
      )}

      {shareModalConfig && (
        <Suspense
          fallback={
            <ModalLoadingShell
              title={shareModalConfig.mode === 'receive' ? t('shareLink.receiveTitle') : t('shareLink.title')}
              onClose={() => {
                setShareModalConfig(null);
                setOpenShareModalLinkId(null);
              }}
            />
          }
        >
          {shareLinksContext.isProvided ? (
            <ShareLinkModal
              config={shareModalConfig}
              onClose={() => {
                setShareModalConfig(null);
                setOpenShareModalLinkId(null);
              }}
              serverInfo={serverInfo}
              showToast={showToast}
            />
          ) : (
            <ShareLinksContext value={shareLinksContext}>
              <ShareLinkModal
                config={shareModalConfig}
                onClose={() => {
                  setShareModalConfig(null);
                  setOpenShareModalLinkId(null);
                }}
                serverInfo={serverInfo}
                showToast={showToast}
              />
            </ShareLinksContext>
          )}
        </Suspense>
      )}

      {isActiveLinksOpen && (
        <Suspense
          fallback={
            <ModalLoadingShell
              title={t('shareLink.activeLinks')}
              variant="drawer"
              onClose={() => setIsActiveLinksOpen(false)}
            />
          }
        >
          {shareLinksContext.isProvided ? (
            <ActiveLinksDrawer
              isOpen={isActiveLinksOpen}
              onClose={() => setIsActiveLinksOpen(false)}
              serverInfo={serverInfo}
              onEditLink={(item) => {
                setIsActiveLinksOpen(false);
                if (item.mode === 'receive') {
                  setShareModalConfig({ mode: 'receive', linkId: item.id });
                } else {
                  const items = Array.isArray(item.items) && item.items.length > 0
                    ? item.items.map((entry) => ({
                        relPath: entry.relPath,
                        name: entry.name,
                        size: entry.size,
                        isDirectory: entry.isDirectory,
                        fileCount: entry.fileCount ?? undefined,
                      }))
                    : [
                        {
                          relPath: item.path,
                          name: item.name,
                          size: item.size,
                          isDirectory: item.isDirectory,
                          fileCount: item.fileCount ?? undefined,
                        },
                      ];
                  setShareModalConfig({ mode: 'send', items });
                }
              }}
              showToast={showToast}
            />
          ) : (
            <ShareLinksContext value={shareLinksContext}>
              <ActiveLinksDrawer
                isOpen={isActiveLinksOpen}
                onClose={() => setIsActiveLinksOpen(false)}
                serverInfo={serverInfo}
                onEditLink={(item) => {
                  setIsActiveLinksOpen(false);
                  if (item.mode === 'receive') {
                    setShareModalConfig({ mode: 'receive', linkId: item.id });
                  } else {
                    const items = Array.isArray(item.items) && item.items.length > 0
                      ? item.items.map((entry) => ({
                          relPath: entry.relPath,
                          name: entry.name,
                          size: entry.size,
                          isDirectory: entry.isDirectory,
                          fileCount: entry.fileCount ?? undefined,
                        }))
                      : [
                          {
                            relPath: item.path,
                            name: item.name,
                            size: item.size,
                            isDirectory: item.isDirectory,
                            fileCount: item.fileCount ?? undefined,
                          },
                        ];
                    setShareModalConfig({ mode: 'send', items });
                  }
                }}
                showToast={showToast}
              />
            </ShareLinksContext>
          )}
        </Suspense>
      )}

      <ConfirmModal
        isOpen={!!deleteTarget}
        title={deleteTarget?.isDirectory ? 'Delete Folder?' : 'Delete File?'}
        message={
          deleteTarget?.isDirectory
            ? 'All nested files inside this folder will be permanently erased.'
            : 'This file will be permanently removed from AirBridge storage.'
        }
        itemName={deleteTarget?.name}
        itemType={deleteTarget?.isDirectory ? 'folder' : 'file'}
        confirmLabel={deleteTarget?.isDirectory ? 'Delete Folder' : 'Delete File'}
        onConfirm={() => {
          if (deleteTarget) executeDelete(deleteTarget.name);
        }}
        onClose={() => setDeleteTarget(null)}
      />

      <ConfirmModal
        isOpen={showBulkConfirm}
        title={`Delete ${selectedFiles.size} Item${selectedFiles.size === 1 ? '' : 's'}?`}
        message={`Permanently delete ${selectedFiles.size} selected item(s) from AirBridge storage?`}
        itemName={`${selectedFiles.size} selected items`}
        itemType="file"
        confirmLabel={isBulkDeleting ? 'Deleting...' : `Delete ${selectedFiles.size}`}
        onConfirm={executeBulkDelete}
        onClose={() => setShowBulkConfirm(false)}
      />

      {decryptTarget && (
        <Suspense
          fallback={
            <ModalLoadingShell
              title="Unlock & Save"
              onClose={closeDecryptModal}
            />
          }
        >
          <VaultDecryptModal
            decryptTarget={decryptTarget}
            webCryptoReady={webCryptoReady}
            httpsSwitchUrl={httpsSwitchUrl}
            decryptPassphrase={decryptPassphrase}
            onPassphraseChange={setDecryptPassphrase}
            isDecrypting={isDecrypting}
            decryptStage={decryptStage}
            decryptProgress={decryptProgress}
            decryptError={decryptError}
            onSubmit={handleDecryptAndSave}
            onClose={closeDecryptModal}
          />
        </Suspense>
      )}

      {showSnippetModal && (
        <Suspense
          fallback={
            <ModalLoadingShell
              title={t('textSnippet.title')}
              onClose={() => setShowSnippetModal(false)}
            />
          }
        >
          <TextSnippetModal
            isOpen={showSnippetModal}
            onClose={() => setShowSnippetModal(false)}
            onSaved={(savedTarget) => {
              setShowSnippetModal(false);
              onRefreshFiles();
              openSingleShareModal(savedTarget);
            }}
            showToast={showToast}
          />
        </Suspense>
      )}

      {showFolderModal && (
        <Suspense
          fallback={
            <ModalLoadingShell
              title="Change Host Save Folder"
              onClose={() => setShowFolderModal(false)}
            />
          }
        >
          <VaultFolderModal
            initialFolder={serverInfo?.downloadsDir || ''}
            onUpdateVaultDestination={onUpdateVaultDestination}
            onSaved={(downloadsDir) => {
              setShowFolderModal(false);
              setOpenedFolder(null);
              setSelectedFiles(new Set());
              showToast(`Save folder updated to ${downloadsDir}`);
              onRefreshFiles();
            }}
            onClose={() => setShowFolderModal(false)}
          />
        </Suspense>
      )}
    </div>
  );
};
