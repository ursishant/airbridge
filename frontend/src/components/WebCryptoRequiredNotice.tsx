import React from 'react';
import { useTranslation } from '../i18n';

export interface WebCryptoRequiredNoticeProps {
  httpsSwitchUrl: string | null;
  /** CSS background token for the notice card (e.g. 'var(--surface-alt)' or 'var(--surface)'). */
  surfaceBackground?: string;
  /** Vertical spacing class between notice paragraphs (defaults to 'space-y-1.5'). */
  spacingClassName?: string;
  /** Optional extra classes appended to the notice card (e.g. 'text-start'). */
  className?: string;
}

export const WebCryptoRequiredNotice: React.FC<WebCryptoRequiredNoticeProps> = ({
  httpsSwitchUrl,
  surfaceBackground = 'var(--surface-alt)',
  spacingClassName = 'space-y-1.5',
  className,
}) => {
  const { t } = useTranslation();
  const cardClassName = ['rounded-xl p-3.5 text-xs', spacingClassName, className]
    .filter(Boolean)
    .join(' ');

  return (
    <div
      className={cardClassName}
      style={{ background: surfaceBackground, border: '1px solid var(--border)' }}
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
  );
};
