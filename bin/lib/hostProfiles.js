'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const STORE_VERSION = 1;
const ALIAS_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

function getHostsConfigPath(options = {}) {
  if (options.configPath && typeof options.configPath === 'string') {
    return path.resolve(options.configPath);
  }

  const platform = options.platform || process.platform;
  const env = options.env || process.env;
  const homeDir = options.homeDir || os.homedir();

  if (platform === 'win32') {
    const appDataDir =
      (options.appDataDir && String(options.appDataDir).trim()) ||
      (env && env.APPDATA && String(env.APPDATA).trim()) ||
      path.join(homeDir, 'AppData', 'Roaming');
    return path.join(appDataDir, 'airbridge', 'hosts.json');
  }

  const xdgConfigHome =
    (options.xdgConfigHome && String(options.xdgConfigHome).trim()) ||
    (env && env.XDG_CONFIG_HOME && String(env.XDG_CONFIG_HOME).trim()) ||
    path.join(homeDir, '.config');
  return path.join(xdgConfigHome, 'airbridge', 'hosts.json');
}

function normalizeAlias(rawAlias) {
  const trimmed = typeof rawAlias === 'string' ? rawAlias.trim() : '';
  if (!trimmed) {
    throw new Error('Host alias is required.');
  }
  if (trimmed === '.' || trimmed === '..' || !ALIAS_RE.test(trimmed)) {
    throw new Error(
      `Invalid host alias "${rawAlias}". Use 1-64 letters, digits, ".", "_", or "-" starting with a letter or digit.`,
    );
  }
  return trimmed;
}

function deriveAliasFromBaseUrl(baseUrl) {
  const { host } = normalizeBaseUrl(baseUrl);
  const cleaned = host
    .replace(/^\[|\]$/g, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^[^a-zA-Z0-9]+/, '')
    .slice(0, 64);
  if (
    cleaned &&
    cleaned !== '.' &&
    cleaned !== '..' &&
    ALIAS_RE.test(cleaned)
  ) {
    return cleaned;
  }
  return 'host';
}

