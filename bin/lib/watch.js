'use strict';

const { spawn } = require('node:child_process');
const path = require('node:path');
const readline = require('node:readline');
const {
  validateExcludePatterns,
  matchSegmentGlob,
  matchPathSegments,
} = require('../../server/lib/excludePatterns');
const {
  normalizeSafeRelativePath,
  resolveSafeOutputPath,
  resolveSameOriginApiUrl,
  encodeRemotePath,
  downloadUrlToFile,
} = require('./receive');
const { createPersistentWsClient } = require('./wsClient');
const { formatBytes } = require('./progress');
const { sendDesktopNotification } = require('./notify');

const MAX_DEDUP_ENTRIES = 2000;
const DEFAULT_DEDUP_WINDOW_MS = 30000;
const DEFAULT_EXEC_TIMEOUT_MS = 30000;

function compileFilterMatcher(rawPatterns = []) {
  const validation = validateExcludePatterns(rawPatterns);
  if (!validation.ok) {
    throw new Error(validation.error.replace(/exclude/gi, 'filter'));
  }

  const rules = validation.patterns.map((raw) => {
    const clean = raw.endsWith('/') ? raw.slice(0, -1) : raw;
    const hasSlash = clean.includes('/');
    return {
      raw,
      clean,
      hasSlash,
      segments: clean.split('/'),
    };
  });

  function matches(relPosix) {
    if (rules.length === 0) return true;
    const cleanFull = String(relPosix || '')
      .replace(/\\/g, '/')
      .replace(/^\/+/, '')
      .replace(/\/+$/, '');
    if (!cleanFull) return false;

    const fullSegments = cleanFull.split('/');
    const baseName = fullSegments[fullSegments.length - 1];

    for (const rule of rules) {
      if (!rule.hasSlash) {
        if (matchSegmentGlob(rule.clean, baseName)) {
          return true;
        }
        continue;
      }
      if (matchPathSegments(rule.segments, fullSegments)) {
        return true;
      }
    }

    return false;
  }

  return {
    patterns: validation.patterns,
    isEmpty: rules.length === 0,
    matches,
  };
}

function runExecHook(command, metadata, options = {}) {
  const {
    env = process.env,
    cwd = process.cwd(),
    timeoutMs = DEFAULT_EXEC_TIMEOUT_MS,
    spawnImpl = spawn,
  } = options;

  return new Promise((resolve) => {
    const hookEnv = {
      ...env,
      AIRBRIDGE_FILE_PATH: String(metadata.filePath || ''),
      AIRBRIDGE_REMOTE_PATH: String(metadata.remotePath || ''),
      AIRBRIDGE_FILE_SIZE: String(
        Number.isFinite(metadata.fileSize) ? metadata.fileSize : 0,
      ),
      AIRBRIDGE_SENDER: String(metadata.sender || 'Unknown Device'),
    };

    let child;
    try {
      child = spawnImpl(command, [], {
        shell: true,
        cwd,
        env: hookEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      resolve({
        ok: false,
        code: null,
        signal: null,
        timedOut: false,
        stdout: '',
        stderr: '',
        error: err && err.message ? err.message : String(err),
      });
      return;
    }

    const stdoutChunks = [];
    const stderrChunks = [];
    let settled = false;
    let timedOut = false;
    let killFallbackTimer = null;

    if (child.stdout && typeof child.stdout.on === 'function') {
      child.stdout.on('data', (chunk) => stdoutChunks.push(Buffer.from(chunk)));
    }
    if (child.stderr && typeof child.stderr.on === 'function') {
      child.stderr.on('data', (chunk) => stderrChunks.push(Buffer.from(chunk)));
    }

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      clearTimeout(killFallbackTimer);
      resolve({
        ...result,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      });
    };

    const effectiveTimeout = Math.max(
      100,
      Number(timeoutMs) || DEFAULT_EXEC_TIMEOUT_MS,
    );
    const timeoutTimer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore kill failures
      }
      killFallbackTimer = setTimeout(() => {
        if (!settled) {
          try {
            child.kill('SIGKILL');
          } catch {
            // Ignore kill failures
          }
          finish({
            ok: false,
            code: null,
            signal: 'SIGKILL',
            timedOut: true,
            error: `Hook timed out after ${effectiveTimeout}ms`,
          });
        }
      }, 1000);
      killFallbackTimer.unref?.();
    }, effectiveTimeout);
    timeoutTimer.unref?.();

    child.on('error', (err) => {
      finish({
        ok: false,
        code: null,
        signal: null,
        timedOut,
        error: err && err.message ? err.message : String(err),
      });
    });

    child.on('close', (code, signal) => {
      if (timedOut) {
        finish({
          ok: false,
          code,
          signal,
          timedOut: true,
          error: `Hook timed out after ${effectiveTimeout}ms`,
        });
        return;
      }
      finish({
        ok: code === 0,
        code,
        signal,
        timedOut: false,
        error:
          code === 0
            ? null
            : `Hook exited with ${signal ? `signal ${signal}` : `code ${code}`}`,
      });
    });
  });
}

