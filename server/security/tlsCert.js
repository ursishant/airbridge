const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { sanitizeMdnsLabel, isValidDnsName } = require('../lib/mdnsResponder');

const TLS_GENERATOR_NAME = 'node-crypto';
const DEFAULT_VALIDITY_DAYS = 825;
const OID_SHA256_WITH_RSA = '1.2.840.113549.1.1.11';
const OID_COMMON_NAME = '2.5.4.3';
const OID_BASIC_CONSTRAINTS = '2.5.29.19';
const OID_KEY_USAGE = '2.5.29.15';
const OID_EXT_KEY_USAGE = '2.5.29.37';
const OID_SERVER_AUTH = '1.3.6.1.5.5.7.3.1';
const OID_SUBJECT_ALT_NAME = '2.5.29.17';

let cachedCertInfo = null;
let lastTlsStatus = {
  status: 'uninitialized',
  errorCode: null,
  errorMessage: null,
  generator: TLS_GENERATOR_NAME,
};

function setTlsStatus(status, errorCode = null, errorMessage = null) {
  lastTlsStatus = {
    status,
    errorCode,
    errorMessage,
    generator: TLS_GENERATOR_NAME,
  };
}

function getLocalTlsStatus() {
  return { ...lastTlsStatus };
}

function encodeDerLength(len) {
  if (len < 0x80) {
    return Buffer.from([len]);
  }
  const bytes = [];
  let remaining = len;
  while (remaining > 0) {
    bytes.unshift(remaining & 0xff);
    remaining >>>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function encodeDerTag(tag, contentBuf) {
  const lenBuf = encodeDerLength(contentBuf.length);
  return Buffer.concat([Buffer.from([tag]), lenBuf, contentBuf]);
}

function encodeDerSequence(items) {
  return encodeDerTag(0x30, Buffer.concat(items));
}

function encodeDerSet(items) {
  return encodeDerTag(0x31, Buffer.concat(items));
}

function encodeDerInteger(value) {
  let bytes;
  if (typeof value === 'number') {
    if (value === 0) {
      bytes = Buffer.from([0x00]);
    } else {
      const arr = [];
      let n = value;
      while (n > 0) {
        arr.unshift(n & 0xff);
        n = Math.floor(n / 256);
      }
      bytes = Buffer.from(arr);
    }
  } else {
    bytes = Buffer.from(value);
  }
  let start = 0;
  while (start < bytes.length - 1 && bytes[start] === 0x00) {
    start += 1;
  }
  bytes = bytes.subarray(start);
  if (bytes[0] & 0x80) {
    bytes = Buffer.concat([Buffer.from([0x00]), bytes]);
  }
  return encodeDerTag(0x02, bytes);
}

function encodeDerOid(oid) {
  const parts = oid.split('.').map((part) => Number(part));
  const out = [40 * parts[0] + parts[1]];
  for (let i = 2; i < parts.length; i += 1) {
    let val = parts[i];
    const encoded = [val & 0x7f];
    val = Math.floor(val / 128);
    while (val > 0) {
      encoded.unshift((val & 0x7f) | 0x80);
      val = Math.floor(val / 128);
    }
    out.push(...encoded);
  }
  return encodeDerTag(0x06, Buffer.from(out));
}

function encodeDerNull() {
  return Buffer.from([0x05, 0x00]);
}

function encodeDerBoolean(val) {
  return Buffer.from([0x01, 0x01, val ? 0xff : 0x00]);
}

function encodeDerOctetString(buf) {
  return encodeDerTag(0x04, buf);
}

function encodeDerBitString(buf, unusedBits = 0) {
  return encodeDerTag(0x03, Buffer.concat([Buffer.from([unusedBits]), buf]));
}

function encodeDerUtf8String(str) {
  return encodeDerTag(0x0c, Buffer.from(str, 'utf8'));
}

function encodeDerTime(date) {
  const year = date.getUTCFullYear();
  const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(date.getUTCDate()).padStart(2, '0');
  const hh = String(date.getUTCHours()).padStart(2, '0');
  const mi = String(date.getUTCMinutes()).padStart(2, '0');
  const ss = String(date.getUTCSeconds()).padStart(2, '0');
  if (year >= 1950 && year <= 2049) {
    const yy = String(year % 100).padStart(2, '0');
    return encodeDerTag(
      0x17,
      Buffer.from(`${yy}${mm}${dd}${hh}${mi}${ss}Z`, 'ascii'),
    );
  }
  const yyyy = String(year).padStart(4, '0');
  return encodeDerTag(
    0x18,
    Buffer.from(`${yyyy}${mm}${dd}${hh}${mi}${ss}Z`, 'ascii'),
  );
}

function encodeDerExtension(oid, valueDer, critical = false) {
  const fields = [encodeDerOid(oid)];
  if (critical) {
    fields.push(encodeDerBoolean(true));
  }
  fields.push(encodeDerOctetString(valueDer));
  return encodeDerSequence(fields);
}

function encodeSanExtensionValue(sanList) {
  const entries = [];
  for (const rawEntry of sanList) {
    if (typeof rawEntry !== 'string') continue;
    if (rawEntry.startsWith('DNS:')) {
      const dnsName = rawEntry.slice(4);
      if (dnsName) {
        entries.push(encodeDerTag(0x82, Buffer.from(dnsName, 'ascii')));
      }
    } else if (rawEntry.startsWith('IP:')) {
      const ipStr = rawEntry.slice(3);
      const octets = ipStr.split('.').map((part) => Number(part));
      if (
        octets.length === 4 &&
        octets.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)
      ) {
        entries.push(encodeDerTag(0x87, Buffer.from(octets)));
      }
    }
  }
  return encodeDerSequence(entries);
}

function derToPem(derBuf, label) {
  const b64 = derBuf.toString('base64');
  const lines = [];
  for (let i = 0; i < b64.length; i += 64) {
    lines.push(b64.slice(i, i + 64));
  }
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

function generateSelfSignedCertPair(sanList, options = {}) {
  const validityDays =
    Number.isFinite(options.validityDays) && options.validityDays > 0
      ? options.validityDays
      : DEFAULT_VALIDITY_DAYS;

  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicExponent: 0x10001,
  });

  const serialBytes = crypto.randomBytes(16);
  serialBytes[0] &= 0x7f;
  if (serialBytes.every((b) => b === 0)) {
    serialBytes[serialBytes.length - 1] = 0x01;
  }

  const algId = encodeDerSequence([
    encodeDerOid(OID_SHA256_WITH_RSA),
    encodeDerNull(),
  ]);

  const subjectName = encodeDerSequence([
    encodeDerSet([
      encodeDerSequence([
        encodeDerOid(OID_COMMON_NAME),
        encodeDerUtf8String('AirBridge Local'),
      ]),
    ]),
  ]);

  const nowMs = Date.now();
  const notBefore = new Date(nowMs);
  const notAfter = new Date(nowMs + validityDays * 24 * 60 * 60 * 1000);
  const validity = encodeDerSequence([
    encodeDerTime(notBefore),
    encodeDerTime(notAfter),
  ]);

  const spkiDer = publicKey.export({ type: 'spki', format: 'der' });

  // Basic Constraints: cA = FALSE (default omitted in DER)
  const basicConstraintsExt = encodeDerExtension(
    OID_BASIC_CONSTRAINTS,
    encodeDerSequence([]),
    true,
  );
  // Key Usage: digitalSignature (bit 0) + keyEncipherment (bit 2) => 0xA0, 5 unused bits
  const keyUsageExt = encodeDerExtension(
    OID_KEY_USAGE,
    encodeDerBitString(Buffer.from([0xa0]), 5),
    true,
  );
  // Extended Key Usage: serverAuth (1.3.6.1.5.5.7.3.1)
  const extKeyUsageExt = encodeDerExtension(
    OID_EXT_KEY_USAGE,
    encodeDerSequence([encodeDerOid(OID_SERVER_AUTH)]),
    false,
  );
  // Subject Alternative Name
  const sanExt = encodeDerExtension(
    OID_SUBJECT_ALT_NAME,
    encodeSanExtensionValue(sanList),
    false,
  );

  const extensions = encodeDerTag(
    0xa3,
    encodeDerSequence([
      basicConstraintsExt,
      keyUsageExt,
      extKeyUsageExt,
      sanExt,
    ]),
  );

  const version = encodeDerTag(0xa0, encodeDerInteger(2)); // X.509 v3
  const tbsCert = encodeDerSequence([
    version,
    encodeDerInteger(serialBytes),
    algId,
    subjectName,
    validity,
    subjectName,
    spkiDer,
    extensions,
  ]);

  const signature = crypto.sign('sha256', tbsCert, privateKey);
  const certDer = encodeDerSequence([
    tbsCert,
    algId,
    encodeDerBitString(signature, 0),
  ]);

  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const certPem = derToPem(certDer, 'CERTIFICATE');

  return {
    keyBuf: Buffer.from(keyPem, 'utf8'),
    certBuf: Buffer.from(certPem, 'utf8'),
  };
}

