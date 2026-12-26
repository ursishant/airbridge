import React, { useCallback, useMemo, useState } from 'react';
import {
  CheckSquare,
  Film,
  Image as ImageIcon,
  Lock,
  Music,
  Play,
  Square,
} from 'lucide-react';
import type { VaultFileItem } from '../hooks/useVaultFiles';
import type { VaultFileClassification } from '../utils/fileClassification';
import type { ShowToastOptions } from '../hooks/useWebSocket';
import type { ShareLinkTarget } from './ShareLinkModal';
import type { TransferTimingRecord } from './FileTransfer';
import { M3DocumentIcon, M3FolderIcon } from './M3Icons';
import { InteractiveSurface } from './InteractiveSurface';
import { VaultInlineRenameForm } from './VaultInlineRenameForm';
import { VaultItemActionBar } from './VaultItemActionBar';
import { DeferredEnglishText } from './DeferredEnglishText';
import { getPreviewKind } from '../utils/filePreview';
import {
  buildVaultItemInteractiveSurfaceProps,
  getDecryptProgressBarWidth,
  type VaultDecryptProgressState,
  type VaultDecryptStage,
} from '../utils/vaultItemActions';
import {
  GRID_THUMBNAIL_HEIGHT,
  GRID_THUMBNAIL_WIDTH,
  buildGridThumbnailPath,
} from '../utils/thumbnailGuard';
import { appendAuthQueryParams } from '../utils/device';
import { serverUrl } from '../utils/serverUrl';
import { useActiveDownloadForKey } from '../hooks/useTransferManager';
import { formatByteCount, formatDurationMs } from '../utils/formatDuration';
import { useTranslation } from '../i18n';

export interface VaultRowEntry {
  file: VaultFileItem;
  classification: VaultFileClassification;
  nameLower: string;
  isDirectory: boolean;
  isEncrypted: boolean;
  canPreview: boolean;
  downloadKey: string;
  gridImageKey: string;
  canRequestThumbnail: boolean;
}

export interface VaultBrowserItemProps {
  viewMode: 'table' | 'grid';
  entry: VaultRowEntry;
  isSelected: boolean;
  isEditing: boolean;
  isOpeningFolder: boolean;
  isDecrypting: boolean;
  decryptStage: VaultDecryptStage;
  decryptProgress: VaultDecryptProgressState | null;
  timing?: TransferTimingRecord;
  activeLinkPaths?: ReadonlySet<string> | null;
  encryptedMenuCloseSignal: number;
  canRevealInFileManager?: boolean;
  revealTitle?: string;
  useRawFallback?: boolean;
  isBrokenImage?: boolean;
  onToggleSelect: (filename: string) => void;
  onStartRename: (filename: string) => void;
  onCancelRename: () => void;
  onRenamed: (originalName: string, updatedName: string) => void;
  onOpenFolder: (file: VaultFileItem) => void;
  onPreview: (file: VaultFileItem) => void;
  onDecrypt: (target: { path: string; name: string; size?: number }) => void;
  onDownload: (url: string, filename: string, fileSize?: number, trackingKey?: string) => void;
  onShare: (target: ShareLinkTarget) => void;
  onReveal?: (filename?: string) => void;
  onDelete: (target: { name: string; isDirectory?: boolean }) => void;
  onGridImageError?: (
    gridImageKey: string,
    useRawFallback: boolean,
    fileName: string,
    fileSize: number,
    isDirectory: boolean
  ) => void;
  showToast: (msg: string, type?: 'info' | 'success' | 'error' | 'warning', options?: ShowToastOptions) => void;
}

interface VaultTableRowContentProps {
  entry: VaultRowEntry;
  isSelected: boolean;
  isEditing: boolean;
  isDecrypting: boolean;
  decryptStage: VaultDecryptStage;
  decryptProgress: VaultDecryptProgressState | null;
  timing?: TransferTimingRecord;
  selectTitle: string;
  openFolderLabel: string;
  previewLabel: string;
  onToggleSelect: () => void;
  onOpenFolder: () => void;
  onPreview: () => void;
  renameForm: React.ReactNode;
  actionBar: React.ReactNode;
}

