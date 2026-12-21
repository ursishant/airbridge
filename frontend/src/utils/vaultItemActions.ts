import { formatByteCount, formatSecondsCompact } from './formatDuration.ts';

export type DecryptStage = 'idle' | 'downloading' | 'decrypting';

export interface DownloadActionProgress {
  status?: string;
  percent: number;
  speedMBs?: number;
  elapsedSecs?: number;
}

export interface DecryptActionProgress {
  loaded: number;
  total: number;
  percent: number | null;
}

export interface FormatDownloadActionLabelOptions {
  isDownloading: boolean;
  activeDownload?: DownloadActionProgress | null;
  idleLabel: string;
  queuedLabel?: string;
  includeMetrics?: boolean;
}

export interface FormatDecryptActionLabelOptions {
  isDecrypting: boolean;
  stage?: DecryptStage;
  progress?: DecryptActionProgress | null;
  compact?: boolean;
  idleLabel?: string;
}

export interface VaultItemSurfaceProps {
  onClick?: () => void;
  'aria-label'?: string;
}

export interface GetVaultItemSurfacePropsOptions {
  itemName: string;
  isDirectory?: boolean;
  canPreview: boolean;
  onOpenFolder?: () => void;
  onPreview?: () => void;
}

export function normalizeVaultSharePath(relPath: string): string {
  return relPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').replace(/\/+/g, '/');
}

export function hasActiveShareLink(
  activeLinkPaths: ReadonlySet<string> | undefined,
  relPath: string
): boolean {
  if (!activeLinkPaths || activeLinkPaths.size === 0) {
    return false;
  }
  const normalized = normalizeVaultSharePath(relPath);
  if (!normalized) {
    return false;
  }
  return activeLinkPaths.has(normalized);
}

export function formatDownloadActionLabel({
  isDownloading,
  activeDownload,
  idleLabel,
  queuedLabel = 'Queued',
  includeMetrics = true,
}: FormatDownloadActionLabelOptions): string {
  if (isDownloading && activeDownload && activeDownload.status === 'active') {
    const pct = `${Math.round(activeDownload.percent)}%`;
    if (!includeMetrics) {
      return pct;
    }
    const speedPart = activeDownload.speedMBs ? ` · ${activeDownload.speedMBs} MB/s` : '';
    const elapsedPart =
      activeDownload.elapsedSecs !== undefined
        ? ` · ${formatSecondsCompact(activeDownload.elapsedSecs)}`
        : '';
    return `${pct}${speedPart}${elapsedPart}`;
  }
  if (isDownloading) {
    return queuedLabel;
  }
  return idleLabel;
}

export function formatDecryptActionLabel({
  isDecrypting,
  stage = 'idle',
  progress = null,
  compact = false,
  idleLabel = 'Decrypt & Save',
}: FormatDecryptActionLabelOptions): string {
  if (!isDecrypting) {
    return idleLabel;
  }
  if (stage === 'decrypting') {
    return compact ? 'Decrypting...' : 'Decrypting file...';
  }
  if (progress && progress.percent !== null) {
    return compact
      ? `${progress.percent}%`
      : `Downloading ${progress.percent}% · ${formatByteCount(progress.loaded)} / ${formatByteCount(progress.total)}`;
  }
  return compact
    ? 'Downloading...'
    : `Downloading ${formatByteCount(progress?.loaded || 0)}`;
}

export function getVaultItemSurfaceProps({
  itemName,
  isDirectory = false,
  canPreview,
  onOpenFolder,
  onPreview,
}: GetVaultItemSurfacePropsOptions): VaultItemSurfaceProps {
  if (isDirectory && onOpenFolder) {
    return {
      onClick: onOpenFolder,
      'aria-label': `Open folder ${itemName}`,
    };
  }
  if (!isDirectory && canPreview && onPreview) {
    return {
      onClick: onPreview,
      'aria-label': `Preview ${itemName}`,
    };
  }
  return {};
}