function promptConfirm(question, stdin, stderr, signal) {
  return new Promise((resolve) => {
    if (signal && signal.aborted) {
      resolve(false);
      return;
    }

    const rl = readline.createInterface({
      input: stdin,
      output: stderr,
      terminal: Boolean(
        stdin && stdin.isTTY && typeof stdin.setRawMode === 'function',
      ),
    });

    let settled = false;
    const finish = (answer) => {
      if (settled) return;
      settled = true;
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
      try {
        rl.close();
      } catch {
        // Ignore readline close errors
      }
      resolve(answer);
    };

    const onAbort = () => finish(false);
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    rl.once('close', () => finish(false));
    rl.question(question, (answer) => {
      const normalized = String(answer || '')
        .trim()
        .toLowerCase();
      finish(normalized === 'y' || normalized === 'yes');
    });
  });
}

function createSessionDeduplicator(options = {}) {
  const maxEntries = Math.max(
    10,
    Number(options.maxEntries) || MAX_DEDUP_ENTRIES,
  );
  const windowMs = Math.max(
    1000,
    Number(options.windowMs) || DEFAULT_DEDUP_WINDOW_MS,
  );
  const seen = new Map();

  function buildKey(safeRel, file, sender, senderDeviceId) {
    const size = Number.isFinite(Number(file && file.size))
      ? Number(file.size)
      : '';
    const uploadedAt =
      file &&
      typeof file.uploadedAt === 'number' &&
      Number.isFinite(file.uploadedAt)
        ? file.uploadedAt
        : null;
    if (uploadedAt !== null) {
      return {
        key: `ts:${safeRel}\0${size}\0${uploadedAt}\0${senderDeviceId || ''}`,
        persistent: true,
      };
    }
    return {
      key: `rel:${safeRel}\0${size}\0${senderDeviceId || sender || ''}`,
      persistent: false,
    };
  }

  function checkAndRecord(
    safeRel,
    file,
    sender,
    senderDeviceId,
    now = Date.now(),
  ) {
    const { key, persistent } = buildKey(safeRel, file, sender, senderDeviceId);
    const existing = seen.get(key);
    if (existing !== undefined) {
      if (persistent || now - existing < windowMs) {
        return true;
      }
    }
    seen.set(key, now);
    if (seen.size > maxEntries) {
      const oldestKey = seen.keys().next().value;
      if (oldestKey !== undefined) {
        seen.delete(oldestKey);
      }
    }
    return false;
  }

  return { checkAndRecord };
}

function validateWatchOptions(options) {
  const {
    filter = [],
    clipboard = false,
    yes = false,
    outDirExplicit = false,
    exec = null,
    overwrite = false,
    rename = false,
    stdin = process.stdin,
  } = options;

  const filterMatcher = compileFilterMatcher(filter);
  const watchFiles =
    !clipboard ||
    yes ||
    Boolean(outDirExplicit) ||
    filterMatcher.patterns.length > 0 ||
    Boolean(exec) ||
    overwrite ||
    rename;

  if (watchFiles && !yes && !(stdin && stdin.isTTY)) {
    throw new Error(
      'Interactive confirmation requires a TTY stdin. Pass --yes (-y) to automatically accept incoming transfers.',
    );
  }

  return { filterMatcher, watchFiles };
}

