'use strict';

const path = require('node:path');
const { buildAuthHeaders, parseJsonResponse } = require('./httpHelpers');
const { isLoopbackHost } = require('./serverControl');

const DEFAULT_SERVER_QR_PATH = path.resolve(
  __dirname,
  '../../server/node_modules/qrcode-terminal',
);

function resolveQrCodeTerminal(options = {}) {
  if (Object.hasOwn(options, 'qrModule')) {
    return options.qrModule || null;
  }

  const requireFn = options.requireFn || require;
  const qrModulePath = options.qrModulePath || DEFAULT_SERVER_QR_PATH;

  try {
    const mod = requireFn(qrModulePath);
    if (mod && typeof mod.generate === 'function') {
      return mod;
    }
  } catch {
    // Optional dependency unavailable; caller falls back to plain LAN URL
  }

  return null;
}

function renderQrString(text, options = {}) {
  const qrMod = resolveQrCodeTerminal(options);
  if (!qrMod) {
    return null;
  }

  let output = null;
  try {
    qrMod.generate(String(text), { small: true }, (rendered) => {
      if (typeof rendered === 'string') {
        output = rendered;
      }
    });
  } catch {
    return null;
  }
  return output;
}

async function resolveLanOrigin(options = {}) {
  const { baseUrl, pin = null, fetchImpl = fetch } = options;

  let parsedBase;
  try {
    parsedBase = new URL(baseUrl);
  } catch {
    throw new Error(`Invalid server base URL: ${baseUrl}`);
  }

  let fallbackOrigin = parsedBase.origin;

  try {
    const response = await fetchImpl(`${parsedBase.origin}/api/info`, {
      method: 'GET',
      headers: buildAuthHeaders(pin, { Accept: 'application/json' }),
    });
    if (response && response.ok) {
      const info = await response.json();
      const preferHttps = parsedBase.protocol === 'https:';
      const candidates = preferHttps
        ? [info && info.httpsUrl, info && info.url, info && info.mdnsHttpsUrl]
        : [info && info.url, info && info.mdnsUrl, info && info.httpsUrl];

      for (const candidate of candidates) {
        if (typeof candidate !== 'string' || !candidate.trim()) continue;
        try {
          const parsedCandidate = new URL(candidate);
          if (
            parsedCandidate.protocol === 'http:' ||
            parsedCandidate.protocol === 'https:'
          ) {
            if (
              isLoopbackHost(parsedBase.hostname) ||
              !isLoopbackHost(parsedCandidate.hostname)
            ) {
              return parsedCandidate.origin;
            }
          }
        } catch {
          // Ignore malformed candidate URL
        }
      }
    }
  } catch {
    // Fall back to baseUrl origin if /api/info is unreachable
  }

  return fallbackOrigin;
}

function deriveShareTargets(uploadedFiles) {
  if (!Array.isArray(uploadedFiles) || uploadedFiles.length === 0) {
    return [];
  }
  const seen = new Set();
  const targets = [];

  for (const file of uploadedFiles) {
    if (!file || typeof file !== 'object') continue;
    const candidate =
      (typeof file.folder === 'string' && file.folder.trim()) ||
      (typeof file.relativePath === 'string' && file.relativePath.trim()) ||
      (typeof file.name === 'string' && file.name.trim()) ||
      '';
    if (candidate && !seen.has(candidate)) {
      seen.add(candidate);
      targets.push(candidate);
    }
  }

  return targets;
}

