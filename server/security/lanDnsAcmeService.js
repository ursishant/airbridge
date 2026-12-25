const crypto = require('crypto');
const dgram = require('dgram');
const http = require('http');

const DEFAULT_BASE_DOMAIN = 'lan.airbridge';
const DEFAULT_A_TTL_SECONDS = 300;
const DEFAULT_TXT_TTL_SECONDS = 60;
const DEFAULT_TXT_EXPIRY_MS = 5 * 60 * 1000;
const DEFAULT_RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000;
const DEFAULT_MAX_REQUESTS_PER_IP = 10;
const DEFAULT_MAX_REQUESTS_PER_HOST = 5;
const MAX_TRACKED_RATE_LIMIT_KEYS = 4096;
const MAX_EPHEMERAL_TXT_RECORDS = 1024;
const MAX_JSON_BODY_BYTES = 32 * 1024;

const HOST_ID_REGEX = /^[a-f0-9]{12,32}$/;
const IP_LABEL_REGEX = /^(\d{1,3})-(\d{1,3})-(\d{1,3})-(\d{1,3})$/;
const BASE_DOMAIN_REGEX =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const DNS_TOKEN_REGEX = /^[A-Za-z0-9_-]{16,128}$/;

function normalizeBaseDomain(raw) {
  const cleaned = String(raw || DEFAULT_BASE_DOMAIN)
    .trim()
    .toLowerCase()
    .replace(/\.+$/, '');
  if (!BASE_DOMAIN_REGEX.test(cleaned)) {
    return DEFAULT_BASE_DOMAIN;
  }
  return cleaned;
}

/**
 * Checks whether an IPv4 string is strictly an RFC-1918 private LAN address:
 * 10.0.0.0/8, 172.16.0.0/12, or 192.168.0.0/16.
 */
function isPrivateLanIpv4(ip) {
  if (typeof ip !== 'string') return false;
  const parts = ip.trim().split('.');
  if (parts.length !== 4) return false;
  const octets = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return false;
    if (part.length > 1 && part.startsWith('0')) return false;
    const num = Number(part);
    if (!Number.isInteger(num) || num < 0 || num > 255) return false;
    octets.push(num);
  }
  if (octets[0] === 10) return true;
  if (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) return true;
  if (octets[0] === 192 && octets[1] === 168) return true;
  return false;
}

function encodeIpLabel(ip) {
  if (!isPrivateLanIpv4(ip)) return null;
  return ip.trim().replace(/\./g, '-');
}

function decodeIpLabel(label) {
  if (typeof label !== 'string') return null;
  const match = IP_LABEL_REGEX.exec(label.trim().toLowerCase());
  if (!match) return null;
  const candidate = `${match[1]}.${match[2]}.${match[3]}.${match[4]}`;
  return isPrivateLanIpv4(candidate) ? candidate : null;
}

function isValidHostId(hostId) {
  return typeof hostId === 'string' && HOST_ID_REGEX.test(hostId);
}

/**
 * Parses a DNS query name like `192-168-1-42.<host-id>.lan.airbridge`
 * or `_acme-challenge.<host-id>.lan.airbridge`.
 */
function parseLanDnsQuery(qname, baseDomain = DEFAULT_BASE_DOMAIN) {
  const normalizedBase = normalizeBaseDomain(baseDomain);
  const name = String(qname || '')
    .trim()
    .toLowerCase()
    .replace(/\.+$/, '');
  const suffix = `.${normalizedBase}`;
  if (!name.endsWith(suffix)) {
    return null;
  }
  const prefix = name.slice(0, -suffix.length);
  const labels = prefix.split('.');
  if (labels.length !== 2) {
    return null;
  }
  const [firstLabel, hostId] = labels;
  if (!isValidHostId(hostId)) {
    return null;
  }
  if (firstLabel === '_acme-challenge') {
    return {
      kind: 'acme_challenge',
      hostId,
      fqdn: `_acme-challenge.${hostId}.${normalizedBase}`,
    };
  }
  const ip = decodeIpLabel(firstLabel);
  if (!ip) {
    return null;
  }
  return {
    kind: 'lan_host',
    hostId,
    ip,
    ipLabel: firstLabel,
    fqdn: `${firstLabel}.${hostId}.${normalizedBase}`,
  };
}

