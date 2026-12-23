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

/**
 * Checks if an IP address is a private LAN or loopback address (RFC1918, IPv4 link-local, IPv6 ULA/link-local).
 */
function isPrivateLanAddress(ip) {
  const clean = normalizeIpAddress(ip);
  if (!clean) return false;
  if (isLoopbackAddress(clean)) return true;

  const ipv4Parts = clean.split('.');
  if (ipv4Parts.length === 4) {
    const octets = ipv4Parts.map((part) => Number(part));
    if (
      octets.every(
        (num, idx) =>
          /^\d{1,3}$/.test(ipv4Parts[idx]) && num >= 0 && num <= 255,
      )
    ) {
      const [a, b] = octets;
      if (a === 10) return true;
      if (a === 172 && b >= 16 && b <= 31) return true;
      if (a === 192 && b === 168) return true;
      if (a === 169 && b === 254) return true;
      return false;
    }
  }

  // IPv6 ULA (fc00::/7) and link-local (fe80::/10)
  if (clean.includes(':')) {
    const firstHextet = clean.split(':')[0];
    if (/^[0-9a-f]{1,4}$/.test(firstHextet)) {
      const val = Number.parseInt(firstHextet, 16);
      if ((val & 0xfe00) === 0xfc00) return true;
      if ((val & 0xffc0) === 0xfe80) return true;
    }
  }

  return false;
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

// Extension origin resolved from AIRBRIDGE_EXTENSION_ID or published Web Store ID fallback
const configuredExtensionId = process.env.AIRBRIDGE_EXTENSION_ID;
const AIRBRIDGE_EXTENSION_ORIGIN = `chrome-extension://${
  /^[a-p]{32}$/.test(configuredExtensionId || '')
    ? configuredExtensionId
    : 'mmcdohjcjbkehiabglfbjoppdlclnndc'
}`;

const VALID_CHROME_EXTENSION_ORIGIN_RE = /^chrome-extension:\/\/[a-p]{32}$/;
const VALID_MOZ_EXTENSION_ORIGIN_RE =
  /^moz-extension:\/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function normalizeExtensionOrigin(raw) {
  if (typeof raw !== 'string') return null;
  let trimmed = raw.trim();
  let end = trimmed.length;
  while (end > 0 && trimmed.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  if (end < trimmed.length) {
    trimmed = trimmed.slice(0, end);
  }
  if (!trimmed) return null;
  if (VALID_CHROME_EXTENSION_ORIGIN_RE.test(trimmed)) {
    return trimmed;
  }
  if (VALID_MOZ_EXTENSION_ORIGIN_RE.test(trimmed)) {
    return trimmed.toLowerCase();
  }
  return null;
}

function getAllowedExtensionOrigins(env = process.env) {
  const origins = new Set([AIRBRIDGE_EXTENSION_ORIGIN]);
  const rawSources = [
    env?.AIRBRIDGE_FIREFOX_EXTENSION_ORIGIN,
    env?.AIRBRIDGE_ALLOWED_EXTENSION_ORIGINS,
  ];
  for (const source of rawSources) {
    if (typeof source !== 'string' || !source.trim()) continue;
    for (const part of source.split(',')) {
      const normalized = normalizeExtensionOrigin(part);
      if (normalized) {
        origins.add(normalized);
      }
    }
  }
  return origins;
}

function isAllowedExtensionOrigin(origin, env = process.env) {
  const normalized = normalizeExtensionOrigin(origin);
  if (!normalized) return false;
  return getAllowedExtensionOrigins(env).has(normalized);
}

function isAllowedExtensionRequest(req, env = process.env) {
  const origin = req && req.headers ? req.headers.origin : null;
  if (!isAllowedExtensionOrigin(origin, env)) return false;
  const remoteIp = getNormalizedRemoteAddress(req);
  return isLoopbackAddress(remoteIp) || isPrivateLanAddress(remoteIp);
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

function isAllowedBrowserOrigin(req, ports = null) {
  const origin = req && req.headers ? req.headers.origin : null;
  if (!origin) return true;
  if (
    origin.startsWith('chrome-extension://') ||
    origin.startsWith('moz-extension://')
  ) {
    return isAllowedExtensionRequest(req);
  }

  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
      return false;

    const effectivePort =
      parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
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

    const host = parsed.hostname.toLowerCase();
    const osHostname = os.hostname().toLowerCase();
    const cleanOsHost = osHostname.replace(/\.local$/, '');
    const sanitizedLocalHost = `${sanitizeMdnsLabel(osHostname)}.local`;
    return (
      getHostAddresses().has(host) ||
      host === osHostname ||
      host === `${cleanOsHost}.local` ||
      host === sanitizedLocalHost
    );
  } catch {
    return false;
  }
}

module.exports = {
  normalizeIpAddress,
  getNormalizedRemoteAddress,
  isLoopbackAddress,
  isPrivateLanAddress,
  isHostAddress,
  isHostRequest,
  getHostAddresses,
  AIRBRIDGE_EXTENSION_ORIGIN,
  getAllowedExtensionOrigins,
  isAllowedExtensionOrigin,
  isAllowedExtensionRequest,
  setAllowedOriginPorts,
  getAllowedOriginPorts,
  isAllowedBrowserOrigin,
};
