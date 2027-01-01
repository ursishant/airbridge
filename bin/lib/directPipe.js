'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { createBandwidthLimiter } = require('../../server/lib/bandwidthLimiter');
const { mapWithConcurrency } = require('../../server/lib/concurrency');
const {
  buildAuthHeaders,
  parseErrorResponse,
  parseJsonResponse,
} = require('./httpHelpers');
const {
  createAbortError,
  isAbortError,
  sleepWithSignal,
} = require('./transferHelpers');
const {
  ABENC2_DEFAULT_CHUNK_SIZE,
  appendEncryptedExtension,
  createAbenc2EncryptionSession,
  encryptAbenc2FileRange,
  createAbenc2StreamEncryptor,
} = require('./e2ee');
const {
  sanitizeStdinFilename,
  generateTransferFileId,
  walkUploadItems,
} = require('./upload');

const DEVICE_COOKIE_NAME = 'airbridge_device';
const MAX_PIPES_PER_SENDER = 16;
const DEFAULT_DIRECT_CONCURRENCY = 4;
const DEFAULT_OFFER_MAX_RETRIES = 4;
const DEFAULT_OFFER_RETRY_BASE_MS = 1000;
const DEFAULT_OFFER_RETRY_MAX_MS = 10000;
const CANCEL_DECLINE_TIMEOUT_MS = 2000;
const ENCRYPT_STREAM_READ_BYTES = 1024 * 1024;

function extractDeviceCookieFromHeaders(headers) {
  if (!headers) return null;
  let setCookieValues = [];
  if (typeof headers.getSetCookie === 'function') {
    setCookieValues = headers.getSetCookie();
  } else if (typeof headers.get === 'function') {
    const raw = headers.get('set-cookie');
    if (raw) {
      setCookieValues = [raw];
    }
  }

  const prefix = `${DEVICE_COOKIE_NAME}=`;
  for (const rawHeader of setCookieValues) {
    if (typeof rawHeader !== 'string' || !rawHeader) continue;
    const segments = rawHeader.split(/,(?=[^;,\s]+=)/);
    for (const seg of segments) {
      const firstPart = seg.split(';')[0].trim();
      if (firstPart.startsWith(prefix)) {
        const value = firstPart.slice(prefix.length).trim();
        if (value) {
          return value;
        }
      }
    }
  }
  return null;
}

function buildDirectAuthHeaders(pin, identity = null, extraHeaders = {}) {
  const headers = buildAuthHeaders(pin, extraHeaders);
  const deviceToken =
    identity && typeof identity.deviceToken === 'string'
      ? identity.deviceToken.trim()
      : '';
  const cookieHeader =
    identity && typeof identity.cookieHeader === 'string'
      ? identity.cookieHeader.trim()
      : deviceToken
        ? `${DEVICE_COOKIE_NAME}=${deviceToken}`
        : '';

  const deviceId =
    identity && typeof identity.deviceId === 'string'
      ? identity.deviceId.trim()
      : '';

  if (cookieHeader && !headers.Cookie && !headers.cookie) {
    headers.Cookie = cookieHeader;
  }
  if (
    deviceToken &&
    !headers['X-AirBridge-Device-Token'] &&
    !headers['x-airbridge-device-token']
  ) {
    headers['X-AirBridge-Device-Token'] = deviceToken;
  }
  if (
    !deviceToken &&
    deviceId &&
    !headers['X-AirBridge-Device-Id'] &&
    !headers['x-airbridge-device-id']
  ) {
    headers['X-AirBridge-Device-Id'] = deviceId;
  }
  return headers;
}

async function bootstrapDirectPipeIdentity(options) {
  const { baseUrl, pin = null, fetchImpl = fetch, signal = null } = options;

  const response = await fetchImpl(`${baseUrl}/api/info`, {
    method: 'GET',
    headers: buildAuthHeaders(pin, { Accept: 'application/json' }),
    ...(signal ? { signal } : {}),
  });

  const cookieToken = extractDeviceCookieFromHeaders(
    response && response.headers,
  );
  const info = await parseJsonResponse(
    response,
    'Failed to bootstrap AirBridge device identity',
  );
  const bodyToken =
    info && typeof info.deviceToken === 'string' && info.deviceToken.trim()
      ? info.deviceToken.trim()
      : '';
  const deviceToken = cookieToken || bodyToken;
  const deviceId =
    info && typeof info.deviceId === 'string' && info.deviceId.trim()
      ? info.deviceId.trim()
      : null;

  return {
    deviceId,
    deviceToken: deviceToken || null,
    cookieHeader: deviceToken ? `${DEVICE_COOKIE_NAME}=${deviceToken}` : null,
  };
}

