const crypto = require('crypto');
const net = require('net');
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

function isTrustProxyEnabled(options = null) {
  if (options && typeof options.trustProxy === 'boolean') {
    return options.trustProxy;
  }
  return process.env.AIRBRIDGE_TRUST_PROXY === '1';
}

function stripIpv6Brackets(host) {
  if (typeof host !== 'string') return '';
  if (host.startsWith('[') && host.endsWith(']')) {
    return host.slice(1, -1);
  }
  return host;
}

function isStrictIpv4(host) {
  return (
    typeof host === 'string' &&
    /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) &&
    net.isIPv4(host)
  );
}

function isStrictDnsHostname(host) {
  if (typeof host !== 'string' || !host || host.length > 253) return false;
  const labels = host.split('.');
  for (const label of labels) {
    if (!label || label.length > 63) return false;
    if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)) return false;
  }
  return true;
}

/**
 * Checks whether a hostname is a private RFC1918 IPv4, link-local IPv4/IPv6,
 * or RFC4193 IPv6 ULA address.
 */
function isPrivateOrLinkLocalIp(host) {
  const bare = stripIpv6Brackets(
    String(host || '')
      .trim()
      .toLowerCase(),
  );
  if (!bare) return false;

  if (isStrictIpv4(bare)) {
    const octets = bare.split('.').map(Number);
    const [a, b] = octets;
    if (a === 10) return true; // 10.0.0.0/8 (RFC 1918)
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC 1918)
    if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC 1918)
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 (RFC 3927 link-local)
    return false;
  }

  if (net.isIPv6(bare)) {
    const firstGroup = bare.split(':')[0] || '';
    if (!firstGroup) return false;
    const val = parseInt(firstGroup, 16);
    if (!Number.isInteger(val)) return false;
    // fe80::/10 (IPv6 link-local)
    if (val >= 0xfe80 && val <= 0xfebf) return true;
    // fc00::/7 (IPv6 unique local address)
    if (val >= 0xfc00 && val <= 0xfdff) return true;
  }

  return false;
}

function isLocalOriginHost(hostname) {
  const host = String(hostname || '')
    .trim()
    .toLowerCase();
  if (!host) return false;
  const bare = stripIpv6Brackets(host);
  const osHostname = os.hostname().toLowerCase();
  const cleanOsHost = osHostname.replace(/\.local$/, '');
  const sanitizedLocalHost = `${sanitizeMdnsLabel(osHostname)}.local`;
  return (
    getHostAddresses().has(host) ||
    getHostAddresses().has(bare) ||
    isLoopbackAddress(bare) ||
    host === osHostname ||
    host === `${cleanOsHost}.local` ||
    host === sanitizedLocalHost
  );
}

function hasDuplicateRawHeader(req, targetLowerName) {
  if (!Array.isArray(req?.rawHeaders)) return false;
  let count = 0;
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const name = req.rawHeaders[i];
    if (typeof name === 'string' && name.toLowerCase() === targetLowerName) {
      count += 1;
      if (count > 1) return true;
    }
  }
  return false;
}

function containsUnsafeHeaderChars(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return /[,/\\?#@]/.test(value);
}

function parseForwardedProto(rawProto) {
  if (Array.isArray(rawProto) || typeof rawProto !== 'string') {
    return null;
  }
  const trimmed = rawProto.trim().toLowerCase();
  if (!trimmed || containsUnsafeHeaderChars(trimmed)) {
    return null;
  }
  if (trimmed === 'http' || trimmed === 'https') {
    return `${trimmed}:`;
  }
  return null;
}

function parseHostHeader(rawHost, protocol) {
  if (Array.isArray(rawHost) || typeof rawHost !== 'string') {
    return null;
  }
  const trimmed = rawHost.trim();
  if (!trimmed || containsUnsafeHeaderChars(trimmed)) {
    return null;
  }

  let hostPart = '';
  let portPart = '';
  let hasPortColon = false;

  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']');
    if (closeIdx <= 1) return null;
    const ipv6Literal = trimmed.slice(1, closeIdx).toLowerCase();
    if (!net.isIPv6(ipv6Literal)) return null;
    hostPart = `[${ipv6Literal}]`;
    const rest = trimmed.slice(closeIdx + 1);
    if (rest) {
      if (!rest.startsWith(':')) return null;
      hasPortColon = true;
      portPart = rest.slice(1);
    }
  } else {
    const firstColon = trimmed.indexOf(':');
    if (firstColon !== -1) {
      if (trimmed.indexOf(':', firstColon + 1) !== -1) {
        // Unbracketed IPv6 or malformed multi-colon host
        return null;
      }
      hasPortColon = true;
      hostPart = trimmed.slice(0, firstColon).toLowerCase();
      portPart = trimmed.slice(firstColon + 1);
    } else {
      hostPart = trimmed.toLowerCase();
    }
    if (!isStrictIpv4(hostPart) && !isStrictDnsHostname(hostPart)) {
      return null;
    }
  }

  if (hasPortColon) {
    if (!/^[1-9]\d{0,4}$/.test(portPart)) return null;
    const portNum = Number(portPart);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      return null;
    }
  }

  try {
    const candidate = portPart
      ? `${protocol}//${hostPart}:${portPart}`
      : `${protocol}//${hostPart}`;
    const parsed = new URL(candidate);
    if (
      parsed.protocol !== protocol ||
      parsed.username !== '' ||
      parsed.password !== '' ||
      parsed.pathname !== '/' ||
      parsed.search !== '' ||
      parsed.hash !== ''
    ) {
      return null;
    }
    const defaultPort = protocol === 'https:' ? '443' : '80';
    const effectivePort = parsed.port || defaultPort;
    return {
      origin: parsed.origin,
      protocol: parsed.protocol,
      hostname: parsed.hostname.toLowerCase(),
      port: parsed.port,
      effectivePort,
      host: parsed.host.toLowerCase(),
    };
  } catch {
    return null;
  }
}

