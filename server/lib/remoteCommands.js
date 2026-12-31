const crypto = require('crypto');
const { spawn } = require('child_process');

const MAX_REMOTE_COMMANDS = 50;
const MAX_LABEL_LENGTH = 64;
const MAX_COMMAND_LENGTH = 512;
const MAX_ARGS = 32;
const MAX_ARG_LENGTH = 512;
const MIN_TIMEOUT_MS = 1000;
const MAX_TIMEOUT_MS = 60000;
const DEFAULT_TIMEOUT_MS = 15000;

const FORBIDDEN_OVERRIDE_QUERY_KEYS = new Set([
  'args',
  'arg',
  'command',
  'cmd',
  'env',
  'cwd',
  'shell',
  'timeoutms',
  'timeout',
]);

function stripControlChars(value) {
  if (typeof value !== 'string') return '';
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if ((code >= 0x00 && code <= 0x1f) || (code >= 0x7f && code <= 0x9f)) {
      continue;
    }
    out += value[i];
  }
  return out;
}

function hasControlOrNullChars(value) {
  if (typeof value !== 'string') return true;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 0x00 || (code >= 0x01 && code <= 0x1f) || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function generateRemoteCommandId() {
  return `cmd_${crypto.randomBytes(8).toString('hex')}`;
}

function normalizeTimeoutMs(value, fallback = DEFAULT_TIMEOUT_MS) {
  if (value === undefined || value === null || value === '') {
    return fallback;
  }
  const num = Number(value);
  if (!Number.isFinite(num)) {
    return null;
  }
  const rounded = Math.round(num);
  if (rounded < MIN_TIMEOUT_MS || rounded > MAX_TIMEOUT_MS) {
    return null;
  }
  return rounded;
}

function clampTimeoutMs(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return DEFAULT_TIMEOUT_MS;
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.round(num)));
}

function parseCommandAndArgs(rawCommand, rawArgs) {
  let command = '';
  let args = [];

  if (Array.isArray(rawCommand)) {
    if (rawCommand.length === 0) {
      return { error: 'Command must be a non-empty string or argument array' };
    }
    if (rawCommand.some((item) => typeof item !== 'string')) {
      return { error: 'Command array entries must be strings' };
    }
    command = rawCommand[0].trim();
    args = rawCommand.slice(1);
    if (rawArgs !== undefined) {
      if (
        !Array.isArray(rawArgs) ||
        rawArgs.some((a) => typeof a !== 'string')
      ) {
        return { error: 'args must be an array of strings' };
      }
      args = [...args, ...rawArgs];
    }
  } else if (typeof rawCommand === 'string') {
    command = rawCommand.trim();
    if (rawArgs !== undefined) {
      if (
        !Array.isArray(rawArgs) ||
        rawArgs.some((a) => typeof a !== 'string')
      ) {
        return { error: 'args must be an array of strings' };
      }
      args = [...rawArgs];
    }
  } else {
    return { error: 'Command must be a non-empty string or argument array' };
  }

  if (!command || command.length > MAX_COMMAND_LENGTH) {
    return {
      error: `Command must be between 1 and ${MAX_COMMAND_LENGTH} characters`,
    };
  }
  if (hasControlOrNullChars(command)) {
    return { error: 'Command contains invalid control characters' };
  }

  if (args.length > MAX_ARGS) {
    return { error: `Too many command arguments (max ${MAX_ARGS})` };
  }
  const cleanArgs = [];
  for (const arg of args) {
    if (arg.length > MAX_ARG_LENGTH) {
      return {
        error: `Command argument exceeds maximum length of ${MAX_ARG_LENGTH}`,
      };
    }
    if (hasControlOrNullChars(arg)) {
      return { error: 'Command argument contains invalid control characters' };
    }
    cleanArgs.push(arg);
  }

  return { command, args: cleanArgs };
}

