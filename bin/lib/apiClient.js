'use strict';

function buildHeaders(pin, extraHeaders = {}) {
  const headers =
    extraHeaders && typeof extraHeaders === 'object' ? { ...extraHeaders } : {};
  if (pin) {
    headers['X-AirBridge-Pin'] = pin;
  }
  return headers;
}

function isAllowedStatus(status, allowedStatuses) {
  if (!allowedStatuses) return false;
  if (Array.isArray(allowedStatuses)) {
    return allowedStatuses.includes(status);
  }
  if (allowedStatuses instanceof Set) {
    return allowedStatuses.has(status);
  }
  return false;
}

async function parseErrorResponse(
  response,
  fallbackMessage = 'Request failed',
) {
  let payload = null;
  try {
    const contentType =
      response.headers && typeof response.headers.get === 'function'
        ? String(response.headers.get('content-type') || '').toLowerCase()
        : '';
    if (
      contentType.includes('application/json') ||
      (typeof response.text !== 'function' &&
        typeof response.json === 'function')
    ) {
      if (typeof response.json === 'function') {
        payload = await response.json();
      }
    } else if (typeof response.text === 'function') {
      const text = await response.text();
      if (text) {
        try {
          payload = JSON.parse(text);
        } catch {
          const trimmed = text.trim().slice(0, 200);
          if (trimmed) {
            payload = { error: trimmed };
          }
        }
      }
    }
  } catch {
    payload = null;
  }

  const reason =
    (payload && payload.error) ||
    `${fallbackMessage} (HTTP ${response.status})`;
  const err = new Error(reason);
  err.statusCode = response.status;
  return err;
}

async function requestRaw(options = {}) {
  const {
    url,
    method = 'GET',
    pin = null,
    headers = {},
    body,
    signal = null,
    fetchImpl = fetch,
    fallbackMessage = 'Request failed',
    decorateError = null,
    allowedStatuses = null,
  } = options;

  const init = {
    method,
    headers: buildHeaders(pin, headers),
  };
  if (body !== undefined) {
    init.body = body;
  }
  if (signal) {
    init.signal = signal;
  }

  const response = await fetchImpl(url, init);
  if (!response) {
    throw new Error(fallbackMessage);
  }

  if (!response.ok && !isAllowedStatus(response.status, allowedStatuses)) {
    const err = await parseErrorResponse(response, fallbackMessage);
    if (typeof decorateError === 'function') {
      decorateError(err, response);
    }
    throw err;
  }

  return response;
}

async function requestJson(options = {}) {
  const { invalidJsonMessage = null, ...rawOptions } = options;
  const response = await requestRaw(rawOptions);

  try {
    return await response.json();
  } catch {
    if (invalidJsonMessage) {
      throw new Error(invalidJsonMessage);
    }
    return null;
  }
}

module.exports = {
  buildHeaders,
  parseErrorResponse,
  requestRaw,
  requestJson,
};
