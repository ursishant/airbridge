'use strict';

const express = require('express');
const {
  normalizeHostCommandPreset,
  normalizeRemoteHostCommandPresets,
  normalizeCustomCommandId,
  PRESET_TO_SETTING_KEY,
  createRemoteHostCommandExecutor,
} = require('../lib/osHostCommands');
const {
  getNormalizedRemoteAddress,
  getClientDeviceId,
  isHostRequest,
  recordSecurityEvent,
} = require('../middleware/auth');

const DEFAULT_PRESET_COOLDOWN_MS = 5000;
const DEFAULT_RATE_LIMIT_WINDOW_MS = 60 * 1000;
const DEFAULT_RATE_LIMIT_MAX_REQUESTS = 6;

function createRemoteCommandsRouter(options = {}) {
  const {
    stateStore,
    executor = createRemoteHostCommandExecutor(),
    recordSecurityEvent: recordEvent = recordSecurityEvent,
    broadcast = null,
    cooldownMs = DEFAULT_PRESET_COOLDOWN_MS,
    rateLimitWindowMs = DEFAULT_RATE_LIMIT_WINDOW_MS,
    rateLimitMaxRequests = DEFAULT_RATE_LIMIT_MAX_REQUESTS,
    now = () => Date.now(),
  } = options;

  const router = express.Router();
  const lastPresetExecutedAt = new Map();
  const clientRequestTimestamps = new Map();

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

  router.post('/custom/reload', (req, res) => {
    const ip = getNormalizedRemoteAddress(req);
    const deviceId = getClientDeviceId(req) || 'unknown';
    if (!isHostRequest(req, true)) {
      recordEvent('remote_host_command_rejected', {
        ip,
        detail: `Custom command reload blocked (host-only) for ${deviceId.slice(0, 24)}`,
      });
      return res.status(403).json({
        code: 'HOST_ONLY',
        error: 'Only the host can reload custom commands.',
      });
    }

    const commands =
      typeof executor.reloadCustomCommands === 'function'
        ? executor.reloadCustomCommands()
        : [];
    const reloadedAt = now();

    recordEvent('remote_host_command_executed', {
      ip,
      detail: `Reloaded custom host commands config (${commands.length} loaded) by host`,
    });

    if (typeof broadcast === 'function') {
      broadcast({
        type: 'custom_host_commands_updated',
        commands,
      });
    }

    return res.json({
      success: true,
      commands,
      reloadedAt,
    });
  });

  router.post('/custom/:id/run', async (req, res) => {
    const ip = getNormalizedRemoteAddress(req);
    const deviceId = getClientDeviceId(req) || 'unknown';
    const clientKey = `${ip}|${deviceId}`;
    const commandId = normalizeCustomCommandId(req.params?.id);

    if (!commandId) {
      recordEvent('remote_host_command_rejected', {
        ip,
        detail: `Invalid custom command id requested by ${deviceId.slice(0, 24)}`,
      });
      return res.status(404).json({
        code: 'CUSTOM_COMMAND_NOT_FOUND',
        error: 'Custom host command not found.',
      });
    }

    const state = stateStore.getState();
    const roomSettings = state?.roomSettings || {};
    if (roomSettings.allowRemoteHostCommands !== true) {
      recordEvent('remote_host_command_rejected', {
        ip,
        detail: `Custom command "${commandId}" blocked (remote host commands disabled) for ${deviceId.slice(0, 24)}`,
      });
      return res.status(403).json({
        code: 'REMOTE_HOST_COMMANDS_DISABLED',
        error: 'Remote host commands are disabled by the host.',
      });
    }

    const existing =
      typeof executor.getCustomCommandById === 'function'
        ? executor.getCustomCommandById(commandId)
        : null;
    if (!existing) {
      recordEvent('remote_host_command_rejected', {
        ip,
        detail: `Unknown custom command "${commandId}" requested by ${deviceId.slice(0, 24)}`,
      });
      return res.status(404).json({
        code: 'CUSTOM_COMMAND_NOT_FOUND',
        error: 'Custom host command not found.',
      });
    }

    const ts = now();
    const rateCheck = checkAndRecordClientRateLimit(clientKey, ts);
    if (!rateCheck.allowed) {
      const retrySec = Math.max(1, Math.ceil(rateCheck.retryAfterMs / 1000));
      res.set('Retry-After', String(retrySec));
      recordEvent('remote_host_command_rate_limited', {
        ip,
        detail: `Rate limit exceeded for custom command "${commandId}" by ${deviceId.slice(0, 24)}`,
      });
      return res.status(429).json({
        code: 'RATE_LIMITED',
        error:
          'Too many remote host command requests. Please wait and try again.',
        retryAfterMs: rateCheck.retryAfterMs,
      });
    }

    const cooldownKey = `custom:${commandId}`;
    const lastExec = lastPresetExecutedAt.get(cooldownKey) || 0;
    if (cooldownMs > 0 && lastExec > 0 && ts - lastExec < cooldownMs) {
      const retryAfterMs = Math.max(1, cooldownMs - (ts - lastExec));
      const retrySec = Math.max(1, Math.ceil(retryAfterMs / 1000));
      res.set('Retry-After', String(retrySec));
      recordEvent('remote_host_command_rate_limited', {
        ip,
        detail: `Cooldown active for custom command "${commandId}" (${retrySec}s remaining) by ${deviceId.slice(0, 24)}`,
      });
      return res.status(429).json({
        code: 'COMMAND_COOLDOWN',
        error: 'Please wait before triggering this command again.',
        retryAfterMs,
      });
    }

    lastPresetExecutedAt.set(cooldownKey, ts);

    try {
      const result = await executor.executeCustomCommand(commandId);
      const exitCode = Number.isInteger(result?.exitCode)
        ? result.exitCode
        : -1;
      const success = exitCode === 0;
      const executedAt = result?.executedAt || ts;

      if (success) {
        recordEvent('remote_host_command_executed', {
          ip,
          detail: `Executed custom command "${commandId}" (exit code 0) requested by ${deviceId.slice(0, 24)}`,
        });
      } else {
        recordEvent('remote_host_command_failed', {
          ip,
          detail: `Custom command "${commandId}" exited with code ${exitCode} for ${deviceId.slice(0, 24)}`,
        });
      }

      return res.json({
        success,
        commandId,
        exitCode,
        executedAt,
      });
    } catch (err) {
      const isTimeout = err && err.code === 'COMMAND_TIMEOUT';
      recordEvent('remote_host_command_failed', {
        ip,
        detail: isTimeout
          ? `Custom command "${commandId}" timed out for ${deviceId.slice(0, 24)}`
          : `Failed to execute custom command "${commandId}" for ${deviceId.slice(0, 24)}`,
      });
      return res.status(isTimeout ? 504 : 500).json({
        success: false,
        commandId,
        exitCode: -1,
        executedAt: ts,
        code: isTimeout ? 'COMMAND_TIMEOUT' : 'EXECUTION_FAILED',
        error: isTimeout
          ? 'Custom host command timed out.'
          : 'Failed to run custom host command.',
      });
    }
  });

  return router;
}

module.exports = {
  DEFAULT_PRESET_COOLDOWN_MS,
  DEFAULT_RATE_LIMIT_WINDOW_MS,
  DEFAULT_RATE_LIMIT_MAX_REQUESTS,
  createRemoteCommandsRouter,
};
