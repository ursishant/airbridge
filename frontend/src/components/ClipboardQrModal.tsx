import React, { useEffect, useId, useRef, useState } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { AlertTriangle, Check, Copy, QrCode, X } from 'lucide-react';
import type { ClipboardItem } from '../hooks/useWebSocket';
import { AccessibleModal } from './AccessibleModal';
import {
  QR_CLIPBOARD_MAX_BYTES,
  copyToClipboard,
  evaluateClipboardQrEligibility,
} from '../utils/clipboard';
import { formatByteCount } from '../utils/formatDuration';
import { useTranslation } from '../i18n';

export interface ClipboardQrModalProps {
  item: ClipboardItem | null;
  onClose: () => void;
  showToast: (msg: string, type?: 'info' | 'success' | 'error' | 'warning') => void;
}

export const ClipboardQrModal: React.FC<ClipboardQrModalProps> = ({
  item,
  onClose,
  showToast,
}) => {
  const { t } = useTranslation();
  const titleId = useId();
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [prevItemId, setPrevItemId] = useState<string | null>(item?.id ?? null);
  if ((item?.id ?? null) !== prevItemId) {
    setPrevItemId(item?.id ?? null);
    setCopied(false);
  }

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const eligibility = evaluateClipboardQrEligibility(item);

  const handleCopy = async () => {
    if (!item || item.kind === 'image' || !item.text) return;
    const ok = await copyToClipboard(item.text);
    if (ok) {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
      setCopied(true);
      showToast(t('clipboard.copied'), 'success');
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null;
        setCopied(false);
      }, 2000);
    } else {
      showToast(t('pairing.linkCopyFailed'), 'error');
    }
  };

  return (
    <AccessibleModal
      isOpen={Boolean(item)}
      onClose={onClose}
      role="dialog"
      ariaLabelledBy={titleId}
      initialFocusRef={closeBtnRef}
      className="w-full max-w-md overflow-hidden"
    >
      {item && (
        <>
          <div
            className="flex items-start justify-between gap-3 px-5 py-4"
            style={{ borderBottom: '1px solid var(--border)' }}
          >
            <div className="flex items-start gap-2.5 min-w-0">
              <div
                className="w-9 h-9 rounded-xl flex items-center justify-center shrink-0 mt-0.5"
                style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
              >
                <QrCode className="w-4 h-4" aria-hidden="true" />
              </div>
              <div className="min-w-0">
                <h2
                  id={titleId}
                  className="font-display text-base font-bold tracking-tight"
                  style={{ color: 'var(--text-primary)' }}
                >
                  {t('clipboard.qrModalTitle')}
                </h2>
                <p className="text-xs mt-0.5" style={{ color: 'var(--text-secondary)' }}>
                  {t('clipboard.qrModalSubtitle')}
                </p>
              </div>
            </div>
            <button
              ref={closeBtnRef}
              type="button"
              onClick={onClose}
              aria-label={t('common.close')}
              className="apple-press inline-flex items-center justify-center w-8 h-8 rounded-lg ab-icon-btn-muted shrink-0"
            >
              <X className="w-4 h-4" aria-hidden="true" />
            </button>
          </div>

          <div className="p-5 flex flex-col items-center gap-4" data-testid="clipboard-qr-modal-body">
            {eligibility.eligible ? (
              <>
                <div
                  className="p-4 bg-white rounded-2xl shadow-md border border-black/[0.06] flex items-center justify-center"
                  data-testid="clipboard-qr-svg-container"
                >
                  <QRCodeSVG
                    value={item.text}
                    size={220}
                    level="M"
                    marginSize={2}
                    title={t('clipboard.qrAriaLabel')}
                  />
                </div>

                <div
                  className="w-full rounded-xl p-3 space-y-1.5"
                  style={{
                    background: 'var(--surface-alt)',
                    border: '1px solid var(--border)',
                  }}
                >
                  <div className="flex items-center justify-between gap-2 text-[11px]">
                    <span className="font-medium truncate" style={{ color: 'var(--text-secondary)' }}>
                      {item.from}
                    </span>
                    <span className="font-mono tabular-nums shrink-0" style={{ color: 'var(--text-tertiary)' }}>
                      {formatByteCount(eligibility.byteLength)}
                    </span>
                  </div>
                  <p
                    className="text-xs font-mono break-words line-clamp-3 whitespace-pre-wrap"
                    style={{ color: 'var(--text-primary)' }}
                  >
                    {item.text}
                  </p>
                </div>
              </>
            ) : (
              <div
                role="status"
                className="w-full rounded-xl p-4 flex items-start gap-3 bg-amber-500/10 border border-amber-500/30"
                data-testid="clipboard-qr-notice"
              >
                <AlertTriangle
                  className="w-5 h-5 shrink-0 mt-0.5"
                  style={{ color: 'var(--status-warning-text)' }}
                  aria-hidden="true"
                />
                <div className="space-y-1 min-w-0">
                  <p className="text-sm font-semibold" style={{ color: 'var(--status-warning-text)' }}>
                    {eligibility.reason === 'too-large'
                      ? t('clipboard.qrTooLargeTitle')
                      : t('clipboard.qrImageUnsupportedTitle')}
                  </p>
                  <p className="text-xs leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                    {eligibility.reason === 'too-large'
                      ? t('clipboard.qrTooLargeBody', {
                          size: formatByteCount(eligibility.byteLength),
                          max: formatByteCount(QR_CLIPBOARD_MAX_BYTES),
                        })
                      : t('clipboard.qrImageUnsupportedBody')}
                  </p>
                </div>
              </div>
            )}

            <div className="flex items-center justify-end gap-2 w-full pt-1">
              {item.kind !== 'image' && item.text.trim().length > 0 && (
                <button
                  type="button"
                  onClick={() => void handleCopy()}
                  className="ab-btn ab-btn-primary h-9 px-4 text-xs"
                  data-testid="clipboard-qr-copy-btn"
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
              )}
              <button
                type="button"
                onClick={onClose}
                className="ab-btn ab-btn-ghost h-9 px-4 text-xs"
              >
                {t('common.close')}
              </button>
            </div>
          </div>
        </>
      )}
    </AccessibleModal>
  );
};
