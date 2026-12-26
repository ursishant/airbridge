import React from 'react';
import { Lock, Loader2, Shield, X } from 'lucide-react';
import { AccessibleModal } from './AccessibleModal';
import { EncryptedDecryptPanel } from './EncryptedDecryptPanel';
import type { DecryptStage, StagedDecryptedFile } from '../hooks/useEncryptedFileDecrypt';
import type { DownloadProgress } from '../utils/e2ee';
import type { TransferEncryptedSource } from '../utils/transferManager';
import { useTranslation } from '../i18n';

export interface VaultDecryptModalProps {
  decryptTarget: TransferEncryptedSource;
  webCryptoReady: boolean;
  httpsSwitchUrl: string | null;
  decryptPassphrase: string;
  onPassphraseChange: (value: string) => void;
  isDecrypting: boolean;
  decryptStage: DecryptStage;
  decryptProgress: DownloadProgress | null;
  decryptError: string | null;
  stagedFile?: StagedDecryptedFile | null;
  isSavingStaged?: boolean;
  onSaveStagedFile?: () => void;
  onDiscardStagedFile?: () => void;
  onSubmit: (e: React.SubmitEvent<HTMLFormElement>) => void;
  onClose: () => void;
}

export const VaultDecryptModal: React.FC<VaultDecryptModalProps> = ({
  decryptTarget,
  webCryptoReady,
  httpsSwitchUrl,
  decryptPassphrase,
  onPassphraseChange,
  isDecrypting,
  decryptStage,
  decryptProgress,
  decryptError,
  stagedFile,
  isSavingStaged,
  onSaveStagedFile,
  onDiscardStagedFile,
  onSubmit,
  onClose,
}) => {
  const { t } = useTranslation();

  return (
    <AccessibleModal
      isOpen={Boolean(decryptTarget)}
      onClose={onClose}
      role="dialog"
      ariaLabelledBy="decrypt-modal-title"
      wrapperClassName="fixed inset-0 z-50 flex items-center justify-center p-4"
      className="max-w-sm p-6"
    >
      <div className="space-y-4">
        <div className="flex items-center justify-between">
          <h3 id="decrypt-modal-title" className="font-display text-base font-bold flex items-center gap-2" style={{ color: 'var(--text-primary)' }}>
            <Lock className="w-4 h-4" style={{ color: 'var(--success)' }} />
            <span>{t('vaultDecrypt.title')}</span>
          </h3>
          <button
            type="button"
            onClick={onClose}
            className="w-7 h-7 rounded-full flex items-center justify-center hover:bg-black/5 dark:hover:bg-white/10"
            aria-label={t('common.close')}
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <p className="text-xs truncate font-mono" style={{ color: 'var(--text-secondary)' }}>
          {decryptTarget.name}
        </p>

        <EncryptedDecryptPanel
          webCryptoReady={webCryptoReady}
          httpsSwitchUrl={httpsSwitchUrl}
          passphrase={decryptPassphrase}
          onPassphraseChange={onPassphraseChange}
          isDecrypting={isDecrypting}
          decryptStage={decryptStage}
          decryptProgress={decryptProgress}
          errorMessage={decryptError}
          stagedFile={stagedFile}
          isSavingStaged={isSavingStaged}
          onSaveStagedFile={onSaveStagedFile}
          onDiscardStagedFile={onDiscardStagedFile ?? onClose}
          onSubmit={onSubmit}
          testIdPrefix="vault-decrypt"
          inputSize="md"
          inputAriaLabel={t('shareDownload.passphrasePlaceholder')}
          surfaceBackground="var(--surface-alt)"
          fallbackActions={
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={onClose}
                className="ab-btn ab-btn-ghost h-9 px-3 text-xs"
              >
                {t('common.cancel')}
              </button>
              {httpsSwitchUrl && (
                <a
                  href={httpsSwitchUrl}
                  className="ab-btn ab-btn-success h-9 px-4 text-xs"
                >
                  <Lock className="w-3.5 h-3.5" />
                  <span>{t('shareDownload.switchToHttps')}</span>
                </a>
              )}
            </div>
          }
          formActions={
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={onClose}
                className="ab-btn ab-btn-ghost h-9 px-3 text-xs"
              >
                {t('common.cancel')}
              </button>
              <button
                type="submit"
                disabled={isDecrypting || !decryptPassphrase}
                className="ab-btn ab-btn-success h-9 px-4 text-xs"
              >
                {isDecrypting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Lock className="w-3.5 h-3.5" />}
                <span>
                  {isDecrypting
                    ? decryptStage === 'decrypting' || decryptStage === 'streaming_decrypt'
                      ? t('shareDownload.decrypting')
                      : t('shareDownload.downloadingEncrypted')
                    : t('encryptedMenu.decryptDownload')}
                </span>
              </button>
            </div>
          }
          formFooter={
            <p
              className="flex items-center justify-center gap-1.5 pt-2 text-[11px]"
              style={{ color: 'var(--text-secondary)', borderTop: '1px solid var(--border)' }}
            >
              <Shield className="w-3.5 h-3.5" style={{ color: 'var(--success)' }} />
              <span>{t('shareDownload.decryptedLocally')}</span>
            </p>
          }
        />
      </div>
    </AccessibleModal>
  );
};
