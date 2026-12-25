'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const {
  execFile: defaultExecFile,
  spawn: defaultSpawn,
} = require('node:child_process');
const { readHostRuntimeToken } = require('../security/hostRuntimeToken');
const { openBrowserUrl } = require('./openBrowserUrl');
const { writeOsClipboard } = require('./osClipboard');

const SUPPORTED_TRAY_PLATFORMS = new Set(['darwin', 'win32', 'linux']);
const DEFAULT_POLL_INTERVAL_MS = 5000;
const DEFAULT_FALLBACK_POLL_INTERVAL_MS = 60000;
const DEFAULT_REFRESH_DEBOUNCE_MS = 50;
const REQUEST_TIMEOUT_MS = 3000;
const DEFAULT_NOTIFY_COOLDOWN_MS = 4000;
const DEFAULT_NOTICE_TOOLTIP_MS = 5000;
const VALID_NOTIFY_LEVELS = new Set(['info', 'warning', 'error']);

function sanitizeTrayMessage(value, secrets = [], maxLen = 200) {
  let text = typeof value === 'string' ? value : String(value || '');
  text = text
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (Array.isArray(secrets)) {
    for (const secret of secrets) {
      if (typeof secret === 'string' && secret.length > 0) {
        text = text.split(secret).join('[redacted]');
      }
    }
  }
  if (text.length > maxLen) {
    text = `${text.slice(0, maxLen - 1)}…`;
  }
  return text;
}

function isTruthyEnv(value) {
  if (typeof value !== 'string') return false;
  const normalized = value.trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes';
}

function normalizePort(port) {
  const num = Number(port);
  if (!Number.isInteger(num) || num < 1 || num > 65535) {
    return null;
  }
  return num;
}

function parseServerCliFlags(argv = process.argv.slice(2), env = process.env) {
  const args = Array.isArray(argv) ? argv : [];
  const hiddenByFlag = args.includes('--hidden');
  const noTrayByFlag = args.includes('--no-tray');
  const hidden = hiddenByFlag || isTruthyEnv(env.AIRBRIDGE_HIDDEN);
  const noTray = noTrayByFlag || isTruthyEnv(env.AIRBRIDGE_NO_TRAY);
  const autoOpenDisabled =
    hidden ||
    env.AUTO_OPEN === 'false' ||
    isTruthyEnv(env.AIRBRIDGE_NO_AUTO_OPEN);

  return {
    hidden,
    noTray,
    autoOpenDisabled,
  };
}

function shouldEnableTray({
  platform = process.platform,
  env = process.env,
  argv = process.argv.slice(2),
} = {}) {
  const args = Array.isArray(argv) ? argv : [];
  if (args.includes('--no-tray')) {
    return { enabled: false, reason: 'disabled_by_flag' };
  }
  if (isTruthyEnv(env.AIRBRIDGE_NO_TRAY)) {
    return { enabled: false, reason: 'disabled_by_env' };
  }
  if (!SUPPORTED_TRAY_PLATFORMS.has(platform)) {
    return { enabled: false, reason: 'unsupported_platform' };
  }
  if (platform === 'linux') {
    const hasDisplay =
      typeof env.DISPLAY === 'string' && env.DISPLAY.trim().length > 0;
    const hasWayland =
      typeof env.WAYLAND_DISPLAY === 'string' &&
      env.WAYLAND_DISPLAY.trim().length > 0;
    if (!hasDisplay && !hasWayland) {
      return { enabled: false, reason: 'headless_linux' };
    }
  }
  return { enabled: true, reason: null };
}

function getTrayHelperTargetName(
  platform = process.platform,
  arch = process.arch,
) {
  if (platform === 'darwin') {
    return {
      target: arch === 'arm64' ? 'macos-arm64' : 'macos-x64',
      binName: 'airbridge-tray',
    };
  }
  if (platform === 'win32') {
    return { target: 'windows-x64', binName: 'airbridge-tray.exe' };
  }
  if (platform === 'linux') {
    return { target: 'linux-x64', binName: 'airbridge-tray' };
  }
  return null;
}

function isReadableExecutable(filePath, platform = process.platform) {
  if (typeof filePath !== 'string' || !filePath.trim()) return false;
  try {
    const mode =
      platform === 'win32'
        ? fs.constants.R_OK
        : fs.constants.R_OK | fs.constants.X_OK;
    fs.accessSync(filePath, mode);
    return true;
  } catch {
    return false;
  }
}

