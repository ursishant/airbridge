'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');

const DEFAULT_STDIN_FILENAME = 'stdin.bin';

function escapeRegexChar(ch) {
  return ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function globToRegExp(globPattern) {
  let regexStr = '^';
  let i = 0;
  while (i < globPattern.length) {
    const ch = globPattern[i];
    if (ch === '*') {
      if (globPattern[i + 1] === '*') {
        if (globPattern[i + 2] === '/') {
          regexStr += '(?:.*/)?';
          i += 3;
          continue;
        }
        regexStr += '.*';
        i += 2;
        continue;
      }
      regexStr += '[^/]*';
      i += 1;
      continue;
    }
    if (ch === '?') {
      regexStr += '[^/]';
      i += 1;
      continue;
    }
    regexStr += escapeRegexChar(ch);
    i += 1;
  }
  regexStr += '$';
  return new RegExp(regexStr);
}

function normalizeExcludePattern(rawPattern) {
  if (typeof rawPattern !== 'string') return '';
  let normalized = rawPattern.trim().replace(/\\/g, '/');
  if (!normalized || normalized.startsWith('#')) {
    return '';
  }
  while (normalized.startsWith('./')) {
    normalized = normalized.slice(2);
  }
  normalized = normalized.replace(/^\/+/, '').replace(/\/+$/, '');
  return normalized;
}

function compileExcludeMatcher(patterns = []) {
  const rules = [];
  for (const rawPattern of patterns) {
    const pattern = normalizeExcludePattern(rawPattern);
    if (!pattern) continue;
    const hasSlash = pattern.includes('/');
    rules.push({
      pattern,
      hasSlash,
      regex: globToRegExp(pattern),
    });
  }

  if (rules.length === 0) {
    return () => false;
  }

  return function isExcluded(relPosix, baseName, innerRelPosix = null) {
    const cleanRel = String(relPosix || '')
      .replace(/\\/g, '/')
      .replace(/^\/+|\/+$/g, '');
    const cleanInner =
      typeof innerRelPosix === 'string' && innerRelPosix.length > 0
        ? innerRelPosix.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
        : null;
    const name = baseName || path.posix.basename(cleanRel);
    const segments = cleanRel ? cleanRel.split('/') : [];

    for (const rule of rules) {
      if (rule.hasSlash) {
        if (
          (cleanRel && rule.regex.test(cleanRel)) ||
          (cleanInner && rule.regex.test(cleanInner))
        ) {
          return true;
        }
      } else {
        if (name && rule.regex.test(name)) {
          return true;
        }
        for (const seg of segments) {
          if (rule.regex.test(seg)) {
            return true;
          }
        }
      }
    }
    return false;
  };
}

async function loadExcludePatterns(
  inlinePatterns = [],
  excludeFiles = [],
  cwd = process.cwd(),
) {
  const allPatterns = [];
  if (Array.isArray(inlinePatterns)) {
    for (const pattern of inlinePatterns) {
      const normalized = normalizeExcludePattern(pattern);
      if (normalized) {
        allPatterns.push(normalized);
      }
    }
  }

  if (Array.isArray(excludeFiles)) {
    for (const filePath of excludeFiles) {
      const resolved = path.resolve(cwd, filePath);
      let rawText;
      try {
        rawText = await fs.promises.readFile(resolved, 'utf8');
      } catch (err) {
        if (err && err.code === 'ENOENT') {
          throw new Error(`Exclude file not found: ${filePath}`);
        }
        throw new Error(
          `Unable to read exclude file "${filePath}": ${err.message}`,
        );
      }
      for (const line of rawText.split(/\r?\n/)) {
        const normalized = normalizeExcludePattern(line);
        if (normalized) {
          allPatterns.push(normalized);
        }
      }
    }
  }

  return allPatterns;
}

function sanitizeStdinFilename(rawName) {
  if (rawName === undefined || rawName === null || rawName === '') {
    return DEFAULT_STDIN_FILENAME;
  }
  if (typeof rawName !== 'string') {
    throw new Error('Invalid filename for --name.');
  }
  const trimmed = rawName.trim();
  if (!trimmed) {
    throw new Error('Filename for --name cannot be empty.');
  }
  if (
    trimmed.includes('\0') ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed === '.' ||
    trimmed === '..'
  ) {
    throw new Error(
      `Invalid filename for --name "${rawName}": must be a plain filename without path separators.`,
    );
  }
  if (trimmed.startsWith('.')) {
    throw new Error(
      `Hidden dot-prefixed filenames are not supported by AirBridge: ${rawName}`,
    );
  }
  return trimmed;
}

async function walkDirectory(
  dirPath,
  prefixPosix,
  items,
  skippedHidden,
  options = {},
) {
  const { isExcluded = null, innerPrefixPosix = '' } = options;
  const entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    if (entry.name.startsWith('.')) {
      skippedHidden.push(`${prefixPosix}/${entry.name}`);
      continue;
    }
    if (entry.isSymbolicLink()) {
      continue;
    }

    const fullPath = path.join(dirPath, entry.name);
    const relPosix = `${prefixPosix}/${entry.name}`;
    const innerRelPosix = innerPrefixPosix
      ? `${innerPrefixPosix}/${entry.name}`
      : entry.name;

    if (isExcluded && isExcluded(relPosix, entry.name, innerRelPosix)) {
      continue;
    }

    if (entry.isDirectory()) {
      await walkDirectory(fullPath, relPosix, items, skippedHidden, {
        isExcluded,
        innerPrefixPosix: innerRelPosix,
      });
    } else if (entry.isFile()) {
      const stat = await fs.promises.stat(fullPath);
      items.push({
        fullPath,
        relativePath: relPosix,
        filename: entry.name,
        size: stat.size,
      });
    }
  }
}

