'use strict';

const os = require('node:os');
const {
  buildAuthHeaders,
  parseJsonResponse,
  decorateForbiddenError,
} = require('./httpHelpers');

const MAX_CLIPBOARD_BYTES = 256 * 1024;

async function readStdinText(stdin = process.stdin) {
  const chunks = [];
  let total = 0;

  for await (const chunk of stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_CLIPBOARD_BYTES) {
      throw new Error('Clipboard text exceeds the 256 KiB limit.');
    }
    chunks.push(buf);
  }

  return Buffer.concat(chunks, total).toString('utf8');
}

async function pushClipboardText(options) {
  const {
    baseUrl,
    text,
    sender = os.hostname(),
    pin = null,
    fetchImpl = fetch,
  } = options;

  if (typeof text !== 'string' || text.length === 0) {
    throw new Error('Clipboard text cannot be empty.');
  }

  if (Buffer.byteLength(text, 'utf8') > MAX_CLIPBOARD_BYTES) {
    throw new Error('Clipboard text exceeds the 256 KiB limit.');
  }

  const headers = buildAuthHeaders(pin, {
    'Content-Type': 'application/json',
  });

  const response = await fetchImpl(`${baseUrl}/api/clipboard`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      text,
      from: sender || os.hostname(),
    }),
  });

  return parseJsonResponse(response, 'Clipboard sync failed');
}

async function fetchClipboardHistory(options) {
  const { baseUrl, pin = null, fetchImpl = fetch } = options;

  const headers = buildAuthHeaders(pin, {
    Accept: 'application/json',
  });

  const response = await fetchImpl(`${baseUrl}/api/clipboard`, {
    method: 'GET',
    headers,
  });

  const payload = await parseJsonResponse(response, 'Clipboard fetch failed');

  const items = Array.isArray(payload && payload.items) ? payload.items : [];
  const latest =
    items.find(
      (item) =>
        item &&
        item.kind !== 'image' &&
        typeof item.text === 'string' &&
        item.text.length > 0,
    ) || null;

  return {
    items,
    latest,
  };
}

async function deleteClipboardEntry(options) {
  const {
    baseUrl,
    id,
    pin = null,
    hostToken = null,
    fetchImpl = fetch,
  } = options;

  if (typeof id !== 'string' || !id.trim()) {
    throw new Error('Clipboard entry ID is required.');
  }

  const extraHeaders = {
    Accept: 'application/json',
  };
  if (hostToken) {
    extraHeaders['X-AirBridge-Host-Token'] = hostToken;
  }
  const headers = buildAuthHeaders(pin, extraHeaders);

  const response = await fetchImpl(
    `${baseUrl}/api/clipboard/${encodeURIComponent(id.trim())}`,
    {
      method: 'DELETE',
      headers,
    },
  );

  try {
    return await parseJsonResponse(response, 'Clipboard delete failed');
  } catch (err) {
    throw decorateForbiddenError(err);
  }
}

async function clearClipboardHistory(options) {
  const {
    baseUrl,
    includePinned = false,
    pin = null,
    hostToken = null,
    fetchImpl = fetch,
  } = options;

  const extraHeaders = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
  if (hostToken) {
    extraHeaders['X-AirBridge-Host-Token'] = hostToken;
  }
  const headers = buildAuthHeaders(pin, extraHeaders);

  const response = await fetchImpl(`${baseUrl}/api/clipboard/clear`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      includePinned: Boolean(includePinned),
    }),
  });

  try {
    return await parseJsonResponse(response, 'Clipboard clear failed');
  } catch (err) {
    throw decorateForbiddenError(err);
  }
}

module.exports = {
  readStdinText,
  pushClipboardText,
  fetchClipboardHistory,
  deleteClipboardEntry,
  clearClipboardHistory,
};
