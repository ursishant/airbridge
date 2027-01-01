import React, { useEffect, useRef } from 'react';
import { FolderPlus, Loader2 } from 'lucide-react';
import { useTranslation } from '../i18n';
import {
  VAULT_MOVE_MIME,
  getParentVaultDir,
  getVaultBreadcrumbs,
} from '../utils/vaultExplorer';
import { DirectoryBreadcrumbNav } from './DirectoryBreadcrumbNav';

export interface VaultExplorerChromeProps {
  currentDir: string;
  canMutateVault: boolean;
  dragTargetDir: string | null;
  showNewFolderForm: boolean;
  newFolderName: string;
  isCreatingFolder: boolean;
  upButtonRef?: React.Ref<HTMLButtonElement>;
  onNavigateDir: (dir: string) => void;
  onDragTargetChange: (dir: string | null) => void;
  onDropMove: (sourceRelPath: string, targetDirRelPath: string) => void;
  onNewFolderNameChange: (name: string) => void;
  onCreateFolderSubmit: (e: React.SubmitEvent<HTMLFormElement>) => void;
  onCancelNewFolder: () => void;
}

export const VaultExplorerChrome: React.FC<VaultExplorerChromeProps> = ({
  currentDir,
  canMutateVault,
  dragTargetDir,
  showNewFolderForm,
  newFolderName,
  isCreatingFolder,
  upButtonRef,
  onNavigateDir,
  onDragTargetChange,
  onDropMove,
  onNewFolderNameChange,
  onCreateFolderSubmit,
  onCancelNewFolder,
}) => {
  const { t } = useTranslation();
  const newFolderInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (showNewFolderForm) {
      newFolderInputRef.current?.focus();
    }
  }, [showNewFolderForm]);

  const breadcrumbs = currentDir
    ? getVaultBreadcrumbs(currentDir, t('fileTransfer.sharedVault'))
    : [];

  return (
    <>
      {currentDir && (
        <DirectoryBreadcrumbNav
          items={breadcrumbs}
          ariaLabel={t('fileTransfer.breadcrumbsAria')}
          onNavigate={onNavigateDir}
          currentAria="page"
          onNavigateUp={() => onNavigateDir(getParentVaultDir(currentDir))}
          upButtonLabel={t('fileTransfer.parentFolder')}
          upButtonRef={upButtonRef}
          navTestId="vault-breadcrumbs"
          upButtonTestId="vault-breadcrumb-up"
          dragTargetPath={dragTargetDir}
          onSegmentDragOver={(e, crumb) => {
            if (!canMutateVault || !e.dataTransfer.types.includes(VAULT_MOVE_MIME)) return;
            e.preventDefault();
            e.stopPropagation();
            e.dataTransfer.dropEffect = 'move';
            onDragTargetChange(crumb.path);
          }}
          onSegmentDragLeave={() => onDragTargetChange(null)}
          onSegmentDrop={(e, crumb) => {
            if (!canMutateVault) return;
            const sourceRel = e.dataTransfer.getData(VAULT_MOVE_MIME);
            if (!sourceRel) return;
            e.preventDefault();
            e.stopPropagation();
            onDragTargetChange(null);
            onDropMove(sourceRel, crumb.path);
          }}
        />
      )}

      {showNewFolderForm && canMutateVault && (
        <form
          id="vault-new-folder-form"
          onSubmit={onCreateFolderSubmit}
          data-testid="vault-new-folder-form"
          className="flex flex-wrap items-center gap-2 px-3 py-2.5 rounded-xl"
          style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
        >
          <FolderPlus className="w-4 h-4 shrink-0" style={{ color: 'var(--accent)' }} aria-hidden="true" />
          <input
            ref={newFolderInputRef}
            type="text"
            value={newFolderName}
            onChange={(e) => onNewFolderNameChange(e.target.value)}
            placeholder={t('fileTransfer.newFolderPlaceholder')}
            aria-label={t('fileTransfer.newFolderAria')}
            disabled={isCreatingFolder}
            className="ab-input h-8 text-xs flex-1 min-w-[160px]"
          />
          <div className="flex items-center gap-1.5">
            <button
              type="submit"
              disabled={!newFolderName.trim() || isCreatingFolder}
              aria-busy={isCreatingFolder}
              data-testid="vault-create-folder-submit"
              className="apple-press inline-flex items-center justify-center gap-1.5 h-8 px-3 rounded-lg text-xs font-semibold bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--accent-on)] disabled:opacity-50"
            >
              {isCreatingFolder && (
                <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
              )}
              <span className={isCreatingFolder ? 'sr-only' : undefined}>
                {t('fileTransfer.createFolder')}
              </span>
            </button>
            <button
              type="button"
              onClick={onCancelNewFolder}
              className="ab-btn ab-btn-ghost h-8 px-2.5 text-xs"
            >
              {t('common.cancel')}
            </button>
          </div>
        </form>
      )}
    </>
  );
};
