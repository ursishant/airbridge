const express = require('express');
const {
  getNormalizedRemoteAddress,
  getClientDeviceId,
  recordSecurityEvent,
} = require('../middleware/auth');
const {
  redactRemoteCommands,
  hasForbiddenRunOverrides,
  executeRemoteCommand,
} = require('../lib/remoteCommands');

const DEFAULT_RUN_RATE_LIMIT_MAX = 10;
const DEFAULT_RUN_RATE_LIMIT_WINDOW_MS = 60 * 1000;
const MAX_RATE_LIMIT_BUCKETS = 512;

function createRemoteCommandsRouter(options) {
  const router = express.Router();
  const {
    stateStore,
    executeCommand = executeRemoteCommand,
    runRateLimitMax = DEFAULT_RUN_RATE_LIMIT_MAX,
    runRateLimitWindowMs = DEFAULT_RUN_RATE_LIMIT_WINDOW_MS,
    now = () => Date.now(),
  } = options;

  const rateLimitBuckets = new Map();

  function isRunAllowedForClient(clientKey) {
    const ts = now();
    const cutoff = ts - runRateLimitWindowMs;
    if (rateLimitBuckets.size > MAX_RATE_LIMIT_BUCKETS) {
      for (const [k, list] of rateLimitBuckets.entries()) {
        const fresh = list.filter((t) => t > cutoff);
        if (fresh.length === 0) {
          rateLimitBuckets.delete(k);
        } else {
          rateLimitBuckets.set(k, fresh);
        }
      }
    }
    const existing = rateLimitBuckets.get(clientKey) || [];
    const recent = existing.filter((t) => t > cutoff);
    if (recent.length >= runRateLimitMax) {
      rateLimitBuckets.set(clientKey, recent);
      return false;
    }
    recent.push(ts);
    rateLimitBuckets.set(clientKey, recent);
    return true;
  }

  // Authenticated peer list: returns only redacted id, label, and confirmBeforeRun
  router.get('/', (_req, res) => {
    const state = stateStore.getState();
    const enabled = Boolean(state.roomSettings?.allowRemoteHostCommands);
    const commands = enabled
      ? redactRemoteCommands(state.remoteCommands || [])
      : [];
    return res.json({
      enabled,
      commands,
    });
  });

  // Authenticated peer trigger: executes an allowlisted command strictly by opaque ID
  router.post('/:id/run', async (req, res) => {
    const ip = getNormalizedRemoteAddress(req) || 'unknown';
    const deviceId = getClientDeviceId(req) || '';
    const clientKey = deviceId ? `${ip}:${deviceId}` : ip;
    const rawId = typeof req.params.id === 'string' ? req.params.id.trim() : '';

    if (!isRunAllowedForClient(clientKey)) {
      recordSecurityEvent('remote_command_rate_limited', {
        ip,
        detail: `Rate limit exceeded for remote command run (id=${rawId.slice(0, 32)})`,
      });
      return res.status(429).json({
        error: 'Too many remote command requests. Please wait and try again.',
      });
    }

    if (hasForbiddenRunOverrides(req)) {
      recordSecurityEvent('remote_command_rejected', {
        ip,
        detail: `Rejected caller-supplied arguments or execution overrides (id=${rawId.slice(0, 32)})`,
      });
      return res.status(400).json({
        error:
          'Caller-supplied command arguments or execution overrides are not allowed',
      });
    }

    const state = stateStore.getState();
    if (!state.roomSettings?.allowRemoteHostCommands) {
      recordSecurityEvent('remote_command_disabled', {
        ip,
        detail: `Blocked remote command run while feature is disabled (id=${rawId.slice(0, 32)})`,
      });
      return res.status(403).json({
        error: 'Remote host commands are disabled by the host',
      });
    }

    const registry = Array.isArray(state.remoteCommands)
      ? state.remoteCommands
      : [];
    const entry = registry.find((item) => item && item.id === rawId);
    if (!entry) {
      recordSecurityEvent('remote_command_not_found', {
        ip,
        detail: `Unknown remote command id=${rawId.slice(0, 32)}`,
      });
      return res.status(404).json({
        error: 'Remote command not found',
      });
    }

    const result = await executeCommand(entry);

    if (result.timedOut) {
      recordSecurityEvent('remote_command_timeout', {
        ip,
        detail: `Remote command timed out: id=${entry.id} label=${entry.label.slice(0, 40)} durationMs=${result.durationMs}`,
      });
      return res.status(504).json({
        success: false,
        id: entry.id,
        label: entry.label,
        exitCode: null,
        timedOut: true,
        durationMs: result.durationMs,
        error: 'Command timed out',
      });
    }

    if (result.spawnErrorCode) {
      recordSecurityEvent('remote_command_failed', {
        ip,
        detail: `Remote command spawn failed: id=${entry.id} label=${entry.label.slice(0, 40)} code=${result.spawnErrorCode}`,
      });
      return res.status(500).json({
        success: false,
        id: entry.id,
        label: entry.label,
        exitCode: null,
        timedOut: false,
        durationMs: result.durationMs,
        error: 'Failed to execute command on host',
      });
    }

    recordSecurityEvent('remote_command_executed', {
      ip,
      detail: `Remote command executed: id=${entry.id} label=${entry.label.slice(0, 40)} exitCode=${result.exitCode} durationMs=${result.durationMs}`,
    });

    return res.json({
      success: result.exitCode === 0,
      id: entry.id,
      label: entry.label,
      exitCode: result.exitCode,
      timedOut: false,
      durationMs: result.durationMs,
    });
  });

  return router;
}

module.exports = {
  createRemoteCommandsRouter,
  DEFAULT_RUN_RATE_LIMIT_MAX,
  DEFAULT_RUN_RATE_LIMIT_WINDOW_MS,
};
