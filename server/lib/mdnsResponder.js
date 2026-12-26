const http = require('http');
const os = require('os');
const multicastDns = require('multicast-dns');

const DNS_SD_ENUM_NAME = '_services._dns-sd._udp.local';
const SERVICE_TYPE = '_airbridge._tcp.local';
const DEFAULT_TTL_SECONDS = 120;
const DEFAULT_POLL_INTERVAL_MS = 10000;
const DEFAULT_BROWSE_INTERVAL_MS = 15000;
const DEFAULT_REFRESH_COOLDOWN_MS = 3000;
const DEFAULT_PROBE_TIMEOUT_MS = 1500;
const MAX_PROBE_RESPONSE_BYTES = 256 * 1024;
const MIN_RECORD_TTL_SECONDS = 5;
const MAX_RECORD_TTL_SECONDS = 300;
const IPV4_REGEX =
  /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

function trimEndChar(str, ch) {
  const code = ch.charCodeAt(0);
  let end = str.length;
  while (end > 0 && str.charCodeAt(end - 1) === code) {
    end -= 1;
  }
  return end === str.length ? str : str.slice(0, end);
}

function trimChar(str, ch) {
  const code = ch.charCodeAt(0);
  let start = 0;
  let end = str.length;
  while (start < end && str.charCodeAt(start) === code) {
    start += 1;
  }
  while (end > start && str.charCodeAt(end - 1) === code) {
    end -= 1;
  }
  return start === 0 && end === str.length ? str : str.slice(start, end);
}

/**
 * Sanitizes a raw OS hostname into a valid RFC 1035 DNS label ([a-z0-9-], max 63 chars).
 */
function sanitizeMdnsLabel(rawHostname) {
  const raw = String(rawHostname || '')
    .trim()
    .toLowerCase();
  let withoutLocal = raw;
  if (withoutLocal.endsWith('.local.')) {
    withoutLocal = withoutLocal.slice(0, -7);
  } else if (withoutLocal.endsWith('.local')) {
    withoutLocal = withoutLocal.slice(0, -6);
  }
  withoutLocal = trimEndChar(withoutLocal, '.');

  const collapsed = withoutLocal.replace(/[^a-z0-9]+/g, '-');
  const cleaned = trimEndChar(trimChar(collapsed, '-').slice(0, 63), '-');
  return cleaned || 'airbridge';
}

/**
 * Returns the canonical <sanitized-label>.local hostname for mDNS and TLS SANs.
 */
function getLocalHostname(rawHostname = os.hostname()) {
  return `${sanitizeMdnsLabel(rawHostname)}.local`;
}

/**
 * Checks whether a string is a valid RFC 1035 DNS name (1..253 chars, valid labels).
 */
function isValidDnsName(name) {
  if (typeof name !== 'string') return false;
  const trimmed = name.trim().toLowerCase().replace(/\.$/, '');
  if (!trimmed || trimmed.length > 253) return false;
  const labels = trimmed.split('.');
  return labels.every((label) =>
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label),
  );
}

function isValidIpv4(ip) {
  return (
    typeof ip === 'string' && IPV4_REGEX.test(ip) && !ip.startsWith('127.')
  );
}

/**
 * Strict RFC 1918 private LAN IPv4 check to prevent SSRF during outbound HTTP probes.
 * Allows only 10.0.0.0/8, 172.16.0.0/12, and 192.168.0.0/16.
 */
function isPrivateLanIpv4(ip) {
  if (typeof ip !== 'string' || !IPV4_REGEX.test(ip)) return false;
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4) return false;
  const [a, b] = parts;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

function normalizeDnsName(name) {
  return trimEndChar(String(name || '').trim(), '.');
}

function parsePositivePort(value) {
  const num = Number(value);
  return Number.isInteger(num) && num >= 1 && num <= 65535 ? num : null;
}

function parseTxtData(rawData) {
  const map = Object.create(null);
  if (!rawData) return map;
  const items = Array.isArray(rawData) ? rawData : [rawData];
  for (const item of items) {
    let text = '';
    if (Buffer.isBuffer(item)) {
      text = item.toString('utf8');
    } else if (typeof item === 'string') {
      text = item;
    } else {
      continue;
    }
    const eqIdx = text.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = text.slice(0, eqIdx).trim().toLowerCase();
    const val = text.slice(eqIdx + 1).trim();
    if (key) {
      map[key] = val;
    }
  }
  return map;
}

