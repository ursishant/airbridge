import React from 'react';
import { Lock, Loader2, X } from 'lucide-react';
import { AccessibleModal } from './AccessibleModal';
import { DecryptProgressStatus } from './DecryptProgressStatus';
import { PassphraseInput } from './PassphraseInput';
import { WebCryptoRequiredNotice } from './WebCryptoRequiredNotice';
import type { DecryptStage } from '../hooks/useEncryptedFileDecrypt';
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

        {!webCryptoReady ? (
          <div className="space-y-4">
            <WebCryptoRequiredNotice
              httpsSwitchUrl={httpsSwitchUrl}
              surfaceBackground="var(--surface-alt)"
              spacingClassName="space-y-1.5"
            />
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
          </div>
        ) : (
          <form onSubmit={onSubmit} className="space-y-3">
            <PassphraseInput
              size="md"
              value={decryptPassphrase}
              onChange={(e) => onPassphraseChange(e.target.value)}
              placeholder={t('shareDownload.passphrasePlaceholder')}
              aria-label={t('shareDownload.passphrasePlaceholder')}
              autoFocus
              disabled={isDecrypting}
            />

            <DecryptProgressStatus
              isActive={isDecrypting}
              decryptStage={decryptStage}
              decryptProgress={decryptProgress}
              error={decryptError}
              testIdPrefix="vault-decrypt"
              trackBackground="var(--surface-alt)"
            />

            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={onClose}
                disabled={isDecrypting}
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
                    ? decryptStage === 'decrypting'
                      ? t('shareDownload.decrypting')
                      : t('shareDownload.downloadingEncrypted')
                    : t('encryptedMenu.decryptDownload')}
                </span>
              </button>
            </div>
          </form>
        )}
      </div>
    </AccessibleModal>
  );
};