function formatDirectPipeError(
  err,
  { targetId = '', filename = '', phase = 'offer' } = {},
) {
  const status =
    err && typeof err.statusCode === 'number' ? err.statusCode : null;
  const rawMessage = err && err.message ? err.message : String(err);
  const targetLabel = targetId ? `"${targetId}"` : 'target peer';
  const fileSuffix = filename ? ` for "${filename}"` : '';

  let message = rawMessage;
  if (status === 404) {
    if (/offline/i.test(rawMessage)) {
      message = `Target peer ${targetLabel} is offline or not connected. Verify the device ID with "airbridge peers", or omit --direct to store the transfer in Vault instead.`;
    } else if (phase === 'upload') {
      message = `Target peer ${targetLabel} declined or closed the direct transfer${fileSuffix} (${rawMessage}). Omit --direct to store the transfer in Vault instead.`;
    } else {
      message = `Direct transfer${fileSuffix} could not be found (${rawMessage}). Omit --direct to store the transfer in Vault instead.`;
    }
  } else if (status === 410) {
    if (/declin|cancel/i.test(rawMessage)) {
      message = `Target peer ${targetLabel} declined the direct transfer${fileSuffix}. Omit --direct to store the transfer in Vault instead.`;
    } else {
      message = `Target peer ${targetLabel} did not accept the direct transfer${fileSuffix} in time (60s connect window expired). Ensure the peer is running "airbridge watch" or accepts in the browser, or omit --direct to store the transfer in Vault instead.`;
    }
  } else if (status === 403) {
    message = `Direct transfer rejected (${rawMessage}). Verify --pin or host approval settings.`;
  } else if (status === 502) {
    message = `Direct transfer stream${fileSuffix} was interrupted (${rawMessage}). Omit --direct to store the transfer in Vault instead.`;
  } else if (status === 501) {
    message =
      'Server does not support Direct Pipe transfers. Omit --direct to store the transfer in Vault instead.';
  } else if (status === 429) {
    message = `Direct transfer rate limit or active pipe limit reached (${rawMessage}). Wait briefly and retry, lower --concurrency, or omit --direct to use Vault.`;
  }

  const formatted = new Error(message);
  if (status !== null) {
    formatted.statusCode = status;
  }
  if (err && err.code) {
    formatted.code = err.code;
  }
  return formatted;
}

async function createDirectPipeOffer(options) {
  const {
    baseUrl,
    targetId,
    filename,
    relativePath = '',
    size = 0,
    contentType = 'application/octet-stream',
    senderName = os.hostname(),
    batchId = '',
    fileId = '',
    batchIndex = 0,
    batchTotal = 0,
    pin = null,
    identity = null,
    fetchImpl = fetch,
    signal = null,
    maxOfferRetries = DEFAULT_OFFER_MAX_RETRIES,
    offerRetryBaseMs = DEFAULT_OFFER_RETRY_BASE_MS,
    offerRetryMaxMs = DEFAULT_OFFER_RETRY_MAX_MS,
  } = options;

  const payload = {
    targetId,
    filename,
    size:
      Number.isFinite(Number(size)) && Number(size) >= 0
        ? Math.floor(Number(size))
        : 0,
    contentType,
    senderName,
  };
  if (relativePath) {
    payload.relativePath = relativePath;
  }
  if (fileId) {
    payload.fileId = fileId;
  }
  if (batchId && batchTotal > 1) {
    payload.batchId = batchId;
    payload.batchIndex = batchIndex;
    payload.batchTotal = batchTotal;
  }

  const url = `${baseUrl}/api/direct-pipe/offer`;
  const headers = buildDirectAuthHeaders(pin, identity, {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  });

  for (let attempt = 0; ; attempt += 1) {
    if (signal && signal.aborted) {
      throw createAbortError('Direct transfer cancelled.');
    }

    const response = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      ...(signal ? { signal } : {}),
    });

    if (response && response.ok) {
      const data = await parseJsonResponse(
        response,
        'Failed to create direct transfer offer',
      );
      if (!data || !data.offer || !data.offer.pipeId) {
        throw new Error('Server returned an invalid direct transfer offer.');
      }
      return data;
    }

    const err = await parseErrorResponse(
      response,
      'Failed to create direct transfer offer',
    );
    if (err.statusCode === 429 && attempt < maxOfferRetries) {
      const expDelay = offerRetryBaseMs * Math.pow(2, attempt);
      const retryDelay = Math.min(
        offerRetryMaxMs,
        Math.max(expDelay, Number(err.retryAfterMs) || 0),
      );
      await sleepWithSignal(retryDelay, signal, 'Direct transfer cancelled.');
      continue;
    }
    throw formatDirectPipeError(err, {
      targetId,
      filename: relativePath || filename,
    });
  }
}

