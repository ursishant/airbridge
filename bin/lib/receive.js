'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { buildAuthHeaders, createHttpError, parseJsonSafe } = require('./http');

function normalizeSafeRelativePath(rawPath) {
  if (typeof rawPath !== 'string') {
    throw new Error('Unsafe path blocked: path must be a non-empty string.');
  }

  if (rawPath.includes('\0')) {
    throw new Error(`Unsafe path blocked: null byte in "${rawPath}".`);
  }

  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new Error('Unsafe path blocked: empty path.');
  }

  if (trimmed.startsWith('/') || trimmed.startsWith('\\') || /^[a-zA-Z]:/.test(trimmed)) {
    throw new Error(`Unsafe path blocked: absolute or drive-prefixed path "${rawPath}".`);
  }

  const rawSegments = trimmed.split(/[\\/]+/);
  const cleanSegments = [];
  for (let i = 0; i < rawSegments.length; i += 1) {
    const seg = rawSegments[i];
    if (seg === '') {
      if (i === rawSegments.length - 1) {
        // Allow trailing slash on folder inputs like "project/"
        continue;
      }
      throw new Error(`Unsafe path blocked: empty segment in "${rawPath}".`);
    }
    if (seg === '.' || seg === '..') {
      throw new Error(`Unsafe path blocked: traversal segment "${seg}" in "${rawPath}".`);
    }
    if (/^[a-zA-Z]:/.test(seg)) {
      throw new Error(`Unsafe path blocked: drive specifier in "${rawPath}".`);
    }
    cleanSegments.push(seg);
  }

  if (cleanSegments.length === 0) {
    throw new Error(`Unsafe path blocked: "${rawPath}".`);
  }

  return cleanSegments.join('/');
}

function resolveSafeOutputPath(outDir, rawRelativePath) {
  const normalized = normalizeSafeRelativePath(rawRelativePath);
  const root = path.resolve(outDir || '.');
  const segments = normalized.split('/');
  const fullPath = path.resolve(root, ...segments);
  const rel = path.relative(root, fullPath);

  if (
    !rel ||
    rel === '.' ||
    rel.startsWith('..') ||
    path.isAbsolute(rel) ||
    !fullPath.startsWith(root + path.sep)
  ) {
    throw new Error(`Unsafe path blocked: "${rawRelativePath}" escapes output directory.`);
  }

  return {
    relativePath: normalized,
    fullPath,
  };
}