function validateNewRemoteCommand(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { error: 'Invalid command payload' };
  }
  const rawLabel =
    typeof payload.label === 'string'
      ? stripControlChars(payload.label).trim()
      : '';
  if (!rawLabel || rawLabel.length > MAX_LABEL_LENGTH) {
    return {
      error: `Label must be between 1 and ${MAX_LABEL_LENGTH} characters`,
    };
  }

  const parsedCmd = parseCommandAndArgs(payload.command, payload.args);
  if (parsedCmd.error) {
    return { error: parsedCmd.error };
  }

  const timeoutMs = normalizeTimeoutMs(payload.timeoutMs, DEFAULT_TIMEOUT_MS);
  if (timeoutMs === null) {
    return {
      error: `timeoutMs must be between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS}`,
    };
  }

  const confirmBeforeRun = Boolean(payload.confirmBeforeRun === true);

  return {
    entry: {
      id: generateRemoteCommandId(),
      label: rawLabel,
      command: parsedCmd.command,
      args: parsedCmd.args,
      confirmBeforeRun,
      timeoutMs,
    },
  };
}

function validatePatchRemoteCommand(existing, payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { error: 'Invalid update payload' };
  }

  let label = existing.label;
  if (Object.hasOwn(payload, 'label')) {
    if (typeof payload.label !== 'string') {
      return { error: 'Label must be a string' };
    }
    const clean = stripControlChars(payload.label).trim();
    if (!clean || clean.length > MAX_LABEL_LENGTH) {
      return {
        error: `Label must be between 1 and ${MAX_LABEL_LENGTH} characters`,
      };
    }
    label = clean;
  }

  let command = existing.command;
  let args = Array.isArray(existing.args) ? [...existing.args] : [];
  if (Object.hasOwn(payload, 'command') || Object.hasOwn(payload, 'args')) {
    const rawCmd = Object.hasOwn(payload, 'command')
      ? payload.command
      : existing.command;
    const rawArgs = Object.hasOwn(payload, 'args')
      ? payload.args
      : Object.hasOwn(payload, 'command') && Array.isArray(payload.command)
        ? undefined
        : existing.args;
    const parsedCmd = parseCommandAndArgs(rawCmd, rawArgs);
    if (parsedCmd.error) {
      return { error: parsedCmd.error };
    }
    command = parsedCmd.command;
    args = parsedCmd.args;
  }

  let timeoutMs = clampTimeoutMs(existing.timeoutMs);
  if (Object.hasOwn(payload, 'timeoutMs')) {
    const parsedTimeout = normalizeTimeoutMs(payload.timeoutMs, null);
    if (parsedTimeout === null) {
      return {
        error: `timeoutMs must be between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS}`,
      };
    }
    timeoutMs = parsedTimeout;
  }

  let confirmBeforeRun = Boolean(existing.confirmBeforeRun);
  if (Object.hasOwn(payload, 'confirmBeforeRun')) {
    if (typeof payload.confirmBeforeRun !== 'boolean') {
      return { error: 'confirmBeforeRun must be a boolean' };
    }
    confirmBeforeRun = payload.confirmBeforeRun;
  }

  return {
    entry: {
      id: existing.id,
      label,
      command,
      args,
      confirmBeforeRun,
      timeoutMs,
    },
  };
}

function normalizePersistedRemoteCommand(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id =
    typeof raw.id === 'string' &&
    raw.id.trim().length > 0 &&
    raw.id.length <= 64
      ? raw.id.trim()
      : null;
  if (!id || hasControlOrNullChars(id)) return null;

  const label =
    typeof raw.label === 'string'
      ? stripControlChars(raw.label).trim().slice(0, MAX_LABEL_LENGTH)
      : '';
  if (!label) return null;

  const parsedCmd = parseCommandAndArgs(raw.command, raw.args);
  if (parsedCmd.error) return null;

  return {
    id,
    label,
    command: parsedCmd.command,
    args: parsedCmd.args,
    confirmBeforeRun: Boolean(raw.confirmBeforeRun === true),
    timeoutMs: clampTimeoutMs(raw.timeoutMs),
  };
}

