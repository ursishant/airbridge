import React, { useId, useRef, useState } from 'react';
import {
  AlertTriangle,
  Lock,
  Maximize2,
  Send,
} from 'lucide-react';
import type { RoomSettings } from '../hooks/useWebSocket';
import { useTabList } from '../hooks/useTabList';
import { getAsyncActionControlState } from '../utils/aria';
import type { RemoteInputCapability } from '../utils/serverCapabilities';
import {
  splitKeyboardTextChunks,
  type KeyboardModifier,
  type PresenterAction,
  type RemoteInputMode,
  type SpecialKey,
} from '../utils/remoteInput';
import { INTERACTIVE_FOCUS_RING_CLASS, SwitchTrack } from './InteractiveSurface';
import { AccessiblePointerPad } from './AccessiblePointerPad';
import { RemoteInputDialog } from './RemoteInputDialog';
import { useTranslation } from '../i18n';

const Glyph: React.FC<{ d: string; className?: string; style?: React.CSSProperties }> = ({ d, className, style }) => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" className={className} style={style} aria-hidden="true">
    <path d={d} />
  </svg>
);
const MousePointer2: React.FC<{ className?: string; style?: React.CSSProperties }> = (p) => <Glyph {...p} d="m4 4 7.07 17 2.51-7.39L21 11.07z" />;
const Keyboard: React.FC<{ className?: string; style?: React.CSSProperties }> = (p) => <Glyph {...p} d="M3 6h18a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2Zm4 4h.01M11 10h.01M15 10h.01M19 10h.01M7 14h10" />;
const Presentation: React.FC<{ className?: string; style?: React.CSSProperties }> = (p) => <Glyph {...p} d="M2 3h20M4 3v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V3M12 16v5m-4 0 4-3 4 3" />;
const Minimize2: React.FC<{ className?: string; style?: React.CSSProperties }> = (p) => <Glyph {...p} d="M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7" />;
const ChevronLeft: React.FC<{ className?: string; style?: React.CSSProperties }> = (p) => <Glyph {...p} d="m15 18-6-6 6-6" />;
const ChevronRight: React.FC<{ className?: string; style?: React.CSSProperties }> = (p) => <Glyph {...p} d="m9 18 6-6-6-6" />;
const Play: React.FC<{ className?: string; style?: React.CSSProperties }> = (p) => <Glyph {...p} d="m6 4 14 8-14 8z" />;
const Square: React.FC<{ className?: string; style?: React.CSSProperties }> = (p) => <Glyph {...p} d="M5 5h14v14H5z" />;
const SquareSlash: React.FC<{ className?: string; style?: React.CSSProperties }> = (p) => <Glyph {...p} d="M4 4h16v16H4zM9 15l6-6" />;
const ArrowUp: React.FC<{ className?: string; style?: React.CSSProperties }> = (p) => <Glyph {...p} d="M12 19V5m-7 7 7-7 7 7" />;
const ArrowDown: React.FC<{ className?: string; style?: React.CSSProperties }> = (p) => <Glyph {...p} d="M12 5v14m7-7-7 7-7-7" />;
const ArrowLeft: React.FC<{ className?: string; style?: React.CSSProperties }> = (p) => <Glyph {...p} d="M19 12H5m7 7-7-7 7-7" />;
const ArrowRight: React.FC<{ className?: string; style?: React.CSSProperties }> = (p) => <Glyph {...p} d="M5 12h14m-7-7 7 7-7 7" />;
const CornerDownLeft: React.FC<{ className?: string; style?: React.CSSProperties }> = (p) => <Glyph {...p} d="m9 10-5 5 5 5M20 4v7a4 4 0 0 1-4 4H4" />;
const Delete: React.FC<{ className?: string; style?: React.CSSProperties }> = (p) => <Glyph {...p} d="M10 5a2 2 0 0 0-1.34.52l-5.8 5.29a2 2 0 0 0 0 2.96l5.8 5.29A2 2 0 0 0 10 19h10a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2Zm2 4 6 6m0-6-6 6" />;