async function declineDirectPipeOffer(options) {
  const {
    baseUrl,
    pipeId,
    reason = 'declined',
    pin = null,
    identity = null,
    fetchImpl = fetch,
    signal = null,
  } = options;

  if (!pipeId) return null;

  const url = `${baseUrl}/api/direct-pipe/${encodeURIComponent(pipeId)}/decline?reason=${encodeURIComponent(reason)}`;
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: buildDirectAuthHeaders(pin, identity, {
      Accept: 'application/json',
    }),
    ...(signal ? { signal } : {}),
  });

  if (!response || !response.ok) {
    throw await parseErrorResponse(
      response,
      'Failed to decline direct transfer',
    );
  }
  return parseJsonResponse(response, 'Failed to decline direct transfer');
}

function declineDirectPipeBestEffort({
  baseUrl,
  pipeId,
  reason = 'sender_canceled',
  pin = null,
  identity = null,
  fetchImpl = fetch,
}) {
  if (!pipeId) return Promise.resolve();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CANCEL_DECLINE_TIMEOUT_MS);
  if (typeof timer.unref === 'function') {
    timer.unref();
  }
  return declineDirectPipeOffer({
    baseUrl,
    pipeId,
    reason,
    pin,
    identity,
    fetchImpl,
    signal: controller.signal,
  })
    .catch(() => {})
    .finally(() => {
      clearTimeout(timer);
    });
}

function createMeteredReadable(sourceIterable, options = {}) {
  const {
    limiter = null,
    progress = null,
    label = '',
    signal = null,
    onBytes = null,
  } = options;

  async function* generate() {
    for await (const rawChunk of sourceIterable) {
      if (signal && signal.aborted) {
        throw createAbortError('Direct transfer cancelled.');
      }
      const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      if (buf.length === 0) continue;
      if (limiter) {
        await limiter.throttle(buf.length, signal);
      }
      if (typeof onBytes === 'function') {
        onBytes(buf.length);
      }
      if (progress) {
        progress.addBytes(buf.length, label);
      }
      yield buf;
    }
  }

  return Readable.from(generate());
}

function createEncryptedFileReadable(filePath, session, options = {}) {
  const {
    limiter = null,
    progress = null,
    label = '',
    signal = null,
    onBytes = null,
  } = options;

  async function* generate() {
    const fileHandle = await fs.promises.open(filePath, 'r');
    try {
      let offset = 0;
      const total = session.totalEncryptedSize;
      while (offset < total) {
        if (signal && signal.aborted) {
          throw createAbortError('Direct transfer cancelled.');
        }
        const end = Math.min(total, offset + ENCRYPT_STREAM_READ_BYTES);
        const chunk = await encryptAbenc2FileRange(
          fileHandle,
          session,
          offset,
          end,
        );
        offset = end;
        if (chunk.length === 0) continue;
        if (limiter) {
          await limiter.throttle(chunk.length, signal);
        }
        if (typeof onBytes === 'function') {
          onBytes(chunk.length);
        }
        if (progress) {
          progress.addBytes(chunk.length, label);
        }
        yield chunk;
      }
    } finally {
      await fileHandle.close().catch(() => {});
    }
  }

  return Readable.from(generate());
}

function createEncryptedStdinReadable(stdin, streamEncryptor, options = {}) {
  const {
    limiter = null,
    progress = null,
    label = '',
    signal = null,
    onBytes = null,
  } = options;

  async function* emitChunk(buf) {
    if (!buf || buf.length === 0) return;
    if (limiter) {
      await limiter.throttle(buf.length, signal);
    }
    if (typeof onBytes === 'function') {
      onBytes(buf.length);
    }
    if (progress) {
      progress.addBytes(buf.length, label);
    }
    yield buf;
  }

  async function* generate() {
    yield* emitChunk(streamEncryptor.prefixBytes);
    for await (const rawChunk of stdin) {
      if (signal && signal.aborted) {
        throw createAbortError('Direct transfer cancelled.');
      }
      const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      if (buf.length === 0) continue;
      const frames = streamEncryptor.pushPlaintext(buf);
      for (const frame of frames) {
        yield* emitChunk(frame);
      }
    }
    yield* emitChunk(streamEncryptor.finish());
  }

  return Readable.from(generate());
}

