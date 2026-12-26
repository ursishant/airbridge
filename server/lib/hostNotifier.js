'use strict';

const { execFile: defaultExecFile } = require('node:child_process');
const { openBrowserUrl: defaultOpenBrowserUrl } = require('./openBrowserUrl');

const DEFAULT_COOLDOWN_MS = 5000;
const DEFAULT_WAKE_COOLDOWN_MS = 10000;
const DEFAULT_TIMEOUT_MS = 3000;
const DEFAULT_MAX_IN_FLIGHT = 2;
const MAX_TITLE_LENGTH = 80;
const MAX_BODY_LENGTH = 180;
const MAX_COOLDOWN_ENTRIES = 200;

const MACOS_NOTIFICATION_SCRIPT_LINES = [
  'on run argv',
  'display notification (item 2 of argv) with title (item 1 of argv)',
  'end run',
];

const WINDOWS_NOTIFICATION_SCRIPT =
  'Add-Type -AssemblyName System.Windows.Forms; ' +
  '$n = New-Object System.Windows.Forms.NotifyIcon; ' +
  '$n.Icon = [System.Drawing.SystemIcons]::Information; ' +
  '$n.Visible = $true; ' +
  '$n.ShowBalloonTip(4000, $env:AIRBRIDGE_NOTIFY_TITLE, $env:AIRBRIDGE_NOTIFY_BODY, [System.Windows.Forms.ToolTipIcon]::Info); ' +
  'Start-Sleep -Milliseconds 200; ' +
  '$n.Dispose()';

function stripControlChars(input) {
  let out = '';
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      out += ' ';
    } else {
      out += input[i];
    }
  }
  return out;
}

function sanitizeNotificationText(
  value,
  { maxLength = MAX_BODY_LENGTH, secrets = [] } = {},
) {
  if (value === null || value === undefined) return '';
  let text = typeof value === 'string' ? value : String(value);
  text = stripControlChars(text).replace(/\s+/g, ' ').trim();

  if (Array.isArray(secrets)) {
    for (const secret of secrets) {
      if (typeof secret === 'string' && secret.length > 0) {
        text = text.split(secret).join('[redacted]');
      }
    }
  }

  const limit =
    Number.isInteger(maxLength) && maxLength > 0 ? maxLength : MAX_BODY_LENGTH;
  if (text.length > limit) {
    text =
      limit > 3
        ? `${text.slice(0, limit - 3).trimEnd()}...`
        : text.slice(0, limit);
  }
  return text;
}

function hasLinuxDisplay(env = process.env) {
  const hasX11 =
    typeof env?.DISPLAY === 'string' && env.DISPLAY.trim().length > 0;
  const hasWayland =
    typeof env?.WAYLAND_DISPLAY === 'string' &&
    env.WAYLAND_DISPLAY.trim().length > 0;
  return hasX11 || hasWayland;
}

function normalizePort(port) {
  const num = Number(port);
  if (!Number.isInteger(num) || num < 1 || num > 65535) {
    return null;
  }
  return num;
}

function buildPlatformNotificationCommand({
  platform = process.platform,
  env = process.env,
  title = 'AirBridge',
  body = '',
  secrets = [],
} = {}) {
  const safeTitle =
    sanitizeNotificationText(title, {
      maxLength: MAX_TITLE_LENGTH,
      secrets,
    }) || 'AirBridge';
  const safeBody = sanitizeNotificationText(body, {
    maxLength: MAX_BODY_LENGTH,
    secrets,
  });

  if (platform === 'darwin') {
    const args = [];
    for (const line of MACOS_NOTIFICATION_SCRIPT_LINES) {
      args.push('-e', line);
    }
    args.push('--', safeTitle, safeBody);
    return {
      command: 'osascript',
      args,
      env: { ...env },
      title: safeTitle,
      body: safeBody,
    };
  }

  if (platform === 'linux') {
    if (!hasLinuxDisplay(env)) {
      return null;
    }
    return {
      command: 'notify-send',
      args: ['--app-name=AirBridge', '--', safeTitle, safeBody],
      env: { ...env },
      title: safeTitle,
      body: safeBody,
    };
  }

  if (platform === 'win32') {
    return {
      command: 'powershell.exe',
      args: [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        WINDOWS_NOTIFICATION_SCRIPT,
      ],
      env: {
        ...env,
        AIRBRIDGE_NOTIFY_TITLE: safeTitle,
        AIRBRIDGE_NOTIFY_BODY: safeBody,
      },
      title: safeTitle,
      body: safeBody,
    };
  }

  return null;
}