async function runWatch(options) {
  const {
    baseUrl,
    outDir = process.cwd(),
    outDirExplicit = false,
    pin = null,
    sender = null,
    yes = false,
    overwrite = false,
    rename = false,
    filter = [],
    clipboard = false,
    exec = null,
    execTimeoutMs = DEFAULT_EXEC_TIMEOUT_MS,
    includeSelf = false,
    notify = false,
    json = false,
    stdout = process.stdout,
    stderr = process.stderr,
    stdin = process.stdin,
    env = process.env,
    cwd = process.cwd(),
    signal = null,
    fetchImpl = fetch,
    WebSocketImpl = null,
    spawnImpl = spawn,
    notifyImpl = sendDesktopNotification,
    reconnectBaseDelayMs,
    reconnectMaxDelayMs,
    dedupWindowMs = DEFAULT_DEDUP_WINDOW_MS,
  } = options;

  const { filterMatcher, watchFiles } = validateWatchOptions({
    filter,
    clipboard,
    yes,
    outDirExplicit,
    exec,
    overwrite,
    rename,
    stdin,
  });

  const resolvedOutDir = path.resolve(outDir);
  const createdDirs = new Set();
  const inFlightDirs = new Map();
  const deduplicator = createSessionDeduplicator({ windowMs: dedupWindowMs });
  const abortController = new AbortController();

  const emitNdjson = (eventObj) => {
    stdout.write(`${JSON.stringify(eventObj)}\n`);
  };

  let stopping = false;
  let workQueue = Promise.resolve();
  let wsClient = null;
  let settleRun = null;

  const enqueueWork = (fn) => {
    workQueue = workQueue
      .then(() => {
        if (stopping) return undefined;
        return fn();
      })
      .catch((err) => {
        const message = err && err.message ? err.message : String(err);
        if (json) {
          emitNdjson({ type: 'error', error: message });
        } else {
          stderr.write(`Watch error: ${message}\n`);
        }
      });
  };

  async function handleFilesUploaded(msg) {
    if (!watchFiles || stopping) return;
    if (msg.isSelfUpload && !includeSelf) return;

    const rawFiles = Array.isArray(msg.files) ? msg.files : [];
    if (rawFiles.length === 0) return;

    const batchSender =
      typeof msg.sender === 'string' && msg.sender.trim()
        ? msg.sender.trim()
        : 'Unknown Device';
    const senderDeviceId =
      typeof msg.senderDeviceId === 'string' && msg.senderDeviceId.trim()
        ? msg.senderDeviceId.trim()
        : null;

    const candidates = [];
    for (const file of rawFiles) {
      if (!file || typeof file !== 'object' || file.isDirectory) {
        continue;
      }
      const rawRel =
        typeof file.relativePath === 'string' && file.relativePath.trim()
          ? file.relativePath
          : file.name;
      if (!rawRel) continue;

      let safeRel;
      try {
        safeRel = normalizeSafeRelativePath(rawRel);
      } catch (err) {
        const reason = err && err.message ? err.message : String(err);
        if (json) {
          emitNdjson({
            type: 'file_error',
            remotePath: String(rawRel),
            sender: batchSender,
            error: reason,
          });
        } else {
          stderr.write(`Skipped unsafe path "${rawRel}": ${reason}\n`);
        }
        continue;
      }

      if (!filterMatcher.matches(safeRel)) {
        continue;
      }

      if (
        deduplicator.checkAndRecord(safeRel, file, batchSender, senderDeviceId)
      ) {
        continue;
      }

      candidates.push({ file, safeRel });
    }

    if (candidates.length === 0) return;

    if (!yes) {
      const totalBytes = candidates.reduce(
        (sum, entry) => sum + (Number(entry.file.size) || 0),
        0,
      );
      const previewNames = candidates
        .slice(0, 3)
        .map((entry) => entry.safeRel)
        .join(', ');
      const extraCount =
        candidates.length > 3 ? `, +${candidates.length - 3} more` : '';
      const question = `Incoming from ${batchSender}: ${candidates.length} file(s) (${formatBytes(totalBytes)}) [${previewNames}${extraCount}]. Download? [y/N] `;
      const accepted = await promptConfirm(
        question,
        stdin,
        stderr,
        abortController.signal,
      );
      if (stopping) return;
      if (!accepted) {
        if (json) {
          emitNdjson({
            type: 'batch_skipped',
            sender: batchSender,
            files: candidates.map((entry) => entry.safeRel),
          });
        } else {
          stderr.write(
            `Skipped ${candidates.length} file(s) from ${batchSender}.\n`,
          );
        }
        return;
      }
    }

    for (const { file, safeRel } of candidates) {
      if (stopping) break;

      let destPath;
      let fileUrl;
      try {
        const resolved = resolveSafeOutputPath(resolvedOutDir, safeRel);
        destPath = resolved.destPath;
        fileUrl =
          typeof file.path === 'string' && file.path.startsWith('/api/')
            ? resolveSameOriginApiUrl(baseUrl, file.path)
            : `${baseUrl}/api/files/${encodeRemotePath(safeRel)}`;
      } catch (err) {
        const reason = err && err.message ? err.message : String(err);
        if (json) {
          emitNdjson({
            type: 'file_error',
            remotePath: safeRel,
            sender: batchSender,
            error: reason,
          });
        } else {
          stderr.write(`Error preparing "${safeRel}": ${reason}\n`);
        }
        continue;
      }

      let downloadRes;
      try {
        downloadRes = await downloadUrlToFile({
          url: fileUrl,
          destPath,
          overwrite,
          rename,
          pin,
          createdDirs,
          inFlightDirs,
          fetchImpl,
          label: safeRel,
          signal: abortController.signal,
        });
      } catch (err) {
        if (stopping && err && err.name === 'AbortError') {
          break;
        }
        const reason = err && err.message ? err.message : String(err);
        if (json) {
          emitNdjson({
            type: 'file_error',
            remotePath: safeRel,
            sender: batchSender,
            error: reason,
          });
        } else {
          stderr.write(`Failed to download "${safeRel}": ${reason}\n`);
        }
        continue;
      }

      const savedRecord = {
        type: 'file_saved',
        remotePath: safeRel,
        localPath: downloadRes.path,
        size: downloadRes.bytesWritten,
        sender: batchSender,
      };

      if (json) {
        emitNdjson(savedRecord);
      } else {
        stdout.write(
          `Saved ${safeRel} -> ${downloadRes.path} (${formatBytes(downloadRes.bytesWritten)}) from ${batchSender}\n`,
        );
      }

      if (notify) {
        await notifyImpl(
          'AirBridge',
          `Received ${safeRel} (${formatBytes(downloadRes.bytesWritten)}) from ${batchSender}`,
        );
      }

      if (exec && !stopping) {
        const hookResult = await runExecHook(
          exec,
          {
            filePath: downloadRes.path,
            remotePath: safeRel,
            fileSize: downloadRes.bytesWritten,
            sender: batchSender,
          },
          {
            env,
            cwd,
            timeoutMs: execTimeoutMs,
            spawnImpl,
          },
        );
        if (!hookResult.ok) {
          if (json) {
            emitNdjson({
              type: 'hook_error',
              remotePath: safeRel,
              localPath: downloadRes.path,
              code: hookResult.code,
              timedOut: hookResult.timedOut,
              error: hookResult.error,
            });
          } else {
            stderr.write(
              `Hook failed for ${downloadRes.path}: ${hookResult.error}${hookResult.stderr ? ` (${hookResult.stderr.trim()})` : ''}\n`,
            );
          }
        }
      }
    }
  }

  async function handleClipboardSync(msg) {
    if (!clipboard || stopping) return;
    const payload =
      msg && msg.payload && typeof msg.payload === 'object'
        ? msg.payload
        : null;
    if (!payload || typeof payload.text !== 'string') return;

    const text = payload.text;
    const from =
      typeof payload.from === 'string' && payload.from.trim()
        ? payload.from.trim()
        : null;
    const timestamp =
      typeof payload.timestamp === 'number' &&
      Number.isFinite(payload.timestamp)
        ? payload.timestamp
        : Date.now();

    if (json) {
      emitNdjson({
        type: 'clipboard_sync',
        text,
        from,
        timestamp,
        id: payload.id || null,
      });
    } else {
      stdout.write(text.endsWith('\n') ? text : `${text}\n`);
    }

    if (notify) {
      const preview = text.length > 80 ? `${text.slice(0, 77)}...` : text;
      await notifyImpl(
        'AirBridge Clipboard',
        `${from ? `${from}: ` : ''}${preview.replace(/\r?\n/g, ' ')}`,
      );
    }
  }

  return new Promise((resolve, reject) => {
    let settled = false;

    const cleanupSignals = () => {
      process.off('SIGINT', onProcessSignal);
      process.off('SIGTERM', onProcessSignal);
      if (signal) {
        signal.removeEventListener('abort', onExternalAbort);
      }
    };

    const shutdown = (fatalError = null) => {
      if (stopping) return;
      stopping = true;
      cleanupSignals();
      if (wsClient) {
        wsClient.close();
      }
      abortController.abort();

      workQueue.finally(() => {
        if (settled) return;
        settled = true;
        if (fatalError) {
          reject(fatalError);
        } else {
          resolve(0);
        }
      });
    };

    settleRun = shutdown;

    const onProcessSignal = () => {
      shutdown(null);
    };

    const onExternalAbort = () => {
      shutdown(null);
    };

    process.on('SIGINT', onProcessSignal);
    process.on('SIGTERM', onProcessSignal);
    if (signal) {
      if (signal.aborted) {
        shutdown(null);
        return;
      }
      signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    wsClient = createPersistentWsClient({
      baseUrl,
      pin,
      name: sender || 'AirBridge CLI Watch',
      WebSocketImpl,
      reconnectBaseDelayMs,
      reconnectMaxDelayMs,
      onInit: (msg, { reconnected }) => {
        if (stopping) return;
        const clientId =
          msg.clientId || (msg.deviceInfo && msg.deviceInfo.id) || null;
        if (json) {
          emitNdjson({
            type: reconnected ? 'reconnected' : 'connected',
            clientId,
            url: baseUrl,
            outDir: watchFiles ? resolvedOutDir : null,
          });
        } else if (reconnected) {
          stderr.write(`Reconnected to ${baseUrl}.\n`);
        } else if (watchFiles && clipboard) {
          stderr.write(
            `Watching ${baseUrl} for incoming files (saving to ${resolvedOutDir}) and clipboard updates...\n`,
          );
        } else if (clipboard) {
          stderr.write(`Watching ${baseUrl} for clipboard updates...\n`);
        } else {
          stderr.write(
            `Watching ${baseUrl} for incoming files (saving to ${resolvedOutDir})...\n`,
          );
        }
      },
      onFilesUploaded: (msg) => {
        enqueueWork(() => handleFilesUploaded(msg));
      },
      onClipboardSync: (msg) => {
        enqueueWork(() => handleClipboardSync(msg));
      },
      onDisconnect: ({ reason, attempt, nextRetryMs }) => {
        if (stopping) return;
        if (json) {
          emitNdjson({
            type: 'disconnected',
            attempt,
            nextRetryMs,
            reason: reason || null,
          });
        } else {
          const detail = reason ? ` (${reason})` : '';
          stderr.write(
            `Connection lost${detail}. Reconnecting in ${nextRetryMs}ms (attempt ${attempt})...\n`,
          );
        }
      },
      onFatalError: (err) => {
        settleRun(err);
      },
    });

    wsClient.start();
  });
}

module.exports = {
  MAX_DEDUP_ENTRIES,
  DEFAULT_DEDUP_WINDOW_MS,
  DEFAULT_EXEC_TIMEOUT_MS,
  compileFilterMatcher,
  validateWatchOptions,
  runExecHook,
  createSessionDeduplicator,
  runWatch,
};
