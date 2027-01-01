import React, { useId, useState } from 'react';
import { Lock, Power, RefreshCw } from 'lucide-react';
import type { RoomSettings, ShowToastOptions } from '../hooks/useWebSocket';

const TerminalIcon: React.FC<React.SVGProps<SVGSVGElement>> = (props) => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth={2}
    strokeLinecap="round"
    strokeLinejoin="round"
    {...props}
  >
    <polyline points="4 17 10 11 4 5" />
    <line x1="12" x2="20" y1="19" y2="19" />
  </svg>
);

const Moon: React.FC<React.SVGProps<SVGSVGElement>> = (props) => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth={2}
    strokeLinecap="round"
    strokeLinejoin="round"
    {...props}
  >
    <path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" />
  </svg>
);

const MonitorOff: React.FC<React.SVGProps<SVGSVGElement>> = (props) => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth={2}
    strokeLinecap="round"
    strokeLinejoin="round"
    {...props}
  >
    <path d="M17 17H4a2 2 0 0 1-2-2V5c0-1.5 1-2 1-2" />
    <path d="M22 15V5a2 2 0 0 0-2-2H9" />
    <path d="M8 21h8" />
    <path d="M12 17v4" />
    <path d="m2 2 20 20" />
  </svg>
);
import {
  REMOTE_HOST_COMMAND_PRESET_META,
  getEnabledSupportedPresets,
  normalizeCustomHostCommands,
  normalizeRemoteHostCommandPresets,
  normalizeSupportedHostCommandPresets,
  reloadCustomHostCommands,
  triggerCustomHostCommand,
  triggerRemoteHostCommandPreset,
  type CustomHostCommand,
  type RemoteHostCommandPresetFlags,
  type RemoteHostCommandPresetId,
} from '../utils/remoteHostCommands';
import { getAsyncActionControlState } from '../utils/aria';
import { ConfirmModal } from './ConfirmModal';
import { SwitchTrack } from './InteractiveSurface';
import { useTranslation } from '../i18n';

interface RemoteHostCommandsCardProps {
  isConnected: boolean;
  isHost: boolean;
  hostLabel: string;
  allowRemoteHostCommands: boolean;
  presetFlags?: Partial<RemoteHostCommandPresetFlags> | null;
  supportedPresets?: readonly RemoteHostCommandPresetId[] | null;
  customCommands?: readonly CustomHostCommand[] | null;
  canUpdateRoomSettings: boolean;
  onUpdateRoomSettings?: (updates: Partial<RoomSettings>) => Promise<boolean>;
  showToast: (
    msg: string,
    type?: 'info' | 'success' | 'error' | 'warning',
    options?: ShowToastOptions
  ) => void;
}

