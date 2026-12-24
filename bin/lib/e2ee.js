'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const ABENC_MAGIC = Buffer.from([0x41, 0x42, 0x45, 0x4e, 0x43, 0x31]); // "ABENC1"
const ABENC2_MAGIC = Buffer.from([0x41, 0x42, 0x45, 0x4e, 0x43, 0x32]); // "ABENC2"
const SALT_BYTES = 16;
const IV_BYTES = 12;
const HEADER_BYTES = ABENC_MAGIC.length + SALT_BYTES + IV_BYTES; // 34 bytes
const ABENC2_HEADER_BYTES = ABENC2_MAGIC.length + SALT_BYTES + IV_BYTES + 4; // 38 bytes
const ABENC2_MIN_CHUNK_SIZE = 1024;
const ABENC2_MAX_CHUNK_SIZE = 64 * 1024 * 1024;
const GCM_TAG_BYTES = 16;
const PBKDF2_ITERATIONS = 310000;
const KEY_BYTES = 32;
const MAX_METADATA_BYTES = 64 * 1024;
const STREAM_CHUNK_BYTES = 64 * 1024;

const MIME_BY_EXT = Object.freeze({
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.xml': 'application/xml',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.ts': 'text/typescript',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.tar': 'application/x-tar',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
});

function isEncryptedPayloadFilename(filename) {
  return String(filename || '')
    .trim()
    .toLowerCase()
    .endsWith('.abenc');
}

function stripEncryptedExtension(filename) {
  const trimmed = String(filename || '').trim();
  if (trimmed.toLowerCase().endsWith('.abenc') && trimmed.length > 6) {
    return trimmed.slice(0, -6);
  }
  return trimmed;
}

function getEncryptedFilename(filename) {
  const trimmed = String(filename || '').trim();
  if (isEncryptedPayloadFilename(trimmed)) {
    return trimmed;
  }
  return `${trimmed || 'file'}.abenc`;
}

function getEncryptedRelativePath(relPath) {
  const trimmed = String(relPath || '').trim();
  if (isEncryptedPayloadFilename(trimmed)) {
    return trimmed;
  }
  return `${trimmed || 'file'}.abenc`;
}

function inferMimeType(filename) {
  const ext = path.extname(String(filename || '')).toLowerCase();
  return MIME_BY_EXT[ext] || 'application/octet-stream';
}

function detectAbencFormat(buf) {
  if (!buf || buf.length < ABENC_MAGIC.length) return null;
  let isV1 = true;
  let isV2 = true;
  for (let i = 0; i < ABENC_MAGIC.length; i += 1) {
    if (buf[i] !== ABENC_MAGIC[i]) isV1 = false;
    if (buf[i] !== ABENC2_MAGIC[i]) isV2 = false;
  }
  if (isV2) return 'ABENC2';
  if (isV1) return 'ABENC1';
  return null;
}

function hasAbencMagic(buf) {
  return detectAbencFormat(buf) !== null;
}

function validateAbenc2ChunkSize(chunkSize) {
  if (
    !Number.isInteger(chunkSize) ||
    chunkSize < ABENC2_MIN_CHUNK_SIZE ||
    chunkSize > ABENC2_MAX_CHUNK_SIZE
  ) {
    throw new Error('Invalid ABENC2 chunk size');
  }
  return chunkSize;
}

function deriveAbenc2ChunkNonce(baseNonce, chunkIndex) {
  const nonce = Buffer.from(baseNonce);
  let idx = BigInt(chunkIndex);
  for (let i = IV_BYTES - 1; i >= 4; i -= 1) {
    nonce[i] ^= Number(idx & 0xffn);
    idx >>= 8n;
  }
  return nonce;
}

function buildAbenc2Aad(header, chunkIndex, isFinal) {
  const aad = Buffer.alloc(ABENC2_HEADER_BYTES + 8 + 1);
  header.copy(aad, 0, 0, ABENC2_HEADER_BYTES);
  aad.writeBigUInt64BE(BigInt(chunkIndex), ABENC2_HEADER_BYTES);
  aad[ABENC2_HEADER_BYTES + 8] = isFinal ? 1 : 0;
  return aad;
}

