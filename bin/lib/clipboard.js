'use strict';

const { spawn } = require('node:child_process');
const os = require('node:os');
const { buildAuthHeaders, parseJsonResponse } = require('./httpHelpers');

const MAX_CLIPBOARD_BYTES = 256 * 1024;
const DEFAULT_CLIPBOARD_TIMEOUT_MS = 2000;

function selectClipboardCommands(
  platform = process.platform,
  env = process.env,
) {
  if (platform === 'darwin') {
    return [{ command: 'pbcopy', args: [] }];
  }
  if (platform === 'win32') {
    return [{ command: 'clip.exe', args: [] }];
  }
  const hasWayland = Boolean(
    env &&
    typeof env.WAYLAND_DISPLAY === 'string' &&
    env.WAYLAND_DISPLAY.trim(),
  );
  const hasX11 = Boolean(
    env && typeof env.DISPLAY === 'string' && env.DISPLAY.trim(),
  );
  const candidates = [];
  if (hasWayland) {
    candidates.push({ command: 'wl-copy', args: [] });
  }
  if (hasX11) {
    candidates.push(
      { command: 'xclip', args: ['-selection', 'clipboard'] },
      { command: 'xsel', args: ['--clipboard', '--input'] },
    );
  }
  return candidates;
}

function runClipboardCandidate(
  candidate,
  text,
  {
    spawnImpl = spawn,
    timeoutMs = DEFAULT_CLIPBOARD_TIMEOUT_MS,
    env = process.env,
  } = {},
) {
  return new Promise((resolve) => {
    let settled = false;
    let child;
    try {
      child = spawnImpl(candidate.command, candidate.args, {
        stdio: ['pipe', 'ignore', 'ignore'],
        shell: false,
        windowsHide: true,
        env,
      });
    } catch (err) {
      resolve({
        copied: false,
        command: candidate.command,
        reason: (err && err.code) || (err && err.message) || 'spawn failed',
      });
      return;
    }

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      try {
        child.kill?.('SIGKILL');
      } catch {}
      finish({
        copied: false,
        command: candidate.command,
        reason: `${candidate.command} timed out`,
      });
    }, timeoutMs);
    timer.unref?.();

    child.once('error', (err) => {
      finish({
        copied: false,
        command: candidate.command,
        reason: (err && err.code) || (err && err.message) || 'clipboard error',
      });
    });

    child.once('close', (code) => {
      if (code === 0) {
        finish({ copied: true, command: candidate.command, reason: null });
      } else {
        finish({
          copied: false,
          command: candidate.command,
          reason: `${candidate.command} exited with status ${code}`,
        });
      }
    });

    if (child.stdin) {
      child.stdin.on('error', () => {
        // Handled by child error/close events
      });
      try {
        child.stdin.end(String(text));
      } catch {
        // Handled by child error/close events
      }
    }
  });
}

async function copyTextToClipboard(text, options = {}) {
  if (typeof text !== 'string' || text.length === 0) {
    return {
      copied: false,
      command: null,
      reason: 'Clipboard text cannot be empty',
    };
  }

  const platform = options.platform || process.platform;
  const env = options.env || process.env;
  const spawnImpl = options.spawnImpl || spawn;
  const timeoutMs =
    typeof options.timeoutMs === 'number' && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_CLIPBOARD_TIMEOUT_MS;

  const candidates = selectClipboardCommands(platform, env);
  if (candidates.length === 0) {
    return {
      copied: false,
      command: null,
      reason: 'No graphical clipboard session detected',
    };
  }

  let lastFailure = null;
  for (const candidate of candidates) {
    const result = await runClipboardCandidate(candidate, text, {
      spawnImpl,
      timeoutMs,
      env,
    });
    if (result.copied) {
      return result;
    }
    lastFailure = result;
  }

  return (
    lastFailure || {
      copied: false,
      command: null,
      reason: 'No supported clipboard utility found',
    }
  );
}

async function readStdinText(stdin = process.stdin) {
  const chunks = [];
  let total = 0;

  for await (const chunk of stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_CLIPBOARD_BYTES) {
      throw new Error('Clipboard text exceeds the 256 KiB limit.');
    }
    chunks.push(buf);
  }

  return Buffer.concat(chunks, total).toString('utf8');
}

async function pushClipboardText(options) {
  const {
    baseUrl,
    text,
    sender = os.hostname(),
    pin = null,
    fetchImpl = fetch,
  } = options;

  if (typeof text !== 'string' || text.length === 0) {
    throw new Error('Clipboard text cannot be empty.');
  }

  if (Buffer.byteLength(text, 'utf8') > MAX_CLIPBOARD_BYTES) {
    throw new Error('Clipboard text exceeds the 256 KiB limit.');
  }

  const headers = buildAuthHeaders(pin, {
    'Content-Type': 'application/json',
  });

  const response = await fetchImpl(`${baseUrl}/api/clipboard`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      text,
      from: sender || os.hostname(),
    }),
  });

  return parseJsonResponse(response, 'Clipboard sync failed');
}

async function fetchClipboardHistory(options) {
  const { baseUrl, pin = null, fetchImpl = fetch } = options;

  const headers = buildAuthHeaders(pin, {
    Accept: 'application/json',
  });

  const response = await fetchImpl(`${baseUrl}/api/clipboard`, {
    method: 'GET',
    headers,
  });

  const payload = await parseJsonResponse(response, 'Clipboard fetch failed');

  const items = Array.isArray(payload && payload.items) ? payload.items : [];
  const latest =
    items.find(
      (item) =>
        item &&
        item.kind !== 'image' &&
        typeof item.text === 'string' &&
        item.text.length > 0,
    ) || null;

  return {
    items,
    latest,
  };
}

module.exports = {
  selectClipboardCommands,
  copyTextToClipboard,
  readStdinText,
  pushClipboardText,
  fetchClipboardHistory,
};
