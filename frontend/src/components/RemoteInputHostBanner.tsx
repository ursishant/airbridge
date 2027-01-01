import React, { useCallback, useEffect, useState } from 'react';
import type { RoomSettings } from '../hooks/useWebSocket';
import {
  getRemoteInputRevokeShortcutLabel,
  isRemoteInputRevokeShortcut,
  type RemoteInputActivity,
} from '../utils/remoteInput';
import { getAsyncActionControlState } from '../utils/aria';
import { LiveStatusRegion } from './LiveStatusRegion';
import { useTranslation } from '../i18n';

interface RemoteInputHostBannerProps {
  activity: RemoteInputActivity | null;
  onUpdateRoomSettings: (settings: Partial<RoomSettings>) => Promise<boolean>;
  globalRevokeHotkeyActive?: boolean;
  isMac?: boolean;
}

/**
 * Persistent active-session indicator on the host desktop whenever a peer is
 * sending remote input, plus a conflict-free emergency revoke hotkey
 * (Ctrl+Alt+Shift+R or Cmd+Option+Shift+R) and one-click Disable button.
 */
export const RemoteInputHostBanner: React.FC<RemoteInputHostBannerProps> = ({
  activity,
  onUpdateRoomSettings,
  globalRevokeHotkeyActive = false,
  isMac = false,
}) => {
  const { t } = useTranslation();
  const [disabling, setDisabling] = useState(false);
  const [expiredAt, setExpiredAt] = useState<number | null>(null);
  const disableRemoteInput = useCallback(
    () => onUpdateRoomSettings({ allowRemoteInput: false }),
    [onUpdateRoomSettings]
  );

  useEffect(() => {
    if (!activity?.active) return;
    const ts = activity.timestamp;
    const timer = window.setTimeout(() => setExpiredAt(ts), 5000);
    return () => window.clearTimeout(timer);
  }, [activity?.active, activity?.timestamp]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (isRemoteInputRevokeShortcut(e, isMac)) {
        e.preventDefault();
        void disableRemoteInput();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [disableRemoteInput, isMac]);

  const isActive = Boolean(activity?.active && expiredAt !== activity.timestamp);
  const disableControlState = getAsyncActionControlState(false, disabling);
  const peerName = activity?.deviceName?.trim() || t('tools.inputUnknownPeer');
  const shortcutLabel = getRemoteInputRevokeShortcutLabel(isMac);
  const shortcutHint = globalRevokeHotkeyActive
    ? t('tools.inputHostBannerShortcutGlobal', { shortcut: shortcutLabel })
    : t('tools.inputHostBannerShortcut', { shortcut: shortcutLabel });

  const handleDisable = async () => {
    if (!disableControlState.isInteractive) return;
    setDisabling(true);
    try {
      await disableRemoteInput();
    } finally {
      setDisabling(false);
    }
  };

  return (
    <LiveStatusRegion
      politeness="polite"
      active={isActive}
      data-testid="remote-input-host-banner"
      className="fixed bottom-4 end-4 z-50 max-w-md rounded-2xl px-4 py-3 shadow-xl flex items-center gap-3"
      style={{
        background: 'var(--surface)',
        border: '1px solid var(--accent)',
      }}
    >
      {isActive && (
        <>
          <span
            className="w-2.5 h-2.5 rounded-full bg-emerald-500 animate-pulse shrink-0"
            aria-hidden="true"
          />
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth={2}
            strokeLinecap="round"
            strokeLinejoin="round"
            className="w-4 h-4 shrink-0"
            style={{ color: 'var(--accent)' }}
            aria-hidden="true"
          >
            <path d="m4 4 7.07 17 2.51-7.39L21 11.07z" />
          </svg>
          <div className="min-w-0 flex-1">
            <p
              className="text-xs font-semibold truncate"
              style={{ color: 'var(--text-primary)' }}
            >
              {t('tools.inputHostBannerActive', { name: peerName })}
            </p>
            <p
              className="text-[11px] leading-snug"
              style={{ color: 'var(--text-tertiary)' }}
            >
              {shortcutHint}
            </p>
          </div>
          <button
            type="button"
            disabled={disableControlState.disabled}
            aria-disabled={disableControlState['aria-disabled']}
            aria-busy={disableControlState['aria-busy']}
            onClick={() => {
              if (disableControlState.isInteractive) {
                void handleDisable();
              }
            }}
            data-testid="remote-input-emergency-disable"
            className={`ab-btn ab-btn-danger h-8 px-3 text-xs shrink-0 gap-1.5 ${
              disableControlState.isBusyOnly ? 'opacity-70 cursor-wait' : ''
            }`}
          >
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth={2}
              strokeLinecap="round"
              strokeLinejoin="round"
              className="w-3.5 h-3.5"
              aria-hidden="true"
            >
              <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10ZM2 2l20 20" />
            </svg>
            <span>{t('tools.inputHostBannerDisable')}</span>
          </button>
        </>
      )}
    </LiveStatusRegion>
  );
};

export default RemoteInputHostBanner;
