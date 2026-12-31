import React, { useCallback, useEffect, useId, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronUp,
  Lock,
  Pencil,
  Play,
  Plus,
  ShieldAlert,
  Terminal,
  Trash2,
} from 'lucide-react';
import type { RoomSettings, ShowToastOptions } from '../hooks/useWebSocket';
import {
  DEFAULT_REMOTE_COMMAND_TIMEOUT_MS,
  clampRemoteCommandTimeoutSeconds,
  createHostRemoteCommand,
  deleteHostRemoteCommand,
  fetchHostRemoteCommands,
  fetchPeerRemoteCommands,
  formatRemoteCommandArgsInput,
  getStarterCommandTemplates,
  parseRemoteCommandArgsInput,
  reorderHostRemoteCommands,
  runPeerRemoteCommand,
  updateHostRemoteCommand,
  type HostRemoteCommand,
  type PeerRemoteCommand,
  type RemoteCommandStarterTemplate,
} from '../utils/remoteCommands';
import { useTranslation } from '../i18n';

interface RemoteCommandsCardProps {
  isConnected: boolean;
  isHost: boolean;
  hostLabel: string;
  hostPlatform?: string;
  allowRemoteHostCommands: boolean;
  canUpdateRoomSettings: boolean;
  onUpdateRoomSettings?: (updates: Partial<RoomSettings>) => Promise<boolean>;
  showToast: (
    msg: string,
    type?: 'info' | 'success' | 'error' | 'warning',
    options?: ShowToastOptions
  ) => void;
}