function decryptAbenc2Frame(
  frameBuf,
  key,
  header,
  baseNonce,
  chunkIndex,
  isFinal,
) {
  if (frameBuf.length < GCM_TAG_BYTES) {
    throw new Error('Invalid or truncated encrypted payload');
  }
  const ciphertext = frameBuf.subarray(0, frameBuf.length - GCM_TAG_BYTES);
  const authTag = frameBuf.subarray(frameBuf.length - GCM_TAG_BYTES);
  try {
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      key,
      deriveAbenc2ChunkNonce(baseNonce, chunkIndex),
      { authTagLength: GCM_TAG_BYTES },
    );
    decipher.setAAD(buildAbenc2Aad(header, chunkIndex, isFinal));
    decipher.setAuthTag(authTag);
    const p1 = decipher.update(ciphertext);
    const p2 = decipher.final();
    return p2.length > 0 ? Buffer.concat([p1, p2]) : p1;
  } catch {
    throw new Error('Incorrect passphrase or tampered encrypted file');
  }
}

function encodeMetadata(name, mimeType) {
  return Buffer.from(
    JSON.stringify({
      name: typeof name === 'string' && name.length > 0 ? name : 'file',
      mimeType:
        typeof mimeType === 'string' && mimeType.length > 0
          ? mimeType
          : 'application/octet-stream',
    }),
    'utf8',
  );
}

function deriveAesGcmKey(passphrase, salt) {
  return new Promise((resolve, reject) => {
    crypto.pbkdf2(
      Buffer.from(passphrase, 'utf8'),
      salt,
      PBKDF2_ITERATIONS,
      KEY_BYTES,
      'sha256',
      (err, derivedKey) => {
        if (err) {
          reject(err);
          return;
        }
        resolve(derivedKey);
      },
    );
  });
}

function getEncryptedSize(plaintextSize, name, mimeType) {
  const baseSize = Math.max(0, Number(plaintextSize) || 0);
  if (isEncryptedPayloadFilename(name)) {
    return baseSize;
  }
  const metaBytes = encodeMetadata(name, mimeType);
  return HEADER_BYTES + 4 + metaBytes.length + baseSize + GCM_TAG_BYTES;
}

/**
 * Encrypts a Buffer using ABENC1 (PBKDF2-SHA256 310,000 iterations + AES-256-GCM).
 * Matches frontend/src/utils/e2ee.ts byte-for-byte.
 */
async function encryptBufferAesGcm(plaintextInput, passphrase, options = {}) {
  if (typeof passphrase !== 'string' || passphrase.length === 0) {
    throw new Error('Passphrase is required to encrypt');
  }

  const name =
    typeof options.name === 'string' && options.name.length > 0
      ? options.name
      : 'file';
  const mimeType =
    typeof options.mimeType === 'string' && options.mimeType.length > 0
      ? options.mimeType
      : inferMimeType(name);

  const plaintextBuf = Buffer.isBuffer(plaintextInput)
    ? plaintextInput
    : Buffer.from(plaintextInput);

  const salt = crypto.randomBytes(SALT_BYTES);
  const iv = crypto.randomBytes(IV_BYTES);
  const header = Buffer.concat([ABENC_MAGIC, salt, iv], HEADER_BYTES);

  const key = await deriveAesGcmKey(passphrase, salt);
  const metaBytes = encodeMetadata(name, mimeType);
  const metaLenBuf = Buffer.alloc(4);
  metaLenBuf.writeUInt32BE(metaBytes.length, 0);

  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv, {
    authTagLength: GCM_TAG_BYTES,
  });
  cipher.setAAD(header);

  const c1 = cipher.update(metaLenBuf);
  const c2 = cipher.update(metaBytes);
  const c3 = cipher.update(plaintextBuf);
  const c4 = cipher.final();
  const authTag = cipher.getAuthTag();

  return Buffer.concat([header, c1, c2, c3, c4, authTag]);
}