function extractServiceDisplayName(
  serviceInstance,
  serviceType = SERVICE_TYPE,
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

function isAirBridgeInfoPayload(info) {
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

function sanitizeSafeHttpsUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:') return null;
    const host = parsed.hostname.toLowerCase();
    if (!isPrivateLanIpv4(host) && !host.endsWith('.local')) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Probes a sibling AirBridge host's `/api/info` over HTTP.
 * Strictly capped to RFC 1918 private LAN IPv4 addresses to prevent SSRF.
 */
function probeNearbyHost(ip, port, timeoutMs = DEFAULT_PROBE_TIMEOUT_MS) {
  if (!isPrivateLanIpv4(ip)) {
    return Promise.resolve({ status: 'blocked', info: null });
  }
  const safePort = parsePositivePort(port);
  if (!safePort) {
    return Promise.resolve({ status: 'error', info: null });
  }

  return new Promise((resolve) => {
    const effectiveTimeoutMs = Math.max(
      150,
      Number(timeoutMs) || DEFAULT_PROBE_TIMEOUT_MS,
    );
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const req = http.get(
      {
        hostname: ip,
        port: safePort,
        path: '/api/info',
        agent: false,
        headers: { Accept: 'application/json' },
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          finish({ status: 'unreachable', info: null });
          return;
        }
        const chunks = [];
        let total = 0;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total > MAX_PROBE_RESPONSE_BYTES) {
            res.destroy();
            finish({ status: 'too_large', info: null });
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          try {
            const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (isAirBridgeInfoPayload(payload)) {
              finish({ status: 'ready', info: payload });
            } else {
              finish({ status: 'occupied', info: null });
            }
          } catch {
            finish({ status: 'invalid_json', info: null });
          }
        });
        res.on('error', () => {
          finish({ status: 'unreachable', info: null });
        });
      },
    );

    const timer = setTimeout(() => {
      req.destroy();
      finish({ status: 'timeout', info: null });
    }, effectiveTimeoutMs);
    timer.unref?.();

    req.on('error', () => {
      finish({ status: 'unreachable', info: null });
    });
  });
}

function sanitizeServiceInstanceName(rawName, fallbackLabel) {
  const raw = String(rawName || '');
  let sanitized = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    sanitized += code <= 0x1f || code === 0x7f || code === 0x2e ? ' ' : raw[i];
  }
  const cleaned = sanitized.replace(/\s+/g, ' ').trim();
  const base = cleaned || fallbackLabel || 'AirBridge';
  // Keep UTF-8 byte length <= 63 for DNS-SD instance label
  let result = base;
  while (Buffer.byteLength(result, 'utf8') > 63) {
    result = result.slice(0, -1);
  }
  return result.trim() || 'AirBridge';
}

/**
 * Creates a pure-JS mDNS/DNS-SD responder advertising `_airbridge._tcp` and `<hostname>.local`.
 * Degrades gracefully when UDP port 5353 cannot bind or fails at runtime.
 */
