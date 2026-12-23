import React, { useId, useRef, useState } from 'react';
import { FileText, X } from 'lucide-react';
import { AccessibleModal } from './AccessibleModal';
import { getUtf8ByteLength } from '../utils/clipboard';
import { formatByteCount } from '../utils/formatDuration';
import { useTranslation } from '../i18n';

export interface TextSnippetDraft {
  editingItemId?: string;
  initialText: string;
  initialFilename: string;
}

export interface TextSnippetModalProps {
  isOpen: boolean;
  draft: TextSnippetDraft | null;
  onClose: () => void;
  onSubmit: (payload: { text: string; filename: string; editingItemId?: string }) => void;
}

export const TextSnippetModal: React.FC<TextSnippetModalProps> = ({
  isOpen,
  draft,
  onClose,
  onSubmit,
}) => {
  const { t } = useTranslation();
  const titleId = useId();
  const filenameId = useId();
  const contentId = useId();
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const [prevDraft, setPrevDraft] = useState<TextSnippetDraft | null>(draft);
  const [text, setText] = useState(draft?.initialText ?? '');
  const [filename, setFilename] = useState(draft?.initialFilename ?? '');

  if (draft !== prevDraft) {
    setPrevDraft(draft);
    if (draft) {
      setText(draft.initialText);
      setFilename(draft.initialFilename);
    }
  }

  const isEditing = Boolean(draft?.editingItemId);
  const byteLength = getUtf8ByteLength(text);
  const canSubmit = text.trim().length > 0;

  const handleFormSubmit = (e: React.SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!canSubmit) return;
    onSubmit({
      text,
      filename,
      editingItemId: draft?.editingItemId,
    });
  };

  return (
    <AccessibleModal
      isOpen={isOpen}
      onClose={onClose}
      role="dialog"
      ariaLabelledBy={titleId}
      initialFocusRef={textareaRef}
      className="w-full max-w-lg overflow-hidden"
    >
      <div
        className="flex items-start justify-between gap-3 px-5 py-4"
        style={{ borderBottom: '1px solid var(--border)' }}
      >
        <div className="flex items-start gap-2.5 min-w-0">
          <div
            className="w-9 h-9 rounded-xl flex items-center justify-center shrink-0 mt-0.5"
            style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
          >
            <FileText className="w-4 h-4" aria-hidden="true" />
          </div>
          <div className="min-w-0">
            <h2
              id={titleId}
              className="font-display text-base font-bold tracking-tight"
              style={{ color: 'var(--text-primary)' }}
            >
              {isEditing ? t('stagingQueue.textModalEditTitle') : t('stagingQueue.textModalTitle')}
            </h2>
            <p className="text-xs mt-0.5" style={{ color: 'var(--text-secondary)' }}>
              {t('stagingQueue.textModalSubtitle')}
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label={t('common.close')}
          className="apple-press inline-flex items-center justify-center w-8 h-8 rounded-lg ab-icon-btn-muted shrink-0"
        >
          <X className="w-4 h-4" aria-hidden="true" />
        </button>
      </div>

      <form onSubmit={handleFormSubmit} className="p-5 space-y-4">
        <div className="space-y-1.5">
          <label
            htmlFor={filenameId}
            className="block text-xs font-medium"
            style={{ color: 'var(--text-secondary)' }}
          >
            {t('stagingQueue.textFilenameLabel')}
          </label>
          <input
            id={filenameId}
            type="text"
            value={filename}
            onChange={(e) => setFilename(e.target.value)}
            placeholder={t('stagingQueue.textFilenamePlaceholder')}
            className="ab-input h-9 text-xs sm:text-sm font-mono w-full"
            data-testid="text-snippet-filename-input"
          />
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <label
              htmlFor={contentId}
              className="block text-xs font-medium"
              style={{ color: 'var(--text-secondary)' }}
            >
              {t('stagingQueue.textContentLabel')}
            </label>
            <span
              className="text-[11px] font-mono tabular-nums"
              style={{ color: 'var(--text-tertiary)' }}
              data-testid="text-snippet-byte-count"
            >
              {formatByteCount(byteLength)}
            </span>
          </div>
          <textarea
            id={contentId}
            ref={textareaRef}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && canSubmit) {
                e.preventDefault();
                onSubmit({
                  text,
                  filename,
                  editingItemId: draft?.editingItemId,
                });
              }
            }}
            rows={6}
            placeholder={t('stagingQueue.textContentPlaceholder')}
            className="ab-input p-3 text-xs sm:text-sm font-mono resize-y min-h-[132px] w-full"
            data-testid="text-snippet-textarea"
          />
        </div>

        <div className="flex items-center justify-between gap-2 pt-1">
          <span className="text-xs hidden sm:inline" style={{ color: 'var(--text-tertiary)' }}>
            ⌘ / Ctrl + Enter
          </span>
          <div className="flex items-center gap-2 ms-auto">
            <button
              type="button"
              onClick={onClose}
              className="ab-btn ab-btn-ghost h-9 px-3.5 text-xs"
            >
              {t('common.cancel')}
            </button>
            <button
              type="submit"
              disabled={!canSubmit}
              className="ab-btn ab-btn-primary h-9 px-4 text-xs"
              data-testid="text-snippet-submit-btn"
            >
              <FileText className="w-3.5 h-3.5" aria-hidden="true" />
              <span>
                {isEditing ? t('stagingQueue.saveTextButton') : t('stagingQueue.stageTextButton')}
              </span>
            </button>
          </div>
        </div>
      </form>
    </AccessibleModal>
  );
};
