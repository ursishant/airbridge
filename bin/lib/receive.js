'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const { DEFAULT_CONCURRENCY, parseConcurrency } = require('./args');

function normalizeConcurrency(value) {
  if (value === undefined || value === null) {
    return DEFAULT_CONCURRENCY;
  }
  return parseConcurrency(value, '--concurrency');
}

function createAbortError(signal) {
  const reason = signal && signal.reason;
  if (reason instanceof Error) {
    return reason;
  }
  const err = new Error('The operation was aborted.');
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

function cancelResponseBody(response) {
  if (!response || !response.body) {
    return;
  }
  if (typeof response.body.cancel === 'function') {
    response.body.cancel().catch(() => {});
  } else if (typeof response.body.destroy === 'function') {
    try {
      response.body.destroy();
    } catch {
      // Ignore cleanup failures
    }
  }
}

function createTransferLimiter(limit) {
  let active = 0;
  const queue = [];

  function release() {
    active -= 1;
    while (queue.length > 0 && active < limit) {
      const waiter = queue.shift();
      if (waiter.cancelled) {
        continue;
      }
      waiter.cleanup();
      active += 1;
      waiter.resolve();
      return;
    }
  }

  function acquire(signal) {
    if (signal && signal.aborted) {
      return Promise.reject(createAbortError(signal));
    }
    if (active < limit) {
      active += 1;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve,
        cancelled: false,
        cleanup: () => {},
      };
      if (signal) {
        const onAbort = () => {
          waiter.cancelled = true;
          const idx = queue.indexOf(waiter);
          if (idx !== -1) {
            queue.splice(idx, 1);
          }
          reject(createAbortError(signal));
        };
        waiter.cleanup = () => {
          signal.removeEventListener('abort', onAbort);
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }
      queue.push(waiter);
    });
  }

  async function run(fn, signal) {
    await acquire(signal);
    try {
      if (signal && signal.aborted) {
        throw createAbortError(signal);
      }
      return await fn();
    } finally {
      release();
    }
  }

  return { run };
}

async function runWithConcurrency(items, concurrency, workerFn, abortController) {
  if (items.length === 0) {
    return [];
  }

  const effectiveLimit = Math.max(1, Math.min(concurrency, items.length));
  const results = new Array(items.length);
  const signal = abortController ? abortController.signal : undefined;
  let nextIndex = 0;
  let firstError = null;

  async function worker() {
    while (true) {
      if (firstError || (signal && signal.aborted)) {
        break;
      }
      const index = nextIndex;
      if (index >= items.length) {
        break;
      }
      nextIndex += 1;

      try {
        results[index] = await workerFn(items[index], index);
      } catch (err) {
        if (!firstError) {
          firstError = err;
          if (abortController && !abortController.signal.aborted) {
            abortController.abort(err);
          }
        }
        break;
      }
    }
  }

  const workers = Array.from({ length: effectiveLimit }, () => worker());
  await Promise.all(workers);

  if (abortController && abortController.signal.aborted && abortController.signal.reason instanceof Error) {
    throw abortController.signal.reason;
  }
  if (firstError) {
    throw firstError;
  }

  return results;
}

function ensureDir(dirPath, createdDirs) {
  const resolvedDir = path.resolve(dirPath);
  if (!createdDirs) {
    return fs.promises.mkdir(resolvedDir, { recursive: true });
  }
  let pending = createdDirs.get(resolvedDir);
  if (!pending) {
    pending = fs.promises.mkdir(resolvedDir, { recursive: true }).catch((err) => {
      createdDirs.delete(resolvedDir);
      throw err;
    });
    createdDirs.set(resolvedDir, pending);
  }
  return pending;
}

