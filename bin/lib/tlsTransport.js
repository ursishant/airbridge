'use strict';

const crypto = require('node:crypto');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const tls = require('node:tls');
const { Readable } = require('node:stream');

const TLS_UNTRUSTED_CODE = 'AIRBRIDGE_TLS_UNTRUSTED';
const TLS_FINGERPRINT_MISMATCH_CODE = 'AIRBRIDGE_TLS_FINGERPRINT_MISMATCH';

const SHA256_HEX_RE = /^[0-9A-F]{64}$/;
const TLS_ERROR_CODES = new Set([
  TLS_UNTRUSTED_CODE,
  TLS_FINGERPRINT_MISMATCH_CODE,
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'CERT_UNTRUSTED',
  'CERT_REJECTED',
  'CERT_REVOKED',
  'HOSTNAME_MISMATCH',
]);

/**
 * Normalizes a SHA-256 certificate fingerprint into canonical uppercase
 * colon-separated format (AA:BB:CC:...), matching Node X509Certificate.fingerprint256.
 * Returns null if the input is empty or not a valid 32-byte SHA-256 hex digest.
 */
function normalizeTlsFingerprint(raw) {
  if (typeof raw !== 'string') return null;
  let cleaned = raw.trim();
  if (!cleaned) return null;
  if (/^sha-?256:/i.test(cleaned)) {
    cleaned = cleaned.replace(/^sha-?256:/i, '').trim();
  }
  const hex = cleaned.replace(/[:\s-]+/g, '').toUpperCase();
  if (!SHA256_HEX_RE.test(hex)) {
    return null;
  }
  const pairs = [];
  for (let i = 0; i < 64; i += 2) {
    pairs.push(hex.slice(i, i + 2));
  }
  return pairs.join(':');
}

function parseTlsFingerprint(raw, flagName = '--fingerprint') {
  const normalized = normalizeTlsFingerprint(raw);
  if (!normalized) {
    throw new Error(
      `Invalid SHA-256 certificate fingerprint for ${flagName}: expected 64 hex characters (with or without colons).`,
    );
  }
  return normalized;
}

function formatShortFingerprint(fingerprint) {
  const normalized = normalizeTlsFingerprint(fingerprint);
  if (!normalized) return null;
  // AA:BB:CC:DD...EE:FF
  return `${normalized.slice(0, 11)}...${normalized.slice(-5)}`;
}

