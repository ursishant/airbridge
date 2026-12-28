'use strict';

const os = require('node:os');

const { getAppDataDir } = require('../../server/lib/stateStore');
const {
  getHostTokenFilePath,
  isValidHostRuntimeToken,
  readHostRuntimeTokenRecord,
} = require('../../server/security/hostRuntimeToken');
const { parseJsonResponse } = require('./httpHelpers');
const { isLoopbackHost } = require('./serverControl');

function resolveLoopbackStageUrl(baseUrl) {
  let parsed;
  try {
    parsed = new URL(String(baseUrl || ''));
  } catch {
    throw new Error(
      'Local staging is restricted to loopback server addresses.',
    );
  }
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    !isLoopbackHost(parsed.hostname)
  ) {
    throw new Error(
      'Local staging is restricted to loopback server addresses.',
    );
  }
  return `${parsed.origin}/api/host/stage`;
}

function readHostRuntimeToken(port, env = process.env, options = {}) {
  const appDataDir =
    options.appDataDir || getAppDataDir(env, options.platform, options.homeDir);
  const tokenPath = getHostTokenFilePath(appDataDir, port);
  if (!tokenPath) {
    return null;
  }

  const record = readHostRuntimeTokenRecord(tokenPath);
  return record ? record.token : null;
}

function resolveLocalStageHostToken({
  host,
  port,
  env = process.env,
  info = null,
  appDataDir,
  platform,
  homeDir,
} = {}) {
  if (!isLoopbackHost(host)) {
    return null;
  }
  const diskToken = readHostRuntimeToken(port, env, {
    appDataDir,
    platform,
    homeDir,
  });
  if (isValidHostRuntimeToken(diskToken)) {
    return diskToken;
  }
  if (info && isValidHostRuntimeToken(info.hostToken)) {
    return info.hostToken;
  }
  return null;
}

async function stageLocalPaths(options) {
  const {
    baseUrl,
    paths,
    hostToken,
    info = null,
    recipients = [],
    excludePatterns = [],
    sender = os.hostname(),
    fetchImpl = fetch,
  } = options;

  if (!Array.isArray(paths) || paths.length === 0) {
    throw new Error('At least one file or folder path is required.');
  }
  const stageUrl = resolveLoopbackStageUrl(baseUrl);
  const effectiveHostToken = isValidHostRuntimeToken(hostToken)
    ? hostToken
    : info && isValidHostRuntimeToken(info.hostToken)
      ? info.hostToken
      : null;
  if (!effectiveHostToken) {
    throw new Error('Host runtime token is required for local staging.');
  }
  const hasExcludes =
    Array.isArray(excludePatterns) && excludePatterns.length > 0;

  const body = {
    paths,
    sender: sender || os.hostname(),
  };
  if (Array.isArray(recipients) && recipients.length > 0) {
    body.recipients = recipients;
  }
  if (hasExcludes) {
    body.excludePatterns = excludePatterns;
  }

  const response = await fetchImpl(stageUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-AirBridge-Host-Token': effectiveHostToken,
    },
    body: JSON.stringify(body),
  });

  let payload;
  try {
    payload = await parseJsonResponse(response, 'Local staging failed');
  } catch (err) {
    if (
      hasExcludes &&
      (err.statusCode === 400 ||
        err.statusCode === 404 ||
        err.statusCode === 405 ||
        err.statusCode === 422 ||
        err.statusCode === 501) &&
      !/no transferable files/i.test(err.message) &&
      !/path not found/i.test(err.message) &&
      !/too many paths/i.test(err.message)
    ) {
      err.excludeUnsupported = true;
    }
    throw err;
  }

  if (hasExcludes && !(payload && payload.excludePatternsApplied === true)) {
    const err = new Error(
      'Server did not acknowledge excludePatterns during local staging.',
    );
    err.statusCode = response.status;
    err.excludeUnsupported = true;
    throw err;
  }

  return payload;
}

module.exports = {
  getAppDataDir,
  readHostRuntimeToken,
  resolveLocalStageHostToken,
  stageLocalPaths,
};
