import React from 'react';
import { Download, MoreVertical } from 'lucide-react';

export interface EncryptedFileOverflowMenuProps {
  itemName: string;
  isOpen: boolean;
  isDownloading: boolean;
  onToggle: () => void;
  onClose: () => void;
  onDownloadEncrypted: () => void;
  menuAttribute?: 'data-encrypted-menu' | 'data-folder-encrypted-menu';
}

export const EncryptedFileOverflowMenu: React.FC<EncryptedFileOverflowMenuProps> = ({
  itemName,
  isOpen,
  isDownloading,
  onToggle,
  onClose,
  onDownloadEncrypted,
  menuAttribute = 'data-encrypted-menu',
}) => {
  const wrapperDataAttr = { [menuAttribute]: '' };

  return (
    <div className="relative" {...wrapperDataAttr}>
      <button
        type="button"
        onClick={onToggle}
        className="apple-press w-8 h-8 rounded-lg flex items-center justify-center transition-colors"
        style={{ color: 'var(--text-secondary)' }}
        title="More options"
        aria-label={`More options for ${itemName}`}
        aria-haspopup="menu"
        aria-expanded={isOpen}
      >
        <MoreVertical className="w-4 h-4" />
      </button>
      {isOpen && (
        <div
          role="menu"
          className="absolute right-0 mt-1 w-48 rounded-xl shadow-lg py-1 z-30"
          style={{
            background: 'var(--surface)',
            border: '1px solid var(--border)',
          }}
        >
          <button
            type="button"
            role="menuitem"
            disabled={isDownloading}
            onClick={() => {
              onClose();
              onDownloadEncrypted();
            }}
            className="w-full text-left px-3 py-2 text-xs flex items-center gap-2 transition-colors hover:bg-black/[0.04] dark:hover:bg-white/[0.06] disabled:opacity-50"
            style={{ color: 'var(--text-primary)' }}
          >
            <Download className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--text-secondary)' }} />
            <span>Download encrypted file</span>
          </button>
        </div>
      )}
    </div>
  );
};