function resolveTrayHelperPath({
  platform = process.platform,
  arch = process.arch,
  env = process.env,
  projectRoot = path.resolve(__dirname, '../..'),
  accessCheck = isReadableExecutable,
} = {}) {
  if (
    typeof env.AIRBRIDGE_TRAY_HELPER_PATH === 'string' &&
    env.AIRBRIDGE_TRAY_HELPER_PATH.trim()
  ) {
    const explicitPath = path.resolve(env.AIRBRIDGE_TRAY_HELPER_PATH.trim());
    if (accessCheck(explicitPath, platform)) {
      return explicitPath;
    }
  }

  const spec = getTrayHelperTargetName(platform, arch);
  if (!spec) return null;

  const resolvedRoot = path.resolve(projectRoot);
  const candidates = [
    path.resolve(
      resolvedRoot,
      'tools',
      'tray-helper',
      'bin',
      spec.target,
      spec.binName,
    ),
    path.resolve(resolvedRoot, 'tools', 'tray-helper', spec.binName),
  ];

  for (const candidate of candidates) {
    if (
      candidate.startsWith(resolvedRoot + path.sep) &&
      accessCheck(candidate, platform)
    ) {
      return candidate;
    }
  }

  return null;
}

function buildTrayMenuModel({
  info = null,
  autostartEnabled = false,
  restarting = false,
  port = 5050,
} = {}) {
  const safePort = normalizePort(info?.port) || normalizePort(port) || 5050;
  const lanUrl =
    typeof info?.url === 'string' && info.url.trim()
      ? info.url.trim()
      : `http://localhost:${safePort}`;
  const httpsUrl =
    typeof info?.httpsUrl === 'string' && info.httpsUrl.trim()
      ? info.httpsUrl.trim()
      : null;
  const connectedCount = Number.isInteger(info?.connectedCount)
    ? Math.max(0, info.connectedCount)
    : 0;
  const officeSecurityEnabled = Boolean(info?.officeSecurity?.enabled);

  const peerLabel = connectedCount === 1 ? '1 peer' : `${connectedCount} peers`;
  const statusLabel = restarting
    ? 'AirBridge Restarting...'
    : 'AirBridge Running';

  // Never include the room PIN in the top-level tooltip or menu item labels.
  const tooltip = restarting
    ? 'AirBridge — Restarting...'
    : `AirBridge — Running (${lanUrl}, ${peerLabel})`;

  const items = [
    { type: 'item', id: 'status_header', label: statusLabel, enabled: false },
    {
      type: 'item',
      id: 'lan_url_info',
      label: `LAN: ${lanUrl}`,
      enabled: false,
    },
  ];

  if (httpsUrl) {
    items.push({
      type: 'item',
      id: 'https_url_info',
      label: `HTTPS: ${httpsUrl}`,
      enabled: false,
    });
  }

  items.push(
    {
      type: 'item',
      id: 'peers_info',
      label: `Connected Peers: ${connectedCount}`,
      enabled: false,
    },
    { type: 'separator' },
    {
      type: 'item',
      id: 'open_dashboard',
      label: 'Open AirBridge',
      enabled: true,
    },
    {
      type: 'item',
      id: 'copy_lan_url',
      label: 'Copy LAN URL',
      enabled: true,
    },
  );

  if (officeSecurityEnabled) {
    items.push({
      type: 'item',
      id: 'copy_room_pin',
      label: 'Copy Room PIN',
      enabled: true,
    });
  }

  items.push(
    { type: 'separator' },
    {
      type: 'checkbox',
      id: 'toggle_autostart',
      label: 'Launch at Startup',
      enabled: true,
      checked: Boolean(autostartEnabled),
    },
    {
      type: 'item',
      id: 'restart_server',
      label: 'Restart Server',
      enabled: !restarting,
    },
    {
      type: 'item',
      id: 'quit_airbridge',
      label: 'Quit AirBridge',
      enabled: true,
    },
  );

  return { tooltip, items };
}

function defaultOpenUrl(
  url,
  { platform = process.platform, execFile = defaultExecFile } = {},
) {
  if (typeof url !== 'string' || !/^https?:\/\/localhost:\d+/i.test(url)) {
    return;
  }
  openBrowserUrl(url, { platform, execFile });
}