function fingerprintsEqual(expected, observed) {
  const normExpected = normalizeTlsFingerprint(expected);
  const normObserved = normalizeTlsFingerprint(observed);
  if (!normExpected || !normObserved) return false;
  const bufA = Buffer.from(normExpected.replace(/:/g, ''), 'hex');
  const bufB = Buffer.from(normObserved.replace(/:/g, ''), 'hex');
  if (bufA.length !== 32 || bufB.length !== 32) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function extractPeerCertificateFingerprint(cert) {
  if (!cert || typeof cert !== 'object') return null;
  if (typeof cert.fingerprint256 === 'string') {
    const normalized = normalizeTlsFingerprint(cert.fingerprint256);
    if (normalized) return normalized;
  }
  if (Buffer.isBuffer(cert.raw) && cert.raw.length > 0) {
    const hex = crypto.createHash('sha256').update(cert.raw).digest('hex');
    return normalizeTlsFingerprint(hex);
  }
  return null;
}

function createFingerprintMismatchError(
  expectedFingerprint,
  observedFingerprint,
) {
  const expected =
    normalizeTlsFingerprint(expectedFingerprint) ||
    String(expectedFingerprint || '');
  const observed = normalizeTlsFingerprint(observedFingerprint) || 'unknown';
  const err = new Error(
    `TLS certificate fingerprint mismatch! Expected ${expected}, but server presented ${observed}.`,
  );
  err.code = TLS_FINGERPRINT_MISMATCH_CODE;
  err.tlsStatus = 'tls_fingerprint_mismatch';
  err.expectedFingerprint = expected;
  err.observedFingerprint = observed === 'unknown' ? null : observed;
  return err;
}

function createTlsUntrustedError(observedFingerprint, causeError = null) {
  const observed = normalizeTlsFingerprint(observedFingerprint);
  const causeCode =
    causeError && typeof causeError.code === 'string' ? causeError.code : null;
  const detail = observed
    ? `Server SHA-256 fingerprint: ${observed}`
    : causeCode
      ? `TLS error: ${causeCode}`
      : 'Server presented an untrusted TLS certificate';
  const err = new Error(`TLS certificate is not trusted. ${detail}`);
  err.code = TLS_UNTRUSTED_CODE;
  err.tlsStatus = 'tls_untrusted';
  err.observedFingerprint = observed;
  err.causeCode = causeCode;
  if (causeError) {
    err.cause = causeError;
  }
  return err;
}

function isTlsVerificationError(err) {
  if (!err || typeof err !== 'object') return false;
  if (
    err.code &&
    typeof err.code === 'string' &&
    TLS_ERROR_CODES.has(err.code)
  ) {
    return true;
  }
  if (
    err.tlsStatus === 'tls_untrusted' ||
    err.tlsStatus === 'tls_fingerprint_mismatch'
  ) {
    return true;
  }
  const msg = typeof err.message === 'string' ? err.message : '';
  return (
    /self[- ]signed certificate/i.test(msg) ||
    /unable to verify the first certificate/i.test(msg) ||
    /certificate has expired/i.test(msg) ||
    /altnames/i.test(msg)
  );
}

function classifyTlsError(err) {
  if (!err || typeof err !== 'object') {
    return null;
  }
  if (
    err.code === TLS_FINGERPRINT_MISMATCH_CODE ||
    err.tlsStatus === 'tls_fingerprint_mismatch'
  ) {
    return {
      status: 'tls_fingerprint_mismatch',
      expectedFingerprint: err.expectedFingerprint || null,
      observedFingerprint: err.observedFingerprint || null,
      code: err.code || TLS_FINGERPRINT_MISMATCH_CODE,
    };
  }
  if (
    err.code === TLS_UNTRUSTED_CODE ||
    err.tlsStatus === 'tls_untrusted' ||
    isTlsVerificationError(err)
  ) {
    return {
      status: 'tls_untrusted',
      expectedFingerprint: null,
      observedFingerprint: err.observedFingerprint || null,
      code: err.causeCode || err.code || TLS_UNTRUSTED_CODE,
    };
  }
  return null;
}

function formatTlsErrorMessage(tlsInfo, context = {}) {
  const { baseUrl = '', hostAlias = null } = context;
  const targetDesc = hostAlias
    ? `saved host "${hostAlias}" (${baseUrl})`
    : baseUrl || 'HTTPS server';

  if (tlsInfo.status === 'tls_fingerprint_mismatch') {
    const lines = [
      `TLS certificate fingerprint mismatch for ${targetDesc}.`,
      'The server certificate changed (regenerated certificate or potential man-in-the-middle attack). Connection aborted before sending any data.',
    ];
    if (tlsInfo.expectedFingerprint) {
      lines.push(`  Expected SHA-256: ${tlsInfo.expectedFingerprint}`);
    }
    if (tlsInfo.observedFingerprint) {
      lines.push(`  Observed SHA-256: ${tlsInfo.observedFingerprint}`);
    }
    if (hostAlias && tlsInfo.observedFingerprint && baseUrl) {
      lines.push(
        `Verify the certificate on the host, then re-pin with: airbridge hosts add ${hostAlias} --url ${baseUrl} --fingerprint ${tlsInfo.observedFingerprint}`,
      );
    } else if (tlsInfo.observedFingerprint) {
      lines.push(
        `Verify the certificate on the host, then re-run with: --fingerprint ${tlsInfo.observedFingerprint}`,
      );
    }
    return lines.join('\n');
  }

  const lines = [
    `TLS certificate for ${targetDesc} is not trusted (self-signed or unknown CA).`,
  ];
  if (tlsInfo.observedFingerprint) {
    lines.push(`  Server SHA-256: ${tlsInfo.observedFingerprint}`);
    lines.push(
      `To trust this certificate, re-run with: --fingerprint ${tlsInfo.observedFingerprint}`,
    );
    lines.push(
      'Or use --tofu / --remember on an interactive terminal to inspect and pin it, or --insecure for a one-off command.',
    );
  } else {
    lines.push(
      'Pass --fingerprint <sha256> to pin the server certificate, --tofu on an interactive terminal, or --insecure for a one-off command.',
    );
  }
  return lines.join('\n');
}

function resolveSniServername(hostname) {
  if (!hostname || typeof hostname !== 'string') return undefined;
  const stripped = hostname.replace(/^\[|\]$/g, '');
  return net.isIP(stripped) ? undefined : stripped;
}

/**
 * Performs a TLS-only handshake (no HTTP bytes sent) to inspect the peer's
 * X.509 SHA-256 fingerprint. Callers may set `options.verifyCertificate = true`
 * to require system CA validation; by default, untrusted/self-signed leaf
 * certificates are inspected without transmitting any application data.
 */
function inspectTlsFingerprint(baseUrl, timeoutMs = 1500, options = {}) {
  return new Promise((resolve) => {
    let urlObj;
    try {
      urlObj = new URL(baseUrl);
    } catch {
      resolve(null);
      return;
    }
    if (urlObj.protocol !== 'https:') {
      resolve(null);
      return;
    }

    const host = urlObj.hostname.replace(/^\[|\]$/g, '');
    const port = Number(urlObj.port) || 443;
    const servername = resolveSniServername(host);
    const rejectUnauthorized = Boolean(options && options.verifyCertificate);
    let settled = false;
    let socket = null;

    const finish = (fp) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (socket && !socket.destroyed) {
        try {
          socket.destroy();
        } catch {}
      }
      resolve(fp);
    };

    const timer = setTimeout(
      () => {
        finish(null);
      },
      Math.max(100, Number(timeoutMs) || 1500),
    );
    timer.unref?.();

    try {
      socket = tls.connect({
        host,
        port,
        servername,
        rejectUnauthorized,
      });
    } catch {
      finish(null);
      return;
    }

    socket.once('secureConnect', () => {
      try {
        const peerCert = socket.getPeerCertificate(false);
        finish(extractPeerCertificateFingerprint(peerCert));
      } catch {
        finish(null);
      }
    });

    socket.once('error', () => {
      finish(null);
    });
  });
}