async function createShareLinkForUpload(options = {}) {
  const {
    baseUrl,
    uploadedFiles = [],
    pin = null,
    qrPin = null,
    qrExpire = '1h',
    qrMaxDownloads = null,
    qrSingleUse = false,
    fetchImpl = fetch,
    qrModule,
    requireFn,
    qrModulePath,
  } = options;

  const paths = deriveShareTargets(uploadedFiles);
  if (paths.length === 0) {
    throw new Error('Cannot create QR share link: no uploaded files found.');
  }

  const body = {
    mode: 'send',
    paths,
    expiresIn: qrExpire || '1h',
    requirePin: Boolean(qrPin),
  };
  if (qrPin) {
    body.pin = qrPin;
  }
  if (qrMaxDownloads !== null && qrMaxDownloads !== undefined) {
    body.maxDownloads = qrMaxDownloads;
  }
  if (qrSingleUse) {
    body.singleUse = true;
  }

  const response = await fetchImpl(`${baseUrl}/api/share-links`, {
    method: 'POST',
    headers: buildAuthHeaders(pin, {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    }),
    body: JSON.stringify(body),
  });

  const payload = await parseJsonResponse(
    response,
    'Failed to create share link',
  );

  const sharePath =
    payload && typeof payload.sharePath === 'string'
      ? payload.sharePath
      : payload && typeof payload.token === 'string'
        ? `/s/${payload.token}`
        : null;
  if (!sharePath) {
    throw new Error('Server response did not include a sharePath.');
  }

  const lanOrigin = await resolveLanOrigin({ baseUrl, pin, fetchImpl });
  const shareUrl = `${lanOrigin}${sharePath.startsWith('/') ? sharePath : `/${sharePath}`}`;

  const qrRenderOpts = {};
  if (Object.hasOwn(options, 'qrModule')) {
    qrRenderOpts.qrModule = qrModule;
  }
  if (requireFn) qrRenderOpts.requireFn = requireFn;
  if (qrModulePath) qrRenderOpts.qrModulePath = qrModulePath;

  const qrText = renderQrString(shareUrl, qrRenderOpts);

  const resolvedMaxDownloads =
    typeof payload.maxDownloads === 'number'
      ? payload.maxDownloads
      : payload.maxDownloads === null
        ? null
        : typeof qrMaxDownloads === 'number'
          ? qrMaxDownloads
          : qrSingleUse
            ? 1
            : null;
  const resolvedSingleUse =
    typeof payload.singleUse === 'boolean'
      ? payload.singleUse
      : Boolean(qrSingleUse || resolvedMaxDownloads === 1);

  return {
    id: payload.id || null,
    token: payload.token || null,
    sharePath,
    shareUrl,
    expiresIn: payload.expiresIn || qrExpire || '1h',
    expiresAt: payload.expiresAt || null,
    requirePin: Boolean(payload.requirePin),
    pin: payload.pin || null,
    maxDownloads: resolvedMaxDownloads,
    singleUse: resolvedSingleUse,
    qrText,
  };
}

const DEFAULT_WAIT_POLL_INTERVAL_MS = 1500;
const DEFAULT_EPHEMERAL_GRACE_DELAY_MS = 2000;
const TERMINAL_SHARE_STATUSES = new Set([
  'exhausted',
  'expired',
  'revoked',
  'unavailable',
]);

function parseTimestampMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string' && value.trim()) {
    const asNumber = Number(value.trim());
    if (Number.isFinite(asNumber)) {
      return asNumber;
    }
    const parsed = Date.parse(value.trim());
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return null;
}

