import React, { useState } from 'react';
import { Download, MoreVertical } from 'lucide-react';
import { useTranslation } from '../i18n';
import { MenuButton } from './MenuButton';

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

  return (
    <MenuButton
      isOpen={isOpen}
      onOpenChange={(nextOpen) => setOpenedAtSignal(nextOpen ? closeSignal : null)}
      includeAriaDisabled
      dismissOnTab
      dismissOnFocusOut
      containerClassName="relative"
      triggerContent={<MoreVertical className="w-4 h-4" />}
      triggerClassName="apple-press w-8 h-8 rounded-lg flex items-center justify-center transition-colors"
      triggerStyle={{ color: 'var(--text-secondary)' }}
      triggerTitle={t('encryptedMenu.moreActions')}
      triggerAriaLabel={`${t('encryptedMenu.moreActions')}: ${fileName}`}
      menuClassName="absolute end-0 mt-1 w-48 rounded-xl shadow-lg py-1 z-30"
      menuStyle={{
        background: 'var(--surface)',
        border: '1px solid var(--border)',
      }}
    >
      {({ close }) => (
        <button
          type="button"
          role="menuitem"
          tabIndex={-1}
          aria-disabled={disabled || undefined}
          onClick={() => {
            if (disabled) return;
            close({ restoreFocus: true });
            onDownloadEncrypted();
          }}
          className="w-full text-start px-3 py-2 text-xs flex items-center gap-2 transition-colors hover:bg-black/[0.04] dark:hover:bg-white/[0.06] aria-disabled:opacity-50 aria-disabled:cursor-not-allowed"
          style={{ color: 'var(--text-primary)' }}
        >
          <Download className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--text-secondary)' }} />
          <span>{t('encryptedMenu.downloadRaw')}</span>
        </button>
      )}
    </MenuButton>
  );
};
