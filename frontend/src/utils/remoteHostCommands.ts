import { getAuthHeaders } from './device.ts';
import { requestHostAction, type HostActionResult } from './hostActions.ts';
import { formatApiError, isFeatureUnavailableResponse } from './serverCapabilities.ts';
import { serverUrl } from './serverUrl.ts';

export type RemoteHostCommandPresetId = 'lock' | 'sleep' | 'display_off';

export interface RemoteHostCommandPresetFlags {
  lock: boolean;
  sleep: boolean;
  displayOff: boolean;
}

export interface RemoteHostCustomCommand {
  id: string;
  name: string;
  executable?: string;
  args?: string[];
  enabled: boolean;
  requireConfirm: boolean;
  timeoutMs?: number;
  createdAt?: number;
}

export interface RemoteHostCustomCommandInput {
  name: string;
  executable: string;
  args: string[];
  enabled: boolean;
  requireConfirm: boolean;
  timeoutMs: number;
}

export interface CustomCommandRunResult {
  success?: boolean;
  id: string;
  name: string;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  cancelled: boolean;
  truncated: boolean;
  durationMs: number;
  executedAt: number;
  code?: string;
  retryAfterMs?: number;
}

export interface CustomCommandSampleTemplate {
  key: string;
  name: string;
  executable: string;
  args: string[];
  requireConfirm: boolean;
  timeoutMs: number;
}

export const CUSTOM_COMMAND_DEFAULT_TIMEOUT_MS = 10_000;
export const CUSTOM_COMMAND_MIN_TIMEOUT_MS = 1_000;
export const CUSTOM_COMMAND_MAX_TIMEOUT_MS = 60_000;
export const CUSTOM_COMMAND_MAX_COUNT = 32;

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

export function clampCustomCommandTimeoutMs(raw?: number | null): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return CUSTOM_COMMAND_DEFAULT_TIMEOUT_MS;
  }
  const rounded = Math.round(raw);
  if (rounded < CUSTOM_COMMAND_MIN_TIMEOUT_MS) {
    return CUSTOM_COMMAND_MIN_TIMEOUT_MS;
  }
  if (rounded > CUSTOM_COMMAND_MAX_TIMEOUT_MS) {
    return CUSTOM_COMMAND_MAX_TIMEOUT_MS;
  }
  return rounded;
}

export function normalizeRemoteHostCustomCommands(
  raw?: unknown
): RemoteHostCustomCommand[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const seen = new Set<string>();
  const out: RemoteHostCustomCommand[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    const name = typeof rec.name === 'string' ? rec.name.trim() : '';
    if (!id || !name || seen.has(id)) continue;
    seen.add(id);
    const entry: RemoteHostCustomCommand = {
      id,
      name,
      enabled: rec.enabled === true,
      requireConfirm: rec.requireConfirm !== false,
    };
    if (typeof rec.executable === 'string' && rec.executable.trim()) {
      entry.executable = rec.executable.trim();
    }
    if (Array.isArray(rec.args)) {
      entry.args = rec.args.filter((a): a is string => typeof a === 'string');
    }
    if (typeof rec.timeoutMs === 'number' && Number.isFinite(rec.timeoutMs)) {
      entry.timeoutMs = clampCustomCommandTimeoutMs(rec.timeoutMs);
    }
    if (typeof rec.createdAt === 'number' && Number.isFinite(rec.createdAt)) {
      entry.createdAt = rec.createdAt;
    }
    out.push(entry);
    if (out.length >= CUSTOM_COMMAND_MAX_COUNT) break;
  }
  return out;
}

/**
 * Splits an argument string into an argv array with basic single/double quote
 * and backslash escape support. No shell expansion is ever performed.
 */
export function parseCustomCommandArgs(input: string): string[] {
  const args: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let hasToken = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < input.length) {
        current += input[i + 1];
        i += 1;
        hasToken = true;
      } else if (ch === quote) {
        quote = null;
      } else {
        current += ch;
        hasToken = true;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (ch === '\\' && i + 1 < input.length) {
      current += input[i + 1];
      i += 1;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        args.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }

  if (hasToken) {
    args.push(current);
  }
  return args;
}