async function uploadDirectPipeStream(options) {
  const {
    baseUrl,
    pipeId,
    bodyStream,
    contentLength = null,
    contentType = 'application/octet-stream',
    pin = null,
    identity = null,
    fetchImpl = fetch,
    signal = null,
    targetId = '',
    filename = '',
  } = options;

  const url = `${baseUrl}/api/direct-pipe/${encodeURIComponent(pipeId)}/upload`;
  const extraHeaders = {
    'Content-Type': contentType || 'application/octet-stream',
    Accept: 'application/json',
  };
  if (
    typeof contentLength === 'number' &&
    Number.isFinite(contentLength) &&
    contentLength >= 0
  ) {
    extraHeaders['Content-Length'] = String(Math.floor(contentLength));
  }

  const webBody =
    bodyStream && typeof bodyStream.getReader === 'function'
      ? bodyStream
      : Readable.toWeb(bodyStream);

  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: buildDirectAuthHeaders(pin, identity, extraHeaders),
      body: webBody,
      duplex: 'half',
      ...(signal ? { signal } : {}),
    });

    if (!response || !response.ok) {
      const err = await parseErrorResponse(
        response,
        'Direct transfer upload failed',
      );
      throw formatDirectPipeError(err, {
        targetId,
        filename,
        phase: 'upload',
      });
    }

    return parseJsonResponse(response, 'Direct transfer upload failed');
  } catch (err) {
    if (
      bodyStream &&
      typeof bodyStream.destroy === 'function' &&
      !bodyStream.destroyed
    ) {
      bodyStream.destroy();
    }
    if (isAbortError(err, signal)) {
      await declineDirectPipeBestEffort({
        baseUrl,
        pipeId,
        reason: 'sender_canceled',
        pin,
        identity,
        fetchImpl,
      });
      throw createAbortError('Direct transfer cancelled.');
    }
    throw err;
  }
}

