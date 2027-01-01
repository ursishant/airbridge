import React, { useId, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Copy,
  Lock,
  Pencil,
  Play,
  Plus,
  Power,
  Square,
  Terminal,
  Trash2,
} from 'lucide-react';
import type { RoomSettings, ShowToastOptions } from '../hooks/useWebSocket';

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
  CUSTOM_COMMAND_DEFAULT_TIMEOUT_MS,
  CUSTOM_COMMAND_MAX_COUNT,
  REMOTE_HOST_COMMAND_PRESET_META,
  clampCustomCommandTimeoutMs,
  createCustomHostCommand,
  deleteCustomHostCommand,
  formatCustomCommandArgs,
  formatCustomCommandDuration,
  formatCustomCommandPreview,
  getEnabledSupportedPresets,
  getSampleCustomCommandTemplates,
  normalizeRemoteHostCommandPresets,
  normalizeRemoteHostCustomCommands,
  normalizeSupportedHostCommandPresets,
  parseCustomCommandArgs,
  runCustomHostCommand,
  stopCustomHostCommand,
  triggerRemoteHostCommandPreset,
  updateCustomHostCommand,
  type CustomCommandRunResult,
  type CustomCommandSampleTemplate,
  type RemoteHostCommandPresetFlags,
  type RemoteHostCommandPresetId,
  type RemoteHostCustomCommand,
} from '../utils/remoteHostCommands';
import { getAsyncActionControlState } from '../utils/aria';
import { ConfirmModal } from './ConfirmModal';
import { SwitchTrack } from './InteractiveSurface';
import { useTranslation } from '../i18n';

interface RemoteHostCommandsCardProps {
  isConnected: boolean;
  isHost: boolean;
  hostLabel: string;
  hostPlatform?: string;
  allowRemoteHostCommands: boolean;
  presetFlags?: Partial<RemoteHostCommandPresetFlags> | null;
  supportedPresets?: readonly RemoteHostCommandPresetId[] | null;
  customCommands?: readonly RemoteHostCustomCommand[] | null;
  canUpdateRoomSettings: boolean;
  onUpdateRoomSettings?: (updates: Partial<RoomSettings>) => Promise<boolean>;
  showToast: (
    msg: string,
    type?: 'info' | 'success' | 'error' | 'warning',
    options?: ShowToastOptions
  ) => void;
}

interface CustomCommandFormState {
  editingId: string | null;
  name: string;
  executable: string;
  argsText: string;
  timeoutSec: string;
  requireConfirm: boolean;
  enabled: boolean;
}

const createEmptyFormState = (): CustomCommandFormState => ({
  editingId: null,
  name: '',
  executable: '',
  argsText: '',
  timeoutSec: String(Math.round(CUSTOM_COMMAND_DEFAULT_TIMEOUT_MS / 1000)),
  requireConfirm: true,
  enabled: true,
});