function normalizeSafeRelativePath(rawPath) {
  if (typeof rawPath !== 'string') {
    throw new Error('Invalid relative path: expected a non-empty string.');
  }
  if (rawPath.includes('\0')) {
    throw new Error('Invalid relative path: null bytes are not allowed.');
  }

  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new Error('Invalid relative path: path cannot be empty.');
  }
  if (/^[a-zA-Z]:/.test(trimmed) || trimmed.startsWith('/') || trimmed.startsWith('\\')) {
    throw new Error(`Unsafe absolute path rejected: ${rawPath}`);
  }

  const unified = trimmed.replace(/\\/g, '/');
  const rawSegments = unified.split('/');
  const cleanSegments = [];

  for (const segment of rawSegments) {
    if (segment === '' || segment === '.') {
      continue;
    }
    if (segment === '..') {
      throw new Error(`Unsafe path traversal segment rejected: ${rawPath}`);
    }
    cleanSegments.push(segment);
  }

  if (cleanSegments.length === 0) {
    throw new Error(`Invalid relative path: ${rawPath}`);
  }

  return cleanSegments.join('/');
}

function resolveSafeOutputPath(outDir, relPath) {
  const safeRel = normalizeSafeRelativePath(relPath);
  const resolvedRoot = path.resolve(outDir);
  const targetPath = path.resolve(resolvedRoot, ...safeRel.split('/'));
  const relativeCheck = path.relative(resolvedRoot, targetPath);

  if (
    !relativeCheck ||
    relativeCheck.startsWith('..') ||
    path.isAbsolute(relativeCheck)
  ) {
    throw new Error(`Unsafe output path escapes destination directory: ${relPath}`);
  }

  return {
    safeRel,
    destPath: targetPath,
  };
}

function encodeRemotePath(rawPath) {
  const safeRel = normalizeSafeRelativePath(rawPath);
  return safeRel.split('/').map(encodeURIComponent).join('/');
}

function buildAuthHeaders(pin, extraHeaders = {}) {
  const headers = { ...extraHeaders };
  if (pin) {
    headers['X-AirBridge-Pin'] = pin;
  }
  return headers;
}

async function parseErrorResponse(response, fallbackMessage) {
  let payload = null;
  try {
    const contentType = response.headers && typeof response.headers.get === 'function'
      ? (response.headers.get('content-type') || '')
      : '';
    if (contentType.includes('application/json')) {
      payload = await response.json();
    } else {
      const text = await response.text();
      if (text) {
        try {
          payload = JSON.parse(text);
        } catch {
          payload = { error: text.trim().slice(0, 200) };
        }
      }
    }
  } catch {
    payload = null;
  }

  const reason = (payload && payload.error) || `${fallbackMessage} (HTTP ${response.status})`;
  const err = new Error(reason);
  err.statusCode = response.status;
  return err;
}

function resolveSameOriginApiUrl(baseUrl, rawUrlPath) {
  if (typeof rawUrlPath !== 'string' || !rawUrlPath.startsWith('/api/')) {
    throw new Error(`Unsafe server download URL rejected: ${rawUrlPath}`);
  }
  const base = new URL(baseUrl);
  const resolved = new URL(rawUrlPath, base);
  if (resolved.origin !== base.origin) {
    throw new Error(`Cross-origin server download URL rejected: ${rawUrlPath}`);
  }
  return resolved.toString();
}