function defaultWriteClipboard(
  text,
  {
    platform = process.platform,
    env = process.env,
    spawn = defaultSpawn,
    timeoutMs = 2000,
  } = {},
) {
  if (typeof text !== 'string' || text.length === 0) {
    return Promise.resolve(false);
  }
  if (platform === 'darwin' || platform === 'win32') {
    return writeOsClipboard(text, { platform, env, spawn, timeoutMs });
  }
  if (platform === 'linux') {
    const hasWayland =
      typeof env.WAYLAND_DISPLAY === 'string' &&
      env.WAYLAND_DISPLAY.trim().length > 0;
    const hasX11 =
      typeof env.DISPLAY === 'string' && env.DISPLAY.trim().length > 0;
    if (!hasWayland && !hasX11) {
      return Promise.resolve(false);
    }

    const candidates = hasWayland
      ? [
          { cmd: 'wl-copy', args: [] },
          { cmd: 'xclip', args: ['-selection', 'clipboard'] },
          { cmd: 'xsel', args: ['--clipboard', '--input'] },
        ]
      : [
          { cmd: 'xclip', args: ['-selection', 'clipboard'] },
          { cmd: 'xsel', args: ['--clipboard', '--input'] },
        ];

    return new Promise((resolve) => {
      const tryCandidate = (index) => {
        if (index >= candidates.length) {
          resolve(false);
          return;
        }
        const { cmd, args } = candidates[index];
        let settled = false;
        let child = null;
        let timer = null;

        const next = (ok) => {
          if (settled) return;
          settled = true;
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          if (ok) {
            resolve(true);
          } else {
            tryCandidate(index + 1);
          }
        };

        if (timeoutMs > 0) {
          timer = setTimeout(() => {
            try {
              child?.kill?.('SIGTERM');
            } catch {}
            next(false);
          }, timeoutMs);
          timer.unref?.();
        }

        try {
          child = spawn(cmd, args, {
            env,
            stdio: ['pipe', 'ignore', 'ignore'],
          });
          if (!child) {
            next(false);
            return;
          }
          child.unref?.();
          child.on?.('error', () => next(false));
          child.on?.('close', (code) => next(code === 0));
          child.on?.('exit', (code) => next(code === 0));
          child.stdin?.on?.('error', () => next(false));
          child.stdin?.end(text, 'utf8');
        } catch {
          next(false);
        }
      };

      tryCandidate(0);
    });
  }
  return Promise.resolve(false);
}

function defaultRequestLocalApi({
  port,
  method = 'GET',
  pathname = '/api/info',
  token = null,
  body = null,
  timeoutMs = REQUEST_TIMEOUT_MS,
}) {
  return new Promise((resolve, reject) => {
    const safePort = normalizePort(port);
    if (!safePort) {
      reject(new Error(`Invalid local port: ${port}`));
      return;
    }

    const payload =
      body !== null && body !== undefined ? JSON.stringify(body) : null;
    const headers = {
      Accept: 'application/json',
    };
    if (typeof token === 'string' && token.length > 0) {
      headers['x-airbridge-host-token'] = token;
    }
    if (payload !== null) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload, 'utf8');
    }

    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: safePort,
        path: pathname,
        method,
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          if (raw.length < 256 * 1024) {
            raw += chunk;
          }
        });
        res.on('end', () => {
          let json = null;
          try {
            json = raw ? JSON.parse(raw) : null;
          } catch {}
          resolve({
            ok: res.statusCode >= 200 && res.statusCode < 300,
            status: res.statusCode || 0,
            data: json,
          });
        });
      },
    );

    req.on('timeout', () => {
      req.destroy(new Error('Local API request timed out'));
    });
    req.on('error', reject);
    if (payload !== null) {
      req.write(payload);
    }
    req.end();
  });
}