const VaultTableRowContent: React.FC<VaultTableRowContentProps> = ({
  entry,
  isSelected,
  isEditing,
  isDecrypting,
  decryptStage,
  decryptProgress,
  timing,
  selectTitle,
  openFolderLabel,
  previewLabel,
  onToggleSelect,
  onOpenFolder,
  onPreview,
  renameForm,
  actionBar,
}) => {
  const { file, classification, isDirectory, isEncrypted, canPreview } = entry;

  return (
    <div
      className="px-3 sm:px-4 py-2.5 sm:py-3 flex flex-col gap-2 transition-colors group first:rounded-t-2xl last:rounded-b-2xl"
      style={{
        background: isSelected ? 'var(--accent-soft)' : 'var(--surface)',
        borderColor: 'var(--border)',
      }}
    >
      <div className="flex items-center justify-between gap-2 sm:gap-3">
        <div className="flex items-center gap-2 sm:gap-3 min-w-0 flex-1">
          <button
            onClick={onToggleSelect}
            className="w-6 h-6 flex items-center justify-center rounded-md transition-opacity shrink-0 opacity-100"
            style={{ color: isSelected ? 'var(--accent)' : 'var(--text-tertiary)' }}
            title={selectTitle}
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
            ) : getPreviewKind(file.name) === 'video' ? (
              <Film className="w-4 h-4" style={{ color: 'var(--accent)' }} />
            ) : getPreviewKind(file.name) === 'image' ? (
              <ImageIcon className="w-4 h-4" style={{ color: 'var(--accent)' }} />
            ) : getPreviewKind(file.name) === 'audio' ? (
              <Music className="w-4 h-4" style={{ color: 'var(--accent)' }} />
            ) : (
              <M3DocumentIcon className="w-4 h-4" style={{ color: 'var(--accent)' }} />
            )}
          </div>

          {isEditing ? (
            <div className="min-w-0 flex-1 space-y-1">
              {renameForm}
              <span className="flex items-center gap-1.5 text-[11px] font-mono tabular-nums truncate" style={{ color: 'var(--text-tertiary)' }}>
                <DeferredEnglishText>{isEncrypted ? 'Encrypted' : classification.label}</DeferredEnglishText>
                <span>·</span>
                {isDirectory ? (
                  <span className="truncate">
                    <DeferredEnglishText>{file.fileCount || 0} items</DeferredEnglishText> · {formatByteCount(file.size)}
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
                onOpenFolder,
                onPreview,
                openFolderLabel,
                previewLabel,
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
                    <DeferredEnglishText style={{ color: 'var(--success)', fontWeight: 600 }}>Encrypted</DeferredEnglishText>
                  </>
                ) : (
                  <>
                    <DeferredEnglishText>{classification.label}</DeferredEnglishText>
                    <span>·</span>
                    {isDirectory ? (
                      <span className="truncate">
                        <DeferredEnglishText>{file.fileCount || 0} items</DeferredEnglishText> · {formatByteCount(file.size)}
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
                      <DeferredEnglishText>{timing.kind === 'upload' ? 'Up' : 'Down'}</DeferredEnglishText> {formatDurationMs(timing.durationMs)}
                      {timing.speedMBs ? ` (${timing.speedMBs} MB/s)` : ''}
                    </span>
                  </>
                )}
              </span>
            </InteractiveSurface>
          )}
        </div>

        {actionBar}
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
};

interface VaultGridCardContentProps {
  entry: VaultRowEntry;
  isSelected: boolean;
  isEditing: boolean;
  useRawFallback: boolean;
  isBrokenImage: boolean;
  timing?: TransferTimingRecord;
  selectTitle: string;
  openFolderLabel: string;
  previewLabel: string;
  onToggleSelect: () => void;
  onOpenFolder: () => void;
  onPreview: () => void;
  onImageError: () => void;
  renameForm: React.ReactNode;
  actionBar: React.ReactNode;
}

const VaultGridCardContent: React.FC<VaultGridCardContentProps> = ({
  entry,
  isSelected,
  isEditing,
  useRawFallback,
  isBrokenImage,
  timing,
  selectTitle,
  openFolderLabel,
  previewLabel,
  onToggleSelect,
  onOpenFolder,
  onPreview,
  onImageError,
  renameForm,
  actionBar,
}) => {
  const { file, classification, isDirectory, isEncrypted, canPreview, canRequestThumbnail } = entry;
  const previewKind = getPreviewKind(file.name);
  const isVideoFile = !isDirectory && !isEncrypted && previewKind === 'video';
  const isAudioFile = !isDirectory && !isEncrypted && previewKind === 'audio';
  const isImg = canRequestThumbnail && !isBrokenImage;
  const [videoThumbError, setVideoThumbError] = useState(false);

  const thumbnailSrc = useRawFallback
    ? appendAuthQueryParams(serverUrl(file.path))
    : appendAuthQueryParams(
        serverUrl(buildGridThumbnailPath(file.name, file.modifiedAt, file.size, GRID_THUMBNAIL_WIDTH))
      );

  const videoThumbSrc = useMemo(() => {
    if (!isVideoFile) return '';
    const rawPath = file.path.replace(/\/api\/files(?:-ranged)?\//, '/api/files-raw/');
    return `${appendAuthQueryParams(serverUrl(rawPath))}#t=0.5`;
  }, [file.path, isVideoFile]);

  return (
    <div
      className="group rounded-2xl p-3 flex flex-col justify-between transition-colors"
      style={{
        background: isSelected ? 'var(--accent-soft)' : 'var(--surface)',
        border: `1px solid ${isSelected ? 'var(--accent)' : 'var(--border)'}`,
      }}
    >
      {/* Uniform Visual Top Preview Area (Image/Video Thumbnail or Clean Emblem) */}
      {isImg ? (
        <InteractiveSurface
          {...buildVaultItemInteractiveSurfaceProps({
            name: file.name,
            isDirectory: false,
            canPreview,
            onPreview,
            previewLabel,
          })}
          className="relative block w-full h-36 mb-3 rounded-xl overflow-hidden bg-black/5 dark:bg-black/25"
          style={{ border: '1px solid var(--border)' }}
        >
          <img
            src={thumbnailSrc}
            alt={file.name}
            className="w-full h-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
            loading="lazy"
            decoding="async"
            width={GRID_THUMBNAIL_WIDTH}
            height={GRID_THUMBNAIL_HEIGHT}
            onError={onImageError}
          />
          <span
            className="pointer-events-none absolute bottom-2 end-2 text-[10px] font-mono font-semibold px-1.5 py-0.5 rounded-md bg-black/65 text-white backdrop-blur-sm"
            aria-hidden="true"
          >
            {classification.label}
          </span>
        </InteractiveSurface>
      ) : isVideoFile ? (
        <InteractiveSurface
          {...buildVaultItemInteractiveSurfaceProps({
            name: file.name,
            isDirectory: false,
            canPreview,
            onPreview,
            previewLabel,
          })}
          className="relative block w-full h-36 mb-3 rounded-xl overflow-hidden bg-[#121215]"
          style={{ border: '1px solid var(--border)' }}
        >
          {!videoThumbError && videoThumbSrc ? (
            <video
              src={videoThumbSrc}
              muted
              playsInline
              preload="metadata"
              onError={() => setVideoThumbError(true)}
              className="w-full h-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
              aria-hidden="true"
            />
          ) : (
            <div className="w-full h-full flex items-center justify-center">
              <Film className="w-7 h-7 text-zinc-400" aria-hidden="true" />
            </div>
          )}
          <span
            className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/15 transition-colors group-hover:bg-black/25"
            aria-hidden="true"
          >
            <span className="w-9 h-9 rounded-full bg-black/60 backdrop-blur-md border border-white/20 flex items-center justify-center text-white shadow-lg transition-transform duration-200 group-hover:scale-105">
              <Play className="w-4 h-4 fill-white translate-x-[1px]" />
            </span>
          </span>
          <span
            className="pointer-events-none absolute bottom-2 end-2 text-[10px] font-mono font-semibold px-1.5 py-0.5 rounded-md bg-black/65 text-white backdrop-blur-sm"
            aria-hidden="true"
          >
            {classification.label}
          </span>
        </InteractiveSurface>
      ) : (
        <InteractiveSurface
          {...buildVaultItemInteractiveSurfaceProps({
            name: file.name,
            isDirectory,
            canPreview,
            onOpenFolder,
            onPreview,
            openFolderLabel,
            previewLabel,
          })}
          className="relative w-full h-36 mb-3 rounded-xl flex flex-col items-center justify-center gap-2"
          style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
        >
          <span
            className="w-11 h-11 rounded-2xl flex items-center justify-center"
            style={{
              background: 'var(--surface)',
              border: '1px solid var(--border)',
            }}
          >
            {isDirectory ? (
              <M3FolderIcon className="w-6 h-6 text-amber-500" />
            ) : isEncrypted ? (
              <Lock className="w-5 h-5" style={{ color: 'var(--success)' }} />
            ) : isAudioFile ? (
              <Music className="w-5 h-5" style={{ color: 'var(--accent)' }} />
            ) : (
              <M3DocumentIcon className="w-5 h-5" style={{ color: 'var(--accent)' }} />
            )}
          </span>
          <span
            className="text-[10px] font-mono font-semibold px-2 py-0.5 rounded-full"
            style={{ background: 'var(--surface)', color: 'var(--text-tertiary)', border: '1px solid var(--border)' }}
          >
            {classification.label}
          </span>
        </InteractiveSurface>
      )}

      <div className="flex items-center gap-2.5 min-w-0">
        <button
          onClick={onToggleSelect}
          className="w-6 h-6 min-w-6 min-h-6 flex items-center justify-center shrink-0"
          style={{ color: isSelected ? 'var(--accent)' : 'var(--text-tertiary)' }}
          title={selectTitle}
        >
          {isSelected ? <CheckSquare className="w-4 h-4" /> : <Square className="w-4 h-4" />}
        </button>

        <div className="min-w-0 flex-1">
          {isEditing ? (
            renameForm
          ) : (
            <p className="text-xs font-semibold truncate" style={{ color: 'var(--text-primary)' }} title={file.name}>
              {file.name}
            </p>
          )}
          <p className="text-[11px] font-mono tabular-nums mt-0.5 truncate" style={{ color: 'var(--text-tertiary)' }}>
            <DeferredEnglishText>{classification.label}</DeferredEnglishText> ·{' '}
            {isDirectory ? (
              <>
                <DeferredEnglishText>{file.fileCount || 0} items</DeferredEnglishText> · {formatByteCount(file.size)}
              </>
            ) : (
              formatByteCount(file.size)
            )}
            {timing ? (
              <>
                {' · '}
                <DeferredEnglishText>{timing.kind === 'upload' ? 'Up' : 'Down'}</DeferredEnglishText>{' '}
                {formatDurationMs(timing.durationMs)}
              </>
            ) : (
              ''
            )}
          </p>
        </div>
      </div>

      {actionBar}
    </div>
  );
};

export const VaultBrowserItem = React.memo<VaultBrowserItemProps>(({
  viewMode,
  entry,
  isSelected,
  isEditing,
  isOpeningFolder,
  isDecrypting,
  decryptStage,
  decryptProgress,
  timing,
  activeLinkPaths,
  encryptedMenuCloseSignal,
  canRevealInFileManager = false,
  revealTitle,
  useRawFallback = false,
  isBrokenImage = false,
  onToggleSelect,
  onStartRename,
  onCancelRename,
  onRenamed,
  onOpenFolder,
  onPreview,
  onDecrypt,
  onDownload,
  onShare,
  onReveal,
  onDelete,
  onGridImageError,
  showToast,
}) => {
  const { t } = useTranslation();
  const { file, isDirectory, isEncrypted, canPreview, downloadKey, gridImageKey } = entry;
  const activeDownload = useActiveDownloadForKey(downloadKey);
  const isThisDownloading = Boolean(activeDownload);
  const isGrid = viewMode === 'grid';
  const itemLayout = isGrid ? 'grid' : 'list';

  const handleToggleSelect = useCallback(() => {
    onToggleSelect(file.name);
  }, [onToggleSelect, file.name]);

  const handleStartRename = useCallback(() => {
    onStartRename(file.name);
  }, [onStartRename, file.name]);

  const handleRenamed = useCallback(
    (updatedName: string) => {
      onRenamed(file.name, updatedName);
    },
    [onRenamed, file.name]
  );

  const handleRenameError = useCallback(
    (msg: string) => {
      showToast(msg, 'error');
    },
    [showToast]
  );

  const handleOpenFolder = useCallback(() => {
    onOpenFolder(file);
  }, [onOpenFolder, file]);

  const handlePreview = useCallback(() => {
    onPreview(file);
  }, [onPreview, file]);

  const handleDecrypt = useCallback(() => {
    onDecrypt({ path: file.path, name: file.name, size: file.size });
  }, [onDecrypt, file.path, file.name, file.size]);

  const handleDownload = useCallback(() => {
    onDownload(file.path, downloadKey, file.size);
  }, [onDownload, file.path, downloadKey, file.size]);

  const handleDownloadEncrypted = useCallback(() => {
    onDownload(file.path, file.name, file.size);
  }, [onDownload, file.path, file.name, file.size]);

  const handleShare = useCallback(() => {
    onShare({
      relPath: file.name,
      name: file.name,
      size: file.size,
      isDirectory,
      fileCount: file.fileCount,
    });
  }, [onShare, file.name, file.size, isDirectory, file.fileCount]);

  const handleReveal = useCallback(() => {
    onReveal?.(file.name);
  }, [onReveal, file.name]);

  const handleDelete = useCallback(() => {
    onDelete({ name: file.name, isDirectory: file.isDirectory });
  }, [onDelete, file.name, file.isDirectory]);

  const handleImageError = useCallback(() => {
    onGridImageError?.(gridImageKey, useRawFallback, file.name, file.size, isDirectory);
  }, [onGridImageError, gridImageKey, useRawFallback, file.name, file.size, isDirectory]);

  const selectTitle = isSelected ? t('fileTransfer.deselectItem') : t('fileTransfer.selectItem');
  const openFolderLabel = t('fileTransfer.openFolderAria', { name: file.name });
  const previewLabel = t('fileTransfer.previewItemAria', { name: file.name });

  const renameForm = isEditing ? (
    <VaultInlineRenameForm
      targetPath={file.name}
      initialName={file.name}
      isDirectory={isDirectory}
      variant={itemLayout}
      testIdPrefix="inline-rename"
      fallbackError="Failed to rename item"
      onRenamed={handleRenamed}
      onError={handleRenameError}
      onCancel={onCancelRename}
    />
  ) : null;

  const actionBar = (
    <VaultItemActionBar
      layout={itemLayout}
      itemName={file.name}
      shareRelPath={file.name}
      isDirectory={isDirectory}
      isEncrypted={isEncrypted}
      canPreview={canPreview}
      isEditing={isEditing}
      isOpeningFolder={isOpeningFolder}
      isDownloading={isThisDownloading}
      activeDownload={activeDownload}
      isDecrypting={isDecrypting}
      decryptStage={decryptStage}
      decryptProgress={decryptProgress}
      activeLinkPaths={activeLinkPaths}
      encryptedMenuCloseSignal={encryptedMenuCloseSignal}
      revealTitle={!isGrid ? revealTitle : undefined}
      onRename={handleStartRename}
      onOpenFolder={handleOpenFolder}
      onPreview={handlePreview}
      onDecrypt={handleDecrypt}
      onDownload={handleDownload}
      onDownloadEncrypted={handleDownloadEncrypted}
      onShare={handleShare}
      onReveal={!isGrid && canRevealInFileManager && onReveal ? handleReveal : undefined}
      onDelete={handleDelete}
    />
  );

  if (isGrid) {
    return (
      <VaultGridCardContent
        entry={entry}
        isSelected={isSelected}
        isEditing={isEditing}
        useRawFallback={useRawFallback}
        isBrokenImage={isBrokenImage}
        timing={timing}
        selectTitle={selectTitle}
        openFolderLabel={openFolderLabel}
        previewLabel={previewLabel}
        onToggleSelect={handleToggleSelect}
        onOpenFolder={handleOpenFolder}
        onPreview={handlePreview}
        onImageError={handleImageError}
        renameForm={renameForm}
        actionBar={actionBar}
      />
    );
  }

  return (
    <VaultTableRowContent
      entry={entry}
      isSelected={isSelected}
      isEditing={isEditing}
      isDecrypting={isDecrypting}
      decryptStage={decryptStage}
      decryptProgress={decryptProgress}
      timing={timing}
      selectTitle={selectTitle}
      openFolderLabel={openFolderLabel}
      previewLabel={previewLabel}
      onToggleSelect={handleToggleSelect}
      onOpenFolder={handleOpenFolder}
      onPreview={handlePreview}
      renameForm={renameForm}
      actionBar={actionBar}
    />
  );
});
VaultBrowserItem.displayName = 'VaultBrowserItem';
