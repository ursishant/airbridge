import { getAuthHeaders } from './device.ts';
import { formatApiError } from './serverCapabilities.ts';
import { serverUrl } from './serverUrl.ts';

export const MIN_REMOTE_COMMAND_TIMEOUT_MS = 1000;
export const MAX_REMOTE_COMMAND_TIMEOUT_MS = 60000;
export const DEFAULT_REMOTE_COMMAND_TIMEOUT_MS = 15000;

export interface PeerRemoteCommand {
  id: string;
  label: string;
  confirmBeforeRun: boolean;
}

export interface HostRemoteCommand extends PeerRemoteCommand {
  command: string;
  args: string[];
  timeoutMs: number;
}

export interface RemoteCommandStarterTemplate {
  key: 'lockScreen' | 'sleep';
  labelKey: 'tools.remoteCommandsTemplateLock' | 'tools.remoteCommandsTemplateSleep';
  command: string;
  args: string[];
  confirmBeforeRun: boolean;
  timeoutMs: number;
}

export interface RemoteCommandRunResult {
  ok: boolean;
  status: number;
  success: boolean;
  id?: string;
  label?: string;
  exitCode: number | null;
  timedOut: boolean;
  durationMs?: number;
  error?: string;
}

export function clampRemoteCommandTimeoutSeconds(seconds: number): number {
  if (!Number.isFinite(seconds)) {
    return DEFAULT_REMOTE_COMMAND_TIMEOUT_MS / 1000;
  }
  return Math.min(
    MAX_REMOTE_COMMAND_TIMEOUT_MS / 1000,
    Math.max(MIN_REMOTE_COMMAND_TIMEOUT_MS / 1000, Math.round(seconds))
  );
}

export function parseRemoteCommandArgsInput(raw: string): string[] {
  if (!raw || typeof raw !== 'string') return [];
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return [];
  if (lines.length > 1) {
    return lines;
  }
  return lines[0].split(/\s+/).filter((token) => token.length > 0);
}

export function formatRemoteCommandArgsInput(args: string[] | undefined): string {
  if (!Array.isArray(args) || args.length === 0) return '';
  if (args.some((arg) => /\s/.test(arg))) {
    return args.join('\n');
  }
  return args.join(' ');
}

export function getStarterCommandTemplates(platform?: string): RemoteCommandStarterTemplate[] {
  const normalized = (platform || '').toLowerCase();
  if (normalized === 'darwin' || normalized.includes('mac')) {
    return [
      {
        key: 'lockScreen',
        labelKey: 'tools.remoteCommandsTemplateLock',
        command: 'pmset',
        args: ['displaysleepnow'],
        confirmBeforeRun: false,
        timeoutMs: 10000,
      },
      {
        key: 'sleep',
        labelKey: 'tools.remoteCommandsTemplateSleep',
        command: 'pmset',
        args: ['sleepnow'],
        confirmBeforeRun: true,
        timeoutMs: 10000,
      },
    ];
  }
  if (normalized === 'win32' || normalized.includes('win')) {
    return [
      {
        key: 'lockScreen',
        labelKey: 'tools.remoteCommandsTemplateLock',
        command: 'rundll32.exe',
        args: ['user32.dll,LockWorkStation'],
        confirmBeforeRun: false,
        timeoutMs: 10000,
      },
      {
        key: 'sleep',
        labelKey: 'tools.remoteCommandsTemplateSleep',
        command: 'rundll32.exe',
        args: ['powrprof.dll,SetSuspendState', '0,1,0'],
        confirmBeforeRun: true,
        timeoutMs: 10000,
      },
    ];
  }
  return [
    {
      key: 'lockScreen',
      labelKey: 'tools.remoteCommandsTemplateLock',
      command: 'loginctl',
      args: ['lock-session'],
      confirmBeforeRun: false,
      timeoutMs: 10000,
    },
    {
      key: 'sleep',
      labelKey: 'tools.remoteCommandsTemplateSleep',
      command: 'systemctl',
      args: ['suspend'],
      confirmBeforeRun: true,
      timeoutMs: 10000,
    },
  ];
}

