import React, { useState, useId, useRef } from 'react';
import { X, Copy, Check } from 'lucide-react';
import { AccessibleModal } from './AccessibleModal';
import { ScrollableRegion } from './ScrollableRegion';
import { LinkifiedText } from './LinkifiedText';
import { ExternalOpenLink } from './ExternalOpenLink';
import { copyToClipboard } from '../utils/clipboard';
import { extractFirstSafeUrl } from '../utils/urlLinks';
import type { DirectTextMessage } from '../hooks/useWebSocket';
import { useTranslation } from '../i18n';

export interface ReceiveDirectTextModalProps {
  message: DirectTextMessage;
  queueCount?: number;
  onDismiss: () => void;
  showToast: (msg: string, type?: 'info' | 'success' | 'error' | 'warning') => void;
}

export const ReceiveDirectTextModal: React.FC<ReceiveDirectTextModalProps> = ({
  message,
  queueCount = 1,
  onDismiss,
  showToast,
}) => {
  const { t, locale } = useTranslation();
  const [copied, setCopied] = useState(false);
  const titleId = useId();
  const copyButtonRef = useRef<HTMLButtonElement | null>(null);

  const detectedUrl = extractFirstSafeUrl(message.text);
  const formattedTime = new Date(message.timestamp).toLocaleTimeString(locale, {
    hour: '2-digit',
    minute: '2-digit',
  });

  const handleCopy = async () => {
    const ok = await copyToClipboard(message.text);
    if (ok) {
      setCopied(true);
      showToast(t('common.copied'), 'success');
      setTimeout(() => setCopied(false), 2000);
    } else {
      showToast(t('pairing.linkCopyFailed'), 'error');
    }
  };

  return (
    <AccessibleModal
      isOpen={true}
      onClose={onDismiss}
      role="dialog"
      ariaLabelledBy={titleId}
      initialFocusRef={copyButtonRef}
      backdropClassName="bg-black/35 backdrop-blur-[2px]"
      className="w-full max-w-lg p-6 flex flex-col gap-5"
    >
      {/* Modal Header */}
      <div className="flex flex-col gap-2.5">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2 min-w-0">
              <h2
                id={titleId}
                className="font-display text-lg font-bold tracking-tight truncate"
                style={{ color: 'var(--text-primary)' }}
              >
                {t('directText.receiveTitle', { sender: message.from })}
              </h2>
              {queueCount > 1 && (
                <span
                  className="inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-[11px] font-mono font-semibold"
                  style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
                  aria-label={t('directText.queueCount', { count: queueCount })}
                >
                  1 / {queueCount}
                </span>
              )}
            </div>
            <p className="mt-0.5 text-[11px] font-mono" style={{ color: 'var(--text-tertiary)' }}>
              {formattedTime}
            </p>
          </div>
          <button
            type="button"
            onClick={onDismiss}
            aria-label={t('accessibleModal.closeDialog')}
            className="apple-press flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ab-icon-btn-muted transition-colors cursor-pointer"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        <div>
          <span
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-medium"
            style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
          >
            <span
              className="w-1.5 h-1.5 rounded-full shrink-0"
              style={{ background: 'var(--success)' }}
              aria-hidden="true"
            />
            <span>{t('directText.ephemeralBadge')}</span>
          </span>
        </div>
      </div>

      {/* Message Content */}
      <ScrollableRegion
        role="region"
        aria-label={t('directText.receiveTitle', { sender: message.from })}
        className="rounded-xl p-4 max-h-[40vh] overflow-y-auto"
        style={{
          background: 'var(--surface-alt)',
          border: '1px solid var(--border)',
        }}
      >
        <p
          className="text-sm leading-relaxed break-words whitespace-pre-wrap select-text"
          style={{ color: 'var(--text-primary)' }}
        >
          <LinkifiedText
            text={message.text}
            linkClassName="underline underline-offset-2 text-[var(--accent)] hover:opacity-80 select-text"
          />
        </p>
      </ScrollableRegion>

      {/* Modal Footer Actions */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 pt-1">
        <button
          type="button"
          onClick={onDismiss}
          className="ab-btn ab-btn-ghost h-9 px-4 text-xs font-semibold"
        >
          {t('common.dismiss')}
        </button>

        <div className="flex items-center gap-2">
          {detectedUrl && (
            <ExternalOpenLink
              href={detectedUrl.href}
              showIcon
              iconClassName="w-3.5 h-3.5 shrink-0"
              className="ab-btn ab-btn-ghost h-9 px-3.5 text-xs font-semibold inline-flex items-center gap-1.5"
            >
              <span>{t('directText.openUrl')}</span>
            </ExternalOpenLink>
          )}
          <button
            ref={copyButtonRef}
            type="button"
            onClick={handleCopy}
            className="ab-btn ab-btn-accent h-9 px-4 text-xs font-semibold"
          >
            {copied ? (
              <>
                <Check className="w-3.5 h-3.5" aria-hidden="true" />
                <span>{t('common.copied')}</span>
              </>
            ) : (
              <>
                <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                <span>{t('common.copy')}</span>
              </>
            )}
          </button>
        </div>
      </div>
    </AccessibleModal>
  );
};