function writeStreamChunk(stream, buf) {
  if (!buf || buf.length === 0) return Promise.resolve();
  if (stream.write(buf)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onError = (err) => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      stream.off('drain', onDrain);
      stream.off('error', onError);
    };
    stream.once('drain', onDrain);
    stream.once('error', onError);
  });
}

function closeWriteStream(stream) {
  return new Promise((resolve, reject) => {
    const onFinish = () => {
      cleanup();
      resolve();
    };
    const onError = (err) => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      stream.off('finish', onFinish);
      stream.off('error', onError);
    };
    stream.once('finish', onFinish);
    stream.once('error', onError);
    stream.end();
  });
}

/**
 * Streams a local file through ABENC1 AES-256-GCM encryption to outputPath.
 */
async function encryptFileAesGcm(
  inputPath,
  outputPath,
  passphrase,
  options = {},
) {
  if (typeof passphrase !== 'string' || passphrase.length === 0) {
    throw new Error('Passphrase is required to encrypt');
  }

  const name =
    typeof options.name === 'string' && options.name.length > 0
      ? options.name
      : path.basename(inputPath) || 'file';
  const mimeType =
    typeof options.mimeType === 'string' && options.mimeType.length > 0
      ? options.mimeType
      : inferMimeType(name);

  const salt = crypto.randomBytes(SALT_BYTES);
  const iv = crypto.randomBytes(IV_BYTES);
  const header = Buffer.concat([ABENC_MAGIC, salt, iv], HEADER_BYTES);

  const key = await deriveAesGcmKey(passphrase, salt);
  const metaBytes = encodeMetadata(name, mimeType);
  const metaLenBuf = Buffer.alloc(4);
  metaLenBuf.writeUInt32BE(metaBytes.length, 0);

  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv, {
    authTagLength: GCM_TAG_BYTES,
  });
  cipher.setAAD(header);

  let outFh = null;
  let outStream = null;
  let inStream = null;
  let createdOutputFile = false;
  let writtenBytes = 0;

  try {
    outFh = await fs.promises.open(outputPath, 'wx', 0o600);
    createdOutputFile = true;
    outStream = outFh.createWriteStream();
    outFh = null;
    inStream = fs.createReadStream(inputPath, {
      highWaterMark: STREAM_CHUNK_BYTES,
    });
    await writeStreamChunk(outStream, header);
    writtenBytes += header.length;

    const encMetaLen = cipher.update(metaLenBuf);
    if (encMetaLen.length > 0) {
      await writeStreamChunk(outStream, encMetaLen);
      writtenBytes += encMetaLen.length;
    }

    const encMeta = cipher.update(metaBytes);
    if (encMeta.length > 0) {
      await writeStreamChunk(outStream, encMeta);
      writtenBytes += encMeta.length;
    }

    for await (const chunk of inStream) {
      const encChunk = cipher.update(chunk);
      if (encChunk.length > 0) {
        await writeStreamChunk(outStream, encChunk);
        writtenBytes += encChunk.length;
      }
    }

    const finalChunk = cipher.final();
    if (finalChunk.length > 0) {
      await writeStreamChunk(outStream, finalChunk);
      writtenBytes += finalChunk.length;
    }

    const authTag = cipher.getAuthTag();
    await writeStreamChunk(outStream, authTag);
    writtenBytes += authTag.length;

    await closeWriteStream(outStream);

    return {
      outputPath,
      size: writtenBytes,
      encryptedName: getEncryptedFilename(name),
    };
  } catch (err) {
    if (outFh) {
      await outFh.close().catch(() => {});
    }
    if (inStream && !inStream.destroyed) {
      inStream.destroy();
    }
    if (outStream && !outStream.destroyed) {
      outStream.destroy();
    }
    if (createdOutputFile) {
      await fs.promises.unlink(outputPath).catch(() => {});
    }
    throw err;
  }
}

function parseMetadataJson(metaBuf, fallbackName) {
  let parsedName = stripEncryptedExtension(fallbackName) || 'decrypted-file';
  let parsedMime = 'application/octet-stream';
  try {
    const meta = JSON.parse(metaBuf.toString('utf8'));
    if (typeof meta?.name === 'string' && meta.name.trim()) {
      parsedName = meta.name.trim();
    }
    if (typeof meta?.mimeType === 'string' && meta.mimeType.trim()) {
      parsedMime = meta.mimeType.trim();
    }
  } catch {
    // Keep sanitized fallback metadata if JSON parse fails
  }
  return { name: parsedName, mimeType: parsedMime };
}

