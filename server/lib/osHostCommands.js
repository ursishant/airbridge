'use strict';

const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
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
const CUSTOM_COMMANDS_FILENAME = 'custom-commands.json';
const MAX_CUSTOM_COMMANDS = 32;
const DEFAULT_CUSTOM_COMMAND_TIMEOUT_MS = 10000;
const MAX_CUSTOM_COMMAND_TIMEOUT_MS = 30000;
const MAX_CUSTOM_COMMAND_NAME_LENGTH = 100;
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

function normalizeCustomCommandId(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim();
  return CUSTOM_COMMAND_ID_RE.test(cleaned) ? cleaned : null;
}

function validateCustomCommandEntry(entry, index, seenIds, warn) {
  const logWarn = typeof warn === 'function' ? warn : console.warn;
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    logWarn(
      `[osHostCommands] Skipping custom command at index ${index}: entry must be an object`,
    );
    return null;
  }

  const id = normalizeCustomCommandId(entry.id);
  if (!id) {
    logWarn(
      `[osHostCommands] Skipping custom command at index ${index}: invalid or missing id`,
    );
    return null;
  }
  if (seenIds.has(id)) {
    logWarn(`[osHostCommands] Skipping custom command "${id}": duplicate id`);
    return null;
  }

  const name = typeof entry.name === 'string' ? entry.name.trim() : '';
  if (!name || name.length > MAX_CUSTOM_COMMAND_NAME_LENGTH) {
    logWarn(
      `[osHostCommands] Skipping custom command "${id}": invalid or missing name`,
    );
    return null;
  }

  const executable =
    typeof entry.executable === 'string' ? entry.executable.trim() : '';
  if (
    !executable ||
    executable.includes('\0') ||
    !path.isAbsolute(executable)
  ) {
    logWarn(
      `[osHostCommands] Skipping custom command "${id}": executable must be an absolute path`,
    );
    return null;
  }

  if (!Array.isArray(entry.args)) {
    logWarn(
      `[osHostCommands] Skipping custom command "${id}": args must be a string array`,
    );
    return null;
  }
  const args = [];
  for (const arg of entry.args) {
    if (typeof arg !== 'string' || arg.includes('\0')) {
      logWarn(
        `[osHostCommands] Skipping custom command "${id}": all args must be valid strings`,
      );
      return null;
    }
    args.push(arg);
  }

  let confirm = true;
  if (entry.confirm !== undefined) {
    if (typeof entry.confirm !== 'boolean') {
      logWarn(
        `[osHostCommands] Skipping custom command "${id}": confirm must be a boolean`,
      );
      return null;
    }
    confirm = entry.confirm;
  }

  let timeoutMs = DEFAULT_CUSTOM_COMMAND_TIMEOUT_MS;
  if (entry.timeoutMs !== undefined) {
    if (
      typeof entry.timeoutMs !== 'number' ||
      !Number.isFinite(entry.timeoutMs) ||
      entry.timeoutMs <= 0
    ) {
      logWarn(
        `[osHostCommands] Skipping custom command "${id}": timeoutMs must be a positive number`,
      );
      return null;
    }
    timeoutMs = Math.min(
      Math.round(entry.timeoutMs),
      MAX_CUSTOM_COMMAND_TIMEOUT_MS,
    );
  }

  seenIds.add(id);
  return Object.freeze({
    id,
    name,
    executable,
    args: Object.freeze(args),
    confirm,
    timeoutMs,
  });
}

function loadCustomCommandsFromFile(filePath, { warn = console.warn } = {}) {
  if (!filePath || typeof filePath !== 'string') {
    return [];
  }
  const logWarn = typeof warn === 'function' ? warn : console.warn;

  let rawText;
  try {
    rawText = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return [];
    }
    logWarn(
      `[osHostCommands] Failed to read ${CUSTOM_COMMANDS_FILENAME}: ${err?.message || err}`,
    );
    return [];
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    logWarn(
      `[osHostCommands] Malformed JSON in ${CUSTOM_COMMANDS_FILENAME}: ${err?.message || err}`,
    );
    return [];
  }

  let rawList;
  if (Array.isArray(parsed)) {
    rawList = parsed;
  } else if (
    parsed &&
    typeof parsed === 'object' &&
    Array.isArray(parsed.commands)
  ) {
    rawList = parsed.commands;
  } else {
    logWarn(
      `[osHostCommands] Invalid ${CUSTOM_COMMANDS_FILENAME}: expected a JSON array or { "commands": [...] }`,
    );
    return [];
  }

  const seenIds = new Set();
  const commands = [];
  for (let i = 0; i < rawList.length; i += 1) {
    if (commands.length >= MAX_CUSTOM_COMMANDS) {
      logWarn(
        `[osHostCommands] Maximum of ${MAX_CUSTOM_COMMANDS} custom commands reached; ignoring remaining entries`,
      );
      break;
    }
    const validated = validateCustomCommandEntry(
      rawList[i],
      i,
      seenIds,
      logWarn,
    );
    if (validated) {
      commands.push(validated);
    }
  }

  return commands;
}