export async function fetchPeerRemoteCommands(
  fetchImpl: typeof fetch = fetch
): Promise<{ ok: boolean; enabled: boolean; commands: PeerRemoteCommand[] }> {
  try {
    const res = await fetchImpl(serverUrl('/api/remote-commands'), {
      method: 'GET',
      headers: getAuthHeaders(),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || typeof data !== 'object') {
      return { ok: false, enabled: false, commands: [] };
    }
    const commands = Array.isArray((data as { commands?: unknown }).commands)
      ? ((data as { commands: PeerRemoteCommand[] }).commands)
      : [];
    return {
      ok: true,
      enabled: Boolean((data as { enabled?: unknown }).enabled),
      commands,
    };
  } catch {
    return { ok: false, enabled: false, commands: [] };
  }
}

export async function fetchHostRemoteCommands(
  fetchImpl: typeof fetch = fetch
): Promise<{ ok: boolean; enabled: boolean; commands: HostRemoteCommand[]; error?: string }> {
  try {
    const res = await fetchImpl(serverUrl('/api/office/remote-commands'), {
      method: 'GET',
      headers: getAuthHeaders(),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || typeof data !== 'object') {
      return {
        ok: false,
        enabled: false,
        commands: [],
        error: formatApiError({
          status: res.status,
          data,
          fallback: 'Failed to load remote commands',
        }),
      };
    }
    const commands = Array.isArray((data as { commands?: unknown }).commands)
      ? ((data as { commands: HostRemoteCommand[] }).commands)
      : [];
    return {
      ok: true,
      enabled: Boolean((data as { enabled?: unknown }).enabled),
      commands,
    };
  } catch {
    return { ok: false, enabled: false, commands: [], error: 'Network error' };
  }
}

export async function createHostRemoteCommand(
  payload: {
    label: string;
    command: string;
    args: string[];
    confirmBeforeRun: boolean;
    timeoutMs: number;
  },
  fetchImpl: typeof fetch = fetch
): Promise<{ ok: boolean; command?: HostRemoteCommand; commands?: HostRemoteCommand[]; error?: string }> {
  try {
    const res = await fetchImpl(serverUrl('/api/office/remote-commands'), {
      method: 'POST',
      headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || typeof data !== 'object') {
      return {
        ok: false,
        error: formatApiError({
          status: res.status,
          data,
          fallback: 'Failed to save command',
        }),
      };
    }
    return {
      ok: true,
      command: (data as { command?: HostRemoteCommand }).command,
      commands: Array.isArray((data as { commands?: unknown }).commands)
        ? ((data as { commands: HostRemoteCommand[] }).commands)
        : undefined,
    };
  } catch {
    return { ok: false, error: 'Network error' };
  }
}

export async function updateHostRemoteCommand(
  id: string,
  payload: Partial<{
    label: string;
    command: string;
    args: string[];
    confirmBeforeRun: boolean;
    timeoutMs: number;
  }>,
  fetchImpl: typeof fetch = fetch
): Promise<{ ok: boolean; command?: HostRemoteCommand; commands?: HostRemoteCommand[]; error?: string }> {
  try {
    const res = await fetchImpl(
      serverUrl(`/api/office/remote-commands/${encodeURIComponent(id)}`),
      {
        method: 'PATCH',
        headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      }
    );
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || typeof data !== 'object') {
      return {
        ok: false,
        error: formatApiError({
          status: res.status,
          data,
          fallback: 'Failed to update command',
        }),
      };
    }
    return {
      ok: true,
      command: (data as { command?: HostRemoteCommand }).command,
      commands: Array.isArray((data as { commands?: unknown }).commands)
        ? ((data as { commands: HostRemoteCommand[] }).commands)
        : undefined,
    };
  } catch {
    return { ok: false, error: 'Network error' };
  }
}

export async function reorderHostRemoteCommands(
  order: string[],
  fetchImpl: typeof fetch = fetch
): Promise<{ ok: boolean; commands?: HostRemoteCommand[]; error?: string }> {
  try {
    const res = await fetchImpl(serverUrl('/api/office/remote-commands'), {
      method: 'PATCH',
      headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ order }),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || typeof data !== 'object') {
      return {
        ok: false,
        error: formatApiError({
          status: res.status,
          data,
          fallback: 'Failed to reorder commands',
        }),
      };
    }
    return {
      ok: true,
      commands: Array.isArray((data as { commands?: unknown }).commands)
        ? ((data as { commands: HostRemoteCommand[] }).commands)
        : undefined,
    };
  } catch {
    return { ok: false, error: 'Network error' };
  }
}

export async function deleteHostRemoteCommand(
  id: string,
  fetchImpl: typeof fetch = fetch
): Promise<{ ok: boolean; commands?: HostRemoteCommand[]; error?: string }> {
  try {
    const res = await fetchImpl(
      serverUrl(`/api/office/remote-commands/${encodeURIComponent(id)}`),
      {
        method: 'DELETE',
        headers: getAuthHeaders(),
      }
    );
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || typeof data !== 'object') {
      return {
        ok: false,
        error: formatApiError({
          status: res.status,
          data,
          fallback: 'Failed to delete command',
        }),
      };
    }
    return {
      ok: true,
      commands: Array.isArray((data as { commands?: unknown }).commands)
        ? ((data as { commands: HostRemoteCommand[] }).commands)
        : undefined,
    };
  } catch {
    return { ok: false, error: 'Network error' };
  }
}

export async function runPeerRemoteCommand(
  id: string,
  fetchImpl: typeof fetch = fetch
): Promise<RemoteCommandRunResult> {
  try {
    const res = await fetchImpl(
      serverUrl(`/api/remote-commands/${encodeURIComponent(id)}/run`),
      {
        method: 'POST',
        headers: getAuthHeaders(),
      }
    );
    const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    const timedOut = Boolean(data?.timedOut) || res.status === 504;
    const exitCode = typeof data?.exitCode === 'number' ? data.exitCode : null;
    const success = res.ok && Boolean(data?.success) && exitCode === 0;
    return {
      ok: res.ok,
      status: res.status,
      success,
      id: typeof data?.id === 'string' ? data.id : id,
      label: typeof data?.label === 'string' ? data.label : undefined,
      exitCode,
      timedOut,
      durationMs: typeof data?.durationMs === 'number' ? data.durationMs : undefined,
      error: res.ok
        ? undefined
        : formatApiError({
            status: res.status,
            data,
            fallback: timedOut ? 'Command timed out' : 'Failed to run command',
          }),
    };
  } catch {
    return {
      ok: false,
      status: 0,
      success: false,
      exitCode: null,
      timedOut: false,
      error: 'Network error',
    };
  }
}
