'use strict';

const { execFile: defaultExecFile } = require('node:child_process');

const DEFAULT_NOTIFY_TITLE = 'AirBridge';
const DEFAULT_NOTIFY_TIMEOUT_MS = 3000;

const MACOS_NOTIFY_SCRIPT = [
  'on run argv',
  '  display notification (item 2 of argv) with title (item 1 of argv)',
  'end run',
].join('\n');

const WINDOWS_TOAST_SCRIPT = [
  '$title = $env:AIRBRIDGE_NOTIFY_TITLE',
  '$body = $env:AIRBRIDGE_NOTIFY_BODY',
  '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null',
  '[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null',
  '$xml = New-Object Windows.Data.Xml.Dom.XmlDocument',
  '$escapedTitle = [System.Security.SecurityElement]::Escape($title)',
  '$escapedBody = [System.Security.SecurityElement]::Escape($body)',
  "$xml.LoadXml(\"<toast><visual><binding template='ToastText02'><text id='1'>$escapedTitle</text><text id='2'>$escapedBody</text></binding></visual></toast>\")",
  '$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)',
  "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('AirBridge').Show($toast)",
].join('\n');

function sanitizeNotificationText(raw, maxChars = 255) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw
    .trim()
    .replace(/[\p{Cc}\s]+/gu, ' ')
    .trim();
  if (!cleaned) return '';
  const chars = Array.from(cleaned);
  if (chars.length <= maxChars) return cleaned;
  if (maxChars <= 3) return chars.slice(0, maxChars).join('');
  return `${chars
    .slice(0, maxChars - 3)
    .join('')
    .trimEnd()}...`;
}

function buildNotificationCommand({
  platform = process.platform,
  title = DEFAULT_NOTIFY_TITLE,
  body = '',
  env = process.env,
} = {}) {
  const safeBody = sanitizeNotificationText(body, 255);
  if (!safeBody) return null;
  const safeTitle = sanitizeNotificationText(title, 64) || DEFAULT_NOTIFY_TITLE;

  if (platform === 'darwin') {
    return {
      command: 'osascript',
      args: ['-e', MACOS_NOTIFY_SCRIPT, safeTitle, safeBody],
      envOverrides: null,
    };
  }
  if (platform === 'linux') {
    const hasDisplay =
      typeof env?.DISPLAY === 'string' && env.DISPLAY.trim().length > 0;
    const hasWayland =
      typeof env?.WAYLAND_DISPLAY === 'string' &&
      env.WAYLAND_DISPLAY.trim().length > 0;
    if (!hasDisplay && !hasWayland) {
      return null;
    }
    return {
      command: 'notify-send',
      args: ['--app-name=AirBridge', '--', safeTitle, safeBody],
      envOverrides: null,
    };
  }
  if (platform === 'win32') {
    return {
      command: 'powershell.exe',
      args: [
        '-NoProfile',
        '-NonInteractive',
        '-WindowStyle',
        'Hidden',
        '-Command',
        WINDOWS_TOAST_SCRIPT,
      ],
      envOverrides: {
        AIRBRIDGE_NOTIFY_TITLE: safeTitle,
        AIRBRIDGE_NOTIFY_BODY: safeBody,
      },
    };
  }
  return null;
}

function sendOsNotification({
  title = DEFAULT_NOTIFY_TITLE,
  body = '',
  platform = process.platform,
  env = process.env,
  execFile = defaultExecFile,
  timeoutMs = DEFAULT_NOTIFY_TIMEOUT_MS,
} = {}) {
  const spec = buildNotificationCommand({ platform, title, body, env });
  if (!spec || typeof execFile !== 'function') {
    return false;
  }
  try {
    const child = execFile(
      spec.command,
      spec.args,
      {
        env: spec.envOverrides ? { ...env, ...spec.envOverrides } : env,
        timeout: timeoutMs,
        windowsHide: true,
      },
      () => {},
    );
    child?.unref?.();
    return true;
  } catch {
    return false;
  }
}

module.exports = {
  DEFAULT_NOTIFY_TITLE,
  DEFAULT_NOTIFY_TIMEOUT_MS,
  sanitizeNotificationText,
  buildNotificationCommand,
  sendOsNotification,
};