/**
 * Creates a per-request/per-invocation https.Agent that verifies SHA-256
 * certificate fingerprints BEFORE handing the socket back to Node's HTTP/WS
 * client, guaranteeing zero HTTP/PIN/payload bytes are sent on mismatch.
 */
function createTlsAgent(tlsOptions = {}) {
  const expectedFingerprint = tlsOptions.tlsFingerprint
    ? normalizeTlsFingerprint(tlsOptions.tlsFingerprint)
    : null;
  const insecure = Boolean(tlsOptions.insecure);
  const onObservedFingerprint =
    typeof tlsOptions.onObservedFingerprint === 'function'
      ? tlsOptions.onObservedFingerprint
      : null;

  const agent = new https.Agent({ keepAlive: false });

  agent.createConnection = (options, callback) => {
    const host = String(
      options.host || options.hostname || '127.0.0.1',
    ).replace(/^\[|\]$/g, '');
    const port = Number(options.port) || 443;
    const servername =
      options.servername !== undefined
        ? options.servername
        : resolveSniServername(host);

    const rejectUnauthorized = !expectedFingerprint && !insecure;

    let done = false;
    const finish = (err, sock) => {
      if (done) return;
      done = true;
      callback(err, sock);
    };

    let socket;
    try {
      socket = tls.connect({
        host,
        port,
        servername,
        rejectUnauthorized,
      });
    } catch (err) {
      finish(err);
      return;
    }

    const onSecureConnect = () => {
      socket.removeListener('error', onError);
      let observed = null;
      try {
        const peerCert = socket.getPeerCertificate(false);
        observed = extractPeerCertificateFingerprint(peerCert);
      } catch {
        observed = null;
      }

      if (expectedFingerprint) {
        if (!observed || !fingerprintsEqual(expectedFingerprint, observed)) {
          const mismatchErr = createFingerprintMismatchError(
            expectedFingerprint,
            observed,
          );
          socket.destroy();
          finish(mismatchErr);
          return;
        }
      }

      socket._airbridgeTlsFingerprint = observed;
      if (observed && onObservedFingerprint) {
        try {
          onObservedFingerprint(observed);
        } catch {}
      }
      finish(null, socket);
    };

    const onError = (err) => {
      socket.removeListener('secureConnect', onSecureConnect);
      let observed = null;
      try {
        const peerCert = socket.getPeerCertificate(false);
        observed = extractPeerCertificateFingerprint(peerCert);
      } catch {
        observed = null;
      }

      if (isTlsVerificationError(err)) {
        if (observed) {
          finish(createTlsUntrustedError(observed, err));
          return;
        }
        // Fallback: inspect peer cert with a TLS-only handshake so callers
        // receive the server's SHA-256 fingerprint for actionable guidance.
        const inspectUrl = `https://${net.isIPv6(host) ? `[${host}]` : host}:${port}`;
        inspectTlsFingerprint(inspectUrl, 1200).then((inspectedFp) => {
          finish(createTlsUntrustedError(inspectedFp, err));
        });
        return;
      }

      finish(err);
    };

    socket.once('secureConnect', onSecureConnect);
    socket.once('error', onError);
  };

  return agent;
}

