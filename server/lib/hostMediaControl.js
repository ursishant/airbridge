const { execFile } = require('child_process');

const HOST_MEDIA_ACTIONS = Object.freeze([
  'play_pause',
  'next',
  'previous',
  'volume_up',
  'volume_down',
  'volume_mute',
]);

const VALID_HOST_MEDIA_ACTION_SET = new Set(HOST_MEDIA_ACTIONS);
const VOLUME_STEP_PERCENT = 5;
const DEFAULT_MEDIA_COMMAND_TIMEOUT_MS = 4000;

const DARWIN_COMMANDS = Object.freeze({
  play_pause: {
    command: 'osascript',
    args: [
      '-e',
      'if application "Spotify" is running then\ntell application "Spotify" to playpause\nelse if application "Music" is running then\ntell application "Music" to playpause\nelse\ntell application "System Events" to key code 49\nend if',
    ],
  },
  next: {
    command: 'osascript',
    args: [
      '-e',
      'if application "Spotify" is running then\ntell application "Spotify" to next track\nelse if application "Music" is running then\ntell application "Music" to next track\nelse\ntell application "System Events" to key code 124 using {command down}\nend if',
    ],
  },
  previous: {
    command: 'osascript',
    args: [
      '-e',
      'if application "Spotify" is running then\ntell application "Spotify" to previous track\nelse if application "Music" is running then\ntell application "Music" to previous track\nelse\ntell application "System Events" to key code 123 using {command down}\nend if',
    ],
  },
  volume_up: {
    command: 'osascript',
    args: [
      '-e',
      `set volume output volume ((output volume of (get volume settings)) + ${VOLUME_STEP_PERCENT})`,
    ],
  },
  volume_down: {
    command: 'osascript',
    args: [
      '-e',
      `set volume output volume ((output volume of (get volume settings)) - ${VOLUME_STEP_PERCENT})`,
    ],
  },
  volume_mute: {
    command: 'osascript',
    args: [
      '-e',
      'set volume output muted (not (output muted of (get volume settings)))',
    ],
  },
});

const LINUX_COMMANDS = Object.freeze({
  play_pause: { command: 'playerctl', args: ['play-pause'] },
  next: { command: 'playerctl', args: ['next'] },
  previous: { command: 'playerctl', args: ['previous'] },
  volume_up: {
    command: 'pactl',
    args: ['set-sink-volume', '@DEFAULT_SINK@', `+${VOLUME_STEP_PERCENT}%`],
  },
  volume_down: {
    command: 'pactl',
    args: ['set-sink-volume', '@DEFAULT_SINK@', `-${VOLUME_STEP_PERCENT}%`],
  },
  volume_mute: {
    command: 'pactl',
    args: ['set-sink-mute', '@DEFAULT_SINK@', 'toggle'],
  },
});

const WIN32_COMMANDS = Object.freeze({
  play_pause: {
    command: 'powershell',
    args: [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      '(New-Object -ComObject WScript.Shell).SendKeys([char]179)',
    ],
  },
  next: {
    command: 'powershell',
    args: [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      '(New-Object -ComObject WScript.Shell).SendKeys([char]176)',
    ],
  },
  previous: {
    command: 'powershell',
    args: [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      '(New-Object -ComObject WScript.Shell).SendKeys([char]177)',
    ],
  },
  volume_up: {
    command: 'powershell',
    args: [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      '(New-Object -ComObject WScript.Shell).SendKeys([char]175)',
    ],
  },
  volume_down: {
    command: 'powershell',
    args: [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      '(New-Object -ComObject WScript.Shell).SendKeys([char]174)',
    ],
  },
  volume_mute: {
    command: 'powershell',
    args: [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      '(New-Object -ComObject WScript.Shell).SendKeys([char]173)',
    ],
  },
});

function normalizeHostMediaAction(rawAction) {
  if (typeof rawAction !== 'string') return null;
  const trimmed = rawAction.trim().toLowerCase();
  return VALID_HOST_MEDIA_ACTION_SET.has(trimmed) ? trimmed : null;
}

function buildHostMediaCommand(rawAction, platform = process.platform) {
  const action = normalizeHostMediaAction(rawAction);
  if (!action) return null;

  let table = null;
  if (platform === 'darwin') {
    table = DARWIN_COMMANDS;
  } else if (platform === 'linux') {
    table = LINUX_COMMANDS;
  } else if (platform === 'win32') {
    table = WIN32_COMMANDS;
  } else {
    return null;
  }

  const spec = table[action];
  return spec ? { command: spec.command, args: [...spec.args] } : null;
}

function createHostMediaController({
  platform = process.platform,
  execFileImpl = execFile,
  timeoutMs = DEFAULT_MEDIA_COMMAND_TIMEOUT_MS,
} = {}) {
  function execute(rawAction) {
    const action = normalizeHostMediaAction(rawAction);
    if (!action) {
      return Promise.resolve({
        ok: false,
        action:
          typeof rawAction === 'string' ? rawAction.trim().slice(0, 40) : '',
        reason: 'invalid_action',
        message: 'Unsupported media action.',
      });
    }

    const spec = buildHostMediaCommand(action, platform);
    if (!spec) {
      return Promise.resolve({
        ok: false,
        action,
        reason: 'unsupported_platform',
        message: 'Remote media control is not supported on this host platform.',
      });
    }

    return new Promise((resolve) => {
      try {
        execFileImpl(
          spec.command,
          spec.args,
          { timeout: timeoutMs, windowsHide: true },
          (err) => {
            if (err) {
              resolve({
                ok: false,
                action,
                reason: 'command_failed',
                message: 'Host media command failed to execute.',
              });
              return;
            }
            resolve({ ok: true, action });
          },
        );
      } catch {
        resolve({
          ok: false,
          action,
          reason: 'command_failed',
          message: 'Host media command failed to execute.',
        });
      }
    });
  }

  return { execute };
}

const defaultHostMediaController = createHostMediaController();
let hostMediaActionExecutor = (action) =>
  defaultHostMediaController.execute(action);

function executeHostMediaAction(rawAction) {
  return hostMediaActionExecutor(rawAction);
}

function setHostMediaActionExecutor(fn) {
  hostMediaActionExecutor =
    typeof fn === 'function'
      ? fn
      : (action) => defaultHostMediaController.execute(action);
}

module.exports = {
  HOST_MEDIA_ACTIONS,
  VOLUME_STEP_PERCENT,
  normalizeHostMediaAction,
  buildHostMediaCommand,
  createHostMediaController,
  executeHostMediaAction,
  setHostMediaActionExecutor,
};
