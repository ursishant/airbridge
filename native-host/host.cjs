#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');
const { setTimeout: delay } = require('node:timers/promises');

const runFile = promisify(execFile);
const SERVICE_LABEL = 'com.airbridge.server';
const DEFAULT_PORT = 5050;
const MIN_PORT = 1024;
const MAX_PORT = 65535;
const MAX_MESSAGE_BYTES = 512 * 1024;
const MAX_CLIPBOARD_BYTES = 256 * 1024;
const MAX_INFO_BYTES = 1024 * 1024;
const DEADLINE_MS = 20000;
const SUPPORTED_ACTIONS = [
  'ensureServer',
  'getStatus',
  'stopServer',
  'getInfo',
  'postClipboard',
];

function isValidPort(value) {
  if (
    typeof value === 'boolean' ||
    value === null ||
    value === undefined ||
    value === ''
  ) {
    return false;
  }
  const num = Number(value);
  return Number.isInteger(num) && num >= MIN_PORT && num <= MAX_PORT;
}

function getAppDataDir(
  env = process.env,
  platform = process.platform,
  homeDir = os.homedir(),
) {
  if (env && env.AIRBRIDGE_DATA_DIR) {
    return path.resolve(env.AIRBRIDGE_DATA_DIR);
  }
  if (platform === 'darwin') {
    return path.join(homeDir, 'Library', 'Application Support', 'AirBridge');
  }
  if (platform === 'win32') {
    const appData =
      (env && env.APPDATA) || path.join(homeDir, 'AppData', 'Roaming');
    return path.join(appData, 'AirBridge');
  }
  const xdgConfig =
    (env && env.XDG_CONFIG_HOME) || path.join(homeDir, '.config');
  return path.join(xdgConfig, 'airbridge');
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

function readJsonFileBounded(filePath, maxBytes = 64 * 1024) {
  let fd;
  try {
    fd = fs.openSync(
      filePath,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0),
    );
    const stats = fs.fstatSync(fd);
    if (!stats.isFile() || stats.size > maxBytes) return null;
    const raw = fs.readFileSync(fd, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* Ignore close errors after read completion. */
      }
    }
  }
}

function readRuntimeTokenPort(appDataDir) {
  let entries;
  try {
    entries = fs.readdirSync(appDataDir);
  } catch {
    return null;
  }

  const candidates = [];
  for (const name of entries) {
    if (!/^host-token-\d+\.json$/.test(name)) continue;
    const parsed = readJsonFileBounded(path.join(appDataDir, name), 16 * 1024);
    if (!parsed || typeof parsed !== 'object') continue;
    if (!isValidPort(parsed.port)) continue;
    const pid = Number.isInteger(parsed.pid) ? parsed.pid : null;
    if (pid !== null && !isProcessAlive(pid)) continue;
    candidates.push({
      port: Number(parsed.port),
      updatedAt: Number(parsed.updatedAt) || 0,
    });
  }
  candidates.sort((a, b) => b.updatedAt - a.updatedAt);
  return candidates.length > 0 ? candidates[0].port : null;
}

function readConfiguredPort(appDataDir, env = process.env) {
  const envPortRaw =
    env && env.PORT !== undefined ? String(env.PORT).trim() : '';
  if (envPortRaw !== '' && isValidPort(envPortRaw)) {
    return Number(envPortRaw);
  }
  const state = readJsonFileBounded(
    path.join(appDataDir, '.airbridge_state.json'),
    512 * 1024,
  );
  const persistedPort = state?.networkSettings?.httpPort;
  if (isValidPort(persistedPort)) {
    return Number(persistedPort);
  }
  return DEFAULT_PORT;
}

function discoverServerPort(options = {}) {
  const env = options.env || process.env;
  const appDataDir =
    options.appDataDir || getAppDataDir(env, options.platform, options.homeDir);
  const runtimePort = readRuntimeTokenPort(appDataDir);
  if (runtimePort !== null) {
    return runtimePort;
  }
  return readConfiguredPort(appDataDir, env);
}

function formatServerUrl(port) {
  return `http://localhost:${port}`;
}