function encodeDnsName(name) {
  const clean = String(name || '')
    .trim()
    .toLowerCase()
    .replace(/\.+$/, '');
  if (!clean) return Buffer.from([0x00]);
  const labels = clean.split('.');
  const chunks = [];
  for (const label of labels) {
    const buf = Buffer.from(label, 'ascii');
    if (buf.length === 0 || buf.length > 63) {
      throw new Error('Invalid DNS label length');
    }
    chunks.push(Buffer.from([buf.length]), buf);
  }
  chunks.push(Buffer.from([0x00]));
  return Buffer.concat(chunks);
}

function decodeDnsName(packet, offset) {
  const labels = [];
  let cursor = offset;
  let jumped = false;
  let endOffset = offset;
  let steps = 0;

  while (cursor < packet.length) {
    steps += 1;
    if (steps > 128) return null;
    const len = packet[cursor];
    if (len === 0) {
      if (!jumped) endOffset = cursor + 1;
      break;
    }
    if ((len & 0xc0) === 0xc0) {
      if (cursor + 1 >= packet.length) return null;
      const pointer = ((len & 0x3f) << 8) | packet[cursor + 1];
      if (!jumped) {
        endOffset = cursor + 2;
        jumped = true;
      }
      cursor = pointer;
      continue;
    }
    if ((len & 0xc0) !== 0) return null;
    cursor += 1;
    if (cursor + len > packet.length) return null;
    labels.push(packet.subarray(cursor, cursor + len).toString('ascii'));
    cursor += len;
    if (!jumped) endOffset = cursor;
  }

  return {
    name: labels.join('.'),
    nextOffset: endOffset,
  };
}

function parseDnsQueryPacket(packet) {
  if (!Buffer.isBuffer(packet) || packet.length < 12) return null;
  const id = packet.readUInt16BE(0);
  const flags = packet.readUInt16BE(2);
  const qdcount = packet.readUInt16BE(4);
  if (qdcount < 1) return null;

  const decoded = decodeDnsName(packet, 12);
  if (!decoded || decoded.nextOffset + 4 > packet.length) return null;
  const qtype = packet.readUInt16BE(decoded.nextOffset);
  const qclass = packet.readUInt16BE(decoded.nextOffset + 2);

  return {
    id,
    flags,
    qname: decoded.name,
    qtype,
    qclass,
    questionEndOffset: decoded.nextOffset + 4,
  };
}

function buildDnsResponsePacket(query, answers, rcode = 0) {
  const rd = query.flags & 0x0100;
  // QR=1, AA=1, RD copied, RCODE set
  const responseFlags = 0x8400 | rd | (rcode & 0x0f);
  const header = Buffer.alloc(12);
  header.writeUInt16BE(query.id, 0);
  header.writeUInt16BE(responseFlags, 2);
  header.writeUInt16BE(1, 4); // QDCOUNT
  header.writeUInt16BE(answers.length, 6); // ANCOUNT
  header.writeUInt16BE(0, 8); // NSCOUNT
  header.writeUInt16BE(0, 10); // ARCOUNT

  const qnameBuf = encodeDnsName(query.qname);
  const qmeta = Buffer.alloc(4);
  qmeta.writeUInt16BE(query.qtype, 0);
  qmeta.writeUInt16BE(query.qclass, 2);

  const answerBuffers = [];
  for (const answer of answers) {
    const namePtr = Buffer.from([0xc0, 0x0c]);
    const rrHeader = Buffer.alloc(10);
    rrHeader.writeUInt16BE(answer.type, 0);
    rrHeader.writeUInt16BE(1, 2); // IN
    rrHeader.writeUInt32BE(answer.ttl, 4);
    rrHeader.writeUInt16BE(answer.rdata.length, 8);
    answerBuffers.push(namePtr, rrHeader, answer.rdata);
  }

  return Buffer.concat([header, qnameBuf, qmeta, ...answerBuffers]);
}

function buildDnsQueryPacket(qname, qtype = 1, id = 0x1234) {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(id & 0xffff, 0);
  header.writeUInt16BE(0x0100, 2); // RD=1
  header.writeUInt16BE(1, 4); // QDCOUNT=1
  const nameBuf = encodeDnsName(qname);
  const qmeta = Buffer.alloc(4);
  qmeta.writeUInt16BE(qtype, 0);
  qmeta.writeUInt16BE(1, 2); // IN
  return Buffer.concat([header, nameBuf, qmeta]);
}

