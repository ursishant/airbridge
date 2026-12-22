const express = require('express');
const {
  isHostRequest,
  recordSecurityEvent,
  getNormalizedRemoteAddress,
} = require('../middleware/auth');
const {
  normalizeNetworkSettings,
  validateNetworkSettingsPayload,
  isRestartRequired,
} = require('../lib/networkSettings');
const { getAutostartStatus, setAutostartEnabled } = require('../lib/autostart');

function createNetworkSettingsRouter(options) {
  const router = express.Router();
  const {
    stateStore,
    getNetworkIps,
    getHttpPort,
    getHttpsPort,
    broadcast,
    onRestartServer,
    onStopServer,
    autostartManager,
  } = options;

  const inspectAutostart =
    autostartManager && typeof autostartManager.getStatus === 'function'
      ? () => autostartManager.getStatus()
      : () => getAutostartStatus();
  const updateAutostart =
    autostartManager && typeof autostartManager.setEnabled === 'function'
      ? (enabled) => autostartManager.setEnabled(enabled)
      : (enabled) => setAutostartEnabled(enabled);

  function getActiveRuntime(req) {
    const configuredHttpPort =
      typeof getHttpPort === 'function' ? getHttpPort() : 5050;
    const configuredHttpsPort =
      typeof getHttpsPort === 'function' ? getHttpsPort() : null;
    const isEncrypted = Boolean(req?.socket?.encrypted);
    const localPort = req?.socket?.localPort || null;
    const httpPort = !isEncrypted && localPort ? localPort : configuredHttpPort;
    const httpsPort =
      isEncrypted && localPort ? localPort : configuredHttpsPort;
    return {
      httpPort: Number(httpPort) || 5050,
      httpsPort: httpsPort ? Number(httpsPort) : null,
      httpsEnabled: Boolean(httpsPort),
    };
  }

  function buildPayload(req, settings, net) {
    const activeRuntime = getActiveRuntime(req);
    const restartRequired = isRestartRequired(settings, activeRuntime);
    return {
      networkSettings: settings,
      activeRuntime,
      restartRequired,
      preview: {
        primaryIp: net.primaryIp,
        allIps: net.allIps,
        allIgnored: Boolean(net.allIgnored),
      },
    };
  }

  router.get('/network-settings', (req, res) => {
    if (!isHostRequest(req, true)) {
      return res
        .status(403)
        .json({ error: 'Only the host machine can view network settings' });
    }

    const state = stateStore.getState();
    const settings = normalizeNetworkSettings(state.networkSettings);
    const net = getNetworkIps();
    res.json(buildPayload(req, settings, net));
  });

  router.post('/network-settings', async (req, res) => {
    if (!isHostRequest(req, true)) {
      return res
        .status(403)
        .json({ error: 'Only the host machine can modify network settings' });
    }

    const state = stateStore.getState();
    const current = normalizeNetworkSettings(state.networkSettings);
    const validation = validateNetworkSettingsPayload(req.body, current);
    if (!validation.ok) {
      return res.status(400).json({ error: validation.error });
    }

    state.networkSettings = validation.settings;
    await stateStore.save();

    const net = getNetworkIps();
    const activeRuntime = getActiveRuntime(req);

    recordSecurityEvent('network_settings_updated', {
      ip: getNormalizedRemoteAddress(req),
      detail: `HTTP ${validation.settings.httpPort}, HTTPS ${validation.settings.httpsEnabled ? validation.settings.httpsPort : 'disabled'}, filter ${validation.settings.interfaceFilterMode}`,
    });

    if (typeof broadcast === 'function') {
      broadcast({
        type: 'network_settings_updated',
        primaryIp: net.primaryIp,
        allIps: net.allIps,
        url: `http://${net.primaryIp}:${activeRuntime.httpPort}`,
        httpsUrl: activeRuntime.httpsPort
          ? `https://${net.primaryIp}:${activeRuntime.httpsPort}`
          : undefined,
      });
    }

    res.json({
      success: true,
      ...buildPayload(req, validation.settings, net),
    });
  });

  router.get('/network-settings/autostart', (req, res) => {
    if (!isHostRequest(req, true)) {
      return res
        .status(403)
        .json({ error: 'Only the host machine can view auto-start settings' });
    }

    try {
      const status = inspectAutostart();
      res.json(status);
    } catch (err) {
      res.status(500).json({
        error:
          (err && err.message) || 'Failed to inspect auto-start configuration',
      });
    }
  });

  router.post('/network-settings/autostart', async (req, res) => {
    if (!isHostRequest(req, true)) {
      return res.status(403).json({
        error: 'Only the host machine can modify auto-start settings',
      });
    }

    if (!req.body || typeof req.body.enabled !== 'boolean') {
      return res
        .status(400)
        .json({ error: 'Request body must include boolean "enabled"' });
    }

    const enabled = req.body.enabled;
    try {
      const status = await updateAutostart(enabled);
      recordSecurityEvent('autostart_updated', {
        ip: getNormalizedRemoteAddress(req),
        detail: `${enabled ? 'enabled' : 'disabled'} (${status.platform}/${status.method})`,
      });
      res.json({
        success: true,
        ...status,
      });
    } catch (err) {
      res.status(500).json({
        error:
          (err && err.message) || 'Failed to update auto-start configuration',
      });
    }
  });

  router.post('/server/restart', async (req, res) => {
    if (!isHostRequest(req, true)) {
      return res
        .status(403)
        .json({ error: 'Only the host machine can restart the server' });
    }

    if (typeof onRestartServer !== 'function') {
      return res
        .status(501)
        .json({ error: 'Server restart is not supported in this runtime' });
    }

    const state = stateStore.getState();
    const targetSettings = normalizeNetworkSettings(state.networkSettings);
    const activeRuntime = getActiveRuntime(req);

    try {
      const preparation = await onRestartServer({
        targetSettings,
        activeRuntime,
        res,
      });

      if (preparation && preparation.ok === false) {
        return res
          .status(preparation.statusCode || 409)
          .json({ error: preparation.error || 'Unable to restart server' });
      }

      recordSecurityEvent('server_restart_requested', {
        ip: getNormalizedRemoteAddress(req),
        detail: `Target HTTP ${targetSettings.httpPort}, HTTPS ${targetSettings.httpsEnabled ? targetSettings.httpsPort : 'disabled'}`,
      });

      const targetRuntime = {
        httpPort: targetSettings.httpPort,
        httpsPort: targetSettings.httpsEnabled
          ? targetSettings.httpsPort
          : null,
        httpsEnabled: Boolean(targetSettings.httpsEnabled),
      };

      res.status(202).json({
        success: true,
        restarting: true,
        supervised: Boolean(preparation && preparation.supervised),
        targetRuntime,
      });

      if (preparation && typeof preparation.execute === 'function') {
        res.once('finish', () => {
          preparation.execute();
        });
      }
    } catch (err) {
      res.status(500).json({
        error: (err && err.message) || 'Failed to restart server',
      });
    }
  });

  router.post('/server/stop', async (req, res) => {
    if (!isHostRequest(req, true)) {
      return res
        .status(403)
        .json({ error: 'Only the host machine can stop the server' });
    }

    if (typeof onStopServer !== 'function') {
      return res
        .status(501)
        .json({ error: 'Server stop is not supported in this runtime' });
    }

    try {
      const preparation = await onStopServer({ res });
      if (preparation && preparation.ok === false) {
        return res
          .status(preparation.statusCode || 500)
          .json({ error: preparation.error || 'Unable to stop server' });
      }

      recordSecurityEvent('server_stop_requested', {
        ip: getNormalizedRemoteAddress(req),
        detail: 'Host requested server shutdown',
      });

      res.status(202).json({
        success: true,
        stopping: true,
      });

      if (preparation && typeof preparation.execute === 'function') {
        res.once('finish', () => {
          preparation.execute();
        });
      }
    } catch (err) {
      res.status(500).json({
        error: (err && err.message) || 'Failed to stop server',
      });
    }
  });

  return router;
}

module.exports = {
  createNetworkSettingsRouter,
};