function isAirBridgeInfo(info, expectedPort) {
  return Boolean(
    info &&
    typeof info === 'object' &&
    isValidPort(info.port) &&
    (expectedPort === undefined ||
      Number(info.port) === Number(expectedPort)) &&
    info.isHost === true &&
    typeof info.hostname === 'string' &&
    info.hostname.length > 0 &&
    typeof info.primaryIp === 'string' &&
    Array.isArray(info.allIps) &&
    typeof info.hostToken === 'string' &&
    /^[a-f\d]{64}$/i.test(info.hostToken) &&
    typeof info.downloadsDir === 'string' &&
    ['darwin', 'linux', 'win32'].includes(info.platform) &&
    info.officeSecurity &&
    typeof info.officeSecurity.enabled === 'boolean' &&
    info.roomSettings &&
    typeof info.roomSettings.roomName === 'string',
  );
}

function checkDeadline(deadline) {
  if (Date.now() >= deadline)
    throw new Error(
      'AirBridge took too long to start. Try opening the extension again.',
    );
}

function probeAirBridgeDetailed(deadline, port = discoverServerPort()) {
  checkDeadline(deadline);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolve(result);
    };
    const request = http.get(
      {
        host: '127.0.0.1',
        port,
        path: '/api/info',
        agent: false,
        headers: { Accept: 'application/json' },
      },
      (response) => {
        const chunks = [];
        let size = 0;
        response.on('data', (chunk) => {
          size += chunk.length;
          if (size > MAX_INFO_BYTES) {
            finish({ state: 'occupied', port });
            response.destroy();
            return;
          }
          chunks.push(chunk);
        });
        response.on('end', () => {
          try {
            const info = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (response.statusCode === 200 && isAirBridgeInfo(info, port)) {
              finish({ state: 'ready', port, info });
            } else {
              finish({ state: 'occupied', port });
            }
          } catch {
            finish({ state: 'occupied', port });
          }
        });
        response.on('error', () => finish({ state: 'occupied', port }));
        response.on('close', () => {
          if (!response.complete) finish({ state: 'occupied', port });
        });
      },
    );
    const timeout = setTimeout(
      () => {
        finish({ state: 'occupied', port });
        request.destroy();
      },
      Math.max(1, Math.min(1000, deadline - Date.now())),
    );
    request.on('error', (error) =>
      finish({
        state:
          error.code === 'ECONNREFUSED' || error.code === 'EHOSTUNREACH'
            ? 'absent'
            : 'occupied',
        port,
      }),
    );
  });
}

async function probeAirBridge(deadline, port = discoverServerPort()) {
  const result = await probeAirBridgeDetailed(deadline, port);
  return result.state;
}

function readConfig() {
  const configPath = path.join(__dirname, 'config.json');
  let config;
  let configFd;
  try {
    // Open once and validate/read the same file descriptor to avoid a path
    // replacement between the size check and the read.
    configFd = fs.openSync(
      configPath,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0),
    );
    const configStats = fs.fstatSync(configFd);
    const maxConfigBytes = 16 * 1024;
    if (!configStats.isFile() || configStats.size > maxConfigBytes)
      throw new Error('Invalid config');

    const chunks = [];
    const buffer = Buffer.alloc(4096);
    let totalBytes = 0;
    while (totalBytes <= maxConfigBytes) {
      const bytesRead = fs.readSync(
        configFd,
        buffer,
        0,
        Math.min(buffer.length, maxConfigBytes + 1 - totalBytes),
        null,
      );
      if (bytesRead === 0) break;
      totalBytes += bytesRead;
      if (totalBytes > maxConfigBytes) throw new Error('Invalid config');
      chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
    }
    config = JSON.parse(Buffer.concat(chunks, totalBytes).toString('utf8'));
    const expectedPlist = path.join(
      os.homedir(),
      'Library',
      'LaunchAgents',
      `${SERVICE_LABEL}.plist`,
    );
    if (
      !config ||
      config.serviceLabel !== SERVICE_LABEL ||
      typeof config.projectDir !== 'string' ||
      !path.isAbsolute(config.projectDir) ||
      typeof config.nodePath !== 'string' ||
      !path.isAbsolute(config.nodePath) ||
      (process.platform === 'darwin' &&
        config.servicePlist !== expectedPlist) ||
      typeof config.extensionOrigin !== 'string' ||
      !/^chrome-extension:\/\/[a-p]{32}\/$/.test(config.extensionOrigin)
    )
      throw new Error('Invalid config');
    fs.accessSync(
      config.nodePath,
      process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK,
    );
    if (
      !fs.statSync(path.join(config.projectDir, 'server', 'index.js')).isFile()
    )
      throw new Error('Missing server');
    if (
      process.platform === 'darwin' &&
      !fs.statSync(config.servicePlist).isFile()
    )
      throw new Error('Missing service');
  } catch {
    throw new Error(
      'AirBridge helper setup is incomplete. Run the AirBridge extension setup again.',
    );
  } finally {
    if (configFd !== undefined) {
      try {
        fs.closeSync(configFd);
      } catch {
        /* The config read result is already determined. */
      }
    }
  }
  return config;
}

