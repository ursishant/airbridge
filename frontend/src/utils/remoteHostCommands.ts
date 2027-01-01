import { requestHostAction, type HostActionResult } from './hostActions.ts';

export type RemoteHostCommandPresetId = 'lock' | 'sleep' | 'display_off';

export interface RemoteHostCommandPresetFlags {
  lock: boolean;
  sleep: boolean;
  displayOff: boolean;
}

export const DEFAULT_REMOTE_HOST_COMMAND_PRESETS: Readonly<RemoteHostCommandPresetFlags> =
  Object.freeze({
    lock: false,
    sleep: false,
    displayOff: false,
  });

export const ALL_REMOTE_HOST_COMMAND_PRESETS: readonly RemoteHostCommandPresetId[] =
  Object.freeze(['lock', 'sleep', 'display_off']);

export interface RemoteHostCommandPresetMeta {
  id: RemoteHostCommandPresetId;
  settingKey: keyof RemoteHostCommandPresetFlags;
  isDestructive: boolean;
}

export const REMOTE_HOST_COMMAND_PRESET_META: readonly RemoteHostCommandPresetMeta[] =
  Object.freeze([
    { id: 'lock', settingKey: 'lock', isDestructive: false },
    { id: 'sleep', settingKey: 'sleep', isDestructive: true },
    { id: 'display_off', settingKey: 'displayOff', isDestructive: true },
  ]);

export function normalizeRemoteHostCommandPresets(
  raw?: Partial<RemoteHostCommandPresetFlags> | null
): RemoteHostCommandPresetFlags {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_REMOTE_HOST_COMMAND_PRESETS };
  }
  return {
    lock: raw.lock === true,
    sleep: raw.sleep === true,
    displayOff: raw.displayOff === true,
  };
}

export function normalizeSupportedHostCommandPresets(
  raw?: unknown
): RemoteHostCommandPresetId[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const allowed = new Set<string>(ALL_REMOTE_HOST_COMMAND_PRESETS);
  const out: RemoteHostCommandPresetId[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && allowed.has(item)) {
      const id = item as RemoteHostCommandPresetId;
      if (!out.includes(id)) {
        out.push(id);
      }
    }
  }
  return out;
}

export function isPresetEnabled(
  flags: RemoteHostCommandPresetFlags,
  preset: RemoteHostCommandPresetId
): boolean {
  switch (preset) {
    case 'lock':
      return flags.lock === true;
    case 'sleep':
      return flags.sleep === true;
    case 'display_off':
      return flags.displayOff === true;
  }
}

export function getEnabledSupportedPresets(
  flags: RemoteHostCommandPresetFlags,
  supportedPresets: readonly RemoteHostCommandPresetId[]
): RemoteHostCommandPresetId[] {
  const supportedSet = new Set(supportedPresets);
  return ALL_REMOTE_HOST_COMMAND_PRESETS.filter(
    (preset) => supportedSet.has(preset) && isPresetEnabled(flags, preset)
  );
}

export interface CustomHostCommand {
  id: string;
  name: string;
  confirm: boolean;
}

export function normalizeCustomHostCommands(raw?: unknown): CustomHostCommand[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const seen = new Set<string>();
  const out: CustomHostCommand[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      continue;
    }
    const candidate = item as {
      id?: unknown;
      name?: unknown;
      confirm?: unknown;
    };
    const id = typeof candidate.id === 'string' ? candidate.id.trim() : '';
    const name = typeof candidate.name === 'string' ? candidate.name.trim() : '';
    if (!id || !name || seen.has(id)) {
      continue;
    }
    seen.add(id);
    out.push({
      id,
      name,
      confirm: candidate.confirm !== false,
    });
  }
  return out;
}

export interface TriggerRemoteHostCommandOptions {
  fallbackError: string;
  forbiddenError: string;
  networkError: string;
  unavailableError: string;
  fetchImpl?: typeof fetch;
  headers?: Record<string, string>;
}

export interface TriggerRemoteHostCommandResponse {
  success?: boolean;
  preset?: RemoteHostCommandPresetId;
  executedAt?: number;
  code?: string;
  retryAfterMs?: number;
}

export interface TriggerCustomHostCommandResponse {
  success?: boolean;
  commandId?: string;
  exitCode?: number;
  executedAt?: number;
  code?: string;
  retryAfterMs?: number;
  error?: string;
}

export interface ReloadCustomHostCommandsResponse {
  success?: boolean;
  commands?: CustomHostCommand[];
  reloadedAt?: number;
  code?: string;
  error?: string;
}

export function triggerRemoteHostCommandPreset(
  preset: RemoteHostCommandPresetId,
  options: TriggerRemoteHostCommandOptions
): Promise<HostActionResult<TriggerRemoteHostCommandResponse>> {
  return requestHostAction<TriggerRemoteHostCommandResponse>(
    '/api/remote-commands/preset',
    { preset },
    options
  );
}

export function triggerCustomHostCommand(
  commandId: string,
  options: TriggerRemoteHostCommandOptions
): Promise<HostActionResult<TriggerCustomHostCommandResponse>> {
  return requestHostAction<TriggerCustomHostCommandResponse>(
    `/api/remote-commands/custom/${encodeURIComponent(commandId)}/run`,
    {},
    options
  );
}

export function reloadCustomHostCommands(
  options: TriggerRemoteHostCommandOptions
): Promise<HostActionResult<ReloadCustomHostCommandsResponse>> {
  return requestHostAction<ReloadCustomHostCommandsResponse>(
    '/api/remote-commands/custom/reload',
    {},
    options
  );
}
