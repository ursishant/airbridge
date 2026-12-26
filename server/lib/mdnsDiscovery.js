'use strict';

const dgram = require('node:dgram');
const dns = require('node:dns');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');

const MDNS_MULTICAST_ADDR = '224.0.0.251';
const MDNS_PORT = 5353;
const AIRBRIDGE_SERVICE_TYPE = '_airbridge._tcp.local';
const DEFAULT_DISCOVER_TIMEOUT_MS = 2000;
const DEFAULT_PROBE_TIMEOUT_MS = 1000;
const MAX_INFO_BYTES = 1024 * 1024;

const DNS_TYPE_A = 1;
const DNS_TYPE_PTR = 12;
const DNS_TYPE_TXT = 16;
const DNS_TYPE_SRV = 33;
const DNS_CLASS_IN = 1;
const MAX_COMPRESSION_JUMPS = 64;

const IPV4_REGEX =
  /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

const LOCAL_MDNS_HOSTNAME_REGEX =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.local$/;

const DNS_ERROR_CODES = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'EAI_NONAME',
  'EAI_NODATA',
  'EAI_FAIL',
  'EBADNAME',
]);
const TIMEOUT_ERROR_CODES = new Set(['ETIMEDOUT', 'ESOCKETTIMEDOUT']);

function normalizeDnsName(name) {
  return String(name || '')
    .trim()
    .replace(/\.+$/, '');
}

function isValidLanIpv4(ip) {
  return (
    typeof ip === 'string' && IPV4_REGEX.test(ip) && !ip.startsWith('127.')
  );
}

/**
 * Strictly checks whether an IP string is an RFC 1918 private LAN IPv4 address:
 * 10.0.0.0/8, 172.16.0.0/12, or 192.168.0.0/16.
 * Rejects loopback (127.0.0.0/8), link-local (169.254.0.0/16), 0.0.0.0, public IPs, and IPv6.
 */
function isPrivateLanIpv4(ip) {
  if (typeof ip !== 'string' || !IPV4_REGEX.test(ip)) {
    return false;
  }
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n))) {
    return false;
  }
  const [a, b] = parts;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

/**
 * Strictly validates an mDNS `.local` hostname (excluding loopback aliases like `localhost.local`).
 */
function isLocalMdnsHostname(hostname) {
  if (typeof hostname !== 'string') return false;
  const normalized = normalizeDnsName(hostname).toLowerCase();
  if (!normalized || normalized.length > 253) return false;
  if (
    normalized === 'localhost.local' ||
    normalized.endsWith('.localhost.local')
  ) {
    return false;
  }
  return LOCAL_MDNS_HOSTNAME_REGEX.test(normalized);
}

function parsePositivePort(value) {
  const num = Number(value);
  return Number.isInteger(num) && num >= 1 && num <= 65535 ? num : null;
}

/**
 * Parses and validates a user-supplied LAN address/host/port for HTTP probing.
 * Only RFC 1918 private LAN IPv4 addresses and valid `.local` hostnames are permitted.
 */