async function decryptAbenc2Buffer(raw, passphrase, fallbackName) {
  if (raw.length < ABENC2_HEADER_BYTES + 4) {
    throw new Error('Invalid or truncated encrypted payload');
  }

  const header = raw.subarray(0, ABENC2_HEADER_BYTES);
  const salt = header.subarray(
    ABENC2_MAGIC.length,
    ABENC2_MAGIC.length + SALT_BYTES,
  );
  const baseNonce = header.subarray(
    ABENC2_MAGIC.length + SALT_BYTES,
    ABENC2_MAGIC.length + SALT_BYTES + IV_BYTES,
  );
  const chunkSize = validateAbenc2ChunkSize(
    header.readUInt32BE(ABENC2_MAGIC.length + SALT_BYTES + IV_BYTES),
  );
  const metaCipherLen = raw.readUInt32BE(ABENC2_HEADER_BYTES);
  if (
    metaCipherLen < GCM_TAG_BYTES ||
    metaCipherLen > MAX_METADATA_BYTES + GCM_TAG_BYTES
  ) {
    throw new Error('Corrupted encrypted metadata length');
  }

  const prefixBytesLength = ABENC2_HEADER_BYTES + 4 + metaCipherLen;
  if (raw.length < prefixBytesLength + GCM_TAG_BYTES) {
    throw new Error('Invalid or truncated encrypted payload');
  }

  const key = await deriveAesGcmKey(passphrase, salt);
  const metaCipherBuf = raw.subarray(
    ABENC2_HEADER_BYTES + 4,
    prefixBytesLength,
  );
  const metaPlain = decryptAbenc2Frame(
    metaCipherBuf,
    key,
    header,
    baseNonce,
    0,
    false,
  );
  const { name, mimeType } = parseMetadataJson(metaPlain, fallbackName);

  const encryptedFrameSize = chunkSize + GCM_TAG_BYTES;
  const plainChunks = [];
  let offset = prefixBytesLength;
  let chunkIndex = 1;
  while (offset < raw.length) {
    const remaining = raw.length - offset;
    const isFinal = remaining <= encryptedFrameSize;
    const frameLen = isFinal ? remaining : encryptedFrameSize;
    const frameBuf = raw.subarray(offset, offset + frameLen);
    const plainChunk = decryptAbenc2Frame(
      frameBuf,
      key,
      header,
      baseNonce,
      chunkIndex,
      isFinal,
    );
    if (plainChunk.length > 0) {
      plainChunks.push(plainChunk);
    }
    offset += frameLen;
    chunkIndex += 1;
  }

  return {
    name,
    mimeType,
    bytes:
      plainChunks.length === 1 ? plainChunks[0] : Buffer.concat(plainChunks),
  };
}

/**
 * Decrypts an ABENC1 or ABENC2 AES-256-GCM Buffer and returns { name, mimeType, bytes }.
 * Matches frontend/src/utils/e2ee.ts byte-for-byte.
 */