async function writeChunkWithBackpressure(stream, chunk) {
  const canContinue = stream.write(chunk);
  if (canContinue) {
    return;
  }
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

async function nextWithAbort(iterator, signal) {
  if (!signal) {
    return iterator.next();
  }
  if (signal.aborted) {
    throw createAbortError(signal);
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      reject(createAbortError(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(iterator.next()).then(
      (result) => {
        signal.removeEventListener('abort', onAbort);
        resolve(result);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

async function pipeResponseBodyToStream(response, destinationStream, signal) {
  let bytesWritten = 0;

  if (signal && signal.aborted) {
    cancelResponseBody(response);
    throw createAbortError(signal);
  }

  if (!response.body) {
    if (typeof response.arrayBuffer === 'function') {
      const buf = Buffer.from(await response.arrayBuffer());
      if (signal && signal.aborted) {
        throw createAbortError(signal);
      }
      if (buf.length > 0) {
        await writeChunkWithBackpressure(destinationStream, buf);
        bytesWritten += buf.length;
      }
    }
    return bytesWritten;
  }

  const iterable = typeof response.body.getReader === 'function'
    ? Readable.fromWeb(response.body)
    : response.body;
  const iterator = iterable[Symbol.asyncIterator]();

  try {
    while (true) {
      const { value, done } = await nextWithAbort(iterator, signal);
      if (done) {
        break;
      }
      if (signal && signal.aborted) {
        throw createAbortError(signal);
      }
      const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
      if (buf.length > 0) {
        await writeChunkWithBackpressure(destinationStream, buf);
        bytesWritten += buf.length;
      }
    }
  } catch (err) {
    if (typeof iterator.return === 'function') {
      try {
        Promise.resolve(iterator.return()).catch(() => {});
      } catch {
        // Ignore cleanup failures
      }
    }
    cancelResponseBody(response);
    throw err;
  }

  return bytesWritten;
}

async function listRemoteFiles(options) {
  const {
    baseUrl,
    pin = null,
    fetchImpl = fetch,
  } = options;

  const response = await fetchImpl(`${baseUrl}/api/files`, {
    method: 'GET',
    headers: buildAuthHeaders(pin, { Accept: 'application/json' }),
  });

  if (!response.ok) {
    throw await parseErrorResponse(response, 'Failed to list remote files');
  }

  let payload = null;
  try {
    payload = await response.json();
  } catch {
    throw new Error('Server returned invalid JSON for file listing.');
  }

  const files = Array.isArray(payload && payload.files) ? payload.files : [];
  return { files };
}

async function fetchFolderManifest(options) {
  const {
    baseUrl,
    remotePath,
    pin = null,
    fetchImpl = fetch,
    signal,
  } = options;

  if (signal && signal.aborted) {
    throw createAbortError(signal);
  }

  const encoded = encodeRemotePath(remotePath);
  const fetchOptions = {
    method: 'GET',
    headers: buildAuthHeaders(pin, { Accept: 'application/json' }),
  };
  if (signal) {
    fetchOptions.signal = signal;
  }
  const response = await fetchImpl(`${baseUrl}/api/folder-manifest/${encoded}`, fetchOptions);

  if (!response.ok) {
    throw await parseErrorResponse(response, `Failed to read folder manifest for "${remotePath}"`);
  }

  let payload = null;
  try {
    payload = await response.json();
  } catch {
    throw new Error(`Server returned invalid JSON for folder manifest "${remotePath}".`);
  }

  return {
    folderName: typeof payload?.folderName === 'string' ? payload.folderName : path.posix.basename(normalizeSafeRelativePath(remotePath)),
    totalBytes: Number(payload?.totalBytes) || 0,
    files: Array.isArray(payload?.files) ? payload.files : [],
  };
}

async function downloadUrlToStream(options) {
  const {
    url,
    pin = null,
    destinationStream,
    fetchImpl = fetch,
  } = options;

  const response = await fetchImpl(url, {
    method: 'GET',
    headers: buildAuthHeaders(pin),
  });

  if (!response.ok) {
    throw await parseErrorResponse(response, 'Download failed');
  }

  const bytesWritten = await pipeResponseBodyToStream(response, destinationStream);
  return { bytesWritten };
}

async function downloadUrlToFile(options) {
  const {
    url,
    destPath,
    overwrite = false,
    pin = null,
    fetchImpl = fetch,
    createdDirs = null,
    signal,
  } = options;

  if (signal && signal.aborted) {
    throw createAbortError(signal);
  }

  const fetchOptions = {
    method: 'GET',
    headers: buildAuthHeaders(pin),
  };
  if (signal) {
    fetchOptions.signal = signal;
  }

  const response = await fetchImpl(url, fetchOptions);

  if (!response.ok) {
    throw await parseErrorResponse(response, 'Download failed');
  }

  if (signal && signal.aborted) {
    cancelResponseBody(response);
    throw createAbortError(signal);
  }

  await ensureDir(path.dirname(destPath), createdDirs);

  if (signal && signal.aborted) {
    cancelResponseBody(response);
    throw createAbortError(signal);
  }

  let createdFile = false;
  let fileStream;
  try {
    fileStream = fs.createWriteStream(destPath, {
      flags: overwrite ? 'w' : 'wx',
    });

    await new Promise((resolve, reject) => {
      const onOpen = () => {
        createdFile = true;
        cleanup();
        resolve();
      };
      const onError = (err) => {
        cleanup();
        reject(err);
      };
      const cleanup = () => {
        fileStream.off('open', onOpen);
        fileStream.off('error', onError);
      };
      fileStream.once('open', onOpen);
      fileStream.once('error', onError);
    });

    let streamError = null;
    const onStreamError = (err) => {
      if (!streamError) {
        streamError = err;
      }
    };
    fileStream.on('error', onStreamError);

    const bytesWritten = await pipeResponseBodyToStream(response, fileStream, signal);

    if (streamError) {
      throw streamError;
    }

    if (signal && signal.aborted) {
      throw createAbortError(signal);
    }

    await new Promise((resolve, reject) => {
      if (streamError) {
        reject(streamError);
        return;
      }
      fileStream.once('error', reject);
      fileStream.end(() => resolve());
    });

    fileStream.off('error', onStreamError);

    return {
      path: destPath,
      bytesWritten,
    };
  } catch (err) {
    if (fileStream && !fileStream.destroyed) {
      if (fileStream.listenerCount('error') === 0) {
        fileStream.on('error', () => {});
      }
      fileStream.destroy();
    }
    if (createdFile && !overwrite) {
      if (fileStream && !fileStream.closed) {
        await new Promise((resolve) => {
          fileStream.once('close', resolve);
        });
      }
      try {
        await fs.promises.unlink(destPath);
      } catch {
        // Ignore cleanup failures
      }
    }
    if (err && err.code === 'EEXIST') {
      const existsErr = new Error(`Destination file already exists: ${destPath}. Pass --overwrite to replace it.`);
      existsErr.code = 'EEXIST';
      throw existsErr;
    }
    throw err;
  }
}

async function downloadFolderViaManifest(options) {
  const {
    baseUrl,
    remotePath,
    outDir,
    overwrite = false,
    pin = null,
    fetchImpl = fetch,
    concurrency = DEFAULT_CONCURRENCY,
    limiter = null,
    createdDirs = null,
    abortController = null,
  } = options;

  const effectiveConcurrency = normalizeConcurrency(concurrency);
  const sharedLimiter = limiter || createTransferLimiter(effectiveConcurrency);
  const sharedDirs = createdDirs || new Map();
  const sharedAbortController = abortController || new AbortController();
  const { signal } = sharedAbortController;

  const manifest = await sharedLimiter.run(
    () => fetchFolderManifest({
      baseUrl,
      remotePath,
      pin,
      fetchImpl,
      signal,
    }),
    signal
  );

  const safeFolderName = normalizeSafeRelativePath(manifest.folderName || remotePath);
  const preparedEntries = manifest.files.map((entry) => {
    const safeEntryRel = normalizeSafeRelativePath(entry && entry.relativePath);
    const combinedRel = safeEntryRel === safeFolderName || safeEntryRel.startsWith(`${safeFolderName}/`)
      ? safeEntryRel
      : `${safeFolderName}/${safeEntryRel}`;
    const { destPath } = resolveSafeOutputPath(outDir, combinedRel);

    const fileUrl = entry && typeof entry.url === 'string'
      ? resolveSameOriginApiUrl(baseUrl, entry.url)
      : `${baseUrl}/api/files/${encodeRemotePath(combinedRel)}`;

    return {
      combinedRel,
      destPath,
      fileUrl,
    };
  });

  const downloaded = await runWithConcurrency(
    preparedEntries,
    effectiveConcurrency,
    async (item) => {
      const res = await sharedLimiter.run(
        () => downloadUrlToFile({
          url: item.fileUrl,
          destPath: item.destPath,
          overwrite,
          pin,
          fetchImpl,
          createdDirs: sharedDirs,
          signal,
        }),
        signal
      );
      return {
        remotePath: item.combinedRel,
        localPath: res.path,
        size: res.bytesWritten,
      };
    },
    sharedAbortController
  );

  return downloaded;
}

async function downloadTargets(options) {
  const {
    baseUrl,
    targets = [],
    outDir = process.cwd(),
    toStdout = false,
    zip = false,
    all = false,
    overwrite = false,
    concurrency = DEFAULT_CONCURRENCY,
    pin = null,
    stdout = process.stdout,
    fetchImpl = fetch,
  } = options;

  const effectiveConcurrency = normalizeConcurrency(concurrency);

  if (all && targets.length > 0) {
    throw new Error('Cannot specify both --all and explicit remote paths.');
  }

  if (!all && targets.length === 0) {
    throw new Error('At least one remote file or folder path is required (or pass --all).');
  }

  if (toStdout && !all && targets.length > 1) {
    throw new Error('Cannot stream multiple targets to stdout.');
  }

  if (toStdout && all && !zip) {
    throw new Error('Cannot stream --all to stdout without --zip.');
  }

  const createdDirs = new Map();
  const limiter = createTransferLimiter(effectiveConcurrency);
  const abortController = new AbortController();
  const { signal } = abortController;

  if (all) {
    if (zip) {
      const url = `${baseUrl}/api/download-zip`;
      if (toStdout) {
        const res = await downloadUrlToStream({
          url,
          pin,
          destinationStream: stdout,
          fetchImpl,
        });
        return {
          mode: 'stdout',
          files: [{ remotePath: 'AirBridge_Files.zip', localPath: '-', size: res.bytesWritten }],
          totalBytes: res.bytesWritten,
        };
      }
      const { destPath } = resolveSafeOutputPath(outDir, 'AirBridge_Files.zip');
      const res = await downloadUrlToFile({
        url,
        destPath,
        overwrite,
        pin,
        fetchImpl,
        createdDirs,
      });
      return {
        mode: 'files',
        outDir: path.resolve(outDir),
        files: [{ remotePath: 'AirBridge_Files.zip', localPath: res.path, size: res.bytesWritten }],
        totalBytes: res.bytesWritten,
      };
    }

    const { files } = await listRemoteFiles({ baseUrl, pin, fetchImpl });
    const preparedItems = files.map((item) => {
      const safeName = normalizeSafeRelativePath(item.name);
      if (item.isDirectory) {
        return { isDirectory: true, safeName };
      }
      const { destPath } = resolveSafeOutputPath(outDir, safeName);
      return {
        isDirectory: false,
        safeName,
        destPath,
        url: `${baseUrl}/api/files/${encodeRemotePath(safeName)}`,
      };
    });

    const resultsByItem = await runWithConcurrency(
      preparedItems,
      effectiveConcurrency,
      async (item) => {
        if (item.isDirectory) {
          return downloadFolderViaManifest({
            baseUrl,
            remotePath: item.safeName,
            outDir,
            overwrite,
            pin,
            fetchImpl,
            concurrency: effectiveConcurrency,
            limiter,
            createdDirs,
            abortController,
          });
        }
        const res = await limiter.run(
          () => downloadUrlToFile({
            url: item.url,
            destPath: item.destPath,
            overwrite,
            pin,
            fetchImpl,
            createdDirs,
            signal,
          }),
          signal
        );
        return [{ remotePath: item.safeName, localPath: res.path, size: res.bytesWritten }];
      },
      abortController
    );

    const downloaded = resultsByItem.flat();
    const totalBytes = downloaded.reduce((sum, f) => sum + (Number(f.size) || 0), 0);
    return {
      mode: 'files',
      outDir: path.resolve(outDir),
      files: downloaded,
      totalBytes,
    };
  }

  // Fetch top-level listing to detect top-level directories cleanly before downloading
  let topLevelMap = null;
  try {
    const { files } = await listRemoteFiles({ baseUrl, pin, fetchImpl });
    topLevelMap = new Map(files.map((item) => [item.name, item]));
  } catch {
    topLevelMap = null;
  }

  const preparedTargets = targets.map((rawTarget) => {
    const safeTarget = normalizeSafeRelativePath(rawTarget);
    const encodedTarget = encodeRemotePath(safeTarget);
    const topLevelEntry = topLevelMap && !safeTarget.includes('/')
      ? topLevelMap.get(safeTarget)
      : null;
    const isKnownDir = Boolean(topLevelEntry && topLevelEntry.isDirectory);

    if (isKnownDir && !zip && toStdout) {
      throw new Error(`Cannot stream directory "${safeTarget}" to stdout without --zip.`);
    }

    let destPath = null;
    if (!toStdout) {
      if (zip) {
        const zipName = `${path.posix.basename(safeTarget)}.zip`;
        destPath = resolveSafeOutputPath(outDir, zipName).destPath;
      } else if (!isKnownDir) {
        destPath = resolveSafeOutputPath(outDir, safeTarget).destPath;
      }
    }

    return {
      safeTarget,
      encodedTarget,
      isKnownDir,
      destPath,
    };
  });

  if (toStdout) {
    const target = preparedTargets[0];
    if (zip) {
      const url = `${baseUrl}/api/download-folder/${target.encodedTarget}`;
      const res = await downloadUrlToStream({
        url,
        pin,
        destinationStream: stdout,
        fetchImpl,
      });
      return {
        mode: 'stdout',
        files: [{ remotePath: target.safeTarget, localPath: '-', size: res.bytesWritten }],
        totalBytes: res.bytesWritten,
      };
    }

    const fileUrl = `${baseUrl}/api/files/${target.encodedTarget}`;
    try {
      const res = await downloadUrlToStream({
        url: fileUrl,
        pin,
        destinationStream: stdout,
        fetchImpl,
      });
      return {
        mode: 'stdout',
        files: [{ remotePath: target.safeTarget, localPath: '-', size: res.bytesWritten }],
        totalBytes: res.bytesWritten,
      };
    } catch (err) {
      if (err && err.statusCode === 400 && /not a file/i.test(err.message)) {
        throw new Error(`Cannot stream directory "${target.safeTarget}" to stdout without --zip.`);
      }
      throw err;
    }
  }

  const resultsByTarget = await runWithConcurrency(
    preparedTargets,
    effectiveConcurrency,
    async (target) => {
      if (target.isKnownDir) {
        if (zip) {
          const url = `${baseUrl}/api/download-folder/${target.encodedTarget}`;
          const res = await limiter.run(
            () => downloadUrlToFile({
              url,
              destPath: target.destPath,
              overwrite,
              pin,
              fetchImpl,
              createdDirs,
              signal,
            }),
            signal
          );
          return [{ remotePath: target.safeTarget, localPath: res.path, size: res.bytesWritten }];
        }

        return downloadFolderViaManifest({
          baseUrl,
          remotePath: target.safeTarget,
          outDir,
          overwrite,
          pin,
          fetchImpl,
          concurrency: effectiveConcurrency,
          limiter,
          createdDirs,
          abortController,
        });
      }

      if (zip) {
        const url = `${baseUrl}/api/download-folder/${target.encodedTarget}`;
        const res = await limiter.run(
          () => downloadUrlToFile({
            url,
            destPath: target.destPath,
            overwrite,
            pin,
            fetchImpl,
            createdDirs,
            signal,
          }),
          signal
        );
        return [{ remotePath: target.safeTarget, localPath: res.path, size: res.bytesWritten }];
      }

      const fileUrl = `${baseUrl}/api/files/${target.encodedTarget}`;
      try {
        const res = await limiter.run(
          () => downloadUrlToFile({
            url: fileUrl,
            destPath: target.destPath,
            overwrite,
            pin,
            fetchImpl,
            createdDirs,
            signal,
          }),
          signal
        );
        return [{ remotePath: target.safeTarget, localPath: res.path, size: res.bytesWritten }];
      } catch (err) {
        if (err && err.statusCode === 400 && /not a file/i.test(err.message)) {
          return downloadFolderViaManifest({
            baseUrl,
            remotePath: target.safeTarget,
            outDir,
            overwrite,
            pin,
            fetchImpl,
            concurrency: effectiveConcurrency,
            limiter,
            createdDirs,
            abortController,
          });
        }
        throw err;
      }
    },
    abortController
  );

  const downloaded = resultsByTarget.flat();
  const totalBytes = downloaded.reduce((sum, f) => sum + (Number(f.size) || 0), 0);
  return {
    mode: 'files',
    outDir: path.resolve(outDir),
    files: downloaded,
    totalBytes,
  };
}

module.exports = {
  DEFAULT_CONCURRENCY,
  normalizeSafeRelativePath,
  resolveSafeOutputPath,
  encodeRemotePath,
  listRemoteFiles,
  fetchFolderManifest,
  downloadUrlToStream,
  downloadUrlToFile,
  downloadFolderViaManifest,
  downloadTargets,
};