function parseLanProbeTarget(input) {
  let rawAddress = '';
  let explicitPort = null;
  let explicitProtocol = null;

  if (typeof input === 'string') {
    rawAddress = input.trim();
  } else if (input && typeof input === 'object') {
    if (typeof input.address === 'string' && input.address.trim()) {
      rawAddress = input.address.trim();
    } else if (typeof input.host === 'string' && input.host.trim()) {
      rawAddress = input.host.trim();
    }
    if (input.port !== undefined && input.port !== null && input.port !== '') {
      const parsedPort = parsePositivePort(input.port);
      if (!parsedPort) {
        return {
          ok: false,
          code: 'INVALID_PORT',
          error: 'Port must be an integer between 1 and 65535.',
        };
      }
      explicitPort = parsedPort;
    }
    if (typeof input.protocol === 'string' && input.protocol.trim()) {
      const proto = input.protocol.trim().toLowerCase();
      if (proto === 'http' || proto === 'http:') {
        explicitProtocol = 'http:';
      } else if (proto === 'https' || proto === 'https:') {
        explicitProtocol = 'https:';
      } else {
        return {
          ok: false,
          code: 'INVALID_PROTOCOL',
          error: 'Only http:// and https:// protocols are supported.',
        };
      }
    }
  }

  if (!rawAddress) {
    return {
      ok: false,
      code: 'INVALID_LAN_ADDRESS',
      error:
        'Enter a private LAN IPv4 address (e.g. 192.168.1.42:5050) or .local hostname.',
    };
  }

  // Reject whitespace, credentials, or unexpected schemes
  if (/\s/.test(rawAddress) || rawAddress.includes('@')) {
    return {
      ok: false,
      code: 'INVALID_LAN_ADDRESS',
      error:
        'Enter a valid private LAN IPv4 address or .local hostname without credentials.',
    };
  }

  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(rawAddress);
  const candidateUrl = hasScheme
    ? rawAddress
    : `${explicitProtocol || 'http:'}//${rawAddress}`;

  let urlObj;
  try {
    urlObj = new URL(candidateUrl);
  } catch {
    return {
      ok: false,
      code: 'INVALID_LAN_ADDRESS',
      error:
        'Invalid address format. Use a private LAN IP or .local hostname (e.g. 192.168.1.42:5050).',
    };
  }

  if (urlObj.protocol !== 'http:' && urlObj.protocol !== 'https:') {
    return {
      ok: false,
      code: 'INVALID_PROTOCOL',
      error: 'Only http:// and https:// protocols are supported.',
    };
  }

  if (urlObj.username || urlObj.password) {
    return {
      ok: false,
      code: 'INVALID_LAN_ADDRESS',
      error: 'Address must not include embedded credentials.',
    };
  }

  if (
    (urlObj.pathname && urlObj.pathname !== '/') ||
    urlObj.search ||
    urlObj.hash
  ) {
    return {
      ok: false,
      code: 'INVALID_LAN_ADDRESS',
      error: 'Enter only a host and port (e.g. 192.168.1.42:5050).',
    };
  }

  const normalizedHost = normalizeDnsName(urlObj.hostname).toLowerCase();
  const isPrivateIp = isPrivateLanIpv4(normalizedHost);
  const isLocalHost = isLocalMdnsHostname(normalizedHost);

  if (!isPrivateIp && !isLocalHost) {
    return {
      ok: false,
      code: 'INVALID_LAN_ADDRESS',
      error:
        'Only private LAN IPv4 addresses (10.x, 172.16-31.x, 192.168.x) and .local hostnames are allowed.',
    };
  }

  let port;
  if (urlObj.port) {
    port = parsePositivePort(urlObj.port);
    if (!port) {
      return {
        ok: false,
        code: 'INVALID_PORT',
        error: 'Port must be an integer between 1 and 65535.',
      };
    }
  } else if (explicitPort) {
    port = explicitPort;
  } else {
    port = urlObj.protocol === 'https:' ? 5443 : 5050;
  }

  const protocol = explicitProtocol || urlObj.protocol;
  const baseUrl = `${protocol}//${normalizedHost}:${port}`;

  return {
    ok: true,
    protocol,
    host: normalizedHost,
    port,
    isPrivateIp,
    isLocalHostname: isLocalHost,
    baseUrl,
  };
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

function classifyProbeError(err) {
  const code = err && typeof err.code === 'string' ? err.code : '';
  if (TIMEOUT_ERROR_CODES.has(code)) {
    return 'timeout';
  }
  if (DNS_ERROR_CODES.has(code) || code.startsWith('EAI_')) {
    return 'dns_error';
  }
  if (code === 'ERR_NON_PRIVATE_IP' || code === 'ERR_INVALID_LAN_TARGET') {
    return 'blocked';
  }
  if (
    code === 'DEPTH_ZERO_SELF_SIGNED_CERT' ||
    code === 'SELF_SIGNED_CERT_IN_CHAIN' ||
    code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
    code === 'ERR_TLS_CERT_ALTNAME_INVALID' ||
    code === 'CERT_HAS_EXPIRED'
  ) {
    return 'tls_error';
  }
  return 'unreachable';
}

/**
 * Pure-Node HTTP/HTTPS `/api/info` prober restricted strictly to RFC 1918 private LAN IPv4
 * addresses and `.local` hostnames (with DNS resolution verified against RFC 1918 IPv4).
 */
async function probeLanAirBridgeHost(
  baseUrl,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  options = {},
) {
  const parsed = parseLanProbeTarget(baseUrl);
  if (!parsed.ok) {
    return {
      status: 'blocked',
      code: parsed.code,
      error: new Error(parsed.error),
    };
  }

  const lookupImpl = options.lookup || dns.lookup;
  const effectiveTimeoutMs = Math.max(
    100,
    Number(timeoutMs) || DEFAULT_PROBE_TIMEOUT_MS,
  );

  return new Promise((resolve) => {
    const client = parsed.protocol === 'https:' ? https : http;
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const guardedLookup = (hostname, lookupOpts, cb) => {
      const callback = typeof lookupOpts === 'function' ? lookupOpts : cb;
      if (isPrivateLanIpv4(hostname)) {
        callback(null, hostname, 4);
        return;
      }
      lookupImpl(hostname, { family: 4 }, (err, address, family) => {
        if (err) {
          callback(err);
          return;
        }
        const resolvedIp = typeof address === 'string' ? address : '';
        if (!isPrivateLanIpv4(resolvedIp)) {
          const blockedErr = new Error(
            `Hostname "${hostname}" resolved to non-LAN address "${resolvedIp}".`,
          );
          blockedErr.code = 'ERR_NON_PRIVATE_IP';
          callback(blockedErr);
          return;
        }
        callback(null, resolvedIp, family || 4);
      });
    };

    const request = client.get(
      {
        protocol: parsed.protocol,
        hostname: parsed.host,
        port: parsed.port,
        path: '/api/info',
        agent: false,
        lookup: guardedLookup,
        headers: { Accept: 'application/json' },
      },
      (response) => {
        const chunks = [];
        let total = 0;

        response.on('data', (chunk) => {
          total += chunk.length;
          if (total > MAX_INFO_BYTES) {
            finish({ status: 'occupied', statusCode: response.statusCode });
            response.destroy();
            return;
          }
          chunks.push(chunk);
        });

        response.on('end', () => {
          if (response.statusCode !== 200) {
            finish({ status: 'occupied', statusCode: response.statusCode });
            return;
          }
          try {
            const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (isAirBridgeInfo(payload)) {
              finish({ status: 'ready', info: payload });
            } else {
              finish({ status: 'occupied', statusCode: response.statusCode });
            }
          } catch {
            finish({ status: 'occupied', statusCode: response.statusCode });
          }
        });

        response.on('error', (err) => {
          finish({ status: 'unreachable', error: err });
        });
        response.on('close', () => {
          if (!response.complete) {
            finish({ status: 'unreachable' });
          }
        });
      },
    );

    const timer = setTimeout(() => {
      const timeoutErr = new Error(
        `Request timed out after ${effectiveTimeoutMs}ms`,
      );
      timeoutErr.code = 'ETIMEDOUT';
      finish({ status: 'timeout', error: timeoutErr });
      request.destroy();
    }, effectiveTimeoutMs);

    request.on('error', (err) => {
      finish({ status: classifyProbeError(err), error: err });
    });
  });
}

function encodeDnsName(name) {
  const normalized = normalizeDnsName(name);
  if (!normalized) {
    return Buffer.from([0]);
  }
  const labels = normalized.split('.');
  const parts = [];
  for (const label of labels) {
    const labelBuf = Buffer.from(label, 'utf8');
    if (labelBuf.length === 0 || labelBuf.length > 63) {
      throw new Error(`Invalid DNS label in "${name}"`);
    }
    parts.push(Buffer.from([labelBuf.length]), labelBuf);
  }
  parts.push(Buffer.from([0]));
  return Buffer.concat(parts);
}

function encodeDnsQuery(
  serviceType = AIRBRIDGE_SERVICE_TYPE,
  qtype = DNS_TYPE_PTR,
  qclass = DNS_CLASS_IN,
) {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(0, 0); // Transaction ID (0 for mDNS)
  header.writeUInt16BE(0, 2); // Standard query flags
  header.writeUInt16BE(1, 4); // QDCOUNT = 1
  header.writeUInt16BE(0, 6); // ANCOUNT
  header.writeUInt16BE(0, 8); // NSCOUNT
  header.writeUInt16BE(0, 10); // ARCOUNT

  const qname = encodeDnsName(serviceType);
  const trailer = Buffer.alloc(4);
  trailer.writeUInt16BE(qtype, 0);
  trailer.writeUInt16BE(qclass, 2);

  return Buffer.concat([header, qname, trailer]);
}

function readDnsName(buf, startOffset) {
  if (!Buffer.isBuffer(buf) || startOffset < 0 || startOffset >= buf.length) {
    return null;
  }

  const labels = [];
  let offset = startOffset;
  let nextOffset = null;
  let jumps = 0;
  const visited = new Set();

  while (offset < buf.length) {
    const len = buf[offset];
    if (len === 0) {
      if (nextOffset === null) {
        nextOffset = offset + 1;
      }
      return { name: labels.join('.'), nextOffset };
    }

    if ((len & 0xc0) === 0xc0) {
      if (offset + 1 >= buf.length) {
        return null;
      }
      const pointer = ((len & 0x3f) << 8) | buf[offset + 1];
      if (pointer >= buf.length || visited.has(pointer)) {
        return null;
      }
      jumps += 1;
      if (jumps > MAX_COMPRESSION_JUMPS) {
        return null;
      }
      visited.add(pointer);
      if (nextOffset === null) {
        nextOffset = offset + 2;
      }
      offset = pointer;
      continue;
    }

    if ((len & 0xc0) !== 0) {
      return null;
    }

    const labelStart = offset + 1;
    const labelEnd = labelStart + len;
    if (labelEnd > buf.length) {
      return null;
    }
    labels.push(buf.subarray(labelStart, labelEnd).toString('utf8'));
    offset = labelEnd;
  }

  return null;
}

function parseTxtRdata(buf, startOffset, rdlength) {
  const endOffset = startOffset + rdlength;
  const entries = [];
  const map = Object.create(null);
  let offset = startOffset;

  while (offset < endOffset) {
    const len = buf[offset];
    offset += 1;
    if (offset + len > endOffset) {
      break;
    }
    if (len > 0) {
      const str = buf.subarray(offset, offset + len).toString('utf8');
      entries.push(str);
      const eqIdx = str.indexOf('=');
      if (eqIdx > 0) {
        const key = str.slice(0, eqIdx).trim().toLowerCase();
        const val = str.slice(eqIdx + 1).trim();
        if (
          key &&
          key !== '__proto__' &&
          key !== 'constructor' &&
          key !== 'prototype'
        ) {
          map[key] = val;
        }
      }
    }
    offset += len;
  }

  return { entries, map };
}

function parseResourceRecord(buf, offset) {
  const nameRes = readDnsName(buf, offset);
  if (!nameRes) return null;
  const cursor = nameRes.nextOffset;
  if (cursor + 10 > buf.length) return null;

  const type = buf.readUInt16BE(cursor);
  const rawClass = buf.readUInt16BE(cursor + 2);
  const ttl = buf.readUInt32BE(cursor + 4);
  const rdlength = buf.readUInt16BE(cursor + 8);
  const rdataOffset = cursor + 10;
  const nextOffset = rdataOffset + rdlength;

  if (nextOffset > buf.length) return null;

  const record = {
    name: nameRes.name,
    type,
    class: rawClass & 0x7fff,
    flush: Boolean(rawClass & 0x8000),
    ttl,
    data: null,
  };

  if (type === DNS_TYPE_A) {
    if (rdlength === 4) {
      record.data = `${buf[rdataOffset]}.${buf[rdataOffset + 1]}.${buf[rdataOffset + 2]}.${buf[rdataOffset + 3]}`;
    }
  } else if (type === DNS_TYPE_PTR) {
    const ptrName = readDnsName(buf, rdataOffset);
    if (ptrName) {
      record.data = ptrName.name;
    }
  } else if (type === DNS_TYPE_SRV) {
    if (rdlength >= 6) {
      const priority = buf.readUInt16BE(rdataOffset);
      const weight = buf.readUInt16BE(rdataOffset + 2);
      const port = buf.readUInt16BE(rdataOffset + 4);
      const targetName = readDnsName(buf, rdataOffset + 6);
      if (targetName) {
        record.data = {
          priority,
          weight,
          port,
          target: targetName.name,
        };
      }
    }
  } else if (type === DNS_TYPE_TXT) {
    record.data = parseTxtRdata(buf, rdataOffset, rdlength);
  }

  return { record, nextOffset };
}

function decodeDnsPacket(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) {
    return null;
  }

  const id = buf.readUInt16BE(0);
  const flags = buf.readUInt16BE(2);
  const qdCount = buf.readUInt16BE(4);
  const anCount = buf.readUInt16BE(6);
  const nsCount = buf.readUInt16BE(8);
  const arCount = buf.readUInt16BE(10);

  let offset = 12;
  const questions = [];
  for (let i = 0; i < qdCount; i += 1) {
    const nameRes = readDnsName(buf, offset);
    if (!nameRes || nameRes.nextOffset + 4 > buf.length) {
      return null;
    }
    const qtype = buf.readUInt16BE(nameRes.nextOffset);
    const qclass = buf.readUInt16BE(nameRes.nextOffset + 2);
    questions.push({ name: nameRes.name, type: qtype, class: qclass });
    offset = nameRes.nextOffset + 4;
  }

  const readSection = (count) => {
    const items = [];
    for (let i = 0; i < count; i += 1) {
      const parsed = parseResourceRecord(buf, offset);
      if (!parsed) return null;
      items.push(parsed.record);
      offset = parsed.nextOffset;
    }
    return items;
  };

  const answers = readSection(anCount);
  if (!answers) return null;
  const authorities = readSection(nsCount);
  if (!authorities) return null;
  const additionals = readSection(arCount);
  if (!additionals) return null;

  return {
    id,
    flags,
    isResponse: Boolean(flags & 0x8000),
    questions,
    answers,
    authorities,
    additionals,
  };
}

