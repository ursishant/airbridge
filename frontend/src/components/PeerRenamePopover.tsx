import React, { useState, useEffect, useRef, useId } from 'react';
import { PEER_NICKNAME_MAX_LENGTH } from '../utils/peerPreferences';

interface PeerRenamePopoverProps {
  peerId: string;
  rawName: string;
  initialNickname: string | null;
  onSave: (nickname: string) => void;
  onClose: () => void;
  compact?: boolean;
}

export const PeerRenamePopover: React.FC<PeerRenamePopoverProps> = ({
  peerId,
  rawName,
  initialNickname,
  onSave,
  onClose,
  compact = false,
}) => {
  const [draft, setDraft] = useState<string>(initialNickname ?? '');
  const containerRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const inputId = useId();
  const hasCustomNickname = Boolean(initialNickname && initialNickname.trim().length > 0);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  useEffect(() => {
    const handlePointerDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (containerRef.current && containerRef.current.contains(target)) {
        return;
      }
      if (target?.closest?.(`[data-peer-rename-trigger="${CSS.escape(peerId)}"]`)) {
        return;
      }
      onClose();
    };
    document.addEventListener('mousedown', handlePointerDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
    };
  }, [onClose, peerId]);

  const handleSubmit = (e: React.SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    e.stopPropagation();
    onSave(draft);
    onClose();
  };

  const handleReset = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    onSave('');
    onClose();
  };

  return (
    <div
      ref={containerRef}
      role="dialog"
      aria-label="Rename peer"
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          onClose();
        }
      }}
      onDragOver={(e) => e.stopPropagation()}
      onDrop={(e) => e.stopPropagation()}
      className={`mt-2 w-full rounded-xl shadow-xl z-20 ${compact ? 'p-2.5' : 'p-3.5'}`}
      style={{
        background: 'var(--surface)',
        border: '1px solid var(--border-hover)',
      }}
    >
      <form onSubmit={handleSubmit}>
        <label
          htmlFor={inputId}
          className="block text-xs font-semibold mb-1.5"
          style={{ color: 'var(--text-primary)' }}
        >
          Rename peer
        </label>
        <input
          ref={inputRef}
          id={inputId}
          type="text"
          value={draft}
          maxLength={PEER_NICKNAME_MAX_LENGTH}
          onChange={(e) => setDraft(e.target.value)}
          placeholder={rawName}
          className="ab-input h-8 text-xs px-2.5 py-1.5"
        />
        <p className="text-[11px] mt-1.5 mb-2.5 leading-snug" style={{ color: 'var(--text-secondary)' }}>
          Original name: {rawName} (saved on this device only)
        </p>
        <div className="flex items-center justify-between gap-2">
          <div>
            {hasCustomNickname && (
              <button
                type="button"
                onClick={handleReset}
                className="ab-btn ab-btn-ghost h-7 px-2.5 text-xs"
              >
                Reset
              </button>
            )}
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onClose();
              }}
              className="ab-btn ab-btn-ghost h-7 px-2.5 text-xs"
            >
              Cancel
            </button>
            <button
              type="submit"
              className="ab-btn ab-btn-primary h-7 px-3 text-xs"
            >
              Save
            </button>
          </div>
        </div>
      </form>
    </div>
  );
};
