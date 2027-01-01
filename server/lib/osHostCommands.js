'use strict';

const { execFile } = require('child_process');
const crypto = require('crypto');
const { whichSync: defaultWhichSync } = require('./whichSync');

const VALID_HOST_COMMAND_PRESETS = Object.freeze([
  'lock',
  'sleep',
  'display_off',
]);

const VALID_HOST_COMMAND_PRESET_SET = new Set(VALID_HOST_COMMAND_PRESETS);

const PRESET_TO_SETTING_KEY = Object.freeze({
  lock: 'lock',
  sleep: 'sleep',
  display_off: 'displayOff',
});

const DEFAULT_REMOTE_HOST_COMMAND_PRESETS = Object.freeze({
  lock: false,
  sleep: false,
  displayOff: false,
});

const DEFAULT_COMMAND_TIMEOUT_MS = 5000;
const MAX_CUSTOM_COMMANDS = 32;
const MAX_CUSTOM_COMMAND_NAME_LEN = 64;
const MAX_CUSTOM_COMMAND_EXECUTABLE_LEN = 512;
const MAX_CUSTOM_COMMAND_ARGS = 64;
const MAX_CUSTOM_COMMAND_ARG_LEN = 1024;
const DEFAULT_CUSTOM_COMMAND_TIMEOUT_MS = 10000;
const MIN_CUSTOM_COMMAND_TIMEOUT_MS = 1000;
const MAX_CUSTOM_COMMAND_TIMEOUT_MS = 60000;
const MAX_CUSTOM_COMMAND_OUTPUT_BYTES = 64 * 1024;
const CUSTOM_COMMAND_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

const MAC_CGSESSION_PATH =
  '/System/Library/CoreServices/Menu Extras/User.menu/Contents/Resources/CGSession';

// Fixed PowerShell snippet to power off monitors via Win32 SendMessage(HWND_BROADCAST, WM_SYSCOMMAND, SC_MONITORPOWER, 2).
// Hardcoded string with zero user input.
const WIN_DISPLAY_OFF_SCRIPT =
  'Add-Type -TypeDefinition \'using System; using System.Runtime.InteropServices; public class AirBridgeDisplay { [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam); }\'; [AirBridgeDisplay]::SendMessage([IntPtr](-1), 0x0112, [IntPtr]0xF170, [IntPtr]2) | Out-Null';

const MAC_LOCK_APPLESCRIPT =
  'tell application "System Events" to keystroke "q" using {control down, command down}';

function normalizeHostCommandPreset(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().toLowerCase();
  return VALID_HOST_COMMAND_PRESET_SET.has(cleaned) ? cleaned : null;
}

function normalizeRemoteHostCommandPresets(
  raw,
  fallback = DEFAULT_REMOTE_HOST_COMMAND_PRESETS,
) {
  const base =
    fallback && typeof fallback === 'object'
      ? fallback
      : DEFAULT_REMOTE_HOST_COMMAND_PRESETS;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      lock: base.lock === true,
      sleep: base.sleep === true,
      displayOff: base.displayOff === true,
    };
  }
  return {
    lock: typeof raw.lock === 'boolean' ? raw.lock : base.lock === true,
    sleep: typeof raw.sleep === 'boolean' ? raw.sleep : base.sleep === true,
    displayOff:
      typeof raw.displayOff === 'boolean'
        ? raw.displayOff
        : base.displayOff === true,
  };
}

function isPresetAllowedBySettings(roomSettings, preset) {
  const normalizedPreset = normalizeHostCommandPreset(preset);
  if (!normalizedPreset) return false;
  if (!roomSettings || roomSettings.allowRemoteHostCommands !== true) {
    return false;
  }
  const presets = normalizeRemoteHostCommandPresets(
    roomSettings.remoteHostCommandPresets,
  );
  const key = PRESET_TO_SETTING_KEY[normalizedPreset];
  return Boolean(key && presets[key] === true);
}