function isSymlinkSafe(targetPath) {
  try {
    const st = fs.lstatSync(targetPath);
    return !st.isSymbolicLink();
  } catch (err) {
    return Boolean(err && err.code === 'ENOENT');
  }
}

function extractCertMetadata(certBuf) {
  if (!certBuf) return null;
  try {
    const cert = new crypto.X509Certificate(certBuf);
    const validToMs = Date.parse(cert.validTo);
    const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;
    const isExpiringSoon =
      Number.isFinite(validToMs) && validToMs - Date.now() < thirtyDaysMs;
    return {
      fingerprint256: cert.fingerprint256 || null,
      validTo: cert.validTo || null,
      isExpiringSoon,
      certPem: certBuf.toString('utf8'),
    };
  } catch {
    return null;
  }
}

/**
 * Builds the deduplicated X.509 subjectAltName list including IPv4 addresses,
 * localhost, sanitized `<hostname>.local`, and valid raw OS hostname entries.
 */
function buildCertSanList(ips, rawHostname = os.hostname()) {
  const safeIps = Array.isArray(ips)
    ? ips.filter(
        (addr) =>
          typeof addr === 'string' && /^\d{1,3}(?:\.\d{1,3}){3}$/.test(addr),
      )
    : [];
  const rawOsHost = String(rawHostname || '')
    .trim()
    .toLowerCase();
  const sanitizedLabel = sanitizeMdnsLabel(rawOsHost);
  const localDnsName = `${sanitizedLabel}.local`;

  const sanList = [
    'IP:127.0.0.1',
    'DNS:localhost',
    `DNS:${localDnsName}`,
    `DNS:${sanitizedLabel}`,
  ];
  if (isValidDnsName(rawOsHost)) {
    sanList.push(`DNS:${rawOsHost.replace(/\.$/, '')}`);
  }
  for (const ip of safeIps) {
    sanList.push(`IP:${ip}`);
  }
  return Array.from(new Set(sanList));
}

