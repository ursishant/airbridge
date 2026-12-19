'use strict';

const os = require('node:os');
const path = require('node:path');

const HOST_TOKEN_PREFIX = 'host-token-';
const HOST_TOKEN_SUFFIX = '.json';

/**
 * Resolves the standard OS Application Support / config directory for AirBridge:
 * - AIRBRIDGE_DATA_DIR override if set
 * - macOS: ~/Library/Application Support/AirBridge
 * - Windows: %APPDATA%/AirBridge (or ~/AppData/Roaming/AirBridge)
 * - Linux/other: $XDG_CONFIG_HOME/airbridge (or ~/.config/airbridge)
 */
function getAppDataDir(env = process.env, platform = process.platform, homeDir = os.homedir()) {
  if (env && env.AIRBRIDGE_DATA_DIR) {
    return path.resolve(env.AIRBRIDGE_DATA_DIR);
  }
  if (platform === 'darwin') {
    return path.join(homeDir, 'Library', 'Application Support', 'AirBridge');
  }
  if (platform === 'win32') {
    const appData = (env && env.APPDATA) || path.join(homeDir, 'AppData', 'Roaming');
    return path.join(appData, 'AirBridge');
  }
  const xdgConfig = (env && env.XDG_CONFIG_HOME) || path.join(homeDir, '.config');
  return path.join(xdgConfig, 'airbridge');
}

function normalizePortNumber(port) {
  const num = Number(port);
  if (!Number.isInteger(num) || num < 1 || num > 65535) {
    return null;
  }
  return num;
}

function getHostTokenFilePath(appDataDir, port) {
  const safePort = normalizePortNumber(port);
  if (typeof appDataDir !== 'string' || !appDataDir || !safePort) {
    return null;
  }
  const resolvedDir = path.resolve(appDataDir);
  const filePath = path.resolve(resolvedDir, `${HOST_TOKEN_PREFIX}${safePort}${HOST_TOKEN_SUFFIX}`);
  if (!filePath.startsWith(resolvedDir + path.sep)) {
    return null;
  }
  return filePath;
}

module.exports = {
  HOST_TOKEN_PREFIX,
  HOST_TOKEN_SUFFIX,
  getAppDataDir,
  normalizePortNumber,
  getHostTokenFilePath,
};
