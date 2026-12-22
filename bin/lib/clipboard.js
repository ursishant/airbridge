'use strict';

const os = require('node:os');
const { readJsonResponse } = require('./httpJson');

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

  const headers = {
    'Content-Type': 'application/json',
  };
  if (pin) {
    headers['X-AirBridge-Pin'] = pin;
  }

  const response = await fetchImpl(`${baseUrl}/api/clipboard`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      text,
      from: sender || os.hostname(),
    }),
  });

  return readJsonResponse(response, 'Clipboard sync failed with HTTP');
}

async function fetchClipboardHistory(options) {
  const { baseUrl, pin = null, fetchImpl = fetch } = options;

  const headers = {
    Accept: 'application/json',
  };
  if (pin) {
    headers['X-AirBridge-Pin'] = pin;
  }

  const response = await fetchImpl(`${baseUrl}/api/clipboard`, {
    method: 'GET',
    headers,
  });

  const payload = await readJsonResponse(
    response,
    'Clipboard fetch failed with HTTP',
  );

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

module.exports = {
  MAX_CLIPBOARD_BYTES,
  readStdinText,
  pushClipboardText,
  fetchClipboardHistory,
};
