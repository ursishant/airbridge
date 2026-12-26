import React, { useState } from 'react';
import { Download, MoreVertical } from 'lucide-react';
import { useMenuButton } from '../hooks/useMenuButton';
import { useTranslation } from '../i18n';

export interface EncryptedFileOverflowMenuProps {
  fileName: string;
  disabled?: boolean;
  onDownloadEncrypted: () => void;
  closeSignal?: number;
}

export const EncryptedFileOverflowMenu: React.FC<EncryptedFileOverflowMenuProps> = ({
  fileName,
  disabled = false,
  onDownloadEncrypted,
  closeSignal = 0,
}) => {
  const { t } = useTranslation();
  const [openedAtSignal, setOpenedAtSignal] = useState<number | null>(null);
  const isOpen = openedAtSignal !== null && openedAtSignal === closeSignal;

  const { close, getTriggerProps, getMenuProps } = useMenuButton({
    isOpen,
    onOpenChange: (nextOpen) => {
      setOpenedAtSignal(nextOpen ? closeSignal : null);
    },
    includeAriaDisabled: true,
    closeOnTab: true,
    closeOnBlur: true,
  });

  const handleDownloadClick = () => {
    if (disabled) return;
    close({ restoreFocus: true });
    onDownloadEncrypted();
  };

  const triggerProps = getTriggerProps();
  const menuProps = getMenuProps();

  return (
    <div className="relative">
      <button
        {...triggerProps}
        className="apple-press w-8 h-8 rounded-lg flex items-center justify-center transition-colors"
        style={{ color: 'var(--text-secondary)' }}
        title={t('encryptedMenu.moreActions')}
        aria-label={`${t('encryptedMenu.moreActions')}: ${fileName}`}
      >
        <MoreVertical className="w-4 h-4" />
      </button>
      {isOpen && (
        <div
          {...menuProps}
          className="absolute end-0 mt-1 w-48 rounded-xl shadow-lg py-1 z-30"
          style={{
            background: 'var(--surface)',
            border: '1px solid var(--border)',
          }}
        >
          <button
            type="button"
            role="menuitem"
            tabIndex={-1}
            aria-disabled={disabled || undefined}
            onClick={handleDownloadClick}
            className="w-full text-start px-3 py-2 text-xs flex items-center gap-2 transition-colors hover:bg-black/[0.04] dark:hover:bg-white/[0.06] aria-disabled:opacity-50 aria-disabled:cursor-not-allowed"
            style={{ color: 'var(--text-primary)' }}
          >
            <Download className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--text-secondary)' }} />
            <span>{t('encryptedMenu.downloadRaw')}</span>
          </button>
        </div>
      )}
    </div>
  );
};