function encodeTxtRdata(text) {
  const buf = Buffer.from(String(text), 'utf8');
  const chunks = [];
  for (let i = 0; i < buf.length; i += 255) {
    const slice = buf.subarray(i, Math.min(i + 255, buf.length));
    chunks.push(Buffer.from([slice.length]), slice);
  }
  return Buffer.concat(chunks);
}

function createSlidingWindowLimiter({ windowMs, maxRequests }) {
  const buckets = new Map();

  function prune(now) {
    for (const [key, timestamps] of buckets.entries()) {
      const fresh = timestamps.filter((ts) => now - ts < windowMs);
      if (fresh.length === 0) {
        buckets.delete(key);
      } else {
        buckets.set(key, fresh);
      }
    }
  }

  function consume(key, now = Date.now()) {
    if (buckets.size >= MAX_TRACKED_RATE_LIMIT_KEYS) {
      prune(now);
      if (buckets.size >= MAX_TRACKED_RATE_LIMIT_KEYS) {
        const oldestKey = buckets.keys().next().value;
        if (oldestKey !== undefined) {
          buckets.delete(oldestKey);
        }
      }
    }
    const existing = buckets.get(key) || [];
    const fresh = existing.filter((ts) => now - ts < windowMs);
    if (fresh.length >= maxRequests) {
      buckets.set(key, fresh);
      return {
        allowed: false,
        retryAfterMs: Math.max(1000, windowMs - (now - fresh[0])),
      };
    }
    fresh.push(now);
    buckets.set(key, fresh);
    return { allowed: true, retryAfterMs: 0 };
  }

  return { consume, prune };
}

function readJsonBody(req, maxBytes = MAX_JSON_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        const err = new Error('Request body too large');
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        const parsed = raw ? JSON.parse(raw) : {};
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          const err = new Error('JSON object expected');
          err.statusCode = 400;
          reject(err);
          return;
        }
        resolve(parsed);
      } catch {
        const err = new Error('Invalid JSON payload');
        err.statusCode = 400;
        reject(err);
      }
    });

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function parseCsrPem(csrPem) {
  if (typeof csrPem !== 'string') return null;
  const trimmed = csrPem.trim();
  const beginMarker = '-----BEGIN CERTIFICATE REQUEST-----';
  const endMarker = '-----END CERTIFICATE REQUEST-----';
  if (!trimmed.startsWith(beginMarker) || !trimmed.endsWith(endMarker)) {
    return null;
  }
  const b64 = trimmed
    .slice(beginMarker.length, trimmed.length - endMarker.length)
    .replace(/\s+/g, '');
  if (!b64 || !/^[A-Za-z0-9+/=]+$/.test(b64)) return null;
  const der = Buffer.from(b64, 'base64');
  if (der.length < 64 || der[0] !== 0x30) return null;
  return der;
}

function csrContainsWildcardDomain(csrDer, wildcardDomain) {
  if (!Buffer.isBuffer(csrDer) || typeof wildcardDomain !== 'string') {
    return false;
  }
  const needle = Buffer.from(wildcardDomain.toLowerCase(), 'ascii');
  return csrDer.includes(needle);
}

/**
 * Creates a managed LAN Dynamic DNS + ACME DNS-01 issuance service.
 * - Maps `<ip-label>.<host-id>.<baseDomain>` -> private RFC-1918 IPv4 (UDP DNS A record)
 * - Serves ephemeral `_acme-challenge.<host-id>.<baseDomain>` TXT records during DNS-01
 * - Rate-limits issuance per IP and per hostId
 * - Never receives or stores host TLS private keys (CSR-only issuance)
 * - Does not log or persist user LAN topologies
 */