export const RemoteHostCommandsCard: React.FC<RemoteHostCommandsCardProps> = ({
  isConnected,
  isHost,
  hostLabel,
  hostPlatform,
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
  const nameInputId = `${baseId}-custom-name`;
  const execInputId = `${baseId}-custom-exec`;
  const argsInputId = `${baseId}-custom-args`;
  const timeoutInputId = `${baseId}-custom-timeout`;

  const [togglingSetting, setTogglingSetting] = useState(false);
  const [confirmPreset, setConfirmPreset] =
    useState<RemoteHostCommandPresetId | null>(null);
  const [runningPreset, setRunningPreset] =
    useState<RemoteHostCommandPresetId | null>(null);

  const [optimisticCustomCommands, setOptimisticCustomCommands] = useState<{
    baseRef: readonly RemoteHostCustomCommand[] | null | undefined;
    list: RemoteHostCustomCommand[];
  } | null>(null);

  const localCustomCommands =
    optimisticCustomCommands && optimisticCustomCommands.baseRef === customCommands
      ? optimisticCustomCommands.list
      : normalizeRemoteHostCustomCommands(customCommands);

  const setLocalCustomCommands = (
    next:
      | RemoteHostCustomCommand[]
      | ((prev: RemoteHostCustomCommand[]) => RemoteHostCustomCommand[])
  ) => {
    setOptimisticCustomCommands((prev) => {
      const current =
        prev && prev.baseRef === customCommands
          ? prev.list
          : normalizeRemoteHostCustomCommands(customCommands);
      const list = typeof next === 'function' ? next(current) : next;
      return { baseRef: customCommands, list };
    });
  };

  const [showTemplates, setShowTemplates] = useState(false);
  const [showForm, setShowForm] = useState(false);
  const [formState, setFormState] = useState<CustomCommandFormState>(
    createEmptyFormState
  );
  const [formError, setFormError] = useState<string | null>(null);
  const [savingCustom, setSavingCustom] = useState(false);
  const [togglingCustomId, setTogglingCustomId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] =
    useState<RemoteHostCustomCommand | null>(null);
  const [confirmCustomRun, setConfirmCustomRun] =
    useState<RemoteHostCustomCommand | null>(null);
  const [runningCustomId, setRunningCustomId] = useState<string | null>(null);
  const [stoppingCustomId, setStoppingCustomId] = useState<string | null>(null);
  const [lastRun, setLastRun] = useState<CustomCommandRunResult | null>(null);
  const [outputExpanded, setOutputExpanded] = useState(true);

  const normalizedFlags = normalizeRemoteHostCommandPresets(presetFlags);
  const normalizedSupported = normalizeSupportedHostCommandPresets(supportedPresets);
  const supportedSet = new Set<RemoteHostCommandPresetId>(normalizedSupported);
  const enabledSupportedPresets = getEnabledSupportedPresets(
    normalizedFlags,
    normalizedSupported
  );
  const enabledCustomCommands = localCustomCommands.filter((cmd) => cmd.enabled);
  const sampleTemplates = getSampleCustomCommandTemplates(hostPlatform);

  const apiOptions = {
    fallbackError: t('tools.hostCmdErrorGeneric'),
    forbiddenError: t('tools.hostCmdErrorForbidden'),
    networkError: t('tools.hostCmdErrorNetwork'),
    unavailableError: t('tools.hostCmdErrorUnavailable'),
  };

  const hostToggleControlState = getAsyncActionControlState(
    !isHost || !canUpdateRoomSettings || !onUpdateRoomSettings,
    togglingSetting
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
      const result = await triggerRemoteHostCommandPreset(preset, apiOptions);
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

  const openAddForm = () => {
    setFormState(createEmptyFormState());
    setFormError(null);
    setShowTemplates(false);
    setShowForm(true);
  };

  const openEditForm = (cmd: RemoteHostCustomCommand) => {
    setFormState({
      editingId: cmd.id,
      name: cmd.name,
      executable: cmd.executable || '',
      argsText: formatCustomCommandArgs(cmd.args),
      timeoutSec: String(
        Math.round(
          clampCustomCommandTimeoutMs(cmd.timeoutMs) / 1000
        )
      ),
      requireConfirm: cmd.requireConfirm,
      enabled: cmd.enabled,
    });
    setFormError(null);
    setShowTemplates(false);
    setShowForm(true);
  };

  const applySampleTemplate = (tpl: CustomCommandSampleTemplate) => {
    setFormState({
      editingId: null,
      name: tpl.name,
      executable: tpl.executable,
      argsText: formatCustomCommandArgs(tpl.args),
      timeoutSec: String(Math.round(tpl.timeoutMs / 1000)),
      requireConfirm: tpl.requireConfirm,
      enabled: true,
    });
    setFormError(null);
    setShowTemplates(false);
    setShowForm(true);
  };

  const handleSaveCustomCommand = async (
    e: React.SubmitEvent<HTMLFormElement>
  ) => {
    e.preventDefault();
    const trimmedName = formState.name.trim();
    const trimmedExec = formState.executable.trim();
    if (!trimmedName || !trimmedExec) {
      setFormError(t('tools.hostCmdValidationRequired'));
      return;
    }
    const parsedSeconds = Number(formState.timeoutSec);
    const timeoutMs = clampCustomCommandTimeoutMs(
      Number.isFinite(parsedSeconds) ? parsedSeconds * 1000 : undefined
    );
    const payload = {
      name: trimmedName,
      executable: trimmedExec,
      args: parseCustomCommandArgs(formState.argsText),
      enabled: formState.enabled,
      requireConfirm: formState.requireConfirm,
      timeoutMs,
    };

    setSavingCustom(true);
    setFormError(null);
    try {
      const res = formState.editingId
        ? await updateCustomHostCommand(formState.editingId, payload, apiOptions)
        : await createCustomHostCommand(payload, apiOptions);
      if (!res.ok) {
        setFormError(res.error || t('tools.hostCmdErrorGeneric'));
        return;
      }
      if (Array.isArray(res.data?.commands)) {
        setLocalCustomCommands(normalizeRemoteHostCustomCommands(res.data.commands));
      }
      showToast(
        formState.editingId
          ? t('tools.hostCmdUpdatedToast')
          : t('tools.hostCmdSavedToast'),
        'success'
      );
      setShowForm(false);
      setFormState(createEmptyFormState());
    } finally {
      setSavingCustom(false);
    }
  };

  const handleToggleCustomCommand = async (cmd: RemoteHostCustomCommand) => {
    if (togglingCustomId || savingCustom) return;
    setTogglingCustomId(cmd.id);
    try {
      const res = await updateCustomHostCommand(
        cmd.id,
        { enabled: !cmd.enabled },
        apiOptions
      );
      if (!res.ok) {
        showToast(res.error || t('tools.hostCmdErrorGeneric'), 'error');
        return;
      }
      if (Array.isArray(res.data?.commands)) {
        setLocalCustomCommands(normalizeRemoteHostCustomCommands(res.data.commands));
      } else {
        setLocalCustomCommands((prev) =>
          prev.map((item) =>
            item.id === cmd.id ? { ...item, enabled: !cmd.enabled } : item
          )
        );
      }
    } finally {
      setTogglingCustomId(null);
    }
  };

  const handleDeleteCustomCommand = async (cmd: RemoteHostCustomCommand) => {
    const res = await deleteCustomHostCommand(cmd.id, apiOptions);
    if (!res.ok) {
      showToast(res.error || t('tools.hostCmdErrorGeneric'), 'error');
      return true;
    }
    if (Array.isArray(res.data?.commands)) {
      setLocalCustomCommands(normalizeRemoteHostCustomCommands(res.data.commands));
    } else {
      setLocalCustomCommands((prev) => prev.filter((item) => item.id !== cmd.id));
    }
    if (formState.editingId === cmd.id) {
      setShowForm(false);
      setFormState(createEmptyFormState());
    }
    showToast(t('tools.hostCmdDeletedToast'), 'success');
    return true;
  };

  const executeCustomCommand = async (cmd: RemoteHostCustomCommand) => {
    if (runningCustomId) return true;
    setRunningCustomId(cmd.id);
    try {
      const res = await runCustomHostCommand(cmd.id, apiOptions);
      if (res.ok && res.data) {
        setLastRun(res.data);
        setOutputExpanded(true);
        return true;
      }
      showToast(res.error || t('tools.hostCmdErrorGeneric'), 'error');
      return true;
    } finally {
      setRunningCustomId(null);
      setStoppingCustomId(null);
    }
  };

  const handleStopCustomCommand = async (cmd: RemoteHostCustomCommand) => {
    if (stoppingCustomId === cmd.id) return;
    setStoppingCustomId(cmd.id);
    try {
      const res = await stopCustomHostCommand(cmd.id, apiOptions);
      if (res.ok) {
        showToast(t('tools.hostCmdStopRequestedToast'), 'info');
      } else {
        showToast(res.error || t('tools.hostCmdErrorGeneric'), 'error');
      }
    } finally {
      setStoppingCustomId(null);
    }
  };

  const handleCopyLastRunOutput = async () => {
    if (!lastRun) return;
    const parts: string[] = [];
    if (lastRun.stdout) parts.push(lastRun.stdout);
    if (lastRun.stderr) parts.push(lastRun.stderr);
    const text = parts.join('\n').trim();
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      showToast(t('tools.hostCmdOutputCopied'), 'success');
    } catch {
      showToast(t('tools.hostCmdOutputCopyFailed'), 'error');
    }
  };

  const confirmMeta = confirmPreset
    ? REMOTE_HOST_COMMAND_PRESET_META.find((item) => item.id === confirmPreset) || null
    : null;

  const hasAnyPeerAction =
    enabledSupportedPresets.length > 0 || enabledCustomCommands.length > 0;

  const renderLastRunBadge = (result: CustomCommandRunResult) => {
    if (result.timedOut) {
      return (
        <span
          className="px-2 py-0.5 rounded-full text-[11px] font-semibold"
          style={{
            background: 'rgba(245, 158, 11, 0.14)',
            color: 'var(--warning, #d97706)',
          }}
        >
          {t('tools.hostCmdTimedOutBadge')}
        </span>
      );
    }
    if (result.cancelled) {
      return (
        <span
          className="px-2 py-0.5 rounded-full text-[11px] font-semibold"
          style={{
            background: 'var(--surface-alt)',
            color: 'var(--text-secondary)',
            border: '1px solid var(--border)',
          }}
        >
          {t('tools.hostCmdCancelledBadge')}
        </span>
      );
    }
    const isSuccess = result.exitCode === 0;
    return (
      <span
        className="px-2 py-0.5 rounded-full text-[11px] font-semibold"
        style={{
          background: isSuccess
            ? 'rgba(16, 185, 129, 0.14)'
            : 'rgba(239, 68, 68, 0.14)',
          color: isSuccess
            ? 'var(--success, #059669)'
            : 'var(--danger, #dc2626)',
        }}
      >
        {t('tools.hostCmdExitCode', {
          code: result.exitCode === null ? '?' : String(result.exitCode),
        })}
      </span>
    );
  };

  const renderLastRunDrawer = () => {
    if (!lastRun) return null;
    const hasOutput = Boolean(lastRun.stdout || lastRun.stderr);
    return (
      <div
        className="rounded-xl border overflow-hidden"
        style={{
          borderColor: 'var(--border)',
          background: 'var(--surface)',
        }}
        data-testid="remote-host-custom-output-drawer"
      >
        <div
          className="px-3.5 py-2.5 flex items-center justify-between gap-2"
          style={{ background: 'var(--surface)' }}
        >
          <button
            type="button"
            onClick={() => setOutputExpanded((prev) => !prev)}
            aria-expanded={outputExpanded}
            aria-label={t('tools.hostCmdToggleOutputAria')}
            className="flex items-center gap-2 min-w-0 text-start cursor-pointer"
          >
            {outputExpanded ? (
              <ChevronDown
                className="w-4 h-4 shrink-0"
                style={{ color: 'var(--text-tertiary)' }}
                aria-hidden="true"
              />
            ) : (
              <ChevronRight
                className="w-4 h-4 shrink-0"
                style={{ color: 'var(--text-tertiary)' }}
                aria-hidden="true"
              />
            )}
            <span
              className="text-xs font-semibold truncate"
              style={{ color: 'var(--text-primary)' }}
            >
              {t('tools.hostCmdLastRun', { name: lastRun.name })}
            </span>
            {renderLastRunBadge(lastRun)}
            {lastRun.truncated && (
              <span
                className="px-2 py-0.5 rounded-full text-[11px] font-medium"
                style={{
                  background: 'rgba(245, 158, 11, 0.14)',
                  color: 'var(--warning, #d97706)',
                }}
              >
                {t('tools.hostCmdTruncatedBadge')}
              </span>
            )}
            <span
              className="text-[11px] shrink-0"
              style={{ color: 'var(--text-tertiary)' }}
            >
              {formatCustomCommandDuration(lastRun.durationMs)}
            </span>
          </button>

          {hasOutput && (
            <button
              type="button"
              onClick={() => void handleCopyLastRunOutput()}
              className="ab-btn ab-btn-ghost h-7 px-2.5 text-[11px] gap-1.5 shrink-0"
              data-testid="remote-host-custom-copy-output"
            >
              <Copy className="w-3.5 h-3.5" aria-hidden="true" />
              <span>{t('tools.hostCmdCopyOutput')}</span>
            </button>
          )}
        </div>

        {outputExpanded && (
          <div
            className="px-3.5 py-3 border-t space-y-2"
            style={{
              borderColor: 'var(--border)',
              background: 'var(--surface-alt)',
            }}
          >
            {!hasOutput ? (
              <p
                className="font-mono text-xs italic"
                style={{ color: 'var(--text-tertiary)' }}
              >
                {t('tools.hostCmdNoOutput')}
              </p>
            ) : (
              <>
                {lastRun.stdout && (
                  <pre
                    className="font-mono text-xs whitespace-pre-wrap break-words max-h-56 overflow-auto m-0"
                    style={{ color: 'var(--text-primary)' }}
                    data-testid="remote-host-custom-stdout"
                  >
                    {lastRun.stdout}
                  </pre>
                )}
                {lastRun.stderr && (
                  <div className="space-y-1">
                    <span
                      className="text-[10px] font-semibold uppercase tracking-wider"
                      style={{ color: 'var(--danger, #dc2626)' }}
                    >
                      {t('tools.hostCmdStderrLabel')}
                    </span>
                    <pre
                      className="font-mono text-xs whitespace-pre-wrap break-words max-h-40 overflow-auto m-0"
                      style={{ color: 'var(--danger, #dc2626)' }}
                      data-testid="remote-host-custom-stderr"
                    >
                      {lastRun.stderr}
                    </pre>
                  </div>
                )}
              </>
            )}
          </div>
        )}
      </div>
    );
  };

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
        <div className="space-y-4">
          <div className="space-y-2" data-testid="remote-host-commands-host-presets">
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
          </div>

          <div
            className="border-t pt-4 space-y-3"
            style={{ borderColor: 'var(--border)' }}
            data-testid="remote-host-custom-commands-section"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p
                className="font-display text-sm font-semibold"
                style={{ color: 'var(--text-primary)' }}
              >
                {t('tools.hostCmdCustomTitle')}
              </p>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setShowTemplates((prev) => !prev)}
                  disabled={localCustomCommands.length >= CUSTOM_COMMAND_MAX_COUNT}
                  data-testid="remote-host-custom-templates-btn"
                  className="ab-btn ab-btn-ghost h-8 px-3 text-xs"
                >
                  {t('tools.hostCmdSampleTemplates')}
                </button>
                <button
                  type="button"
                  onClick={openAddForm}
                  disabled={localCustomCommands.length >= CUSTOM_COMMAND_MAX_COUNT}
                  data-testid="remote-host-custom-add-btn"
                  className="ab-btn ab-btn-primary h-8 px-3 text-xs gap-1.5"
                >
                  <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>{t('tools.hostCmdAddCommand')}</span>
                </button>
              </div>
            </div>

            {showTemplates && (
              <div
                className="rounded-xl border p-3 space-y-2"
                style={{
                  borderColor: 'var(--border)',
                  background: 'var(--surface-alt)',
                }}
                data-testid="remote-host-custom-templates-panel"
              >
                <p
                  className="text-xs font-medium"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  {t('tools.hostCmdTemplatesHint')}
                </p>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  {sampleTemplates.map((tpl) => (
                    <button
                      key={tpl.key}
                      type="button"
                      onClick={() => applySampleTemplate(tpl)}
                      className="rounded-lg border px-3 py-2 text-start transition-colors cursor-pointer"
                      style={{
                        borderColor: 'var(--border)',
                        background: 'var(--surface)',
                      }}
                    >
                      <span
                        className="text-xs font-semibold block truncate"
                        style={{ color: 'var(--text-primary)' }}
                      >
                        {tpl.name}
                      </span>
                      <span
                        className="font-mono text-[11px] block truncate mt-0.5"
                        style={{ color: 'var(--text-tertiary)' }}
                      >
                        {formatCustomCommandPreview(tpl)}
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            )}

            {showForm && (
              <form
                onSubmit={handleSaveCustomCommand}
                className="rounded-xl border p-3.5 space-y-3"
                style={{
                  borderColor: 'var(--border)',
                  background: 'var(--surface-alt)',
                }}
                data-testid="remote-host-custom-form"
              >
                <div className="flex items-center justify-between gap-2">
                  <p
                    className="text-xs font-semibold"
                    style={{ color: 'var(--text-primary)' }}
                  >
                    {formState.editingId
                      ? t('tools.hostCmdEditCommand')
                      : t('tools.hostCmdAddCommand')}
                  </p>
                  <p
                    className="text-[11px]"
                    style={{ color: 'var(--text-tertiary)' }}
                  >
                    {t('tools.hostCmdNoShellHint')}
                  </p>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <div className="space-y-1">
                    <label
                      htmlFor={nameInputId}
                      className="text-[11px] font-medium block"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      {t('tools.hostCmdFieldName')}
                    </label>
                    <input
                      id={nameInputId}
                      type="text"
                      value={formState.name}
                      onChange={(e) =>
                        setFormState((prev) => ({ ...prev, name: e.target.value }))
                      }
                      placeholder={t('tools.hostCmdFieldNamePlaceholder')}
                      maxLength={80}
                      data-testid="remote-host-custom-input-name"
                      className="ab-input w-full h-9 px-3 text-xs"
                    />
                  </div>

                  <div className="space-y-1">
                    <label
                      htmlFor={timeoutInputId}
                      className="text-[11px] font-medium block"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      {t('tools.hostCmdFieldTimeout')}
                    </label>
                    <input
                      id={timeoutInputId}
                      type="number"
                      min={1}
                      max={60}
                      value={formState.timeoutSec}
                      onChange={(e) =>
                        setFormState((prev) => ({
                          ...prev,
                          timeoutSec: e.target.value,
                        }))
                      }
                      data-testid="remote-host-custom-input-timeout"
                      className="ab-input w-full h-9 px-3 text-xs"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <div className="space-y-1">
                    <label
                      htmlFor={execInputId}
                      className="text-[11px] font-medium block"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      {t('tools.hostCmdFieldExecutable')}
                    </label>
                    <input
                      id={execInputId}
                      type="text"
                      value={formState.executable}
                      onChange={(e) =>
                        setFormState((prev) => ({
                          ...prev,
                          executable: e.target.value,
                        }))
                      }
                      placeholder={t('tools.hostCmdFieldExecutablePlaceholder')}
                      maxLength={512}
                      data-testid="remote-host-custom-input-executable"
                      className="ab-input w-full h-9 px-3 text-xs font-mono"
                    />
                  </div>

                  <div className="space-y-1">
                    <label
                      htmlFor={argsInputId}
                      className="text-[11px] font-medium block"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      {t('tools.hostCmdFieldArgs')}
                    </label>
                    <input
                      id={argsInputId}
                      type="text"
                      value={formState.argsText}
                      onChange={(e) =>
                        setFormState((prev) => ({
                          ...prev,
                          argsText: e.target.value,
                        }))
                      }
                      placeholder={t('tools.hostCmdFieldArgsPlaceholder')}
                      data-testid="remote-host-custom-input-args"
                      className="ab-input w-full h-9 px-3 text-xs font-mono"
                    />
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-4 pt-1">
                  <button
                    type="button"
                    role="switch"
                    aria-checked={formState.requireConfirm}
                    onClick={() =>
                      setFormState((prev) => ({
                        ...prev,
                        requireConfirm: !prev.requireConfirm,
                      }))
                    }
                    className="flex items-center gap-2 text-xs cursor-pointer"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    <SwitchTrack checked={formState.requireConfirm} />
                    <span>{t('tools.hostCmdFieldRequireConfirm')}</span>
                  </button>

                  <button
                    type="button"
                    role="switch"
                    aria-checked={formState.enabled}
                    onClick={() =>
                      setFormState((prev) => ({
                        ...prev,
                        enabled: !prev.enabled,
                      }))
                    }
                    className="flex items-center gap-2 text-xs cursor-pointer"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    <SwitchTrack checked={formState.enabled} />
                    <span>{t('tools.hostCmdFieldEnabled')}</span>
                  </button>
                </div>

                {formError && (
                  <p
                    className="text-xs"
                    style={{ color: 'var(--danger, #dc2626)' }}
                    role="alert"
                  >
                    {formError}
                  </p>
                )}

                <div className="flex items-center justify-end gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => {
                      setShowForm(false);
                      setFormError(null);
                    }}
                    className="ab-btn ab-btn-ghost h-8 px-3 text-xs"
                  >
                    {t('common.cancel')}
                  </button>
                  <button
                    type="submit"
                    disabled={savingCustom}
                    data-testid="remote-host-custom-save-btn"
                    className="ab-btn ab-btn-primary h-8 px-3.5 text-xs"
                  >
                    {formState.editingId
                      ? t('tools.hostCmdUpdateCommand')
                      : t('tools.hostCmdSaveCommand')}
                  </button>
                </div>
              </form>
            )}

            {localCustomCommands.length === 0 ? (
              <div
                className="rounded-xl border px-3.5 py-3 text-xs"
                style={{
                  borderColor: 'var(--border)',
                  background: 'var(--surface-alt)',
                  color: 'var(--text-tertiary)',
                }}
                data-testid="remote-host-custom-empty"
              >
                {t('tools.hostCmdEmptyHost')}
              </div>
            ) : (
              <div
                className="rounded-xl border divide-y overflow-hidden"
                style={{
                  borderColor: 'var(--border)',
                  background: 'var(--surface)',
                }}
                data-testid="remote-host-custom-list"
              >
                {localCustomCommands.map((cmd) => {
                  const isRunning = runningCustomId === cmd.id;
                  const isStopping = stoppingCustomId === cmd.id;
                  const preview = formatCustomCommandPreview(cmd);
                  return (
                    <div
                      key={cmd.id}
                      className={`px-3.5 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 transition-opacity ${
                        cmd.enabled ? '' : 'opacity-60'
                      }`}
                      style={{ borderColor: 'var(--border)' }}
                      data-testid={`remote-host-custom-row-${cmd.id}`}
                    >
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex items-center gap-2 min-w-0">
                          <span
                            className="text-xs font-semibold truncate"
                            style={{ color: 'var(--text-primary)' }}
                          >
                            {cmd.name}
                          </span>
                          {cmd.requireConfirm && (
                            <span
                              className="px-2 py-0.5 rounded-full text-[10px] font-medium shrink-0"
                              style={{
                                background: 'var(--surface-alt)',
                                border: '1px solid var(--border)',
                                color: 'var(--text-secondary)',
                              }}
                            >
                              {t('tools.hostCmdConfirmBadge')}
                            </span>
                          )}
                        </div>
                        {preview && (
                          <p
                            className="font-mono text-[11px] truncate"
                            style={{ color: 'var(--text-tertiary)' }}
                          >
                            {preview}
                          </p>
                        )}
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0">
                        {isRunning ? (
                          <button
                            type="button"
                            disabled={isStopping}
                            onClick={() => void handleStopCustomCommand(cmd)}
                            data-testid={`remote-host-custom-stop-${cmd.id}`}
                            className="ab-btn ab-btn-ghost h-8 px-2.5 text-xs gap-1.5"
                            style={{ color: 'var(--danger, #dc2626)' }}
                          >
                            <Square className="w-3 h-3" aria-hidden="true" />
                            <span>
                              {isStopping
                                ? t('tools.hostCmdStopping')
                                : t('tools.hostCmdStop')}
                            </span>
                          </button>
                        ) : (
                          <button
                            type="button"
                            disabled={
                              !isConnected ||
                              !cmd.enabled ||
                              runningCustomId !== null
                            }
                            onClick={() => void executeCustomCommand(cmd)}
                            data-testid={`remote-host-custom-run-${cmd.id}`}
                            className="ab-btn ab-btn-ghost h-8 px-2.5 text-xs gap-1.5 disabled:opacity-40"
                          >
                            <Play className="w-3 h-3" aria-hidden="true" />
                            <span>{t('tools.hostCmdRun')}</span>
                          </button>
                        )}

                        <button
                          type="button"
                          onClick={() => openEditForm(cmd)}
                          aria-label={t('tools.hostCmdEditAria', { name: cmd.name })}
                          data-testid={`remote-host-custom-edit-${cmd.id}`}
                          className="ab-btn ab-btn-ghost h-8 w-8 p-0 justify-center"
                        >
                          <Pencil className="w-3.5 h-3.5" aria-hidden="true" />
                        </button>

                        <button
                          type="button"
                          onClick={() => setDeleteTarget(cmd)}
                          aria-label={t('tools.hostCmdDeleteAria', { name: cmd.name })}
                          data-testid={`remote-host-custom-delete-${cmd.id}`}
                          className="ab-btn ab-btn-ghost h-8 w-8 p-0 justify-center"
                        >
                          <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                        </button>

                        <button
                          type="button"
                          role="switch"
                          aria-checked={cmd.enabled}
                          aria-label={t('tools.hostCmdToggleAria', { name: cmd.name })}
                          disabled={togglingCustomId === cmd.id}
                          onClick={() => void handleToggleCustomCommand(cmd)}
                          data-testid={`remote-host-custom-toggle-${cmd.id}`}
                          className="p-1 cursor-pointer disabled:opacity-50"
                        >
                          <SwitchTrack checked={cmd.enabled} />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {renderLastRunDrawer()}
          </div>
        </div>
      ) : !hasAnyPeerAction ? (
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
        <div className="space-y-3">
          {enabledSupportedPresets.length > 0 && (
            <div
              className="flex flex-wrap items-center gap-2"
              data-testid="remote-host-commands-peer-actions"
            >
              {enabledSupportedPresets.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  disabled={!isConnected || runningPreset !== null}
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

          {enabledCustomCommands.length > 0 && (
            <div
              className={
                enabledSupportedPresets.length > 0 ? 'border-t pt-3 space-y-2' : 'space-y-2'
              }
              style={{ borderColor: 'var(--border)' }}
              data-testid="remote-host-custom-peer-actions"
            >
              <p
                className="text-xs font-semibold"
                style={{ color: 'var(--text-secondary)' }}
              >
                {t('tools.hostCmdCustomTitle')}
              </p>
              <div className="flex flex-wrap items-center gap-2">
                {enabledCustomCommands.map((cmd) => {
                  const isRunning = runningCustomId === cmd.id;
                  const isStopping = stoppingCustomId === cmd.id;
                  return isRunning ? (
                    <button
                      key={cmd.id}
                      type="button"
                      disabled={isStopping}
                      data-testid={`remote-host-custom-peer-stop-${cmd.id}`}
                      onClick={() => void handleStopCustomCommand(cmd)}
                      className="ab-btn ab-btn-ghost h-9 px-3.5 text-xs gap-2"
                      style={{ color: 'var(--danger, #dc2626)' }}
                    >
                      <Square className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                      <span>
                        {isStopping
                          ? t('tools.hostCmdStopping')
                          : `${t('tools.hostCmdStop')} · ${cmd.name}`}
                      </span>
                    </button>
                  ) : (
                    <button
                      key={cmd.id}
                      type="button"
                      disabled={!isConnected || runningCustomId !== null}
                      data-testid={`remote-host-custom-peer-btn-${cmd.id}`}
                      onClick={() => {
                        if (cmd.requireConfirm) {
                          setConfirmCustomRun(cmd);
                        } else {
                          void executeCustomCommand(cmd);
                        }
                      }}
                      className="ab-btn ab-btn-ghost h-9 px-3.5 text-xs gap-2"
                    >
                      <Terminal className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                      <span>{cmd.name}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {renderLastRunDrawer()}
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

      {confirmCustomRun && (
        <ConfirmModal
          isOpen={true}
          title={t('tools.hostCmdConfirmCustomTitle', {
            name: confirmCustomRun.name,
            host: hostLabel,
          })}
          message={t('tools.hostCmdConfirmCustomMessage', {
            name: confirmCustomRun.name,
            host: hostLabel,
          })}
          confirmLabel={t('tools.hostCmdRun')}
          isDestructive={false}
          onConfirm={() => executeCustomCommand(confirmCustomRun)}
          onClose={() => setConfirmCustomRun(null)}
        />
      )}

      {deleteTarget && (
        <ConfirmModal
          isOpen={true}
          title={t('tools.hostCmdDeleteConfirmTitle', { name: deleteTarget.name })}
          message={t('tools.hostCmdDeleteConfirmMessage', { host: hostLabel })}
          confirmLabel={t('common.delete')}
          isDestructive={true}
          onConfirm={() => handleDeleteCustomCommand(deleteTarget)}
          onClose={() => setDeleteTarget(null)}
        />
      )}
    </div>
  );
};
