'use strict';

const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

const DEFAULT_COMMAND_TIMEOUT_MS = 3500;

const VALID_PRESENTER_ACTIONS = new Set([
  'next_slide',
  'prev_slide',
  'start_presentation',
  'exit_presentation',
  'blank_screen',
]);

const VALID_REMOTE_KEYS = new Set([
  'escape',
  'space',
  'enter',
  'tab',
  'backspace',
  'up',
  'down',
  'left',
  'right',
]);

// Map presenter actions to fixed canonical key identifiers.
const PRESENTER_ACTION_TO_CANONICAL_KEY = Object.freeze({
  next_slide: 'right',
  prev_slide: 'left',
  start_presentation: 'f5',
  exit_presentation: 'escape',
  blank_screen: 'b',
});

// Fixed macOS System Events key codes (no shell interpolation).
const MAC_KEY_CODES = Object.freeze({
  escape: 53,
  space: 49,
  enter: 36,
  tab: 48,
  backspace: 51,
  up: 126,
  down: 125,
  left: 123,
  right: 124,
  f5: 96,
  b: 11,
});

// Fixed Windows SendKeys tokens (no shell interpolation).
const WIN_SENDKEYS = Object.freeze({
  escape: '{ESC}',
  space: ' ',
  enter: '{ENTER}',
  tab: '{TAB}',
  backspace: '{BACKSPACE}',
  up: '{UP}',
  down: '{DOWN}',
  left: '{LEFT}',
  right: '{RIGHT}',
  f5: '{F5}',
  b: 'b',
});

// Fixed Linux xdotool key symbols.
const LINUX_XDOTOOL_KEYS = Object.freeze({
  escape: 'Escape',
  space: 'space',
  enter: 'Return',
  tab: 'Tab',
  backspace: 'BackSpace',
  up: 'Up',
  down: 'Down',
  left: 'Left',
  right: 'Right',
  f5: 'F5',
  b: 'b',
});

// Fixed Linux evdev key codes for ydotool (press:1 release:0).
const LINUX_YDOTOOL_KEYCODES = Object.freeze({
  escape: 1,
  backspace: 14,
  tab: 15,
  enter: 28,
  b: 48,
  space: 57,
  f5: 63,
  up: 103,
  left: 105,
  right: 106,
  down: 108,
});

function normalizePresenterAction(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().toLowerCase();
  return VALID_PRESENTER_ACTIONS.has(cleaned) ? cleaned : null;
}

function normalizeRemoteKey(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().toLowerCase();
  return VALID_REMOTE_KEYS.has(cleaned) ? cleaned : null;
}

function defaultWhichSync(binary) {
  if (!binary || typeof binary !== 'string') return null;
  const pathEnv = process.env.PATH || '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const exts =
    process.platform === 'win32'
      ? (process.env.PATHEXT || '.EXE;.CMD;.BAT').split(';').filter(Boolean)
      : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, binary + ext);
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch {
        // continue searching PATH
      }
    }
  }
  return null;
}

function probeOsInputCapabilities({
  platform = process.platform,
  whichSync = defaultWhichSync,
} = {}) {
  if (platform === 'darwin') {
    const hasOsascript = Boolean(whichSync('osascript'));
    return {
      presenter: hasOsascript,
      keyboard: hasOsascript,
      platform: 'darwin',
      tool: hasOsascript ? 'osascript' : null,
    };
  }
  if (platform === 'linux') {
    let tool = null;
    if (whichSync('xdotool')) {
      tool = 'xdotool';
    } else if (whichSync('ydotool')) {
      tool = 'ydotool';
    }
    const available = Boolean(tool);
    return {
      presenter: available,
      keyboard: available,
      platform: 'linux',
      tool,
    };
  }
  if (platform === 'win32') {
    const psExe = whichSync('powershell.exe');
    const psFallback = psExe ? null : whichSync('powershell');
    const tool = psExe ? 'powershell.exe' : psFallback ? 'powershell' : null;
    const available = Boolean(tool);
    return {
      presenter: available,
      keyboard: available,
      platform: 'win32',
      tool,
    };
  }
  return {
    presenter: false,
    keyboard: false,
    platform: String(platform || 'unknown'),
    tool: null,
  };
}

