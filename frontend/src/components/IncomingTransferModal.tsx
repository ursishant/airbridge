import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { AccessibleModal } from './AccessibleModal';
import { formatByteCount } from '../utils/formatDuration';
import type { TransferOffer } from '../hooks/useWebSocket';

interface IncomingTransferModalProps {
  offer: TransferOffer | null;
  isAlreadyTrusted: boolean;
  onAccept: (offerId: string, acceptedIndices: number[], trustSender: boolean) => Promise<void>;
  onDecline: (offerId: string) => Promise<void>;
}

export const IncomingTransferModal: React.FC<IncomingTransferModalProps> = ({
  offer,
  isAlreadyTrusted,
  onAccept,
  onDecline,
}) => {
  const [selectedIndices, setSelectedIndices] = useState<Set<number>>(new Set());
  const [trustSender, setTrustSender] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const acceptBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!offer) return;
    setSelectedIndices(new Set(offer.files.map((f) => f.index)));
    setTrustSender(isAlreadyTrusted);
    setIsSubmitting(false);
  }, [offer?.offerId, isAlreadyTrusted]);

  const totalBytes = useMemo(() => {
    if (!offer) return 0;
    if (Number.isFinite(offer.totalSize) && offer.totalSize >= 0) return offer.totalSize;
    return offer.files.reduce((sum, f) => sum + (Number(f.size) || 0), 0);
  }, [offer]);

  const selectedCount = selectedIndices.size;

  const toggleIndex = (index: number) => {
    setSelectedIndices((prev) => {
      const next = new Set(prev);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  };

  const handleAccept = async () => {
    if (!offer || selectedCount === 0 || isSubmitting) return;
    setIsSubmitting(true);
    try {
      const ordered = offer.files
        .map((f) => f.index)
        .filter((idx) => selectedIndices.has(idx));
      await onAccept(offer.offerId, ordered, trustSender);
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleDecline = async () => {
    if (!offer || isSubmitting) return;
    setIsSubmitting(true);
    try {
      await onDecline(offer.offerId);
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <AccessibleModal
      isOpen={Boolean(offer)}
      onClose={handleDecline}
      ariaLabelledBy="incoming-transfer-title"
      initialFocusRef={acceptBtnRef}
      backdropClassName="!bg-black/65 !backdrop-blur-sm"
      className="max-w-[440px] !rounded-2xl overflow-hidden !shadow-[0_24px_60px_rgba(0,0,0,0.65)]"
    >
      {offer && (
        <div
          className="flex flex-col"
          style={{ background: 'var(--surface)', color: 'var(--text-primary)' }}
          data-testid="incoming-transfer-modal"
        >
          {/* Modal Header */}
          <div
            className="px-6 pt-6 pb-4 border-b"
            style={{ borderColor: 'var(--border)' }}
          >
            <h2
              id="incoming-transfer-title"
              className="text-base font-semibold tracking-tight"
              style={{ color: 'var(--text-primary)' }}
            >
              Incoming Transfer
            </h2>
            <p className="text-xs mt-1" style={{ color: 'var(--text-secondary)' }}>
              From {offer.senderName} ·{' '}
              <span
                className="font-mono tabular-nums"
                style={{ color: 'var(--text-primary)' }}
              >
                {offer.files.length} {offer.files.length === 1 ? 'file' : 'files'} · {formatByteCount(totalBytes)}
              </span>
            </p>
          </div>

          {/* File Checklist */}
          <div
            className="px-6 py-4 flex flex-col gap-2 max-h-[42vh] overflow-y-auto"
            id="transfer-file-list"
          >
            {offer.files.map((file) => {
              const checked = selectedIndices.has(file.index);
              const displayName = file.relativePath && file.relativePath !== file.name
                ? file.relativePath
                : file.name;
              return (
                <label
                  key={file.index}
                  className="flex items-center justify-between gap-3 p-3 rounded-xl border cursor-pointer transition-colors"
                  style={{
                    background: 'var(--surface-alt)',
                    borderColor: checked ? 'var(--border-hover)' : 'var(--border)',
                  }}
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggleIndex(file.index)}
                      disabled={isSubmitting}
                      className="w-4 h-4 rounded border cursor-pointer accent-zinc-900 dark:accent-white shrink-0"
                    />
                    <span
                      className="text-xs font-medium truncate transition-opacity"
                      style={{
                        color: checked ? 'var(--text-primary)' : 'var(--text-secondary)',
                        opacity: checked ? 1 : 0.72,
                      }}
                      title={displayName}
                    >
                      {displayName}
                    </span>
                  </div>
                  <span
                    className="font-mono text-[11px] tabular-nums shrink-0"
                    style={{ color: checked ? 'var(--text-secondary)' : 'var(--text-tertiary)' }}
                  >
                    {formatByteCount(file.size)}
                  </span>
                </label>
              );
            })}
          </div>

          {/* Trust Device Option */}
          {offer.senderId && (
            <div className="px-6 pb-5">
              <label
                className="flex items-center gap-2.5 text-xs cursor-pointer select-none"
                style={{ color: 'var(--text-secondary)' }}
              >
                <input
                  type="checkbox"
                  checked={trustSender}
                  onChange={(e) => setTrustSender(e.target.checked)}
                  disabled={isSubmitting}
                  className="w-3.5 h-3.5 rounded border cursor-pointer accent-zinc-900 dark:accent-white shrink-0"
                />
                <span>Trust {offer.senderName} for future drops</span>
              </label>
            </div>
          )}

          {/* Modal Footer */}
          <div
            className="px-6 py-4 border-t flex items-center justify-between gap-3"
            style={{
              background: 'var(--surface-alt)',
              borderColor: 'var(--border)',
            }}
          >
            <button
              type="button"
              onClick={handleDecline}
              disabled={isSubmitting}
              className="px-4 py-2 rounded-xl text-xs font-medium transition-colors hover:opacity-90 disabled:opacity-50"
              style={{ color: 'var(--text-secondary)' }}
            >
              Decline
            </button>
            <button
              ref={acceptBtnRef}
              type="button"
              onClick={handleAccept}
              disabled={selectedCount === 0 || isSubmitting}
              className="ab-btn ab-btn-primary !h-9 px-4 !rounded-xl text-xs font-semibold shadow-sm disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {isSubmitting ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                  <span>Sending...</span>
                </>
              ) : (
                <span>Accept Selected ({selectedCount})</span>
              )}
            </button>
          </div>
        </div>
      )}
    </AccessibleModal>
  );
};