async function collectUploadItems(
  inputPaths,
  cwd = process.cwd(),
  options = {},
) {
  if (!Array.isArray(inputPaths) || inputPaths.length === 0) {
    throw new Error('At least one file or folder path is required.');
  }

  if (inputPaths.includes('-') && inputPaths.length > 1) {
    throw new Error(
      'Cannot combine stdin ("-") with local file or folder paths.',
    );
  }

  const patterns = await loadExcludePatterns(
    options.exclude,
    options.excludeFiles,
    cwd,
  );
  const isExcluded = compileExcludeMatcher(patterns);

  const items = [];
  const skippedHidden = [];

  for (const rawInput of inputPaths) {
    const resolved = path.resolve(cwd, rawInput);
    let stat;
    try {
      stat = await fs.promises.stat(resolved);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        throw new Error(`Path not found: ${rawInput}`);
      }
      throw new Error(`Unable to read path "${rawInput}": ${err.message}`);
    }

    const baseName = path.basename(resolved);
    if (stat.isDirectory()) {
      if (baseName.startsWith('.')) {
        throw new Error(
          `Hidden dot-prefixed directories are not supported by AirBridge: ${rawInput}`,
        );
      }
      if (isExcluded(baseName, baseName, baseName)) {
        continue;
      }
      await walkDirectory(resolved, baseName, items, skippedHidden, {
        isExcluded,
        innerPrefixPosix: '',
      });
    } else if (stat.isFile()) {
      if (baseName.startsWith('.')) {
        throw new Error(
          `Hidden dot-prefixed files are not supported by AirBridge: ${rawInput}`,
        );
      }
      if (isExcluded(baseName, baseName, baseName)) {
        continue;
      }
      items.push({
        fullPath: resolved,
        relativePath: baseName,
        filename: baseName,
        size: stat.size,
      });
    } else {
      throw new Error(`Unsupported file type: ${rawInput}`);
    }
  }

  if (items.length === 0) {
    throw new Error('No transferable files found in the specified path(s).');
  }

  return { items, skippedHidden };
}

