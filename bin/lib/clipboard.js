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
const MAX_CLIPBOARD_IMAGE_BYTES = 10 * 1024 * 1024;
const IMAGE_MIME_EXTENSIONS = Object.freeze({
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
});

let cachedOsClipboard = null;
let cachedClipboardImages = null;

function getClipboardImageHelpers() {
  if (!cachedClipboardImages) {
    const {
      detectImageFormat,
      MAX_CLIPBOARD_IMAGE_BYTES: serverMaxBytes,
    } = require('../../server/lib/clipboardImages');
    cachedClipboardImages = {
      detectImageFormat,
      maxImageBytes:
        Number.isFinite(serverMaxBytes) && serverMaxBytes > 0
          ? serverMaxBytes
          : MAX_CLIPBOARD_IMAGE_BYTES,
    };
  }
  return cachedClipboardImages;
}

function validateClipboardImageBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new Error('Clipboard image data is empty.');
  }
  const { detectImageFormat, maxImageBytes } = getClipboardImageHelpers();
  if (buffer.length > maxImageBytes) {
    throw new Error('Clipboard image exceeds the maximum allowed size.');
  }
  const detected = detectImageFormat(buffer);
  if (!detected || !Object.hasOwn(IMAGE_MIME_EXTENSIONS, detected.mimeType)) {
    throw new Error(
      'Clipboard image data is not a supported image format (PNG, JPEG, WebP, or GIF).',
    );
  }
  return {
    mimeType: detected.mimeType,
    ext: IMAGE_MIME_EXTENSIONS[detected.mimeType],
  };
}

function writeBufferToStream(destinationStream, buffer) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      cleanup();
      reject(err);
    };
    const onFinish = () => {
      cleanup();
      resolve();
    };
    const cleanup = () => {
      destinationStream.off('error', onError);
      destinationStream.off('finish', onFinish);
    };
    destinationStream.once('error', onError);
    destinationStream.once('finish', onFinish);
    destinationStream.end(buffer);
  });
}

async function writePrivateTempFile(filePath, buffer) {
  const fileStream = fs.createWriteStream(filePath, {
    flags: 'wx',
    mode: 0o600,
  });
  try {
    await writeBufferToStream(fileStream, buffer);
  } catch (err) {
    if (!fileStream.destroyed) {
      fileStream.destroy();
    }
    throw err;
  }
}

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

  const { mimeType: validatedMime, ext } = validateClipboardImageBuffer(buffer);
  let tmpDir = null;

  try {
    tmpDir = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'airbridge-cli-clip-'),
    );
    await fs.promises.chmod(tmpDir, 0o700).catch(() => {});
    const tmpFilePath = path.join(tmpDir, `clip.${ext}`);
    await writePrivateTempFile(tmpFilePath, buffer);

    const ok = await helpers.writeOsClipboardImage(tmpFilePath, validatedMime, {
      platform,
      env,
    });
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

  const { mimeType } = validateClipboardImageBuffer(buffer);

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