function resolveCommandSpecForPreset(
  preset,
  { platform = process.platform, whichSync = defaultWhichSync } = {},
) {
  const normalized = normalizeHostCommandPreset(preset);
  if (!normalized) return null;

  const findBin = (name) => whichSync(name, { platform });

  if (platform === 'darwin') {
    if (normalized === 'lock') {
      const cgSession = findBin(MAC_CGSESSION_PATH);
      if (cgSession) {
        return { file: cgSession, args: ['-suspend'] };
      }
      const osascript = findBin('osascript');
      if (osascript) {
        return { file: osascript, args: ['-e', MAC_LOCK_APPLESCRIPT] };
      }
      return null;
    }
    if (normalized === 'sleep') {
      const pmset = findBin('pmset');
      return pmset ? { file: pmset, args: ['sleepnow'] } : null;
    }
    if (normalized === 'display_off') {
      const pmset = findBin('pmset');
      return pmset ? { file: pmset, args: ['displaysleepnow'] } : null;
    }
    return null;
  }

  if (platform === 'win32') {
    if (normalized === 'lock') {
      const rundll = findBin('rundll32.exe') || findBin('rundll32');
      return rundll
        ? { file: rundll, args: ['user32.dll,LockWorkStation'] }
        : null;
    }
    if (normalized === 'sleep') {
      const rundll = findBin('rundll32.exe') || findBin('rundll32');
      return rundll
        ? { file: rundll, args: ['powrprof.dll,SetSuspendState', '0,1,0'] }
        : null;
    }
    if (normalized === 'display_off') {
      const ps = findBin('powershell.exe') || findBin('powershell');
      return ps
        ? {
            file: ps,
            args: [
              '-NoProfile',
              '-NonInteractive',
              '-Command',
              WIN_DISPLAY_OFF_SCRIPT,
            ],
          }
        : null;
    }
    return null;
  }

  if (platform === 'linux') {
    if (normalized === 'lock') {
      const loginctl = findBin('loginctl');
      if (loginctl) return { file: loginctl, args: ['lock-session'] };
      const xdgScreensaver = findBin('xdg-screensaver');
      if (xdgScreensaver) return { file: xdgScreensaver, args: ['lock'] };
      const gnomeScreensaver = findBin('gnome-screensaver-command');
      if (gnomeScreensaver) return { file: gnomeScreensaver, args: ['-l'] };
      const dmTool = findBin('dm-tool');
      if (dmTool) return { file: dmTool, args: ['lock'] };
      return null;
    }
    if (normalized === 'sleep') {
      const systemctl = findBin('systemctl');
      if (systemctl) return { file: systemctl, args: ['suspend'] };
      const loginctl = findBin('loginctl');
      if (loginctl) return { file: loginctl, args: ['suspend'] };
      return null;
    }
    if (normalized === 'display_off') {
      const xset = findBin('xset');
      if (xset) return { file: xset, args: ['dpms', 'force', 'off'] };
      const hyprctl = findBin('hyprctl');
      if (hyprctl) return { file: hyprctl, args: ['dispatch', 'dpms', 'off'] };
      const swaymsg = findBin('swaymsg');
      if (swaymsg)
        return { file: swaymsg, args: ['output', '*', 'dpms', 'off'] };
      return null;
    }
    return null;
  }

  return null;
}

function probeRemoteHostCommandCapabilities({
  platform = process.platform,
  whichSync = defaultWhichSync,
} = {}) {
  const supportedPresets = [];
  for (const preset of VALID_HOST_COMMAND_PRESETS) {
    if (resolveCommandSpecForPreset(preset, { platform, whichSync })) {
      supportedPresets.push(preset);
    }
  }
  return {
    platform: String(platform || 'unknown'),
    supportedPresets,
  };
}

function generateCustomCommandId() {
  return `cmd_${crypto.randomBytes(6).toString('hex')}`;
}

function clampCustomCommandTimeoutMs(raw) {
  const num = Number(raw);
  if (!Number.isFinite(num)) {
    return DEFAULT_CUSTOM_COMMAND_TIMEOUT_MS;
  }
  const rounded = Math.round(num);
  if (rounded < MIN_CUSTOM_COMMAND_TIMEOUT_MS) {
    return MIN_CUSTOM_COMMAND_TIMEOUT_MS;
  }
  if (rounded > MAX_CUSTOM_COMMAND_TIMEOUT_MS) {
    return MAX_CUSTOM_COMMAND_TIMEOUT_MS;
  }
  return rounded;
}

function hasNullByte(str) {
  return typeof str === 'string' && str.includes('\0');
}

