const crypto = require('crypto');
const os = require('os');
const { BOOT_HOST_SECRET } = require('./session');
const { sanitizeMdnsLabel } = require('../lib/mdnsResponder');

function normalizeIpAddress(ip) {
  if (!ip) return '';
  return String(ip)
    .trim()
    .toLowerCase()
    .replace(/^::ffff:/, '');
}

/**
 * Normalizes remote address to clean IP string.
 */
function getNormalizedRemoteAddress(req) {
  let remote = '';
  if (req.socket && req.socket.remoteAddress) {
    remote = req.socket.remoteAddress;
  }
  return normalizeIpAddress(remote);
}

/**
 * Checks if socket connection is strictly from loopback (127.0.0.1, ::1).
 */
function isLoopbackAddress(ip) {
  const clean = (ip || '').toLowerCase().replace(/^::ffff:/, '');
  return clean === '127.0.0.1' || clean === '::1';
}

// Short-TTL cache for local network interface IPs to avoid synchronous kernel syscalls on every chunk request
let cachedHostIps = null;
let cachedHostIpsAt = 0;
const HOST_IPS_CACHE_TTL_MS = 3000;

/**
 * Returns bound server host IPs and loopback names for host/CORS origin verification.
 */
function getHostAddresses() {
  const now = Date.now();
  if (cachedHostIps && now - cachedHostIpsAt < HOST_IPS_CACHE_TTL_MS) {
    return cachedHostIps;
  }
  const ips = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
  try {
    const interfaces = os.networkInterfaces();
    for (const name of Object.keys(interfaces)) {
      for (const iface of interfaces[name]) {
        if (iface.address) {
          ips.add(iface.address.toLowerCase());
        }
      }
    }
  } catch {}
  cachedHostIps = ips;
  cachedHostIpsAt = now;
  return ips;
}

/**
 * Checks if an IP belongs to one of the host's own local interfaces.
 */
function isHostAddress(ip) {
  if (!ip) return false;
  if (isLoopbackAddress(ip)) return true;
  const clean = ip.toLowerCase().replace(/^::ffff:/, '');
  const hostIps = getHostAddresses();
  return hostIps.has(clean);
}

/**
 * Validates whether the request originated from the local host machine.
 */
function isHostRequest(req, requireToken = false) {
  if (req.headers && req.headers['x-airbridge-simulated-peer']) {
    return false;
  }
  if (req.query && req.query.simulatePeer === '1') {
    return false;
  }

  const token =
    (req.headers && req.headers['x-airbridge-host-token']) ||
    (req.query && req.query.hostToken);

  if (typeof token === 'string') {
    const tokenBuf = Buffer.from(token, 'utf8');
    const secretBuf = Buffer.from(BOOT_HOST_SECRET, 'utf8');
    if (
      tokenBuf.length === secretBuf.length &&
      crypto.timingSafeEqual(tokenBuf, secretBuf)
    ) {
      return true;
    }
  }

  if (requireToken) {
    return false;
  }

  const remoteIp = getNormalizedRemoteAddress(req);
  return isHostAddress(remoteIp);
}

function normalizePort(port) {
  if (port === null || port === undefined || port === '') return null;
  const num = Number(port);
  if (!Number.isInteger(num) || num < 1 || num > 65535) return null;
  return String(num);
}

const DEFAULT_HTTP_PORT = normalizePort(process.env.PORT || 5050) || '5050';
const DEFAULT_HTTPS_PORT =
  process.env.DISABLE_HTTPS === '1'
    ? null
    : normalizePort(process.env.HTTPS_PORT || Number(DEFAULT_HTTP_PORT) + 393);

const allowedOriginPorts = {
  httpPort: DEFAULT_HTTP_PORT,
  httpsPort: DEFAULT_HTTPS_PORT,
};