function normalizeRequestHeaders(rawHeaders) {
  const out = {};
  if (!rawHeaders) return out;
  if (typeof rawHeaders.forEach === 'function') {
    rawHeaders.forEach((value, key) => {
      out[key] = value;
    });
    return out;
  }
  if (Array.isArray(rawHeaders)) {
    for (const [key, value] of rawHeaders) {
      out[key] = value;
    }
    return out;
  }
  if (typeof rawHeaders === 'object') {
    for (const [key, value] of Object.entries(rawHeaders)) {
      if (value !== undefined) {
        out[key] = value;
      }
    }
  }
  return out;
}

function hasHeaderCaseInsensitive(headersObj, targetName) {
  const lower = targetName.toLowerCase();
  for (const key of Object.keys(headersObj)) {
    if (key.toLowerCase() === lower) return true;
  }
  return false;
}

function buildFetchHeadersFromIncoming(rawHeaders) {
  const headers = new Headers();
  if (Array.isArray(rawHeaders)) {
    for (let i = 0; i < rawHeaders.length; i += 2) {
      const name = rawHeaders[i];
      const value = rawHeaders[i + 1];
      if (name !== undefined && value !== undefined) {
        try {
          headers.append(name, value);
        } catch {}
      }
    }
  }
  return headers;
}

