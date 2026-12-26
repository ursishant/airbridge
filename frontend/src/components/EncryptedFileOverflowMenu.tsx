import React, { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Download, MoreVertical } from 'lucide-react';
import { useMenuButton } from '../hooks/useMenuButton';
import { useTranslation } from '../i18n';

export interface EncryptedFileOverflowMenuProps {
  fileName: string;
  disabled?: boolean;
  onDownloadEncrypted: () => void;
  closeSignal?: number;
}

const MENU_WIDTH_PX = 192;
const MENU_ESTIMATED_HEIGHT_PX = 44;
const VIEWPORT_PADDING_PX = 8;

interface MenuPosition {
  top: number;
  left: number;
}

function computeMenuPosition(triggerRect: DOMRect, menuHeight: number): MenuPosition {
  const isRtl = typeof document !== 'undefined' && document.documentElement.dir === 'rtl';
  const viewportWidth = typeof window !== 'undefined' ? window.innerWidth : 1024;
  const viewportHeight = typeof window !== 'undefined' ? window.innerHeight : 768;

  const rawLeft = isRtl ? triggerRect.left : triggerRect.right - MENU_WIDTH_PX;
  const left = Math.max(
    VIEWPORT_PADDING_PX,
    Math.min(rawLeft, viewportWidth - MENU_WIDTH_PX - VIEWPORT_PADDING_PX)
  );

  const belowTop = triggerRect.bottom + 4;
  const fitsBelow = belowTop + menuHeight <= viewportHeight - VIEWPORT_PADDING_PX;
  const top = fitsBelow
    ? belowTop
    : Math.max(VIEWPORT_PADDING_PX, triggerRect.top - menuHeight - 4);

  return { top, left };
}

export const EncryptedFileOverflowMenu: React.FC<EncryptedFileOverflowMenuProps> = ({
  fileName,
  disabled = false,
  onDownloadEncrypted,
  closeSignal = 0,
}) => {
  const { t } = useTranslation();
  const [openedAtSignal, setOpenedAtSignal] = useState<number | null>(null);
  const [menuPosition, setMenuPosition] = useState<MenuPosition | null>(null);
  const triggerElRef = useRef<HTMLButtonElement | null>(null);
  const menuElRef = useRef<HTMLDivElement | null>(null);
  const isOpen = openedAtSignal !== null && openedAtSignal === closeSignal;

  const updateMenuPosition = useCallback(() => {
    const triggerEl = triggerElRef.current;
    if (!triggerEl) return;
    const measuredHeight = menuElRef.current?.offsetHeight || MENU_ESTIMATED_HEIGHT_PX;
    const next = computeMenuPosition(triggerEl.getBoundingClientRect(), measuredHeight);
    setMenuPosition((prev) =>
      prev && prev.top === next.top && prev.left === next.left ? prev : next
    );
  }, []);

  const { close, getTriggerProps, getMenuProps } = useMenuButton({
    isOpen,
    onOpenChange: (nextOpen) => {
      if (nextOpen && triggerElRef.current) {
        setMenuPosition(
          computeMenuPosition(triggerElRef.current.getBoundingClientRect(), MENU_ESTIMATED_HEIGHT_PX)
        );
      } else if (!nextOpen) {
        setMenuPosition(null);
      }
      setOpenedAtSignal(nextOpen ? closeSignal : null);
    },
    includeAriaDisabled: true,
    closeOnTab: true,
    closeOnBlur: true,
  });

  useLayoutEffect(() => {
    if (!isOpen || typeof window === 'undefined') return;
    let rafId = requestAnimationFrame(updateMenuPosition);
    const handleReposition = () => {
      if (rafId) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(updateMenuPosition);
    };
    window.addEventListener('scroll', handleReposition, { capture: true, passive: true });
    window.addEventListener('resize', handleReposition, { passive: true });
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      window.removeEventListener('scroll', handleReposition, { capture: true });
      window.removeEventListener('resize', handleReposition);
    };
  }, [isOpen, updateMenuPosition]);

  const handleDownloadClick = () => {
    if (disabled) return;
    close({ restoreFocus: true });
    onDownloadEncrypted();
  };

  const triggerProps = getTriggerProps();
  const menuProps = getMenuProps();

  const menuContent = isOpen ? (
    <div
      {...menuProps}
      ref={(el) => {
        menuElRef.current = el;
        menuProps.ref(el);
      }}
      className="fixed w-48 rounded-xl shadow-lg py-1 z-50"
      style={{
        top: menuPosition ? `${menuPosition.top}px` : undefined,
        left: menuPosition ? `${menuPosition.left}px` : undefined,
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
  ) : null;

  return (
    <div className="relative">
      <button
        {...triggerProps}
        ref={(el) => {
          triggerElRef.current = el;
          triggerProps.ref(el);
        }}
        className="apple-press w-8 h-8 rounded-lg flex items-center justify-center transition-colors"
        style={{ color: 'var(--text-secondary)' }}
        title={t('encryptedMenu.moreActions')}
        aria-label={`${t('encryptedMenu.moreActions')}: ${fileName}`}
      >
        <MoreVertical className="w-4 h-4" />
      </button>
      {menuContent && typeof document !== 'undefined'
        ? createPortal(menuContent, document.body)
        : menuContent}
    </div>
  );
};