async function decryptBufferAesGcm(
  encryptedInput,
  passphrase,
  fallbackName = 'decrypted-file',
) {
  if (typeof passphrase !== 'string' || passphrase.length === 0) {
    throw new Error('Passphrase is required to decrypt');
  }

  const raw = Buffer.isBuffer(encryptedInput)
    ? encryptedInput
    : Buffer.from(encryptedInput);
  if (raw.length < ABENC_MAGIC.length) {
    throw new Error('Invalid or truncated encrypted payload');
  }

  const format = detectAbencFormat(raw);
  if (!format) {
    throw new Error('Unsupported encrypted file format');
  }
  if (format === 'ABENC2') {
    return decryptAbenc2Buffer(raw, passphrase, fallbackName);
  }
  if (raw.length < HEADER_BYTES + GCM_TAG_BYTES) {
    throw new Error('Invalid or truncated encrypted payload');
  }

  const header = raw.subarray(0, HEADER_BYTES);
  const salt = raw.subarray(
    ABENC_MAGIC.length,
    ABENC_MAGIC.length + SALT_BYTES,
  );
  const iv = raw.subarray(ABENC_MAGIC.length + SALT_BYTES, HEADER_BYTES);
  const ciphertext = raw.subarray(HEADER_BYTES, raw.length - GCM_TAG_BYTES);
  const authTag = raw.subarray(raw.length - GCM_TAG_BYTES);

  let plainBytes;
  try {
    const key = await deriveAesGcmKey(passphrase, salt);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv, {
      authTagLength: GCM_TAG_BYTES,
    });
    decipher.setAAD(header);
    decipher.setAuthTag(authTag);
    const p1 = decipher.update(ciphertext);
    const p2 = decipher.final();
    plainBytes = Buffer.concat([p1, p2]);
  } catch {
    throw new Error('Incorrect passphrase or tampered encrypted file');
  }

  if (plainBytes.length < 4) {
    throw new Error('Corrupted encrypted metadata');
  }

  const metaLen = plainBytes.readUInt32BE(0);
  if (metaLen > plainBytes.length - 4 || metaLen > MAX_METADATA_BYTES) {
    throw new Error('Corrupted encrypted metadata length');
  }

  const { name, mimeType } = parseMetadataJson(
    plainBytes.subarray(4, 4 + metaLen),
    fallbackName,
  );

  return {
    name,
    mimeType,
    bytes: plainBytes.subarray(4 + metaLen),
  };
}

async function readExactBytes(fh, length, position) {
  const buf = Buffer.alloc(length);
  let totalRead = 0;
  while (totalRead < length) {
    const { bytesRead } = await fh.read(
      buf,
      totalRead,
      length - totalRead,
      position + totalRead,
    );
    if (bytesRead <= 0) {
      throw new Error('Invalid or truncated encrypted payload');
    }
    totalRead += bytesRead;
  }
  return buf;
}

/**
 * Streams an ABENC1 or ABENC2 encrypted file through AES-256-GCM decryption into tempOutputPath.
 * Authenticates all GCM tags before resolving.
 * Always deletes tempOutputPath on any error so unauthenticated plaintext is never left behind.
 */