function parseConfiguredOrigin(raw) {
  if (typeof raw !== 'string') {
    return { ok: false, reason: 'expected a string origin' };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, empty: true, reason: 'empty origin' };
  }
  if (trimmed === '*' || trimmed.includes('*')) {
    return {
      ok: false,
      wildcard: true,
      reason: 'wildcard origins are not allowed',
    };
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: 'invalid URL syntax' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: 'protocol must be http: or https:' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: 'credentials are not allowed in origins' };
  }
  if (parsed.pathname !== '/' || parsed.search || parsed.hash) {
    return {
      ok: false,
      reason: 'origin must not contain a path, query string, or hash',
    };
  }
  if (!parsed.hostname || parsed.origin === 'null') {
    return { ok: false, reason: 'missing hostname' };
  }
  const effectivePort =
    parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
  return {
    ok: true,
    value: {
      origin: parsed.origin,
      protocol: parsed.protocol,
      hostname: parsed.hostname.toLowerCase(),
      port: effectivePort,
    },
  };
}

const configuredOrigins = {
  publicUrl: null,
  entries: [],
};

function configureOriginSettings({
  publicUrl = process.env.AIRBRIDGE_PUBLIC_URL,
  allowedOrigins = process.env.AIRBRIDGE_ALLOWED_ORIGINS,
  warn = console.warn,
} = {}) {
  const warnFn = typeof warn === 'function' ? warn : () => {};
  const entries = [];
  const seen = new Set();
  let parsedPublicUrl = null;

  if (typeof publicUrl === 'string' && publicUrl.trim()) {
    const res = parseConfiguredOrigin(publicUrl);
    if (res.ok) {
      parsedPublicUrl = res.value;
      seen.add(res.value.origin);
      entries.push(res.value);
    } else if (!res.empty) {
      warnFn(
        `[Security] Ignoring invalid AIRBRIDGE_PUBLIC_URL "${publicUrl.trim()}": ${res.reason}`,
      );
    }
  }

  if (typeof allowedOrigins === 'string' && allowedOrigins.trim()) {
    for (const part of allowedOrigins.split(',')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const res = parseConfiguredOrigin(trimmed);
      if (res.ok) {
        if (!seen.has(res.value.origin)) {
          seen.add(res.value.origin);
          entries.push(res.value);
        }
      } else if (!res.empty) {
        warnFn(
          `[Security] Ignoring invalid entry in AIRBRIDGE_ALLOWED_ORIGINS "${trimmed}": ${res.reason}`,
        );
      }
    }
  }

  configuredOrigins.publicUrl = parsedPublicUrl;
  configuredOrigins.entries = entries;
  return {
    publicUrl: parsedPublicUrl ? parsedPublicUrl.origin : null,
    allowedOrigins: entries.map((e) => e.origin),
  };
}

configureOriginSettings();

function getPublicUrlInfo() {
  return configuredOrigins.publicUrl
    ? { ...configuredOrigins.publicUrl }
    : null;
}

function getPublicUrl() {
  return configuredOrigins.publicUrl
    ? configuredOrigins.publicUrl.origin
    : null;
}

function getConfiguredAllowedOrigins() {
  return configuredOrigins.entries.map((entry) => entry.origin);
}

function getConfiguredOriginHosts() {
  const hosts = [];
  const seen = new Set();
  for (const entry of configuredOrigins.entries) {
    if (entry.hostname && !seen.has(entry.hostname)) {
      seen.add(entry.hostname);
      hosts.push(entry.hostname);
    }
  }
  return hosts;
}

function setAllowedOriginPorts({ httpPort, httpsPort } = {}) {
  if (httpPort !== undefined) {
    allowedOriginPorts.httpPort = normalizePort(httpPort);
  }
  if (httpsPort !== undefined) {
    allowedOriginPorts.httpsPort = normalizePort(httpsPort);
  }
}

function getAllowedOriginPorts() {
  return { ...allowedOriginPorts };
}

