'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  buildAuthHeaders,
  parseErrorResponse,
  parseJsonResponse,
} = require('./httpHelpers');

const MAX_CLIPBOARD_BYTES = 256 * 1024;
const IMAGE_MIME_EXTENSIONS = Object.freeze({
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
});

let cachedOsClipboard = null;

function getOsClipboardHelpers(override = null) {
  if (override && typeof override === 'object') {
    return override;
  }
  if (!cachedOsClipboard) {
    const {
      readOsClipboard,
      writeOsClipboard,
      writeOsClipboardImage,
      probeOsClipboardCapabilities,
    } = require('../../server/lib/osClipboard');
    cachedOsClipboard = {
      readOsClipboard,
      writeOsClipboard,
      writeOsClipboardImage,
      probeOsClipboardCapabilities,
    };
  }
  return cachedOsClipboard;
}

function buildClipboardUnavailableMessage(
  caps,
  { includeTextFallback = false } = {},
) {
  const hint =
    caps && typeof caps.hint === 'string' && caps.hint.trim()
      ? caps.hint.trim()
      : '';
  let base;
  if (hint) {
    base = `Local OS clipboard is unavailable. ${hint}`;
  } else if (
    caps &&
    caps.platform === 'linux' &&
    caps.displayServer === 'none'
  ) {
    base =
      'Local OS clipboard is unavailable (no WAYLAND_DISPLAY or DISPLAY session detected).';
  } else {
    const platformLabel =
      caps && typeof caps.platform === 'string' && caps.platform
        ? caps.platform
        : process.platform;
    base = `Local OS clipboard is unavailable on this platform (${platformLabel}).`;
  }
  if (includeTextFallback) {
    return `${base} Pass -t "<text>" or pipe stdin with -t -.`;
  }
  return base;
}

function normalizeImageMimeType(rawContentType) {
  const cleaned = String(rawContentType || '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  if (Object.hasOwn(IMAGE_MIME_EXTENSIONS, cleaned)) {
    return cleaned;
  }
  return 'image/png';
}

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

async function readLocalOsClipboard(options = {}) {
  const {
    platform = process.platform,
    env = process.env,
    excludePasswords = true,
    osClipboard = null,
  } = options;
  const helpers = getOsClipboardHelpers(osClipboard);
  const caps = helpers.probeOsClipboardCapabilities({ platform, env });
  if (!caps || !caps.canRead) {
    throw new Error(
      buildClipboardUnavailableMessage(caps, { includeTextFallback: true }),
    );
  }

  const text = await helpers.readOsClipboard({
    platform,
    env,
    excludePasswords,
  });

  if (typeof text !== 'string' || text.length === 0) {
    throw new Error(
      'Local OS clipboard is empty (or contains concealed/excluded content). Copy text to your clipboard, or pass -t "<text>" or pipe stdin with -t -.',
    );
  }

  if (Buffer.byteLength(text, 'utf8') > MAX_CLIPBOARD_BYTES) {
    throw new Error('Clipboard text exceeds the 256 KiB limit.');
  }

  return text;
}

async function writeLocalOsClipboardText(text, options = {}) {
  const {
    platform = process.platform,
    env = process.env,
    osClipboard = null,
  } = options;

  if (typeof text !== 'string' || text.length === 0) {
    throw new Error('Clipboard text cannot be empty.');
  }

  const helpers = getOsClipboardHelpers(osClipboard);
  const caps = helpers.probeOsClipboardCapabilities({ platform, env });
  if (!caps || !caps.canWrite) {
    throw new Error(buildClipboardUnavailableMessage(caps));
  }

  const ok = await helpers.writeOsClipboard(text, { platform, env });
  if (!ok) {
    const hint =
      caps && typeof caps.hint === 'string' && caps.hint.trim()
        ? ` ${caps.hint.trim()}`
        : '';
    throw new Error(`Failed to write text to the local OS clipboard.${hint}`);
  }
  return true;
}

async function writeLocalOsClipboardImage(
  buffer,
  mimeType = 'image/png',
  options = {},
) {
  const {
    platform = process.platform,
    env = process.env,
    osClipboard = null,
  } = options;

  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new Error('Clipboard image data is empty.');
  }

  const helpers = getOsClipboardHelpers(osClipboard);
  const caps = helpers.probeOsClipboardCapabilities({ platform, env });
  if (!caps || !caps.canWriteImage) {
    throw new Error(buildClipboardUnavailableMessage(caps));
  }

  const normalizedMime = normalizeImageMimeType(mimeType);
  const ext = IMAGE_MIME_EXTENSIONS[normalizedMime] || 'png';
  let tmpDir = null;

  try {
    tmpDir = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'airbridge-cli-clip-'),
    );
    await fs.promises.chmod(tmpDir, 0o700).catch(() => {});
    const tmpFilePath = path.join(tmpDir, `clip.${ext}`);
    await fs.promises.writeFile(tmpFilePath, buffer);

    const ok = await helpers.writeOsClipboardImage(
      tmpFilePath,
      normalizedMime,
      { platform, env },
    );
    if (!ok) {
      const hint =
        caps && typeof caps.hint === 'string' && caps.hint.trim()
          ? ` ${caps.hint.trim()}`
          : '';
      throw new Error(
        `Failed to write image to the local OS clipboard.${hint}`,
      );
    }
    return true;
  } finally {
    if (tmpDir) {
      await fs.promises
        .rm(tmpDir, { recursive: true, force: true })
        .catch(() => {});
    }
  }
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
  const latestItem = items[0] || null;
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
    latestItem,
  };
}

async function fetchClipboardImage(options) {
  const { baseUrl, imageId, pin = null, fetchImpl = fetch } = options;

  const cleanedId = String(imageId || '').trim();
  if (!cleanedId) {
    throw new Error('Clipboard image ID is required.');
  }

  const headers = buildAuthHeaders(pin);
  const response = await fetchImpl(
    `${baseUrl}/api/clipboard/image/${encodeURIComponent(cleanedId)}`,
    {
      method: 'GET',
      headers,
    },
  );

  if (!response || !response.ok) {
    throw await parseErrorResponse(response, 'Clipboard image fetch failed');
  }

  const contentType =
    response.headers && typeof response.headers.get === 'function'
      ? response.headers.get('content-type')
      : '';
  const mimeType = normalizeImageMimeType(contentType);

  let buffer;
  if (typeof response.arrayBuffer === 'function') {
    buffer = Buffer.from(await response.arrayBuffer());
  } else if (typeof response.bytes === 'function') {
    buffer = Buffer.from(await response.bytes());
  } else {
    throw new Error('Clipboard image response did not provide binary data.');
  }

  if (buffer.length === 0) {
    throw new Error('Clipboard image response was empty.');
  }

  return {
    buffer,
    mimeType,
    size: buffer.length,
  };
}

module.exports = {
  readStdinText,
  readLocalOsClipboard,
  writeLocalOsClipboardText,
  writeLocalOsClipboardImage,
  pushClipboardText,
  fetchClipboardHistory,
  fetchClipboardImage,
};