async function decryptFileAesGcm(
  encryptedFilePath,
  tempOutputPath,
  passphrase,
  fallbackName = 'decrypted-file',
) {
  if (typeof passphrase !== 'string' || passphrase.length === 0) {
    throw new Error('Passphrase is required to decrypt');
  }

  let fh = null;
  let outFh = null;
  let outStream = null;
  let inStream = null;
  let createdOutputFile = false;

  try {
    fh = await fs.promises.open(encryptedFilePath, 'r');
    const stat = await fh.stat();
    const totalSize = stat.size;
    if (totalSize < ABENC_MAGIC.length) {
      throw new Error('Invalid or truncated encrypted payload');
    }

    const magicBuf = await readExactBytes(fh, ABENC_MAGIC.length, 0);
    const format = detectAbencFormat(magicBuf);
    if (!format) {
      throw new Error('Unsupported encrypted file format');
    }

    if (format === 'ABENC2') {
      if (totalSize < ABENC2_HEADER_BYTES + 4) {
        throw new Error('Invalid or truncated encrypted payload');
      }
      const prefixHead = await readExactBytes(fh, ABENC2_HEADER_BYTES + 4, 0);
      const header = prefixHead.subarray(0, ABENC2_HEADER_BYTES);
      const salt = header.subarray(
        ABENC2_MAGIC.length,
        ABENC2_MAGIC.length + SALT_BYTES,
      );
      const baseNonce = header.subarray(
        ABENC2_MAGIC.length + SALT_BYTES,
        ABENC2_MAGIC.length + SALT_BYTES + IV_BYTES,
      );
      const chunkSize = validateAbenc2ChunkSize(
        header.readUInt32BE(ABENC2_MAGIC.length + SALT_BYTES + IV_BYTES),
      );
      const metaCipherLen = prefixHead.readUInt32BE(ABENC2_HEADER_BYTES);
      if (
        metaCipherLen < GCM_TAG_BYTES ||
        metaCipherLen > MAX_METADATA_BYTES + GCM_TAG_BYTES
      ) {
        throw new Error('Corrupted encrypted metadata length');
      }
      const prefixBytesLength = ABENC2_HEADER_BYTES + 4 + metaCipherLen;
      if (totalSize < prefixBytesLength + GCM_TAG_BYTES) {
        throw new Error('Invalid or truncated encrypted payload');
      }

      const key = await deriveAesGcmKey(passphrase, salt);
      const metaCipherBuf = await readExactBytes(
        fh,
        metaCipherLen,
        ABENC2_HEADER_BYTES + 4,
      );
      const metaPlain = decryptAbenc2Frame(
        metaCipherBuf,
        key,
        header,
        baseNonce,
        0,
        false,
      );
      const parsedMeta = parseMetadataJson(metaPlain, fallbackName);

      outFh = await fs.promises.open(tempOutputPath, 'wx', 0o600);
      createdOutputFile = true;
      outStream = outFh.createWriteStream();
      outFh = null;

      const encryptedFrameSize = chunkSize + GCM_TAG_BYTES;
      let offset = prefixBytesLength;
      let chunkIndex = 1;
      let plaintextBytesWritten = 0;

      while (offset < totalSize) {
        const remaining = totalSize - offset;
        const isFinal = remaining <= encryptedFrameSize;
        const frameLen = isFinal ? remaining : encryptedFrameSize;
        const frameBuf = await readExactBytes(fh, frameLen, offset);
        const plainChunk = decryptAbenc2Frame(
          frameBuf,
          key,
          header,
          baseNonce,
          chunkIndex,
          isFinal,
        );
        if (plainChunk.length > 0) {
          await writeStreamChunk(outStream, plainChunk);
          plaintextBytesWritten += plainChunk.length;
        }
        offset += frameLen;
        chunkIndex += 1;
      }

      await fh.close();
      fh = null;
      await closeWriteStream(outStream);
      outStream = null;

      return {
        name: parsedMeta.name,
        mimeType: parsedMeta.mimeType,
        size: plaintextBytesWritten,
        tempPath: tempOutputPath,
      };
    }

    if (totalSize < HEADER_BYTES + GCM_TAG_BYTES) {
      throw new Error('Invalid or truncated encrypted payload');
    }

    const header = await readExactBytes(fh, HEADER_BYTES, 0);

    const authTag = Buffer.alloc(GCM_TAG_BYTES);
    const { bytesRead: tagRead } = await fh.read(
      authTag,
      0,
      GCM_TAG_BYTES,
      totalSize - GCM_TAG_BYTES,
    );
    if (tagRead !== GCM_TAG_BYTES) {
      throw new Error('Invalid or truncated encrypted payload');
    }

    await fh.close();
    fh = null;

    const salt = header.subarray(
      ABENC_MAGIC.length,
      ABENC_MAGIC.length + SALT_BYTES,
    );
    const iv = header.subarray(ABENC_MAGIC.length + SALT_BYTES, HEADER_BYTES);
    const key = await deriveAesGcmKey(passphrase, salt);

    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv, {
      authTagLength: GCM_TAG_BYTES,
    });
    decipher.setAAD(header);
    decipher.setAuthTag(authTag);

    outFh = await fs.promises.open(tempOutputPath, 'wx', 0o600);
    createdOutputFile = true;
    outStream = outFh.createWriteStream();
    outFh = null;

    const ciphertextStart = HEADER_BYTES;
    const ciphertextEnd = totalSize - GCM_TAG_BYTES - 1;

    let prefixBuf = Buffer.alloc(0);
    let metaParsed = false;
    let metaInvalid = false;
    let metaLen = null;
    let parsedMeta = null;
    let plaintextBytesWritten = 0;

    const processDecryptedChunk = async (chunk) => {
      if (!chunk || chunk.length === 0 || metaInvalid) return;

      if (metaParsed) {
        await writeStreamChunk(outStream, chunk);
        plaintextBytesWritten += chunk.length;
        return;
      }

      prefixBuf =
        prefixBuf.length > 0 ? Buffer.concat([prefixBuf, chunk]) : chunk;

      if (metaLen === null && prefixBuf.length >= 4) {
        metaLen = prefixBuf.readUInt32BE(0);
        if (metaLen > MAX_METADATA_BYTES) {
          // Defer throwing until decipher.final() authenticates the GCM tag so
          // a wrong passphrase always reports an authentication error.
          metaInvalid = true;
          prefixBuf = Buffer.alloc(0);
          return;
        }
      }

      if (metaLen !== null && prefixBuf.length >= 4 + metaLen) {
        parsedMeta = parseMetadataJson(
          prefixBuf.subarray(4, 4 + metaLen),
          fallbackName,
        );
        metaParsed = true;
        const remainder = prefixBuf.subarray(4 + metaLen);
        prefixBuf = Buffer.alloc(0);
        if (remainder.length > 0) {
          await writeStreamChunk(outStream, remainder);
          plaintextBytesWritten += remainder.length;
        }
      }
    };

    if (ciphertextEnd >= ciphertextStart) {
      inStream = fs.createReadStream(encryptedFilePath, {
        start: ciphertextStart,
        end: ciphertextEnd,
        highWaterMark: STREAM_CHUNK_BYTES,
      });

      for await (const chunk of inStream) {
        const decChunk = decipher.update(chunk);
        await processDecryptedChunk(decChunk);
      }
    }

    let finalChunk;
    try {
      finalChunk = decipher.final();
    } catch {
      throw new Error('Incorrect passphrase or tampered encrypted file');
    }

    await processDecryptedChunk(finalChunk);

    if (metaInvalid) {
      throw new Error('Corrupted encrypted metadata length');
    }
    if (!metaParsed) {
      if (prefixBuf.length < 4) {
        throw new Error('Corrupted encrypted metadata');
      }
      throw new Error('Corrupted encrypted metadata length');
    }

    await closeWriteStream(outStream);
    outStream = null;

    return {
      name: parsedMeta.name,
      mimeType: parsedMeta.mimeType,
      size: plaintextBytesWritten,
      tempPath: tempOutputPath,
    };
  } catch (err) {
    if (fh) {
      await fh.close().catch(() => {});
    }
    if (outFh) {
      await outFh.close().catch(() => {});
    }
    if (inStream && !inStream.destroyed) {
      inStream.destroy();
    }
    if (outStream && !outStream.destroyed) {
      outStream.destroy();
    }
    if (createdOutputFile) {
      await fs.promises.unlink(tempOutputPath).catch(() => {});
    }
    throw err;
  }
}