function encodeVaultPath(normalizedRelativePath) {
  return normalizedRelativePath
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

async function listRemoteFiles(options) {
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

  const response = await fetchImpl(`${baseUrl}/api/files`, {
    method: 'GET',
    headers,
  });

  const payload = await parseJsonSafe(response);
  if (!response.ok) {
    throw createHttpError(
      response.status,
      payload,
      `Failed to list remote files with HTTP ${response.status}`
    );
  }

  const rawFiles = Array.isArray(payload && payload.files) ? payload.files : [];
  const files = rawFiles.map((entry) => {
    if (entry && typeof entry.name === 'string') {
      normalizeSafeRelativePath(entry.name);
    }
    return entry;
  });

  return { files };
}

async function fetchFolderManifest(options) {
  const {
    baseUrl,
    folderPath = null,
    pin = null,
    fetchImpl = fetch,
    headers: extraHeaders = null,
  } = options;

  let url = `${baseUrl}/api/folder-manifest`;
  if (folderPath) {
    const normalizedFolder = normalizeSafeRelativePath(folderPath);
    url = `${baseUrl}/api/folder-manifest/${encodeVaultPath(normalizedFolder)}`;
  }

  const headers = buildAuthHeaders(pin, {
    Accept: 'application/json',
    ...(extraHeaders || {}),
  });

  const response = await fetchImpl(url, {
    method: 'GET',
    headers,
  });

  const payload = await parseJsonSafe(response);
  if (!response.ok) {
    throw createHttpError(
      response.status,
      payload,
      `Failed to fetch folder manifest with HTTP ${response.status}`
    );
  }

  const rawFiles = Array.isArray(payload && payload.files) ? payload.files : [];
  const files = rawFiles.map((entry) => {
    const safeRel = normalizeSafeRelativePath(entry && entry.relativePath);
    return {
      relativePath: safeRel,
      size: Number(entry && entry.size) || 0,
      url: typeof (entry && entry.url) === 'string' ? entry.url : null,
    };
  });

  return {
    folderName: typeof (payload && payload.folderName) === 'string' ? payload.folderName : '',
    totalBytes: Number(payload && payload.totalBytes) || 0,
    files,
  };
}

async function writeChunkToStream(stream, chunk) {
  if (!stream.write(chunk)) {
    await new Promise((resolve, reject) => {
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
}

async function pipeResponseBodyToStream(response, writable) {
  let bytesWritten = 0;

  if (response.body && typeof response.body[Symbol.asyncIterator] === 'function') {
    for await (const chunk of response.body) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytesWritten += buf.length;
      await writeChunkToStream(writable, buf);
    }
    return bytesWritten;
  }

  const buf = Buffer.from(await response.arrayBuffer());
  if (buf.length > 0) {
    bytesWritten = buf.length;
    await writeChunkToStream(writable, buf);
  }
  return bytesWritten;
}

async function writeResponseToFile(response, destPath, overwrite) {
  if (!overwrite) {
    try {
      await fs.promises.lstat(destPath);
      throw new Error(`File already exists: ${destPath} (use --overwrite to replace)`);
    } catch (err) {
      if (!err || err.code !== 'ENOENT') {
        throw err;
      }
    }
  }

  await fs.promises.mkdir(path.dirname(destPath), { recursive: true });

  const flags = overwrite ? 'w' : 'wx';
  let fileStream;
  try {
    fileStream = fs.createWriteStream(destPath, { flags });
  } catch (err) {
    if (err && err.code === 'EEXIST') {
      throw new Error(`File already exists: ${destPath} (use --overwrite to replace)`);
    }
    throw err;
  }

  let bytesWritten = 0;
  try {
    if (response.body && typeof response.body.getReader === 'function') {
      const readable = Readable.fromWeb(response.body);
      readable.on('data', (chunk) => {
        bytesWritten += chunk.length;
      });
      await pipeline(readable, fileStream);
    } else if (response.body && typeof response.body[Symbol.asyncIterator] === 'function') {
      const readable = Readable.from(response.body);
      readable.on('data', (chunk) => {
        bytesWritten += chunk.length;
      });
      await pipeline(readable, fileStream);
    } else {
      const buf = Buffer.from(await response.arrayBuffer());
      bytesWritten = buf.length;
      await pipeline(Readable.from([buf]), fileStream);
    }
  } catch (err) {
    if (!overwrite) {
      try {
        await fs.promises.unlink(destPath);
      } catch {
        // Ignore cleanup errors
      }
    }
    if (err && err.code === 'EEXIST') {
      throw new Error(`File already exists: ${destPath} (use --overwrite to replace)`);
    }
    throw err;
  }

  return bytesWritten;
}

async function fetchOrThrow(url, options, fallbackPrefix) {
  const { pin = null, fetchImpl = fetch, headers: extraHeaders = null } = options;
  const headers = buildAuthHeaders(pin, extraHeaders);
  const response = await fetchImpl(url, {
    method: 'GET',
    headers,
  });

  if (!response.ok) {
    const payload = await parseJsonSafe(response);
    throw createHttpError(
      response.status,
      payload,
      `${fallbackPrefix} with HTTP ${response.status}`
    );
  }

  return response;
}

function resolveManifestEntryUrl(baseUrl, entry, fallbackVaultPath) {
  if (entry && typeof entry.url === 'string' && entry.url.startsWith('/api/files/')) {
    return `${baseUrl}${entry.url}`;
  }
  const normalized = normalizeSafeRelativePath(fallbackVaultPath);
  return `${baseUrl}/api/files/${encodeVaultPath(normalized)}`;
}

async function streamRemoteFileToStdout(options) {
  const {
    baseUrl,
    remotePath,
    stdout = process.stdout,
    pin = null,
    fetchImpl = fetch,
    headers: extraHeaders = null,
  } = options;

  const normalized = normalizeSafeRelativePath(remotePath);
  const url = `${baseUrl}/api/files/${encodeVaultPath(normalized)}`;
  const headers = buildAuthHeaders(pin, extraHeaders);
  const response = await fetchImpl(url, {
    method: 'GET',
    headers,
  });

  if (!response.ok) {
    const payload = await parseJsonSafe(response);
    if (response.status === 400 && payload && payload.error === 'Not a file') {
      throw new Error(
        `Cannot stream directory "${normalized}" to stdout. Pass --zip --stdout for a ZIP archive or specify a file path.`
      );
    }
    throw createHttpError(
      response.status,
      payload,
      `Failed to download "${normalized}" with HTTP ${response.status}`
    );
  }

  const bytesWritten = await pipeResponseBodyToStream(response, stdout);
  return {
    relativePath: normalized,
    bytesWritten,
  };
}

async function downloadRemoteTarget(options) {
  const {
    baseUrl,
    targetPath = null,
    all = false,
    outDir = '.',
    toStdout = false,
    zip = false,
    overwrite = false,
    pin = null,
    stdout = process.stdout,
    fetchImpl = fetch,
    headers: extraHeaders = null,
  } = options;

  const reqOpts = { pin, fetchImpl, headers: extraHeaders };

  // 1. Full vault download (--all)
  if (all) {
    if (zip) {
      const zipUrl = `${baseUrl}/api/download-zip`;
      const response = await fetchOrThrow(zipUrl, reqOpts, 'Failed to download vault ZIP');
      if (toStdout) {
        const bytesWritten = await pipeResponseBodyToStream(response, stdout);
        return {
          mode: 'stdout-zip',
          files: [{ relativePath: 'AirBridge_Files.zip', path: null, size: bytesWritten }],
          totalBytes: bytesWritten,
        };
      }
      const { fullPath, relativePath } = resolveSafeOutputPath(outDir, 'AirBridge_Files.zip');
      const bytesWritten = await writeResponseToFile(response, fullPath, overwrite);
      return {
        mode: 'zip',
        files: [{ relativePath, path: fullPath, size: bytesWritten }],
        totalBytes: bytesWritten,
      };
    }

    if (toStdout) {
      throw new Error('--stdout cannot be combined with --all unless --zip is also specified.');
    }

    const manifest = await fetchFolderManifest({
      baseUrl,
      folderPath: null,
      pin,
      fetchImpl,
      headers: extraHeaders,
    });

    if (manifest.files.length === 0) {
      return { mode: 'all', files: [], totalBytes: 0 };
    }

    // Validate all output paths before writing any file
    const plan = manifest.files.map((entry) => {
      const safeOut = resolveSafeOutputPath(outDir, entry.relativePath);
      const url = resolveManifestEntryUrl(baseUrl, entry, entry.relativePath);
      return { entry, safeOut, url };
    });

    const downloaded = [];
    let totalBytes = 0;
    for (const item of plan) {
      const response = await fetchOrThrow(
        item.url,
        reqOpts,
        `Failed to download "${item.entry.relativePath}"`
      );
      const bytesWritten = await writeResponseToFile(response, item.safeOut.fullPath, overwrite);
      totalBytes += bytesWritten;
      downloaded.push({
        relativePath: item.safeOut.relativePath,
        path: item.safeOut.fullPath,
        size: bytesWritten,
      });
    }

    return {
      mode: 'all',
      files: downloaded,
      totalBytes,
    };
  }

  if (!targetPath) {
    throw new Error('A file or folder path is required (or pass --all).');
  }

  const normalized = normalizeSafeRelativePath(targetPath);

  // 2. ZIP archive download for a folder
  if (zip) {
    const zipUrl = `${baseUrl}/api/download-folder/${encodeVaultPath(normalized)}`;
    const response = await fetchOrThrow(
      zipUrl,
      reqOpts,
      `Failed to download folder ZIP for "${normalized}"`
    );
    const archiveName = `${path.posix.basename(normalized)}.zip`;
    if (toStdout) {
      const bytesWritten = await pipeResponseBodyToStream(response, stdout);
      return {
        mode: 'stdout-zip',
        files: [{ relativePath: archiveName, path: null, size: bytesWritten }],
        totalBytes: bytesWritten,
      };
    }
    const { fullPath, relativePath } = resolveSafeOutputPath(outDir, archiveName);
    const bytesWritten = await writeResponseToFile(response, fullPath, overwrite);
    return {
      mode: 'zip',
      files: [{ relativePath, path: fullPath, size: bytesWritten }],
      totalBytes: bytesWritten,
    };
  }

  // 3. Stdout streaming for a single file
  if (toStdout) {
    const streamed = await streamRemoteFileToStdout({
      baseUrl,
      remotePath: normalized,
      stdout,
      pin,
      fetchImpl,
      headers: extraHeaders,
    });
    return {
      mode: 'stdout',
      files: [{ relativePath: streamed.relativePath, path: null, size: streamed.bytesWritten }],
      totalBytes: streamed.bytesWritten,
    };
  }

  // 4. Single file or folder file-by-file download
  const fileUrl = `${baseUrl}/api/files/${encodeVaultPath(normalized)}`;
  const headers = buildAuthHeaders(pin, extraHeaders);
  const response = await fetchImpl(fileUrl, {
    method: 'GET',
    headers,
  });

  if (response.ok) {
    const safeOut = resolveSafeOutputPath(outDir, normalized);
    const bytesWritten = await writeResponseToFile(response, safeOut.fullPath, overwrite);
    return {
      mode: 'file',
      files: [{ relativePath: safeOut.relativePath, path: safeOut.fullPath, size: bytesWritten }],
      totalBytes: bytesWritten,
    };
  }

  const payload = await parseJsonSafe(response);
  if (response.status === 400 && payload && payload.error === 'Not a file') {
    const manifest = await fetchFolderManifest({
      baseUrl,
      folderPath: normalized,
      pin,
      fetchImpl,
      headers: extraHeaders,
    });

    const folderBase = normalizeSafeRelativePath(manifest.folderName || path.posix.basename(normalized));
    const plan = manifest.files.map((entry) => {
      const relOut = `${folderBase}/${entry.relativePath}`;
      const safeOut = resolveSafeOutputPath(outDir, relOut);
      const url = resolveManifestEntryUrl(baseUrl, entry, `${normalized}/${entry.relativePath}`);
      return { entry, safeOut, url };
    });

    const downloaded = [];
    let totalBytes = 0;
    for (const item of plan) {
      const entryResponse = await fetchOrThrow(
        item.url,
        reqOpts,
        `Failed to download "${item.safeOut.relativePath}"`
      );
      const bytesWritten = await writeResponseToFile(entryResponse, item.safeOut.fullPath, overwrite);
      totalBytes += bytesWritten;
      downloaded.push({
        relativePath: item.safeOut.relativePath,
        path: item.safeOut.fullPath,
        size: bytesWritten,
      });
    }

    return {
      mode: 'folder',
      folderName: folderBase,
      files: downloaded,
      totalBytes,
    };
  }

  throw createHttpError(
    response.status,
    payload,
    `Failed to download "${normalized}" with HTTP ${response.status}`
  );
}

module.exports = {
  normalizeSafeRelativePath,
  resolveSafeOutputPath,
  encodeVaultPath,
  listRemoteFiles,
  fetchFolderManifest,
  streamRemoteFileToStdout,
  downloadRemoteTarget,
};