const REMOTE_INPUT_MODES: readonly RemoteInputMode[] = [
  'touchpad',
  'keyboard',
  'presenter',
];

interface RemoteInputCardProps {
  isConnected: boolean;
  isHost: boolean;
  hostLabel: string;
  allowRemoteInput: boolean;
  canUpdateRoomSettings: boolean;
  capabilities: RemoteInputCapability | null;
  onSendRemoteInput?: (payload: Record<string, unknown>) => boolean;
  onUpdateRoomSettings?: (updates: Partial<RoomSettings>) => Promise<boolean>;
}

interface RemoteInputControlsProps {
  mode: RemoteInputMode;
  onModeChange: (next: RemoteInputMode) => void;
  expanded: boolean;
  isConnected: boolean;
  allowRemoteInput: boolean;
  canPointer: boolean;
  canKeyboard: boolean;
  canPresenter: boolean;
  platform?: string;
  typedText: string;
  onTypedTextChange: (next: string) => void;
  activeModifiers: KeyboardModifier[];
  onToggleModifier: (mod: KeyboardModifier) => void;
  onKeyboardSubmit: (e: React.SubmitEvent<HTMLFormElement>) => void;
  onSpecialKey: (key: SpecialKey) => void;
  onPresenter: (action: PresenterAction) => void;
  onSendRemoteInput?: (payload: Record<string, unknown>) => boolean;
}