/**
 * Prompts for a secret (passphrase or PIN) with hidden input on an interactive TTY.
 * Writes the prompt to stderr so stdout remains clean for --stdout or --json.
 */
function promptSecret(options = {}) {
  const {
    prompt = 'Passphrase: ',
    stdin = process.stdin,
    stderr = process.stderr,
    promptImpl = null,
  } = options;

  if (typeof promptImpl === 'function') {
    return Promise.resolve(promptImpl(prompt));
  }

  if (!stdin || !stdin.isTTY) {
    return Promise.resolve(null);
  }

  return new Promise((resolve, reject) => {
    const wasRaw = Boolean(stdin.isRaw);
    let value = '';
    let finished = false;

    const cleanup = () => {
      stdin.off('data', onData);
      stdin.off('end', onEnd);
      stdin.off('error', onError);
      if (typeof stdin.setRawMode === 'function') {
        try {
          stdin.setRawMode(wasRaw);
        } catch {
          // Ignore terminal restoration errors
        }
      }
      if (typeof stdin.pause === 'function') {
        stdin.pause();
      }
    };

    const finish = (err, result) => {
      if (finished) return;
      finished = true;
      cleanup();
      if (stderr && typeof stderr.write === 'function') {
        stderr.write('\n');
      }
      if (err) {
        reject(err);
      } else {
        resolve(result);
      }
    };

    const onEnd = () => finish(null, value);
    const onError = (err) => finish(err);

    const onData = (chunk) => {
      const str = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      for (let i = 0; i < str.length; i += 1) {
        const ch = str[i];
        if (ch === '\r' || ch === '\n') {
          finish(null, value);
          return;
        }
        if (ch === '\u0003') {
          const err = new Error('Prompt cancelled.');
          err.name = 'AbortError';
          err.code = 'ABORT_ERR';
          finish(err);
          return;
        }
        if (ch === '\u0004') {
          finish(null, value);
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          if (value.length > 0) {
            value = value.slice(0, -1);
          }
          continue;
        }
        value += ch;
      }
    };

    if (stderr && typeof stderr.write === 'function') {
      stderr.write(prompt);
    }
    if (typeof stdin.setRawMode === 'function') {
      stdin.setRawMode(true);
    }
    if (typeof stdin.resume === 'function') {
      stdin.resume();
    }
    stdin.on('data', onData);
    stdin.once('end', onEnd);
    stdin.once('error', onError);
  });
}

