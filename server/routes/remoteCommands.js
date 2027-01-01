'use strict';

const express = require('express');
const {
  normalizeHostCommandPreset,
  normalizeRemoteHostCommandPresets,
  PRESET_TO_SETTING_KEY,
  MAX_CUSTOM_COMMANDS,
  generateCustomCommandId,
  validateCustomCommandInput,
  normalizeRemoteHostCustomCommands,
  sanitizeCustomCommandsForPeer,
  createRemoteHostCommandExecutor,
} = require('../lib/osHostCommands');
const {
  isHostRequest,
  getNormalizedRemoteAddress,
  getClientDeviceId,
  recordSecurityEvent,
} = require('../middleware/auth');

const DEFAULT_PRESET_COOLDOWN_MS = 5000;
const DEFAULT_RATE_LIMIT_WINDOW_MS = 60 * 1000;
const DEFAULT_RATE_LIMIT_MAX_REQUESTS = 6;

function createRemoteCommandsRouter(options = {}) {
  const {
    stateStore,
    executor = createRemoteHostCommandExecutor(),
    broadcast = null,
    recordSecurityEvent: recordEvent = recordSecurityEvent,
    cooldownMs = DEFAULT_PRESET_COOLDOWN_MS,
    rateLimitWindowMs = DEFAULT_RATE_LIMIT_WINDOW_MS,
    rateLimitMaxRequests = DEFAULT_RATE_LIMIT_MAX_REQUESTS,
    now = () => Date.now(),
  } = options;

  const router = express.Router();
  const lastPresetExecutedAt = new Map();
  const clientRequestTimestamps = new Map();

  function getCustomCommands(state) {
    if (!state.roomSettings || typeof state.roomSettings !== 'object') {
      state.roomSettings = {};
    }
    const normalized = normalizeRemoteHostCustomCommands(
      state.roomSettings.remoteHostCustomCommands,
    );
    state.roomSettings.remoteHostCustomCommands = normalized;
    return normalized;
  }

  function broadcastRoomSettings(state) {
    if (typeof broadcast === 'function') {
      broadcast({
        type: 'room_settings_updated',
        roomSettings: state.roomSettings,
      });
    }
  }

  function checkAndRecordClientRateLimit(clientKey, timestamp) {
    const windowStart = timestamp - rateLimitWindowMs;
    const prev = clientRequestTimestamps.get(clientKey) || [];
    const recent = prev.filter((ts) => ts > windowStart);
    if (recent.length >= rateLimitMaxRequests) {
      clientRequestTimestamps.set(clientKey, recent);
      const oldest = recent[0];
      const retryAfterMs = Math.max(
        1000,
        oldest + rateLimitWindowMs - timestamp,
      );
      return { allowed: false, retryAfterMs };
    }
    recent.push(timestamp);
    clientRequestTimestamps.set(clientKey, recent);
    // Keep map bounded in long-lived rooms
    if (clientRequestTimestamps.size > 512) {
      for (const [key, list] of clientRequestTimestamps.entries()) {
        if (!list.length || list[list.length - 1] <= windowStart) {
          clientRequestTimestamps.delete(key);
        }
      }
    }
    return { allowed: true, retryAfterMs: 0 };
  }

  router.post('/preset', async (req, res) => {
    const ip = getNormalizedRemoteAddress(req);
    const deviceId = getClientDeviceId(req) || 'unknown';
    const clientKey = `${ip}|${deviceId}`;
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const rawPreset = body.preset;
    const preset = normalizeHostCommandPreset(rawPreset);

    if (!preset) {
      recordEvent('remote_host_command_rejected', {
        ip,
        detail: `Invalid preset requested by ${deviceId.slice(0, 24)}`,
      });
      return res.status(400).json({
        code: 'INVALID_PRESET',
        error: 'Invalid preset. Must be one of: lock, sleep, display_off.',
      });
    }

    const state = stateStore.getState();
    const roomSettings = state?.roomSettings || {};
    if (roomSettings.allowRemoteHostCommands !== true) {
      recordEvent('remote_host_command_rejected', {
        ip,
        detail: `Preset "${preset}" blocked (remote host commands disabled) for ${deviceId.slice(0, 24)}`,
      });
      return res.status(403).json({
        code: 'REMOTE_HOST_COMMANDS_DISABLED',
        error: 'Remote host commands are disabled by the host.',
      });
    }

    const presets = normalizeRemoteHostCommandPresets(
      roomSettings.remoteHostCommandPresets,
    );
    const settingKey = PRESET_TO_SETTING_KEY[preset];
    if (!settingKey || presets[settingKey] !== true) {
      recordEvent('remote_host_command_rejected', {
        ip,
        detail: `Preset "${preset}" blocked (preset disabled) for ${deviceId.slice(0, 24)}`,
      });
      return res.status(403).json({
        code: 'PRESET_DISABLED',
        error: 'This remote host command preset is not enabled by the host.',
      });
    }

    const ts = now();
    const rateCheck = checkAndRecordClientRateLimit(clientKey, ts);
    if (!rateCheck.allowed) {
      const retrySec = Math.max(1, Math.ceil(rateCheck.retryAfterMs / 1000));
      res.set('Retry-After', String(retrySec));
      recordEvent('remote_host_command_rate_limited', {
        ip,
        detail: `Rate limit exceeded for preset "${preset}" by ${deviceId.slice(0, 24)}`,
      });
      return res.status(429).json({
        code: 'RATE_LIMITED',
        error:
          'Too many remote host command requests. Please wait and try again.',
        retryAfterMs: rateCheck.retryAfterMs,
      });
    }

    const lastExec = lastPresetExecutedAt.get(preset) || 0;
    if (cooldownMs > 0 && lastExec > 0 && ts - lastExec < cooldownMs) {
      const retryAfterMs = Math.max(1, cooldownMs - (ts - lastExec));
      const retrySec = Math.max(1, Math.ceil(retryAfterMs / 1000));
      res.set('Retry-After', String(retrySec));
      recordEvent('remote_host_command_rate_limited', {
        ip,
        detail: `Cooldown active for preset "${preset}" (${retrySec}s remaining) by ${deviceId.slice(0, 24)}`,
      });
      return res.status(429).json({
        code: 'PRESET_COOLDOWN',
        error: 'Please wait before triggering this command again.',
        retryAfterMs,
      });
    }

    const supported = executor.getSupportedPresets();
    if (!Array.isArray(supported) || !supported.includes(preset)) {
      recordEvent('remote_host_command_rejected', {
        ip,
        detail: `Preset "${preset}" unsupported on host OS (requested by ${deviceId.slice(0, 24)})`,
      });
      return res.status(501).json({
        code: 'PRESET_UNSUPPORTED',
        error: 'This preset is not supported on this host.',
      });
    }

    lastPresetExecutedAt.set(preset, ts);

    try {
      const result = await executor.executePreset(preset);
      recordEvent('remote_host_command_executed', {
        ip,
        detail: `Executed host preset "${preset}" requested by ${deviceId.slice(0, 24)}`,
      });
      return res.json({
        success: true,
        preset,
        executedAt: result?.executedAt || ts,
      });
    } catch (err) {
      if (err && err.code === 'PRESET_UNSUPPORTED') {
        recordEvent('remote_host_command_rejected', {
          ip,
          detail: `Preset "${preset}" unsupported on host OS (requested by ${deviceId.slice(0, 24)})`,
        });
        return res.status(501).json({
          code: 'PRESET_UNSUPPORTED',
          error: 'This preset is not supported on this host.',
        });
      }
      recordEvent('remote_host_command_failed', {
        ip,
        detail: `Failed to execute host preset "${preset}" for ${deviceId.slice(0, 24)}`,
      });
      return res.status(500).json({
        code: 'EXECUTION_FAILED',
        error: 'Failed to run host command preset.',
      });
    }
  });

  // List custom commands: verified host gets full definitions; peers get sanitized enabled labels
  router.get('/custom', (req, res) => {
    const state = stateStore.getState();
    const commands = getCustomCommands(state);
    if (isHostRequest(req, true)) {
      return res.json({ commands });
    }
    if (state?.roomSettings?.allowRemoteHostCommands !== true) {
      return res.json({ commands: [] });
    }
    return res.json({
      commands: sanitizeCustomCommandsForPeer(commands, { enabledOnly: true }),
    });
  });

  // Create custom command (strictly host-only)
  router.post('/custom', async (req, res) => {
    const ip = getNormalizedRemoteAddress(req);
    const deviceId = getClientDeviceId(req) || 'unknown';
    if (!isHostRequest(req, true)) {
      recordEvent('remote_host_command_rejected', {
        ip,
        detail: `Unauthorized custom command create attempt by ${deviceId.slice(0, 24)}`,
      });
      return res.status(403).json({
        code: 'HOST_ONLY',
        error: 'Only the host machine can manage custom commands.',
      });
    }

    const state = stateStore.getState();
    const commands = getCustomCommands(state);
    if (commands.length >= MAX_CUSTOM_COMMANDS) {
      return res.status(400).json({
        code: 'MAX_CUSTOM_COMMANDS_REACHED',
        error: `Maximum of ${MAX_CUSTOM_COMMANDS} custom commands reached.`,
      });
    }

    const validated = validateCustomCommandInput(req.body, { partial: false });
    if (!validated.ok) {
      return res.status(400).json({
        code: 'INVALID_CUSTOM_COMMAND',
        error: validated.error,
      });
    }

    const command = {
      id: generateCustomCommandId(),
      name: validated.value.name,
      executable: validated.value.executable,
      args: [...validated.value.args],
      enabled: validated.value.enabled,
      requireConfirm: validated.value.requireConfirm,
      timeoutMs: validated.value.timeoutMs,
      createdAt: now(),
    };

    state.roomSettings.remoteHostCustomCommands = [...commands, command];
    await stateStore.save();
    broadcastRoomSettings(state);

    return res.status(201).json({
      success: true,
      command,
      commands: state.roomSettings.remoteHostCustomCommands,
    });
  });

  // Update custom command (strictly host-only)
  router.put('/custom/:id', async (req, res) => {
    const ip = getNormalizedRemoteAddress(req);
    const deviceId = getClientDeviceId(req) || 'unknown';
    if (!isHostRequest(req, true)) {
      recordEvent('remote_host_command_rejected', {
        ip,
        detail: `Unauthorized custom command update attempt by ${deviceId.slice(0, 24)}`,
      });
      return res.status(403).json({
        code: 'HOST_ONLY',
        error: 'Only the host machine can manage custom commands.',
      });
    }

    const targetId = String(req.params.id || '').trim();
    const state = stateStore.getState();
    const commands = getCustomCommands(state);
    const idx = commands.findIndex((c) => c.id === targetId);
    if (idx === -1) {
      return res.status(404).json({
        code: 'COMMAND_NOT_FOUND',
        error: 'Custom command not found.',
      });
    }

    const validated = validateCustomCommandInput(req.body, { partial: true });
    if (!validated.ok) {
      return res.status(400).json({
        code: 'INVALID_CUSTOM_COMMAND',
        error: validated.error,
      });
    }

    const existing = commands[idx];
    const updated = {
      ...existing,
      ...validated.value,
      id: existing.id,
      createdAt: existing.createdAt,
    };

    const nextCommands = [...commands];
    nextCommands[idx] = updated;
    state.roomSettings.remoteHostCustomCommands = nextCommands;
    await stateStore.save();

    if (existing.enabled && !updated.enabled) {
      if (typeof executor.stopCustomCommand === 'function') {
        executor.stopCustomCommand(targetId);
      }
      recordEvent('remote_host_command_rejected', {
        ip,
        detail: `Host disabled custom command "${updated.name.slice(0, 32)}" (${targetId})`,
      });
    }

    broadcastRoomSettings(state);

    return res.json({
      success: true,
      command: updated,
      commands: nextCommands,
    });
  });

  // Delete custom command (strictly host-only)
  router.delete('/custom/:id', async (req, res) => {
    const ip = getNormalizedRemoteAddress(req);
    const deviceId = getClientDeviceId(req) || 'unknown';
    if (!isHostRequest(req, true)) {
      recordEvent('remote_host_command_rejected', {
        ip,
        detail: `Unauthorized custom command delete attempt by ${deviceId.slice(0, 24)}`,
      });
      return res.status(403).json({
        code: 'HOST_ONLY',
        error: 'Only the host machine can manage custom commands.',
      });
    }

    const targetId = String(req.params.id || '').trim();
    const state = stateStore.getState();
    const commands = getCustomCommands(state);
    const existing = commands.find((c) => c.id === targetId);
    if (!existing) {
      return res.status(404).json({
        code: 'COMMAND_NOT_FOUND',
        error: 'Custom command not found.',
      });
    }

    if (typeof executor.stopCustomCommand === 'function') {
      executor.stopCustomCommand(targetId);
    }

    const nextCommands = commands.filter((c) => c.id !== targetId);
    state.roomSettings.remoteHostCustomCommands = nextCommands;
    await stateStore.save();
    recordEvent('remote_host_command_rejected', {
      ip,
      detail: `Host deleted custom command "${existing.name.slice(0, 32)}" (${targetId})`,
    });
    broadcastRoomSettings(state);

    return res.json({
      success: true,
      id: targetId,
      commands: nextCommands,
    });
  });

  // Execute an enabled custom command directly (shell-free)
  router.post('/custom/:id/run', async (req, res) => {
    const ip = getNormalizedRemoteAddress(req);
    const deviceId = getClientDeviceId(req) || 'unknown';
    const clientKey = `${ip}|${deviceId}`;
    const targetId = String(req.params.id || '').trim();

    const state = stateStore.getState();
    const roomSettings = state?.roomSettings || {};
    if (roomSettings.allowRemoteHostCommands !== true) {
      recordEvent('remote_host_command_rejected', {
        ip,
        detail: `Custom command "${targetId}" blocked (remote host commands disabled) for ${deviceId.slice(0, 24)}`,
      });
      return res.status(403).json({
        code: 'REMOTE_HOST_COMMANDS_DISABLED',
        error: 'Remote host commands are disabled by the host.',
      });
    }

    const commands = getCustomCommands(state);
    const command = commands.find((c) => c.id === targetId);
    if (!command) {
      recordEvent('remote_host_command_rejected', {
        ip,
        detail: `Unknown custom command "${targetId}" requested by ${deviceId.slice(0, 24)}`,
      });
      return res.status(404).json({
        code: 'COMMAND_NOT_FOUND',
        error: 'Custom command not found.',
      });
    }

    if (command.enabled !== true) {
      recordEvent('remote_host_command_rejected', {
        ip,
        detail: `Custom command "${command.name.slice(0, 32)}" blocked (disabled) for ${deviceId.slice(0, 24)}`,
      });
      return res.status(403).json({
        code: 'COMMAND_DISABLED',
        error: 'This custom command is disabled by the host.',
      });
    }

    const ts = now();
    const rateCheck = checkAndRecordClientRateLimit(clientKey, ts);
    if (!rateCheck.allowed) {
      const retrySec = Math.max(1, Math.ceil(rateCheck.retryAfterMs / 1000));
      res.set('Retry-After', String(retrySec));
      recordEvent('remote_host_command_rate_limited', {
        ip,
        detail: `Rate limit exceeded for custom command "${command.name.slice(0, 32)}" by ${deviceId.slice(0, 24)}`,
      });
      return res.status(429).json({
        code: 'RATE_LIMITED',
        error:
          'Too many remote host command requests. Please wait and try again.',
        retryAfterMs: rateCheck.retryAfterMs,
      });
    }

    const cooldownKey = `custom:${command.id}`;
    const lastExec = lastPresetExecutedAt.get(cooldownKey) || 0;
    if (cooldownMs > 0 && lastExec > 0 && ts - lastExec < cooldownMs) {
      const retryAfterMs = Math.max(1, cooldownMs - (ts - lastExec));
      const retrySec = Math.max(1, Math.ceil(retryAfterMs / 1000));
      res.set('Retry-After', String(retrySec));
      recordEvent('remote_host_command_rate_limited', {
        ip,
        detail: `Cooldown active for custom command "${command.name.slice(0, 32)}" (${retrySec}s remaining) by ${deviceId.slice(0, 24)}`,
      });
      return res.status(429).json({
        code: 'COMMAND_COOLDOWN',
        error: 'Please wait before triggering this command again.',
        retryAfterMs,
      });
    }

    if (
      typeof executor.isCustomCommandRunning === 'function' &&
      executor.isCustomCommandRunning(command.id)
    ) {
      recordEvent('remote_host_command_rejected', {
        ip,
        detail: `Custom command "${command.name.slice(0, 32)}" already running (requested by ${deviceId.slice(0, 24)})`,
      });
      return res.status(409).json({
        code: 'COMMAND_ALREADY_RUNNING',
        error: 'This custom command is already running.',
      });
    }

    lastPresetExecutedAt.set(cooldownKey, ts);

    try {
      const result = await executor.executeCustomCommand(command);
      const succeeded =
        !result.timedOut && !result.cancelled && result.exitCode === 0;
      if (result.cancelled) {
        recordEvent('remote_host_command_cancelled', {
          ip,
          detail: `Custom command "${command.name.slice(0, 32)}" cancelled (requested by ${deviceId.slice(0, 24)})`,
        });
      } else if (result.timedOut || result.exitCode !== 0) {
        recordEvent('remote_host_command_failed', {
          ip,
          detail: `Custom command "${command.name.slice(0, 32)}" ${result.timedOut ? 'timed out' : `exited with code ${result.exitCode}`} for ${deviceId.slice(0, 24)}`,
        });
      } else {
        recordEvent('remote_host_command_executed', {
          ip,
          detail: `Executed custom command "${command.name.slice(0, 32)}" requested by ${deviceId.slice(0, 24)}`,
        });
      }
      return res.json({
        success: succeeded,
        id: command.id,
        name: command.name,
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
        timedOut: Boolean(result.timedOut),
        cancelled: Boolean(result.cancelled),
        truncated: Boolean(result.truncated),
        durationMs: result.durationMs,
        executedAt: result.executedAt || ts,
      });
    } catch (err) {
      if (err && err.code === 'COMMAND_ALREADY_RUNNING') {
        return res.status(409).json({
          code: 'COMMAND_ALREADY_RUNNING',
          error: 'This custom command is already running.',
        });
      }
      recordEvent('remote_host_command_failed', {
        ip,
        detail: `Failed to start custom command "${command.name.slice(0, 32)}" for ${deviceId.slice(0, 24)}`,
      });
      return res.status(500).json({
        code: 'EXECUTION_FAILED',
        error: 'Failed to execute custom command.',
        exitCode: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        cancelled: false,
        truncated: false,
        durationMs: err?.durationMs || 0,
        executedAt: err?.executedAt || ts,
      });
    }
  });

  // Stop an actively running custom command
  router.post('/custom/:id/stop', (req, res) => {
    const ip = getNormalizedRemoteAddress(req);
    const deviceId = getClientDeviceId(req) || 'unknown';
    const targetId = String(req.params.id || '').trim();
    const state = stateStore.getState();
    const roomSettings = state?.roomSettings || {};

    if (
      !isHostRequest(req, true) &&
      roomSettings.allowRemoteHostCommands !== true
    ) {
      recordEvent('remote_host_command_rejected', {
        ip,
        detail: `Stop blocked for custom command "${targetId}" (remote host commands disabled) for ${deviceId.slice(0, 24)}`,
      });
      return res.status(403).json({
        code: 'REMOTE_HOST_COMMANDS_DISABLED',
        error: 'Remote host commands are disabled by the host.',
      });
    }

    const stopped =
      typeof executor.stopCustomCommand === 'function'
        ? executor.stopCustomCommand(targetId)
        : false;
    if (!stopped) {
      return res.status(404).json({
        code: 'COMMAND_NOT_RUNNING',
        error: 'No active execution found for this custom command.',
      });
    }

    recordEvent('remote_host_command_cancelled', {
      ip,
      detail: `Stop requested for custom command "${targetId}" by ${deviceId.slice(0, 24)}`,
    });

    return res.json({
      success: true,
      id: targetId,
      stopped: true,
    });
  });

  return router;
}

module.exports = {
  DEFAULT_PRESET_COOLDOWN_MS,
  DEFAULT_RATE_LIMIT_WINDOW_MS,
  DEFAULT_RATE_LIMIT_MAX_REQUESTS,
  createRemoteCommandsRouter,
};
