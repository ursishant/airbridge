import React from 'react';
import {
  Download,
  Eye,
  FolderOpen,
  Link2,
  Loader2,
  Lock,
  SquarePen,
  Trash2,
} from 'lucide-react';
import { useTranslation } from '../i18n';
import {
  formatDecryptActionLabel,
  formatDownloadActionLabel,
  hasActiveShareLink,
  type DecryptActionProgress,
  type DecryptStage,
  type DownloadActionProgress,
} from '../utils/vaultItemActions';

export interface VaultRenameActionButtonProps {
  itemName: string;
  onClick: () => void;
}

export const VaultRenameActionButton: React.FC<VaultRenameActionButtonProps> = ({
  itemName,
  onClick,
}) => {
  const { t } = useTranslation();
  return (
    <button
      type="button"
      onClick={onClick}
      className="apple-press w-8 h-8 rounded-lg flex items-center justify-center transition-colors"
      style={{ color: 'var(--text-secondary)' }}
      title={t('common.rename')}
      aria-label={`${t('common.rename')} ${itemName}`}
    >
      <SquarePen className="w-4 h-4" />
    </button>
  );
};

export interface VaultOpenFolderActionButtonProps {
  isLoading?: boolean;
  onClick: () => void;
}

export const VaultOpenFolderActionButton: React.FC<VaultOpenFolderActionButtonProps> = ({
  isLoading = false,
  onClick,
}) => {
  const { t } = useTranslation();
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={isLoading}
      className="ab-btn ab-btn-ghost h-8 px-2.5 text-xs"
      title={t('common.open')}
    >
      {isLoading ? (
        <Loader2 className="w-3.5 h-3.5 animate-spin" />
      ) : (
        <FolderOpen className="w-3.5 h-3.5" />
      )}
      <span>{t('common.open')}</span>
    </button>
  );
};

export interface VaultPreviewActionButtonProps {
  onClick: () => void;
}

export const VaultPreviewActionButton: React.FC<VaultPreviewActionButtonProps> = ({
  onClick,
}) => {
  const { t } = useTranslation();
  return (
    <button
      type="button"
      onClick={onClick}
      className="apple-press w-8 h-8 rounded-lg flex items-center justify-center transition-colors"
      style={{ color: 'var(--text-secondary)' }}
      title={t('common.preview')}
    >
      <Eye className="w-4 h-4" />
    </button>
  );
};

export interface VaultDecryptActionButtonProps {
  onClick: () => void;
  isDecrypting?: boolean;
  decryptStage?: DecryptStage;
  decryptProgress?: DecryptActionProgress | null;
  compact?: boolean;
  idleLabel?: string;
  title?: string;
  paddingClassName?: string;
}

export const VaultDecryptActionButton: React.FC<VaultDecryptActionButtonProps> = ({
  onClick,
  isDecrypting = false,
  decryptStage = 'idle',
  decryptProgress = null,
  compact = false,
  idleLabel = 'Decrypt & Save',
  title = 'Unlock and save decrypted file',
  paddingClassName = 'px-2.5 sm:px-3',
}) => {
  const label = formatDecryptActionLabel({
    isDecrypting,
    stage: decryptStage,
    progress: decryptProgress,
    compact,
    idleLabel,
  });

  return (
    <button
      type="button"
      onClick={onClick}
      className={`ab-btn ab-btn-success h-8 ${paddingClassName} text-xs`}
      title={title}
    >
      {isDecrypting ? (
        <Loader2 className="w-3.5 h-3.5 animate-spin" />
      ) : (
        <Lock className="w-3.5 h-3.5" />
      )}
      <span className={compact ? undefined : 'tabular-nums'}>{label}</span>
    </button>
  );
};

export interface VaultDownloadActionButtonProps {
  onClick: () => void;
  isDownloading: boolean;
  activeDownload?: DownloadActionProgress | null;
  idleLabel: string;
  queuedLabel?: string;
  includeMetrics?: boolean;
  paddingClassName?: string;
}

export const VaultDownloadActionButton: React.FC<VaultDownloadActionButtonProps> = ({
  onClick,
  isDownloading,
  activeDownload,
  idleLabel,
  queuedLabel = 'Queued',
  includeMetrics = true,
  paddingClassName = 'px-2.5 sm:px-3',
}) => {
  const label = formatDownloadActionLabel({
    isDownloading,
    activeDownload,
    idleLabel,
    queuedLabel,
    includeMetrics,
  });

  return (
    <button
      type="button"
      onClick={onClick}
      disabled={isDownloading}
      className={`ab-btn ab-btn-primary h-8 ${paddingClassName} text-xs`}
    >
      {isDownloading ? (
        <Loader2 className="w-3.5 h-3.5 animate-spin" />
      ) : (
        <Download className="w-3.5 h-3.5" />
      )}
      <span>{label}</span>
    </button>
  );
};

export interface VaultShareLinkActionButtonProps {
  itemName: string;
  relPath: string;
  activeLinkPaths?: ReadonlySet<string>;
  onClick: () => void;
}

export const VaultShareLinkActionButton: React.FC<VaultShareLinkActionButtonProps> = ({
  itemName,
  relPath,
  activeLinkPaths,
  onClick,
}) => {
  const hasActiveLink = hasActiveShareLink(activeLinkPaths, relPath);

  return (
    <button
      type="button"
      onClick={onClick}
      className="apple-press relative w-8 h-8 rounded-lg flex items-center justify-center transition-colors"
      style={
        hasActiveLink
          ? {
              background: 'var(--accent-soft)',
              color: 'var(--accent)',
            }
          : { color: 'var(--text-secondary)' }
      }
      title={hasActiveLink ? 'Active share link: click to manage' : 'Share via Link'}
      aria-label={
        hasActiveLink
          ? `Manage active share link for ${itemName}`
          : `Share ${itemName} via Link`
      }
    >
      <Link2 className="w-4 h-4" />
      {hasActiveLink && (
        <span
          className="absolute top-1 end-1 w-1.5 h-1.5 rounded-full bg-emerald-500"
          aria-hidden="true"
        />
      )}
    </button>
  );
};

export interface VaultDeleteActionButtonProps {
  onClick: () => void;
}

export const VaultDeleteActionButton: React.FC<VaultDeleteActionButtonProps> = ({
  onClick,
}) => {
  const { t } = useTranslation();
  return (
    <button
      type="button"
      onClick={onClick}
      className="apple-press w-8 h-8 rounded-lg flex items-center justify-center ab-icon-btn-muted transition-colors"
      title={t('common.delete')}
    >
      <Trash2 className="w-4 h-4" />
    </button>
  );
};