async function launchctl(args, deadline) {
  checkDeadline(deadline);
  return runFile('/bin/launchctl', args, {
    timeout: Math.max(1, Math.min(3500, deadline - Date.now())),
    maxBuffer: 128 * 1024,
    encoding: 'utf8',
  });
}

async function validateService(config, deadline) {
  let service;
  try {
    const { stdout } = await runFile(
      '/usr/bin/plutil',
      ['-convert', 'json', '-o', '-', config.servicePlist],
      {
        timeout: Math.max(1, Math.min(2000, deadline - Date.now())),
        maxBuffer: 32 * 1024,
        encoding: 'utf8',
      },
    );
    service = JSON.parse(stdout);
  } catch {
    throw new Error(
      'AirBridge background service setup is invalid. Run the extension setup again.',
    );
  }
  const args = service.ProgramArguments;
  const samePath = (left, right) => {
    try {
      return (
        typeof left === 'string' &&
        fs.realpathSync(left) === fs.realpathSync(right)
      );
    } catch {
      return false;
    }
  };
  if (
    service.Label !== SERVICE_LABEL ||
    !samePath(service.WorkingDirectory, config.projectDir) ||
    !Array.isArray(args) ||
    args.length !== 2 ||
    !samePath(args[0], config.nodePath) ||
    typeof args[1] !== 'string' ||
    !samePath(
      path.resolve(service.WorkingDirectory, args[1]),
      path.join(config.projectDir, 'server', 'index.js'),
    )
  )
    throw new Error(
      'AirBridge background service setup has changed. Run the extension setup again.',
    );
}

async function printService(target, deadline) {
  try {
    return (await launchctl(['print', target], deadline)).stdout;
  } catch {
    return null;
  }
}

async function getServerStatus(
  deadline = Date.now() + DEADLINE_MS,
  options = {},
) {
  const port = discoverServerPort(options);
  const state = await probeAirBridge(deadline, port);
  if (state === 'occupied') {
    throw new Error(
      `Port ${port} is being used by another app or an unresponsive service.`,
    );
  }
  return {
    running: state === 'ready',
    port,
    url: formatServerUrl(port),
  };
}

async function getInfo(deadline = Date.now() + DEADLINE_MS, options = {}) {
  const port = discoverServerPort(options);
  const probed = await probeAirBridgeDetailed(deadline, port);
  if (probed.state === 'occupied') {
    throw new Error(
      `Port ${port} is being used by another app or an unresponsive service.`,
    );
  }
  if (probed.state !== 'ready') {
    const err = new Error('AirBridge server is offline.');
    err.offline = true;
    throw err;
  }
  return {
    port,
    url: formatServerUrl(port),
    info: probed.info,
  };
}

function validateClipboardPayload(request) {
  if (
    !request ||
    typeof request !== 'object' ||
    Array.isArray(request) ||
    typeof request.text !== 'string' ||
    request.text.trim().length === 0
  ) {
    const err = new Error('Clipboard text is required.');
    err.status = 400;
    throw err;
  }
  if (Buffer.byteLength(request.text, 'utf8') > MAX_CLIPBOARD_BYTES) {
    const err = new Error('Clipboard text exceeds the 256 KiB limit.');
    err.status = 413;
    throw err;
  }
  return request.text;
}