function createTrayController(options = {}) {
  const {
    getPort = () => 5050,
    appDataDir = '',
    platform = process.platform,
    arch = process.arch,
    env = process.env,
    argv = process.argv.slice(2),
    projectRoot = path.resolve(__dirname, '../..'),
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    notifyCooldownMs = DEFAULT_NOTIFY_COOLDOWN_MS,
    noticeTooltipMs = DEFAULT_NOTICE_TOOLTIP_MS,
    nowImpl = () => Date.now(),
    fallbackPollIntervalMs,
    refreshDebounceMs = DEFAULT_REFRESH_DEBOUNCE_MS,
    getStateSnapshot = null,
    getAutostartStatus = null,
    getHostToken = null,
    helperPath: explicitHelperPath = null,
    spawnImpl = defaultSpawn,
    execFileImpl = defaultExecFile,
    requestLocalApi = defaultRequestLocalApi,
    readHostTokenImpl = readHostRuntimeToken,
    writeClipboardImpl = defaultWriteClipboard,
    openUrlImpl = defaultOpenUrl,
    logger = console,
  } = options;

  const hasInProcessSnapshot = typeof getStateSnapshot === 'function';
  const effectivePollIntervalMs = hasInProcessSnapshot
    ? fallbackPollIntervalMs !== undefined
      ? fallbackPollIntervalMs
      : options.pollIntervalMs === 0
        ? 0
        : DEFAULT_FALLBACK_POLL_INTERVAL_MS
    : pollIntervalMs;

  let child = null;
  let pollTimer = null;
  let noticeTooltipTimer = null;
  let debounceTimer = null;
  let retryTimer = null;
  let stopped = false;
  let warnedOnce = false;
  let ready = false;
  let supportsNotify = false;
  let restarting = false;
  let refreshInFlight = false;
  let refreshPromise = null;
  let pendingRefresh = false;
  let autostartLoaded = false;
  let currentPort = normalizePort(getPort()) || 5050;
  let lastInfo = null;
  let autostartEnabled = false;
  let stdoutBuffer = '';
  let lastSentPayload = '';
  let noticeTooltip = null;
  const lastNotifyAt = new Map();

  function getKnownSecrets(extraSecrets = []) {
    const secrets = [];
    if (Array.isArray(extraSecrets)) {
      for (const s of extraSecrets) {
        if (typeof s === 'string' && s.length > 0) secrets.push(s);
      }
    }
    const pin = lastInfo?.officeSecurity?.pin;
    if (typeof pin === 'string' && pin.length > 0) {
      secrets.push(pin);
    }
    return secrets;
  }

  function logWarning(message, extraSecrets = []) {
    try {
      if (logger && typeof logger.warn === 'function') {
        const safe = sanitizeTrayMessage(
          message,
          getKnownSecrets(extraSecrets),
        );
        logger.warn(`[AirBridge Tray] ${safe}`);
      }
    } catch {}
  }

  function warnOnce(message) {
    if (warnedOnce) return;
    warnedOnce = true;
    logWarning(message);
  }

  function getActivePort() {
    const resolved = normalizePort(getPort());
    if (resolved) {
      currentPort = resolved;
    }
    return currentPort;
  }

  function readTokenForPort(port) {
    if (typeof getHostToken === 'function') {
      try {
        const token = getHostToken();
        if (typeof token === 'string' && token.length > 0) {
          return token;
        }
      } catch {}
    }
    if (!appDataDir) return null;
    try {
      const record = readHostTokenImpl({ appDataDir, port });
      return record && typeof record.token === 'string' ? record.token : null;
    } catch {
      return null;
    }
  }

  function sendCommand(payload) {
    if (!child || child.killed || !child.stdin || child.stdin.destroyed) {
      return false;
    }
    try {
      const serialized = JSON.stringify(payload);
      if (payload.type === 'update' && serialized === lastSentPayload) {
        return true;
      }
      if (payload.type === 'update') {
        lastSentPayload = serialized;
      }
      child.stdin.write(`${serialized}\n`);
      return true;
    } catch {
      return false;
    }
  }

  function pushMenuUpdate() {
    const model = buildTrayMenuModel({
      info: lastInfo,
      autostartEnabled,
      restarting,
      port: getActivePort(),
    });
    sendCommand({
      type: 'update',
      tooltip: noticeTooltip || model.tooltip,
      items: model.items,
    });
  }

  function clearNoticeTooltipTimer() {
    if (noticeTooltipTimer) {
      clearTimeout(noticeTooltipTimer);
      noticeTooltipTimer = null;
    }
  }

  function emitNotification({
    title = 'AirBridge',
    body = '',
    level = 'info',
    key = '',
    secrets = [],
  } = {}) {
    const knownSecrets = getKnownSecrets(secrets);
    const safeLevel = VALID_NOTIFY_LEVELS.has(level) ? level : 'info';
    const safeTitle =
      sanitizeTrayMessage(title, knownSecrets, 80) || 'AirBridge';
    const safeBody = sanitizeTrayMessage(body, knownSecrets, 200);
    const rateKey = key || `${safeLevel}:${safeTitle}:${safeBody}`;

    if (notifyCooldownMs > 0) {
      const now = nowImpl();
      const prev = lastNotifyAt.get(rateKey);
      if (typeof prev === 'number' && now - prev < notifyCooldownMs) {
        return false;
      }
      if (lastNotifyAt.size >= 64) {
        lastNotifyAt.clear();
      }
      lastNotifyAt.set(rateKey, now);
    }

    const sent = sendCommand({
      type: 'notify',
      title: safeTitle,
      body: safeBody,
      level: safeLevel,
    });

    if (!supportsNotify && !stopped) {
      noticeTooltip = sanitizeTrayMessage(
        safeBody ? `${safeTitle}: ${safeBody}` : safeTitle,
        knownSecrets,
        120,
      );
      lastSentPayload = '';
      pushMenuUpdate();
      clearNoticeTooltipTimer();
      if (noticeTooltipMs > 0) {
        noticeTooltipTimer = setTimeout(() => {
          noticeTooltipTimer = null;
          noticeTooltip = null;
          lastSentPayload = '';
          if (!stopped) {
            pushMenuUpdate();
          }
        }, noticeTooltipMs);
        noticeTooltipTimer.unref?.();
      }
    }

    return sent;
  }

  async function readInProcessSnapshot() {
    if (!hasInProcessSnapshot) return null;
    try {
      const snapshot = await getStateSnapshot();
      if (snapshot && typeof snapshot === 'object') {
        lastInfo = snapshot;
        if (normalizePort(snapshot.port)) {
          currentPort = normalizePort(snapshot.port);
        }
        restarting = false;
        return snapshot;
      }
    } catch {
      // Keep last known state if snapshot read fails transiently.
    }
    return null;
  }

  async function executeRefreshPass() {
    if (stopped) return;

    if (hasInProcessSnapshot) {
      await readInProcessSnapshot();

      if (!autostartLoaded && typeof getAutostartStatus === 'function') {
        autostartLoaded = true;
        try {
          const status = await getAutostartStatus();
          if (typeof status === 'boolean') {
            autostartEnabled = status;
          } else if (status && typeof status === 'object') {
            autostartEnabled = Boolean(status.enabled);
          }
        } catch {}
      }
    } else {
      const port = getActivePort();
      const token = readTokenForPort(port);

      try {
        const infoRes = await requestLocalApi({
          port,
          method: 'GET',
          pathname: '/api/info',
          token,
        });
        if (infoRes && infoRes.ok && infoRes.data) {
          lastInfo = infoRes.data;
          if (normalizePort(infoRes.data.port)) {
            currentPort = normalizePort(infoRes.data.port);
          }
          restarting = false;
        }
      } catch {
        // Server may be temporarily rebinding; keep last known state.
      }

      if (token) {
        try {
          const autoRes = await requestLocalApi({
            port: getActivePort(),
            method: 'GET',
            pathname: '/api/network-settings/autostart',
            token,
          });
          if (autoRes && autoRes.ok && autoRes.data) {
            autostartEnabled = Boolean(autoRes.data.enabled);
          }
        } catch {}
      }
    }

    if (!stopped) {
      pushMenuUpdate();
    }
  }

  function refresh() {
    if (stopped) return Promise.resolve();
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (refreshInFlight) {
      pendingRefresh = true;
      return refreshPromise;
    }
    refreshInFlight = true;
    refreshPromise = (async () => {
      try {
        do {
          pendingRefresh = false;
          await executeRefreshPass();
        } while (pendingRefresh && !stopped);
      } finally {
        refreshInFlight = false;
        refreshPromise = null;
      }
    })();
    return refreshPromise;
  }

  function scheduleRefresh() {
    if (stopped || !child) return;
    if (refreshInFlight) {
      pendingRefresh = true;
      return;
    }
    if (debounceTimer) {
      return;
    }
    if (refreshDebounceMs <= 0) {
      void refresh();
      return;
    }
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      if (!stopped && child) {
        void refresh();
      }
    }, refreshDebounceMs);
    debounceTimer.unref?.();
  }

  function setAutostartEnabled(enabled) {
    autostartEnabled = Boolean(enabled);
    autostartLoaded = true;
    if (!stopped && child) {
      scheduleRefresh();
    }
  }

  async function handleAction(actionId) {
    if (stopped || typeof actionId !== 'string') return;
    const port = getActivePort();
    const secrets = [];

    try {
      if (actionId === 'open_dashboard') {
        openUrlImpl(`http://localhost:${port}`, {
          platform,
          execFile: execFileImpl,
        });
        return;
      }

      if (actionId === 'copy_lan_url') {
        if (hasInProcessSnapshot) {
          const snapshot = await readInProcessSnapshot();
          const verifiedUrl =
            snapshot && typeof snapshot.url === 'string' && snapshot.url.trim()
              ? snapshot.url.trim()
              : `http://localhost:${getActivePort()}`;
          if (!stopped) {
            pushMenuUpdate();
          }
          const copied = await Promise.resolve(
            writeClipboardImpl(verifiedUrl, {
              platform,
              env,
              spawn: spawnImpl,
            }),
          );
          if (copied === false) {
            logWarning(
              'Copy LAN URL failed: OS clipboard write failed',
              secrets,
            );
            emitNotification({
              title: 'Copy LAN URL Failed',
              body: 'Could not write the LAN URL to the system clipboard.',
              level: 'error',
              key: 'copy_lan_url_clipboard_failed',
              secrets,
            });
          }
          return;
        }
        const token = readTokenForPort(port);
        if (token) secrets.push(token);
        const infoRes = await requestLocalApi({
          port,
          method: 'GET',
          pathname: '/api/info',
          token,
        });
        if (!infoRes || !infoRes.ok || !infoRes.data) {
          const reason = infoRes?.data?.error || `HTTP ${infoRes?.status || 0}`;
          logWarning(`Copy LAN URL failed (${reason})`, secrets);
          emitNotification({
            title: 'Copy LAN URL Failed',
            body: 'Could not retrieve the LAN URL from AirBridge.',
            level: 'error',
            key: 'copy_lan_url_api_failed',
            secrets,
          });
          return;
        }
        lastInfo = infoRes.data;
        if (!stopped) {
          pushMenuUpdate();
        }
        const verifiedUrl =
          typeof infoRes.data.url === 'string' && infoRes.data.url.trim()
            ? infoRes.data.url.trim()
            : `http://localhost:${port}`;
        const copied = await Promise.resolve(
          writeClipboardImpl(verifiedUrl, { platform, env, spawn: spawnImpl }),
        );
        if (copied === false) {
          logWarning('Copy LAN URL failed: OS clipboard write failed', secrets);
          emitNotification({
            title: 'Copy LAN URL Failed',
            body: 'Could not write the LAN URL to the system clipboard.',
            level: 'error',
            key: 'copy_lan_url_clipboard_failed',
            secrets,
          });
        }
        return;
      }

      if (actionId === 'copy_room_pin') {
        if (hasInProcessSnapshot) {
          const snapshot = await readInProcessSnapshot();
          const pin = snapshot?.officeSecurity?.pin;
          if (
            !snapshot?.officeSecurity?.enabled ||
            typeof pin !== 'string' ||
            pin.length === 0
          ) {
            logWarning(
              'Copy Room PIN failed: Office Security PIN unavailable',
              secrets,
            );
            emitNotification({
              title: 'Copy Room PIN Unavailable',
              body: 'Office Security PIN is not currently enabled.',
              level: 'warning',
              key: 'copy_room_pin_unavailable',
              secrets,
            });
            return;
          }
          const pinSecrets = [...secrets, pin];
          const copied = await Promise.resolve(
            writeClipboardImpl(pin, {
              platform,
              env,
              spawn: spawnImpl,
            }),
          );
          if (copied === false) {
            logWarning(
              'Copy Room PIN failed: OS clipboard write failed',
              pinSecrets,
            );
            emitNotification({
              title: 'Copy Room PIN Failed',
              body: 'Could not write the Room PIN to the system clipboard.',
              level: 'error',
              key: 'copy_room_pin_clipboard_failed',
              secrets: pinSecrets,
            });
          }
          return;
        }
        const token = readTokenForPort(port);
        if (token) secrets.push(token);
        if (!token) {
          logWarning('Copy Room PIN failed: host runtime token missing');
          emitNotification({
            title: 'Copy Room PIN Failed',
            body: 'Host authorization token is unavailable. Try restarting AirBridge.',
            level: 'error',
            key: 'copy_room_pin_no_token',
          });
          return;
        }
        const infoRes = await requestLocalApi({
          port,
          method: 'GET',
          pathname: '/api/info',
          token,
        });
        if (!infoRes || !infoRes.ok || !infoRes.data) {
          const reason = infoRes?.data?.error || `HTTP ${infoRes?.status || 0}`;
          logWarning(`Copy Room PIN failed (${reason})`, secrets);
          emitNotification({
            title: 'Copy Room PIN Failed',
            body: 'Could not retrieve Office Security settings from AirBridge.',
            level: 'error',
            key: 'copy_room_pin_api_failed',
            secrets,
          });
          return;
        }
        lastInfo = infoRes.data;
        const pin = infoRes.data.officeSecurity?.pin;
        if (
          !infoRes.data.officeSecurity?.enabled ||
          typeof pin !== 'string' ||
          pin.length === 0
        ) {
          logWarning(
            'Copy Room PIN failed: Office Security PIN unavailable',
            secrets,
          );
          emitNotification({
            title: 'Copy Room PIN Unavailable',
            body: 'Office Security PIN is not currently enabled.',
            level: 'warning',
            key: 'copy_room_pin_unavailable',
            secrets,
          });
          return;
        }
        const pinSecrets = [...secrets, pin];
        const copied = await Promise.resolve(
          writeClipboardImpl(pin, {
            platform,
            env,
            spawn: spawnImpl,
          }),
        );
        if (copied === false) {
          logWarning(
            'Copy Room PIN failed: OS clipboard write failed',
            pinSecrets,
          );
          emitNotification({
            title: 'Copy Room PIN Failed',
            body: 'Could not write the Room PIN to the system clipboard.',
            level: 'error',
            key: 'copy_room_pin_clipboard_failed',
            secrets: pinSecrets,
          });
        }
        return;
      }

      const token = readTokenForPort(port);
      if (token) secrets.push(token);

      if (actionId === 'toggle_autostart') {
        if (!token) {
          logWarning('Launch at Startup failed: host runtime token missing');
          emitNotification({
            title: 'Launch at Startup Failed',
            body: 'Host authorization token is unavailable. Try restarting AirBridge.',
            level: 'error',
            key: 'autostart_no_token',
          });
          return;
        }
        let currentEnabled = autostartEnabled;
        try {
          const statusRes = await requestLocalApi({
            port,
            method: 'GET',
            pathname: '/api/network-settings/autostart',
            token,
          });
          if (statusRes && statusRes.ok && statusRes.data) {
            currentEnabled = Boolean(statusRes.data.enabled);
          }
        } catch {}

        const toggleRes = await requestLocalApi({
          port,
          method: 'POST',
          pathname: '/api/network-settings/autostart',
          token,
          body: { enabled: !currentEnabled },
        });
        if (toggleRes && toggleRes.ok && toggleRes.data) {
          autostartEnabled = Boolean(toggleRes.data.enabled);
          autostartLoaded = true;
          pushMenuUpdate();
        } else {
          const reason =
            toggleRes?.data?.error || `HTTP ${toggleRes?.status || 0}`;
          logWarning(`Launch at Startup update failed (${reason})`, secrets);
          emitNotification({
            title: 'Launch at Startup Failed',
            body:
              typeof toggleRes?.data?.error === 'string' &&
              toggleRes.data.error.trim()
                ? toggleRes.data.error.trim()
                : 'Could not update Launch at Startup setting.',
            level: 'error',
            key: 'autostart_api_failed',
            secrets,
          });
          pushMenuUpdate();
        }
        return;
      }

      if (actionId === 'restart_server') {
        if (!token) {
          logWarning('Restart Server failed: host runtime token missing');
          emitNotification({
            title: 'Restart Server Failed',
            body: 'Host authorization token is unavailable. Restart AirBridge from the dashboard or terminal.',
            level: 'error',
            key: 'restart_no_token',
          });
          return;
        }
        restarting = true;
        pushMenuUpdate();
        const restartRes = await requestLocalApi({
          port,
          method: 'POST',
          pathname: '/api/network-settings/restart',
          token,
          body: {},
        });
        if (!restartRes || !restartRes.ok) {
          restarting = false;
          pushMenuUpdate();
          const apiError =
            typeof restartRes?.data?.error === 'string' &&
            restartRes.data.error.trim()
              ? restartRes.data.error.trim()
              : `HTTP ${restartRes?.status || 0}`;
          logWarning(`Restart Server failed (${apiError})`, secrets);
          emitNotification({
            title: 'Restart Server Failed',
            body: `${apiError}. Check network settings in the AirBridge dashboard and try again.`,
            level: 'error',
            key: 'restart_api_failed',
            secrets,
          });
          return;
        }
        const nextPort = normalizePort(
          restartRes?.data?.targetRuntime?.httpPort,
        );
        if (nextPort) {
          currentPort = nextPort;
        }
        if (retryTimer) {
          clearTimeout(retryTimer);
          retryTimer = null;
        }
        retryTimer = setTimeout(() => {
          retryTimer = null;
          void refresh();
        }, 400);
        retryTimer.unref?.();
        return;
      }

      if (actionId === 'quit_airbridge') {
        if (!token) {
          logWarning('Quit AirBridge failed: host runtime token missing');
          emitNotification({
            title: 'Quit AirBridge Failed',
            body: 'Host authorization token is unavailable. Stop AirBridge from your terminal or activity monitor.',
            level: 'error',
            key: 'quit_no_token',
          });
          return;
        }
        const stopRes = await requestLocalApi({
          port,
          method: 'POST',
          pathname: '/api/network-settings/stop',
          token,
          body: {},
        });
        if (!stopRes || !stopRes.ok) {
          const apiError =
            typeof stopRes?.data?.error === 'string' &&
            stopRes.data.error.trim()
              ? stopRes.data.error.trim()
              : `HTTP ${stopRes?.status || 0}`;
          logWarning(`Quit AirBridge failed (${apiError})`, secrets);
          emitNotification({
            title: 'Quit AirBridge Failed',
            body: `${apiError}. Try stopping AirBridge from the dashboard or terminal.`,
            level: 'error',
            key: 'quit_api_failed',
            secrets,
          });
        }
      }
    } catch (err) {
      // Never propagate tray action errors into the server process.
      if (actionId === 'restart_server' && restarting) {
        restarting = false;
        pushMenuUpdate();
      }
      const errMsg =
        err && typeof err.message === 'string' && err.message.trim()
          ? err.message.trim()
          : 'Unexpected error';
      logWarning(`Tray action "${actionId}" failed: ${errMsg}`, secrets);
      const titleMap = {
        open_dashboard: 'Open AirBridge Failed',
        copy_lan_url: 'Copy LAN URL Failed',
        copy_room_pin: 'Copy Room PIN Failed',
        toggle_autostart: 'Launch at Startup Failed',
        restart_server: 'Restart Server Failed',
        quit_airbridge: 'Quit AirBridge Failed',
      };
      const guidance =
        actionId === 'restart_server'
          ? ' Check the AirBridge dashboard or restart manually.'
          : '';
      emitNotification({
        title: titleMap[actionId] || 'AirBridge Action Failed',
        body: `${errMsg}.${guidance}`,
        level: 'error',
        key: `${actionId}_exception`,
        secrets,
      });
    }
  }

  function handleStdoutData(chunk) {
    stdoutBuffer += String(chunk || '');
    let newlineIdx = stdoutBuffer.indexOf('\n');
    while (newlineIdx !== -1) {
      const line = stdoutBuffer.slice(0, newlineIdx).trim();
      stdoutBuffer = stdoutBuffer.slice(newlineIdx + 1);
      newlineIdx = stdoutBuffer.indexOf('\n');
      if (!line) continue;

      let msg = null;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (!msg || typeof msg !== 'object') continue;

      if (msg.type === 'ready') {
        ready = true;
        supportsNotify = Boolean(
          msg.notify === true || msg.capabilities?.notify === true,
        );
        lastSentPayload = '';
        void refresh();
      } else if (msg.type === 'unavailable') {
        warnOnce(
          `Native tray unavailable (${msg.reason || 'desktop tray protocol not present'}); continuing without tray icon.`,
        );
        stop();
      } else if (msg.type === 'action' && typeof msg.id === 'string') {
        void handleAction(msg.id);
      }
    }
  }

  function start() {
    if (child || stopped) {
      return {
        started: false,
        reason: stopped ? 'stopped' : 'already_started',
      };
    }

    const eligibility = shouldEnableTray({ platform, env, argv });
    if (!eligibility.enabled) {
      return { started: false, reason: eligibility.reason };
    }

    const resolvedHelper =
      explicitHelperPath ||
      resolveTrayHelperPath({ platform, arch, env, projectRoot });
    if (!resolvedHelper) {
      warnOnce(
        'Native tray helper binary not found; continuing without tray icon.',
      );
      return { started: false, reason: 'helper_not_found' };
    }

    try {
      child = spawnImpl(resolvedHelper, [], {
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      warnOnce(
        `Failed to launch native tray helper (${err && err.message ? err.message : 'spawn error'}); continuing without tray icon.`,
      );
      child = null;
      return { started: false, reason: 'spawn_failed' };
    }

    child.stdin?.on?.('error', () => {});
    child.stdout?.on?.('data', handleStdoutData);
    child.stderr?.on?.('data', () => {});

    child.on?.('error', (err) => {
      if (!stopped) {
        warnOnce(
          `Native tray helper error (${err && err.message ? err.message : 'unknown'}); continuing without tray icon.`,
        );
      }
      cleanupTimersAndRef();
    });

    child.on?.('exit', (code, signal) => {
      if (!stopped && (code !== 0 || signal)) {
        warnOnce(
          `Native tray helper exited unexpectedly (code=${code}, signal=${signal}); continuing without tray icon.`,
        );
      }
      cleanupTimersAndRef();
    });

    if (effectivePollIntervalMs > 0) {
      pollTimer = setInterval(() => {
        void refresh();
      }, effectivePollIntervalMs);
      pollTimer.unref?.();
    }

    void refresh();
    return { started: true, helperPath: resolvedHelper };
  }

  function clearAllTimers() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    clearNoticeTooltipTimer();
    noticeTooltip = null;
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    pendingRefresh = false;
  }

  function cleanupTimersAndRef() {
    clearAllTimers();
    child = null;
    ready = false;
    supportsNotify = false;
  }

  function updatePort(nextPort) {
    const safePort = normalizePort(nextPort);
    if (safePort) {
      currentPort = safePort;
    }
    restarting = false;
    lastSentPayload = '';
    if (!stopped && child) {
      void refresh();
    }
  }

  function stop() {
    stopped = true;
    clearAllTimers();
    const activeChild = child;
    child = null;
    ready = false;
    supportsNotify = false;
    if (!activeChild) {
      return;
    }
    try {
      if (activeChild.stdin && !activeChild.stdin.destroyed) {
        activeChild.stdin.write('{"type":"quit"}\n');
        activeChild.stdin.end();
      }
    } catch {}
    try {
      if (!activeChild.killed && typeof activeChild.kill === 'function') {
        activeChild.kill('SIGTERM');
      }
    } catch {}
  }

  return {
    start,
    stop,
    refresh,
    scheduleRefresh,
    setAutostartEnabled,
    updatePort,
    handleAction,
    notify: emitNotification,
    isRunning: () => Boolean(child && !stopped),
    isReady: () => ready,
    supportsNotifications: () => supportsNotify,
    isRestarting: () => restarting,
  };
}

module.exports = {
  SUPPORTED_TRAY_PLATFORMS,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_FALLBACK_POLL_INTERVAL_MS,
  DEFAULT_REFRESH_DEBOUNCE_MS,
  sanitizeTrayMessage,
  parseServerCliFlags,
  shouldEnableTray,
  getTrayHelperTargetName,
  resolveTrayHelperPath,
  buildTrayMenuModel,
  defaultOpenUrl,
  defaultWriteClipboard,
  defaultRequestLocalApi,
  createTrayController,
};