const RemoteInputControls: React.FC<RemoteInputControlsProps> = ({
  mode,
  onModeChange,
  expanded,
  isConnected,
  allowRemoteInput,
  canPointer,
  canKeyboard,
  canPresenter,
  platform,
  typedText,
  onTypedTextChange,
  activeModifiers,
  onToggleModifier,
  onKeyboardSubmit,
  onSpecialKey,
  onPresenter,
  onSendRemoteInput,
}) => {
  const { t } = useTranslation();
  const keyboardInputId = useId();
  const { getTabListProps, getTabProps, getTabPanelProps } =
    useTabList<RemoteInputMode>({
      tabs: REMOTE_INPUT_MODES,
      activeTab: mode,
      onChange: onModeChange,
      labelKey: 'tools.inputModeTabsAria',
    });

  const pointerDisabled = !isConnected || !allowRemoteInput || !canPointer;

  return (
    <div className="space-y-4">
      <div
        {...getTabListProps()}
        className={`${
          expanded ? 'inline-grid grid-cols-3' : 'grid grid-cols-3'
        } gap-1 p-1 rounded-xl`}
        style={{
          background: 'var(--surface-alt)',
          border: '1px solid var(--border)',
        }}
      >
        <button
          {...getTabProps('touchpad')}
          data-testid="remote-input-tab-touchpad"
          className={`h-8 px-3 rounded-lg text-xs font-medium flex items-center justify-center gap-1.5 transition-colors ${INTERACTIVE_FOCUS_RING_CLASS} ${
            mode === 'touchpad'
              ? 'bg-[var(--accent)] text-[var(--accent-on)] shadow-sm'
              : 'hover:bg-[var(--surface)]'
          }`}
          style={mode === 'touchpad' ? undefined : { color: 'var(--text-secondary)' }}
        >
          <MousePointer2 className="w-3.5 h-3.5 shrink-0" />
          <span className="truncate">{t('tools.inputModeTouchpad')}</span>
        </button>
        <button
          {...getTabProps('keyboard')}
          data-testid="remote-input-tab-keyboard"
          className={`h-8 px-3 rounded-lg text-xs font-medium flex items-center justify-center gap-1.5 transition-colors ${INTERACTIVE_FOCUS_RING_CLASS} ${
            mode === 'keyboard'
              ? 'bg-[var(--accent)] text-[var(--accent-on)] shadow-sm'
              : 'hover:bg-[var(--surface)]'
          }`}
          style={mode === 'keyboard' ? undefined : { color: 'var(--text-secondary)' }}
        >
          <Keyboard className="w-3.5 h-3.5 shrink-0" />
          <span className="truncate">{t('tools.inputModeKeyboard')}</span>
        </button>
        <button
          {...getTabProps('presenter')}
          data-testid="remote-input-tab-presenter"
          className={`h-8 px-3 rounded-lg text-xs font-medium flex items-center justify-center gap-1.5 transition-colors ${INTERACTIVE_FOCUS_RING_CLASS} ${
            mode === 'presenter'
              ? 'bg-[var(--accent)] text-[var(--accent-on)] shadow-sm'
              : 'hover:bg-[var(--surface)]'
          }`}
          style={mode === 'presenter' ? undefined : { color: 'var(--text-secondary)' }}
        >
          <Presentation className="w-3.5 h-3.5 shrink-0" />
          <span className="truncate">{t('tools.inputModePresenter')}</span>
        </button>
      </div>

      {mode === 'touchpad' && (
        <div {...getTabPanelProps('touchpad')} data-testid="remote-input-touchpad-panel">
          <AccessiblePointerPad
            variant="touchpad"
            expanded={expanded}
            disabled={pointerDisabled}
            onSendRemoteInput={onSendRemoteInput}
          />
        </div>
      )}

      {mode === 'keyboard' && (
        <div
          {...getTabPanelProps('keyboard')}
          className="space-y-3"
          data-testid="remote-input-keyboard-panel"
        >
          <form onSubmit={onKeyboardSubmit} className="flex gap-2">
            <label htmlFor={keyboardInputId} className="sr-only">
              {t('tools.inputKeyboardPlaceholder')}
            </label>
            <input
              id={keyboardInputId}
              type="text"
              value={typedText}
              onChange={(e) => onTypedTextChange(e.target.value)}
              disabled={!isConnected || !canKeyboard}
              autoComplete="off"
              placeholder={t('tools.inputKeyboardPlaceholder')}
              data-testid="remote-input-keyboard-input"
              className="ab-input flex-1 h-10 px-3.5 text-sm disabled:opacity-50"
            />
            <button
              type="submit"
              disabled={!isConnected || !canKeyboard || !typedText}
              data-testid="remote-input-keyboard-send"
              aria-label={t('chat.send')}
              className="ab-btn ab-btn-primary h-10 px-4 text-xs shrink-0"
            >
              <Send className="w-3.5 h-3.5" aria-hidden="true" />
              <span>{t('chat.send')}</span>
            </button>
          </form>

          <div className="flex flex-wrap items-center gap-1.5">
            {(['ctrl', 'alt', 'shift', 'meta'] as const).map((mod) => {
              const active = activeModifiers.includes(mod);
              const metaLabel =
                platform === 'darwin'
                  ? t('tools.inputKeyCmd')
                  : platform === 'win32'
                  ? t('tools.inputKeyWin')
                  : t('tools.inputKeySuper');
              const label =
                mod === 'ctrl'
                  ? t('tools.inputKeyCtrl')
                  : mod === 'alt'
                  ? t('tools.inputKeyAlt')
                  : mod === 'shift'
                  ? t('tools.inputKeyShift')
                  : metaLabel;
              return (
                <button
                  key={mod}
                  type="button"
                  disabled={!isConnected || !canKeyboard}
                  aria-pressed={active}
                  data-testid={`remote-input-mod-${mod}`}
                  onClick={() => onToggleModifier(mod)}
                  className={`h-8 px-2.5 rounded-lg text-xs font-mono border transition-colors disabled:opacity-50 disabled:pointer-events-none ${INTERACTIVE_FOCUS_RING_CLASS} ${
                    active
                      ? 'bg-[var(--accent)] text-[var(--accent-on)] border-transparent'
                      : 'ab-btn-ghost'
                  }`}
                >
                  {label}
                </button>
              );
            })}
            <span
              className="w-px h-5 mx-1"
              style={{ background: 'var(--border)' }}
              aria-hidden="true"
            />
            <button
              type="button"
              disabled={!isConnected || !canKeyboard}
              data-testid="remote-input-key-esc"
              onClick={() => onSpecialKey('escape')}
              className="ab-btn ab-btn-ghost h-8 px-2.5 text-xs font-mono"
            >
              {t('tools.inputKeyEsc')}
            </button>
            <button
              type="button"
              disabled={!isConnected || !canKeyboard}
              onClick={() => onSpecialKey('tab')}
              className="ab-btn ab-btn-ghost h-8 px-2.5 text-xs font-mono"
            >
              {t('tools.inputKeyTab')}
            </button>
            <button
              type="button"
              disabled={!isConnected || !canKeyboard}
              onClick={() => onSpecialKey('backspace')}
              aria-label={t('tools.inputKeyBackspace')}
              className="ab-btn ab-btn-ghost h-8 px-2.5 text-xs"
            >
              <Delete className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              disabled={!isConnected || !canKeyboard}
              onClick={() => onSpecialKey('enter')}
              aria-label={t('tools.inputKeyEnter')}
              className="ab-btn ab-btn-ghost h-8 px-2.5 text-xs"
            >
              <CornerDownLeft className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="flex items-center justify-center gap-1.5">
            <button
              type="button"
              disabled={!isConnected || !canKeyboard}
              onClick={() => onSpecialKey('left')}
              aria-label={t('tools.inputKeyLeft')}
              className="ab-btn ab-btn-ghost h-9 w-9 p-0 justify-center"
            >
              <ArrowLeft className="w-4 h-4" />
            </button>
            <button
              type="button"
              disabled={!isConnected || !canKeyboard}
              onClick={() => onSpecialKey('up')}
              aria-label={t('tools.inputKeyUp')}
              className="ab-btn ab-btn-ghost h-9 w-9 p-0 justify-center"
            >
              <ArrowUp className="w-4 h-4" />
            </button>
            <button
              type="button"
              disabled={!isConnected || !canKeyboard}
              onClick={() => onSpecialKey('down')}
              aria-label={t('tools.inputKeyDown')}
              className="ab-btn ab-btn-ghost h-9 w-9 p-0 justify-center"
            >
              <ArrowDown className="w-4 h-4" />
            </button>
            <button
              type="button"
              disabled={!isConnected || !canKeyboard}
              onClick={() => onSpecialKey('right')}
              aria-label={t('tools.inputKeyRight')}
              className="ab-btn ab-btn-ghost h-9 w-9 p-0 justify-center"
            >
              <ArrowRight className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}

      {mode === 'presenter' && (
        <div
          {...getTabPanelProps('presenter')}
          className="space-y-3"
          data-testid="remote-input-presenter-panel"
        >
          <div className="grid grid-cols-2 gap-2.5">
            <button
              type="button"
              disabled={!isConnected || !canPresenter}
              onClick={() => onPresenter('previous')}
              data-testid="remote-input-presenter-prev"
              className="ab-btn ab-btn-ghost h-14 text-sm font-semibold justify-center gap-2"
            >
              <ChevronLeft className="w-5 h-5" />
              <span>{t('common.previous')}</span>
            </button>
            <button
              type="button"
              disabled={!isConnected || !canPresenter}
              onClick={() => onPresenter('next')}
              data-testid="remote-input-presenter-next"
              className="ab-btn ab-btn-primary h-14 text-sm font-semibold justify-center gap-2"
            >
              <span>{t('common.next')}</span>
              <ChevronRight className="w-5 h-5" />
            </button>
          </div>

          <div className="grid grid-cols-3 gap-2">
            <button
              type="button"
              disabled={!isConnected || !canPresenter}
              onClick={() => onPresenter('start')}
              data-testid="remote-input-presenter-start"
              className="ab-btn ab-btn-ghost h-9 text-xs justify-center gap-1.5"
            >
              <Play className="w-3.5 h-3.5" />
              <span>{t('tools.inputPresenterStart')}</span>
            </button>
            <button
              type="button"
              disabled={!isConnected || !canPresenter}
              onClick={() => onPresenter('blank')}
              data-testid="remote-input-presenter-blank"
              className="ab-btn ab-btn-ghost h-9 text-xs justify-center gap-1.5"
            >
              <SquareSlash className="w-3.5 h-3.5" />
              <span>{t('tools.inputPresenterBlank')}</span>
            </button>
            <button
              type="button"
              disabled={!isConnected || !canPresenter}
              onClick={() => onPresenter('stop')}
              data-testid="remote-input-presenter-stop"
              className="ab-btn ab-btn-ghost h-9 text-xs justify-center gap-1.5"
            >
              <Square className="w-3.5 h-3.5" />
              <span>{t('tools.inputPresenterStop')}</span>
            </button>
          </div>

          {canPointer && (
            <AccessiblePointerPad
              variant="presenter"
              expanded={expanded}
              disabled={pointerDisabled}
              onSendRemoteInput={onSendRemoteInput}
            />
          )}
        </div>
      )}
    </div>
  );
};

export const RemoteInputCard: React.FC<RemoteInputCardProps> = ({
  isConnected,
  isHost,
  hostLabel,
  allowRemoteInput,
  canUpdateRoomSettings,
  capabilities,
  onSendRemoteInput,
  onUpdateRoomSettings,
}) => {
  const { t } = useTranslation();
  const baseId = useId();
  const cardTitleId = `${baseId}-title`;
  const cardDescId = `${baseId}-desc`;
  const hostToggleStateId = `${baseId}-state`;
  const expandButtonRef = useRef<HTMLButtonElement | null>(null);
  const [mode, setMode] = useState<RemoteInputMode>('touchpad');
  const [isExpanded, setIsExpanded] = useState(false);
  const [togglingSetting, setTogglingSetting] = useState(false);
  const [typedText, setTypedText] = useState('');
  const [activeModifiers, setActiveModifiers] = useState<KeyboardModifier[]>([]);

  const hostToggleControlState = getAsyncActionControlState(
    !isHost || !canUpdateRoomSettings || !onUpdateRoomSettings,
    togglingSetting
  );

  const sendKeyboard = (payload: {
    text?: string;
    key?: SpecialKey;
    modifiers?: KeyboardModifier[];
  }) => {
    onSendRemoteInput?.({
      type: 'input_keyboard',
      ...(payload.text !== undefined ? { text: payload.text } : {}),
      ...(payload.key !== undefined ? { key: payload.key } : {}),
      ...(payload.modifiers && payload.modifiers.length > 0
        ? { modifiers: payload.modifiers }
        : {}),
    });
  };

  const sendPresenter = (action: PresenterAction) => {
    onSendRemoteInput?.({ type: 'presenter_command', action });
  };

  const permissionRequired = Boolean(capabilities?.permissionRequired);
  const canPointer = capabilities ? capabilities.pointer : true;
  const canKeyboard = capabilities ? capabilities.keyboard : true;
  const canPresenter = capabilities ? capabilities.presenter : true;
  const canUseKeyboard = isConnected && canKeyboard;
  const [prevCanUseKeyboard, setPrevCanUseKeyboard] = useState(canUseKeyboard);
  if (canUseKeyboard !== prevCanUseKeyboard) {
    setPrevCanUseKeyboard(canUseKeyboard);
    if (!canUseKeyboard) {
      setActiveModifiers([]);
    }
  }
  const noneAvailable =
    Boolean(capabilities) &&
    !permissionRequired &&
    !canPointer &&
    !canKeyboard &&
    !canPresenter;
  const effectiveExpanded =
    isExpanded && allowRemoteInput && !permissionRequired && !noneAvailable;

  const handleToggleHostOptIn = async () => {
    if (!hostToggleControlState.isInteractive || !onUpdateRoomSettings) return;
    setTogglingSetting(true);
    try {
      await onUpdateRoomSettings({
        allowRemoteInput: !allowRemoteInput,
      });
    } finally {
      setTogglingSetting(false);
    }
  };

  const toggleModifier = (mod: KeyboardModifier) => {
    if (!isConnected || !canKeyboard) return;
    setActiveModifiers((prev) =>
      prev.includes(mod) ? prev.filter((item) => item !== mod) : [...prev, mod]
    );
  };

  const handleKeyboardSubmit = (e: React.SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!isConnected || !allowRemoteInput || !canKeyboard || !typedText) return;
    const chunks = splitKeyboardTextChunks(typedText);
    for (const chunk of chunks) {
      sendKeyboard({
        text: chunk,
        modifiers: activeModifiers.length > 0 ? activeModifiers : undefined,
      });
    }
    setTypedText('');
    if (activeModifiers.length > 0) {
      setActiveModifiers([]);
    }
  };

  const handleSpecialKey = (key: SpecialKey) => {
    if (!isConnected || !allowRemoteInput || !canKeyboard) return;
    sendKeyboard({
      key,
      modifiers: activeModifiers.length > 0 ? activeModifiers : undefined,
    });
    if (activeModifiers.length > 0) {
      setActiveModifiers([]);
    }
  };

  const handleCloseExpanded = () => {
    setActiveModifiers([]);
    setIsExpanded(false);
    onSendRemoteInput?.({ type: 'input_session_end' });
  };

  const sharedControlsProps = {
    mode,
    onModeChange: setMode,
    isConnected,
    allowRemoteInput,
    canPointer,
    canKeyboard,
    canPresenter,
    platform: capabilities?.platform,
    typedText,
    onTypedTextChange: setTypedText,
    activeModifiers,
    onToggleModifier: toggleModifier,
    onKeyboardSubmit: handleKeyboardSubmit,
    onSpecialKey: handleSpecialKey,
    onPresenter: sendPresenter,
    onSendRemoteInput,
  };

  return (
    <div
      className="p-4 space-y-3"
      style={{ borderColor: 'var(--border)' }}
      data-testid="remote-input-card"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <MousePointer2
            className="w-5 h-5 shrink-0"
            style={{
              color:
                isConnected && allowRemoteInput
                  ? 'var(--accent)'
                  : 'var(--text-tertiary)',
            }}
          />
          <div className="min-w-0">
            <p
              id={cardTitleId}
              className="font-display text-sm font-semibold"
              style={{ color: 'var(--text-primary)' }}
            >
              {t('tools.inputTitle')}
            </p>
            <p
              id={cardDescId}
              className="text-xs truncate"
              style={{ color: 'var(--text-tertiary)' }}
            >
              {t('tools.inputDesc', { host: hostLabel })}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {allowRemoteInput && !permissionRequired && !noneAvailable && (
            <button
              ref={expandButtonRef}
              type="button"
              onClick={() => {
                if (effectiveExpanded) {
                  handleCloseExpanded();
                } else {
                  setIsExpanded(true);
                }
              }}
              aria-label={
                effectiveExpanded
                  ? t('tools.inputCollapsePanel')
                  : t('tools.inputExpandPanel')
              }
              title={
                effectiveExpanded
                  ? t('tools.inputCollapsePanel')
                  : t('tools.inputExpandPanel')
              }
              data-testid="remote-input-expand-btn"
              className="ab-btn ab-btn-ghost h-9 w-9 p-0 justify-center"
            >
              {effectiveExpanded ? (
                <Minimize2 className="w-4 h-4" />
              ) : (
                <Maximize2 className="w-4 h-4" aria-hidden="true" />
              )}
            </button>
          )}

          {isHost && canUpdateRoomSettings && onUpdateRoomSettings && (
            <button
              type="button"
              role="switch"
              aria-checked={allowRemoteInput}
              aria-labelledby={`${hostToggleStateId} ${cardTitleId}`}
              aria-describedby={cardDescId}
              data-testid="remote-input-host-toggle"
              disabled={hostToggleControlState.disabled}
              aria-disabled={hostToggleControlState['aria-disabled']}
              aria-busy={hostToggleControlState['aria-busy']}
              onClick={() => {
                if (hostToggleControlState.isInteractive) {
                  void handleToggleHostOptIn();
                }
              }}
              className={`ab-btn ab-btn-ghost h-9 px-3 text-xs shrink-0 gap-2 ${
                hostToggleControlState.isBusyOnly
                  ? 'opacity-70 cursor-wait'
                  : hostToggleControlState.isInteractive
                  ? 'cursor-pointer'
                  : 'opacity-50 cursor-not-allowed'
              }`}
            >
              <span id={hostToggleStateId}>
                {allowRemoteInput ? t('common.enabled') : t('common.disabled')}
              </span>
              <SwitchTrack checked={allowRemoteInput} />
            </button>
          )}
        </div>
      </div>

      {!allowRemoteInput ? (
        <div
          className="rounded-xl px-3.5 py-3 flex items-center gap-2.5 text-xs"
          style={{
            background: 'var(--surface-alt)',
            border: '1px solid var(--border)',
            color: 'var(--text-secondary)',
          }}
          data-testid="remote-input-disabled-notice"
        >
          <Lock
            className="w-4 h-4 shrink-0"
            style={{ color: 'var(--text-tertiary)' }}
            aria-hidden="true"
          />
          <span>
            {isHost
              ? t('tools.inputDisabledHostHint')
              : t('tools.inputDisabledPeerNotice', { host: hostLabel })}
          </span>
        </div>
      ) : permissionRequired ? (
        <div
          className="rounded-xl px-3.5 py-3 flex items-start gap-2.5 text-xs"
          style={{
            background: 'color-mix(in srgb, var(--warning) 10%, var(--surface-alt))',
            border: '1px solid color-mix(in srgb, var(--warning) 35%, var(--border))',
            color: 'var(--text-primary)',
          }}
          data-testid="remote-input-permission-notice"
        >
          <AlertTriangle
            className="w-4 h-4 shrink-0 mt-0.5"
            style={{ color: 'var(--warning)' }}
            aria-hidden="true"
          />
          <div className="space-y-1">
            <p className="font-semibold">{t('tools.inputPermissionTitle')}</p>
            <p style={{ color: 'var(--text-secondary)' }}>
              {capabilities?.platform === 'darwin'
                ? t('tools.inputPermissionMacGuidance')
                : t('tools.inputPermissionLinuxGuidance')}
            </p>
          </div>
        </div>
      ) : noneAvailable ? (
        <div
          className="rounded-xl px-3.5 py-3 text-xs"
          style={{
            background: 'var(--surface-alt)',
            border: '1px solid var(--border)',
            color: 'var(--text-secondary)',
          }}
          data-testid="remote-input-unavailable-notice"
        >
          {t('tools.inputToolsUnavailable')}
        </div>
      ) : (
        <RemoteInputControls {...sharedControlsProps} expanded={false} />
      )}

      <RemoteInputDialog
        isOpen={effectiveExpanded}
        onClose={handleCloseExpanded}
        title={t('tools.inputTitle')}
        description={t('tools.inputDesc', { host: hostLabel })}
        fallbackReturnFocusTarget={() => expandButtonRef.current}
      >
        <RemoteInputControls {...sharedControlsProps} expanded={true} />
      </RemoteInputDialog>
    </div>
  );
};