function isLocalHostName(host) {
  if (!host) return false;
  const cleanHost = String(host).trim().toLowerCase();
  if (!cleanHost) return false;
  const unbracketedHost = cleanHost.replace(/^\[|\]$/g, '');
  const hostAddresses = getHostAddresses();
  if (hostAddresses.has(cleanHost) || hostAddresses.has(unbracketedHost)) {
    return true;
  }
  const osHostname = os.hostname().toLowerCase();
  const cleanOsHost = osHostname.replace(/\.local$/, '');
  const sanitizedLocalHost = `${sanitizeMdnsLabel(osHostname)}.local`;
  return (
    cleanHost === osHostname ||
    cleanHost === `${cleanOsHost}.local` ||
    cleanHost === sanitizedLocalHost
  );
}

function isAllowedRequestHost(req, ports = null) {
  const rawHost = req && req.headers ? req.headers.host : null;
  if (typeof rawHost !== 'string') return false;
  const trimmed = rawHost.trim();
  if (!trimmed || /[\s/@\\?#]/.test(trimmed)) return false;

  const isEncrypted = Boolean(req?.socket && req.socket.encrypted);
  const scheme = isEncrypted ? 'https:' : 'http:';

  try {
    const parsed = new URL(`${scheme}//${trimmed}`);
    if (
      parsed.username ||
      parsed.password ||
      parsed.pathname !== '/' ||
      parsed.search ||
      parsed.hash ||
      !parsed.hostname
    ) {
      return false;
    }

    const host = parsed.hostname.toLowerCase();
    const hasExplicitPort = parsed.port !== '';
    const effectivePort = parsed.port || (isEncrypted ? '443' : '80');

    for (const allowed of configuredOrigins.entries) {
      if (host !== allowed.hostname) continue;
      if (hasExplicitPort) {
        if (parsed.port === allowed.port) return true;
      } else if (allowed.port === '80' || allowed.port === '443') {
        return true;
      }
    }

    const httpPort = normalizePort(
      ports && ports.httpPort !== undefined
        ? ports.httpPort
        : allowedOriginPorts.httpPort,
    );
    const httpsPort = normalizePort(
      ports && ports.httpsPort !== undefined
        ? ports.httpsPort
        : allowedOriginPorts.httpsPort,
    );
    const expectedPort = isEncrypted ? httpsPort : httpPort;
    if (!expectedPort || effectivePort !== expectedPort) {
      return false;
    }

    return isLocalHostName(host);
  } catch {
    return false;
  }
}

function isAllowedBrowserOrigin(req, ports = null) {
  const origin = req && req.headers ? req.headers.origin : null;
  if (!origin) return true;

  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
      return false;

    const effectivePort =
      parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
    const host = parsed.hostname.toLowerCase();

    for (const allowed of configuredOrigins.entries) {
      if (
        parsed.protocol === allowed.protocol &&
        host === allowed.hostname &&
        effectivePort === allowed.port
      ) {
        return true;
      }
    }

    const httpPort = normalizePort(
      ports && ports.httpPort !== undefined
        ? ports.httpPort
        : allowedOriginPorts.httpPort,
    );
    const httpsPort = normalizePort(
      ports && ports.httpsPort !== undefined
        ? ports.httpsPort
        : allowedOriginPorts.httpsPort,
    );
    const expectedPort = parsed.protocol === 'https:' ? httpsPort : httpPort;
    if (!expectedPort || effectivePort !== expectedPort) {
      return false;
    }

    return isLocalHostName(host);
  } catch {
    return false;
  }
}

module.exports = {
  normalizeIpAddress,
  getNormalizedRemoteAddress,
  isLoopbackAddress,
  isHostAddress,
  isHostRequest,
  getHostAddresses,
  parseConfiguredOrigin,
  configureOriginSettings,
  getPublicUrl,
  getPublicUrlInfo,
  getConfiguredAllowedOrigins,
  getConfiguredOriginHosts,
  setAllowedOriginPorts,
  getAllowedOriginPorts,
  isAllowedRequestHost,
  isAllowedBrowserOrigin,
};