function extractDisplayName(
  serviceInstance,
  serviceType = AIRBRIDGE_SERVICE_TYPE,
) {
  const normalizedInstance = normalizeDnsName(serviceInstance);
  const suffix = `.${normalizeDnsName(serviceType)}`.toLowerCase();
  if (normalizedInstance.toLowerCase().endsWith(suffix)) {
    const label = normalizedInstance.slice(
      0,
      normalizedInstance.length - suffix.length,
    );
    if (label) return label;
  }
  return normalizedInstance || 'AirBridge';
}

function createDiscoveryAccumulator(serviceType = AIRBRIDGE_SERVICE_TYPE) {
  const serviceTypeLower = normalizeDnsName(serviceType).toLowerCase();
  const ptrInstances = new Map(); // lowerInstance -> originalInstance
  const srvByInstance = new Map(); // lowerInstance -> { port, target, senderIp }
  const txtByInstance = new Map(); // lowerInstance -> { entries, map }
  const aByHost = new Map(); // lowerHost -> ip

  function ingestPacket(packet, senderIp = null) {
    if (!packet) return;
    const allRecords = [
      ...(packet.answers || []),
      ...(packet.authorities || []),
      ...(packet.additionals || []),
    ];

    for (const rec of allRecords) {
      if (!rec || !rec.name) continue;
      const nameNorm = normalizeDnsName(rec.name);
      const nameLower = nameNorm.toLowerCase();

      if (rec.type === DNS_TYPE_PTR && typeof rec.data === 'string') {
        if (nameLower === serviceTypeLower) {
          const targetNorm = normalizeDnsName(rec.data);
          const targetLower = targetNorm.toLowerCase();
          if (rec.ttl === 0) {
            ptrInstances.delete(targetLower);
          } else if (targetNorm) {
            ptrInstances.set(targetLower, targetNorm);
          }
        }
      } else if (
        rec.type === DNS_TYPE_SRV &&
        rec.data &&
        typeof rec.data === 'object'
      ) {
        if (nameLower.endsWith(`.${serviceTypeLower}`)) {
          if (rec.ttl === 0) {
            srvByInstance.delete(nameLower);
          } else {
            if (!ptrInstances.has(nameLower)) {
              ptrInstances.set(nameLower, nameNorm);
            }
            srvByInstance.set(nameLower, {
              port: rec.data.port,
              target: normalizeDnsName(rec.data.target),
              senderIp: isValidLanIpv4(senderIp) ? senderIp : null,
            });
          }
        }
      } else if (
        rec.type === DNS_TYPE_TXT &&
        rec.data &&
        typeof rec.data === 'object'
      ) {
        if (nameLower.endsWith(`.${serviceTypeLower}`)) {
          if (rec.ttl === 0) {
            txtByInstance.delete(nameLower);
          } else {
            txtByInstance.set(nameLower, rec.data);
          }
        }
      } else if (rec.type === DNS_TYPE_A && typeof rec.data === 'string') {
        if (rec.ttl === 0) {
          aByHost.delete(nameLower);
        } else if (isValidLanIpv4(rec.data)) {
          aByHost.set(nameLower, rec.data);
        }
      }
    }
  }

  function getHosts() {
    const hosts = [];
    const seenKeys = new Set();

    for (const [instanceLower, serviceInstance] of ptrInstances.entries()) {
      const srv = srvByInstance.get(instanceLower) || null;
      const txtRecord = txtByInstance.get(instanceLower) || null;
      const txtMap = txtRecord ? txtRecord.map : Object.create(null);

      const hostname = srv && srv.target ? srv.target : null;
      const ipFromA = hostname
        ? aByHost.get(hostname.toLowerCase()) || null
        : null;
      const ip = ipFromA || (srv && srv.senderIp) || null;

      if (!ip && !hostname) {
        continue;
      }

      const httpPort =
        parsePositivePort(txtMap.http) ||
        parsePositivePort(srv && srv.port) ||
        5050;
      const httpsPort = parsePositivePort(txtMap.https);
      const hostForUrl = ip || hostname;
      const baseUrl = `http://${hostForUrl}:${httpPort}`;
      const httpsUrl = httpsPort ? `https://${hostForUrl}:${httpsPort}` : null;
      const dedupeKey = `${baseUrl}|${instanceLower}`;
      if (seenKeys.has(dedupeKey)) {
        continue;
      }
      seenKeys.add(dedupeKey);

      const plainTxt = {};
      for (const key of Object.keys(txtMap)) {
        plainTxt[key] = txtMap[key];
      }

      hosts.push({
        displayName: extractDisplayName(serviceInstance, serviceType),
        serviceInstance,
        hostname,
        ip,
        httpPort,
        httpsPort,
        baseUrl,
        httpsUrl,
        txt: plainTxt,
      });
    }

    hosts.sort((a, b) => {
      const byName = a.displayName.localeCompare(b.displayName);
      if (byName !== 0) return byName;
      return a.baseUrl.localeCompare(b.baseUrl);
    });

    return hosts;
  }

  return {
    ingestPacket,
    getHosts,
  };
}