function createMdnsResponder(options = {}) {
  const {
    getNetworkIps = () => ({ primaryIp: '', allIps: [] }),
    getHttpPort = () => 5050,
    getHttpsPort = () => null,
    getDisplayName = () => os.hostname(),
    hostname = os.hostname(),
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    browseIntervalMs = DEFAULT_BROWSE_INTERVAL_MS,
    refreshCooldownMs = DEFAULT_REFRESH_COOLDOWN_MS,
    probeTimeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
    probeHost = probeNearbyHost,
    onNearbyHostsChanged = null,
    now = () => Date.now(),
    createMdns = multicastDns,
    disabled = process.env.DISABLE_MDNS === '1',
    onError = null,
  } = options;

  const label = sanitizeMdnsLabel(hostname);
  const localHostname = `${label}.local`;
  const instanceLabel = sanitizeServiceInstanceName(
    typeof getDisplayName === 'function' ? getDisplayName() : label,
    label,
  );
  const serviceInstance = `${instanceLabel}.${SERVICE_TYPE}`;
  const targetHostLower = localHostname.toLowerCase();
  const serviceTypeLower = SERVICE_TYPE.toLowerCase();
  const serviceInstanceLower = serviceInstance.toLowerCase();

  let mdns = null;
  let active = false;
  let started = false;
  let currentIp = null;
  let currentHttpPort = null;
  let currentHttpsPort = null;
  let cachedRecords = null;
  let pollTimer = null;
  let browseTimer = null;

  // Peer browser caches (TTL-bounded)
  const ptrCache = new Map(); // instanceLower -> { serviceInstance, expiresAt, lastSeenAt }
  const srvCache = new Map(); // instanceLower -> { port, target, senderIp, expiresAt }
  const txtCache = new Map(); // instanceLower -> { map, expiresAt }
  const aCache = new Map(); // hostLower -> { ip, expiresAt }
  const probeCache = new Map(); // hostKey -> { roomName, platform, httpsUrl, reachable, probedAt }
  const inFlightProbes = new Set(); // hostKey
  let lastScanAt = null;
  let lastManualRefreshAt = 0;
  let lastBroadcastSignature = '';

  function resolveCurrentTarget() {
    let primaryIp = null;
    try {
      const net = getNetworkIps();
      if (net && isValidIpv4(net.primaryIp)) {
        primaryIp = net.primaryIp;
      }
    } catch {}
    const httpPort =
      Number(typeof getHttpPort === 'function' ? getHttpPort() : 5050) || 5050;
    const rawHttps = typeof getHttpsPort === 'function' ? getHttpsPort() : null;
    const httpsPort =
      Number.isInteger(Number(rawHttps)) && Number(rawHttps) > 0
        ? Number(rawHttps)
        : null;
    return { primaryIp, httpPort, httpsPort };
  }

  function buildTxtData(httpPort, httpsPort) {
    const entries = ['path=/', `http=${httpPort}`];
    if (httpsPort) {
      entries.push(`https=${httpsPort}`);
    }
    return entries.map((entry) => Buffer.from(entry, 'utf8'));
  }

  function buildServiceRecords({
    ip,
    httpPort,
    httpsPort,
    ttl = DEFAULT_TTL_SECONDS,
  }) {
    const records = [
      {
        name: DNS_SD_ENUM_NAME,
        type: 'PTR',
        ttl,
        data: SERVICE_TYPE,
      },
      {
        name: SERVICE_TYPE,
        type: 'PTR',
        ttl,
        data: serviceInstance,
      },
      {
        name: serviceInstance,
        type: 'SRV',
        ttl,
        flush: true,
        data: {
          priority: 0,
          weight: 0,
          port: httpPort,
          target: localHostname,
        },
      },
      {
        name: serviceInstance,
        type: 'TXT',
        ttl,
        flush: true,
        data: buildTxtData(httpPort, httpsPort),
      },
    ];

    if (isValidIpv4(ip)) {
      records.push({
        name: localHostname,
        type: 'A',
        ttl,
        flush: true,
        data: ip,
      });
    }

    return records;
  }

  function safeRespond(packet, cb) {
    if (!mdns || !active) {
      if (typeof cb === 'function') cb();
      return;
    }
    try {
      mdns.respond(packet, null, () => {
        if (typeof cb === 'function') cb();
      });
    } catch {
      if (typeof cb === 'function') cb();
    }
  }

  function announce() {
    if (!active || !mdns) return;
    const { primaryIp, httpPort, httpsPort } = resolveCurrentTarget();
    currentIp = primaryIp;
    currentHttpPort = httpPort;
    currentHttpsPort = httpsPort;

    if (!currentIp) return;
    const answers = buildServiceRecords({
      ip: currentIp,
      httpPort: currentHttpPort,
      httpsPort: currentHttpsPort,
      ttl: DEFAULT_TTL_SECONDS,
    });
    safeRespond({ answers });
  }

  function getCachedRecords(ip, httpPort, httpsPort) {
    if (
      cachedRecords &&
      cachedRecords.ip === ip &&
      cachedRecords.httpPort === httpPort &&
      cachedRecords.httpsPort === httpsPort
    ) {
      return cachedRecords;
    }

    cachedRecords = {
      ip,
      httpPort,
      httpsPort,
      aRecord: {
        name: localHostname,
        type: 'A',
        ttl: DEFAULT_TTL_SECONDS,
        flush: true,
        data: ip,
      },
      srvRecord: {
        name: serviceInstance,
        type: 'SRV',
        ttl: DEFAULT_TTL_SECONDS,
        flush: true,
        data: {
          priority: 0,
          weight: 0,
          port: httpPort,
          target: localHostname,
        },
      },
      txtRecord: {
        name: serviceInstance,
        type: 'TXT',
        ttl: DEFAULT_TTL_SECONDS,
        flush: true,
        data: buildTxtData(httpPort, httpsPort),
      },
      ptrRecord: {
        name: SERVICE_TYPE,
        type: 'PTR',
        ttl: DEFAULT_TTL_SECONDS,
        data: serviceInstance,
      },
      enumPtrRecord: {
        name: DNS_SD_ENUM_NAME,
        type: 'PTR',
        ttl: DEFAULT_TTL_SECONDS,
        data: SERVICE_TYPE,
      },
    };
    return cachedRecords;
  }

  function handleQuery(query) {
    if (
      !active ||
      !mdns ||
      !query ||
      !Array.isArray(query.questions) ||
      query.questions.length === 0
    ) {
      return;
    }

    const MATCH_HOST_A = 1;
    const MATCH_ENUM_PTR = 2;
    const MATCH_SERVICE_PTR = 3;
    const MATCH_INSTANCE_SRV = 4;
    const MATCH_INSTANCE_TXT = 5;

    let matchedActions = null;
    for (const q of query.questions) {
      if (!q || typeof q.name !== 'string') continue;
      let qType;
      if (q.type == null || q.type === '') {
        qType = 'ANY';
      } else if (typeof q.type === 'string') {
        qType = q.type.toUpperCase();
      } else {
        continue;
      }

      const rawName = q.name.toLowerCase();
      const qName = rawName.endsWith('.') ? rawName.slice(0, -1) : rawName;

      if (qName === targetHostLower && (qType === 'A' || qType === 'ANY')) {
        if (!matchedActions) matchedActions = [];
        matchedActions.push(MATCH_HOST_A);
      } else if (
        qName === DNS_SD_ENUM_NAME &&
        (qType === 'PTR' || qType === 'ANY')
      ) {
        if (!matchedActions) matchedActions = [];
        matchedActions.push(MATCH_ENUM_PTR);
      } else if (
        qName === serviceTypeLower &&
        (qType === 'PTR' || qType === 'ANY')
      ) {
        if (!matchedActions) matchedActions = [];
        matchedActions.push(MATCH_SERVICE_PTR);
      } else if (qName === serviceInstanceLower) {
        if (qType === 'SRV' || qType === 'ANY') {
          if (!matchedActions) matchedActions = [];
          matchedActions.push(MATCH_INSTANCE_SRV);
        }
        if (qType === 'TXT' || qType === 'ANY') {
          if (!matchedActions) matchedActions = [];
          matchedActions.push(MATCH_INSTANCE_TXT);
        }
      }
    }

    if (!matchedActions) return;

    const { primaryIp, httpPort, httpsPort } = resolveCurrentTarget();
    if (!primaryIp) return;
    currentIp = primaryIp;
    currentHttpPort = httpPort;
    currentHttpsPort = httpsPort;

    const { aRecord, srvRecord, txtRecord, ptrRecord, enumPtrRecord } =
      getCachedRecords(currentIp, currentHttpPort, currentHttpsPort);

    const BIT_A = 1;
    const BIT_SRV = 2;
    const BIT_TXT = 4;
    const BIT_PTR = 8;
    const BIT_ENUM_PTR = 16;

    const answers = [];
    const additionals = [];
    let seenAnswers = 0;
    let seenAdditionals = 0;

    const pushAnswer = (bit, record) => {
      if (seenAnswers & bit) return;
      seenAnswers |= bit;
      answers.push(record);
    };

    const pushAdditional = (bit, record) => {
      if (seenAdditionals & bit) return;
      seenAdditionals |= bit;
      additionals.push(record);
    };

    for (const action of matchedActions) {
      if (action === MATCH_HOST_A) {
        pushAnswer(BIT_A, aRecord);
      } else if (action === MATCH_ENUM_PTR) {
        pushAnswer(BIT_ENUM_PTR, enumPtrRecord);
      } else if (action === MATCH_SERVICE_PTR) {
        pushAnswer(BIT_PTR, ptrRecord);
        pushAdditional(BIT_SRV, srvRecord);
        pushAdditional(BIT_TXT, txtRecord);
        pushAdditional(BIT_A, aRecord);
      } else if (action === MATCH_INSTANCE_SRV) {
        pushAnswer(BIT_SRV, srvRecord);
        pushAdditional(BIT_A, aRecord);
        pushAdditional(BIT_TXT, txtRecord);
      } else if (action === MATCH_INSTANCE_TXT) {
        pushAnswer(BIT_TXT, txtRecord);
      }
    }

    if (answers.length > 0) {
      safeRespond({ answers, additionals });
    }
  }

  function refresh() {
    if (!active || !mdns) return false;
    const { primaryIp, httpPort, httpsPort } = resolveCurrentTarget();
    const ipChanged = primaryIp !== currentIp;
    const portsChanged =
      httpPort !== currentHttpPort || httpsPort !== currentHttpsPort;

    if (!ipChanged && !portsChanged) {
      return false;
    }

    if (ipChanged && isValidIpv4(currentIp)) {
      safeRespond({
        answers: [
          {
            name: localHostname,
            type: 'A',
            ttl: 0,
            flush: true,
            data: currentIp,
          },
        ],
      });
    }

    currentIp = primaryIp;
    currentHttpPort = httpPort;
    currentHttpsPort = httpsPort;

    if (isValidIpv4(currentIp)) {
      const answers = buildServiceRecords({
        ip: currentIp,
        httpPort: currentHttpPort,
        httpsPort: currentHttpsPort,
        ttl: DEFAULT_TTL_SECONDS,
      });
      safeRespond({ answers });
    }
    return true;
  }

  function resolveOwnIdentity() {
    const ownIps = new Set();
    let httpPort = currentHttpPort || 5050;
    try {
      const net = getNetworkIps();
      if (net && isValidIpv4(net.primaryIp)) {
        ownIps.add(net.primaryIp);
      }
      if (net && Array.isArray(net.allIps)) {
        for (const entry of net.allIps) {
          const addr =
            typeof entry === 'string'
              ? entry
              : entry && typeof entry.address === 'string'
                ? entry.address
                : '';
          if (isValidIpv4(addr)) {
            ownIps.add(addr);
          }
        }
      }
    } catch {}
    if (isValidIpv4(currentIp)) {
      ownIps.add(currentIp);
    }
    try {
      const configuredPort = Number(
        typeof getHttpPort === 'function' ? getHttpPort() : 5050,
      );
      if (Number.isInteger(configuredPort) && configuredPort > 0) {
        httpPort = configuredPort;
      }
    } catch {}
    return { ownIps, httpPort };
  }

  function computeRecordExpiry(ttlSeconds, timestampMs) {
    const rawTtl = Number(ttlSeconds);
    const boundedTtl = Number.isFinite(rawTtl)
      ? Math.min(
          MAX_RECORD_TTL_SECONDS,
          Math.max(MIN_RECORD_TTL_SECONDS, rawTtl),
        )
      : DEFAULT_TTL_SECONDS;
    return timestampMs + boundedTtl * 1000;
  }

  function pruneExpiredRecords(timestampMs = now()) {
    let removed = false;
    for (const [key, entry] of ptrCache.entries()) {
      if (entry.expiresAt <= timestampMs) {
        ptrCache.delete(key);
        removed = true;
      }
    }
    for (const [key, entry] of srvCache.entries()) {
      if (entry.expiresAt <= timestampMs) {
        srvCache.delete(key);
        removed = true;
      }
    }
    for (const [key, entry] of txtCache.entries()) {
      if (entry.expiresAt <= timestampMs) {
        txtCache.delete(key);
        removed = true;
      }
    }
    for (const [key, entry] of aCache.entries()) {
      if (entry.expiresAt <= timestampMs) {
        aCache.delete(key);
        removed = true;
      }
    }
    return removed;
  }

  function buildNearbyHostsList(timestampMs = now()) {
    pruneExpiredRecords(timestampMs);
    const { ownIps, httpPort: ownHttpPort } = resolveOwnIdentity();
    const hosts = [];
    const seenKeys = new Set();

    for (const [instanceLower, ptrEntry] of ptrCache.entries()) {
      if (instanceLower === serviceInstanceLower) {
        continue;
      }
      const srv = srvCache.get(instanceLower) || null;
      const txtEntry = txtCache.get(instanceLower) || null;
      const txtMap = txtEntry ? txtEntry.map : Object.create(null);

      const hostnameValue = srv && srv.target ? srv.target : null;
      const hostnameLower = hostnameValue ? hostnameValue.toLowerCase() : null;
      if (hostnameLower && hostnameLower === targetHostLower) {
        continue;
      }

      const aRecord = hostnameLower ? aCache.get(hostnameLower) || null : null;
      const candidateIp =
        (aRecord && aRecord.ip) || (srv && srv.senderIp) || null;
      const ip = isPrivateLanIpv4(candidateIp) ? candidateIp : null;

      if (!ip && !hostnameValue) {
        continue;
      }

      const httpPort =
        parsePositivePort(txtMap.http) ||
        parsePositivePort(srv && srv.port) ||
        5050;
      const httpsPort = parsePositivePort(txtMap.https);

      // Exclude current host's own IP + port
      if (ip && ownIps.has(ip) && httpPort === ownHttpPort) {
        continue;
      }

      const hostForUrl = ip || hostnameValue;
      const url = `http://${hostForUrl}:${httpPort}`;
      const defaultHttpsUrl = httpsPort
        ? `https://${hostForUrl}:${httpsPort}`
        : null;
      const dedupeKey = `${ip || hostnameLower}:${httpPort}`;
      if (seenKeys.has(dedupeKey)) {
        continue;
      }
      seenKeys.add(dedupeKey);

      const probed = probeCache.get(dedupeKey) || null;
      const displayName = extractServiceDisplayName(
        ptrEntry.serviceInstance,
        SERVICE_TYPE,
      );
      const roomName =
        probed && typeof probed.roomName === 'string' && probed.roomName.trim()
          ? probed.roomName.trim()
          : displayName;
      const platform =
        probed && typeof probed.platform === 'string' ? probed.platform : null;
      const httpsUrl = (probed && probed.httpsUrl) || defaultHttpsUrl || null;
      const reachable = probed ? Boolean(probed.reachable) : true;

      hosts.push({
        id: dedupeKey,
        displayName,
        roomName,
        hostname: hostnameValue,
        ip,
        httpPort,
        httpsPort,
        url,
        httpsUrl,
        platform,
        reachable,
        lastSeenAt: ptrEntry.lastSeenAt,
      });
    }

    hosts.sort((a, b) => {
      const byName = a.roomName.localeCompare(b.roomName);
      if (byName !== 0) return byName;
      return a.url.localeCompare(b.url);
    });

    return hosts;
  }

  function getNearbyHostsStatus() {
    const hosts = buildNearbyHostsList();
    const mdnsDisabled = Boolean(disabled);
    const status = mdnsDisabled
      ? 'disabled'
      : active
        ? 'active'
        : 'unavailable';
    return {
      hosts,
      lastScanAt,
      mdnsActive: active,
      mdnsAvailable: active,
      mdnsDisabled,
      status,
    };
  }

  function computeHostsSignature(hosts) {
    return JSON.stringify(
      hosts.map((h) => [
        h.id,
        h.displayName,
        h.roomName,
        h.hostname,
        h.ip,
        h.httpPort,
        h.httpsPort,
        h.url,
        h.httpsUrl,
        h.platform,
        h.reachable,
      ]),
    );
  }

  function notifyNearbyHostsIfChanged(force = false) {
    const snapshot = getNearbyHostsStatus();
    const signature = `${snapshot.status}|${computeHostsSignature(snapshot.hosts)}`;
    if (!force && signature === lastBroadcastSignature) {
      return false;
    }
    lastBroadcastSignature = signature;
    if (typeof onNearbyHostsChanged === 'function') {
      try {
        onNearbyHostsChanged(snapshot);
      } catch {}
    }
    return true;
  }

  function scheduleHostProbe(host, force = false) {
    if (!host || !host.ip || !isPrivateLanIpv4(host.ip)) {
      return;
    }
    const key = host.id;
    if (inFlightProbes.has(key)) {
      return;
    }
    const existing = probeCache.get(key);
    const currentNow = now();
    if (!force && existing && currentNow - existing.probedAt < 30000) {
      return;
    }

    inFlightProbes.add(key);
    Promise.resolve()
      .then(() => probeHost(host.ip, host.httpPort, probeTimeoutMs))
      .then((probe) => {
        if (!started && !active && probeCache.size === 0) {
          // Responder was stopped while probe was in flight
          return;
        }
        const ready = Boolean(probe && probe.status === 'ready');
        const info = ready && probe.info ? probe.info : null;
        const roomName =
          info &&
          info.roomSettings &&
          typeof info.roomSettings.roomName === 'string'
            ? info.roomSettings.roomName.trim()
            : null;
        const platform =
          info && typeof info.platform === 'string' ? info.platform : null;
        const httpsUrl =
          info && info.httpsUrl ? sanitizeSafeHttpsUrl(info.httpsUrl) : null;

        probeCache.set(key, {
          roomName,
          platform,
          httpsUrl,
          reachable: ready,
          probedAt: now(),
        });
        notifyNearbyHostsIfChanged();
      })
      .catch(() => {
        probeCache.set(key, {
          roomName: null,
          platform: null,
          httpsUrl: null,
          reachable: false,
          probedAt: now(),
        });
        notifyNearbyHostsIfChanged();
      })
      .finally(() => {
        inFlightProbes.delete(key);
      });
  }

  function handleResponse(packet, rinfo) {
    if (!packet || typeof packet !== 'object') return;
    const allRecords = [
      ...(Array.isArray(packet.answers) ? packet.answers : []),
      ...(Array.isArray(packet.authorities) ? packet.authorities : []),
      ...(Array.isArray(packet.additionals) ? packet.additionals : []),
    ];
    if (allRecords.length === 0) return;

    const timestampMs = now();
    const senderIp =
      rinfo &&
      typeof rinfo.address === 'string' &&
      isPrivateLanIpv4(rinfo.address)
        ? rinfo.address
        : null;

    let relevant = false;
    for (const rec of allRecords) {
      if (
        !rec ||
        typeof rec.name !== 'string' ||
        typeof rec.type !== 'string'
      ) {
        continue;
      }
      const type = rec.type.toUpperCase();
      const nameNorm = normalizeDnsName(rec.name);
      const nameLower = nameNorm.toLowerCase();
      const isGoodbye = rec.ttl === 0;

      if (
        type === 'PTR' &&
        nameLower === serviceTypeLower &&
        typeof rec.data === 'string'
      ) {
        const targetNorm = normalizeDnsName(rec.data);
        const targetLower = targetNorm.toLowerCase();
        if (!targetLower) continue;
        relevant = true;
        if (isGoodbye) {
          ptrCache.delete(targetLower);
          srvCache.delete(targetLower);
          txtCache.delete(targetLower);
        } else {
          ptrCache.set(targetLower, {
            serviceInstance: targetNorm,
            expiresAt: computeRecordExpiry(rec.ttl, timestampMs),
            lastSeenAt: timestampMs,
          });
        }
      } else if (
        type === 'SRV' &&
        nameLower.endsWith(`.${serviceTypeLower}`) &&
        rec.data &&
        typeof rec.data === 'object'
      ) {
        relevant = true;
        if (isGoodbye) {
          srvCache.delete(nameLower);
          ptrCache.delete(nameLower);
        } else {
          const expiresAt = computeRecordExpiry(rec.ttl, timestampMs);
          if (!ptrCache.has(nameLower)) {
            ptrCache.set(nameLower, {
              serviceInstance: nameNorm,
              expiresAt,
              lastSeenAt: timestampMs,
            });
          } else {
            const existingPtr = ptrCache.get(nameLower);
            existingPtr.lastSeenAt = timestampMs;
            existingPtr.expiresAt = Math.max(existingPtr.expiresAt, expiresAt);
          }
          srvCache.set(nameLower, {
            port: parsePositivePort(rec.data.port) || 5050,
            target: normalizeDnsName(rec.data.target),
            senderIp,
            expiresAt,
          });
        }
      } else if (type === 'TXT' && nameLower.endsWith(`.${serviceTypeLower}`)) {
        relevant = true;
        if (isGoodbye) {
          txtCache.delete(nameLower);
        } else {
          txtCache.set(nameLower, {
            map: parseTxtData(rec.data),
            expiresAt: computeRecordExpiry(rec.ttl, timestampMs),
          });
        }
      } else if (type === 'A' && typeof rec.data === 'string') {
        if (isGoodbye) {
          if (aCache.delete(nameLower)) {
            relevant = true;
          }
        } else if (isPrivateLanIpv4(rec.data)) {
          aCache.set(nameLower, {
            ip: rec.data,
            expiresAt: computeRecordExpiry(rec.ttl, timestampMs),
          });
          relevant = true;
        }
      }
    }

    if (!relevant) return;

    const hosts = buildNearbyHostsList(timestampMs);
    notifyNearbyHostsIfChanged();
    for (const host of hosts) {
      scheduleHostProbe(host, false);
    }
  }

  function sendPtrQuery() {
    if (!active || !mdns) return false;
    lastScanAt = now();
    if (typeof mdns.query !== 'function') {
      return true;
    }
    try {
      mdns.query({
        questions: [{ name: SERVICE_TYPE, type: 'PTR' }],
      });
      return true;
    } catch {
      return false;
    }
  }

  function refreshNearbyHosts() {
    const currentNow = now();
    const cooldownMs = Math.max(0, Number(refreshCooldownMs) || 0);
    if (
      cooldownMs > 0 &&
      lastManualRefreshAt > 0 &&
      currentNow - lastManualRefreshAt < cooldownMs
    ) {
      const retryAfterMs = Math.max(
        0,
        cooldownMs - (currentNow - lastManualRefreshAt),
      );
      return {
        ...getNearbyHostsStatus(),
        triggered: false,
        rateLimited: true,
        retryAfterMs,
      };
    }

    if (!active || !mdns) {
      return {
        ...getNearbyHostsStatus(),
        triggered: false,
        rateLimited: false,
        retryAfterMs: 0,
      };
    }

    lastManualRefreshAt = currentNow;
    const triggered = sendPtrQuery();
    const snapshot = getNearbyHostsStatus();
    for (const host of snapshot.hosts) {
      scheduleHostProbe(host, true);
    }
    return {
      ...snapshot,
      triggered,
      rateLimited: false,
      retryAfterMs: 0,
    };
  }

  function clearPeerBrowserState() {
    ptrCache.clear();
    srvCache.clear();
    txtCache.clear();
    aCache.clear();
    probeCache.clear();
    inFlightProbes.clear();
    lastBroadcastSignature = '';
  }

  function deactivate(err) {
    const wasActive = active;
    active = false;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (browseTimer) {
      clearInterval(browseTimer);
      browseTimer = null;
    }
    const instance = mdns;
    mdns = null;
    if (instance) {
      try {
        instance.destroy();
      } catch {}
    }
    if (wasActive) {
      notifyNearbyHostsIfChanged(true);
    }
    if (err && typeof onError === 'function') {
      try {
        onError(err);
      } catch {}
    }
  }

  function start() {
    if (disabled || started) {
      return false;
    }
    started = true;

    const initial = resolveCurrentTarget();
    currentIp = initial.primaryIp;
    currentHttpPort = initial.httpPort;
    currentHttpsPort = initial.httpsPort;

    try {
      mdns = createMdns({ reuseAddr: true });
    } catch (err) {
      deactivate(err);
      return false;
    }

    mdns.on('error', (err) => {
      deactivate(err);
    });

    mdns.on('warning', () => {
      // Non-fatal multicast membership warnings on disconnected interfaces are ignored
    });

    mdns.on('query', handleQuery);
    mdns.on('response', handleResponse);

    mdns.on('networkInterface', () => {
      refresh();
      sendPtrQuery();
    });

    mdns.on('ready', () => {
      if (!mdns) return;
      active = true;
      announce();
      sendPtrQuery();
      if (pollIntervalMs > 0 && !pollTimer) {
        pollTimer = setInterval(() => {
          refresh();
        }, pollIntervalMs);
        pollTimer.unref?.();
      }
      if (browseIntervalMs > 0 && !browseTimer) {
        browseTimer = setInterval(() => {
          const evicted = pruneExpiredRecords();
          if (evicted) {
            notifyNearbyHostsIfChanged();
          }
          sendPtrQuery();
        }, browseIntervalMs);
        browseTimer.unref?.();
      }
    });

    return true;
  }

  function stop() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (browseTimer) {
      clearInterval(browseTimer);
      browseTimer = null;
    }
    const instance = mdns;
    const wasActive = active;
    active = false;
    started = false;
    mdns = null;
    clearPeerBrowserState();

    if (!instance) {
      return Promise.resolve();
    }

    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(safetyTimer);
        resolve();
      };
      const safetyTimer = setTimeout(done, 400);
      safetyTimer.unref?.();

      const destroySocket = () => {
        try {
          instance.destroy(done);
        } catch {
          done();
        }
      };

      if (wasActive && isValidIpv4(currentIp)) {
        try {
          const goodbyeAnswers = buildServiceRecords({
            ip: currentIp,
            httpPort: currentHttpPort || 5050,
            httpsPort: currentHttpsPort,
            ttl: 0,
          });
          instance.respond({ answers: goodbyeAnswers }, null, destroySocket);
          return;
        } catch {}
      }
      destroySocket();
    });
  }

  function getStatus() {
    return {
      active,
      localHostname,
      serviceType: SERVICE_TYPE,
      serviceInstance,
      ip: currentIp,
    };
  }

  return {
    start,
    stop,
    refresh,
    getStatus,
    getNearbyHosts: () => buildNearbyHostsList(),
    getNearbyHostsStatus,
    refreshNearbyHosts,
    evictExpiredNearbyHosts: () => {
      const removed = pruneExpiredRecords();
      if (removed) {
        notifyNearbyHostsIfChanged();
      }
      return removed;
    },
    isActive: () => active,
    localHostname,
    serviceType: SERVICE_TYPE,
    serviceInstance,
  };
}

module.exports = {
  DNS_SD_ENUM_NAME,
  SERVICE_TYPE,
  sanitizeMdnsLabel,
  getLocalHostname,
  isValidDnsName,
  isPrivateLanIpv4,
  parseTxtData,
  probeNearbyHost,
  createMdnsResponder,
};
