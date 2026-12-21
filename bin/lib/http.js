'use strict';

function buildAuthHeaders(pin = null, extraHeaders = null) {
  const headers = {};
  if (extraHeaders && typeof extraHeaders === 'object') {
    for (const [key, value] of Object.entries(extraHeaders)) {
      if (value !== undefined && value !== null) {
        headers[key] = String(value);
      }
    }
  }
  if (pin) {
    headers['X-AirBridge-Pin'] = String(pin);
  }
  return headers;
}

function createHttpError(status, payload, fallbackMessage) {
  let message = fallbackMessage;

  if (payload && typeof payload === 'object') {
    if (payload.requiresApproval) {
      message =
        'Host approval is required by Office Security (requireApproval). ' +
        'Approve this device in a browser session on the host before using CLI read commands.';
    } else if (payload.requiresPin) {
      message =
        `${payload.error || 'Office Space is protected by Room PIN'}. ` +
        'Pass --pin <pin> to authenticate.';
    } else if (typeof payload.error === 'string' && payload.error.trim().length > 0) {
      message = payload.error;
    }
  }

  const err = new Error(message);
  err.statusCode = status;
  if (payload && typeof payload === 'object') {
    err.payload = payload;
    if (payload.requiresApproval) err.requiresApproval = true;
    if (payload.requiresPin) err.requiresPin = true;
  }
  return err;
}

async function parseJsonSafe(response) {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

module.exports = {
  buildAuthHeaders,
  createHttpError,
  parseJsonSafe,
};