function getMulticastInterfaceAddresses() {
  const interfaces = os.networkInterfaces();
  const addresses = [];
  for (const entries of Object.values(interfaces)) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (
        entry &&
        entry.family === 'IPv4' &&
        !entry.internal &&
        entry.address
      ) {
        addresses.push(entry.address);
      }
    }
  }
  return addresses;
}

function bindSocket(socket, port) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      socket.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      socket.off('error', onError);
      resolve();
    };
    socket.once('error', onError);
    socket.once('listening', onListening);
    try {
      socket.bind(port);
    } catch (err) {
      socket.off('error', onError);
      socket.off('listening', onListening);
      reject(err);
    }
  });
}

function closeSocketSafe(socket) {
  if (!socket) return;
  try {
    socket.close();
  } catch {}
}

async function discoverAirBridgeHosts(options = {}) {
  const timeoutMs =
    Number.isInteger(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_DISCOVER_TIMEOUT_MS;
  const serviceType = options.serviceType || AIRBRIDGE_SERVICE_TYPE;
  const createSocket =
    options.createSocket ||
    (() => dgram.createSocket({ type: 'udp4', reuseAddr: true }));
  const shouldProbe = options.probe !== false;
  const probeImpl = options.probeImpl || probeLanAirBridgeHost;
  const probeTimeoutMs =
    Number.isInteger(options.probeTimeoutMs) && options.probeTimeoutMs > 0
      ? options.probeTimeoutMs
      : DEFAULT_PROBE_TIMEOUT_MS;

  const accumulator = createDiscoveryAccumulator(serviceType);
  const queryPacket = encodeDnsQuery(serviceType, DNS_TYPE_PTR, DNS_CLASS_IN);

  let socket = null;
  let boundPort = MDNS_PORT;
  let warning = null;
  let errorCode = null;

  try {
    socket = createSocket();
  } catch (err) {
    return {
      hosts: [],
      timeoutMs,
      warning: `UDP mDNS socket could not be created (${err.code || err.message}).`,
      errorCode: err.code || 'SOCKET_CREATE_ERROR',
    };
  }

  try {
    await bindSocket(socket, MDNS_PORT);
  } catch (err) {
    // Port 5353 may be unavailable or restricted; try an ephemeral port as a best-effort fallback.
    closeSocketSafe(socket);
    errorCode = err && err.code ? err.code : 'BIND_ERROR';
    try {
      socket = createSocket();
      await bindSocket(socket, 0);
      boundPort = 0;
      warning = `UDP port ${MDNS_PORT} could not be bound (${errorCode}); multicast discovery may be restricted on this host or network.`;
    } catch (fallbackErr) {
      closeSocketSafe(socket);
      return {
        hosts: [],
        timeoutMs,
        warning: `UDP mDNS discovery is unavailable (${err.code || err.message}).`,
        errorCode: (fallbackErr && fallbackErr.code) || errorCode,
      };
    }
  }

  try {
    socket.addMembership(MDNS_MULTICAST_ADDR);
  } catch (err) {
    let membershipJoined = false;
    const ifaces = getMulticastInterfaceAddresses();
    for (const addr of ifaces) {
      try {
        socket.addMembership(MDNS_MULTICAST_ADDR, addr);
        membershipJoined = true;
      } catch {}
    }
    if (!membershipJoined && !warning) {
      errorCode = (err && err.code) || 'MULTICAST_JOIN_ERROR';
      warning = `Could not join mDNS multicast group ${MDNS_MULTICAST_ADDR} (${errorCode}).`;
    }
  }

  try {
    socket.setMulticastTTL?.(255);
  } catch {}
  try {
    socket.setMulticastLoopback?.(true);
  } catch {}

  const sendQuery = () => {
    try {
      socket.send(
        queryPacket,
        0,
        queryPacket.length,
        MDNS_PORT,
        MDNS_MULTICAST_ADDR,
      );
    } catch (err) {
      if (!warning) {
        errorCode = (err && err.code) || 'SEND_ERROR';
        warning = `Failed to send mDNS discovery query (${errorCode}).`;
      }
    }
  };

  await new Promise((resolve) => {
    let settled = false;
    let retryTimer = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(windowTimer);
      if (retryTimer) clearTimeout(retryTimer);
      closeSocketSafe(socket);
      resolve();
    };

    socket.on('message', (msg, rinfo) => {
      const packet = decodeDnsPacket(msg);
      if (packet) {
        accumulator.ingestPacket(packet, rinfo && rinfo.address);
      }
    });

    socket.on('error', (err) => {
      if (!warning) {
        errorCode = (err && err.code) || 'SOCKET_ERROR';
        warning = `UDP mDNS socket error (${errorCode}).`;
      }
      finish();
    });

    const windowTimer = setTimeout(finish, timeoutMs);

    sendQuery();
    if (timeoutMs >= 600) {
      retryTimer = setTimeout(
        sendQuery,
        Math.min(500, Math.floor(timeoutMs / 2)),
      );
      retryTimer.unref?.();
    }
  });

  const discovered = accumulator.getHosts();

  if (shouldProbe && discovered.length > 0) {
    await Promise.all(
      discovered.map(async (host) => {
        try {
          const probe = await probeImpl(host.baseUrl, probeTimeoutMs);
          host.reachable = Boolean(probe && probe.status === 'ready');
          if (probe && probe.status === 'ready' && probe.info) {
            if (probe.info.roomSettings && probe.info.roomSettings.roomName) {
              host.roomName = probe.info.roomSettings.roomName;
            }
            if (probe.info.platform) {
              host.platform = probe.info.platform;
            }
            if (probe.info.os) {
              host.os = probe.info.os;
            }
            if (probe.info.httpsUrl && !host.httpsUrl) {
              host.httpsUrl = probe.info.httpsUrl;
            }
          }
        } catch {
          host.reachable = false;
        }
      }),
    );
  }

  return {
    hosts: discovered,
    timeoutMs,
    boundPort,
    warning: discovered.length === 0 ? warning : null,
    errorCode: discovered.length === 0 ? errorCode : null,
  };
}

module.exports = {
  MDNS_MULTICAST_ADDR,
  MDNS_PORT,
  AIRBRIDGE_SERVICE_TYPE,
  DEFAULT_DISCOVER_TIMEOUT_MS,
  DEFAULT_PROBE_TIMEOUT_MS,
  DNS_TYPE_A,
  DNS_TYPE_PTR,
  DNS_TYPE_TXT,
  DNS_TYPE_SRV,
  DNS_CLASS_IN,
  normalizeDnsName,
  isPrivateLanIpv4,
  isLocalMdnsHostname,
  parseLanProbeTarget,
  isAirBridgeInfo,
  probeLanAirBridgeHost,
  encodeDnsName,
  encodeDnsQuery,
  readDnsName,
  decodeDnsPacket,
  createDiscoveryAccumulator,
  discoverAirBridgeHosts,
};
