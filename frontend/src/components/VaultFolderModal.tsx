import React from 'react';
import { Check, Folder, FolderOpen, Loader2, X } from 'lucide-react';
import type { PickVaultFolderResult } from '../hooks/useWebSocket';
import { useSaveFolderControls } from '../hooks/useSaveFolderControls';
import { AccessibleModal } from './AccessibleModal';
import { LiveStatusRegion } from './LiveStatusRegion';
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
    error: folderError,
    isSaving: isSavingFolder,
    isPicking: isPickingFolder,
    isBusy,
    canBrowse: showBrowseButton,
    presets,
    isPresetActive,
    inputA11yProps,
    errorRegionProps,
    handleInputChange,
    handleBrowse: handleBrowseFolder,
    handleSelectPreset,
    handleSubmit: handleSaveVaultFolder,
    clearError,
  } = useSaveFolderControls({
    initialFolder,
    canPickFolder,
    saveMode: 'staged',
    emptyPathError: t('vaultFolder.emptyPathError'),
    updateFailedError: t('vaultFolder.updateFailed'),
    errorId: 'vault-folder-error',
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

        <form onSubmit={handleSaveVaultFolder} className="space-y-3">
          <div>
            <label htmlFor="vault-folder-path-input" className="block text-xs font-medium mb-1.5" style={{ color: 'var(--text-secondary)' }}>
              {t('vaultFolder.directoryPathLabel')}
            </label>
            <div className="flex items-center gap-2">
              <input
                id="vault-folder-path-input"
                data-testid="vault-folder-input"
                type="text"
                dir="ltr"
                value={folderInput}
                onChange={(e) => handleInputChange(e.target.value)}
                placeholder="~/Downloads/AirBridge"
                autoFocus
                disabled={isBusy}
                {...inputA11yProps}
                className="ab-input h-9 text-xs font-mono flex-1 min-w-0 text-start"
              />
              {showBrowseButton && (
                <button
                  type="button"
                  onClick={() => void handleBrowseFolder()}
                  disabled={isBusy}
                  data-testid="vault-folder-browse"
                  aria-label={t('officeSecurity.browseFolderAria')}
                  className="ab-btn ab-btn-ghost h-9 px-3 text-xs shrink-0 inline-flex items-center gap-1.5 border border-black/[0.1] dark:border-white/[0.12] disabled:opacity-60 cursor-pointer"
                >
                  {isPickingFolder ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" aria-hidden="true" />
                  ) : (
                    <FolderOpen className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                  )}
                  <span>
                    {isPickingFolder
                      ? t('officeSecurity.browsingFolder')
                      : t('officeSecurity.browseFolder')}
                  </span>
                </button>
              )}
            </div>

            <div
              role="group"
              aria-label={t('officeSecurity.saveFolderPresetsAria')}
              data-testid="vault-folder-presets"
              className="flex flex-wrap items-center gap-1.5 mt-2.5"
            >
              {presets.map((presetPath) => {
                const active = isPresetActive(presetPath);
                return (
                  <button
                    key={presetPath}
                    type="button"
                    dir="ltr"
                    aria-pressed={active}
                    disabled={isBusy}
                    onClick={() => void handleSelectPreset(presetPath)}
                    className={`apple-press px-2.5 py-1 rounded-full text-[11px] font-mono border transition-colors disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer ${
                      active
                        ? 'bg-[#111827] text-white dark:bg-[#FAFAFA] dark:text-[#111113] border-transparent font-semibold'
                        : 'border-ab-inputBorder text-[var(--text-tertiary)] dark:text-[#94A3B8] hover:text-[#0F1115] dark:hover:text-white'
                    }`}
                  >
                    {presetPath}
                  </button>
                );
              })}
            </div>
          </div>

          <LiveStatusRegion
            {...errorRegionProps}
            data-testid="vault-folder-error"
            className="text-xs text-ab-statusDanger font-medium"
          >
            {folderError}
          </LiveStatusRegion>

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