function createAbortError(message = 'The operation was aborted.') {
  const err = new Error(message);
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

function prepareBodyForNodeRequest(body, headers) {
  if (body === undefined || body === null) {
    return { kind: 'none', payload: null };
  }
  if (typeof body === 'string') {
    const buf = Buffer.from(body, 'utf8');
    if (!hasHeaderCaseInsensitive(headers, 'content-length')) {
      headers['Content-Length'] = String(buf.length);
    }
    return { kind: 'buffer', payload: buf };
  }
  if (Buffer.isBuffer(body)) {
    if (!hasHeaderCaseInsensitive(headers, 'content-length')) {
      headers['Content-Length'] = String(body.length);
    }
    return { kind: 'buffer', payload: body };
  }
  if (body instanceof ArrayBuffer) {
    const buf = Buffer.from(body);
    if (!hasHeaderCaseInsensitive(headers, 'content-length')) {
      headers['Content-Length'] = String(buf.length);
    }
    return { kind: 'buffer', payload: buf };
  }
  if (ArrayBuffer.isView(body)) {
    const buf = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
    if (!hasHeaderCaseInsensitive(headers, 'content-length')) {
      headers['Content-Length'] = String(buf.length);
    }
    return { kind: 'buffer', payload: buf };
  }
  if (typeof FormData !== 'undefined' && body instanceof FormData) {
    const serialized = new Response(body);
    const contentType = serialized.headers.get('content-type');
    if (contentType && !hasHeaderCaseInsensitive(headers, 'content-type')) {
      headers['Content-Type'] = contentType;
    }
    return { kind: 'stream', payload: Readable.fromWeb(serialized.body) };
  }
  if (typeof Blob !== 'undefined' && body instanceof Blob) {
    const serialized = new Response(body);
    if (body.type && !hasHeaderCaseInsensitive(headers, 'content-type')) {
      headers['Content-Type'] = body.type;
    }
    if (!hasHeaderCaseInsensitive(headers, 'content-length')) {
      headers['Content-Length'] = String(body.size);
    }
    return { kind: 'stream', payload: Readable.fromWeb(serialized.body) };
  }
  if (typeof body.getReader === 'function') {
    return { kind: 'stream', payload: Readable.fromWeb(body) };
  }
  if (typeof body.pipe === 'function') {
    return { kind: 'stream', payload: body };
  }
  const buf = Buffer.from(String(body), 'utf8');
  if (!hasHeaderCaseInsensitive(headers, 'content-length')) {
    headers['Content-Length'] = String(buf.length);
  }
  return { kind: 'buffer', payload: buf };
}

function createFetchResponseAdapter(res) {
  const status = res.statusCode || 0;
  const statusText = res.statusMessage || '';
  const ok = status >= 200 && status < 300;
  const headers = buildFetchHeadersFromIncoming(res.rawHeaders);
  let bodyConsumed = false;
  let webBody = null;

  const getBodyStream = () => {
    if (!webBody) {
      webBody = Readable.toWeb(res);
    }
    return webBody;
  };

  const readBuffer = async () => {
    if (bodyConsumed) {
      throw new TypeError('Body has already been consumed.');
    }
    bodyConsumed = true;
    const chunks = [];
    for await (const chunk of res) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  };

  return {
    ok,
    status,
    statusText,
    headers,
    get body() {
      return getBodyStream();
    },
    async arrayBuffer() {
      const buf = await readBuffer();
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    },
    async text() {
      const buf = await readBuffer();
      return buf.toString('utf8');
    },
    async json() {
      const text = await this.text();
      return JSON.parse(text);
    },
  };
}

/**
 * Creates a fetch-compatible HTTP/HTTPS function backed by Node core modules
 * and createTlsAgent for https:// URLs. Delegates http:// URLs to fallbackFetch.
 */
function createTlsFetch(tlsOptions = {}, fallbackFetch = fetch) {
  return function tlsFetch(input, init = {}) {
    const rawUrl =
      typeof input === 'string'
        ? input
        : input && typeof input.url === 'string'
          ? input.url
          : String(input);

    let urlObj;
    try {
      urlObj = new URL(rawUrl);
    } catch {
      return fallbackFetch(input, init);
    }

    if (urlObj.protocol !== 'https:') {
      return fallbackFetch(input, init);
    }

    const signal = init && init.signal ? init.signal : null;
    if (signal && signal.aborted) {
      return Promise.reject(createAbortError());
    }

    const method = (
      init && init.method ? String(init.method) : 'GET'
    ).toUpperCase();
    const headers = normalizeRequestHeaders(init && init.headers);
    const preparedBody = prepareBodyForNodeRequest(init && init.body, headers);
    const agent = tlsOptions.agent || createTlsAgent(tlsOptions);

    return new Promise((resolve, reject) => {
      let settled = false;
      let req = null;

      const cleanupAbort = () => {
        if (signal && onAbort) {
          signal.removeEventListener('abort', onAbort);
        }
      };

      const finishResolve = (value) => {
        if (settled) return;
        settled = true;
        cleanupAbort();
        resolve(value);
      };

      const finishReject = (err) => {
        if (settled) return;
        settled = true;
        cleanupAbort();
        if (
          preparedBody.kind === 'stream' &&
          preparedBody.payload &&
          !preparedBody.payload.destroyed
        ) {
          try {
            preparedBody.payload.destroy();
          } catch {}
        }
        reject(err);
      };

      const onAbort = () => {
        const abortErr = createAbortError();
        if (req && !req.destroyed) {
          req.destroy(abortErr);
        }
        finishReject(abortErr);
      };

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      const client = urlObj.protocol === 'https:' ? https : http;
      req = client.request(
        {
          protocol: urlObj.protocol,
          hostname: urlObj.hostname.replace(/^\[|\]$/g, ''),
          port: urlObj.port || 443,
          path: `${urlObj.pathname}${urlObj.search}`,
          method,
          headers,
          agent,
        },
        (res) => {
          finishResolve(createFetchResponseAdapter(res));
        },
      );

      req.on('error', (err) => {
        if (signal && signal.aborted) {
          finishReject(createAbortError());
          return;
        }
        finishReject(err);
      });

      if (preparedBody.kind === 'none') {
        req.end();
      } else if (preparedBody.kind === 'buffer') {
        req.end(preparedBody.payload);
      } else if (preparedBody.kind === 'stream') {
        const bodyStream = preparedBody.payload;
        bodyStream.on('error', (err) => {
          if (req && !req.destroyed) {
            req.destroy(err);
          }
          finishReject(err);
        });
        bodyStream.pipe(req);
      }
    });
  };
}

function hasCustomTlsOptions(tlsOptions) {
  return Boolean(
    tlsOptions &&
    (tlsOptions.tlsFingerprint || tlsOptions.insecure || tlsOptions.agent),
  );
}

module.exports = {
  TLS_UNTRUSTED_CODE,
  TLS_FINGERPRINT_MISMATCH_CODE,
  normalizeTlsFingerprint,
  parseTlsFingerprint,
  formatShortFingerprint,
  fingerprintsEqual,
  extractPeerCertificateFingerprint,
  createFingerprintMismatchError,
  createTlsUntrustedError,
  isTlsVerificationError,
  classifyTlsError,
  formatTlsErrorMessage,
  inspectTlsFingerprint,
  createTlsAgent,
  createTlsFetch,
  hasCustomTlsOptions,
};
