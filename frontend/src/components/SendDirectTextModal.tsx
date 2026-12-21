import React, { useState, useId, useRef } from 'react';
import { X, Send } from 'lucide-react';
import { AccessibleModal } from './AccessibleModal';
import type { ConnectedDevice } from '../hooks/useWebSocket';
import { useTranslation } from '../i18n';

const MAX_DIRECT_TEXT_LENGTH = 16384;

export interface SendDirectTextModalProps {
  isOpen: boolean;
  targetPeers: ConnectedDevice[];
  onSend: (text: string, targetIds: string[]) => boolean;
  onClose: () => void;
}

export const SendDirectTextModal: React.FC<SendDirectTextModalProps> = ({
  isOpen,
  targetPeers,
  onSend,
  onClose,
}) => {
  const { t } = useTranslation();
  const [text, setText] = useState('');
  const titleId = useId();
  const helperId = useId();
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const trimmed = text.trim();
  const canSend = trimmed.length > 0 && targetPeers.length > 0;

  const targetIds = targetPeers.map((peer) => peer.id);
  const targetBadgeText =
    targetPeers.length === 1
      ? t('directText.toSingleBadge', { name: targetPeers[0].name })
      : t('directText.toMultiBadge', {
          names:
            targetPeers.length <= 2
              ? targetPeers.map((p) => p.name).join(', ')
              : `${targetPeers[0].name} +${targetPeers.length - 1}`,
        });

  const helperText =
    targetPeers.length <= 1
      ? t('directText.helperSingle')
      : t('directText.helperMulti', { count: targetPeers.length });

  const handleClose = () => {
    setText('');
    onClose();
  };

  const handleSubmit = (e?: React.SubmitEvent<HTMLFormElement>) => {
    if (e) e.preventDefault();
    if (!canSend) return;
    if (onSend(trimmed, targetIds)) {
      setText('');
      onClose();
    }
  };

  return (
    <AccessibleModal
      isOpen={isOpen}
      onClose={handleClose}
      role="dialog"
      ariaLabelledBy={titleId}
      ariaDescribedBy={helperId}
      initialFocusRef={textareaRef}
      backdropClassName="bg-black/35 backdrop-blur-[2px]"
      className="w-full max-w-lg p-6 flex flex-col gap-5"
    >
      {/* Modal Header */}
      <div className="flex flex-col gap-2.5">
        <div className="flex items-center justify-between gap-3">
          <h2
            id={titleId}
            className="font-display text-lg font-bold tracking-tight"
            style={{ color: 'var(--text-primary)' }}
          >
            {t('directText.sendTitle')}
          </h2>
          <button
            type="button"
            onClick={handleClose}
            aria-label={t('accessibleModal.closeDialog')}
            className="apple-press flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ab-icon-btn-muted transition-colors cursor-pointer"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        {targetPeers.length > 0 && (
          <div>
            <span
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-medium max-w-full"
              style={{
                background: 'var(--accent-soft)',
                color: 'var(--accent)',
              }}
            >
              <span
                className="w-1.5 h-1.5 rounded-full shrink-0"
                style={{ background: 'var(--success)' }}
                aria-hidden="true"
              />
              <span className="truncate">{targetBadgeText}</span>
            </span>
          </div>
        )}
      </div>

      {/* Modal Form Body */}
      <form onSubmit={handleSubmit} className="flex flex-col gap-5">
        <div className="flex flex-col gap-2">
          <textarea
            ref={textareaRef}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                e.preventDefault();
                handleSubmit();
              }
            }}
            rows={4}
            maxLength={MAX_DIRECT_TEXT_LENGTH}
            placeholder={t('directText.placeholder')}
            aria-label={t('directText.sendTitle')}
            className="ab-input w-full p-3.5 text-sm leading-relaxed resize-none"
          />
          <div className="flex items-center justify-between gap-2">
            <p id={helperId} className="text-xs" style={{ color: 'var(--text-secondary)' }}>
              {helperText}
            </p>
            {text.length > MAX_DIRECT_TEXT_LENGTH - 1000 && (
              <span className="text-[11px] font-mono tabular-nums shrink-0" style={{ color: 'var(--text-tertiary)' }}>
                {text.length}/{MAX_DIRECT_TEXT_LENGTH}
              </span>
            )}
          </div>
        </div>

        {/* Modal Footer */}
        <div className="flex items-center justify-end gap-2.5 pt-1">
          <button
            type="button"
            onClick={handleClose}
            className="ab-btn ab-btn-ghost h-9 px-4 text-xs font-semibold"
          >
            {t('common.cancel')}
          </button>
          <button
            type="submit"
            disabled={!canSend}
            className="ab-btn ab-btn-accent h-9 px-5 text-xs font-semibold disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <Send className="w-3.5 h-3.5" aria-hidden="true" />
            <span>{t('common.send')}</span>
          </button>
        </div>
      </form>
    </AccessibleModal>
  );
};