function toPublicCustomCommandMeta(cmd) {
  return {
    id: cmd.id,
    name: cmd.name,
    confirm: cmd.confirm !== false,
  };
}

function createRemoteHostCommandExecutor({
  platform = process.platform,
  whichSync = defaultWhichSync,
  execFileImpl = execFile,
  timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
  appDataDir = '',
  customCommandsPath = '',
  warn = console.warn,
} = {}) {
  const resolvedCustomPath =
    customCommandsPath ||
    (appDataDir ? path.join(appDataDir, CUSTOM_COMMANDS_FILENAME) : '');

  let customCommands = [];
  let customCommandMap = new Map();

  function reloadCustomCommands() {
    const loaded = resolvedCustomPath
      ? loadCustomCommandsFromFile(resolvedCustomPath, { warn })
      : [];
    customCommands = loaded;
    customCommandMap = new Map(loaded.map((cmd) => [cmd.id, cmd]));
    return customCommands.map(toPublicCustomCommandMeta);
  }

  reloadCustomCommands();

  function getSupportedPresets() {
    return probeRemoteHostCommandCapabilities({ platform, whichSync })
      .supportedPresets;
  }

  function getCustomCommands() {
    return customCommands.map(toPublicCustomCommandMeta);
  }

  function getCustomCommandById(rawId) {
    const id = normalizeCustomCommandId(rawId);
    if (!id) return null;
    return customCommandMap.get(id) || null;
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
          resolve({ preset, executedAt: Date.now() });
        },
      );
    });
  }

  function executeCustomCommand(rawId) {
    const cmd = getCustomCommandById(rawId);
    if (!cmd) {
      const err = new Error('Custom host command not found');
      err.code = 'CUSTOM_COMMAND_NOT_FOUND';
      return Promise.reject(err);
    }

    return new Promise((resolve, reject) => {
      execFileImpl(
        cmd.executable,
        [...cmd.args],
        {
          shell: false,
          timeout: cmd.timeoutMs,
          windowsHide: true,
        },
        (error) => {
          const executedAt = Date.now();
          if (!error) {
            resolve({
              success: true,
              commandId: cmd.id,
              exitCode: 0,
              executedAt,
            });
            return;
          }
          if (typeof error.code === 'number' && !error.killed) {
            resolve({
              success: error.code === 0,
              commandId: cmd.id,
              exitCode: error.code,
              executedAt,
            });
            return;
          }
          const wrapped = new Error(
            error.killed
              ? 'Custom host command timed out'
              : 'Failed to execute custom host command',
          );
          wrapped.code = error.killed ? 'COMMAND_TIMEOUT' : 'EXECUTION_FAILED';
          wrapped.cause = error;
          reject(wrapped);
        },
      );
    });
  }

  return {
    getSupportedPresets,
    getCustomCommands,
    getCustomCommandById,
    reloadCustomCommands,
    executePreset,
    executeCustomCommand,
    resolveCommandSpec: (preset) =>
      resolveCommandSpecForPreset(preset, { platform, whichSync }),
  };
}

module.exports = {
  VALID_HOST_COMMAND_PRESETS,
  PRESET_TO_SETTING_KEY,
  DEFAULT_REMOTE_HOST_COMMAND_PRESETS,
  DEFAULT_COMMAND_TIMEOUT_MS,
  CUSTOM_COMMANDS_FILENAME,
  MAX_CUSTOM_COMMANDS,
  DEFAULT_CUSTOM_COMMAND_TIMEOUT_MS,
  MAX_CUSTOM_COMMAND_TIMEOUT_MS,
  normalizeHostCommandPreset,
  normalizeRemoteHostCommandPresets,
  normalizeCustomCommandId,
  isPresetAllowedBySettings,
  resolveCommandSpecForPreset,
  probeRemoteHostCommandCapabilities,
  loadCustomCommandsFromFile,
  createRemoteHostCommandExecutor,
};
