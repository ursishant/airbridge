const crypto = require('crypto');
const fs = require('fs');

const MIN_TOKEN_BYTES = 32;
const MIN_HEX_LENGTH = MIN_TOKEN_BYTES * 2; // 64 hex chars = 32 bytes
const MIN_BASE64URL_LENGTH = Math.ceil((MIN_TOKEN_BYTES * 4) / 3); // 43 base64url chars = 32 bytes
const MAX_TOKEN_LENGTH = 512;

const PURE_HEX_RE = /^[0-9a-f]+$/i;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

function isRunningInDocker() {
  try {
    fs.accessSync('/.dockerenv');
    return true;
  } catch {
    return false;
  }
}

/**
 * Validates that a host bootstrap token meets minimum entropy and encoding requirements:
 * at least 32 bytes encoded as hex (64+ chars) or base64url (43+ chars).
 */
function validateHostBootstrapTokenFormat(raw) {
  if (typeof raw !== 'string') {
    return { ok: false, reason: 'token must be a string' };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, empty: true, reason: 'token is empty' };
  }
  if (trimmed !== raw) {
    return {
      ok: false,
      reason: 'token must not contain leading or trailing whitespace',
    };
  }
  if (trimmed.length > MAX_TOKEN_LENGTH) {
    return {
      ok: false,
      reason: `token exceeds maximum length of ${MAX_TOKEN_LENGTH} characters`,
    };
  }
  if (PURE_HEX_RE.test(trimmed)) {
    if (trimmed.length < MIN_HEX_LENGTH) {
      return {
        ok: false,
        reason: `hex token must be at least ${MIN_HEX_LENGTH} characters (32 bytes)`,
      };
    }
    return { ok: true, encoding: 'hex', token: trimmed };
  }
  if (BASE64URL_RE.test(trimmed)) {
    if (trimmed.length < MIN_BASE64URL_LENGTH) {
      return {
        ok: false,
        reason: `base64url token must be at least ${MIN_BASE64URL_LENGTH} characters (32 bytes)`,
      };
    }
    const decoded = Buffer.from(trimmed, 'base64url');
    if (decoded.length < MIN_TOKEN_BYTES) {
      return {
        ok: false,
        reason: 'base64url token must decode to at least 32 bytes',
      };
    }
    return { ok: true, encoding: 'base64url', token: trimmed };
  }
  return {
    ok: false,
    reason: 'token must be valid hex or base64url characters only',
  };
}

function constantTimeTokenMatch(candidate, expected) {
  if (
    typeof candidate !== 'string' ||
    typeof expected !== 'string' ||
    !candidate ||
    !expected
  ) {
    return false;
  }
  const candidateBuf = Buffer.from(candidate, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  return (
    candidateBuf.length === expectedBuf.length &&
    crypto.timingSafeEqual(candidateBuf, expectedBuf)
  );
}

const bootstrapState = {
  configuredToken: null,
  configuredTokenInvalid: false,
  startupToken: null,
  startupTokenConsumed: false,
};

/**
 * Initializes or reconfigures host bootstrap credentials from AIRBRIDGE_HOST_TOKEN
 * or a single-use random startup bootstrap token.
 */
function configureHostBootstrap({
  envToken = process.env.AIRBRIDGE_HOST_TOKEN,
  bootstrapToken = null,
  warn = console.warn,
} = {}) {
  const warnFn = typeof warn === 'function' ? warn : () => {};

  bootstrapState.configuredToken = null;
  bootstrapState.configuredTokenInvalid = false;
  bootstrapState.startupToken = null;
  bootstrapState.startupTokenConsumed = false;

  const hasEnvToken =
    typeof envToken === 'string' && envToken.trim().length > 0;
  if (hasEnvToken) {
    const validation = validateHostBootstrapTokenFormat(envToken.trim());
    if (validation.ok) {
      bootstrapState.configuredToken = validation.token;
      return getHostBootstrapStatus();
    }
    bootstrapState.configuredTokenInvalid = true;
    warnFn(
      `[Security] Ignoring invalid AIRBRIDGE_HOST_TOKEN (${validation.reason}). Host claim is disabled until AIRBRIDGE_HOST_TOKEN is at least 32 bytes hex (64+ chars) or base64url (43+ chars).`,
    );
    return getHostBootstrapStatus();
  }

  if (typeof bootstrapToken === 'string' && bootstrapToken.length > 0) {
    const validation = validateHostBootstrapTokenFormat(bootstrapToken);
    if (!validation.ok) {
      throw new Error(`Invalid startup bootstrap token: ${validation.reason}`);
    }
    bootstrapState.startupToken = validation.token;
  } else {
    bootstrapState.startupToken = crypto
      .randomBytes(MIN_TOKEN_BYTES)
      .toString('hex');
  }

  return getHostBootstrapStatus();
}

function getHostBootstrapStatus() {
  if (bootstrapState.configuredToken) {
    return {
      mode: 'configured',
      enabled: true,
      singleUseConsumed: false,
    };
  }
  if (bootstrapState.configuredTokenInvalid) {
    return {
      mode: 'disabled_invalid_env',
      enabled: false,
      singleUseConsumed: false,
    };
  }
  return {
    mode: 'startup_single_use',
    enabled: Boolean(
      bootstrapState.startupToken && !bootstrapState.startupTokenConsumed,
    ),
    singleUseConsumed: bootstrapState.startupTokenConsumed,
  };
}

/**
 * Returns the single-use startup bootstrap token for container startup logs.
 * Never returns AIRBRIDGE_HOST_TOKEN or a consumed token.
 */
function getStartupBootstrapTokenForLogs() {
  if (
    bootstrapState.configuredToken ||
    bootstrapState.configuredTokenInvalid ||
    bootstrapState.startupTokenConsumed ||
    !bootstrapState.startupToken
  ) {
    return null;
  }
  return bootstrapState.startupToken;
}

/**
 * Verifies a candidate host bootstrap token using constant-time comparison.
 * Single-use startup bootstrap tokens are consumed immediately on first valid claim.
 */
function verifyAndConsumeHostBootstrapToken(candidate) {
  if (typeof candidate !== 'string') {
    return { ok: false, reason: 'missing_token' };
  }
  const trimmed = candidate.trim();
  if (!trimmed || trimmed.length > MAX_TOKEN_LENGTH) {
    return { ok: false, reason: 'invalid_token' };
  }

  if (bootstrapState.configuredToken) {
    if (constantTimeTokenMatch(trimmed, bootstrapState.configuredToken)) {
      return { ok: true, mode: 'configured' };
    }
    return { ok: false, reason: 'invalid_token' };
  }

  if (bootstrapState.configuredTokenInvalid) {
    return { ok: false, reason: 'disabled_invalid_env' };
  }

  if (bootstrapState.startupTokenConsumed || !bootstrapState.startupToken) {
    return { ok: false, reason: 'bootstrap_token_consumed' };
  }

  if (constantTimeTokenMatch(trimmed, bootstrapState.startupToken)) {
    bootstrapState.startupTokenConsumed = true;
    bootstrapState.startupToken = null;
    return { ok: true, mode: 'startup_single_use' };
  }

  return { ok: false, reason: 'invalid_token' };
}

configureHostBootstrap();

module.exports = {
  MIN_TOKEN_BYTES,
  MIN_HEX_LENGTH,
  MIN_BASE64URL_LENGTH,
  isRunningInDocker,
  validateHostBootstrapTokenFormat,
  configureHostBootstrap,
  getHostBootstrapStatus,
  getStartupBootstrapTokenForLogs,
  verifyAndConsumeHostBootstrapToken,
};
