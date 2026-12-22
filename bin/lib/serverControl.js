'use strict';

const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { getAppDataDir } = require('../../server/lib/stateStore');
const {
  resolveStartupNetworkConfig,
} = require('../../server/lib/networkSettings');
const {
  getHostTokenFilePath,
} = require('../../server/security/hostRuntimeToken');

const MAX_INFO_BYTES = 1024 * 1024;
const DEFAULT_STARTUP_TIMEOUT_MS = 15000;
const DEFAULT_STOP_TIMEOUT_MS = 8000;
const PROBE_INTERVAL_MS = 200;

function readPersistedHttpPort(env = process.env, options = {}) {
  const appDataDir =
    options.appDataDir || getAppDataDir(env, options.platform, options.homeDir);
  const statePath = path.join(appDataDir, '.airbridge_state.json');
  try {
    if (fs.existsSync(statePath)) {
      const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      const cleanEnv = { ...env };
      delete cleanEnv.PORT;
      const cfg = resolveStartupNetworkConfig(cleanEnv, parsed.networkSettings);
      if (
        Number.isInteger(cfg.httpPort) &&
        cfg.httpPort >= 1 &&
        cfg.httpPort <= 65535
      ) {
        return cfg.httpPort;
      }
    }
  } catch {}
  return 5050;
}