export function formatCustomCommandArgs(args?: readonly string[] | null): string {
  if (!args || args.length === 0) return '';
  return args
    .map((arg) => {
      if (arg === '') return '""';
      if (/[\s"']/.test(arg)) {
        return `"${arg.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
      }
      return arg;
    })
    .join(' ');
}

export function formatCustomCommandPreview(
  cmd: Pick<RemoteHostCustomCommand, 'executable' | 'args'>
): string {
  if (!cmd.executable) return '';
  const formattedArgs = formatCustomCommandArgs(cmd.args);
  return formattedArgs ? `${cmd.executable} ${formattedArgs}` : cmd.executable;
}

export function formatCustomCommandDuration(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs < 0) return '0ms';
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
  return `${(durationMs / 1000).toFixed(1)}s`;
}

export function getSampleCustomCommandTemplates(
  platform?: string | null
): CustomCommandSampleTemplate[] {
  const normalized = (platform || '').toLowerCase();
  if (normalized === 'darwin' || normalized === 'macos') {
    return [
      {
        key: 'uptime',
        name: 'System Uptime',
        executable: '/usr/bin/uptime',
        args: [],
        requireConfirm: false,
        timeoutMs: 5_000,
      },
      {
        key: 'disk',
        name: 'Check Disk Space',
        executable: '/bin/df',
        args: ['-h'],
        requireConfirm: false,
        timeoutMs: 10_000,
      },
      {
        key: 'caffeinate',
        name: 'Keep Awake (5 min)',
        executable: '/usr/bin/caffeinate',
        args: ['-t', '300'],
        requireConfirm: true,
        timeoutMs: 10_000,
      },
    ];
  }
  if (normalized === 'win32' || normalized === 'windows') {
    return [
      {
        key: 'hostname',
        name: 'Show Hostname',
        executable: 'C:\\Windows\\System32\\hostname.exe',
        args: [],
        requireConfirm: false,
        timeoutMs: 5_000,
      },
      {
        key: 'ipconfig',
        name: 'Network Summary',
        executable: 'C:\\Windows\\System32\\ipconfig.exe',
        args: ['/all'],
        requireConfirm: false,
        timeoutMs: 10_000,
      },
      {
        key: 'tasklist',
        name: 'Running Processes',
        executable: 'C:\\Windows\\System32\\tasklist.exe',
        args: ['/FO', 'TABLE'],
        requireConfirm: false,
        timeoutMs: 10_000,
      },
    ];
  }
  return [
    {
      key: 'uptime',
      name: 'System Uptime',
      executable: '/usr/bin/uptime',
      args: ['-p'],
      requireConfirm: false,
      timeoutMs: 5_000,
    },
    {
      key: 'disk',
      name: 'Check Disk Space',
      executable: '/bin/df',
      args: ['-h'],
      requireConfirm: false,
      timeoutMs: 10_000,
    },
    {
      key: 'audio',
      name: 'Restart Audio Daemon',
      executable: '/usr/bin/systemctl',
      args: ['--user', 'restart', 'pipewire'],
      requireConfirm: true,
      timeoutMs: 15_000,
    },
  ];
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

export function triggerRemoteHostCommandPreset(
  preset: RemoteHostCommandPresetId,
  options: TriggerRemoteHostCommandOptions
): Promise<HostActionResult<TriggerRemoteHostCommandResponse>> {
  return requestHostAction<TriggerRemoteHostCommandResponse>(
    '/api/remote-commands/preset',
    { preset },
    {
      fallbackError: options.fallbackError,
      forbiddenError: options.forbiddenError,
      networkError: options.networkError,
      unavailableError: options.unavailableError,
      fetchImpl: options.fetchImpl,
      headers: options.headers,
    }
  );
}

async function requestCustomCommandEndpoint<T>(
  endpoint: string,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  payload: Record<string, unknown> | undefined,
  options: TriggerRemoteHostCommandOptions
): Promise<HostActionResult<T>> {
  const fetchFn = options.fetchImpl ?? fetch;
  const baseHeaders =
    payload !== undefined ? { 'Content-Type': 'application/json' } : undefined;
  const headers = options.headers ?? getAuthHeaders(baseHeaders);

  try {
    const res = await fetchFn(serverUrl(endpoint), {
      method,
      headers,
      body: payload !== undefined ? JSON.stringify(payload) : undefined,
    });
    const data = await res.json().catch(() => null);
    if (res.ok) {
      return {
        ok: true,
        status: res.status,
        data: (data ?? undefined) as T | undefined,
      };
    }
    if (isFeatureUnavailableResponse(res.status, data)) {
      return {
        ok: false,
        status: res.status,
        error: formatApiError({
          status: res.status,
          data,
          fallback: options.fallbackError,
          unavailableMessage: options.unavailableError,
        }),
      };
    }
    const serverError =
      data &&
      typeof data === 'object' &&
      typeof (data as { error?: unknown }).error === 'string'
        ? (data as { error: string }).error.trim()
        : '';
    if (serverError) {
      return {
        ok: false,
        status: res.status,
        error: formatApiError({
          status: res.status,
          data,
          fallback: options.fallbackError,
          unavailableMessage: options.unavailableError,
        }),
      };
    }
    if (res.status === 403 && options.forbiddenError) {
      return { ok: false, status: res.status, error: options.forbiddenError };
    }
    return { ok: false, status: res.status, error: options.fallbackError };
  } catch {
    return {
      ok: false,
      status: 0,
      error: options.networkError,
    };
  }
}

export interface CustomCommandMutationResponse {
  success?: boolean;
  command?: RemoteHostCustomCommand;
  commands?: RemoteHostCustomCommand[];
  deletedId?: string;
}

export function listCustomHostCommands(
  options: TriggerRemoteHostCommandOptions
): Promise<HostActionResult<{ commands: RemoteHostCustomCommand[] }>> {
  return requestCustomCommandEndpoint(
    '/api/remote-commands/custom',
    'GET',
    undefined,
    options
  );
}

export function createCustomHostCommand(
  input: RemoteHostCustomCommandInput,
  options: TriggerRemoteHostCommandOptions
): Promise<HostActionResult<CustomCommandMutationResponse>> {
  return requestCustomCommandEndpoint(
    '/api/remote-commands/custom',
    'POST',
    input as unknown as Record<string, unknown>,
    options
  );
}

export function updateCustomHostCommand(
  id: string,
  input: Partial<RemoteHostCustomCommandInput>,
  options: TriggerRemoteHostCommandOptions
): Promise<HostActionResult<CustomCommandMutationResponse>> {
  return requestCustomCommandEndpoint(
    `/api/remote-commands/custom/${encodeURIComponent(id)}`,
    'PUT',
    input as Record<string, unknown>,
    options
  );
}

export function deleteCustomHostCommand(
  id: string,
  options: TriggerRemoteHostCommandOptions
): Promise<HostActionResult<CustomCommandMutationResponse>> {
  return requestCustomCommandEndpoint(
    `/api/remote-commands/custom/${encodeURIComponent(id)}`,
    'DELETE',
    undefined,
    options
  );
}

export function runCustomHostCommand(
  id: string,
  options: TriggerRemoteHostCommandOptions
): Promise<HostActionResult<CustomCommandRunResult>> {
  return requestCustomCommandEndpoint(
    `/api/remote-commands/custom/${encodeURIComponent(id)}/run`,
    'POST',
    {},
    options
  );
}

export function stopCustomHostCommand(
  id: string,
  options: TriggerRemoteHostCommandOptions
): Promise<HostActionResult<{ success?: boolean; id?: string; stopped?: boolean }>> {
  return requestCustomCommandEndpoint(
    `/api/remote-commands/custom/${encodeURIComponent(id)}/stop`,
    'POST',
    {},
    options
  );
}