function createLanDnsAcmeService(options = {}) {
  const baseDomain = normalizeBaseDomain(options.baseDomain);
  const aTtlSeconds =
    Number.isInteger(options.aTtlSeconds) && options.aTtlSeconds > 0
      ? options.aTtlSeconds
      : DEFAULT_A_TTL_SECONDS;
  const txtTtlSeconds =
    Number.isInteger(options.txtTtlSeconds) && options.txtTtlSeconds > 0
      ? options.txtTtlSeconds
      : DEFAULT_TXT_TTL_SECONDS;
  const txtExpiryMs =
    Number.isInteger(options.txtExpiryMs) && options.txtExpiryMs > 0
      ? options.txtExpiryMs
      : DEFAULT_TXT_EXPIRY_MS;
  const now =
    typeof options.now === 'function' ? options.now : () => Date.now();
  const issueCertificateWithDns01 =
    typeof options.issueCertificateWithDns01 === 'function'
      ? options.issueCertificateWithDns01
      : null;
  const apiToken =
    typeof options.apiToken === 'string' && options.apiToken.trim()
      ? options.apiToken.trim()
      : null;

  const ipLimiter = createSlidingWindowLimiter({
    windowMs: options.rateLimitWindowMs || DEFAULT_RATE_LIMIT_WINDOW_MS,
    maxRequests: options.maxRequestsPerIp || DEFAULT_MAX_REQUESTS_PER_IP,
  });
  const hostLimiter = createSlidingWindowLimiter({
    windowMs: options.rateLimitWindowMs || DEFAULT_RATE_LIMIT_WINDOW_MS,
    maxRequests: options.maxRequestsPerHost || DEFAULT_MAX_REQUESTS_PER_HOST,
  });

  // Ephemeral in-memory map: `_acme-challenge.<host-id>.<baseDomain>` -> { value, expiresAt }
  const txtRecords = new Map();

  function purgeExpiredTxtRecords() {
    const current = now();
    for (const [key, entry] of txtRecords.entries()) {
      if (!entry || entry.expiresAt <= current) {
        txtRecords.delete(key);
      }
    }
  }

  function setChallengeTxt(hostId, tokenValue) {
    purgeExpiredTxtRecords();
    if (!isValidHostId(hostId)) {
      throw new Error('Invalid hostId');
    }
    if (typeof tokenValue !== 'string' || !DNS_TOKEN_REGEX.test(tokenValue)) {
      throw new Error('Invalid DNS-01 challenge token');
    }
    if (txtRecords.size >= MAX_EPHEMERAL_TXT_RECORDS) {
      const oldestKey = txtRecords.keys().next().value;
      if (oldestKey !== undefined) {
        txtRecords.delete(oldestKey);
      }
    }
    const fqdn = `_acme-challenge.${hostId}.${baseDomain}`;
    txtRecords.set(fqdn, {
      value: tokenValue,
      expiresAt: now() + txtExpiryMs,
    });
    return fqdn;
  }

  function clearChallengeTxt(hostId) {
    if (!isValidHostId(hostId)) return;
    const fqdn = `_acme-challenge.${hostId}.${baseDomain}`;
    txtRecords.delete(fqdn);
  }

  function getChallengeTxt(fqdn) {
    purgeExpiredTxtRecords();
    const entry = txtRecords.get(String(fqdn || '').toLowerCase());
    if (!entry || entry.expiresAt <= now()) {
      txtRecords.delete(String(fqdn || '').toLowerCase());
      return null;
    }
    return entry.value;
  }

  function handleDnsQueryPacket(msg) {
    const query = parseDnsQueryPacket(msg);
    if (!query) return null;

    const parsed = parseLanDnsQuery(query.qname, baseDomain);
    if (!parsed) {
      // NXDOMAIN (3)
      return buildDnsResponsePacket(query, [], 3);
    }

    // QTYPE 1 = A, QTYPE 16 = TXT
    if (parsed.kind === 'lan_host') {
      if (query.qtype === 1) {
        const octets = parsed.ip.split('.').map((part) => Number(part));
        return buildDnsResponsePacket(
          query,
          [
            {
              type: 1,
              ttl: aTtlSeconds,
              rdata: Buffer.from(octets),
            },
          ],
          0,
        );
      }
      // Valid name, no records of requested type (NODATA)
      return buildDnsResponsePacket(query, [], 0);
    }

    if (parsed.kind === 'acme_challenge') {
      if (query.qtype === 16) {
        const txtValue = getChallengeTxt(parsed.fqdn);
        if (!txtValue) {
          return buildDnsResponsePacket(query, [], 3);
        }
        return buildDnsResponsePacket(
          query,
          [
            {
              type: 16,
              ttl: txtTtlSeconds,
              rdata: encodeTxtRdata(txtValue),
            },
          ],
          0,
        );
      }
      return buildDnsResponsePacket(query, [], 0);
    }

    return buildDnsResponsePacket(query, [], 3);
  }

  function isAuthorizedApiRequest(req) {
    if (!apiToken) return true;
    const header = req.headers['authorization'] || '';
    if (typeof header !== 'string' || !header.startsWith('Bearer ')) {
      return false;
    }
    const provided = Buffer.from(header.slice(7).trim(), 'utf8');
    const expected = Buffer.from(apiToken, 'utf8');
    return (
      provided.length === expected.length &&
      crypto.timingSafeEqual(provided, expected)
    );
  }

  function sendJson(res, statusCode, payload, extraHeaders = {}) {
    const body = JSON.stringify(payload);
    res.writeHead(statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Length': Buffer.byteLength(body),
      ...extraHeaders,
    });
    res.end(body);
  }

  let dnsSocket = null;
  let httpServer = null;

  async function handleHttpRequest(req, res) {
    const urlPath = (req.url || '').split('?')[0];

    if (req.method === 'GET' && urlPath === '/v1/health') {
      return sendJson(res, 200, { ok: true, baseDomain });
    }

    if (!isAuthorizedApiRequest(req)) {
      return sendJson(res, 401, { error: 'Unauthorized' });
    }

    const clientIp = String(req.socket?.remoteAddress || 'unknown').replace(
      /^::ffff:/,
      '',
    );

    if (req.method === 'POST' && urlPath === '/v1/dns-01/present') {
      try {
        const body = await readJsonBody(req);
        const hostId =
          typeof body.hostId === 'string' ? body.hostId.trim() : '';
        const token = typeof body.token === 'string' ? body.token.trim() : '';
        if (!isValidHostId(hostId) || !DNS_TOKEN_REGEX.test(token)) {
          return sendJson(res, 400, {
            error: 'Invalid hostId or DNS-01 token',
          });
        }
        const ipCheck = ipLimiter.consume(`dns:${clientIp}`, now());
        if (!ipCheck.allowed) {
          return sendJson(
            res,
            429,
            { error: 'Rate limit exceeded' },
            { 'Retry-After': String(Math.ceil(ipCheck.retryAfterMs / 1000)) },
          );
        }
        const fqdn = setChallengeTxt(hostId, token);
        return sendJson(res, 200, {
          ok: true,
          fqdn,
          ttlSeconds: txtTtlSeconds,
        });
      } catch (err) {
        return sendJson(res, err?.statusCode || 400, {
          error: err?.message || 'Bad request',
        });
      }
    }

    if (req.method === 'POST' && urlPath === '/v1/dns-01/cleanup') {
      try {
        const body = await readJsonBody(req);
        const hostId =
          typeof body.hostId === 'string' ? body.hostId.trim() : '';
        if (!isValidHostId(hostId)) {
          return sendJson(res, 400, { error: 'Invalid hostId' });
        }
        clearChallengeTxt(hostId);
        return sendJson(res, 200, { ok: true });
      } catch (err) {
        return sendJson(res, err?.statusCode || 400, {
          error: err?.message || 'Bad request',
        });
      }
    }

    if (req.method === 'POST' && urlPath === '/v1/certificates/issue') {
      try {
        const body = await readJsonBody(req);
        // Reject any accidental private key transmission immediately
        if (body.privateKey || body.keyPem || body.key) {
          return sendJson(res, 400, {
            error: 'Private keys must never leave the host machine',
          });
        }
        const hostId =
          typeof body.hostId === 'string' ? body.hostId.trim() : '';
        const csrPem = typeof body.csrPem === 'string' ? body.csrPem : '';
        if (!isValidHostId(hostId)) {
          return sendJson(res, 400, { error: 'Invalid hostId' });
        }
        const csrDer = parseCsrPem(csrPem);
        if (!csrDer) {
          return sendJson(res, 400, { error: 'Invalid PKCS#10 CSR PEM' });
        }
        const wildcardDomain = `*.${hostId}.${baseDomain}`;
        if (!csrContainsWildcardDomain(csrDer, wildcardDomain)) {
          return sendJson(res, 400, {
            error: `CSR must match ${wildcardDomain}`,
          });
        }

        const ipCheck = ipLimiter.consume(`issue-ip:${clientIp}`, now());
        if (!ipCheck.allowed) {
          return sendJson(
            res,
            429,
            { error: 'Issuance rate limit exceeded for client' },
            { 'Retry-After': String(Math.ceil(ipCheck.retryAfterMs / 1000)) },
          );
        }
        const hostCheck = hostLimiter.consume(`issue-host:${hostId}`, now());
        if (!hostCheck.allowed) {
          return sendJson(
            res,
            429,
            { error: 'Issuance rate limit exceeded for hostId' },
            { 'Retry-After': String(Math.ceil(hostCheck.retryAfterMs / 1000)) },
          );
        }

        if (!issueCertificateWithDns01) {
          return sendJson(res, 503, {
            error: 'ACME DNS-01 issuer is not configured on this service',
          });
        }

        const challengeToken = crypto.randomBytes(24).toString('base64url');
        const challengeFqdn = setChallengeTxt(hostId, challengeToken);
        try {
          const issued = await issueCertificateWithDns01({
            hostId,
            baseDomain,
            wildcardDomain,
            csrPem,
            csrDer,
            challengeFqdn,
            challengeToken,
            presentChallenge: (tokenValue) =>
              setChallengeTxt(hostId, tokenValue),
            cleanupChallenge: () => clearChallengeTxt(hostId),
          });
          if (!issued || typeof issued.certPem !== 'string') {
            return sendJson(res, 502, {
              error: 'ACME issuer did not return a certificate',
            });
          }
          return sendJson(res, 200, {
            ok: true,
            wildcardDomain,
            baseDomain,
            certPem: issued.certPem,
            issuer: issued.issuer || 'ACME Public CA',
            validTo: issued.validTo || null,
          });
        } finally {
          clearChallengeTxt(hostId);
        }
      } catch (err) {
        return sendJson(res, err?.statusCode || 500, {
          error: err?.message || 'Certificate issuance failed',
        });
      }
    }

    return sendJson(res, 404, { error: 'Not found' });
  }

  async function start({
    dnsPort = 0,
    dnsHost = '127.0.0.1',
    httpPort = 0,
    httpHost = '127.0.0.1',
  } = {}) {
    dnsSocket = dgram.createSocket('udp4');
    dnsSocket.on('message', (msg, rinfo) => {
      try {
        const response = handleDnsQueryPacket(msg);
        if (response) {
          dnsSocket.send(response, rinfo.port, rinfo.address);
        }
      } catch {}
    });

    await new Promise((resolve, reject) => {
      dnsSocket.once('error', reject);
      dnsSocket.bind(dnsPort, dnsHost, () => {
        dnsSocket.removeListener('error', reject);
        resolve();
      });
    });

    httpServer = http.createServer((req, res) => {
      void handleHttpRequest(req, res);
    });
    await new Promise((resolve, reject) => {
      httpServer.once('error', reject);
      httpServer.listen(httpPort, httpHost, () => {
        httpServer.removeListener('error', reject);
        resolve();
      });
    });

    const dnsAddr = dnsSocket.address();
    const httpAddr = httpServer.address();
    return {
      baseDomain,
      dnsPort: dnsAddr.port,
      dnsHost: dnsAddr.address,
      httpPort: httpAddr.port,
      httpHost: httpAddr.address,
      httpUrl: `http://${httpAddr.address}:${httpAddr.port}`,
    };
  }

  async function stop() {
    txtRecords.clear();
    if (dnsSocket) {
      const sock = dnsSocket;
      dnsSocket = null;
      await new Promise((resolve) => sock.close(resolve));
    }
    if (httpServer) {
      const srv = httpServer;
      httpServer = null;
      if (typeof srv.closeAllConnections === 'function') {
        srv.closeAllConnections();
      }
      await new Promise((resolve) => srv.close(resolve));
    }
  }

  return {
    baseDomain,
    start,
    stop,
    setChallengeTxt,
    clearChallengeTxt,
    getChallengeTxt,
    handleDnsQueryPacket,
  };
}

module.exports = {
  DEFAULT_BASE_DOMAIN,
  normalizeBaseDomain,
  isPrivateLanIpv4,
  encodeIpLabel,
  decodeIpLabel,
  isValidHostId,
  parseLanDnsQuery,
  encodeDnsName,
  decodeDnsName,
  parseDnsQueryPacket,
  buildDnsQueryPacket,
  buildDnsResponsePacket,
  createLanDnsAcmeService,
};