async function postClipboard(
  request,
  deadline = Date.now() + DEADLINE_MS,
  options = {},
) {
  const text = validateClipboardPayload(request);
  checkDeadline(deadline);
  const port = discoverServerPort(options);
  const body = Buffer.from(JSON.stringify({ text }), 'utf8');

  return new Promise((resolve, reject) => {
    let settled = false;
    const finishResolve = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolve(value);
    };
    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      reject(err);
    };

    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: '/api/clipboard',
        method: 'POST',
        agent: false,
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'Content-Length': body.length,
        },
      },
      (response) => {
        const chunks = [];
        let size = 0;
        response.on('data', (chunk) => {
          size += chunk.length;
          if (size > MAX_INFO_BYTES) {
            response.destroy();
            finishReject(
              new Error('AirBridge returned an oversized response.'),
            );
            return;
          }
          chunks.push(chunk);
        });
        response.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let data = null;
          try {
            data = raw ? JSON.parse(raw) : null;
          } catch {
            data = null;
          }
          const status = response.statusCode || 0;
          if (status >= 200 && status < 300) {
            finishResolve({
              port,
              url: formatServerUrl(port),
              data: data || { ok: true },
            });
            return;
          }
          const errorMessage =
            data && typeof data.error === 'string' && data.error
              ? data.error
              : `Failed to send (${status})`;
          const err = new Error(errorMessage);
          err.status = status;
          finishReject(err);
        });
        response.on('error', () =>
          finishReject(new Error('Unable to read AirBridge response.')),
        );
        response.on('close', () => {
          if (!response.complete) {
            finishReject(new Error('AirBridge closed the connection early.'));
          }
        });
      },
    );

    const timeout = setTimeout(
      () => {
        req.destroy();
        finishReject(new Error('AirBridge did not respond in time.'));
      },
      Math.max(1, Math.min(5000, deadline - Date.now())),
    );

    req.on('error', (error) => {
      if (error.code === 'ECONNREFUSED' || error.code === 'EHOSTUNREACH') {
        const err = new Error('AirBridge server is offline.');
        err.offline = true;
        finishReject(err);
        return;
      }
      finishReject(new Error('Unable to reach the local AirBridge server.'));
    });

    req.end(body);
  });
}

function getPidFile(config) {
  return typeof config.pidFile === 'string' && path.isAbsolute(config.pidFile)
    ? config.pidFile
    : path.join(__dirname, 'server.pid');
}

function readManagedPid(pidFile) {
  try {
    const parsed = Number.parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
  } catch {
    return null;
  }
}

async function stopServer(deadline = Date.now() + DEADLINE_MS, options = {}) {
  const config = readConfig();
  const port = discoverServerPort(options);

  if (process.platform !== 'darwin' || typeof process.getuid !== 'function') {
    const state = await probeAirBridge(deadline, port);
    if (state === 'occupied') {
      throw new Error(
        `Port ${port} is being used by another app or an unresponsive service.`,
      );
    }
    const pidFile = getPidFile(config);
    const pid = readManagedPid(pidFile);
    if (state === 'ready' && !pid) {
      throw new Error(
        'AirBridge was started outside the extension. Stop it from the terminal or app that started it.',
      );
    }
    if (pid) {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        /* Process may have already exited. */
      }
      fs.rmSync(pidFile, { force: true });
    }
    while (Date.now() < deadline) {
      const currentState = await probeAirBridge(deadline, port);
      if (currentState === 'absent') {
        return { running: false, port, url: formatServerUrl(port) };
      }
      if (currentState === 'occupied') {
        throw new Error(`Port ${port} is now being used by another app.`);
      }
      await delay(Math.min(200, Math.max(1, deadline - Date.now())));
    }
    throw new Error('AirBridge did not stop before the timeout.');
  }

  await validateService(config, deadline);
  const domain = `gui/${process.getuid()}`;
  const target = `${domain}/${SERVICE_LABEL}`;
  const state = await probeAirBridge(deadline, port);
  if (state === 'occupied') {
    throw new Error(
      `Port ${port} is being used by another app or an unresponsive service.`,
    );
  }

  const service = await printService(target, deadline);
  if (state === 'ready' && service === null) {
    throw new Error(
      'AirBridge was started outside the extension. Stop it from the app or terminal that started it.',
    );
  }

  await launchctl(['disable', target], deadline);
  if (service !== null) {
    try {
      await launchctl(['bootout', target], deadline);
    } catch {
      if ((await probeAirBridge(deadline, port)) !== 'absent') {
        throw new Error('Unable to stop the AirBridge background service.');
      }
    }
  }

  while (Date.now() < deadline) {
    const currentState = await probeAirBridge(deadline, port);
    if (currentState === 'absent') {
      return { running: false, port, url: formatServerUrl(port) };
    }
    if (currentState === 'occupied') {
      throw new Error(`Port ${port} is now being used by another app.`);
    }
    await delay(Math.min(200, Math.max(1, deadline - Date.now())));
  }
  throw new Error('AirBridge did not stop before the timeout.');
}