function readHostRuntimeMetadata(port, env = process.env, options = {}) {
  const appDataDir =
    options.appDataDir || getAppDataDir(env, options.platform, options.homeDir);
  const tokenPath = getHostTokenFilePath(appDataDir, port);
  if (!tokenPath) return null;
  try {
    if (!fs.existsSync(tokenPath)) return null;
    const parsed = JSON.parse(fs.readFileSync(tokenPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      pid: Number.isInteger(parsed.pid) && parsed.pid > 0 ? parsed.pid : null,
      port:
        Number.isInteger(parsed.port) && parsed.port > 0
          ? parsed.port
          : Number(port) || null,
      token: typeof parsed.token === 'string' ? parsed.token : null,
      updatedAt: Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : null,
      tokenPath,
    };
  } catch {
    return null;
  }
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

function isLoopbackHost(host) {
  if (!host || typeof host !== 'string') return false;
  const normalized = host
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  return (
    normalized === '127.0.0.1' ||
    normalized === 'localhost' ||
    normalized === '::1'
  );
}

function isAirBridgeInfo(info) {
  return Boolean(
    info &&
    typeof info === 'object' &&
    typeof info.hostname === 'string' &&
    info.hostname.length > 0 &&
    typeof info.primaryIp === 'string' &&
    Array.isArray(info.allIps) &&
    ['darwin', 'linux', 'win32'].includes(info.platform) &&
    info.officeSecurity &&
    typeof info.officeSecurity.enabled === 'boolean' &&
    info.roomSettings &&
    typeof info.roomSettings.roomName === 'string',
  );
}

function probeAirBridge(baseUrl, timeoutMs = 1000) {
  return new Promise((resolve) => {
    let urlObj;
    try {
      urlObj = new URL('/api/info', baseUrl);
    } catch {
      resolve({ status: 'error', error: `Invalid server URL: ${baseUrl}` });
      return;
    }

    const client = urlObj.protocol === 'https:' ? https : http;
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const request = client.get(
      {
        protocol: urlObj.protocol,
        hostname: urlObj.hostname,
        port: urlObj.port || (urlObj.protocol === 'https:' ? 443 : 80),
        path: urlObj.pathname,
        agent: false,
        headers: { Accept: 'application/json' },
      },
      (response) => {
        const chunks = [];
        let total = 0;

        response.on('data', (chunk) => {
          total += chunk.length;
          if (total > MAX_INFO_BYTES) {
            finish({ status: 'occupied' });
            response.destroy();
            return;
          }
          chunks.push(chunk);
        });

        response.on('end', () => {
          try {
            const info = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (response.statusCode === 200 && isAirBridgeInfo(info)) {
              finish({ status: 'ready', info });
            } else {
              finish({ status: 'occupied' });
            }
          } catch {
            finish({ status: 'occupied' });
          }
        });

        response.on('error', () => finish({ status: 'occupied' }));
        response.on('close', () => {
          if (!response.complete) finish({ status: 'occupied' });
        });
      },
    );

    const timer = setTimeout(
      () => {
        finish({ status: 'occupied' });
        request.destroy();
      },
      Math.max(100, timeoutMs),
    );

    request.on('error', (err) => {
      if (err && (err.code === 'ECONNREFUSED' || err.code === 'EHOSTUNREACH')) {
        finish({ status: 'absent', error: err });
      } else {
        finish({ status: 'occupied', error: err });
      }
    });
  });
}

async function ensureServerRunning(options) {
  const {
    baseUrl,
    host,
    port,
    portExplicit = true,
    autoStart = true,
    projectRoot = path.resolve(__dirname, '../..'),
    nodePath = process.execPath,
    timeoutMs = DEFAULT_STARTUP_TIMEOUT_MS,
    env = process.env,
    appDataDir = undefined,
  } = options;

  const initial = await probeAirBridge(baseUrl, 1000);
  if (initial.status === 'ready') {
    const meta = isLoopbackHost(host)
      ? readHostRuntimeMetadata(port, env, { appDataDir })
      : null;
    return {
      started: false,
      pid: meta ? meta.pid : null,
      info: initial.info,
    };
  }

  if (initial.status === 'occupied') {
    throw new Error(
      `Port ${port} at ${baseUrl} is already in use by another app or an unresponsive service.`,
    );
  }

  if (!autoStart || !isLoopbackHost(host)) {
    throw new Error(
      `AirBridge server is not reachable at ${baseUrl}. Start AirBridge or omit --no-autostart for local loopback hosts.`,
    );
  }

  const serverEntry = path.join(projectRoot, 'server', 'index.js');
  if (!fs.existsSync(serverEntry)) {
    throw new Error(
      `Unable to locate AirBridge server entrypoint at ${serverEntry}`,
    );
  }

  let spawnError = null;
  let exitedEarly = null;

  const childEnv = {
    ...env,
    AUTO_OPEN: 'false',
  };
  if (portExplicit) {
    childEnv.PORT = String(port);
  } else {
    delete childEnv.PORT;
  }

  const child = spawn(nodePath, [serverEntry], {
    cwd: projectRoot,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: childEnv,
  });

  child.on('error', (err) => {
    spawnError = err;
  });
  child.on('exit', (code, signal) => {
    exitedEarly = { code, signal };
  });
  child.unref();

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (spawnError) {
      throw new Error(
        `Failed to start AirBridge server: ${spawnError.message}`,
      );
    }
    if (exitedEarly) {
      throw new Error(
        `AirBridge server exited before becoming ready (code=${exitedEarly.code}, signal=${exitedEarly.signal}).`,
      );
    }

    const probe = await probeAirBridge(
      baseUrl,
      Math.min(1000, Math.max(100, deadline - Date.now())),
    );
    if (probe.status === 'ready') {
      return { started: true, pid: child.pid || null, info: probe.info };
    }
    if (probe.status === 'occupied') {
      throw new Error(
        `Port ${port} at ${baseUrl} became occupied by another app or an unresponsive service.`,
      );
    }

    await delay(
      Math.min(PROBE_INTERVAL_MS, Math.max(1, deadline - Date.now())),
    );
  }

  throw new Error(
    `AirBridge server did not become ready at ${baseUrl} within ${Math.round(timeoutMs / 1000)}s.`,
  );
}

async function getServerStatus(options) {
  const {
    baseUrl,
    host,
    port,
    env = process.env,
    appDataDir = undefined,
  } = options;
  const probe = await probeAirBridge(baseUrl, 1000);
  const meta = isLoopbackHost(host)
    ? readHostRuntimeMetadata(port, env, { appDataDir })
    : null;
  const pidAlive = meta && meta.pid ? isProcessAlive(meta.pid) : false;

  if (probe.status === 'ready') {
    return {
      running: true,
      status: 'running',
      url: baseUrl,
      port: Number(probe.info?.port) || Number(port),
      httpsPort:
        typeof probe.info?.httpsPort === 'number' ? probe.info.httpsPort : null,
      pid: meta && pidAlive ? meta.pid : meta ? meta.pid : null,
      info: probe.info,
    };
  }

  return {
    running: false,
    status: probe.status === 'occupied' ? 'occupied' : 'stopped',
    url: baseUrl,
    port: Number(port),
    httpsPort: null,
    pid: meta && pidAlive ? meta.pid : null,
    info: null,
  };
}

async function requestHttpLifecycle(baseUrl, endpointPath, hostToken) {
  const headers = { 'Content-Type': 'application/json' };
  if (hostToken) {
    headers['X-AirBridge-Host-Token'] = hostToken;
  }
  const response = await fetch(`${baseUrl}${endpointPath}`, {
    method: 'POST',
    headers,
    body: '{}',
  });
  const payload = await response.json().catch(() => null);
  return { ok: response.ok, status: response.status, payload };
}

async function waitForServerStopped(
  baseUrl,
  pid,
  timeoutMs = DEFAULT_STOP_TIMEOUT_MS,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const probe = await probeAirBridge(baseUrl, 500);
    const alive = pid ? isProcessAlive(pid) : false;
    if (probe.status === 'absent' && !alive) {
      return true;
    }
    await delay(
      Math.min(PROBE_INTERVAL_MS, Math.max(1, deadline - Date.now())),
    );
  }
  const finalProbe = await probeAirBridge(baseUrl, 500);
  return finalProbe.status === 'absent';
}