function writeFileAtomically(filePath, content, options = {}) {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const tmpPath = path.join(dir, `.${base}.${process.pid}.${Date.now()}.tmp`);
  try {
    fs.writeFileSync(tmpPath, content, options);
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

/**
 * Creates or loads a local self-signed X.509 certificate for HTTPS pairing & PWA/Share Target support.
 */
function ensureSelfSignedCert(ips, options = {}) {
  try {
    const sslDir = options.sslDir || path.join(os.homedir(), '.airbridge_ssl');
    if (!isSymlinkSafe(sslDir)) {
      cachedCertInfo = null;
      setTlsStatus(
        'error',
        'TLS_SYMLINK_REJECTED',
        'Refusing to use symlinked TLS directory',
      );
      return null;
    }

    fs.mkdirSync(sslDir, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(sslDir, 0o700);
      } catch {}
    }
    const keyPath = path.join(sslDir, 'key.pem');
    const certPath = path.join(sslDir, 'cert.pem');
    const metaPath = path.join(sslDir, 'ips.txt');
    if (
      !isSymlinkSafe(keyPath) ||
      !isSymlinkSafe(certPath) ||
      !isSymlinkSafe(metaPath)
    ) {
      cachedCertInfo = null;
      setTlsStatus(
        'error',
        'TLS_SYMLINK_REJECTED',
        'Refusing to use symlinked TLS certificate or metadata file',
      );
      return null;
    }

    const sanList = buildCertSanList(
      ips,
      options.hostname !== undefined ? options.hostname : os.hostname(),
    );
    const sanStr = sanList.join(',');
    let prevSan = '';
    try {
      prevSan = fs.readFileSync(metaPath, 'utf8').trim();
    } catch {}
    let keyBuf = null;
    let certBuf = null;
    let certMeta = null;
    if (prevSan === sanStr) {
      try {
        if (process.platform !== 'win32') {
          try {
            fs.chmodSync(keyPath, 0o600);
          } catch {}
        }
        keyBuf = fs.readFileSync(keyPath);
        certBuf = fs.readFileSync(certPath);
        certMeta = extractCertMetadata(certBuf);
        if (!certMeta || certMeta.isExpiringSoon) {
          keyBuf = null;
          certBuf = null;
          certMeta = null;
        }
      } catch {
        keyBuf = null;
        certBuf = null;
        certMeta = null;
      }
    }
    if (!keyBuf || !certBuf) {
      const generated = generateSelfSignedCertPair(sanList, {
        validityDays: options.validityDays,
      });
      writeFileAtomically(keyPath, generated.keyBuf, { mode: 0o600 });
      if (process.platform !== 'win32') {
        try {
          fs.chmodSync(keyPath, 0o600);
        } catch {}
      }
      writeFileAtomically(certPath, generated.certBuf, { mode: 0o644 });
      writeFileAtomically(metaPath, sanStr, {
        encoding: 'utf8',
        mode: 0o600,
      });
      keyBuf = fs.readFileSync(keyPath);
      certBuf = fs.readFileSync(certPath);
      certMeta = extractCertMetadata(certBuf);
    }

    if (!certMeta) {
      cachedCertInfo = null;
      setTlsStatus(
        'error',
        'TLS_CERT_INVALID',
        'Generated TLS certificate failed validation',
      );
      return null;
    }

    cachedCertInfo = {
      fingerprint256: certMeta.fingerprint256,
      validTo: certMeta.validTo,
      certPem: certMeta.certPem,
    };
    setTlsStatus('ready', null, null);

    return {
      key: keyBuf,
      cert: certBuf,
      fingerprint256: cachedCertInfo.fingerprint256 || null,
    };
  } catch (err) {
    cachedCertInfo = null;
    const errorCode =
      err && typeof err.code === 'string' && err.code
        ? err.code
        : 'TLS_CERT_ERROR';
    const errorMessage =
      err && typeof err.message === 'string' && err.message
        ? err.message
        : 'Failed to initialize local TLS certificate';
    setTlsStatus('error', errorCode, errorMessage);
    return null;
  }
}

/**
 * Returns public certificate metadata (SHA-256 fingerprint + PEM public cert, never key.pem).
 */
function getLocalCertInfo() {
  if (cachedCertInfo) return { ...cachedCertInfo };
  try {
    const sslDir = path.join(os.homedir(), '.airbridge_ssl');
    const certPath = path.join(sslDir, 'cert.pem');
    if (!isSymlinkSafe(sslDir) || !isSymlinkSafe(certPath)) return null;
    const certBuf = fs.readFileSync(certPath);
    const meta = extractCertMetadata(certBuf);
    if (!meta) return null;
    return {
      fingerprint256: meta.fingerprint256,
      validTo: meta.validTo,
      certPem: meta.certPem,
    };
  } catch {
    return null;
  }
}

module.exports = {
  buildCertSanList,
  ensureSelfSignedCert,
  getLocalCertInfo,
  getLocalTlsStatus,
};