function escapeMultipartValue(value) {
  return String(value).replace(/[\r\n"]/g, '_');
}

function buildTextFieldBuffer(boundary, name, value) {
  return Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="${escapeMultipartValue(name)}"\r\n\r\n` +
      `${value}\r\n`,
    'utf8',
  );
}

function buildFileHeaderBuffer(boundary, filename) {
  return Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="files"; filename="${escapeMultipartValue(filename)}"\r\n` +
      `Content-Type: application/octet-stream\r\n\r\n`,
    'utf8',
  );
}

function writeBufferWithBackpressure(req, chunk, abortState) {
  if (abortState.aborted || req.destroyed || req.writableEnded) {
    return Promise.resolve(false);
  }
  if (req.write(chunk)) {
    return Promise.resolve(true);
  }
  return new Promise((resolve, reject) => {
    const onDrain = () => {
      cleanup();
      resolve(true);
    };
    const onError = (err) => {
      cleanup();
      reject(err);
    };
    const onClose = () => {
      cleanup();
      resolve(false);
    };
    const cleanup = () => {
      req.off('drain', onDrain);
      req.off('error', onError);
      req.off('close', onClose);
    };
    req.once('drain', onDrain);
    req.once('error', onError);
    req.once('close', onClose);
  });
}

async function uploadItems(options) {
  const {
    baseUrl,
    items,
    recipients = [],
    sender = os.hostname(),
    pin = null,
    onProgress = null,
    httpImpl = http,
    httpsImpl = https,
  } = options;

  if (!Array.isArray(items) || items.length === 0) {
    throw new Error('At least one file or stream item is required to upload.');
  }

  let targetUrl;
  try {
    targetUrl = new URL('/api/upload', baseUrl);
  } catch {
    throw new Error(`Invalid server URL: ${baseUrl}`);
  }

  const client = targetUrl.protocol === 'https:' ? httpsImpl : httpImpl;
  const boundary = `----AirBridgeCLI${crypto.randomBytes(16).toString('hex')}`;
  const crlf = Buffer.from('\r\n', 'utf8');
  const closingBoundary = Buffer.from(`--${boundary}--\r\n`, 'utf8');

  const fieldBuffers = [
    buildTextFieldBuffer(
      boundary,
      'paths',
      JSON.stringify(items.map((item) => item.relativePath)),
    ),
    buildTextFieldBuffer(boundary, 'sender', sender || os.hostname()),
  ];

  if (Array.isArray(recipients) && recipients.length > 0) {
    fieldBuffers.push(
      buildTextFieldBuffer(boundary, 'recipients', JSON.stringify(recipients)),
    );
  }

  const partDescriptors = items.map((item) => ({
    item,
    headerBuf: buildFileHeaderBuffer(boundary, item.filename),
  }));

  const hasUnknownSize = items.some(
    (item) => Boolean(item.stream) || !Number.isFinite(item.size),
  );
  const totalPayloadBytes = hasUnknownSize
    ? null
    : items.reduce((sum, item) => sum + Math.max(0, Number(item.size) || 0), 0);

  const headers = {
    'Content-Type': `multipart/form-data; boundary=${boundary}`,
    Accept: 'application/json',
  };
  if (pin) {
    headers['X-AirBridge-Pin'] = pin;
  }

  if (!hasUnknownSize) {
    let contentLength = closingBoundary.length;
    for (const buf of fieldBuffers) {
      contentLength += buf.length;
    }
    for (const part of partDescriptors) {
      contentLength +=
        part.headerBuf.length +
        Math.max(0, Number(part.item.size) || 0) +
        crlf.length;
    }
    headers['Content-Length'] = String(contentLength);
  }

  const abortState = { aborted: false };
  let responseReceived = false;

  const req = client.request({
    protocol: targetUrl.protocol,
    hostname: targetUrl.hostname,
    port: targetUrl.port || (targetUrl.protocol === 'https:' ? 443 : 80),
    path: `${targetUrl.pathname}${targetUrl.search}`,
    method: 'POST',
    headers,
  });

  const responsePromise = new Promise((resolve, reject) => {
    req.once('error', (err) => {
      abortState.aborted = true;
      reject(err);
    });

    req.once('response', (res) => {
      responseReceived = true;
      abortState.aborted = true;
      const chunks = [];
      res.on('data', (chunk) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      res.once('error', reject);
      res.once('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8');
        let payload = null;
        if (rawBody) {
          try {
            payload = JSON.parse(rawBody);
          } catch {
            payload = null;
          }
        }
        resolve({
          statusCode: res.statusCode || 0,
          payload,
          rawBody,
        });
      });
    });
  });

  let transferredBytes = 0;
  let completedFiles = 0;
  const totalFiles = items.length;

  const emitProgress = (currentFile, force = false) => {
    if (typeof onProgress === 'function') {
      onProgress({
        transferredBytes,
        totalBytes: totalPayloadBytes,
        completedFiles,
        totalFiles,
        currentFile,
        force,
      });
    }
  };

  let writeError = null;
  try {
    for (const buf of fieldBuffers) {
      const ok = await writeBufferWithBackpressure(req, buf, abortState);
      if (!ok) break;
    }

    for (const { item, headerBuf } of partDescriptors) {
      if (abortState.aborted) break;
      const okHeader = await writeBufferWithBackpressure(
        req,
        headerBuf,
        abortState,
      );
      if (!okHeader) break;

      emitProgress(item.relativePath || item.filename, false);

      const sourceStream = item.stream
        ? item.stream
        : fs.createReadStream(item.fullPath);

      try {
        for await (const chunk of sourceStream) {
          if (abortState.aborted) {
            if (typeof sourceStream.destroy === 'function') {
              sourceStream.destroy();
            }
            break;
          }
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          if (buf.length > 0) {
            const okChunk = await writeBufferWithBackpressure(
              req,
              buf,
              abortState,
            );
            if (!okChunk) break;
            transferredBytes += buf.length;
            emitProgress(item.relativePath || item.filename, false);
          }
        }
      } catch (streamErr) {
        if (!responseReceived) {
          req.destroy(streamErr);
          throw streamErr;
        }
      }

      if (abortState.aborted) break;
      const okCrlf = await writeBufferWithBackpressure(req, crlf, abortState);
      if (!okCrlf) break;

      completedFiles += 1;
      emitProgress(item.relativePath || item.filename, false);
    }

    if (!abortState.aborted && !req.destroyed && !req.writableEnded) {
      await writeBufferWithBackpressure(req, closingBoundary, abortState);
      req.end();
    }
  } catch (err) {
    writeError = err;
    if (!responseReceived && !req.destroyed) {
      req.destroy(err);
    }
  }

  let result;
  try {
    result = await responsePromise;
  } catch (resErr) {
    throw writeError || resErr;
  }

  if (result.statusCode < 200 || result.statusCode >= 300) {
    const reason =
      (result.payload && result.payload.error) ||
      `Upload failed with HTTP ${result.statusCode}`;
    const err = new Error(reason);
    err.statusCode = result.statusCode;
    throw err;
  }

  if (writeError) {
    throw writeError;
  }

  emitProgress(null, true);
  return result.payload;
}

module.exports = {
  DEFAULT_STDIN_FILENAME,
  loadExcludePatterns,
  compileExcludeMatcher,
  sanitizeStdinFilename,
  collectUploadItems,
  uploadItems,
};
