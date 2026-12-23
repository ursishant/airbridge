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
const DEFAULT_HTTP_PORT = 5050;
const MIN_CONFIGURED_PORT = 1024;
const MAX_PORT = 65535;
const MAX_MESSAGE_BYTES = 64 * 1024;
const MAX_INFO_BYTES = 1024 * 1024;
const DEADLINE_MS = 20000;
const FIREFOX_EXTENSION_ID_RE =
  /^(?:[a-z0-9._-]+@[a-z0-9._-]+|\{[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\})$/i;

function isValidConfiguredPort(value) {
  if (
    typeof value === 'boolean' ||
    value === null ||
    value === undefined ||
    value === ''
  ) {
    return false;
  }
  const num = Number(value);
  return Number.isInteger(num) && num >= MIN_CONFIGURED_PORT && num <= MAX_PORT;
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

function resolveConfiguredPort(options = {}) {
  const env = options.env || process.env;
  const envPortRaw =
    env && env.PORT !== undefined ? String(env.PORT).trim() : '';
  if (envPortRaw !== '') {
    const parsedEnvPort = Number(envPortRaw);
    if (
      Number.isInteger(parsedEnvPort) &&
      parsedEnvPort >= 1 &&
      parsedEnvPort <= MAX_PORT
    ) {
      return parsedEnvPort;
    }
  }

  const appDataDir =
    options.appDataDir || getAppDataDir(env, options.platform, options.homeDir);
  try {
    const statePath = path.join(appDataDir, '.airbridge_state.json');
    const raw = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    const persistedPort = raw?.networkSettings?.httpPort;
    if (isValidConfiguredPort(persistedPort)) {
      return Number(persistedPort);
    }
  } catch {
    // Fall back to default port when state file is absent or unreadable.
  }

  return DEFAULT_HTTP_PORT;
}

function isAirBridgeInfo(info, expectedPort = null) {
  const portNum = Number(info?.port);
  const portMatches =
    expectedPort === null || expectedPort === undefined
      ? Number.isInteger(portNum) && portNum >= 1 && portNum <= MAX_PORT
      : portNum === Number(expectedPort);
  return Boolean(
    info &&
    typeof info === 'object' &&
    portMatches &&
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

function probeAirBridge(deadline, port = resolveConfiguredPort()) {
  checkDeadline(deadline);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (state) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolve(state);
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
            finish('occupied');
            response.destroy();
            return;
          }
          chunks.push(chunk);
        });
        response.on('end', () => {
          try {
            const info = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            finish(
              response.statusCode === 200 && isAirBridgeInfo(info, port)
                ? 'ready'
                : 'occupied',
            );
          } catch {
            finish('occupied');
          }
        });
        response.on('error', () => finish('occupied'));
        response.on('close', () => {
          if (!response.complete) finish('occupied');
        });
      },
    );
    const timeout = setTimeout(
      () => {
        finish('occupied');
        request.destroy();
      },
      Math.max(1, Math.min(1000, deadline - Date.now())),
    );
    request.on('error', (error) =>
      finish(error.code === 'ECONNREFUSED' ? 'absent' : 'occupied'),
    );
  });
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
      !/^chrome-extension:\/\/[a-p]{32}\/$/.test(config.extensionOrigin) ||
      (config.firefoxExtensionId !== undefined &&
        (typeof config.firefoxExtensionId !== 'string' ||
          !FIREFOX_EXTENSION_ID_RE.test(config.firefoxExtensionId)))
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
  const port = options.port || resolveConfiguredPort(options);
  const state = await probeAirBridge(deadline, port);
  if (state === 'occupied') {
    throw new Error(
      `Port ${port} is being used by another app or an unresponsive service.`,
    );
  }
  return {
    running: state === 'ready',
    port,
    url: `http://localhost:${port}`,
  };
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

