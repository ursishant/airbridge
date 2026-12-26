import React from 'react';
import { Download, LockOpen } from 'lucide-react';
import { LiveStatusRegion } from './LiveStatusRegion';
import { PassphraseInput } from './PassphraseInput';
import { ProgressBar } from './ProgressBar';
import type { DecryptStage, PendingDecryptedSaveInfo } from '../hooks/useEncryptedFileDecrypt';
import type { DownloadProgress } from '../utils/e2ee';
import { formatByteCount } from '../utils/formatDuration';
import { useTranslation } from '../i18n';

export type EncryptedDecryptSurfaceToken = 'var(--surface-alt)' | 'var(--surface)';

export interface EncryptedDecryptPanelProps {
  webCryptoReady: boolean;
  httpsSwitchUrl: string | null;
  passphrase: string;
  onPassphraseChange: (value: string) => void;
  isDecrypting: boolean;
  decryptStage: DecryptStage;
  decryptProgress: DownloadProgress | null;
  pendingSave?: PendingDecryptedSaveInfo | null;
  onSavePending?: () => void;
  onDiscardPending?: () => void;
  errorMessage: string | null;
  errorLang?: string;
  onSubmit: (e: React.SubmitEvent<HTMLFormElement>) => void;
  testIdPrefix: string;
  inputSize?: 'md' | 'lg';
  inputId?: string;
  inputLabel?: string;
  inputAriaLabel?: string;
  inputDisabled?: boolean;
  surfaceBackground?: EncryptedDecryptSurfaceToken;
  fallbackContainerClassName?: string;
  fallbackCardClassName?: string;
  formClassName?: string;
  fallbackActions: React.ReactNode;
  formActions: React.ReactNode;
  formFooter?: React.ReactNode;
}

