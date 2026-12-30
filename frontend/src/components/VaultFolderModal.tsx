import React from 'react';
import { Check, Folder, Loader2, X } from 'lucide-react';
import type { PickVaultFolderResult } from '../hooks/useWebSocket';
import { useSaveFolderAction } from '../hooks/useSaveFolderAction';
import { AccessibleModal } from './AccessibleModal';
import { SaveFolderControl } from './SaveFolderControl';
import { useTranslation } from '../i18n';

export interface VaultFolderModalProps {
  initialFolder: string;
  canPickFolder?: boolean;
  onPickVaultFolder?: (initialPath?: string) => Promise<PickVaultFolderResult>;
  onUpdateVaultDestination?: (destination: string) => Promise<{ ok: boolean; downloadsDir?: string; error?: string }>;
  onSaved: (downloadsDir: string) => void;
  onClose: () => void;
}

export const VaultFolderModal: React.FC<VaultFolderModalProps> = ({
  initialFolder,
  canPickFolder = false,
  onPickVaultFolder,
  onUpdateVaultDestination,
  onSaved,
  onClose,
}) => {
  const { t } = useTranslation();
  const {
    folderInput,
    folderError,
    folderErrorIsFallback,
    isSavingFolder,
    isPickingFolder,
    isBusy,
    clearError,
    handleInputChange,
    handleBrowseFolder,
    handleSelectPreset,
    handleSubmit,
  } = useSaveFolderAction({
    initialFolder,
    mode: 'staged',
    emptyPathError: t('vaultFolder.emptyPathError'),
    updateFailedError: t('vaultFolder.updateFailed'),
    onPickVaultFolder,
    onUpdateVaultDestination,
    onSaved,
  });

  const handleClose = () => {
    if (!isBusy) {
      clearError();
      onClose();
    }
  };

  return (
    <AccessibleModal
      isOpen
      onClose={handleClose}
      role="dialog"
      ariaLabelledBy="vault-folder-modal-title"
      wrapperClassName="fixed inset-0 z-50 flex items-center justify-center p-4"
      className="max-w-lg p-6"
    >
      <div className="space-y-4">
        <div className="flex items-center justify-between">
          <h3
            id="vault-folder-modal-title"
            className="font-display text-base font-bold flex items-center gap-2"
            style={{ color: 'var(--text-primary)' }}
          >
            <Folder className="w-4 h-4" style={{ color: 'var(--accent)' }} />
            <span>{t('vaultFolder.title')}</span>
          </h3>
          <button
            type="button"
            onClick={handleClose}
            disabled={isBusy}
            className="w-7 h-7 rounded-full flex items-center justify-center hover:bg-black/5 dark:hover:bg-white/10 disabled:opacity-50"
            aria-label={t('common.close')}
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <p className="text-xs leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
          {t('vaultFolder.description')}
        </p>

        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3">
          <SaveFolderControl
            variant="modal"
            value={folderInput}
            onChange={handleInputChange}
            onSelectPreset={(presetPath) => void handleSelectPreset(presetPath)}
            onBrowse={onPickVaultFolder ? () => void handleBrowseFolder() : undefined}
            canPickFolder={canPickFolder}
            isPicking={isPickingFolder}
            isSaving={isSavingFolder}
            error={folderError}
            errorIsFallback={folderErrorIsFallback}
            inputId="vault-folder-path-input"
            inputLabel={t('vaultFolder.directoryPathLabel')}
            inputAutoFocus
            inputTestId="vault-folder-input"
            browseTestId="vault-folder-browse"
            presetsTestId="vault-folder-presets"
            errorId="vault-folder-error"
            errorTestId="vault-folder-error"
          />

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={handleClose}
              disabled={isBusy}
              className="ab-btn ab-btn-ghost h-9 px-3 text-xs"
            >
              {t('common.cancel')}
            </button>
            <button
              type="submit"
              disabled={isBusy || !folderInput.trim()}
              data-testid="vault-folder-save"
              className="ab-btn ab-btn-primary h-9 px-4 text-xs"
            >
              {isSavingFolder ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Check className="w-3.5 h-3.5" />}
              <span>{isSavingFolder ? t('officeSecurity.saving') : t('header.saveFolder')}</span>
            </button>
          </div>
        </form>
      </div>
    </AccessibleModal>
  );
};
