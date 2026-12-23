'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  execFile: defaultExecFile,
  spawn: defaultSpawn,
} = require('node:child_process');
const { writeOsClipboard } = require('./osClipboard');
const { getHostTokenFilePath } = require('../security/hostRuntimeToken');

const HEX_TOKEN_RE = /^[0-9a-f]{32,128}$/i;
const DEFAULT_POLL_INTERVAL_MS = 5000;

function isTruthyEnvFlag(value) {
  if (typeof value !== 'string') return false;
  const normalized = value.trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes';
}

function parseStartupFlags(argv = process.argv.slice(2), env = process.env) {
  const args = Array.isArray(argv) ? argv : [];
  const hidden =
    args.includes('--hidden') || isTruthyEnvFlag(env?.AIRBRIDGE_HIDDEN);
  const noTray =
    args.includes('--no-tray') || isTruthyEnvFlag(env?.AIRBRIDGE_NO_TRAY);
  const autoOpen = !hidden && env?.AUTO_OPEN !== 'false';
  return {
    hidden,
    noTray,
    autoOpen,
  };
}

function shouldEnableTray({
  platform = process.platform,
  env = process.env,
  noTray = false,
} = {}) {
  if (noTray || isTruthyEnvFlag(env?.AIRBRIDGE_NO_TRAY)) {
    return { enabled: false, reason: 'disabled_by_flag' };
  }
  if (platform !== 'darwin' && platform !== 'win32' && platform !== 'linux') {
    return { enabled: false, reason: 'unsupported_platform' };
  }
  if (platform === 'linux') {
    const hasDisplay = Boolean(env?.DISPLAY && String(env.DISPLAY).trim());
    const hasWayland = Boolean(
      env?.WAYLAND_DISPLAY && String(env.WAYLAND_DISPLAY).trim(),
    );
    if (!hasDisplay && !hasWayland) {
      return { enabled: false, reason: 'headless_linux' };
    }
  }
  return { enabled: true, reason: 'graphical_session' };
}

function getTargetKey(platform = process.platform, arch = process.arch) {
  if (platform === 'darwin') {
    return arch === 'arm64' ? 'macos-arm64' : 'macos-x64';
  }
  if (platform === 'win32') {
    return 'windows-x64';
  }
  if (platform === 'linux') {
    return 'linux-x64';
  }
  return null;
}

function resolveTrayHelperPath({
  platform = process.platform,
  arch = process.arch,
  env = process.env,
  projectRoot = path.resolve(__dirname, '../..'),
  fsImpl = fs,
} = {}) {
  const explicit = env?.AIRBRIDGE_TRAY_HELPER_PATH;
  if (explicit && typeof explicit === 'string') {
    const resolvedExplicit = path.resolve(explicit);
    try {
      fsImpl.accessSync(resolvedExplicit, fs.constants.R_OK);
      return resolvedExplicit;
    } catch {}
  }

  const targetKey = getTargetKey(platform, arch);
  if (!targetKey) return null;
  const binName =
    platform === 'win32' ? 'airbridge-tray.exe' : 'airbridge-tray';
  const localCandidate = path.join(
    projectRoot,
    'native-tray',
    'bin',
    targetKey,
    binName,
  );
  try {
    fsImpl.accessSync(localCandidate, fs.constants.R_OK);
    return localCandidate;
  } catch {
    return null;
  }
}

function readHostRuntimeTokenFromFile(appDataDir, port, fsImpl = fs) {
  const filePath = getHostTokenFilePath(appDataDir, port);
  if (!filePath) return null;
  let fd = null;
  try {
    fd = fsImpl.openSync(filePath, 'r');
    const raw = fsImpl.readFileSync(fd, 'utf8');
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed.token === 'string' &&
      HEX_TOKEN_RE.test(parsed.token)
    ) {
      return parsed.token;
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fsImpl.closeSync(fd);
      } catch {}
    }
  }
}