export const RemoteHostCommandsCard: React.FC<RemoteHostCommandsCardProps> = ({
  isConnected,
  isHost,
  hostLabel,
  allowRemoteHostCommands,
  presetFlags,
  supportedPresets,
  customCommands,
  canUpdateRoomSettings,
  onUpdateRoomSettings,
  showToast,
}) => {
  const { t } = useTranslation();
  const baseId = useId();
  const cardTitleId = `${baseId}-title`;
  const cardDescId = `${baseId}-desc`;
  const hostToggleStateId = `${baseId}-state`;
  const [togglingSetting, setTogglingSetting] = useState(false);
  const [reloadingCustom, setReloadingCustom] = useState(false);
  const [reloadedCustomState, setReloadedCustomState] = useState<{
    baseProp: readonly CustomHostCommand[] | null | undefined;
    commands: CustomHostCommand[];
  } | null>(null);
  const [confirmPreset, setConfirmPreset] =
    useState<RemoteHostCommandPresetId | null>(null);
  const [runningPreset, setRunningPreset] =
    useState<RemoteHostCommandPresetId | null>(null);
  const [confirmCustom, setConfirmCustom] = useState<CustomHostCommand | null>(
    null
  );
  const [runningCustomId, setRunningCustomId] = useState<string | null>(null);

  const normalizedFlags = normalizeRemoteHostCommandPresets(presetFlags);
  const normalizedSupported = normalizeSupportedHostCommandPresets(supportedPresets);
  const supportedSet = new Set<RemoteHostCommandPresetId>(normalizedSupported);
  const enabledSupportedPresets = getEnabledSupportedPresets(
    normalizedFlags,
    normalizedSupported
  );
  const propCustomCommands = normalizeCustomHostCommands(customCommands);
  const normalizedCustomCommands =
    reloadedCustomState && reloadedCustomState.baseProp === customCommands
      ? reloadedCustomState.commands
      : propCustomCommands;

  const hostToggleControlState = getAsyncActionControlState(
    !isHost || !canUpdateRoomSettings || !onUpdateRoomSettings,
    togglingSetting
  );
  const reloadCustomControlState = getAsyncActionControlState(
    !isHost || !isConnected,
    reloadingCustom
  );

  const handleToggleMaster = async () => {
    if (!hostToggleControlState.isInteractive || !onUpdateRoomSettings) return;
    setTogglingSetting(true);
    try {
      await onUpdateRoomSettings({
        allowRemoteHostCommands: !allowRemoteHostCommands,
      });
    } finally {
      setTogglingSetting(false);
    }
  };

  const handleTogglePreset = async (
    settingKey: keyof RemoteHostCommandPresetFlags
  ) => {
    if (!onUpdateRoomSettings || !canUpdateRoomSettings || togglingSetting) return;
    setTogglingSetting(true);
    try {
      await onUpdateRoomSettings({
        remoteHostCommandPresets: {
          ...normalizedFlags,
          [settingKey]: !normalizedFlags[settingKey],
        },
      });
    } finally {
      setTogglingSetting(false);
    }
  };

  const buildActionOptions = (fallbackError: string) => ({
    fallbackError,
    forbiddenError: t('tools.hostCmdErrorForbidden'),
    networkError: t('tools.hostCmdErrorNetwork'),
    unavailableError: t('tools.hostCmdErrorUnavailable'),
  });

  const handleReloadCustomCommands = async () => {
    if (!reloadCustomControlState.isInteractive) return;
    setReloadingCustom(true);
    try {
      const result = await reloadCustomHostCommands(
        buildActionOptions(t('tools.hostCmdCustomReloadError'))
      );
      if (result.ok) {
        const reloaded = normalizeCustomHostCommands(result.data?.commands);
        setReloadedCustomState({ baseProp: customCommands, commands: reloaded });
        showToast(
          t('tools.hostCmdCustomReloadedToast', { count: reloaded.length }),
          'success'
        );
        return;
      }
      showToast(result.error || t('tools.hostCmdCustomReloadError'), 'error');
    } finally {
      setReloadingCustom(false);
    }
  };

  const getPresetLabel = (preset: RemoteHostCommandPresetId): string => {
    switch (preset) {
      case 'lock':
        return t('tools.hostCmdLockLabel');
      case 'sleep':
        return t('tools.hostCmdSleepLabel');
      case 'display_off':
        return t('tools.hostCmdDisplayOffLabel');
    }
  };

  const getPresetConfirmTitle = (preset: RemoteHostCommandPresetId): string => {
    switch (preset) {
      case 'lock':
        return t('tools.hostCmdConfirmLockTitle', { host: hostLabel });
      case 'sleep':
        return t('tools.hostCmdConfirmSleepTitle', { host: hostLabel });
      case 'display_off':
        return t('tools.hostCmdConfirmDisplayOffTitle', { host: hostLabel });
    }
  };

  const getPresetConfirmMessage = (preset: RemoteHostCommandPresetId): string => {
    switch (preset) {
      case 'lock':
        return t('tools.hostCmdConfirmLockMessage', { host: hostLabel });
      case 'sleep':
        return t('tools.hostCmdConfirmSleepMessage', { host: hostLabel });
      case 'display_off':
        return t('tools.hostCmdConfirmDisplayOffMessage', { host: hostLabel });
    }
  };

  const getPresetSuccessToast = (preset: RemoteHostCommandPresetId): string => {
    switch (preset) {
      case 'lock':
        return t('tools.hostCmdSuccessLock', { host: hostLabel });
      case 'sleep':
        return t('tools.hostCmdSuccessSleep', { host: hostLabel });
      case 'display_off':
        return t('tools.hostCmdSuccessDisplayOff', { host: hostLabel });
    }
  };

  const renderPresetIcon = (preset: RemoteHostCommandPresetId) => {
    switch (preset) {
      case 'lock':
        return <Lock className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />;
      case 'sleep':
        return <Moon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />;
      case 'display_off':
        return <MonitorOff className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />;
    }
  };

  const executePreset = async (preset: RemoteHostCommandPresetId) => {
    setRunningPreset(preset);
    try {
      const result = await triggerRemoteHostCommandPreset(
        preset,
        buildActionOptions(t('tools.hostCmdErrorGeneric'))
      );
      if (result.ok) {
        showToast(getPresetSuccessToast(preset), 'success');
        return true;
      }
      showToast(result.error || t('tools.hostCmdErrorGeneric'), 'error');
      return true;
    } finally {
      setRunningPreset(null);
    }
  };

  const executeCustomCommand = async (cmd: CustomHostCommand) => {
    setRunningCustomId(cmd.id);
    try {
      const result = await triggerCustomHostCommand(
        cmd.id,
        buildActionOptions(t('tools.hostCmdCustomErrorGeneric'))
      );
      if (result.ok && result.data) {
        const exitCode =
          typeof result.data.exitCode === 'number' ? result.data.exitCode : 0;
        if (result.data.success !== false && exitCode === 0) {
          showToast(
            t('tools.hostCmdCustomSuccessExit', { name: cmd.name, exitCode }),
            'success'
          );
        } else {
          showToast(
            t('tools.hostCmdCustomFailedExit', { name: cmd.name, exitCode }),
            'error'
          );
        }
        return true;
      }
      showToast(result.error || t('tools.hostCmdCustomErrorGeneric'), 'error');
      return true;
    } finally {
      setRunningCustomId(null);
    }
  };

  const confirmMeta = confirmPreset
    ? REMOTE_HOST_COMMAND_PRESET_META.find((item) => item.id === confirmPreset) || null
    : null;
  const isActionBusy = runningPreset !== null || runningCustomId !== null;
  const hasAnyPeerActions =
    enabledSupportedPresets.length > 0 || normalizedCustomCommands.length > 0;

  return (
    <div
      className="p-4 space-y-3"
      style={{ borderColor: 'var(--border)' }}
      data-testid="remote-host-commands-card"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <Power
            className="w-5 h-5 shrink-0"
            style={{
              color:
                isConnected && allowRemoteHostCommands
                  ? 'var(--accent)'
                  : 'var(--text-tertiary)',
            }}
            aria-hidden="true"
          />
          <div className="min-w-0">
            <p
              id={cardTitleId}
              className="font-display text-sm font-semibold"
              style={{ color: 'var(--text-primary)' }}
            >
              {t('tools.hostCmdTitle')}
            </p>
            <p
              id={cardDescId}
              className="text-xs truncate"
              style={{ color: 'var(--text-tertiary)' }}
            >
              {t('tools.hostCmdDesc', { host: hostLabel })}
            </p>
          </div>
        </div>

        {isHost && canUpdateRoomSettings && onUpdateRoomSettings && (
          <button
            type="button"
            role="switch"
            aria-checked={allowRemoteHostCommands}
            aria-labelledby={`${hostToggleStateId} ${cardTitleId}`}
            aria-describedby={cardDescId}
            data-testid="remote-host-commands-host-toggle"
            disabled={hostToggleControlState.disabled}
            aria-disabled={hostToggleControlState['aria-disabled']}
            aria-busy={hostToggleControlState['aria-busy']}
            onClick={() => {
              if (hostToggleControlState.isInteractive) {
                void handleToggleMaster();
              }
            }}
            className={`ab-btn ab-btn-ghost h-9 px-3 text-xs shrink-0 gap-2 ${
              hostToggleControlState.isInteractive
                ? 'cursor-pointer'
                : 'opacity-50 cursor-not-allowed'
            }`}
          >
            <span id={hostToggleStateId}>
              {allowRemoteHostCommands
                ? t('common.enabled')
                : t('common.disabled')}
            </span>
            <SwitchTrack checked={allowRemoteHostCommands} />
          </button>
        )}
      </div>

      {!allowRemoteHostCommands ? (
        <div
          className="rounded-xl px-3.5 py-3 flex items-center gap-2.5 text-xs"
          style={{
            background: 'var(--surface-alt)',
            border: '1px solid var(--border)',
            color: 'var(--text-secondary)',
          }}
          data-testid="remote-host-commands-disabled-notice"
        >
          <Lock
            className="w-4 h-4 shrink-0"
            style={{ color: 'var(--text-tertiary)' }}
            aria-hidden="true"
          />
          <span>
            {isHost
              ? t('tools.hostCmdDisabledHostHint')
              : t('tools.hostCmdDisabledPeerNotice', { host: hostLabel })}
          </span>
        </div>
      ) : isHost ? (
        <div className="space-y-4" data-testid="remote-host-commands-host-presets">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
            {REMOTE_HOST_COMMAND_PRESET_META.map((meta) => {
              const supported = supportedSet.has(meta.id);
              const enabled = normalizedFlags[meta.settingKey];
              const presetLabelId = `${baseId}-preset-${meta.id}-label`;
              const presetStateId = `${baseId}-preset-${meta.id}-state`;
              const presetControlState = getAsyncActionControlState(
                !supported || !canUpdateRoomSettings || !onUpdateRoomSettings,
                togglingSetting
              );
              return (
                <button
                  key={meta.id}
                  type="button"
                  role="switch"
                  aria-checked={supported && enabled}
                  aria-labelledby={`${presetLabelId} ${presetStateId}`}
                  data-testid={`remote-host-command-toggle-${meta.id}`}
                  disabled={presetControlState.disabled}
                  aria-disabled={presetControlState['aria-disabled']}
                  aria-busy={presetControlState['aria-busy']}
                  onClick={() => {
                    if (presetControlState.isInteractive) {
                      void handleTogglePreset(meta.settingKey);
                    }
                  }}
                  className={`rounded-xl px-3 py-2.5 border text-start transition-colors flex items-center justify-between gap-2 ${
                    presetControlState.isInteractive
                      ? 'cursor-pointer'
                      : 'opacity-50 cursor-not-allowed'
                  }`}
                  style={{
                    background:
                      supported && enabled
                        ? 'var(--accent-soft, rgba(16, 185, 129, 0.1))'
                        : 'var(--surface-alt)',
                    borderColor:
                      supported && enabled
                        ? 'rgba(16, 185, 129, 0.35)'
                        : 'var(--border)',
                  }}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    {renderPresetIcon(meta.id)}
                    <div className="min-w-0">
                      <span
                        id={presetLabelId}
                        className="text-xs font-semibold block truncate"
                        style={{ color: 'var(--text-primary)' }}
                      >
                        {getPresetLabel(meta.id)}
                      </span>
                      <span
                        id={presetStateId}
                        className="text-[11px] block truncate"
                        style={{ color: 'var(--text-tertiary)' }}
                      >
                        {!supported
                          ? t('tools.hostCmdPresetUnavailable')
                          : enabled
                            ? t('common.enabled')
                            : t('common.disabled')}
                      </span>
                    </div>
                  </div>
                  <SwitchTrack checked={supported && enabled} />
                </button>
              );
            })}
          </div>

          <div
            className="pt-3 border-t space-y-3"
            style={{ borderColor: 'var(--border)' }}
            data-testid="remote-host-commands-custom-host-section"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <p
                  className="text-xs font-semibold"
                  style={{ color: 'var(--text-primary)' }}
                >
                  {t('tools.hostCmdCustomReadOnlyTitle')}
                </p>
                <p
                  className="text-[11px] mt-0.5"
                  style={{ color: 'var(--text-tertiary)' }}
                  data-testid="remote-host-commands-custom-status"
                >
                  {normalizedCustomCommands.length === 0
                    ? t('tools.hostCmdCustomEmptyHint')
                    : normalizedCustomCommands.length === 1
                      ? t('tools.hostCmdCustomLoadedOne')
                      : t('tools.hostCmdCustomLoadedMany', {
                          count: normalizedCustomCommands.length,
                        })}
                </p>
              </div>
              <button
                type="button"
                data-testid="remote-host-commands-reload-btn"
                disabled={reloadCustomControlState.disabled}
                aria-disabled={reloadCustomControlState['aria-disabled']}
                aria-busy={reloadCustomControlState['aria-busy']}
                onClick={() => {
                  if (reloadCustomControlState.isInteractive) {
                    void handleReloadCustomCommands();
                  }
                }}
                className={`ab-btn ab-btn-ghost h-8 px-3 text-xs gap-1.5 shrink-0 ${
                  reloadCustomControlState.isInteractive
                    ? 'cursor-pointer'
                    : 'opacity-50 cursor-not-allowed'
                }`}
              >
                <RefreshCw
                  className={`w-3.5 h-3.5 shrink-0 ${reloadingCustom ? 'animate-spin' : ''}`}
                  aria-hidden="true"
                />
                <span>{t('tools.hostCmdCustomReloadBtn')}</span>
              </button>
            </div>

            {normalizedCustomCommands.length > 0 && (
              <div
                className="flex flex-wrap gap-2"
                data-testid="remote-host-commands-custom-host-list"
              >
                {normalizedCustomCommands.map((cmd) => (
                  <div
                    key={cmd.id}
                    data-testid={`remote-host-command-custom-item-${cmd.id}`}
                    className="inline-flex items-center gap-2 px-3 py-1.5 rounded-lg border text-xs"
                    style={{
                      background: 'var(--surface-alt)',
                      borderColor: 'var(--border)',
                      color: 'var(--text-primary)',
                    }}
                  >
                    <TerminalIcon
                      className="w-3.5 h-3.5 shrink-0"
                      style={{ color: 'var(--accent)' }}
                      aria-hidden="true"
                    />
                    <span className="font-medium">{cmd.name}</span>
                    {cmd.confirm && (
                      <Lock
                        className="w-3 h-3 shrink-0"
                        style={{ color: 'var(--text-tertiary)' }}
                        aria-label={t('tools.hostCmdCustomConfirmBadge')}
                      />
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      ) : !hasAnyPeerActions ? (
        <div
          className="rounded-xl px-3.5 py-3 text-xs"
          style={{
            background: 'var(--surface-alt)',
            border: '1px solid var(--border)',
            color: 'var(--text-secondary)',
          }}
          data-testid="remote-host-commands-none-enabled-notice"
        >
          {t('tools.hostCmdNoneEnabledPeerNotice', { host: hostLabel })}
        </div>
      ) : (
        <div className="space-y-3" data-testid="remote-host-commands-peer-actions">
          {enabledSupportedPresets.length > 0 && (
            <div className="flex flex-wrap items-center gap-2">
              {enabledSupportedPresets.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  disabled={!isConnected || isActionBusy}
                  data-testid={`remote-host-command-btn-${preset}`}
                  onClick={() => setConfirmPreset(preset)}
                  className="ab-btn ab-btn-ghost h-9 px-3.5 text-xs gap-2"
                >
                  {renderPresetIcon(preset)}
                  <span>{getPresetLabel(preset)}</span>
                </button>
              ))}
            </div>
          )}

          {normalizedCustomCommands.length > 0 && (
            <div
              className={
                enabledSupportedPresets.length > 0
                  ? 'pt-3 border-t space-y-2'
                  : 'space-y-2'
              }
              style={
                enabledSupportedPresets.length > 0
                  ? { borderColor: 'var(--border)' }
                  : undefined
              }
              data-testid="remote-host-commands-custom-peer-section"
            >
              <p
                className="text-xs font-semibold"
                style={{ color: 'var(--text-secondary)' }}
              >
                {t('tools.hostCmdCustomPeerTitle')}
              </p>
              <div className="flex flex-wrap items-center gap-2">
                {normalizedCustomCommands.map((cmd) => (
                  <button
                    key={cmd.id}
                    type="button"
                    disabled={!isConnected || isActionBusy}
                    data-testid={`remote-host-command-custom-btn-${cmd.id}`}
                    onClick={() => {
                      if (cmd.confirm) {
                        setConfirmCustom(cmd);
                      } else {
                        void executeCustomCommand(cmd);
                      }
                    }}
                    className="ab-btn ab-btn-ghost h-9 px-3.5 text-xs gap-2"
                  >
                    <TerminalIcon
                      className="w-3.5 h-3.5 shrink-0"
                      style={{ color: 'var(--accent)' }}
                      aria-hidden="true"
                    />
                    <span>{cmd.name}</span>
                    {cmd.confirm && (
                      <Lock
                        className="w-3 h-3 shrink-0"
                        style={{ color: 'var(--text-tertiary)' }}
                        aria-hidden="true"
                      />
                    )}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {confirmPreset && confirmMeta && (
        <ConfirmModal
          isOpen={true}
          title={getPresetConfirmTitle(confirmPreset)}
          message={getPresetConfirmMessage(confirmPreset)}
          confirmLabel={getPresetLabel(confirmPreset)}
          isDestructive={confirmMeta.isDestructive}
          onConfirm={() => executePreset(confirmPreset)}
          onClose={() => setConfirmPreset(null)}
        />
      )}

      {confirmCustom && (
        <ConfirmModal
          isOpen={true}
          title={t('tools.hostCmdCustomConfirmTitle', {
            name: confirmCustom.name,
            host: hostLabel,
          })}
          message={t('tools.hostCmdCustomConfirmMessage', {
            name: confirmCustom.name,
            host: hostLabel,
          })}
          confirmLabel={confirmCustom.name}
          isDestructive={false}
          onConfirm={() => executeCustomCommand(confirmCustom)}
          onClose={() => setConfirmCustom(null)}
        />
      )}
    </div>
  );
};
