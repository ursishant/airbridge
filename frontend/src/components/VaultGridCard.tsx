import React, { useState, useMemo, useCallback } from 'react';
import { CheckSquare, Square, Lock, Film, Music, Play } from 'lucide-react';
import { serverUrl } from '../utils/serverUrl';
import type { VaultFileItem } from '../hooks/useVaultFiles';
import { M3FolderIcon, M3DocumentIcon } from './M3Icons';
import { VaultInlineRenameForm } from './VaultInlineRenameForm';
import { VaultItemActionBar } from './VaultItemActionBar';
import { getPreviewKind } from '../utils/filePreview';
import type { ShareLinkTarget } from './ShareLinkModal';
import {
  buildVaultItemInteractiveSurfaceProps,
  type VaultDecryptProgressState,
  type VaultDecryptStage,
} from '../utils/vaultItemActions';
import { InteractiveSurface } from './InteractiveSurface';
import { appendAuthQueryParams } from '../utils/device';
import {
  GRID_THUMBNAIL_WIDTH,
  GRID_THUMBNAIL_HEIGHT,
} from '../utils/thumbnailGuard';
import { useActiveDownloadForKey } from '../hooks/useTransferManager';
import { formatDurationMs, formatByteCount } from '../utils/formatDuration';
import { useTranslation } from '../i18n';
import type { TransferTimingRecord, VaultRowEntry } from './FileTransfer';

export interface VaultGridCardProps {
  entry: VaultRowEntry;
  isSelected: boolean;
  isEditing: boolean;
  isOpeningFolder: boolean;
  isDecrypting: boolean;
  decryptStage: VaultDecryptStage;
  decryptProgress: VaultDecryptProgressState | null;
  useRawFallback: boolean;
  thumbnailSrc: string;
  isBrokenImage: boolean;
  timing?: TransferTimingRecord;
  activeLinkPaths?: ReadonlySet<string> | null;
  encryptedMenuCloseSignal: number;
  onToggleSelect: (filename: string) => void;
  onStartRename: (filename: string) => void;
  onCancelRename: () => void;
  onRenamed: (originalName: string, updatedName: string) => void;
  onOpenFolder: (file: VaultFileItem) => void;
  onPreview: (file: VaultFileItem) => void;
  onDecrypt: (target: { path: string; name: string; size?: number }) => void;
  onDownload: (url: string, filename: string, fileSize?: number, trackingKey?: string) => void;
  onShare: (target: ShareLinkTarget) => void;
  onDelete: (target: { name: string; isDirectory?: boolean }) => void;
  onGridImageError: (
    gridImageKey: string,
    useRawFallback: boolean,
    fileName: string,
    fileSize: number,
    isDirectory: boolean
  ) => void;
  showToast: (msg: string, type?: 'info' | 'success' | 'error' | 'warning') => void;
}

export const VaultGridCard = React.memo<VaultGridCardProps>(({
  entry,
  isSelected,
  isEditing,
  isOpeningFolder,
  isDecrypting,
  decryptStage,
  decryptProgress,
  useRawFallback,
  thumbnailSrc,
  isBrokenImage,
  timing,
  activeLinkPaths,
  encryptedMenuCloseSignal,
  onToggleSelect,
  onStartRename,
  onCancelRename,
  onRenamed,
  onOpenFolder,
  onPreview,
  onDecrypt,
  onDownload,
  onShare,
  onDelete,
  onGridImageError,
  showToast,
}) => {
  const { t } = useTranslation();
  const {
    file,
    classification,
    isDirectory,
    isEncrypted,
    canPreview,
    downloadKey,
    gridImageKey,
    canRequestThumbnail,
  } = entry;

  const activeDownload = useActiveDownloadForKey(downloadKey);
  const isThisDownloading = Boolean(activeDownload);
  const previewKind = getPreviewKind(file.name);
  const isVideoFile = !isDirectory && !isEncrypted && previewKind === 'video';
  const isAudioFile = !isDirectory && !isEncrypted && previewKind === 'audio';
  const isImg = canRequestThumbnail && !isBrokenImage;
  const [videoThumbError, setVideoThumbError] = useState(false);
  const videoThumbSrc = useMemo(() => {
    if (!isVideoFile) return '';
    const rawPath = file.path.replace(/\/api\/files(?:-ranged)?\//, '/api/files-raw/');
    return `${appendAuthQueryParams(serverUrl(rawPath))}#t=0.5`;
  }, [file.path, isVideoFile]);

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

  const handleDelete = useCallback(() => {
    onDelete({ name: file.name, isDirectory: file.isDirectory });
  }, [onDelete, file.name, file.isDirectory]);

  const handleImageError = useCallback(() => {
    onGridImageError(gridImageKey, useRawFallback, file.name, file.size, isDirectory);
  }, [onGridImageError, gridImageKey, useRawFallback, file.name, file.size, isDirectory]);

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
            onPreview: handlePreview,
            previewLabel: t('fileTransfer.previewItemAria', { name: file.name }),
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
            onError={handleImageError}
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
            onPreview: handlePreview,
            previewLabel: t('fileTransfer.previewItemAria', { name: file.name }),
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
            onOpenFolder: handleOpenFolder,
            onPreview: handlePreview,
            openFolderLabel: t('fileTransfer.openFolderAria', { name: file.name }),
            previewLabel: t('fileTransfer.previewItemAria', { name: file.name }),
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
          onClick={handleToggleSelect}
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
              onRenamed={handleRenamed}
              onError={showToast}
              onCancel={onCancelRename}
            />
          ) : (
            <p className="text-xs font-semibold truncate" style={{ color: 'var(--text-primary)' }} title={file.name}>
              {file.name}
            </p>
          )}
          <p className="text-[11px] font-mono tabular-nums mt-0.5 truncate" style={{ color: 'var(--text-tertiary)' }}>
            {classification.label} ·{' '}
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
        onRename={handleStartRename}
        onOpenFolder={handleOpenFolder}
        onPreview={handlePreview}
        onDecrypt={handleDecrypt}
        onDownload={handleDownload}
        onDownloadEncrypted={handleDownloadEncrypted}
        onShare={handleShare}
        onDelete={handleDelete}
      />
    </div>
  );
});
VaultGridCard.displayName = 'VaultGridCard';
