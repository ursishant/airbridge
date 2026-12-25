const crypto = require('crypto');
const dns = require('dns');
const fs = require('fs');
const os = require('os');
const path = require('path');
const tls = require('tls');
const {
  DEFAULT_BASE_DOMAIN,
  normalizeBaseDomain,
  isPrivateLanIpv4,
  encodeIpLabel,
  isValidHostId,
} = require('./lanDnsAcmeService');

const OID_SHA256_WITH_RSA = '1.2.840.113549.1.1.11';
const OID_COMMON_NAME = '2.5.4.3';
const OID_EXTENSION_REQUEST = '1.2.840.113549.1.9.14';
const OID_SUBJECT_ALT_NAME = '2.5.29.17';

const RENEWAL_LEAD_MS = 30 * 24 * 60 * 60 * 1000;
const MIN_RENEWAL_INTERVAL_MS = 60 * 60 * 1000;
const MAX_RENEWAL_TIMEOUT_MS = 24 * 60 * 60 * 1000;
const DEFAULT_DNS_TIMEOUT_MS = 2200;
const DEFAULT_FETCH_TIMEOUT_MS = 10000;

function derLength(length) {
  if (length < 0x80) return Buffer.from([length]);
  const bytes = [];
  let remaining = length;
  while (remaining > 0) {
    bytes.unshift(remaining & 0xff);
    remaining >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag, content) {
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(content);
  return Buffer.concat([Buffer.from([tag]), derLength(buf.length), buf]);
}

function derSequence(items) {
  return derTag(0x30, Buffer.concat(items));
}

function derSet(items) {
  return derTag(0x31, Buffer.concat(items));
}

function derNull() {
  return Buffer.from([0x05, 0x00]);
}

function derIntegerZero() {
  return Buffer.from([0x02, 0x01, 0x00]);
}

function derBitString(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  return derTag(0x03, Buffer.concat([Buffer.from([0x00]), buf]));
}

function derOctetString(bytes) {
  return derTag(0x04, bytes);
}

function derUtf8String(str) {
  return derTag(0x0c, Buffer.from(str, 'utf8'));
}

function derOid(oid) {
  const parts = oid.split('.').map((p) => Number(p));
  const bytes = [40 * parts[0] + parts[1]];
  for (let i = 2; i < parts.length; i += 1) {
    let val = parts[i];
    const encoded = [val & 0x7f];
    val = Math.floor(val / 128);
    while (val > 0) {
      encoded.unshift((val & 0x7f) | 0x80);
      val = Math.floor(val / 128);
    }
    bytes.push(...encoded);
  }
  return derTag(0x06, Buffer.from(bytes));
}

function formatPem(label, derBuffer) {
  const base64 = derBuffer.toString('base64');
  const lines = base64.match(/.{1,64}/g) || [];
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

/**
 * Generates an RSA-2048 private key and PKCS#10 Certificate Signing Request (CSR)
 * in-process using Node.js crypto. The private key never leaves the host.
 */
function generateCsrInProcess(wildcardDomain) {
  const cleanDomain = String(wildcardDomain || '')
    .trim()
    .toLowerCase();
  if (!cleanDomain || !cleanDomain.startsWith('*.')) {
    throw new Error('Wildcard domain required for LAN ACME CSR');
  }

  const { publicKey: spkiDer, privateKey: keyPem } = crypto.generateKeyPairSync(
    'rsa',
    {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'der' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    },
  );

  const subjectDer = derSequence([
    derSet([
      derSequence([derOid(OID_COMMON_NAME), derUtf8String(cleanDomain)]),
    ]),
  ]);

  // SAN extension with DNS:*.<host-id>.<baseDomain>
  const sanValueDer = derSequence([
    derTag(0x82, Buffer.from(cleanDomain, 'ascii')),
  ]);
  const sanExtDer = derSequence([
    derOid(OID_SUBJECT_ALT_NAME),
    derOctetString(sanValueDer),
  ]);
  const extensionRequestAttr = derSequence([
    derOid(OID_EXTENSION_REQUEST),
    derSet([derSequence([sanExtDer])]),
  ]);
  const attributesDer = derTag(0xa0, extensionRequestAttr);

  const criDer = derSequence([
    derIntegerZero(),
    subjectDer,
    spkiDer,
    attributesDer,
  ]);

  const sigAlgDer = derSequence([derOid(OID_SHA256_WITH_RSA), derNull()]);
  const signer = crypto.createSign('sha256');
  signer.update(criDer);
  signer.end();
  const signature = signer.sign(keyPem);

  const csrDer = derSequence([criDer, sigAlgDer, derBitString(signature)]);
  return {
    keyPem,
    csrPem: formatPem('CERTIFICATE REQUEST', csrDer),
    csrDer,
  };
}

function resolveSslDir(options = {}) {
  if (options && typeof options.sslDir === 'string' && options.sslDir.trim()) {
    return path.resolve(options.sslDir.trim());
  }
  if (
    typeof process.env.AIRBRIDGE_SSL_DIR === 'string' &&
    process.env.AIRBRIDGE_SSL_DIR.trim()
  ) {
    return path.resolve(process.env.AIRBRIDGE_SSL_DIR.trim());
  }
  return path.join(os.homedir(), '.airbridge_ssl');
}

function isSymlinkSafe(targetPath) {
  try {
    const st = fs.lstatSync(targetPath);
    return !st.isSymbolicLink();
  } catch (err) {
    return Boolean(err && err.code === 'ENOENT');
  }
}

function isPathInsideDir(rootDir, candidatePath) {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedCandidate = path.resolve(candidatePath);
  return resolvedCandidate.startsWith(resolvedRoot + path.sep);
}

function writeFileAtomic(filePath, content, mode) {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const tmpPath = path.join(
    dir,
    `.${base}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`,
  );
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode });
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(tmpPath, mode);
      } catch {}
    }
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