function buildTrayMenuState(
  info,
  {
    autostartEnabled = false,
    autostartSupported = true,
    fallbackPort = 5050,
  } = {},
) {
  const port = Number(info?.port) || Number(fallbackPort) || 5050;
  const lanUrl =
    (typeof info?.url === 'string' && info.url.trim()) ||
    (info?.primaryIp && info.primaryIp !== '127.0.0.1'
      ? `http://${info.primaryIp}:${port}`
      : `http://localhost:${port}`);
  const httpsUrl =
    typeof info?.httpsUrl === 'string' && info.httpsUrl.trim()
      ? info.httpsUrl.trim()
      : null;
  const connectedCount =
    Number.isInteger(info?.connectedCount) && info.connectedCount >= 0
      ? info.connectedCount
      : 0;
  const officeSecurityEnabled = Boolean(info?.officeSecurity?.enabled);

  const peerSummary =
    connectedCount === 1
      ? '1 peer connected'
      : `${connectedCount} peers connected`;

  // Never include the room PIN in the top-level tooltip.
  const tooltip = `AirBridge — Running (${peerSummary})`;

  const items = [
    { id: 'status', label: 'AirBridge • Running', enabled: false },
    { id: 'lan_url', label: `LAN: ${lanUrl}`, enabled: false },
  ];

  if (httpsUrl) {
    items.push({
      id: 'https_url',
      label: `HTTPS: ${httpsUrl}`,
      enabled: false,
    });
  }

  items.push({
    id: 'peers',
    label: `Connected Peers: ${connectedCount}`,
    enabled: false,
  });

  items.push({ type: 'separator' });
  items.push({ id: 'open', label: 'Open AirBridge', enabled: true });
  items.push({ id: 'copy_lan_url', label: 'Copy LAN URL', enabled: true });

  if (officeSecurityEnabled) {
    items.push({ id: 'copy_pin', label: 'Copy Room PIN', enabled: true });
  }

  items.push({ type: 'separator' });

  if (autostartSupported) {
    items.push({
      id: 'autostart',
      label: 'Launch at Startup',
      type: 'checkbox',
      checked: Boolean(autostartEnabled),
      enabled: true,
    });
  }

  items.push({ id: 'restart', label: 'Restart Server', enabled: true });
  items.push({ id: 'quit', label: 'Quit AirBridge', enabled: true });

  return { tooltip, items };
}

function openDashboardUrl(
  url,
  { platform = process.platform, execFileImpl = defaultExecFile } = {},
) {
  if (!url || typeof url !== 'string') return;
  try {
    if (platform === 'darwin') {
      execFileImpl('open', ['--', url], () => {});
    } else if (platform === 'win32') {
      execFileImpl(
        'rundll32.exe',
        ['url.dll,FileProtocolHandler', url],
        () => {},
      );
    } else if (platform === 'linux') {
      execFileImpl('xdg-open', [url], () => {});
    }
  } catch {}
}