function sleepAbortable(ms, signal = null) {
  const delay = Math.max(0, Number(ms) || 0);
  if (delay === 0) {
    return Promise.resolve(!(signal && signal.aborted));
  }
  if (signal && signal.aborted) {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (completed) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
      resolve(completed);
    };
    const onAbort = () => finish(false);
    const timer = setTimeout(() => finish(true), delay);
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

function encodeVaultPath(relPath) {
  return String(relPath)
    .replace(/^\/+/, '')
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

function normalizeShareLinkPollResponse(httpStatus, payload, context = {}) {
  const now = typeof context.now === 'number' ? context.now : Date.now();
  const contextMax =
    typeof context.maxDownloads === 'number'
      ? context.maxDownloads
      : context.singleUse
        ? 1
        : null;
  const contextExpiresAtMs = parseTimestampMs(context.expiresAt);
  const data = payload && typeof payload === 'object' ? payload : {};

  if (httpStatus === 404) {
    return {
      status: 'revoked',
      terminal: true,
      downloadCount: null,
      maxDownloads: contextMax,
    };
  }

  if (httpStatus === 410) {
    let status = null;
    if (
      typeof data.status === 'string' &&
      TERMINAL_SHARE_STATUSES.has(data.status)
    ) {
      status = data.status;
    } else if (contextExpiresAtMs !== null && now >= contextExpiresAtMs) {
      status = 'expired';
    } else if (typeof data.error === 'string' && /revok/i.test(data.error)) {
      status = 'revoked';
    } else if (typeof data.error === 'string' && /expir/i.test(data.error)) {
      status = 'expired';
    } else if (contextMax !== null) {
      status = 'exhausted';
    } else {
      status = 'revoked';
    }

    return {
      status,
      terminal: true,
      downloadCount:
        typeof data.downloadCount === 'number'
          ? data.downloadCount
          : status === 'exhausted'
            ? contextMax
            : null,
      maxDownloads: contextMax,
    };
  }

  if (httpStatus >= 200 && httpStatus < 300) {
    const maxDownloads =
      typeof data.maxDownloads === 'number'
        ? data.maxDownloads
        : data.singleUse
          ? 1
          : contextMax;
    const downloadCount =
      typeof data.downloadCount === 'number' ? data.downloadCount : 0;
    const expiresAtMs = parseTimestampMs(data.expiresAt) ?? contextExpiresAtMs;

    if (data.revoked === true) {
      return {
        status: 'revoked',
        terminal: true,
        downloadCount,
        maxDownloads,
      };
    }

    if (maxDownloads !== null && downloadCount >= maxDownloads) {
      return {
        status: 'exhausted',
        terminal: true,
        downloadCount,
        maxDownloads,
      };
    }

    if (expiresAtMs !== null && now >= expiresAtMs) {
      return {
        status: 'expired',
        terminal: true,
        downloadCount,
        maxDownloads,
      };
    }

    return {
      status: 'active',
      terminal: false,
      downloadCount,
      maxDownloads,
    };
  }

  return {
    status: 'error',
    terminal: false,
    httpStatus,
    error:
      (typeof data.error === 'string' && data.error) ||
      `Unexpected HTTP ${httpStatus}`,
  };
}

function parseSseEventBlock(block) {
  const lines = block.split(/\r?\n/);
  const dataLines = [];
  for (const line of lines) {
    if (!line || line.startsWith(':')) continue;
    if (line.startsWith('data:')) {
      dataLines.push(line.slice('data:'.length).trimStart());
    }
  }
  if (dataLines.length === 0) return null;
  const raw = dataLines.join('\n').trim();
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function consumeSseResponse(response, options = {}) {
  const { maxDownloads = null, onUpdate = null, signal = null } = options;
  const body = response && response.body;
  if (!body) {
    return null;
  }

  const decoder = new TextDecoder('utf-8');
  let buffer = '';

  const processBuffer = () => {
    const frames = buffer.split(/\r?\n\r?\n/);
    buffer = frames.pop() || '';
    for (const frame of frames) {
      const event = parseSseEventBlock(frame);
      if (!event || typeof event !== 'object') continue;
      const status = typeof event.status === 'string' ? event.status : null;
      if (!status) continue;
      const eventDownloadCount =
        typeof event.downloadCount === 'number' ? event.downloadCount : null;
      const eventMaxDownloads =
        typeof event.maxDownloads === 'number'
          ? event.maxDownloads
          : maxDownloads;

      if (TERMINAL_SHARE_STATUSES.has(status)) {
        return {
          status,
          downloadCount: eventDownloadCount,
          maxDownloads: eventMaxDownloads,
          source: 'sse',
        };
      }

      if (status === 'updated' && typeof onUpdate === 'function') {
        onUpdate({
          status: 'updated',
          downloadCount: eventDownloadCount,
          maxDownloads: eventMaxDownloads,
          source: 'sse',
        });
      }
    }
    return null;
  };

  if (typeof body.getReader === 'function') {
    const reader = body.getReader();
    try {
      while (true) {
        if (signal && signal.aborted) {
          return null;
        }
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const terminal = processBuffer();
        if (terminal) {
          try {
            await reader.cancel();
          } catch {
            // Ignore stream cancellation errors
          }
          return terminal;
        }
      }
      buffer += decoder.decode();
      return processBuffer();
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // Ignore releaseLock errors
      }
    }
  }

  if (typeof body[Symbol.asyncIterator] === 'function') {
    for await (const chunk of body) {
      if (signal && signal.aborted) {
        return null;
      }
      buffer +=
        typeof chunk === 'string'
          ? chunk
          : decoder.decode(chunk, { stream: true });
      const terminal = processBuffer();
      if (terminal) {
        if (typeof body.destroy === 'function') {
          try {
            body.destroy();
          } catch {
            // Ignore destroy errors
          }
        }
        return terminal;
      }
    }
    buffer += decoder.decode();
    return processBuffer();
  }

  return null;
}

async function waitForShareLinkConsumption(options = {}) {
  const {
    baseUrl,
    id = null,
    token = null,
    pin = null,
    maxDownloads = null,
    singleUse = false,
    expiresAt = null,
    pollIntervalMs = DEFAULT_WAIT_POLL_INTERVAL_MS,
    timeoutMs = null,
    signal = null,
    fetchImpl = fetch,
    onUpdate = null,
    nowFn = Date.now,
  } = options;

  const effectiveMaxDownloads =
    typeof maxDownloads === 'number' ? maxDownloads : singleUse ? 1 : null;
  const effectivePollMs = Math.max(
    10,
    Number(pollIntervalMs) || DEFAULT_WAIT_POLL_INTERVAL_MS,
  );

  const waitController = new AbortController();
  let abortReason = null;

  const onExternalAbort = () => {
    if (!abortReason) {
      abortReason = 'cancelled';
    }
    waitController.abort();
  };

  if (signal) {
    if (signal.aborted) {
      return {
        status: 'cancelled',
        downloadCount: null,
        maxDownloads: effectiveMaxDownloads,
        source: 'signal',
      };
    }
    signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  let timeoutTimer = null;
  if (
    typeof timeoutMs === 'number' &&
    Number.isFinite(timeoutMs) &&
    timeoutMs > 0
  ) {
    timeoutTimer = setTimeout(() => {
      if (!abortReason) {
        abortReason = 'timeout';
      }
      waitController.abort();
    }, timeoutMs);
  }

  const cleanupListeners = () => {
    if (timeoutTimer) {
      clearTimeout(timeoutTimer);
      timeoutTimer = null;
    }
    if (signal) {
      signal.removeEventListener('abort', onExternalAbort);
    }
  };

  try {
    // 1. Try SSE subscription first when share token is available
    if (token && !waitController.signal.aborted) {
      const sseController = new AbortController();
      const onWaitAbortForSse = () => sseController.abort();
      waitController.signal.addEventListener('abort', onWaitAbortForSse, {
        once: true,
      });

      try {
        const sseUrl = `${baseUrl}/api/share/${encodeURIComponent(token)}/events`;
        const sseRes = await fetchImpl(sseUrl, {
          method: 'GET',
          headers: buildAuthHeaders(pin, { Accept: 'text/event-stream' }),
          signal: sseController.signal,
        });

        const contentType =
          sseRes && sseRes.headers && typeof sseRes.headers.get === 'function'
            ? String(sseRes.headers.get('content-type') || '').toLowerCase()
            : '';

        if (sseRes && sseRes.ok && contentType.includes('text/event-stream')) {
          const sseResult = await consumeSseResponse(sseRes, {
            maxDownloads: effectiveMaxDownloads,
            onUpdate,
            signal: sseController.signal,
          });
          if (sseResult) {
            sseController.abort();
            return sseResult;
          }
        }
      } catch {
        // Fall through to polling fallback unless externally aborted / timed out
      } finally {
        waitController.signal.removeEventListener('abort', onWaitAbortForSse);
        sseController.abort();
      }
    }

    if (waitController.signal.aborted) {
      return {
        status: abortReason || 'cancelled',
        downloadCount: null,
        maxDownloads: effectiveMaxDownloads,
        source: abortReason === 'timeout' ? 'timeout' : 'signal',
      };
    }

    // 2. Fallback to polling GET /api/share-links/:id
    if (!id) {
      throw new Error(
        'Cannot poll share link status: server response did not include a share link id.',
      );
    }

    let lastReportedDownloads = 0;
    const pollUrl = `${baseUrl}/api/share-links/${encodeURIComponent(id)}`;

    while (!waitController.signal.aborted) {
      try {
        const res = await fetchImpl(pollUrl, {
          method: 'GET',
          headers: buildAuthHeaders(pin, { Accept: 'application/json' }),
          signal: waitController.signal,
        });

        let payload = null;
        try {
          if (res && typeof res.json === 'function') {
            payload = await res.json();
          } else if (res && typeof res.text === 'function') {
            const text = await res.text();
            payload = text && text.trim() ? JSON.parse(text) : null;
          }
        } catch {
          payload = null;
        }

        const normalized = normalizeShareLinkPollResponse(
          res ? res.status : 0,
          payload,
          {
            maxDownloads: effectiveMaxDownloads,
            singleUse,
            expiresAt,
            now: nowFn(),
          },
        );

        if (normalized.terminal) {
          return {
            status: normalized.status,
            downloadCount: normalized.downloadCount,
            maxDownloads: normalized.maxDownloads,
            source: 'poll',
          };
        }

        if (
          normalized.status === 'error' &&
          (normalized.httpStatus === 401 || normalized.httpStatus === 403)
        ) {
          throw new Error(
            `Share link status polling rejected (HTTP ${normalized.httpStatus}): ${normalized.error}`,
          );
        }

        if (
          normalized.status === 'active' &&
          typeof normalized.downloadCount === 'number' &&
          normalized.downloadCount > lastReportedDownloads
        ) {
          lastReportedDownloads = normalized.downloadCount;
          if (typeof onUpdate === 'function') {
            onUpdate({
              status: 'updated',
              downloadCount: normalized.downloadCount,
              maxDownloads: normalized.maxDownloads,
              source: 'poll',
            });
          }
        }
      } catch (err) {
        if (waitController.signal.aborted) {
          break;
        }
        if (
          err &&
          typeof err.message === 'string' &&
          err.message.startsWith('Share link status polling rejected')
        ) {
          throw err;
        }
        // Transient network error: wait and retry on next poll interval
      }

      const slept = await sleepAbortable(
        effectivePollMs,
        waitController.signal,
      );
      if (!slept) {
        break;
      }
    }

    return {
      status: abortReason || 'cancelled',
      downloadCount: lastReportedDownloads || null,
      maxDownloads: effectiveMaxDownloads,
      source: abortReason === 'timeout' ? 'timeout' : 'signal',
    };
  } finally {
    cleanupListeners();
  }
}

async function revokeShareLink(options = {}) {
  const { baseUrl, id, pin = null, fetchImpl = fetch, signal = null } = options;
  if (!id) {
    return { ok: false, status: null, error: 'Missing share link id' };
  }

  try {
    const response = await fetchImpl(
      `${baseUrl}/api/share-links/${encodeURIComponent(id)}`,
      {
        method: 'DELETE',
        headers: buildAuthHeaders(pin, { Accept: 'application/json' }),
        ...(signal ? { signal } : {}),
      },
    );
    const status = response ? response.status : null;
    if (response && (response.ok || status === 404 || status === 410)) {
      return { ok: true, status };
    }
    return {
      ok: false,
      status,
      error: `Failed to revoke share link (HTTP ${status})`,
    };
  } catch (err) {
    return {
      ok: false,
      status: null,
      error: err && err.message ? err.message : String(err),
    };
  }
}

async function deleteUploadedFiles(options = {}) {
  const {
    baseUrl,
    paths = [],
    pin = null,
    fetchImpl = fetch,
    signal = null,
  } = options;

  const deleted = [];
  const errors = [];

  for (const relPath of paths) {
    if (typeof relPath !== 'string' || !relPath.trim()) continue;
    const encoded = encodeVaultPath(relPath.trim());
    try {
      const response = await fetchImpl(`${baseUrl}/api/files/${encoded}`, {
        method: 'DELETE',
        headers: buildAuthHeaders(pin, { Accept: 'application/json' }),
        ...(signal ? { signal } : {}),
      });
      const status = response ? response.status : null;
      if (response && (response.ok || status === 404)) {
        deleted.push(relPath);
      } else {
        errors.push({
          path: relPath,
          status,
          error: `Failed to delete "${relPath}" (HTTP ${status})`,
        });
      }
    } catch (err) {
      errors.push({
        path: relPath,
        status: null,
        error: err && err.message ? err.message : String(err),
      });
    }
  }

  return { deleted, errors };
}

module.exports = {
  DEFAULT_SERVER_QR_PATH,
  DEFAULT_WAIT_POLL_INTERVAL_MS,
  DEFAULT_EPHEMERAL_GRACE_DELAY_MS,
  resolveQrCodeTerminal,
  renderQrString,
  resolveLanOrigin,
  deriveShareTargets,
  createShareLinkForUpload,
  normalizeShareLinkPollResponse,
  waitForShareLinkConsumption,
  revokeShareLink,
  deleteUploadedFiles,
  sleepAbortable,
};