export const EncryptedDecryptPanel: React.FC<EncryptedDecryptPanelProps> = ({
  webCryptoReady,
  httpsSwitchUrl,
  passphrase,
  onPassphraseChange,
  isDecrypting,
  decryptStage,
  decryptProgress,
  pendingSave,
  onSavePending,
  onDiscardPending,
  errorMessage,
  errorLang,
  onSubmit,
  testIdPrefix,
  inputSize = 'md',
  inputId,
  inputLabel,
  inputAriaLabel,
  inputDisabled,
  surfaceBackground = 'var(--surface-alt)',
  fallbackContainerClassName = 'space-y-4',
  fallbackCardClassName = 'rounded-xl p-3.5 text-xs space-y-1.5',
  formClassName = 'space-y-3',
  fallbackActions,
  formActions,
  formFooter,
}) => {
  const { t } = useTranslation();

  if (!webCryptoReady) {
    return (
      <div className={fallbackContainerClassName}>
        <div
          className={fallbackCardClassName}
          style={{
            background: surfaceBackground,
            border: '1px solid var(--border)',
          }}
        >
          <p className="font-semibold" style={{ color: 'var(--text-primary)' }}>
            {t('shareDownload.webCryptoRequired')}
          </p>
          <p style={{ color: 'var(--text-secondary)' }}>
            {httpsSwitchUrl
              ? t('shareDownload.switchToHttps')
              : t('shareDownload.webCryptoRequired')}
          </p>
        </div>
        {fallbackActions}
      </div>
    );
  }

  const passphraseInput = (
    <PassphraseInput
      id={inputId}
      size={inputSize}
      value={passphrase}
      onChange={(e) => onPassphraseChange(e.target.value)}
      placeholder={t('shareDownload.passphrasePlaceholder')}
      aria-label={inputAriaLabel}
      autoFocus
      disabled={inputDisabled ?? isDecrypting}
    />
  );

  return (
    <form onSubmit={onSubmit} className={formClassName}>
      {inputLabel ? (
        <div className="flex flex-col gap-1.5">
          <label
            htmlFor={inputId}
            className="text-xs font-semibold"
            style={{ color: 'var(--text-primary)' }}
          >
            {inputLabel}
          </label>
          {passphraseInput}
        </div>
      ) : (
        passphraseInput
      )}

      <LiveStatusRegion
        politeness="polite"
        visuallyHidden
        active={isDecrypting}
        data-testid={`${testIdPrefix}-stage-status`}
      >
        {isDecrypting
          ? decryptStage === 'decrypting' || decryptStage === 'streaming_decrypt'
            ? t('vaultDecrypt.decryptingFile')
            : t('shareDownload.downloadingEncrypted')
          : null}
      </LiveStatusRegion>

      {isDecrypting && (
        <div className="space-y-1.5">
          <div
            className="flex items-center justify-between text-[11px] font-mono tabular-nums"
            style={{ color: 'var(--text-secondary)' }}
          >
            <span>
              {decryptStage === 'streaming_decrypt'
                ? decryptProgress && decryptProgress.percent !== null
                  ? t('vaultDecrypt.decryptingAndSavingPercent', { percent: decryptProgress.percent })
                  : t('vaultDecrypt.decryptingAndSaving')
                : decryptStage === 'decrypting'
                  ? t('vaultDecrypt.decryptingFile')
                  : decryptProgress && decryptProgress.percent !== null
                    ? t('vaultDecrypt.downloadingPercent', { percent: decryptProgress.percent })
                    : t('vaultDecrypt.downloading')}
            </span>
            {(decryptStage === 'downloading' || decryptStage === 'streaming_decrypt') &&
              decryptProgress && (
                <span>
                  {decryptProgress.total > 0
                    ? `${formatByteCount(decryptProgress.loaded)} / ${formatByteCount(decryptProgress.total)}`
                    : formatByteCount(decryptProgress.loaded)}
                </span>
              )}
          </div>
          <ProgressBar
            value={decryptStage === 'decrypting' ? 100 : (decryptProgress?.percent ?? 15)}
            label={
              decryptStage === 'decrypting' || decryptStage === 'streaming_decrypt'
                ? t('vaultDecrypt.decryptingProgressAria')
                : t('vaultDecrypt.downloadingProgressAria')
            }
            valueText={
              decryptStage === 'streaming_decrypt'
                ? decryptProgress && decryptProgress.percent !== null
                  ? t('vaultDecrypt.decryptingAndSavingPercent', { percent: decryptProgress.percent })
                  : t('vaultDecrypt.decryptingAndSavingValueText')
                : decryptStage === 'decrypting'
                  ? t('vaultDecrypt.decryptingValueText')
                  : decryptProgress && decryptProgress.percent !== null
                    ? t('vaultDecrypt.downloadingPercent', { percent: decryptProgress.percent })
                    : t('vaultDecrypt.downloadingValueText')
            }
            trackStyle={{ background: surfaceBackground }}
            fillStyle={{ background: 'var(--success)' }}
            data-testid={`${testIdPrefix}-progressbar`}
          />
        </div>
      )}

      <LiveStatusRegion
        politeness="assertive"
        active={Boolean(errorMessage)}
        lang={errorLang}
        data-testid={`${testIdPrefix}-error`}
        className="text-xs font-medium"
        style={{ color: 'var(--status-danger-text)' }}
      >
        {errorMessage}
      </LiveStatusRegion>

      {pendingSave && onSavePending && !isDecrypting ? (
        <div
          className="rounded-xl p-3 space-y-2.5"
          style={{
            background: surfaceBackground,
            border: '1px solid var(--border)',
          }}
          data-testid={`${testIdPrefix}-ready`}
        >
          <div className="flex items-center gap-2 text-xs font-medium" style={{ color: 'var(--text-primary)' }}>
            <LockOpen className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--success)' }} aria-hidden="true" />
            <span className="truncate">
              {t('vaultDecrypt.readyToSave', { name: pendingSave.name })}
            </span>
          </div>
          <div className="flex items-center justify-end gap-2">
            {onDiscardPending && (
              <button
                type="button"
                onClick={onDiscardPending}
                className="ab-btn ab-btn-ghost h-9 px-3 text-xs"
                data-testid={`${testIdPrefix}-discard-pending`}
              >
                {t('common.cancel')}
              </button>
            )}
            <button
              type="button"
              onClick={onSavePending}
              className="ab-btn ab-btn-success h-9 px-4 text-xs flex-1"
              data-testid={`${testIdPrefix}-save-pending`}
            >
              <Download className="w-3.5 h-3.5" aria-hidden="true" />
              <span>{t('vaultDecrypt.saveDecryptedFile')}</span>
            </button>
          </div>
        </div>
      ) : (
        formActions
      )}
      {formFooter}
    </form>
  );
};