function createHostNotifier(options = {}) {
  const {
    platform = process.platform,
    env = process.env,
    execFile = defaultExecFile,
    openBrowserUrl = defaultOpenBrowserUrl,
    getPort = () => 5050,
    getSecrets = () => [],
    enabled = true,
    autoOpenOnApproval = false,
    cooldownMs = DEFAULT_COOLDOWN_MS,
    wakeCooldownMs = DEFAULT_WAKE_COOLDOWN_MS,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxInFlight = DEFAULT_MAX_IN_FLIGHT,
    now = () => Date.now(),
  } = options;

  let notificationsEnabled = Boolean(enabled);
  let autoOpenEnabled = Boolean(autoOpenOnApproval);
  let commandUnavailable = false;
  let inFlightCount = 0;
  let lastWakeAt = 0;
  const lastSentByKey = new Map();

  function collectSecrets(extraSecrets) {
    const combined = [];
    if (typeof getSecrets === 'function') {
      try {
        const dynamicSecrets = getSecrets();
        if (Array.isArray(dynamicSecrets)) {
          for (const secret of dynamicSecrets) {
            if (typeof secret === 'string' && secret.length > 0) {
              combined.push(secret);
            }
          }
        }
      } catch {}
    }
    if (Array.isArray(extraSecrets)) {
      for (const secret of extraSecrets) {
        if (typeof secret === 'string' && secret.length > 0) {
          combined.push(secret);
        }
      }
    }
    return combined;
  }

  function pruneCooldownMap(currentNow) {
    if (lastSentByKey.size < MAX_COOLDOWN_ENTRIES) return;
    const cutoff = currentNow - Math.max(cooldownMs, 0);
    for (const [key, ts] of lastSentByKey.entries()) {
      if (ts <= cutoff) {
        lastSentByKey.delete(key);
      }
    }
    if (lastSentByKey.size >= MAX_COOLDOWN_ENTRIES) {
      const oldestKey = lastSentByKey.keys().next().value;
      if (oldestKey !== undefined) {
        lastSentByKey.delete(oldestKey);
      }
    }
  }

  function notify({
    title = 'AirBridge',
    body = '',
    senderKey = 'default',
    secrets = [],
    force = false,
  } = {}) {
    if (!notificationsEnabled) {
      return {
        dispatched: false,
        reason: 'disabled',
        promise: Promise.resolve({ ok: false, reason: 'disabled' }),
      };
    }

    if (commandUnavailable) {
      return {
        dispatched: false,
        reason: 'command_unavailable',
        promise: Promise.resolve({ ok: false, reason: 'command_unavailable' }),
      };
    }

    if (inFlightCount >= maxInFlight) {
      return {
        dispatched: false,
        reason: 'in_flight_limit',
        promise: Promise.resolve({ ok: false, reason: 'in_flight_limit' }),
      };
    }

    const currentNow = now();
    const normalizedKey =
      typeof senderKey === 'string' && senderKey.trim()
        ? senderKey.trim().toLowerCase().slice(0, 120)
        : 'default';

    if (!force && cooldownMs > 0) {
      const lastSentAt = lastSentByKey.get(normalizedKey);
      if (
        typeof lastSentAt === 'number' &&
        currentNow - lastSentAt < cooldownMs
      ) {
        return {
          dispatched: false,
          reason: 'rate_limited',
          promise: Promise.resolve({ ok: false, reason: 'rate_limited' }),
        };
      }
    }

    const combinedSecrets = collectSecrets(secrets);
    const cmdSpec = buildPlatformNotificationCommand({
      platform,
      env,
      title,
      body,
      secrets: combinedSecrets,
    });

    if (!cmdSpec) {
      return {
        dispatched: false,
        reason: 'unsupported_or_headless',
        promise: Promise.resolve({
          ok: false,
          reason: 'unsupported_or_headless',
        }),
      };
    }

    if (!cmdSpec.body && !cmdSpec.title) {
      return {
        dispatched: false,
        reason: 'empty_message',
        promise: Promise.resolve({ ok: false, reason: 'empty_message' }),
      };
    }

    pruneCooldownMap(currentNow);
    lastSentByKey.set(normalizedKey, currentNow);
    inFlightCount += 1;

    const effectiveTimeoutMs =
      Number.isFinite(timeoutMs) && timeoutMs > 0
        ? Math.floor(timeoutMs)
        : DEFAULT_TIMEOUT_MS;

    const promise = new Promise((resolve) => {
      let settled = false;
      let fallbackTimer = null;
      let child = null;

      const finish = (result) => {
        if (settled) return;
        settled = true;
        if (fallbackTimer) {
          clearTimeout(fallbackTimer);
          fallbackTimer = null;
        }
        inFlightCount = Math.max(0, inFlightCount - 1);
        resolve(result);
      };

      const onComplete = (err) => {
        if (err) {
          const code = err.code || null;
          if (code === 'ENOENT' || code === 'EACCES') {
            commandUnavailable = true;
          }
          finish({
            ok: false,
            errorCode: code,
            timedOut: Boolean(err.killed && err.signal),
          });
          return;
        }
        finish({ ok: true, errorCode: null, timedOut: false });
      };

      fallbackTimer = setTimeout(() => {
        fallbackTimer = null;
        try {
          child?.kill?.('SIGTERM');
        } catch {}
        finish({ ok: false, errorCode: 'ETIMEDOUT', timedOut: true });
      }, effectiveTimeoutMs + 50);
      fallbackTimer.unref?.();

      try {
        child = execFile(
          cmdSpec.command,
          cmdSpec.args,
          {
            env: cmdSpec.env,
            timeout: effectiveTimeoutMs,
            windowsHide: true,
          },
          onComplete,
        );
      } catch (err) {
        const code = err && err.code ? err.code : 'SPAWN_ERROR';
        if (code === 'ENOENT' || code === 'EACCES') {
          commandUnavailable = true;
        }
        finish({ ok: false, errorCode: code, timedOut: false });
      }
    });

    return {
      dispatched: true,
      command: cmdSpec.command,
      args: cmdSpec.args,
      title: cmdSpec.title,
      body: cmdSpec.body,
      promise,
    };
  }

  function maybeAutoOpenForApproval({ hasConnectedHost = false } = {}) {
    if (!autoOpenEnabled) {
      return { opened: false, reason: 'disabled' };
    }
    if (hasConnectedHost) {
      return { opened: false, reason: 'host_connected' };
    }

    const currentNow = now();
    if (
      wakeCooldownMs > 0 &&
      lastWakeAt > 0 &&
      currentNow - lastWakeAt < wakeCooldownMs
    ) {
      return { opened: false, reason: 'rate_limited' };
    }

    const port = normalizePort(
      typeof getPort === 'function' ? getPort() : getPort,
    );
    if (!port) {
      return { opened: false, reason: 'invalid_port' };
    }

    const url = `http://localhost:${port}`;
    lastWakeAt = currentNow;
    openBrowserUrl(url, { platform, execFile });
    return { opened: true, url };
  }

  return {
    notify,
    maybeAutoOpenForApproval,
    setEnabled(next) {
      notificationsEnabled = Boolean(next);
    },
    isEnabled() {
      return notificationsEnabled;
    },
    setAutoOpenOnApproval(next) {
      autoOpenEnabled = Boolean(next);
    },
    isAutoOpenOnApproval() {
      return autoOpenEnabled;
    },
    isCommandUnavailable() {
      return commandUnavailable;
    },
    getInFlightCount() {
      return inFlightCount;
    },
    resetAvailability() {
      commandUnavailable = false;
    },
  };
}

module.exports = {
  DEFAULT_COOLDOWN_MS,
  DEFAULT_WAKE_COOLDOWN_MS,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_MAX_IN_FLIGHT,
  MAX_TITLE_LENGTH,
  MAX_BODY_LENGTH,
  stripControlChars,
  sanitizeNotificationText,
  hasLinuxDisplay,
  buildPlatformNotificationCommand,
  createHostNotifier,
};