export const RemoteCommandsCard: React.FC<RemoteCommandsCardProps> = ({
  isConnected,
  isHost,
  hostLabel,
  hostPlatform,
  allowRemoteHostCommands,
  canUpdateRoomSettings,
  onUpdateRoomSettings,
  showToast,
}) => {
  const { t } = useTranslation();
  const labelInputId = useId();
  const commandInputId = useId();
  const argsInputId = useId();
  const timeoutInputId = useId();
  const confirmCheckboxId = useId();

  const [peerCommands, setPeerCommands] = useState<PeerRemoteCommand[]>([]);
  const [hostCommands, setHostCommands] = useState<HostRemoteCommand[]>([]);
  const [refreshTick, setRefreshTick] = useState(0);
  const [togglingSetting, setTogglingSetting] = useState(false);
  const [runningId, setRunningId] = useState<string | null>(null);
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [managerOpen, setManagerOpen] = useState(false);
  const [saving, setSaving] = useState(false);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftLabel, setDraftLabel] = useState('');
  const [draftCommand, setDraftCommand] = useState('');
  const [draftArgs, setDraftArgs] = useState('');
  const [draftTimeoutSec, setDraftTimeoutSec] = useState(
    String(DEFAULT_REMOTE_COMMAND_TIMEOUT_MS / 1000)
  );
  const [draftConfirmBeforeRun, setDraftConfirmBeforeRun] = useState(false);

  const canManage = isHost && canUpdateRoomSettings;
  const starterTemplates = getStarterCommandTemplates(hostPlatform);

  const loadCommands = useCallback(async () => {
    if (!isConnected) return;
    if (canManage) {
      const res = await fetchHostRemoteCommands();
      if (res.ok) {
        setHostCommands(res.commands);
        setPeerCommands(
          res.commands.map((c) => ({
            id: c.id,
            label: c.label,
            confirmBeforeRun: c.confirmBeforeRun,
          }))
        );
      }
      return;
    }
    const res = await fetchPeerRemoteCommands();
    if (res.ok) {
      setPeerCommands(res.commands);
    }
  }, [canManage, isConnected]);

  useEffect(() => {
    const onUpdated = () => setRefreshTick((prev) => prev + 1);
    window.addEventListener('ab:rc', onUpdated);
    return () => window.removeEventListener('ab:rc', onUpdated);
  }, []);

  useEffect(() => {
    if (!isConnected) return;
    let cancelled = false;
    void (async () => {
      if (canManage) {
        const res = await fetchHostRemoteCommands();
        if (!cancelled && res.ok) {
          setHostCommands(res.commands);
          setPeerCommands(
            res.commands.map((c) => ({
              id: c.id,
              label: c.label,
              confirmBeforeRun: c.confirmBeforeRun,
            }))
          );
        }
        return;
      }
      const res = await fetchPeerRemoteCommands();
      if (!cancelled && res.ok) {
        setPeerCommands(res.commands);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [canManage, isConnected, allowRemoteHostCommands, refreshTick]);

  const resetForm = () => {
    setEditingId(null);
    setDraftLabel('');
    setDraftCommand('');
    setDraftArgs('');
    setDraftTimeoutSec(String(DEFAULT_REMOTE_COMMAND_TIMEOUT_MS / 1000));
    setDraftConfirmBeforeRun(false);
  };

  const handleToggleHostOptIn = async () => {
    if (!onUpdateRoomSettings || !canUpdateRoomSettings || togglingSetting) return;
    setTogglingSetting(true);
    try {
      await onUpdateRoomSettings({
        allowRemoteHostCommands: !allowRemoteHostCommands,
      });
    } finally {
      setTogglingSetting(false);
    }
  };

  const executeCommandById = async (cmd: PeerRemoteCommand) => {
    if (!isConnected || !allowRemoteHostCommands || runningId) return;
    setConfirmingId(null);
    setRunningId(cmd.id);
    try {
      const res = await runPeerRemoteCommand(cmd.id);
      if (res.timedOut) {
        showToast(
          t('tools.remoteCommandsRunTimeout', { label: cmd.label, host: hostLabel }),
          'error'
        );
      } else if (res.success) {
        showToast(
          t('tools.remoteCommandsRunSuccess', {
            label: cmd.label,
            code: String(res.exitCode ?? 0),
          }),
          'success'
        );
      } else if (typeof res.exitCode === 'number') {
        showToast(
          t('tools.remoteCommandsRunNonZero', {
            label: cmd.label,
            code: String(res.exitCode),
          }),
          'warning'
        );
      } else {
        showToast(
          res.error || t('tools.remoteCommandsRunFailed', { label: cmd.label }),
          'error'
        );
      }
    } finally {
      setRunningId(null);
    }
  };

  const handleCommandClick = (cmd: PeerRemoteCommand) => {
    if (!isConnected || !allowRemoteHostCommands || runningId) return;
    if (cmd.confirmBeforeRun && confirmingId !== cmd.id) {
      setConfirmingId(cmd.id);
      return;
    }
    void executeCommandById(cmd);
  };

  const getTemplateLabel = (key: RemoteCommandStarterTemplate['key']) =>
    key === 'lockScreen'
      ? t('tools.remoteCommandsTemplateLock')
      : t('tools.remoteCommandsTemplateSleep');

  const handleAddStarterTemplate = async (template: RemoteCommandStarterTemplate) => {
    if (!canManage || saving) return;
    const label = getTemplateLabel(template.key);
    setSaving(true);
    try {
      const res = await createHostRemoteCommand({
        label,
        command: template.command,
        args: template.args,
        confirmBeforeRun: template.confirmBeforeRun,
        timeoutMs: template.timeoutMs,
      });
      if (res.ok && res.commands) {
        setHostCommands(res.commands);
        setPeerCommands(
          res.commands.map((c) => ({
            id: c.id,
            label: c.label,
            confirmBeforeRun: c.confirmBeforeRun,
          }))
        );
        showToast(t('tools.remoteCommandsSavedToast', { label }), 'success');
      } else {
        showToast(res.error || t('tools.remoteCommandsSaveFailed'), 'error');
      }
    } finally {
      setSaving(false);
    }
  };

  const handleStartEdit = (cmd: HostRemoteCommand) => {
    setEditingId(cmd.id);
    setDraftLabel(cmd.label);
    setDraftCommand(cmd.command);
    setDraftArgs(formatRemoteCommandArgsInput(cmd.args));
    setDraftTimeoutSec(String(Math.round((cmd.timeoutMs || DEFAULT_REMOTE_COMMAND_TIMEOUT_MS) / 1000)));
    setDraftConfirmBeforeRun(Boolean(cmd.confirmBeforeRun));
    setManagerOpen(true);
  };

  const handleSaveForm = async (e: React.SyntheticEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!canManage || saving) return;
    const cleanLabel = draftLabel.trim();
    const cleanCommand = draftCommand.trim();
    if (!cleanLabel || !cleanCommand) return;

    const timeoutMs =
      clampRemoteCommandTimeoutSeconds(Number(draftTimeoutSec)) * 1000;
    const args = parseRemoteCommandArgsInput(draftArgs);

    setSaving(true);
    try {
      const res = editingId
        ? await updateHostRemoteCommand(editingId, {
            label: cleanLabel,
            command: cleanCommand,
            args,
            confirmBeforeRun: draftConfirmBeforeRun,
            timeoutMs,
          })
        : await createHostRemoteCommand({
            label: cleanLabel,
            command: cleanCommand,
            args,
            confirmBeforeRun: draftConfirmBeforeRun,
            timeoutMs,
          });
      if (res.ok) {
        if (res.commands) {
          setHostCommands(res.commands);
          setPeerCommands(
            res.commands.map((c) => ({
              id: c.id,
              label: c.label,
              confirmBeforeRun: c.confirmBeforeRun,
            }))
          );
        } else {
          await loadCommands();
        }
        showToast(
          t('tools.remoteCommandsSavedToast', { label: cleanLabel }),
          'success'
        );
        resetForm();
      } else {
        showToast(res.error || t('tools.remoteCommandsSaveFailed'), 'error');
      }
    } finally {
      setSaving(false);
    }
  };

  const handleMove = async (index: number, direction: -1 | 1) => {
    if (!canManage || saving) return;
    const targetIdx = index + direction;
    if (targetIdx < 0 || targetIdx >= hostCommands.length) return;
    const nextOrder = hostCommands.map((c) => c.id);
    const [moved] = nextOrder.splice(index, 1);
    nextOrder.splice(targetIdx, 0, moved);

    setSaving(true);
    try {
      const res = await reorderHostRemoteCommands(nextOrder);
      if (res.ok && res.commands) {
        setHostCommands(res.commands);
        setPeerCommands(
          res.commands.map((c) => ({
            id: c.id,
            label: c.label,
            confirmBeforeRun: c.confirmBeforeRun,
          }))
        );
      } else {
        showToast(res.error || t('tools.remoteCommandsSaveFailed'), 'error');
      }
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (cmd: HostRemoteCommand) => {
    if (!canManage || saving) return;
    setSaving(true);
    try {
      const res = await deleteHostRemoteCommand(cmd.id);
      if (res.ok) {
        if (res.commands) {
          setHostCommands(res.commands);
          setPeerCommands(
            res.commands.map((c) => ({
              id: c.id,
              label: c.label,
              confirmBeforeRun: c.confirmBeforeRun,
            }))
          );
        } else {
          await loadCommands();
        }
        if (editingId === cmd.id) {
          resetForm();
        }
        showToast(
          t('tools.remoteCommandsDeletedToast', { label: cmd.label }),
          'info'
        );
      } else {
        showToast(res.error || t('tools.remoteCommandsSaveFailed'), 'error');
      }
    } finally {
      setSaving(false);
    }
  };

  const confirmingCommand = confirmingId
    ? peerCommands.find((c) => c.id === confirmingId) || null
    : null;

  return (
    <div
      className="p-4 space-y-3"
      style={{ borderColor: 'var(--border)' }}
      data-testid="remote-commands-card"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <Terminal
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
              className="font-display text-sm font-semibold"
              style={{ color: 'var(--text-primary)' }}
            >
              {t('tools.remoteCommandsTitle')}
            </p>
            <p className="text-xs truncate" style={{ color: 'var(--text-tertiary)' }}>
              {t('tools.remoteCommandsDesc', { host: hostLabel })}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {canManage && onUpdateRoomSettings && (
            <button
              type="button"
              role="switch"
              aria-checked={allowRemoteHostCommands}
              aria-label={t('tools.remoteCommandsHostToggleAria')}
              data-testid="remote-commands-host-toggle"
              disabled={togglingSetting}
              onClick={() => void handleToggleHostOptIn()}
              className="ab-btn ab-btn-ghost h-9 px-3 text-xs shrink-0 gap-2"
            >
              <span>
                {allowRemoteHostCommands
                  ? t('common.enabled')
                  : t('common.disabled')}
              </span>
              <span
                aria-hidden="true"
                className={`w-7 h-4 rounded-full p-0.5 flex items-center transition-colors duration-150 ${
                  allowRemoteHostCommands ? 'bg-emerald-500' : 'bg-zinc-500/70'
                }`}
              >
                <span
                  className={`w-3 h-3 rounded-full bg-white shadow-sm transition-transform duration-150 ${
                    allowRemoteHostCommands ? 'translate-x-3' : 'translate-x-0'
                  }`}
                />
              </span>
            </button>
          )}
        </div>
      </div>

      {!allowRemoteHostCommands ? (
        <div
          className="flex items-center gap-2.5 px-3 py-2.5 rounded-lg text-xs"
          style={{
            background: 'var(--surface-alt)',
            border: '1px solid var(--border)',
            color: 'var(--text-secondary)',
          }}
        >
          <Lock className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          <span>
            {canManage
              ? t('tools.remoteCommandsDisabledHostHint')
              : t('tools.remoteCommandsDisabledPeerNotice', { host: hostLabel })}
          </span>
        </div>
      ) : peerCommands.length === 0 ? (
        <p className="text-xs" style={{ color: 'var(--text-tertiary)' }}>
          {canManage
            ? t('tools.remoteCommandsEmptyHost')
            : t('tools.remoteCommandsEmptyPeer', { host: hostLabel })}
        </p>
      ) : (
        <div className="space-y-2.5">
          <div className="flex flex-wrap gap-2" data-testid="remote-commands-list">
            {peerCommands.map((cmd) => {
              const isRunning = runningId === cmd.id;
              return (
                <button
                  key={cmd.id}
                  type="button"
                  disabled={!isConnected || Boolean(runningId)}
                  onClick={() => handleCommandClick(cmd)}
                  data-testid={`remote-command-run-${cmd.id}`}
                  className="ab-btn ab-btn-ghost h-9 px-3 text-xs gap-2"
                >
                  <Play className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                  <span>{isRunning ? t('tools.remoteCommandsRunning') : cmd.label}</span>
                  {cmd.confirmBeforeRun && (
                    <span
                      className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-medium"
                      style={{
                        background: 'var(--surface-alt)',
                        border: '1px solid var(--border)',
                        color: 'var(--text-secondary)',
                      }}
                    >
                      <ShieldAlert className="w-2.5 h-2.5" aria-hidden="true" />
                      {t('tools.remoteCommandsConfirmBadge')}
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          {confirmingCommand && (
            <div
              className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-lg text-xs"
              style={{
                background: 'var(--surface-alt)',
                border: '1px solid var(--border)',
                color: 'var(--text-primary)',
              }}
              data-testid="remote-command-confirm-bar"
            >
              <span>
                {t('tools.remoteCommandsConfirmPrompt', {
                  label: confirmingCommand.label,
                  host: hostLabel,
                })}
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setConfirmingId(null)}
                  className="ab-btn ab-btn-ghost h-8 px-3 text-xs"
                >
                  {t('common.cancel')}
                </button>
                <button
                  type="button"
                  onClick={() => void executeCommandById(confirmingCommand)}
                  data-testid="remote-command-confirm-submit"
                  className="ab-btn ab-btn-primary h-8 px-3 text-xs"
                >
                  {t('tools.remoteCommandsConfirmRun')}
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {canManage && (
        <div className="pt-1 space-y-3">
          <button
            type="button"
            onClick={() => setManagerOpen((prev) => !prev)}
            data-testid="remote-commands-manage-toggle"
            className="ab-btn ab-btn-ghost h-8 px-3 text-xs gap-1.5"
          >
            {managerOpen ? (
              <ChevronUp className="w-3.5 h-3.5" aria-hidden="true" />
            ) : (
              <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />
            )}
            <span>
              {managerOpen
                ? t('tools.remoteCommandsHideManager')
                : t('tools.remoteCommandsManage')}
            </span>
          </button>

          {managerOpen && (
            <div
              className="p-3 rounded-xl space-y-3"
              style={{
                background: 'var(--surface-alt)',
                border: '1px solid var(--border)',
              }}
              data-testid="remote-commands-editor"
            >
              <div className="flex flex-wrap items-center gap-2">
                <span
                  className="text-[11px] font-medium"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  {t('tools.remoteCommandsStarterTemplates')}
                </span>
                {starterTemplates.map((tpl) => (
                  <button
                    key={tpl.key}
                    type="button"
                    disabled={saving}
                    onClick={() => void handleAddStarterTemplate(tpl)}
                    data-testid={`remote-command-template-${tpl.key}`}
                    className="ab-btn ab-btn-ghost h-8 px-2.5 text-xs gap-1"
                  >
                    <Plus className="w-3 h-3" aria-hidden="true" />
                    <span>{getTemplateLabel(tpl.key)}</span>
                  </button>
                ))}
              </div>

              {hostCommands.length > 0 && (
                <ul className="space-y-1.5" data-testid="remote-commands-host-list">
                  {hostCommands.map((cmd, idx) => (
                    <li
                      key={cmd.id}
                      className="flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg text-xs"
                      style={{
                        background: 'var(--surface)',
                        border: '1px solid var(--border)',
                      }}
                    >
                      <div className="min-w-0">
                        <p
                          className="font-medium truncate"
                          style={{ color: 'var(--text-primary)' }}
                        >
                          {cmd.label}
                        </p>
                        <p
                          className="font-mono text-[11px] truncate"
                          style={{ color: 'var(--text-tertiary)' }}
                        >
                          {[cmd.command, ...cmd.args].join(' ')}
                        </p>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          disabled={saving || idx === 0}
                          onClick={() => void handleMove(idx, -1)}
                          aria-label={t('tools.remoteCommandsMoveUpAria', { label: cmd.label })}
                          className="ab-btn ab-btn-ghost h-8 w-8 p-0"
                        >
                          <ArrowUp className="w-3.5 h-3.5" aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          disabled={saving || idx === hostCommands.length - 1}
                          onClick={() => void handleMove(idx, 1)}
                          aria-label={t('tools.remoteCommandsMoveDownAria', { label: cmd.label })}
                          className="ab-btn ab-btn-ghost h-8 w-8 p-0"
                        >
                          <ArrowDown className="w-3.5 h-3.5" aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          disabled={saving}
                          onClick={() => handleStartEdit(cmd)}
                          aria-label={t('tools.remoteCommandsEditAria', { label: cmd.label })}
                          className="ab-btn ab-btn-ghost h-8 w-8 p-0"
                        >
                          <Pencil className="w-3.5 h-3.5" aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          disabled={saving}
                          onClick={() => void handleDelete(cmd)}
                          aria-label={t('tools.remoteCommandsDeleteAria', { label: cmd.label })}
                          className="ab-btn ab-btn-ghost h-8 w-8 p-0"
                        >
                          <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                        </button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}

              <form onSubmit={(e) => void handleSaveForm(e)} className="space-y-2.5">
                <p
                  className="text-xs font-semibold"
                  style={{ color: 'var(--text-primary)' }}
                >
                  {editingId
                    ? t('tools.remoteCommandsEditTitle')
                    : t('tools.remoteCommandsAddCustom')}
                </p>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <div className="space-y-1">
                    <label
                      htmlFor={labelInputId}
                      className="block text-[11px] font-medium"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      {t('tools.remoteCommandsLabelField')}
                    </label>
                    <input
                      id={labelInputId}
                      type="text"
                      value={draftLabel}
                      onChange={(e) => setDraftLabel(e.target.value)}
                      placeholder={t('tools.remoteCommandsLabelPlaceholder')}
                      maxLength={64}
                      required
                      data-testid="remote-command-label-input"
                      className="ab-input w-full h-9 px-3 text-xs"
                    />
                  </div>
                  <div className="space-y-1">
                    <label
                      htmlFor={commandInputId}
                      className="block text-[11px] font-medium"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      {t('tools.remoteCommandsExecutableField')}
                    </label>
                    <input
                      id={commandInputId}
                      type="text"
                      value={draftCommand}
                      onChange={(e) => setDraftCommand(e.target.value)}
                      placeholder={t('tools.remoteCommandsExecutablePlaceholder')}
                      maxLength={512}
                      required
                      data-testid="remote-command-executable-input"
                      className="ab-input w-full h-9 px-3 text-xs font-mono"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  <div className="sm:col-span-2 space-y-1">
                    <label
                      htmlFor={argsInputId}
                      className="block text-[11px] font-medium"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      {t('tools.remoteCommandsArgsField')}
                    </label>
                    <input
                      id={argsInputId}
                      type="text"
                      value={draftArgs}
                      onChange={(e) => setDraftArgs(e.target.value)}
                      placeholder={t('tools.remoteCommandsArgsPlaceholder')}
                      data-testid="remote-command-args-input"
                      className="ab-input w-full h-9 px-3 text-xs font-mono"
                    />
                  </div>
                  <div className="space-y-1">
                    <label
                      htmlFor={timeoutInputId}
                      className="block text-[11px] font-medium"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      {t('tools.remoteCommandsTimeoutField')}
                    </label>
                    <input
                      id={timeoutInputId}
                      type="number"
                      min={1}
                      max={60}
                      value={draftTimeoutSec}
                      onChange={(e) => setDraftTimeoutSec(e.target.value)}
                      data-testid="remote-command-timeout-input"
                      className="ab-input w-full h-9 px-3 text-xs"
                    />
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                  <label
                    htmlFor={confirmCheckboxId}
                    className="inline-flex items-center gap-2 text-xs cursor-pointer"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    <input
                      id={confirmCheckboxId}
                      type="checkbox"
                      checked={draftConfirmBeforeRun}
                      onChange={(e) => setDraftConfirmBeforeRun(e.target.checked)}
                      data-testid="remote-command-confirm-checkbox"
                      className="rounded"
                    />
                    <span>{t('tools.remoteCommandsConfirmBeforeRunField')}</span>
                  </label>

                  <div className="flex items-center gap-2">
                    {editingId && (
                      <button
                        type="button"
                        onClick={resetForm}
                        className="ab-btn ab-btn-ghost h-9 px-3 text-xs"
                      >
                        {t('common.cancel')}
                      </button>
                    )}
                    <button
                      type="submit"
                      disabled={saving || !draftLabel.trim() || !draftCommand.trim()}
                      data-testid="remote-command-save-btn"
                      className="ab-btn ab-btn-primary h-9 px-4 text-xs"
                    >
                      {t('common.save')}
                    </button>
                  </div>
                </div>
              </form>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