async function stopServer(options) {
  const {
    baseUrl,
    host,
    port,
    env = process.env,
    appDataDir = undefined,
    timeoutMs = DEFAULT_STOP_TIMEOUT_MS,
  } = options;

  if (!isLoopbackHost(host)) {
    throw new Error(
      `Stopping remote AirBridge servers is not supported (${baseUrl}).`,
    );
  }

  const probe = await probeAirBridge(baseUrl, 1000);
  const meta = readHostRuntimeMetadata(port, env, { appDataDir });
  const pid = meta && meta.pid ? meta.pid : null;
  const pidAlive = pid ? isProcessAlive(pid) : false;

  if (probe.status === 'absent' && !pidAlive) {
    return {
      stopped: true,
      wasRunning: false,
      pid: null,
      port: Number(port),
      url: baseUrl,
    };
  }

  if (probe.status === 'occupied') {
    throw new Error(
      `Port ${port} at ${baseUrl} is occupied by a non-AirBridge service.`,
    );
  }

  let stopSignaled = false;
  if (probe.status === 'ready') {
    try {
      const apiResult = await requestHttpLifecycle(
        baseUrl,
        '/api/server/stop',
        meta ? meta.token : null,
      );
      if (apiResult.ok) {
        stopSignaled = true;
      }
    } catch {}
  }

  if (!stopSignaled && pidAlive) {
    try {
      process.kill(pid, 'SIGTERM');
      stopSignaled = true;
    } catch (err) {
      if (!err || err.code !== 'ESRCH') {
        throw new Error(
          `Failed to stop AirBridge process (PID ${pid}): ${err.message}`,
        );
      }
    }
  }

  if (!stopSignaled) {
    throw new Error(
      `Could not stop AirBridge at ${baseUrl}: no verified host runtime token or PID metadata found.`,
    );
  }

  const stopped = await waitForServerStopped(baseUrl, pid, timeoutMs);
  if (!stopped) {
    throw new Error(
      `AirBridge server at ${baseUrl} did not stop within ${Math.round(timeoutMs / 1000)}s.`,
    );
  }

  return {
    stopped: true,
    wasRunning: true,
    pid,
    port: Number(port),
    url: baseUrl,
  };
}

async function restartServer(options) {
  const {
    baseUrl,
    host,
    port,
    portExplicit = false,
    projectRoot = path.resolve(__dirname, '../..'),
    nodePath = process.execPath,
    timeoutMs = DEFAULT_STARTUP_TIMEOUT_MS,
    env = process.env,
    appDataDir = undefined,
  } = options;

  if (!isLoopbackHost(host)) {
    throw new Error(
      `Restarting remote AirBridge servers is not supported (${baseUrl}).`,
    );
  }

  const stopResult = await stopServer({
    baseUrl,
    host,
    port,
    env,
    appDataDir,
    timeoutMs: Math.min(timeoutMs, DEFAULT_STOP_TIMEOUT_MS),
  });

  const targetPort = portExplicit
    ? Number(port)
    : readPersistedHttpPort(env, { appDataDir });
  const formattedHost =
    host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  const targetUrl = `http://${formattedHost}:${targetPort}`;

  const started = await ensureServerRunning({
    baseUrl: targetUrl,
    host,
    port: targetPort,
    portExplicit,
    autoStart: true,
    projectRoot,
    nodePath,
    timeoutMs,
    env,
    appDataDir,
  });

  return {
    restarted: true,
    wasRunning: stopResult.wasRunning,
    previousPid: stopResult.pid,
    pid: started.pid || null,
    port: targetPort,
    url: targetUrl,
    info: started.info,
  };
}

module.exports = {
  isLoopbackHost,
  isAirBridgeInfo,
  probeAirBridge,
  readPersistedHttpPort,
  readHostRuntimeMetadata,
  ensureServerRunning,
  getServerStatus,
  stopServer,
  restartServer,
};