function validateCustomCommandInput(raw, { partial = false } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Custom command payload must be an object.' };
  }

  const out = {};

  if (!partial || Object.hasOwn(raw, 'name')) {
    if (typeof raw.name !== 'string') {
      return { ok: false, error: 'Command name must be a non-empty string.' };
    }
    const name = raw.name.trim();
    if (!name || name.length > MAX_CUSTOM_COMMAND_NAME_LEN) {
      return {
        ok: false,
        error: `Command name must be between 1 and ${MAX_CUSTOM_COMMAND_NAME_LEN} characters.`,
      };
    }
    if (hasNullByte(name)) {
      return { ok: false, error: 'Command name contains invalid characters.' };
    }
    out.name = name;
  }

  if (!partial || Object.hasOwn(raw, 'executable')) {
    if (typeof raw.executable !== 'string') {
      return {
        ok: false,
        error: 'Executable path must be a non-empty string.',
      };
    }
    const executable = raw.executable.trim();
    if (!executable || executable.length > MAX_CUSTOM_COMMAND_EXECUTABLE_LEN) {
      return {
        ok: false,
        error: `Executable path must be between 1 and ${MAX_CUSTOM_COMMAND_EXECUTABLE_LEN} characters.`,
      };
    }
    if (hasNullByte(executable)) {
      return {
        ok: false,
        error: 'Executable path contains invalid characters.',
      };
    }
    out.executable = executable;
  }

  if (Object.hasOwn(raw, 'args')) {
    if (!Array.isArray(raw.args)) {
      return { ok: false, error: 'Arguments must be an array of strings.' };
    }
    if (raw.args.length > MAX_CUSTOM_COMMAND_ARGS) {
      return {
        ok: false,
        error: `Arguments list cannot exceed ${MAX_CUSTOM_COMMAND_ARGS} items.`,
      };
    }
    const args = [];
    for (const arg of raw.args) {
      if (typeof arg !== 'string') {
        return { ok: false, error: 'Every argument must be a string.' };
      }
      if (arg.length > MAX_CUSTOM_COMMAND_ARG_LEN || hasNullByte(arg)) {
        return {
          ok: false,
          error: `Each argument must be at most ${MAX_CUSTOM_COMMAND_ARG_LEN} characters without null bytes.`,
        };
      }
      args.push(arg);
    }
    out.args = args;
  } else if (!partial) {
    out.args = [];
  }

  if (Object.hasOwn(raw, 'enabled')) {
    if (typeof raw.enabled !== 'boolean') {
      return { ok: false, error: 'enabled must be a boolean.' };
    }
    out.enabled = raw.enabled;
  } else if (!partial) {
    out.enabled = true;
  }

  if (Object.hasOwn(raw, 'requireConfirm')) {
    if (typeof raw.requireConfirm !== 'boolean') {
      return { ok: false, error: 'requireConfirm must be a boolean.' };
    }
    out.requireConfirm = raw.requireConfirm;
  } else if (!partial) {
    out.requireConfirm = true;
  }

  if (Object.hasOwn(raw, 'timeoutMs')) {
    const num = Number(raw.timeoutMs);
    if (
      !Number.isFinite(num) ||
      num < MIN_CUSTOM_COMMAND_TIMEOUT_MS ||
      num > MAX_CUSTOM_COMMAND_TIMEOUT_MS
    ) {
      return {
        ok: false,
        error: `timeoutMs must be between ${MIN_CUSTOM_COMMAND_TIMEOUT_MS} and ${MAX_CUSTOM_COMMAND_TIMEOUT_MS}.`,
      };
    }
    out.timeoutMs = Math.round(num);
  } else if (!partial) {
    out.timeoutMs = DEFAULT_CUSTOM_COMMAND_TIMEOUT_MS;
  }

  return { ok: true, value: out };
}

function normalizeCustomCommand(raw, fallbackNow = Date.now()) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rawId = typeof raw.id === 'string' ? raw.id.trim() : '';
  const id = CUSTOM_COMMAND_ID_RE.test(rawId)
    ? rawId
    : generateCustomCommandId();
  const validated = validateCustomCommandInput({
    name: raw.name,
    executable: raw.executable,
    args: Array.isArray(raw.args) ? raw.args : [],
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : true,
    requireConfirm:
      typeof raw.requireConfirm === 'boolean' ? raw.requireConfirm : true,
    timeoutMs: clampCustomCommandTimeoutMs(raw.timeoutMs),
  });
  if (!validated.ok) return null;

  const createdAt =
    typeof raw.createdAt === 'number' &&
    Number.isFinite(raw.createdAt) &&
    raw.createdAt > 0
      ? Math.round(raw.createdAt)
      : fallbackNow;

  return {
    id,
    name: validated.value.name,
    executable: validated.value.executable,
    args: [...validated.value.args],
    enabled: validated.value.enabled,
    requireConfirm: validated.value.requireConfirm,
    timeoutMs: validated.value.timeoutMs,
    createdAt,
  };
}

function normalizeRemoteHostCustomCommands(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seenIds = new Set();
  for (const item of raw) {
    if (out.length >= MAX_CUSTOM_COMMANDS) break;
    const normalized = normalizeCustomCommand(item);
    if (!normalized || seenIds.has(normalized.id)) continue;
    seenIds.add(normalized.id);
    out.push(normalized);
  }
  return out;
}