async function stopServer(deadline = Date.now() + DEADLINE_MS) {
  const config = readConfig();
  const port = resolveConfiguredPort();
  const url = `http://localhost:${port}`;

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
      if (currentState === 'absent') return { running: false, port, url };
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
    if (currentState === 'absent') return { running: false, port, url };
    if (currentState === 'occupied') {
      throw new Error(`Port ${port} is now being used by another app.`);
    }
    await delay(Math.min(200, Math.max(1, deadline - Date.now())));
  }
  throw new Error('AirBridge did not stop before the timeout.');
}

async function ensureServer(deadline = Date.now() + DEADLINE_MS) {
  const config = readConfig();
  const port = resolveConfiguredPort();
  const url = `http://localhost:${port}`;

  if (process.platform !== 'darwin' || typeof process.getuid !== 'function') {
    const initialState = await probeAirBridge(deadline, port);
    if (initialState === 'ready') return { running: true, port, url };
    if (initialState === 'occupied') {
      throw new Error(
        `Port ${port} is being used by another app or an unresponsive service. Close that app and try again.`,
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
    if (config.firefoxExtensionId) {
      childEnv.AIRBRIDGE_FIREFOX_EXTENSION_ID = config.firefoxExtensionId;
    }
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
      const state = await probeAirBridge(deadline, port);
      if (state === 'ready') return { running: true, port, url };
      if (state === 'occupied') {
        throw new Error(
          `Port ${port} is being used by another app or an unresponsive service. Close that app and try again.`,
        );
      }
      await delay(Math.min(200, Math.max(1, deadline - Date.now())));
    }
  }

  await validateService(config, deadline);
  const domain = `gui/${process.getuid()}`;
  const target = `${domain}/${SERVICE_LABEL}`;
  await launchctl(['enable', target], deadline);
  const initialState = await probeAirBridge(deadline, port);
  if (initialState === 'ready') return { running: true, port, url };
  if (initialState === 'occupied')
    throw new Error(
      `Port ${port} is being used by another app or an unresponsive service. Close that app and try again.`,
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
    const state = await probeAirBridge(deadline, port);
    if (state === 'ready') return { running: true, port, url };
    if (state === 'occupied')
      throw new Error(
        `Port ${port} is being used by another app or an unresponsive service. Close that app and try again.`,
      );
    await delay(Math.min(200, Math.max(1, deadline - Date.now())));
  }
}

function isAuthorizedCaller(argv, config) {
  if (!Array.isArray(argv) || !config || typeof config !== 'object') {
    return false;
  }
  const arg2 = typeof argv[2] === 'string' ? argv[2] : '';
  const arg3 = typeof argv[3] === 'string' ? argv[3] : '';
  if (typeof config.extensionOrigin === 'string' && config.extensionOrigin) {
    if (
      arg2 === config.extensionOrigin ||
      arg2 === config.extensionOrigin.slice(0, -1)
    ) {
      return true;
    }
  }
  if (
    typeof config.firefoxExtensionId === 'string' &&
    config.firefoxExtensionId
  ) {
    if (
      arg3 === config.firefoxExtensionId ||
      arg2 === config.firefoxExtensionId
    ) {
      return true;
    }
  }
  return false;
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
  let config;
  try {
    config = readConfig();
  } catch {
    answer({
      ok: false,
      error:
        'AirBridge helper setup is incomplete. Run the AirBridge extension setup again.',
    });
    return;
  }
  if (!isAuthorizedCaller(process.argv, config)) {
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
      !['ensureServer', 'getStatus', 'stopServer'].includes(request.action)
    ) {
      answer({ ok: false, error: 'Unsupported AirBridge request.' });
      return;
    }
    requestStarted = true;
    const operation =
      request.action === 'ensureServer'
        ? ensureServer(deadline)
        : request.action === 'getStatus'
          ? getServerStatus(deadline)
          : stopServer(deadline);
    operation.then(
      (result) => answer({ ok: true, ...result }),
      (error) =>
        answer({
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : 'Unable to start AirBridge.',
        }),
    );
  });
}

if (require.main === module) runNativeHost();

module.exports = {
  ensureServer,
  getServerStatus,
  isAirBridgeInfo,
  isAuthorizedCaller,
  probeAirBridge,
  resolveConfiguredPort,
};