/**
 * Computes the effective request origin from X-Forwarded-Proto and X-Forwarded-Host
 * when AIRBRIDGE_TRUST_PROXY=1 is active, and from the socket scheme and Host header
 * otherwise. Returns null when no Host/forwarded host header is present, or
 * { invalid: true } when headers are malformed, multi-value, or duplicated.
 */
function getEffectiveRequestOrigin(req, options = null) {
  const headers = req && req.headers ? req.headers : null;
  if (!headers) return null;

  const trustProxy = isTrustProxyEnabled(options);

  if (hasDuplicateRawHeader(req, 'host')) {
    return { invalid: true };
  }
  if (
    trustProxy &&
    (hasDuplicateRawHeader(req, 'x-forwarded-host') ||
      hasDuplicateRawHeader(req, 'x-forwarded-proto'))
  ) {
    return { invalid: true };
  }

  const rawHost = headers.host;
  const hasHost = rawHost !== undefined && rawHost !== null && rawHost !== '';

  // Validate Host header syntax whenever present, even if X-Forwarded-Host overrides it
  if (hasHost) {
    const hostCheck = parseHostHeader(rawHost, 'http:');
    if (!hostCheck) {
      return { invalid: true };
    }
  }

  const rawFwdHost = trustProxy ? headers['x-forwarded-host'] : undefined;
  const rawFwdProto = trustProxy ? headers['x-forwarded-proto'] : undefined;
  const hasFwdHost = rawFwdHost !== undefined && rawFwdHost !== null;
  const hasFwdProto = rawFwdProto !== undefined && rawFwdProto !== null;

  let protocol = req?.socket?.encrypted ? 'https:' : 'http:';
  if (hasFwdProto) {
    const parsedProto = parseForwardedProto(rawFwdProto);
    if (!parsedProto) {
      return { invalid: true };
    }
    protocol = parsedProto;
  }

  const selectedRawHost = hasFwdHost ? rawFwdHost : hasHost ? rawHost : null;
  if (selectedRawHost === null) {
    return null;
  }

  const parsedHost = parseHostHeader(selectedRawHost, protocol);
  if (!parsedHost) {
    return { invalid: true };
  }

  return {
    ...parsedHost,
    isProxied: Boolean(trustProxy && (hasFwdHost || hasFwdProto)),
  };
}

function isAllowedBrowserOrigin(req, ports = null, options = null) {
  const secFetchSite =
    typeof req?.headers?.['sec-fetch-site'] === 'string'
      ? req.headers['sec-fetch-site'].trim().toLowerCase()
      : '';
  if (secFetchSite === 'cross-site') {
    return false;
  }

  const origin = req && req.headers ? req.headers.origin : null;
  if (!origin) return true;

  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }

    const trustProxy = isTrustProxyEnabled(options);
    const effective = getEffectiveRequestOrigin(req, { trustProxy });
    if (effective && effective.invalid) {
      return false;
    }

    if (effective) {
      if (parsed.origin === effective.origin) {
        if (trustProxy) {
          return true;
        }
        return (
          isPrivateOrLinkLocalIp(parsed.hostname) ||
          isLocalOriginHost(parsed.hostname)
        );
      }
      if (effective.isProxied) {
        return false;
      }
    }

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

    return isLocalOriginHost(parsed.hostname);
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
  setAllowedOriginPorts,
  getAllowedOriginPorts,
  isPrivateOrLinkLocalIp,
  getEffectiveRequestOrigin,
  isAllowedBrowserOrigin,
};