function sanitizeCustomCommandForPeer(cmd) {
  return {
    id: cmd.id,
    name: cmd.name,
    enabled: Boolean(cmd.enabled),
    requireConfirm: Boolean(cmd.requireConfirm),
  };
}

function sanitizeCustomCommandsForPeer(commands, { enabledOnly = false } = {}) {
  const normalized = normalizeRemoteHostCustomCommands(commands);
  const list = enabledOnly ? normalized.filter((c) => c.enabled) : normalized;
  return list.map(sanitizeCustomCommandForPeer);
}

function sanitizeRoomSettingsForPeer(roomSettings) {
  if (!roomSettings || typeof roomSettings !== 'object') {
    return roomSettings;
  }
  return {
    ...roomSettings,
    remoteHostCustomCommands: sanitizeCustomCommandsForPeer(
      roomSettings.remoteHostCustomCommands,
    ),
  };
}

function createBoundedStreamCollector(
  maxBytes = MAX_CUSTOM_COMMAND_OUTPUT_BYTES,
) {
  const chunks = [];
  let bytes = 0;
  let truncated = false;

  return {
    push(chunk) {
      if (chunk === null || chunk === undefined) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      if (buf.length === 0) return;
      if (bytes >= maxBytes) {
        truncated = true;
        return;
      }
      const remaining = maxBytes - bytes;
      if (buf.length > remaining) {
        chunks.push(buf.subarray(0, remaining));
        bytes += remaining;
        truncated = true;
      } else {
        chunks.push(buf);
        bytes += buf.length;
      }
    },
    text() {
      return chunks.length > 0
        ? Buffer.concat(chunks, bytes).toString('utf8')
        : '';
    },
    isTruncated() {
      return truncated;
    },
  };
}

