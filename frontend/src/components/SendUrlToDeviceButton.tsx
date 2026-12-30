import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { ChevronDown, Send } from 'lucide-react';
import type { ConnectedDevice } from '../hooks/useWebSocket';
import { useTranslation } from '../i18n';

export interface SendUrlToDeviceButtonProps {
  url: string;
  devices: ConnectedDevice[];
  myDeviceId?: string;
  isConnected?: boolean;
  onSendUrlToDevice?: (targetDeviceId: string, url: string, targetLabel?: string) => boolean;
  compact?: boolean;
  className?: string;
}

export const SendUrlToDeviceButton: React.FC<SendUrlToDeviceButtonProps> = ({
  url,
  devices,
  myDeviceId,
  isConnected = true,
  onSendUrlToDevice,
  compact = false,
  className = '',
}) => {
  const { t } = useTranslation();
  const [isOpen, setIsOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const pendingFocusRef = useRef<'first' | 'last'>('first');
  const menuId = useId();

  const otherDevices = useMemo(
    () => devices.filter((d) => d?.id && d.id !== myDeviceId),
    [devices, myDeviceId]
  );

  const getMenuItems = useCallback((): HTMLButtonElement[] => {
    if (!menuRef.current) return [];
    return Array.from(
      menuRef.current.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')
    );
  }, []);

  const closeMenu = useCallback((restoreFocus: boolean) => {
    if (restoreFocus) {
      triggerRef.current?.focus();
    }
    setIsOpen(false);
  }, []);

  useEffect(() => {
    if (!isOpen) return;

    const items = getMenuItems();
    if (items.length > 0) {
      const target =
        pendingFocusRef.current === 'last' ? items[items.length - 1] : items[0];
      target?.focus();
    }
    pendingFocusRef.current = 'first';

    const handlePointerDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        closeMenu(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeMenu(true);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [closeMenu, getMenuItems, isOpen]);

  const handleTriggerKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (isOpen) {
        const items = getMenuItems();
        items[0]?.focus();
      } else {
        pendingFocusRef.current = 'first';
        setIsOpen(true);
      }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (isOpen) {
        const items = getMenuItems();
        items[items.length - 1]?.focus();
      } else {
        pendingFocusRef.current = 'last';
        setIsOpen(true);
      }
    }
  };

  const handleMenuKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeMenu(true);
      return;
    }

    const items = getMenuItems();
    if (items.length === 0) return;

    const currentIndex = items.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      const nextIndex = currentIndex === -1 ? 0 : (currentIndex + 1) % items.length;
      items[nextIndex]?.focus();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      const nextIndex =
        currentIndex === -1 ? items.length - 1 : (currentIndex - 1 + items.length) % items.length;
      items[nextIndex]?.focus();
    } else if (e.key === 'Home') {
      e.preventDefault();
      items[0]?.focus();
    } else if (e.key === 'End') {
      e.preventDefault();
      items[items.length - 1]?.focus();
    }
  };

  if (!onSendUrlToDevice || !isConnected || otherDevices.length === 0) {
    return null;
  }

  const getLabel = (device: ConnectedDevice) =>
    (device.roomAlias && device.roomAlias.trim()) || device.name;

  if (otherDevices.length === 1) {
    const target = otherDevices[0];
    const targetLabel = getLabel(target);
    return (
      <button
        type="button"
        data-testid="send-url-to-device-btn"
        onClick={() => onSendUrlToDevice(target.id, url, targetLabel)}
        title={t('tools.sendToNamedDevice', { device: targetLabel })}
        className={
          className ||
          (compact
            ? 'apple-press ab-target-min px-2.5 py-1 rounded text-[11px] font-semibold bg-black/15 dark:bg-white/15 inline-flex items-center gap-1'
            : 'ab-btn ab-btn-ghost h-8 px-3 text-xs')
        }
      >
        <Send className={compact ? 'w-3 h-3 shrink-0' : 'w-3.5 h-3.5 shrink-0'} aria-hidden="true" />
        <span className="truncate max-w-[140px]">
          {t('tools.sendToDevice')}
        </span>
      </button>
    );
  }

  return (
    <div ref={containerRef} className="relative inline-flex">
      <button
        ref={triggerRef}
        type="button"
        data-testid="send-url-to-device-btn"
        aria-haspopup="menu"
        aria-expanded={isOpen}
        aria-controls={isOpen ? menuId : undefined}
        onClick={() => {
          if (!isOpen) {
            pendingFocusRef.current = 'first';
          }
          setIsOpen((prev) => !prev);
        }}
        onKeyDown={handleTriggerKeyDown}
        className={
          className ||
          (compact
            ? 'apple-press ab-target-min px-2.5 py-1 rounded text-[11px] font-semibold bg-black/15 dark:bg-white/15 inline-flex items-center gap-1'
            : 'ab-btn ab-btn-ghost h-8 px-3 text-xs')
        }
      >
        <Send className={compact ? 'w-3 h-3 shrink-0' : 'w-3.5 h-3.5 shrink-0'} aria-hidden="true" />
        <span>{t('tools.sendToDevice')}</span>
        <ChevronDown className="w-3 h-3 shrink-0 opacity-75" aria-hidden="true" />
      </button>

      {isOpen && (
        <div
          ref={menuRef}
          id={menuId}
          role="menu"
          aria-label={t('tools.sendUrlSelectDevice')}
          data-testid="send-url-device-menu"
          onKeyDown={handleMenuKeyDown}
          className="absolute end-0 top-full mt-1.5 z-40 min-w-[180px] max-w-[240px] rounded-xl p-1 shadow-lg"
          style={{
            background: 'var(--surface)',
            border: '1px solid var(--border)',
          }}
        >
          {otherDevices.map((device) => {
            const label = getLabel(device);
            return (
              <button
                key={device.id}
                type="button"
                role="menuitem"
                data-testid={`send-url-target-${device.id}`}
                onClick={() => {
                  onSendUrlToDevice(device.id, url, label);
                  closeMenu(true);
                }}
                className="w-full text-start px-2.5 py-2 rounded-lg text-xs flex items-center justify-between gap-2 transition-colors hover:bg-black/5 dark:hover:bg-white/10"
                style={{ color: 'var(--text-primary)' }}
              >
                <span className="truncate font-medium">{label}</span>
                <span
                  className="text-[10px] font-mono shrink-0"
                  style={{ color: 'var(--text-tertiary)' }}
                >
                  {device.os}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
};

export default SendUrlToDeviceButton;
