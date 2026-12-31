import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  ChevronLeft,
  ChevronRight,
  EyeOff,
  Lock,
  Monitor,
  Play,
  X,
} from 'lucide-react';
import type { RoomSettings } from '../hooks/useWebSocket';
import {
  normalizeRemoteInputState,
  resolveRemoteInputErrorTranslationKey,
  type PresenterAction,
  type RemoteInputState,
  type RemoteKeyId,
} from '../utils/remoteInput';
import { useTranslation } from '../i18n';

export interface RemotePresenterCardProps {
  isConnected: boolean;
  isHost: boolean;
  hostLabel: string;
  allowRemoteInput: boolean;
  canUpdateRoomSettings: boolean;
  inputState?: RemoteInputState | null;
  lastErrorReason?: string | null;
  onSendRemoteInput?: (frame: Record<string, unknown>, notifyIfOffline?: boolean) => boolean;
  onRequestInputState?: () => void;
  onSendPresenterCommand?: (action: PresenterAction) => boolean;
  onSendRemoteKeyAction?: (key: RemoteKeyId) => boolean;
  onUpdateRoomSettings?: (updates: Partial<RoomSettings>) => Promise<boolean>;
  showToast?: (msg: string, type?: 'info' | 'success' | 'error' | 'warning') => void;
}