async function ensureServer(deadline = Date.now() + DEADLINE_MS, options = {}) {
  const config = readConfig();
  const initialPort = discoverServerPort(options);

  if (process.platform !== 'darwin' || typeof process.getuid !== 'function') {
    const initialState = await probeAirBridge(deadline, initialPort);
    if (initialState === 'ready') {
      return {
        running: true,
        port: initialPort,
        url: formatServerUrl(initialPort),
      };
    }
    if (initialState === 'occupied') {
      throw new Error(
        `Port ${initialPort} is being used by another app or an unresponsive service. Close that app and try again.`,
      );
    }
    const extensionId = config.extensionOrigin.replace(
      /^chrome-extension:\/\/|\/$/g,
      '',
    );
    const serverPath = path.join(config.projectDir, 'server', 'index.js');
    const childEnv = {
      ...process.env,
      AUTO_OPEN: 'false',
      AIRBRIDGE_EXTENSION_ID: extensionId,
    };
    delete childEnv.PORT;
    const child = spawn(config.nodePath, [serverPath], {
      cwd: config.projectDir,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: childEnv,
    });
    child.unref();
    if (child.pid) {
      try {
        fs.writeFileSync(getPidFile(config), `${child.pid}\n`, { mode: 0o600 });
      } catch {
        /* Non-fatal if pid file cannot be written. */
      }
    }
    while (true) {
      checkDeadline(deadline);
      const currentPort = discoverServerPort(options);
      const state = await probeAirBridge(deadline, currentPort);
      if (state === 'ready') {
        return {
          running: true,
          port: currentPort,
          url: formatServerUrl(currentPort),
        };
      }
      if (state === 'occupied') {
        throw new Error(
          `Port ${currentPort} is being used by another app or an unresponsive service. Close that app and try again.`,
        );
      }
      await delay(Math.min(200, Math.max(1, deadline - Date.now())));
    }
  }

  await validateService(config, deadline);
  const domain = `gui/${process.getuid()}`;
  const target = `${domain}/${SERVICE_LABEL}`;
  await launchctl(['enable', target], deadline);
  const initialState = await probeAirBridge(deadline, initialPort);
  if (initialState === 'ready') {
    return {
      running: true,
      port: initialPort,
      url: formatServerUrl(initialPort),
    };
  }
  if (initialState === 'occupied')
    throw new Error(
      `Port ${initialPort} is being used by another app or an unresponsive service. Close that app and try again.`,
    );
  let service = await printService(target, deadline);
  if (service === null) {
    try {
      await launchctl(['bootstrap', domain, config.servicePlist], deadline);
    } catch {
      // Another extension window may have bootstrapped this same service first.
      service = await printService(target, deadline);
      if (service === null)
        throw new Error(
          'Unable to load the AirBridge background service. Run the extension setup again.',
        );
    }
  } else if (!/^\s*pid = \d+\s*$/m.test(service)) {
    try {
      // Without -k, launchd starts a stopped service and preserves a running one.
      await launchctl(['kickstart', target], deadline);
    } catch {
      // A concurrent request or KeepAlive may already be starting the service.
    }
  }

  while (true) {
    checkDeadline(deadline);
    const currentPort = discoverServerPort(options);
    const state = await probeAirBridge(deadline, currentPort);
    if (state === 'ready') {
      return {
        running: true,
        port: currentPort,
        url: formatServerUrl(currentPort),
      };
    }
    if (state === 'occupied')
      throw new Error(
        `Port ${currentPort} is being used by another app or an unresponsive service. Close that app and try again.`,
      );
    await delay(Math.min(200, Math.max(1, deadline - Date.now())));
  }
}

