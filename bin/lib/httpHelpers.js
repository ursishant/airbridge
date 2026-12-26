'use strict';

function buildAuthHeaders(pin, extraHeaders = {}) {
  const headers = { ...extraHeaders };
  if (pin) {
    headers['X-AirBridge-Pin'] = pin;
  }
  return headers;
}

function parseRetryAfterMs(response) {
  if (
    !response ||
    !response.headers ||
    typeof response.headers.get !== 'function'
  ) {
    return null;
  }
  const raw = response.headers.get('retry-after');
  if (!raw) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }
  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    return Math.max(0, parsedDate - Date.now());
  }
  return null;
}

async function parseErrorResponse(response, fallbackMessage) {
  let payload = null;
  try {
    const contentType =
      response && response.headers && typeof response.headers.get === 'function'
        ? String(response.headers.get('content-type') || '')
        : '';

    if (
      contentType.toLowerCase().includes('application/json') &&
      typeof response.json === 'function'
    ) {
      payload = await response.json();
    } else if (response && typeof response.text === 'function') {
      const text = await response.text();
      const trimmed = typeof text === 'string' ? text.trim() : '';
      if (trimmed) {
        try {
          payload = JSON.parse(trimmed);
        } catch {
          payload = { error: trimmed.slice(0, 200) };
        }
      }
    } else if (response && typeof response.json === 'function') {
      payload = await response.json();
    }
  } catch {
    payload = null;
  }

  const status = response ? response.status : undefined;
  const reason =
    (payload && payload.error) || `${fallbackMessage} (HTTP ${status})`;
  const err = new Error(reason);
  err.statusCode = status;
  const retryAfterMs = parseRetryAfterMs(response);
  if (retryAfterMs !== null) {
    err.retryAfterMs = retryAfterMs;
  }
  return err;
}

async function parseJsonResponse(response, fallbackMessage) {
  if (!response || !response.ok) {
    throw await parseErrorResponse(response, fallbackMessage);
  }

  try {
    if (typeof response.json === 'function') {
      return await response.json();
    }
    if (typeof response.text === 'function') {
      const text = await response.text();
      const trimmed = typeof text === 'string' ? text.trim() : '';
      return trimmed ? JSON.parse(trimmed) : null;
    }
  } catch {
    return null;
  }

  return null;
}

function decorateForbiddenError(err) {
  if (!err || err.statusCode !== 403) {
    return err;
  }
  const msg = typeof err.message === 'string' ? err.message : String(err);
  if (/host access|device ownership/i.test(msg)) {
    return err;
  }
  const trimmed = msg.replace(/\.+$/, '');
  err.message = `${trimmed}. This action requires host access (run from the AirBridge host machine) or matching device ownership.`;
  return err;
}

module.exports = {
  buildAuthHeaders,
  parseErrorResponse,
  parseJsonResponse,
  decorateForbiddenError,
};