function normalizeBaseUrl(rawUrl) {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!trimmed) {
    throw new Error('Host URL is required.');
  }

  let urlObj;
  try {
    urlObj = new URL(trimmed);
  } catch {
    throw new Error(`Invalid host URL: ${rawUrl}`);
  }

  if (urlObj.protocol !== 'http:' && urlObj.protocol !== 'https:') {
    throw new Error(`Unsupported protocol for host URL: ${urlObj.protocol}`);
  }

  const port = urlObj.port
    ? Number(urlObj.port)
    : urlObj.protocol === 'https:'
      ? 443
      : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid port in host URL: ${rawUrl}`);
  }

  return {
    baseUrl: urlObj.origin,
    host: urlObj.hostname,
    port,
    protocol: urlObj.protocol,
  };
}

function normalizePin(rawPin) {
  if (rawPin === undefined || rawPin === null) {
    return null;
  }
  const trimmed = String(rawPin).trim();
  return trimmed.length > 0 ? trimmed : null;
}

function createEmptyStore() {
  return {
    version: STORE_VERSION,
    defaultAlias: null,
    hosts: {},
  };
}

function loadHostProfiles(options = {}) {
  const configPath = getHostsConfigPath(options);
  let raw;
  try {
    raw = fs.readFileSync(configPath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return createEmptyStore();
    }
    throw err;
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(
      `Host profiles file at ${configPath} contains invalid JSON.`,
    );
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(
      `Host profiles file at ${configPath} has an invalid format.`,
    );
  }

  const hosts = {};
  const rawHosts =
    parsed.hosts &&
    typeof parsed.hosts === 'object' &&
    !Array.isArray(parsed.hosts)
      ? parsed.hosts
      : {};

  for (const [key, entry] of Object.entries(rawHosts)) {
    if (!entry || typeof entry !== 'object') continue;
    let alias;
    let normalizedUrl;
    try {
      alias = normalizeAlias(entry.alias || key);
      normalizedUrl = normalizeBaseUrl(entry.baseUrl);
    } catch {
      continue;
    }
    const pin = normalizePin(entry.pin);
    const record = {
      alias,
      baseUrl: normalizedUrl.baseUrl,
      updatedAt:
        typeof entry.updatedAt === 'string' && entry.updatedAt.trim()
          ? entry.updatedAt
          : new Date(0).toISOString(),
    };
    if (pin !== null) {
      record.pin = pin;
    }
    hosts[alias] = record;
  }

  const defaultAlias =
    typeof parsed.defaultAlias === 'string' && hosts[parsed.defaultAlias]
      ? parsed.defaultAlias
      : null;

  return {
    version: STORE_VERSION,
    defaultAlias,
    hosts,
  };
}

function saveHostProfiles(store, options = {}) {
  const configPath = getHostsConfigPath(options);
  const platform = options.platform || process.platform;
  const dir = path.dirname(configPath);
  fs.mkdirSync(dir, {
    recursive: true,
    ...(platform !== 'win32' ? { mode: 0o700 } : {}),
  });

  const payload = {
    version: STORE_VERSION,
    defaultAlias:
      store &&
      store.defaultAlias &&
      store.hosts &&
      store.hosts[store.defaultAlias]
        ? store.defaultAlias
        : null,
    hosts: (store && store.hosts) || {},
  };

  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
  const tmpSuffix = `${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
  const tmpPath = `${configPath}.tmp.${tmpSuffix}`;

  try {
    fs.writeFileSync(tmpPath, serialized, {
      encoding: 'utf8',
      ...(platform !== 'win32' ? { mode: 0o600 } : {}),
    });
    if (platform !== 'win32') {
      fs.chmodSync(tmpPath, 0o600);
    }
    fs.renameSync(tmpPath, configPath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {}
    throw err;
  }

  return configPath;
}

function redactHostProfile(profile, defaultAlias = null) {
  if (!profile) return null;
  return {
    alias: profile.alias,
    baseUrl: profile.baseUrl,
    hasPin: Boolean(profile.pin),
    isDefault: Boolean(defaultAlias && profile.alias === defaultAlias),
    updatedAt: profile.updatedAt,
  };
}

function upsertHostProfile(input, options = {}) {
  const alias = normalizeAlias(input && input.alias);
  const { baseUrl } = normalizeBaseUrl(input && input.baseUrl);
  const pin = normalizePin(input && input.pin);
  const now =
    options.now instanceof Date
      ? options.now.toISOString()
      : typeof options.now === 'string'
        ? options.now
        : new Date().toISOString();

  const store = loadHostProfiles(options);
  const entry = {
    alias,
    baseUrl,
    updatedAt: now,
  };
  if (pin !== null) {
    entry.pin = pin;
  }
  store.hosts[alias] = entry;
  if (input && input.setDefault) {
    store.defaultAlias = alias;
  }

  const configPath = saveHostProfiles(store, options);
  return {
    profile: redactHostProfile(entry, store.defaultAlias),
    defaultAlias: store.defaultAlias,
    configPath,
  };
}

function removeHostProfile(rawAlias, options = {}) {
  const alias = normalizeAlias(rawAlias);
  const store = loadHostProfiles(options);
  if (!Object.prototype.hasOwnProperty.call(store.hosts, alias)) {
    throw new Error(
      `Unknown host profile "${alias}". Run "airbridge hosts list" to view saved hosts.`,
    );
  }

  const removed = store.hosts[alias];
  delete store.hosts[alias];
  const wasDefault = store.defaultAlias === alias;
  if (wasDefault) {
    store.defaultAlias = null;
  }

  const configPath = saveHostProfiles(store, options);
  return {
    removed: redactHostProfile(removed, null),
    wasDefault,
    defaultAlias: store.defaultAlias,
    configPath,
  };
}

function setDefaultHostProfile(rawAlias, options = {}) {
  const store = loadHostProfiles(options);
  if (rawAlias === null || rawAlias === undefined) {
    store.defaultAlias = null;
    const configPath = saveHostProfiles(store, options);
    return {
      defaultAlias: null,
      profile: null,
      configPath,
    };
  }

  const alias = normalizeAlias(rawAlias);
  if (!Object.prototype.hasOwnProperty.call(store.hosts, alias)) {
    throw new Error(
      `Unknown host profile "${alias}". Run "airbridge hosts list" to view saved hosts.`,
    );
  }

  store.defaultAlias = alias;
  const configPath = saveHostProfiles(store, options);
  return {
    defaultAlias: alias,
    profile: redactHostProfile(store.hosts[alias], alias),
    configPath,
  };
}

function getHostProfile(rawAlias, options = {}) {
  const alias = normalizeAlias(rawAlias);
  const store = loadHostProfiles(options);
  const entry = store.hosts[alias] || null;
  if (!entry) return null;
  return {
    ...entry,
    isDefault: store.defaultAlias === alias,
  };
}

function getDefaultHostProfile(options = {}) {
  const store = loadHostProfiles(options);
  if (!store.defaultAlias || !store.hosts[store.defaultAlias]) {
    return null;
  }
  return {
    ...store.hosts[store.defaultAlias],
    isDefault: true,
  };
}

function listHostProfiles(options = {}) {
  const configPath = getHostsConfigPath(options);
  const store = loadHostProfiles(options);
  const hosts = Object.values(store.hosts)
    .sort((a, b) => a.alias.localeCompare(b.alias))
    .map((entry) => redactHostProfile(entry, store.defaultAlias));
  return {
    defaultAlias: store.defaultAlias,
    configPath,
    hosts,
  };
}

module.exports = {
  STORE_VERSION,
  getHostsConfigPath,
  normalizeAlias,
  deriveAliasFromBaseUrl,
  normalizeBaseUrl,
  loadHostProfiles,
  saveHostProfiles,
  redactHostProfile,
  upsertHostProfile,
  removeHostProfile,
  setDefaultHostProfile,
  getHostProfile,
  getDefaultHostProfile,
  listHostProfiles,
};
