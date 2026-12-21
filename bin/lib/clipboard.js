'use strict';

const os = require('node:os');
const { buildAuthHeaders, createHttpError, parseJsonSafe } = require('./http');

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
    headers: extraHeaders = null,
  } = options;

  if (typeof text !== 'string' || text.length === 0) {
    throw new Error('Clipboard text cannot be empty.');
  }

  if (Buffer.byteLength(text, 'utf8') > MAX_CLIPBOARD_BYTES) {
    throw new Error('Clipboard text exceeds the 256 KiB limit.');
  }

  const headers = buildAuthHeaders(pin, {
    'Content-Type': 'application/json',
    ...(extraHeaders || {}),
  });

  const response = await fetchImpl(`${baseUrl}/api/clipboard`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      text,
      from: sender || os.hostname(),
    }),
  });

  const payload = await parseJsonSafe(response);

  if (!response.ok) {
    throw createHttpError(
      response.status,
      payload,
      `Clipboard sync failed with HTTP ${response.status}`
    );
  }

  return payload;
}

async function fetchClipboardHistory(options) {
  const {
    baseUrl,
    pin = null,
    fetchImpl = fetch,
    headers: extraHeaders = null,
  } = options;

  const headers = buildAuthHeaders(pin, {
    Accept: 'application/json',
    ...(extraHeaders || {}),
  });

  const response = await fetchImpl(`${baseUrl}/api/clipboard`, {
    method: 'GET',
    headers,
  });

  const payload = await parseJsonSafe(response);

  if (!response.ok) {
    throw createHttpError(
      response.status,
      payload,
      `Failed to fetch clipboard history with HTTP ${response.status}`
    );
  }

  const items = Array.isArray(payload && payload.items) ? payload.items : [];
  const latestTextItem = items.find(
    (item) => item && item.kind !== 'image' && typeof item.text === 'string' && item.text.length > 0
  ) || null;
  const latest = latestTextItem || items[0] || null;

  return {
    items,
    latest,
  };
}

module.exports = {
  MAX_CLIPBOARD_BYTES,
  readStdinText,
  pushClipboardText,
  fetchClipboardHistory,
};