function buildKeyCommand(canonicalKey, capabilities) {
  if (!capabilities || !capabilities.tool) {
    return null;
  }
  const { platform, tool } = capabilities;
  if (platform === 'darwin') {
    const keyCode = MAC_KEY_CODES[canonicalKey];
    if (typeof keyCode !== 'number') return null;
    return {
      file: 'osascript',
      args: ['-e', `tell application "System Events" to key code ${keyCode}`],
    };
  }
  if (platform === 'win32') {
    const sendKey = WIN_SENDKEYS[canonicalKey];
    if (typeof sendKey !== 'string') return null;
    const script = `Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait('${sendKey}')`;
    return {
      file: tool === 'powershell' ? 'powershell' : 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-Command', script],
    };
  }
  if (platform === 'linux') {
    if (tool === 'xdotool') {
      const sym = LINUX_XDOTOOL_KEYS[canonicalKey];
      if (!sym) return null;
      return {
        file: 'xdotool',
        args: ['key', '--clearmodifiers', sym],
      };
    }
    if (tool === 'ydotool') {
      const code = LINUX_YDOTOOL_KEYCODES[canonicalKey];
      if (typeof code !== 'number') return null;
      return {
        file: 'ydotool',
        args: ['key', `${code}:1`, `${code}:0`],
      };
    }
  }
  return null;
}

function isMacAccessibilityError(err, platform) {
  if (platform !== 'darwin' || !err) return false;
  const combined = `${err.stderr || ''} ${err.message || ''}`.toLowerCase();
  return (
    combined.includes('not allowed assistive access') ||
    combined.includes('assistive') ||
    combined.includes('accessibility') ||
    combined.includes('1002')
  );
}

function defaultExecFileAsync(file, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 256 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          err.stderr = stderr;
          return reject(err);
        }
        resolve(String(stdout || ''));
      },
    );
  });
}

function createOsInputController({
  platform = process.platform,
  whichSync = defaultWhichSync,
  execFileAsync = defaultExecFileAsync,
  commandTimeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
  now = () => Date.now(),
} = {}) {
  const capabilities = probeOsInputCapabilities({ platform, whichSync });

  function getCapabilities() {
    return { ...capabilities };
  }

  function buildState({ enabled = false } = {}) {
    return {
      enabled: Boolean(enabled),
      capabilities: getCapabilities(),
      updatedAt: now(),
    };
  }

  function buildDisabledState() {
    return buildState({ enabled: false });
  }

  async function dispatchCanonicalKey(canonicalKey) {
    if (!capabilities.presenter && !capabilities.keyboard) {
      return {
        ok: false,
        code: 'CAPABILITY_UNAVAILABLE',
        reason: 'capability_unavailable',
        message: 'Host input control tools are not available on this system',
      };
    }
    const spec = buildKeyCommand(canonicalKey, capabilities);
    if (!spec) {
      return {
        ok: false,
        code: 'CAPABILITY_UNAVAILABLE',
        reason: 'capability_unavailable',
        message: 'Host input control is not supported on this platform',
      };
    }
    try {
      await execFileAsync(spec.file, spec.args, commandTimeoutMs);
      return {
        ok: true,
        updatedAt: now(),
      };
    } catch (err) {
      if (isMacAccessibilityError(err, capabilities.platform)) {
        return {
          ok: false,
          code: 'PERMISSION_DENIED',
          reason: 'accessibility_permission_required',
          message:
            'macOS Accessibility permission is required. Grant access in System Settings > Privacy & Security > Accessibility.',
        };
      }
      return {
        ok: false,
        code: 'EXECUTION_FAILED',
        reason: 'execution_failed',
        message: 'Failed to dispatch remote input command on host',
      };
    }
  }

  async function executePresenterCommand(rawAction) {
    const action = normalizePresenterAction(rawAction);
    if (!action) {
      return {
        ok: false,
        code: 'INVALID_ARGUMENT',
        reason: 'invalid_action',
        message: 'Unsupported presenter action',
      };
    }
    const canonicalKey = PRESENTER_ACTION_TO_CANONICAL_KEY[action];
    const result = await dispatchCanonicalKey(canonicalKey);
    if (!result.ok) return result;
    return {
      ok: true,
      action,
      updatedAt: result.updatedAt,
    };
  }

  async function executeKeyAction(rawKey) {
    const key = normalizeRemoteKey(rawKey);
    if (!key) {
      return {
        ok: false,
        code: 'INVALID_ARGUMENT',
        reason: 'invalid_key',
        message: 'Unsupported remote key identifier',
      };
    }
    const result = await dispatchCanonicalKey(key);
    if (!result.ok) return result;
    return {
      ok: true,
      key,
      updatedAt: result.updatedAt,
    };
  }

  return {
    getCapabilities,
    buildState,
    buildDisabledState,
    executePresenterCommand,
    executeKeyAction,
  };
}

let sharedController = null;

function getOsInputController() {
  if (!sharedController) {
    sharedController = createOsInputController();
  }
  return sharedController;
}

function setOsInputControllerForTest(controller) {
  sharedController = controller || null;
}

module.exports = {
  VALID_PRESENTER_ACTIONS,
  VALID_REMOTE_KEYS,
  normalizePresenterAction,
  normalizeRemoteKey,
  probeOsInputCapabilities,
  buildKeyCommand,
  createOsInputController,
  getOsInputController,
  setOsInputControllerForTest,
};