async function sendPathsDirect(options) {
  const {
    baseUrl,
    inputPaths,
    targetId,
    cwd = process.cwd(),
    excludePatterns = [],
    git = false,
    gitBin = 'git',
    env = process.env,
    followSymlinks = false,
    sender = os.hostname(),
    pin = null,
    fetchImpl = fetch,
    signal = null,
    progress = null,
    concurrency = DEFAULT_DIRECT_CONCURRENCY,
    throttleBytesPerSec = 0,
    bandwidthLimiter = null,
    encrypt = false,
    passphrase = null,
    abencChunkSize = ABENC2_DEFAULT_CHUNK_SIZE,
    highWaterMark,
    maxOfferRetries = DEFAULT_OFFER_MAX_RETRIES,
    offerRetryBaseMs = DEFAULT_OFFER_RETRY_BASE_MS,
    offerRetryMaxMs = DEFAULT_OFFER_RETRY_MAX_MS,
  } = options;

  if (!targetId || typeof targetId !== 'string' || !targetId.trim()) {
    throw new Error(
      '--direct requires a single target peer via --to <deviceId>.',
    );
  }
  const cleanTargetId = targetId.trim();

  const walkState = {
    skippedHidden: [],
    skippedSymlinks: [],
    skippedSymlinkDetails: [],
    excludedCount: 0,
    discoveredFiles: 0,
    discoveredBytes: 0,
  };

  const discoveredItems = [];
  for await (const item of walkUploadItems(inputPaths, cwd, {
    excludePatterns,
    git,
    gitBin,
    env,
    followSymlinks,
    signal,
    ...(highWaterMark !== undefined ? { highWaterMark } : {}),
    state: walkState,
  })) {
    discoveredItems.push(item);
  }

  if (discoveredItems.length === 0) {
    return {
      success: true,
      transport: 'direct',
      targetId: cleanTargetId,
      files: [],
      skippedHidden: walkState.skippedHidden,
      skippedSymlinks: walkState.skippedSymlinks,
      skippedSymlinkDetails: walkState.skippedSymlinkDetails,
      excludedCount: walkState.excludedCount,
    };
  }

  const identity = await bootstrapDirectPipeIdentity({
    baseUrl,
    pin,
    fetchImpl,
    signal,
  });

  const limiter =
    bandwidthLimiter ||
    (Number(throttleBytesPerSec) > 0
      ? createBandwidthLimiter(Number(throttleBytesPerSec))
      : null);

  const requestedConcurrency = Number(concurrency);
  const effectiveConcurrency = Math.min(
    MAX_PIPES_PER_SENDER,
    Math.max(
      1,
      Number.isFinite(requestedConcurrency) && requestedConcurrency > 0
        ? Math.floor(requestedConcurrency)
        : DEFAULT_DIRECT_CONCURRENCY,
    ),
  );

  const batchTotal = discoveredItems.length;
  const batchId =
    batchTotal > 1 ? `batch_${crypto.randomBytes(8).toString('hex')}` : '';

  if (progress) {
    progress.start({
      phase: 'Streaming',
      totalBytes: encrypt ? null : walkState.discoveredBytes,
      totalFiles: batchTotal,
      label: discoveredItems[0].relativePath,
    });
  }

  const coordinatorAbort = new AbortController();
  const onExternalAbort = () => {
    coordinatorAbort.abort();
  };
  if (signal) {
    if (signal.aborted) {
      coordinatorAbort.abort();
    } else {
      signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  try {
    const sentFiles = await mapWithConcurrency(
      discoveredItems,
      effectiveConcurrency,
      async (item, index) => {
        if (coordinatorAbort.signal.aborted) {
          throw createAbortError('Direct transfer cancelled.');
        }

        const baseRelPath = item.relativePath;
        const baseName = path.posix.basename(baseRelPath) || item.name;
        let uploadName = baseName;
        let uploadRelPath = baseRelPath;
        let offerSize = item.size;
        let encryptionSession = null;

        if (encrypt) {
          encryptionSession = await createAbenc2EncryptionSession({
            name: baseName,
            plainFileSize: item.size,
            passphrase,
            plaintextChunkSize: abencChunkSize,
          });
          uploadName = encryptionSession.encryptedName;
          uploadRelPath = appendEncryptedExtension(baseRelPath);
          offerSize = encryptionSession.totalEncryptedSize;
        }

        const fileId = generateTransferFileId();
        const offerRes = await createDirectPipeOffer({
          baseUrl,
          targetId: cleanTargetId,
          filename: uploadName,
          relativePath: uploadRelPath,
          size: offerSize,
          contentType: 'application/octet-stream',
          senderName: sender || os.hostname(),
          batchId,
          fileId,
          batchIndex: index + 1,
          batchTotal,
          pin,
          identity,
          fetchImpl,
          signal: coordinatorAbort.signal,
          maxOfferRetries,
          offerRetryBaseMs,
          offerRetryMaxMs,
        });

        const pipeId = offerRes.offer.pipeId;
        let bytesSent = 0;
        const bodyStream = encryptionSession
          ? createEncryptedFileReadable(item.fullPath, encryptionSession, {
              limiter,
              progress,
              label: uploadRelPath,
              signal: coordinatorAbort.signal,
              onBytes: (n) => {
                bytesSent += n;
              },
            })
          : createMeteredReadable(fs.createReadStream(item.fullPath), {
              limiter,
              progress,
              label: uploadRelPath,
              signal: coordinatorAbort.signal,
              onBytes: (n) => {
                bytesSent += n;
              },
            });

        const uploadRes = await uploadDirectPipeStream({
          baseUrl,
          pipeId,
          bodyStream,
          contentLength: offerSize,
          contentType: 'application/octet-stream',
          pin,
          identity,
          fetchImpl,
          signal: coordinatorAbort.signal,
          targetId: cleanTargetId,
          filename: uploadRelPath,
        });

        if (progress) {
          progress.incrementFiles(uploadRelPath);
        }

        const reportedSize =
          uploadRes && Number.isFinite(Number(uploadRes.transferred))
            ? Number(uploadRes.transferred)
            : bytesSent || offerSize;

        return {
          name: uploadName,
          relativePath: uploadRelPath,
          size: reportedSize,
          pipeId,
          transport: 'direct',
          ...(encrypt ? { encrypted: true } : {}),
        };
      },
    );

    return {
      success: true,
      transport: 'direct',
      targetId: cleanTargetId,
      ...(batchId ? { batchId } : {}),
      files: sentFiles,
      skippedHidden: walkState.skippedHidden,
      skippedSymlinks: walkState.skippedSymlinks,
      skippedSymlinkDetails: walkState.skippedSymlinkDetails,
      excludedCount: walkState.excludedCount,
    };
  } catch (err) {
    coordinatorAbort.abort();
    throw err;
  } finally {
    if (signal) {
      signal.removeEventListener('abort', onExternalAbort);
    }
    if (progress) {
      progress.finish();
    }
  }
}

async function sendStdinDirect(options) {
  const {
    baseUrl,
    targetId,
    stdin = process.stdin,
    filename,
    sender = os.hostname(),
    pin = null,
    fetchImpl = fetch,
    signal = null,
    progress = null,
    throttleBytesPerSec = 0,
    bandwidthLimiter = null,
    encrypt = false,
    passphrase = null,
    abencChunkSize = ABENC2_DEFAULT_CHUNK_SIZE,
    maxOfferRetries = DEFAULT_OFFER_MAX_RETRIES,
    offerRetryBaseMs = DEFAULT_OFFER_RETRY_BASE_MS,
    offerRetryMaxMs = DEFAULT_OFFER_RETRY_MAX_MS,
  } = options;

  if (!targetId || typeof targetId !== 'string' || !targetId.trim()) {
    throw new Error(
      '--direct requires a single target peer via --to <deviceId>.',
    );
  }
  const cleanTargetId = targetId.trim();
  const safeName = sanitizeStdinFilename(filename);

  const identity = await bootstrapDirectPipeIdentity({
    baseUrl,
    pin,
    fetchImpl,
    signal,
  });

  const limiter =
    bandwidthLimiter ||
    (Number(throttleBytesPerSec) > 0
      ? createBandwidthLimiter(Number(throttleBytesPerSec))
      : null);

  const streamEncryptor = encrypt
    ? await createAbenc2StreamEncryptor({
        name: safeName,
        passphrase,
        plaintextChunkSize: abencChunkSize,
      })
    : null;
  const uploadName = streamEncryptor ? streamEncryptor.encryptedName : safeName;

  if (progress) {
    progress.start({
      phase: 'Streaming',
      totalBytes: null,
      totalFiles: 1,
      label: uploadName,
    });
  }

  try {
    const offerRes = await createDirectPipeOffer({
      baseUrl,
      targetId: cleanTargetId,
      filename: uploadName,
      relativePath: uploadName,
      size: 0,
      contentType: 'application/octet-stream',
      senderName: sender || os.hostname(),
      fileId: generateTransferFileId(),
      pin,
      identity,
      fetchImpl,
      signal,
      maxOfferRetries,
      offerRetryBaseMs,
      offerRetryMaxMs,
    });

    const pipeId = offerRes.offer.pipeId;
    let bytesSent = 0;
    const bodyStream = streamEncryptor
      ? createEncryptedStdinReadable(stdin, streamEncryptor, {
          limiter,
          progress,
          label: uploadName,
          signal,
          onBytes: (n) => {
            bytesSent += n;
          },
        })
      : createMeteredReadable(stdin, {
          limiter,
          progress,
          label: uploadName,
          signal,
          onBytes: (n) => {
            bytesSent += n;
          },
        });

    const uploadRes = await uploadDirectPipeStream({
      baseUrl,
      pipeId,
      bodyStream,
      contentLength: null,
      contentType: 'application/octet-stream',
      pin,
      identity,
      fetchImpl,
      signal,
      targetId: cleanTargetId,
      filename: uploadName,
    });

    if (progress) {
      progress.incrementFiles(uploadName);
    }

    const reportedSize =
      uploadRes && Number.isFinite(Number(uploadRes.transferred))
        ? Number(uploadRes.transferred)
        : bytesSent;

    return {
      success: true,
      transport: 'direct',
      targetId: cleanTargetId,
      files: [
        {
          name: uploadName,
          relativePath: uploadName,
          size: reportedSize,
          pipeId,
          transport: 'direct',
          ...(encrypt ? { encrypted: true } : {}),
        },
      ],
      skippedHidden: [],
      skippedSymlinks: [],
      skippedSymlinkDetails: [],
      excludedCount: 0,
    };
  } finally {
    if (progress) {
      progress.finish();
    }
  }
}

module.exports = {
  DEVICE_COOKIE_NAME,
  MAX_PIPES_PER_SENDER,
  DEFAULT_DIRECT_CONCURRENCY,
  extractDeviceCookieFromHeaders,
  buildDirectAuthHeaders,
  bootstrapDirectPipeIdentity,
  formatDirectPipeError,
  createDirectPipeOffer,
  declineDirectPipeOffer,
  uploadDirectPipeStream,
  sendPathsDirect,
  sendStdinDirect,
};