function runNativeHost() {
  const deadline = Date.now() + DEADLINE_MS;
  let completed = false;
  let requestStarted = false;
  let received = Buffer.alloc(0);
  let expectedLength;
  const answer = (message) => {
    if (completed) return;
    completed = true;
    clearTimeout(timer);
    process.stdin.pause();
    const payload = Buffer.from(JSON.stringify(message));
    const header = Buffer.alloc(4);
    header.writeUInt32LE(payload.length);
    process.stdout.write(Buffer.concat([header, payload]), () =>
      process.exit(0),
    );
  };
  const timer = setTimeout(
    () =>
      answer({
        ok: false,
        error:
          'AirBridge took too long to start. Try opening the extension again.',
      }),
    DEADLINE_MS,
  );
  process.stdout.on('error', () => process.exit(1));
  const origin = process.argv[2];
  let authorizedOrigin;
  try {
    authorizedOrigin = readConfig().extensionOrigin;
  } catch {
    answer({
      ok: false,
      error:
        'AirBridge helper setup is incomplete. Run the AirBridge extension setup again.',
    });
    return;
  }
  if (origin !== authorizedOrigin && origin !== authorizedOrigin.slice(0, -1)) {
    answer({
      ok: false,
      error: 'This extension is not authorized to control AirBridge.',
    });
    return;
  }
  process.stdin.on('error', () =>
    answer({ ok: false, error: 'Unable to read the AirBridge request.' }),
  );
  process.stdin.on('end', () => {
    if (
      !completed &&
      (expectedLength === undefined || received.length < expectedLength + 4)
    ) {
      answer({ ok: false, error: 'The AirBridge request was incomplete.' });
    }
  });
  process.stdin.on('data', (chunk) => {
    if (completed || requestStarted) return;
    received = Buffer.concat([received, chunk]);
    if (received.length > MAX_MESSAGE_BYTES + 4) {
      answer({ ok: false, error: 'The AirBridge request is too large.' });
      return;
    }
    if (expectedLength === undefined && received.length >= 4) {
      expectedLength = received.readUInt32LE(0);
      if (expectedLength === 0 || expectedLength > MAX_MESSAGE_BYTES) {
        answer({
          ok: false,
          error: 'The AirBridge request has an invalid length.',
        });
        return;
      }
    }
    if (expectedLength === undefined || received.length < expectedLength + 4)
      return;
    process.stdin.pause();
    if (received.length !== expectedLength + 4) {
      answer({ ok: false, error: 'Only one AirBridge request is supported.' });
      return;
    }
    let request;
    try {
      request = JSON.parse(
        new TextDecoder('utf-8', { fatal: true }).decode(received.subarray(4)),
      );
    } catch {
      answer({ ok: false, error: 'The AirBridge request is not valid JSON.' });
      return;
    }
    if (
      !request ||
      typeof request !== 'object' ||
      Array.isArray(request) ||
      !SUPPORTED_ACTIONS.includes(request.action)
    ) {
      answer({ ok: false, error: 'Unsupported AirBridge request.' });
      return;
    }
    requestStarted = true;
    let operation;
    if (request.action === 'ensureServer') {
      operation = ensureServer(deadline);
    } else if (request.action === 'getStatus') {
      operation = getServerStatus(deadline);
    } else if (request.action === 'stopServer') {
      operation = stopServer(deadline);
    } else if (request.action === 'getInfo') {
      operation = getInfo(deadline);
    } else {
      operation = Promise.resolve().then(() =>
        postClipboard(request, deadline),
      );
    }
    operation.then(
      (result) => answer({ ok: true, ...result }),
      (error) => {
        const errorPayload = {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : 'Unable to start AirBridge.',
        };
        if (error && typeof error.status === 'number') {
          errorPayload.status = error.status;
        }
        if (error && error.offline === true) {
          errorPayload.offline = true;
        }
        answer(errorPayload);
      },
    );
  });
}

if (require.main === module) runNativeHost();

module.exports = {
  MAX_MESSAGE_BYTES,
  MAX_CLIPBOARD_BYTES,
  isValidPort,
  discoverServerPort,
  isAirBridgeInfo,
  getServerStatus,
  getInfo,
  postClipboard,
  ensureServer,
  stopServer,
};
