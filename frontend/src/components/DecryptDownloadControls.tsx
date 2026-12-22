import React from 'react';
import { Lock } from 'lucide-react';
import { useTranslation } from '../i18n';
import { formatByteCount } from '../utils/formatDuration';
import type { DownloadProgress } from '../utils/e2ee';
import type { DecryptStage } from '../hooks/useEncryptedFileDecrypt';
import { LiveStatusRegion } from './LiveStatusRegion';
import { ProgressBar } from './ProgressBar';

export interface DecryptHttpsFallbackProps {
  httpsSwitchUrl: string | null;
  variant: 'modal' | 'page';
  secondaryActions?: React.ReactNode;
}

export const DecryptHttpsFallback: React.FC<DecryptHttpsFallbackProps> = ({
  httpsSwitchUrl,
  variant,
  secondaryActions,
}) => {
  const { t } = useTranslation();

  if (variant === 'modal') {
    return (
      <div className="space-y-4">
        <div
          className="rounded-xl p-3.5 text-xs space-y-1.5"
          style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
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
        <div className="flex items-center justify-end gap-2">
          {secondaryActions}
          {httpsSwitchUrl && (
            <a
              href={httpsSwitchUrl}
              className="ab-btn ab-btn-success h-9 px-4 text-xs"
            >
              <Lock className="w-3.5 h-3.5" aria-hidden="true" />
              <span>{t('shareDownload.switchToHttps')}</span>
            </a>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3 text-center">
      <div
        className="rounded-xl p-3.5 text-start text-xs space-y-1"
        style={{
          background: 'var(--surface)',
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

      {httpsSwitchUrl && (
        <a
          href={httpsSwitchUrl}
          className="ab-btn ab-btn-success w-full h-11 text-sm"
        >
          <Lock className="w-4 h-4" aria-hidden="true" />
          <span>{t('shareDownload.switchToHttps')}</span>
        </a>
      )}

      {secondaryActions}
    </div>
  );
};

export interface DecryptProgressAndAlertsProps {
  decryptStage: DecryptStage;
  decryptProgress: DownloadProgress | null;
  decryptError: string;
  externalError?: string;
  testIdPrefix: 'vault-decrypt' | 'share-decrypt';
  trackBackground: string;
}

export const DecryptProgressAndAlerts: React.FC<DecryptProgressAndAlertsProps> = ({
  decryptStage,
  decryptProgress,
  decryptError,
  externalError,
  testIdPrefix,
  trackBackground,
}) => {
  const isActive = decryptStage !== 'idle';
  const errorMessage = decryptError || externalError || '';

  return (
    <>
      <LiveStatusRegion
        politeness="polite"
        visuallyHidden
        active={isActive}
        data-testid={`${testIdPrefix}-stage-status`}
      >
        {decryptStage === 'decrypting'
          ? 'Decrypting file...'
          : decryptStage === 'downloading'
            ? 'Downloading encrypted file...'
            : null}
      </LiveStatusRegion>

      {isActive && (
        <div className="space-y-1.5">
          <div
            className="flex items-center justify-between text-[11px] font-mono tabular-nums"
            style={{ color: 'var(--text-secondary)' }}
          >
            <span>
              {decryptStage === 'decrypting'
                ? 'Decrypting file...'
                : decryptProgress && decryptProgress.percent !== null
                  ? `Downloading ${decryptProgress.percent}%`
                  : 'Downloading...'}
            </span>
            {decryptStage === 'downloading' && decryptProgress && (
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
              decryptStage === 'decrypting'
                ? 'Decrypting file progress'
                : 'Encrypted file download progress'
            }
            valueText={
              decryptStage === 'decrypting'
                ? 'Decrypting file'
                : decryptProgress && decryptProgress.percent !== null
                  ? `Downloading ${decryptProgress.percent}%`
                  : 'Downloading'
            }
            trackStyle={{ background: trackBackground }}
            fillStyle={{ background: 'var(--success)' }}
            data-testid={`${testIdPrefix}-progressbar`}
          />
        </div>
      )}

      <LiveStatusRegion
        politeness="assertive"
        active={Boolean(errorMessage)}
        data-testid={`${testIdPrefix}-error`}
        className="text-xs font-medium"
        style={{ color: 'var(--status-danger-text)' }}
      >
        {errorMessage}
      </LiveStatusRegion>
    </>
  );
};
