import React from 'react';
import { Check, Loader2, X } from 'lucide-react';

export interface VaultInlineRenameFormProps {
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  onCancel: () => void;
  isRenaming: boolean;
  inputRef: React.RefObject<HTMLInputElement | null>;
  itemLabel: string;
  testIdPrefix: string;
  variant?: 'default' | 'compact';
  parentPrefix?: string;
}

export const VaultInlineRenameForm: React.FC<VaultInlineRenameFormProps> = ({
  value,
  onChange,
  onSubmit,
  onCancel,
  isRenaming,
  inputRef,
  itemLabel,
  testIdPrefix,
  variant = 'default',
  parentPrefix,
}) => {
  const isCompact = variant === 'compact';
  const iconClass = isCompact ? 'w-3 h-3' : 'w-3.5 h-3.5';
  const surfaceBg = isCompact ? 'var(--surface)' : 'var(--surface-alt)';

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit();
      }}
      className={isCompact ? 'flex items-center gap-1 min-w-0' : 'flex items-center gap-1.5 min-w-0'}
    >
      {parentPrefix && (
        <span className="text-xs font-mono shrink-0" style={{ color: 'var(--text-tertiary)' }}>
          {parentPrefix}
        </span>
      )}
      <input
        ref={inputRef}
        type="text"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            onCancel();
          }
        }}
        disabled={isRenaming}
        aria-label={`Rename ${itemLabel}`}
        data-testid={`${testIdPrefix}-input`}
        className={
          isCompact
            ? 'h-7 px-2 rounded-md text-xs font-medium outline-none w-full min-w-0'
            : 'h-8 px-2.5 rounded-lg text-xs sm:text-sm font-medium outline-none w-full max-w-md'
        }
        style={{
          background: surfaceBg,
          color: 'var(--text-primary)',
          border: '1.5px solid var(--accent)',
          boxShadow: isCompact ? '0 0 0 2px var(--accent-soft)' : '0 0 0 3px var(--accent-soft)',
        }}
      />
      <button
        type="submit"
        disabled={isRenaming}
        data-testid={`${testIdPrefix}-save`}
        className={
          isCompact
            ? 'w-7 h-7 rounded-md flex items-center justify-center shrink-0 transition-opacity disabled:opacity-50'
            : 'w-7 h-7 rounded-lg flex items-center justify-center shrink-0 transition-opacity disabled:opacity-50'
        }
        style={{ background: 'var(--accent)', color: '#ffffff' }}
        title="Save name"
        aria-label="Save name"
      >
        {isRenaming ? <Loader2 className={`${iconClass} animate-spin`} /> : <Check className={iconClass} />}
      </button>
      <button
        type="button"
        onClick={onCancel}
        disabled={isRenaming}
        data-testid={`${testIdPrefix}-cancel`}
        className={
          isCompact
            ? 'w-7 h-7 rounded-md flex items-center justify-center shrink-0 transition-colors'
            : 'w-7 h-7 rounded-lg flex items-center justify-center shrink-0 transition-colors'
        }
        style={{
          background: surfaceBg,
          border: '1px solid var(--border)',
          color: 'var(--text-secondary)',
        }}
        title="Cancel rename"
        aria-label="Cancel rename"
      >
        <X className={iconClass} />
      </button>
    </form>
  );
};
