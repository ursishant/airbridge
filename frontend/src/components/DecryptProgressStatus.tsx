import React from 'react';
import { LiveStatusRegion } from './LiveStatusRegion';
import { ProgressBar } from './ProgressBar';
import type { DecryptStage } from '../hooks/useEncryptedFileDecrypt';
import type { DownloadProgress } from '../utils/e2ee';
import { formatByteCount } from '../utils/formatDuration';
import { useTranslation } from '../i18n';

export interface DecryptProgressStatusProps {
  /** Whether decryption or encrypted download is currently active. Defaults to decryptStage !== 'idle'. */
  isActive?: boolean;
  decryptStage: DecryptStage;
  decryptProgress: DownloadProgress | null;
  error?: string | null;
  /** Optional BCP-47 language tag for fallback error copy (e.g. approvalFeedback). */
  errorLang?: string;
  /** Prefix used for data-testid attributes: `${prefix}-stage-status`, `${prefix}-progressbar`, `${prefix}-error`. */
  testIdPrefix: string;
  /** CSS background token for the ProgressBar track (e.g. 'var(--surface-alt)' or 'var(--surface)'). */
  trackBackground?: string;
}

export const DecryptProgressStatus: React.FC<DecryptProgressStatusProps> = ({
  isActive,
  decryptStage,
  decryptProgress,
  error,
  errorLang,
  testIdPrefix,
  trackBackground = 'var(--surface-alt)',
}) => {
  const { t } = useTranslation();
  const active = isActive ?? decryptStage !== 'idle';

  return (
    <>
      <LiveStatusRegion
        politeness="polite"
        visuallyHidden
        active={active}
        data-testid={`${testIdPrefix}-stage-status`}
      >
        {active
          ? decryptStage === 'decrypting'
            ? t('vaultDecrypt.decryptingFile')
            : t('shareDownload.downloadingEncrypted')
          : null}
      </LiveStatusRegion>

      {active && (
        <div className="space-y-1.5">
          <div
            className="flex items-center justify-between text-[11px] font-mono tabular-nums"
            style={{ color: 'var(--text-secondary)' }}
          >
            <span>
              {decryptStage === 'decrypting'
                ? t('vaultDecrypt.decryptingFile')
                : decryptProgress && decryptProgress.percent !== null
                  ? t('vaultDecrypt.downloadingPercent', { percent: decryptProgress.percent })
                  : t('vaultDecrypt.downloading')}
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
                ? t('vaultDecrypt.decryptingProgressAria')
                : t('vaultDecrypt.downloadingProgressAria')
            }
            valueText={
              decryptStage === 'decrypting'
                ? t('vaultDecrypt.decryptingValueText')
                : decryptProgress && decryptProgress.percent !== null
                  ? t('vaultDecrypt.downloadingPercent', { percent: decryptProgress.percent })
                  : t('vaultDecrypt.downloadingValueText')
            }
            trackStyle={{ background: trackBackground }}
            fillStyle={{ background: 'var(--success)' }}
            data-testid={`${testIdPrefix}-progressbar`}
          />
        </div>
      )}

      <LiveStatusRegion
        politeness="assertive"
        active={Boolean(error)}
        lang={errorLang}
        data-testid={`${testIdPrefix}-error`}
        className="text-xs font-medium"
        style={{ color: 'var(--status-danger-text)' }}
      >
        {error}
      </LiveStatusRegion>
    </>
  );
};