function createRemoteHostCommandExecutor({
  platform = process.platform,
  whichSync = defaultWhichSync,
  execFileImpl = execFile,
  timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
  maxOutputBytes = MAX_CUSTOM_COMMAND_OUTPUT_BYTES,
  now = () => Date.now(),
} = {}) {
  const activeCustomRuns = new Map();

  function getSupportedPresets() {
    return probeRemoteHostCommandCapabilities({ platform, whichSync })
      .supportedPresets;
  }

  function executePreset(rawPreset) {
    const preset = normalizeHostCommandPreset(rawPreset);
    if (!preset) {
      const err = new Error('Invalid host command preset');
      err.code = 'INVALID_PRESET';
      return Promise.reject(err);
    }

    const spec = resolveCommandSpecForPreset(preset, { platform, whichSync });
    if (!spec) {
      const err = new Error('Host command preset is not supported on this OS');
      err.code = 'PRESET_UNSUPPORTED';
      return Promise.reject(err);
    }

    return new Promise((resolve, reject) => {
      execFileImpl(
        spec.file,
        spec.args,
        {
          shell: false,
          timeout: timeoutMs,
          windowsHide: true,
        },
        (error) => {
          if (error) {
            const wrapped = new Error('Failed to execute host command preset');
            wrapped.code = 'EXECUTION_FAILED';
            wrapped.cause = error;
            reject(wrapped);
            return;
          }
          resolve({ preset, executedAt: now() });
        },
      );
    });
  }

  function isCustomCommandRunning(commandId) {
    return activeCustomRuns.has(commandId);
  }

  function stopCustomCommand(commandId) {
    const active = activeCustomRuns.get(commandId);
    if (!active) return false;
    active.cancel();
    return true;
  }

  function executeCustomCommand(command) {
    if (!command || typeof command !== 'object' || !command.executable) {
      const err = new Error('Invalid custom command');
      err.code = 'INVALID_COMMAND';
      return Promise.reject(err);
    }
    if (activeCustomRuns.has(command.id)) {
      const err = new Error('Custom command is already running');
      err.code = 'COMMAND_ALREADY_RUNNING';
      return Promise.reject(err);
    }

    const cmdTimeoutMs = clampCustomCommandTimeoutMs(command.timeoutMs);
    const args = Array.isArray(command.args) ? [...command.args] : [];
    const startedAt = now();
    const startHr = process.hrtime.bigint();

    return new Promise((resolve, reject) => {
      const stdoutCollector = createBoundedStreamCollector(maxOutputBytes);
      const stderrCollector = createBoundedStreamCollector(maxOutputBytes);
      let settled = false;
      let timedOut = false;
      let cancelled = false;
      let timeoutTimer = null;
      let forceKillTimer = null;
      let child = null;

      const clearTimers = () => {
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
          timeoutTimer = null;
        }
        if (forceKillTimer) {
          clearTimeout(forceKillTimer);
          forceKillTimer = null;
        }
      };

      const terminateChild = () => {
        if (!child || child.killed) return;
        try {
          child.kill('SIGTERM');
        } catch {}
        if (!forceKillTimer) {
          forceKillTimer = setTimeout(() => {
            try {
              child.kill('SIGKILL');
            } catch {}
          }, 500);
          if (typeof forceKillTimer.unref === 'function') {
            forceKillTimer.unref();
          }
        }
      };

      const finalize = (result) => {
        if (settled) return;
        settled = true;
        clearTimers();
        activeCustomRuns.delete(command.id);
        resolve(result);
      };

      const failSpawn = (error) => {
        if (settled) return;
        settled = true;
        clearTimers();
        activeCustomRuns.delete(command.id);
        const wrapped = new Error(
          error?.message || 'Failed to start custom command',
        );
        wrapped.code = 'EXECUTION_FAILED';
        wrapped.cause = error;
        wrapped.durationMs = Math.max(
          0,
          Number((process.hrtime.bigint() - startHr) / 1000000n),
        );
        wrapped.executedAt = startedAt;
        reject(wrapped);
      };

      try {
        child = execFileImpl(command.executable, args, {
          shell: false,
          windowsHide: true,
        });
      } catch (err) {
        failSpawn(err);
        return;
      }

      if (!child || typeof child.on !== 'function') {
        failSpawn(new Error('Invalid child process returned by execFile'));
        return;
      }

      activeCustomRuns.set(command.id, {
        cancel: () => {
          if (settled) return;
          cancelled = true;
          terminateChild();
        },
      });

      timeoutTimer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        terminateChild();
      }, cmdTimeoutMs);
      if (typeof timeoutTimer.unref === 'function') {
        timeoutTimer.unref();
      }

      if (child.stdout && typeof child.stdout.on === 'function') {
        child.stdout.on('data', (chunk) => stdoutCollector.push(chunk));
      }
      if (child.stderr && typeof child.stderr.on === 'function') {
        child.stderr.on('data', (chunk) => stderrCollector.push(chunk));
      }

      child.on('error', (err) => {
        failSpawn(err);
      });

      child.on('close', (code) => {
        const durationMs = Math.max(
          0,
          Number((process.hrtime.bigint() - startHr) / 1000000n),
        );
        const exitCode = typeof code === 'number' ? code : null;
        finalize({
          id: command.id,
          name: command.name,
          exitCode,
          stdout: stdoutCollector.text(),
          stderr: stderrCollector.text(),
          timedOut,
          cancelled,
          truncated:
            stdoutCollector.isTruncated() || stderrCollector.isTruncated(),
          durationMs,
          executedAt: startedAt,
        });
      });
    });
  }

  return {
    getSupportedPresets,
    executePreset,
    executeCustomCommand,
    stopCustomCommand,
    isCustomCommandRunning,
    resolveCommandSpec: (preset) =>
      resolveCommandSpecForPreset(preset, { platform, whichSync }),
  };
}

module.exports = {
  VALID_HOST_COMMAND_PRESETS,
  PRESET_TO_SETTING_KEY,
  DEFAULT_REMOTE_HOST_COMMAND_PRESETS,
  DEFAULT_COMMAND_TIMEOUT_MS,
  MAX_CUSTOM_COMMANDS,
  MAX_CUSTOM_COMMAND_NAME_LEN,
  MAX_CUSTOM_COMMAND_EXECUTABLE_LEN,
  MAX_CUSTOM_COMMAND_ARGS,
  MAX_CUSTOM_COMMAND_ARG_LEN,
  DEFAULT_CUSTOM_COMMAND_TIMEOUT_MS,
  MIN_CUSTOM_COMMAND_TIMEOUT_MS,
  MAX_CUSTOM_COMMAND_TIMEOUT_MS,
  MAX_CUSTOM_COMMAND_OUTPUT_BYTES,
  normalizeHostCommandPreset,
  normalizeRemoteHostCommandPresets,
  isPresetAllowedBySettings,
  generateCustomCommandId,
  clampCustomCommandTimeoutMs,
  validateCustomCommandInput,
  normalizeCustomCommand,
  normalizeRemoteHostCustomCommands,
  sanitizeCustomCommandForPeer,
  sanitizeCustomCommandsForPeer,
  sanitizeRoomSettingsForPeer,
  resolveCommandSpecForPreset,
  probeRemoteHostCommandCapabilities,
  createRemoteHostCommandExecutor,
};