function buildTrustedLanHostname(ip, hostId, baseDomain = DEFAULT_BASE_DOMAIN) {
  const ipLabel = encodeIpLabel(ip);
  if (!ipLabel || !isValidHostId(hostId)) return null;
  const normalizedBase = normalizeBaseDomain(baseDomain);
  return `${ipLabel}.${hostId}.${normalizedBase}`;
}

function buildTrustedLanUrl(
  ip,
  httpsPort,
  hostId,
  baseDomain = DEFAULT_BASE_DOMAIN,
) {
  const port = Number(httpsPort);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  const hostname = buildTrustedLanHostname(ip, hostId, baseDomain);
  if (!hostname) return null;
  return `https://${hostname}:${port}`;
}

function isValidAcmeServiceUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol === 'https:') return true;
    if (
      parsed.protocol === 'http:' &&
      (parsed.hostname === '127.0.0.1' ||
        parsed.hostname === 'localhost' ||
        parsed.hostname === '::1' ||
        parsed.hostname === '[::1]')
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function extractNormalizedPemChain(certPem) {
  if (typeof certPem !== 'string') return null;
  const BEGIN_MARKER = '-----BEGIN CERTIFICATE-----';
  const END_MARKER = '-----END CERTIFICATE-----';
  const normalized = [];
  let searchFrom = 0;
  while (searchFrom < certPem.length) {
    const startIdx = certPem.indexOf(BEGIN_MARKER, searchFrom);
    if (startIdx === -1) break;
    const endIdx = certPem.indexOf(END_MARKER, startIdx + BEGIN_MARKER.length);
    if (endIdx === -1) return null;
    if (normalized.length >= 5) return null;
    const block = certPem.slice(startIdx, endIdx + END_MARKER.length);
    const parsed = new crypto.X509Certificate(block);
    normalized.push(formatPem('CERTIFICATE', parsed.raw));
    searchFrom = endIdx + END_MARKER.length;
  }
  if (normalized.length === 0) return null;
  return normalized.join('');
}

function validateCertificateMatchesKeyAndDomain(
  certPem,
  keyPem,
  wildcardDomain,
  nowMs = Date.now(),
) {
  try {
    const normalizedCertPem = extractNormalizedPemChain(certPem);
    if (!normalizedCertPem) {
      return { ok: false, reason: 'invalid_cert' };
    }
    const cert = new crypto.X509Certificate(normalizedCertPem);
    const privateKey = crypto.createPrivateKey(keyPem);
    if (!cert.checkPrivateKey(privateKey)) {
      return { ok: false, reason: 'key_mismatch' };
    }
    const validToMs = Date.parse(cert.validTo);
    const validFromMs = Date.parse(cert.validFrom);
    if (!Number.isFinite(validToMs) || validToMs <= nowMs) {
      return { ok: false, reason: 'expired' };
    }
    if (Number.isFinite(validFromMs) && validFromMs > nowMs + 5 * 60 * 1000) {
      return { ok: false, reason: 'not_yet_valid' };
    }
    const testHost = `192-168-1-1.${wildcardDomain.slice(2)}`;
    if (!cert.checkHost(testHost)) {
      return { ok: false, reason: 'domain_mismatch' };
    }
    const needsRenewal = validToMs - nowMs < RENEWAL_LEAD_MS;
    return {
      ok: true,
      needsRenewal,
      normalizedCertPem,
      validTo: cert.validTo,
      validToMs,
      issuer: cert.issuer || null,
      fingerprint256: cert.fingerprint256 || null,
    };
  } catch {
    return { ok: false, reason: 'invalid_cert' };
  }
}

async function resolveWithTimeout(resolverFn, hostname, timeoutMs) {
  let timer = null;
  try {
    return await Promise.race([
      resolverFn(hostname),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const err = new Error('DNS resolution timed out');
          err.code = 'ETIMEDOUT';
          reject(err);
        }, timeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Creates a host-side ACME LAN TLS certificate manager that:
 * - Persists a random hostId and caches public-CA wildcard certs in sslDir
 * - Generates private keys and PKCS#10 CSRs locally (keys never leave host)
 * - Runs provisioning & renewal asynchronously so host startup is never blocked
 * - Detects offline networks and router DNS rebinding protection
 * - Provides an SNI callback for https.createServer to serve public-CA certs
 *   for `*.<host-id>.<baseDomain>` and self-signed certs for local IP/`.local`
 */
function createAcmeLanCertManager(options = {}) {
  const sslDir = resolveSslDir(options);
  const baseDomain = normalizeBaseDomain(
    options.baseDomain || process.env.AIRBRIDGE_LAN_DNS_DOMAIN,
  );
  const serviceUrl =
    typeof options.serviceUrl === 'string'
      ? options.serviceUrl.trim()
      : typeof process.env.AIRBRIDGE_ACME_SERVICE_URL === 'string'
        ? process.env.AIRBRIDGE_ACME_SERVICE_URL.trim()
        : '';
  const serviceToken =
    typeof options.serviceToken === 'string'
      ? options.serviceToken.trim()
      : typeof process.env.AIRBRIDGE_ACME_SERVICE_TOKEN === 'string'
        ? process.env.AIRBRIDGE_ACME_SERVICE_TOKEN.trim()
        : '';
  const disabled =
    options.enabled === false ||
    process.env.AIRBRIDGE_DISABLE_ACME === '1' ||
    !isValidAcmeServiceUrl(serviceUrl);
  const fetchImpl =
    typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch;
  const resolve4Impl =
    typeof options.resolve4 === 'function'
      ? options.resolve4
      : (host) => dns.promises.resolve4(host);
  const dnsTimeoutMs =
    Number.isInteger(options.dnsTimeoutMs) && options.dnsTimeoutMs > 0
      ? options.dnsTimeoutMs
      : DEFAULT_DNS_TIMEOUT_MS;
  const fetchTimeoutMs =
    Number.isInteger(options.fetchTimeoutMs) && options.fetchTimeoutMs > 0
      ? options.fetchTimeoutMs
      : DEFAULT_FETCH_TIMEOUT_MS;
  const now =
    typeof options.now === 'function' ? options.now : () => Date.now();
  const onStatusChange =
    typeof options.onStatusChange === 'function'
      ? options.onStatusChange
      : null;

  let hostId = null;
  let activeKeyPem = null;
  let activeCertPem = null;
  let activeSecureContext = null;
  let renewalTimer = null;
  let inFlightProvision = null;
  let lastPrimaryIp = null;

  let status = {
    status: disabled ? 'disabled' : 'idle',
    active: false,
    hostId: null,
    baseDomain,
    wildcardDomain: null,
    hostname: null,
    issuer: null,
    validTo: null,
    fingerprint256: null,
    dnsReachable: null,
    dnsRebindingBlocked: false,
    fallbackReason: disabled ? 'disabled' : null,
    lastAttemptAt: null,
    nextRenewalAt: null,
  };

  function emitStatusChange() {
    if (onStatusChange) {
      try {
        onStatusChange(getStatus());
      } catch {}
    }
  }

  function ensureHostId() {
    if (hostId && isValidHostId(hostId)) return hostId;
    if (!isSymlinkSafe(sslDir)) {
      throw new Error('Refused to use symlink in SSL directory');
    }
    fs.mkdirSync(sslDir, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(sslDir, 0o700);
      } catch {}
    }
    const idPath = path.join(sslDir, 'acme-host-id');
    if (!isPathInsideDir(sslDir, idPath) || !isSymlinkSafe(idPath)) {
      throw new Error('Refused to use symlink for ACME host ID');
    }
    try {
      const existing = fs.readFileSync(idPath, 'utf8').trim().toLowerCase();
      if (isValidHostId(existing)) {
        hostId = existing;
        return hostId;
      }
    } catch {}
    hostId = crypto.randomBytes(8).toString('hex');
    writeFileAtomic(idPath, `${hostId}\n`, 0o600);
    return hostId;
  }

  function getCertPaths() {
    const keyPath = path.join(sslDir, 'acme-key.pem');
    const certPath = path.join(sslDir, 'acme-cert.pem');
    const metaPath = path.join(sslDir, 'acme-meta.json');
    if (
      !isPathInsideDir(sslDir, keyPath) ||
      !isPathInsideDir(sslDir, certPath) ||
      !isPathInsideDir(sslDir, metaPath) ||
      !isSymlinkSafe(keyPath) ||
      !isSymlinkSafe(certPath) ||
      !isSymlinkSafe(metaPath)
    ) {
      throw new Error('Refused to use symlink in ACME certificate files');
    }
    return { keyPath, certPath, metaPath };
  }

  function activateCredentials(keyPem, certPem, validation, issuerOverride) {
    activeKeyPem = keyPem;
    activeCertPem = certPem;
    activeSecureContext = tls.createSecureContext({
      key: keyPem,
      cert: certPem,
    });
    const wildcardDomain = `*.${hostId}.${baseDomain}`;
    const validToMs = validation.validToMs || Date.parse(validation.validTo);
    const nextRenewalAt = Number.isFinite(validToMs)
      ? Math.max(now() + MIN_RENEWAL_INTERVAL_MS, validToMs - RENEWAL_LEAD_MS)
      : null;

    status = {
      ...status,
      status: status.dnsRebindingBlocked ? 'fallback' : 'active',
      active: !status.dnsRebindingBlocked,
      hostId,
      baseDomain,
      wildcardDomain,
      hostname: lastPrimaryIp
        ? buildTrustedLanHostname(lastPrimaryIp, hostId, baseDomain)
        : status.hostname,
      issuer: issuerOverride || validation.issuer || 'ACME Public CA',
      validTo: validation.validTo || null,
      fingerprint256: validation.fingerprint256 || null,
      fallbackReason: status.dnsRebindingBlocked
        ? 'dns_rebinding_blocked'
        : null,
      nextRenewalAt,
    };
  }

  function loadCachedCert() {
    if (disabled) return { loaded: false, needsRenewal: false };
    try {
      const id = ensureHostId();
      const wildcardDomain = `*.${id}.${baseDomain}`;
      status.hostId = id;
      status.wildcardDomain = wildcardDomain;

      const { keyPath, certPath, metaPath } = getCertPaths();
      if (!fs.existsSync(keyPath) || !fs.existsSync(certPath)) {
        return { loaded: false, needsRenewal: true };
      }
      if (process.platform !== 'win32') {
        try {
          fs.chmodSync(keyPath, 0o600);
        } catch {}
      }
      const keyPem = fs.readFileSync(keyPath, 'utf8');
      const certPem = fs.readFileSync(certPath, 'utf8');
      let meta = null;
      try {
        meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      } catch {}

      const validation = validateCertificateMatchesKeyAndDomain(
        certPem,
        keyPem,
        wildcardDomain,
        now(),
      );
      if (!validation.ok) {
        return { loaded: false, needsRenewal: true };
      }
      activateCredentials(keyPem, certPem, validation, meta?.issuer);
      return { loaded: true, needsRenewal: validation.needsRenewal };
    } catch {
      return { loaded: false, needsRenewal: true };
    }
  }

  async function verifyDnsResolution(primaryIp) {
    if (!isPrivateLanIpv4(primaryIp)) {
      return {
        reachable: false,
        rebindingBlocked: false,
        reason: 'non_private_ip',
      };
    }
    const id = ensureHostId();
    const hostname = buildTrustedLanHostname(primaryIp, id, baseDomain);
    if (!hostname) {
      return {
        reachable: false,
        rebindingBlocked: false,
        reason: 'non_private_ip',
      };
    }
    try {
      const addresses = await resolveWithTimeout(
        resolve4Impl,
        hostname,
        dnsTimeoutMs,
      );
      if (Array.isArray(addresses) && addresses.includes(primaryIp)) {
        return { reachable: true, rebindingBlocked: false, reason: null };
      }
      // DNS responded, but stripped or rewrote the private RFC-1918 IP (typical DNS rebinding protection)
      return {
        reachable: false,
        rebindingBlocked: true,
        reason: 'dns_rebinding_blocked',
      };
    } catch (err) {
      const code = err && typeof err.code === 'string' ? err.code : '';
      // ENODATA / ENOTFOUND / EREFUSED on a valid hostname often indicates router DNS rebinding filter
      if (code === 'ENODATA' || code === 'EREFUSED') {
        return {
          reachable: false,
          rebindingBlocked: true,
          reason: 'dns_rebinding_blocked',
        };
      }
      return {
        reachable: false,
        rebindingBlocked: false,
        reason: 'offline',
      };
    }
  }

  async function requestNewCertificate() {
    const id = ensureHostId();
    const wildcardDomain = `*.${id}.${baseDomain}`;
    const { keyPem, csrPem } = generateCsrInProcess(wildcardDomain);

    const endpoint = `${serviceUrl.replace(/\/+$/, '')}/v1/certificates/issue`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), fetchTimeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    let response;
    try {
      response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(serviceToken ? { Authorization: `Bearer ${serviceToken}` } : {}),
        },
        body: JSON.stringify({
          hostId: id,
          csrPem,
          domain: wildcardDomain,
        }),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }

    if (!response || !response.ok) {
      const err = new Error(
        `ACME issuance service responded with HTTP ${response ? response.status : 'unknown'}`,
      );
      err.code =
        response?.status === 429 ? 'ACME_RATE_LIMITED' : 'ACME_HTTP_ERROR';
      throw err;
    }

    const payload = await response.json();
    if (!payload || typeof payload.certPem !== 'string') {
      const err = new Error('ACME issuance service returned invalid payload');
      err.code = 'ACME_INVALID_RESPONSE';
      throw err;
    }

    const validation = validateCertificateMatchesKeyAndDomain(
      payload.certPem,
      keyPem,
      wildcardDomain,
      now(),
    );
    if (!validation.ok) {
      const err = new Error(
        `Issued certificate failed validation (${validation.reason})`,
      );
      err.code = 'ACME_CERT_VALIDATION_FAILED';
      throw err;
    }

    const { keyPath, certPath, metaPath } = getCertPaths();
    const verifiedIssuer = validation.issuer || 'ACME Public CA';
    writeFileAtomic(keyPath, keyPem, 0o600);
    writeFileAtomic(certPath, validation.normalizedCertPem, 0o644);
    writeFileAtomic(
      metaPath,
      JSON.stringify({
        hostId: id,
        baseDomain,
        wildcardDomain,
        issuer: verifiedIssuer,
        validTo: validation.validTo,
        fingerprint256: validation.fingerprint256,
        issuedAt: new Date(now()).toISOString(),
      }),
      0o600,
    );

    activateCredentials(
      keyPem,
      validation.normalizedCertPem,
      validation,
      verifiedIssuer,
    );
    return true;
  }

  function scheduleRenewal(primaryIp) {
    if (renewalTimer) {
      clearTimeout(renewalTimer);
      renewalTimer = null;
    }
    if (disabled || !status.nextRenewalAt) return;
    const delayMs = Math.min(
      MAX_RENEWAL_TIMEOUT_MS,
      Math.max(MIN_RENEWAL_INTERVAL_MS, status.nextRenewalAt - now()),
    );
    renewalTimer = setTimeout(() => {
      renewalTimer = null;
      void provisionInBackground(primaryIp);
    }, delayMs);
    if (typeof renewalTimer.unref === 'function') {
      renewalTimer.unref();
    }
  }

  async function provisionInBackground(primaryIp) {
    if (disabled) {
      return getStatus();
    }
    if (inFlightProvision) {
      return inFlightProvision;
    }
    lastPrimaryIp = primaryIp || lastPrimaryIp;

    const run = (async () => {
      try {
        const id = ensureHostId();
        const wildcardDomain = `*.${id}.${baseDomain}`;
        const hostname = lastPrimaryIp
          ? buildTrustedLanHostname(lastPrimaryIp, id, baseDomain)
          : null;

        status = {
          ...status,
          hostId: id,
          wildcardDomain,
          hostname,
          lastAttemptAt: now(),
          status: activeSecureContext ? status.status : 'provisioning',
        };
        emitStatusChange();

        if (!lastPrimaryIp || !isPrivateLanIpv4(lastPrimaryIp)) {
          status = {
            ...status,
            status: 'fallback',
            active: false,
            dnsReachable: false,
            dnsRebindingBlocked: false,
            fallbackReason: 'non_private_ip',
          };
          emitStatusChange();
          return getStatus();
        }

        const cached = activeSecureContext
          ? {
              loaded: true,
              needsRenewal:
                !status.nextRenewalAt || status.nextRenewalAt <= now(),
            }
          : loadCachedCert();

        if (!cached.loaded || cached.needsRenewal) {
          try {
            await requestNewCertificate();
          } catch (err) {
            if (!activeSecureContext) {
              status = {
                ...status,
                status: 'fallback',
                active: false,
                fallbackReason:
                  err && err.code === 'ACME_RATE_LIMITED'
                    ? 'acme_rate_limited'
                    : 'acme_unreachable',
              };
              emitStatusChange();
              return getStatus();
            }
          }
        }

        const dnsCheck = await verifyDnsResolution(lastPrimaryIp);
        if (!dnsCheck.reachable) {
          status = {
            ...status,
            status: 'fallback',
            active: false,
            dnsReachable: false,
            dnsRebindingBlocked: dnsCheck.rebindingBlocked,
            fallbackReason: dnsCheck.reason,
          };
          emitStatusChange();
          scheduleRenewal(lastPrimaryIp);
          return getStatus();
        }

        status = {
          ...status,
          status: activeSecureContext ? 'active' : 'fallback',
          active: Boolean(activeSecureContext),
          hostname,
          dnsReachable: true,
          dnsRebindingBlocked: false,
          fallbackReason: activeSecureContext ? null : 'acme_unreachable',
        };
        emitStatusChange();
        scheduleRenewal(lastPrimaryIp);
        return getStatus();
      } catch {
        status = {
          ...status,
          status: activeSecureContext ? 'active' : 'error',
          active: Boolean(activeSecureContext),
          fallbackReason: activeSecureContext ? null : 'acme_error',
        };
        emitStatusChange();
        return getStatus();
      } finally {
        if (inFlightProvision === run) {
          inFlightProvision = null;
        }
      }
    })();

    inFlightProvision = run;
    return run;
  }

  function createSniCallback(fallbackCreds) {
    const fallbackCtx =
      fallbackCreds && fallbackCreds.key && fallbackCreds.cert
        ? tls.createSecureContext({
            key: fallbackCreds.key,
            cert: fallbackCreds.cert,
          })
        : null;

    return function sniCallback(servername, cb) {
      const host = String(servername || '')
        .trim()
        .toLowerCase();
      if (
        activeSecureContext &&
        hostId &&
        host.endsWith(`.${hostId}.${baseDomain}`)
      ) {
        cb(null, activeSecureContext);
        return;
      }
      cb(null, fallbackCtx);
    };
  }

  function getStatus(primaryIpOverride) {
    const effectiveIp = primaryIpOverride || lastPrimaryIp;
    const hostname =
      effectiveIp && hostId
        ? buildTrustedLanHostname(effectiveIp, hostId, baseDomain)
        : status.hostname;
    return {
      ...status,
      hostname,
      hasCertificate: Boolean(
        activeSecureContext && activeCertPem && activeKeyPem,
      ),
    };
  }

  function getTrustedUrlForIp(ip, httpsPort) {
    if (!status.active || !hostId) return null;
    return buildTrustedLanUrl(ip, httpsPort, hostId, baseDomain);
  }

  function getDomainSuffix() {
    if (!hostId) return null;
    return `.${hostId}.${baseDomain}`;
  }

  function stop() {
    if (renewalTimer) {
      clearTimeout(renewalTimer);
      renewalTimer = null;
    }
  }

  // Attempt synchronous cache load on construction (non-blocking, zero network I/O)
  if (!disabled) {
    loadCachedCert();
  }

  return {
    isEnabled: () => !disabled,
    getHostId: () => hostId,
    getDomainSuffix,
    getStatus,
    getTrustedUrlForIp,
    loadCachedCert,
    provisionInBackground,
    verifyDnsResolution,
    createSniCallback,
    stop,
  };
}

module.exports = {
  RENEWAL_LEAD_MS,
  generateCsrInProcess,
  buildTrustedLanHostname,
  buildTrustedLanUrl,
  isValidAcmeServiceUrl,
  validateCertificateMatchesKeyAndDomain,
  createAcmeLanCertManager,
};