export const RemotePresenterCard: React.FC<RemotePresenterCardProps> = ({
  isConnected,
  isHost,
  hostLabel,
  allowRemoteInput,
  canUpdateRoomSettings,
  inputState: controlledInputState = null,
  lastErrorReason: controlledErrorReason = null,
  onSendRemoteInput,
  onRequestInputState,
  onSendPresenterCommand,
  onSendRemoteKeyAction,
  onUpdateRoomSettings,
  showToast,
}) => {
  const { t } = useTranslation();
  const [togglingSetting, setTogglingSetting] = useState(false);
  const [localInputState, setLocalInputState] = useState<RemoteInputState | null>(null);
  const [localErrorReason, setLocalErrorReason] = useState<string | null>(null);

  const inputState = controlledInputState ?? localInputState;
  const lastErrorReason = controlledErrorReason ?? (allowRemoteInput ? localErrorReason : null);

  useEffect(() => {
    const handleRemoteInputEvent = (ev: Event) => {
      const data = (ev as CustomEvent<Record<string, unknown>>).detail;
      if (!data || typeof data !== 'object') return;
      if (data.type === 'remote_input_state_update') {
        const normalized = normalizeRemoteInputState(data.payload ?? data);
        if (normalized) {
          setLocalInputState(normalized);
        }
      } else if (data.type === 'remote_input_ack') {
        setLocalErrorReason(null);
      } else if (data.type === 'remote_input_error') {
        const errKey = resolveRemoteInputErrorTranslationKey(data);
        showToast?.(t(errKey), 'error');
        const reason = typeof data.reason === 'string' ? data.reason.trim().toLowerCase() : null;
        setLocalErrorReason(reason);
        if (
          reason === 'disabled_by_host' ||
          (data.code === 'PERMISSION_DENIED' && reason !== 'accessibility_permission_required')
        ) {
          setLocalInputState((prev) => (prev ? { ...prev, enabled: false } : prev));
        }
      }
    };
    window.addEventListener('airbridge_remote_input', handleRemoteInputEvent);
    return () => {
      window.removeEventListener('airbridge_remote_input', handleRemoteInputEvent);
    };
  }, [showToast, t]);

  const dispatchFrame = (frame: Record<string, unknown>, notifyIfOffline = true): boolean => {
    if (onSendRemoteInput) return onSendRemoteInput(frame, notifyIfOffline);
    if (!isConnected) return false;
    window.dispatchEvent(
      new CustomEvent('airbridge_remote_input_send', {
        detail: { frame, notifyIfOffline },
      })
    );
    return true;
  };

  useEffect(() => {
    if (!isConnected || !allowRemoteInput) return;
    if (onRequestInputState) {
      onRequestInputState();
    } else if (onSendRemoteInput) {
      onSendRemoteInput({ type: 'remote_input_state_request' }, false);
    } else {
      window.dispatchEvent(
        new CustomEvent('airbridge_remote_input_send', {
          detail: { frame: { type: 'remote_input_state_request' }, notifyIfOffline: false },
        })
      );
    }
  }, [isConnected, allowRemoteInput, onRequestInputState, onSendRemoteInput]);

  const sendPresenter = (action: PresenterAction) => {
    if (onSendPresenterCommand) return onSendPresenterCommand(action);
    return dispatchFrame({ type: 'presenter_command', action });
  };

  const sendKey = (key: RemoteKeyId) => {
    if (onSendRemoteKeyAction) return onSendRemoteKeyAction(key);
    return dispatchFrame({ type: 'remote_key_action', key });
  };

  const handleToggleHostOptIn = async () => {
    if (!onUpdateRoomSettings || !canUpdateRoomSettings || togglingSetting) return;
    setTogglingSetting(true);
    try {
      await onUpdateRoomSettings({
        allowRemoteInput: !allowRemoteInput,
      });
    } finally {
      setTogglingSetting(false);
    }
  };

  const hasCapabilities = Boolean(inputState?.capabilities);
  const canControlPresenter = hasCapabilities
    ? Boolean(inputState?.capabilities.presenter)
    : true;
  const canControlKeyboard = hasCapabilities
    ? Boolean(inputState?.capabilities.keyboard)
    : true;
  const inputUnavailable =
    hasCapabilities && !canControlPresenter && !canControlKeyboard;
  const showAccessibilityNotice =
    allowRemoteInput && lastErrorReason === 'accessibility_permission_required';

  const presenterDisabled = !isConnected || !canControlPresenter;
  const keyboardDisabled = !isConnected || !canControlKeyboard;

  return (
    <div
      className="p-4 space-y-3"
      style={{ borderColor: 'var(--border)' }}
      data-testid="remote-presenter-card"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <Monitor
            className="w-5 h-5 shrink-0"
            style={{
              color:
                isConnected && allowRemoteInput
                  ? 'var(--accent)'
                  : 'var(--text-tertiary)',
            }}
            aria-hidden="true"
          />
          <div className="min-w-0">
            <p
              className="font-display text-sm font-semibold"
              style={{ color: 'var(--text-primary)' }}
            >
              {t('tools.presenterTitle')}
            </p>
            <p className="text-xs truncate" style={{ color: 'var(--text-tertiary)' }}>
              {t('tools.presenterDesc', { host: hostLabel })}
            </p>
          </div>
        </div>

        {isHost && canUpdateRoomSettings && onUpdateRoomSettings && (
          <button
            type="button"
            role="switch"
            aria-checked={allowRemoteInput}
            aria-label={t('tools.presenterHostToggleAria')}
            data-testid="remote-presenter-host-toggle"
            disabled={togglingSetting}
            onClick={() => void handleToggleHostOptIn()}
            className="ab-btn ab-btn-ghost h-9 px-3 text-xs shrink-0 gap-2"
          >
            <span>
              {allowRemoteInput ? t('common.enabled') : t('common.disabled')}
            </span>
            <span
              aria-hidden="true"
              className={`w-7 h-4 rounded-full p-0.5 flex items-center transition-colors duration-150 ${
                allowRemoteInput ? 'bg-emerald-500' : 'bg-zinc-500/70'
              }`}
            >
              <span
                className={`w-3 h-3 rounded-full bg-white shadow-sm transition-transform duration-150 ${
                  allowRemoteInput ? 'translate-x-3' : 'translate-x-0'
                }`}
              />
            </span>
          </button>
        )}
      </div>

      {!allowRemoteInput ? (
        <div
          className="rounded-xl px-3.5 py-3 flex items-center gap-2.5 text-xs"
          style={{
            background: 'var(--surface-alt)',
            border: '1px solid var(--border)',
            color: 'var(--text-secondary)',
          }}
          data-testid="remote-presenter-disabled-notice"
        >
          <Lock
            className="w-4 h-4 shrink-0"
            style={{ color: 'var(--text-tertiary)' }}
            aria-hidden="true"
          />
          <span>
            {isHost
              ? t('tools.presenterDisabledHostHint')
              : t('tools.presenterDisabledPeerNotice', { host: hostLabel })}
          </span>
        </div>
      ) : inputUnavailable ? (
        <div
          className="rounded-xl px-3.5 py-3 text-xs"
          style={{
            background: 'var(--surface-alt)',
            border: '1px solid var(--border)',
            color: 'var(--text-secondary)',
          }}
          data-testid="remote-presenter-unavailable-notice"
        >
          {t('tools.presenterToolsUnavailable')}
        </div>
      ) : (
        <div className="space-y-3">
          {showAccessibilityNotice && (
            <div
              role="alert"
              className="rounded-xl px-3.5 py-3 flex items-start gap-2.5 text-xs"
              style={{
                background: 'color-mix(in srgb, var(--warning) 12%, transparent)',
                border: '1px solid color-mix(in srgb, var(--warning) 35%, transparent)',
                color: 'var(--text-primary)',
              }}
              data-testid="remote-presenter-accessibility-notice"
            >
              <AlertTriangle
                className="w-4 h-4 shrink-0 mt-0.5"
                style={{ color: 'var(--warning)' }}
                aria-hidden="true"
              />
              <span>{t('tools.presenterAccessibilityNotice')}</span>
            </div>
          )}

          {canControlPresenter && (
            <div
              className="rounded-xl p-3 space-y-2.5"
              style={{
                background: 'var(--surface-alt)',
                border: '1px solid var(--border)',
              }}
              data-testid="remote-presenter-slides-section"
            >
              <p
                className="text-[11px] font-semibold uppercase tracking-wider"
                style={{ color: 'var(--text-tertiary)' }}
              >
                {t('tools.presenterSlidesLabel')}
              </p>

              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => sendPresenter('prev_slide')}
                  disabled={presenterDisabled}
                  data-testid="remote-presenter-prev"
                  className="ab-btn ab-btn-ghost min-h-[48px] px-3 text-sm justify-center gap-1.5"
                >
                  <ChevronLeft className="w-4 h-4 shrink-0" aria-hidden="true" />
                  <span>{t('tools.presenterPrevSlide')}</span>
                </button>
                <button
                  type="button"
                  onClick={() => sendPresenter('next_slide')}
                  disabled={presenterDisabled}
                  data-testid="remote-presenter-next"
                  className="ab-btn ab-btn-primary min-h-[48px] px-3 text-sm justify-center gap-1.5"
                >
                  <span>{t('tools.presenterNextSlide')}</span>
                  <ChevronRight className="w-4 h-4 shrink-0" aria-hidden="true" />
                </button>
              </div>

              <div className="grid grid-cols-3 gap-2">
                <button
                  type="button"
                  onClick={() => sendPresenter('start_presentation')}
                  disabled={presenterDisabled}
                  data-testid="remote-presenter-start"
                  className="ab-btn ab-btn-ghost min-h-[40px] px-2.5 text-xs justify-center gap-1.5"
                >
                  <Play className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                  <span>{t('tools.presenterStart')}</span>
                </button>
                <button
                  type="button"
                  onClick={() => sendPresenter('exit_presentation')}
                  disabled={presenterDisabled}
                  data-testid="remote-presenter-exit"
                  className="ab-btn ab-btn-ghost min-h-[40px] px-2.5 text-xs justify-center gap-1.5"
                >
                  <X className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                  <span>{t('tools.presenterExit')}</span>
                </button>
                <button
                  type="button"
                  onClick={() => sendPresenter('blank_screen')}
                  disabled={presenterDisabled}
                  data-testid="remote-presenter-blank"
                  className="ab-btn ab-btn-ghost min-h-[40px] px-2.5 text-xs justify-center gap-1.5"
                >
                  <EyeOff className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                  <span>{t('tools.presenterBlankScreen')}</span>
                </button>
              </div>
            </div>
          )}

          {canControlKeyboard && (
            <div
              className="rounded-xl p-3 space-y-2.5"
              style={{
                background: 'var(--surface-alt)',
                border: '1px solid var(--border)',
              }}
              data-testid="remote-presenter-keys-section"
            >
              <p
                className="text-[11px] font-semibold uppercase tracking-wider"
                style={{ color: 'var(--text-tertiary)' }}
              >
                {t('tools.presenterKeysLabel')}
              </p>

              <div className="grid grid-cols-5 gap-1.5">
                <button
                  type="button"
                  onClick={() => sendKey('escape')}
                  disabled={keyboardDisabled}
                  data-testid="remote-key-escape"
                  className="ab-btn ab-btn-ghost min-h-[40px] px-2 text-xs justify-center font-mono"
                >
                  {t('tools.keyEscape')}
                </button>
                <button
                  type="button"
                  onClick={() => sendKey('tab')}
                  disabled={keyboardDisabled}
                  data-testid="remote-key-tab"
                  className="ab-btn ab-btn-ghost min-h-[40px] px-2 text-xs justify-center font-mono"
                >
                  {t('tools.keyTab')}
                </button>
                <button
                  type="button"
                  onClick={() => sendKey('space')}
                  disabled={keyboardDisabled}
                  data-testid="remote-key-space"
                  className="ab-btn ab-btn-ghost min-h-[40px] px-2 text-xs justify-center font-mono"
                >
                  {t('tools.keySpace')}
                </button>
                <button
                  type="button"
                  onClick={() => sendKey('enter')}
                  disabled={keyboardDisabled}
                  aria-label={t('tools.keyEnter')}
                  title={t('tools.keyEnter')}
                  data-testid="remote-key-enter"
                  className="ab-btn ab-btn-ghost min-h-[40px] px-2 text-xs justify-center gap-1 font-mono"
                >
                  <span aria-hidden="true">&#8629;</span>
                  <span className="hidden sm:inline">{t('tools.keyEnter')}</span>
                </button>
                <button
                  type="button"
                  onClick={() => sendKey('backspace')}
                  disabled={keyboardDisabled}
                  aria-label={t('tools.keyBackspace')}
                  title={t('tools.keyBackspace')}
                  data-testid="remote-key-backspace"
                  className="ab-btn ab-btn-ghost min-h-[40px] px-2 text-xs justify-center gap-1 font-mono"
                >
                  <span aria-hidden="true">&#9003;</span>
                  <span className="hidden sm:inline">{t('tools.keyBackspace')}</span>
                </button>
              </div>

              <div className="grid grid-cols-4 gap-1.5">
                <button
                  type="button"
                  onClick={() => sendKey('left')}
                  disabled={keyboardDisabled}
                  aria-label={t('tools.keyLeft')}
                  title={t('tools.keyLeft')}
                  data-testid="remote-key-left"
                  className="ab-btn ab-btn-ghost min-h-[40px] px-2 text-sm justify-center font-mono"
                >
                  <span aria-hidden="true">&#8592;</span>
                </button>
                <button
                  type="button"
                  onClick={() => sendKey('up')}
                  disabled={keyboardDisabled}
                  aria-label={t('tools.keyUp')}
                  title={t('tools.keyUp')}
                  data-testid="remote-key-up"
                  className="ab-btn ab-btn-ghost min-h-[40px] px-2 text-sm justify-center font-mono"
                >
                  <span aria-hidden="true">&#8593;</span>
                </button>
                <button
                  type="button"
                  onClick={() => sendKey('down')}
                  disabled={keyboardDisabled}
                  aria-label={t('tools.keyDown')}
                  title={t('tools.keyDown')}
                  data-testid="remote-key-down"
                  className="ab-btn ab-btn-ghost min-h-[40px] px-2 text-sm justify-center font-mono"
                >
                  <span aria-hidden="true">&#8595;</span>
                </button>
                <button
                  type="button"
                  onClick={() => sendKey('right')}
                  disabled={keyboardDisabled}
                  aria-label={t('tools.keyRight')}
                  title={t('tools.keyRight')}
                  data-testid="remote-key-right"
                  className="ab-btn ab-btn-ghost min-h-[40px] px-2 text-sm justify-center font-mono"
                >
                  <span aria-hidden="true">&#8594;</span>
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