/**
 * Resolves an encryption/decryption passphrase from CLI flags, environment, file, or TTY prompt.
 * Never logs or returns secrets in error messages.
 */
async function resolvePassphrase(options = {}) {
  const {
    passphrase = null,
    passphraseEnv = null,
    passphraseFile = null,
    env = process.env,
    cwd = process.cwd(),
    promptIfMissing = true,
    promptLabel = 'Passphrase: ',
    stdin = process.stdin,
    stderr = process.stderr,
    promptImpl = null,
  } = options;

  if (typeof passphrase === 'string' && passphrase.length > 0) {
    return passphrase;
  }

  if (passphraseEnv) {
    const val =
      env && env[passphraseEnv] !== undefined && env[passphraseEnv] !== null
        ? String(env[passphraseEnv])
        : '';
    if (val.length === 0) {
      throw new Error(
        `Environment variable "${passphraseEnv}" is not set or empty.`,
      );
    }
    return val;
  }

  if (passphraseFile) {
    const resolvedFile = path.resolve(cwd, passphraseFile);
    let raw;
    try {
      raw = await fs.promises.readFile(resolvedFile, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        throw new Error(`Passphrase file not found: ${passphraseFile}`);
      }
      throw new Error(
        `Unable to read passphrase file "${passphraseFile}": ${err.message}`,
      );
    }
    const cleaned = raw.replace(/\r?\n$/, '');
    if (cleaned.length === 0) {
      throw new Error(`Passphrase file is empty: ${passphraseFile}`);
    }
    return cleaned;
  }

  if (
    env &&
    typeof env.AIRBRIDGE_PASSPHRASE === 'string' &&
    env.AIRBRIDGE_PASSPHRASE.length > 0
  ) {
    return env.AIRBRIDGE_PASSPHRASE;
  }

  if (promptIfMissing) {
    const prompted = await promptSecret({
      prompt: promptLabel,
      stdin,
      stderr,
      promptImpl,
    });
    if (typeof prompted === 'string' && prompted.length > 0) {
      return prompted;
    }
  }

  throw new Error(
    'Passphrase required. Provide --passphrase-env <VAR>, --passphrase-file <path>, AIRBRIDGE_PASSPHRASE, or run in an interactive terminal.',
  );
}

module.exports = {
  ABENC_MAGIC,
  ABENC2_MAGIC,
  SALT_BYTES,
  IV_BYTES,
  HEADER_BYTES,
  ABENC2_HEADER_BYTES,
  GCM_TAG_BYTES,
  PBKDF2_ITERATIONS,
  MAX_METADATA_BYTES,
  isEncryptedPayloadFilename,
  stripEncryptedExtension,
  getEncryptedFilename,
  getEncryptedRelativePath,
  inferMimeType,
  detectAbencFormat,
  hasAbencMagic,
  deriveAesGcmKey,
  getEncryptedSize,
  encryptBufferAesGcm,
  encryptFileAesGcm,
  decryptBufferAesGcm,
  decryptFileAesGcm,
  promptSecret,
  resolvePassphrase,
};