function normalizePersistedRemoteCommands(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (out.length >= MAX_REMOTE_COMMANDS) break;
    const normalized = normalizePersistedRemoteCommand(item);
    if (!normalized || seen.has(normalized.id)) continue;
    seen.add(normalized.id);
    out.push(normalized);
  }
  return out;
}

function redactRemoteCommand(entry) {
  return {
    id: entry.id,
    label: entry.label,
    confirmBeforeRun: Boolean(entry.confirmBeforeRun),
  };
}

function redactRemoteCommands(list) {
  if (!Array.isArray(list)) return [];
  return list.map(redactRemoteCommand);
}

function hasForbiddenRunOverrides(req) {
  if (req.body !== undefined) {
    if (
      typeof req.body !== 'object' ||
      req.body === null ||
      Array.isArray(req.body) ||
      Object.keys(req.body).length > 0
    ) {
      return true;
    }
  }
  if (req.query && typeof req.query === 'object') {
    for (const key of Object.keys(req.query)) {
      if (FORBIDDEN_OVERRIDE_QUERY_KEYS.has(key.toLowerCase())) {
        return true;
      }
    }
  }
  return false;
}

function executeRemoteCommand(entry, options = {}) {
  const spawnImpl = options.spawnImpl || spawn;
  const timeoutMs = clampTimeoutMs(entry.timeoutMs);
  const startedAt = Date.now();

  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let killTimer = null;
    let hardKillTimer = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (killTimer) clearTimeout(killTimer);
      if (hardKillTimer) clearTimeout(hardKillTimer);
      resolve({
        ...result,
        durationMs: Math.max(0, Date.now() - startedAt),
      });
    };

    let child;
    try {
      child = spawnImpl(
        entry.command,
        Array.isArray(entry.args) ? entry.args : [],
        {
          shell: false,
          stdio: 'ignore',
          windowsHide: true,
        },
      );
    } catch (err) {
      finish({
        ok: false,
        exitCode: null,
        timedOut: false,
        spawnErrorCode: err && err.code ? String(err.code) : 'SPAWN_ERROR',
      });
      return;
    }

    killTimer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore if already exited
      }
      hardKillTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // Ignore if already exited
        }
        finish({
          ok: false,
          exitCode: null,
          timedOut: true,
        });
      }, 250);
      if (typeof hardKillTimer.unref === 'function') {
        hardKillTimer.unref();
      }
    }, timeoutMs);
    if (typeof killTimer.unref === 'function') {
      killTimer.unref();
    }

    child.on('error', (err) => {
      finish({
        ok: false,
        exitCode: null,
        timedOut,
        spawnErrorCode: err && err.code ? String(err.code) : 'SPAWN_ERROR',
      });
    });

    child.on('close', (code) => {
      if (timedOut) {
        finish({
          ok: false,
          exitCode: null,
          timedOut: true,
        });
        return;
      }
      const exitCode = typeof code === 'number' ? code : 1;
      finish({
        ok: exitCode === 0,
        exitCode,
        timedOut: false,
      });
    });
  });
}

module.exports = {
  MAX_REMOTE_COMMANDS,
  MAX_LABEL_LENGTH,
  MAX_COMMAND_LENGTH,
  MAX_ARGS,
  MAX_ARG_LENGTH,
  MIN_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
  DEFAULT_TIMEOUT_MS,
  generateRemoteCommandId,
  clampTimeoutMs,
  validateNewRemoteCommand,
  validatePatchRemoteCommand,
  normalizePersistedRemoteCommand,
  normalizePersistedRemoteCommands,
  redactRemoteCommand,
  redactRemoteCommands,
  hasForbiddenRunOverrides,
  executeRemoteCommand,
};