function createTrayController(options = {}) {
  const {
    getHttpPort = () => 5050,
    appDataDir = '',
    platform = process.platform,
    arch = process.arch,
    env = process.env,
    noTray = false,
    projectRoot = path.resolve(__dirname, '../..'),
    helperPath: explicitHelperPath = null,
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    spawnImpl = defaultSpawn,
    execFileImpl = defaultExecFile,
    fetchImpl = globalThis.fetch,
    fsImpl = fs,
    writeClipboardImpl = (text) => writeOsClipboard(text, { platform, env }),
    warnImpl = (msg) => console.warn(msg),
  } = options;

  let child = null;
  let stopped = false;
  let started = false;
  let warned = false;
  let pollTimer = null;
  let refreshTimer = null;
  let stdoutBuffer = '';
  let lastPayloadJson = '';
  let lastInfo = null;
  let lastAutostartEnabled = false;
  let lastAutostartSupported = true;
  let refreshInFlight = null;

  function warnOnce(message) {
    if (warned) return;
    warned = true;
    try {
      warnImpl(`[AirBridge Tray] ${message}`);
    } catch {}
  }

  function getActivePort() {
    const p = Number(typeof getHttpPort === 'function' ? getHttpPort() : 5050);
    return Number.isInteger(p) && p > 0 && p <= 65535 ? p : 5050;
  }

  function getLocalBaseUrl(portOverride = null) {
    const port = portOverride || getActivePort();
    return `http://127.0.0.1:${port}`;
  }

  function readToken(portOverride = null) {
    const port = portOverride || getActivePort();
    return readHostRuntimeTokenFromFile(appDataDir, port, fsImpl);
  }

  function sendToHelper(payload) {
    if (!child || !child.stdin || child.stdin.destroyed || stopped) {
      return false;
    }
    try {
      child.stdin.write(`${JSON.stringify(payload)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  async function fetchJson(endpointPath, { method = 'GET', body, port } = {}) {
    if (typeof fetchImpl !== 'function')
      return { ok: false, status: 0, data: null };
    const activePort = port || getActivePort();
    const token = readToken(activePort);
    const headers = { Accept: 'application/json' };
    if (token) {
      headers['X-AirBridge-Host-Token'] = token;
    }
    const init = { method, headers };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    try {
      const response = await fetchImpl(
        `${getLocalBaseUrl(activePort)}${endpointPath}`,
        init,
      );
      const data = await response.json().catch(() => null);
      return { ok: response.ok, status: response.status, data };
    } catch {
      return { ok: false, status: 0, data: null };
    }
  }

  async function refresh() {
    if (stopped || !child) return false;
    if (refreshInFlight) return refreshInFlight;

    refreshInFlight = (async () => {
      const infoRes = await fetchJson('/api/info');
      if (infoRes.ok && infoRes.data && typeof infoRes.data === 'object') {
        lastInfo = infoRes.data;
      }

      const autoRes = await fetchJson('/api/network-settings/autostart');
      if (autoRes.ok && autoRes.data && typeof autoRes.data === 'object') {
        lastAutostartEnabled = Boolean(autoRes.data.enabled);
        if (typeof autoRes.data.supported === 'boolean') {
          lastAutostartSupported = autoRes.data.supported;
        }
      }

      const menuState = buildTrayMenuState(lastInfo, {
        autostartEnabled: lastAutostartEnabled,
        autostartSupported: lastAutostartSupported,
        fallbackPort: getActivePort(),
      });

      const updatePayload = {
        type: 'update',
        tooltip: menuState.tooltip,
        items: menuState.items,
      };
      const serialized = JSON.stringify(updatePayload);
      if (serialized !== lastPayloadJson) {
        lastPayloadJson = serialized;
        sendToHelper(updatePayload);
      }
      return true;
    })().finally(() => {
      refreshInFlight = null;
    });

    return refreshInFlight;
  }

  function scheduleRefresh(delayMs = 150) {
    if (stopped || !child) return;
    if (refreshTimer) return;
    refreshTimer = setTimeout(
      () => {
        refreshTimer = null;
        void refresh();
      },
      Math.max(0, delayMs),
    );
    refreshTimer.unref?.();
  }

  async function handleAction(actionId) {
    if (stopped) return;
    const port = getActivePort();

    if (actionId === 'open') {
      openDashboardUrl(`http://localhost:${port}`, {
        platform,
        execFileImpl,
      });
      return;
    }

    if (actionId === 'copy_lan_url') {
      const infoRes = await fetchJson('/api/info');
      const info = infoRes.ok && infoRes.data ? infoRes.data : lastInfo;
      const lanUrl =
        (typeof info?.url === 'string' && info.url.trim()) ||
        (info?.primaryIp && info.primaryIp !== '127.0.0.1'
          ? `http://${info.primaryIp}:${port}`
          : `http://localhost:${port}`);
      writeClipboardImpl(lanUrl);
      return;
    }

    if (actionId === 'copy_pin') {
      const infoRes = await fetchJson('/api/info');
      const info = infoRes.ok && infoRes.data ? infoRes.data : lastInfo;
      const pin =
        info?.officeSecurity?.enabled &&
        typeof info?.officeSecurity?.pin === 'string'
          ? info.officeSecurity.pin.trim()
          : '';
      if (pin) {
        writeClipboardImpl(pin);
      }
      return;
    }

    if (actionId === 'autostart') {
      const nextEnabled = !lastAutostartEnabled;
      const res = await fetchJson('/api/network-settings/autostart', {
        method: 'POST',
        body: { enabled: nextEnabled },
      });
      if (res.ok && res.data && typeof res.data.enabled === 'boolean') {
        lastAutostartEnabled = res.data.enabled;
        lastPayloadJson = '';
      }
      await refresh();
      return;
    }

    if (actionId === 'restart') {
      const res = await fetchJson('/api/network-settings/restart', {
        method: 'POST',
        body: {},
      });
      if (res.ok) {
        lastPayloadJson = '';
        scheduleRefresh(600);
      }
      return;
    }

    if (actionId === 'quit') {
      await fetchJson('/api/network-settings/stop', {
        method: 'POST',
        body: {},
      });
      stop();
    }
  }

  function handleStdoutData(chunk) {
    if (stopped) return;
    stdoutBuffer += String(chunk || '');
    const lines = stdoutBuffer.split(/\r?\n/);
    stdoutBuffer = lines.pop() || '';
    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (!msg || typeof msg !== 'object') continue;
      if (msg.type === 'ready') {
        void refresh();
      } else if (msg.type === 'action' && typeof msg.id === 'string') {
        void handleAction(msg.id);
      } else if (msg.type === 'error') {
        warnOnce(
          `${msg.message || 'Native tray helper unavailable'}; continuing without tray icon.`,
        );
      }
    }
  }

  function cleanupChild() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (refreshTimer) {
      clearTimeout(refreshTimer);
      refreshTimer = null;
    }
    child = null;
  }

  function start() {
    if (started) {
      return { started: Boolean(child), reason: 'already_started' };
    }
    started = true;
    stopped = false;

    const eligibility = shouldEnableTray({ platform, env, noTray });
    if (!eligibility.enabled) {
      return { started: false, reason: eligibility.reason };
    }

    const helperPath =
      explicitHelperPath ||
      resolveTrayHelperPath({ platform, arch, env, projectRoot, fsImpl });
    if (!helperPath) {
      warnOnce(
        'Native tray helper binary not found; continuing without tray icon.',
      );
      return { started: false, reason: 'missing_helper' };
    }

    let proc;
    try {
      proc = spawnImpl(helperPath, [], {
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      warnOnce(
        `Failed to launch native tray helper (${err?.message || err}); continuing without tray icon.`,
      );
      return { started: false, reason: 'spawn_failed' };
    }

    if (!proc) {
      warnOnce(
        'Failed to launch native tray helper; continuing without tray icon.',
      );
      return { started: false, reason: 'spawn_failed' };
    }

    child = proc;
    stdoutBuffer = '';
    lastPayloadJson = '';

    proc.stdin?.on?.('error', () => {});
    proc.stdout?.on?.('data', handleStdoutData);
    proc.stderr?.on?.('data', () => {});

    proc.on?.('error', (err) => {
      if (!stopped) {
        warnOnce(
          `Native tray helper error (${err?.message || err}); continuing without tray icon.`,
        );
      }
      cleanupChild();
    });

    proc.on?.('exit', (code, signal) => {
      if (!stopped && (code !== 0 || signal)) {
        warnOnce(
          `Native tray helper exited unexpectedly (code=${code}, signal=${signal}); continuing without tray icon.`,
        );
      }
      cleanupChild();
    });

    if (pollIntervalMs > 0) {
      pollTimer = setInterval(() => {
        void refresh();
      }, pollIntervalMs);
      pollTimer.unref?.();
    }

    // Push initial state promptly in case helper is ready immediately
    scheduleRefresh(100);

    return { started: true, reason: 'started', helperPath };
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    const proc = child;
    cleanupChild();
    if (!proc) return;

    try {
      if (proc.stdin && !proc.stdin.destroyed) {
        proc.stdin.write('{"type":"quit"}\n');
        proc.stdin.end();
      }
    } catch {}

    const killTimer = setTimeout(() => {
      try {
        proc.kill?.('SIGTERM');
      } catch {}
    }, 250);
    killTimer.unref?.();
  }

  return {
    start,
    stop,
    refresh,
    scheduleRefresh,
    handleAction,
    isRunning: () => Boolean(child && !stopped),
  };
}

module.exports = {
  parseStartupFlags,
  shouldEnableTray,
  getTargetKey,
  resolveTrayHelperPath,
  readHostRuntimeTokenFromFile,
  buildTrayMenuState,
  openDashboardUrl,
  createTrayController,
};
