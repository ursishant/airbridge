'use strict';

const path = require('node:path');
const {
  resolveWebSocketCtor,
  buildPeersWsUrl,
  attachWsListener,
  decodeMessageData,
  formatWsErrorMessage,
  closeSocketSafely,
} = require('./wsPeers');
const { mapWithConcurrency } = require('../../server/lib/concurrency');
const { compileExcludeMatcher } = require('../../server/lib/excludePatterns');
const {
  DEFAULT_CONCURRENCY,
  normalizeSafeRelativePath,
  resolveSafeOutputPath,
  encodeRemotePath,
  downloadAndMaybeDecryptFile,
} = require('./receive');
const { createCachedPassphraseResolver } = require('./e2ee');
const { formatBytes } = require('./progress');

const DEFAULT_INITIAL_RECONNECT_DELAY_MS = 500;
const DEFAULT_MAX_RECONNECT_DELAY_MS = 30000;

function computeReconnectDelayMs(attempt, options = {}) {
  const {
    initialDelayMs = DEFAULT_INITIAL_RECONNECT_DELAY_MS,
    maxDelayMs = DEFAULT_MAX_RECONNECT_DELAY_MS,
    factor = 2,
  } = options;
  const safeInitial =
    Number.isFinite(initialDelayMs) && initialDelayMs > 0
      ? initialDelayMs
      : DEFAULT_INITIAL_RECONNECT_DELAY_MS;
  const safeMax =
    Number.isFinite(maxDelayMs) && maxDelayMs >= safeInitial
      ? maxDelayMs
      : Math.max(safeInitial, DEFAULT_MAX_RECONNECT_DELAY_MS);
  const safeFactor = Number.isFinite(factor) && factor >= 1 ? factor : 2;
  const safeAttempt =
    Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : 0;
  return Math.min(
    safeMax,
    Math.round(safeInitial * Math.pow(safeFactor, safeAttempt)),
  );
}

function extractUploadedFiles(files) {
  if (!Array.isArray(files) || files.length === 0) {
    return [];
  }
  const items = [];
  for (const item of files) {
    if (typeof item === 'string' && item.trim()) {
      items.push({ path: item.trim(), size: null });
      continue;
    }
    if (!item || typeof item !== 'object') {
      continue;
    }
    const candidate =
      typeof item.relativePath === 'string' && item.relativePath.trim()
        ? item.relativePath.trim()
        : typeof item.name === 'string' && item.name.trim()
          ? item.name.trim()
          : null;
    if (candidate) {
      const numericSize = Number(item.size);
      const size =
        item.size !== null &&
        item.size !== undefined &&
        item.size !== '' &&
        Number.isFinite(numericSize) &&
        numericSize >= 0
          ? numericSize
          : null;
      items.push({ path: candidate, size });
    }
  }
  return items;
}

function extractUploadedFilePaths(files) {
  return extractUploadedFiles(files).map((item) => item.path);
}

function normalizeSenderFilters(from) {
  if (!Array.isArray(from) || from.length === 0) {
    return [];
  }
  return from
    .map((entry) =>
      String(entry || '')
        .trim()
        .toLowerCase(),
    )
    .filter(Boolean);
}

function matchesSenderFilter(normalizedFrom, sender, senderDeviceId) {
  if (normalizedFrom.length === 0) return true;
  const normSender =
    typeof sender === 'string' ? sender.trim().toLowerCase() : '';
  const normDeviceId =
    typeof senderDeviceId === 'string'
      ? senderDeviceId.trim().toLowerCase()
      : '';
  return normalizedFrom.some(
    (allowed) =>
      (normSender && normSender === allowed) ||
      (normDeviceId && normDeviceId === allowed),
  );
}

function formatReceivePrompt({ remotePath, size, sender, senderDeviceId }) {
  const sizePart =
    Number.isFinite(size) && size >= 0 ? ` (${formatBytes(size)})` : '';
  const senderLabel = sender || senderDeviceId;
  const fromPart = senderLabel ? ` from ${senderLabel}` : '';
  return `Receive ${remotePath}${sizePart}${fromPart}? [Y/n] `;
}

function createStdinLineReader(stdin) {
  let buffer = '';
  const lines = [];
  const waiters = [];
  let attached = false;
  let ended = false;

  const flushWaiters = (value) => {
    while (waiters.length > 0) {
      const resolve = waiters.shift();
      resolve(value);
    }
  };

  const deliverLine = (line) => {
    if (waiters.length > 0) {
      const resolve = waiters.shift();
      resolve(line);
    } else {
      lines.push(line);
    }
  };

  const onData = (chunk) => {
    buffer += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    let idx = buffer.indexOf('\n');
    while (idx !== -1) {
      let line = buffer.slice(0, idx);
      if (line.endsWith('\r')) {
        line = line.slice(0, -1);
      }
      buffer = buffer.slice(idx + 1);
      deliverLine(line);
      idx = buffer.indexOf('\n');
    }
  };

  const detach = () => {
    if (!attached || !stdin) return;
    attached = false;
    if (typeof stdin.off === 'function') {
      stdin.off('data', onData);
      stdin.off('end', onEnd);
      stdin.off('close', onEnd);
      stdin.off('error', onError);
    } else if (typeof stdin.removeListener === 'function') {
      stdin.removeListener('data', onData);
      stdin.removeListener('end', onEnd);
      stdin.removeListener('close', onEnd);
      stdin.removeListener('error', onError);
    }
    if (typeof stdin.pause === 'function') {
      try {
        stdin.pause();
      } catch {
        // Ignore pause errors
      }
    }
  };

  const onEnd = () => {
    ended = true;
    if (buffer.length > 0) {
      const remaining = buffer.replace(/\r$/, '');
      buffer = '';
      deliverLine(remaining);
    }
    detach();
    flushWaiters(null);
  };

  const onError = () => {
    ended = true;
    detach();
    flushWaiters(null);
  };

  const attach = () => {
    if (attached || ended || !stdin || typeof stdin.on !== 'function') {
      return;
    }
    attached = true;
    stdin.on('data', onData);
    stdin.on('end', onEnd);
    stdin.on('close', onEnd);
    stdin.on('error', onError);
    if (typeof stdin.resume === 'function') {
      stdin.resume();
    }
  };

  return {
    readLine() {
      if (lines.length > 0) {
        return Promise.resolve(lines.shift());
      }
      if (ended || !stdin || typeof stdin.on !== 'function') {
        return Promise.resolve(null);
      }
      attach();
      return new Promise((resolve) => {
        waiters.push(resolve);
      });
    },
    close() {
      ended = true;
      detach();
      flushWaiters(null);
    },
  };
}

function isFatalWsErrorEvent(errEvent) {
  const rawMessage =
    (errEvent && errEvent.error && errEvent.error.message) ||
    (errEvent && errEvent.message) ||
    '';
  return /\b401\b/.test(rawMessage) || /\b403\b/.test(rawMessage);
}

function isAbortError(err) {
  return Boolean(
    err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'),
  );
}

function watchFiles(options) {
  const {
    baseUrl,
    outDir = process.cwd(),
    overwrite = false,
    rename = false,
    resume = false,
    prompt = false,
    yes = false,
    json = false,
    filter = [],
    from = [],
    concurrency = DEFAULT_CONCURRENCY,
    pin = null,
    name = 'AirBridge CLI',
    decrypt = false,
    keepEncrypted = false,
    passphrase = null,
    passphraseEnv = null,
    passphraseFile = null,
    env = process.env,
    cwd = process.cwd(),
    stdin = process.stdin,
    stderr = process.stderr,
    promptPassphrase = null,
    fetchImpl = fetch,
    WebSocketImpl = null,
    tlsOptions = null,
    signal = null,
    initialReconnectDelayMs = DEFAULT_INITIAL_RECONNECT_DELAY_MS,
    maxReconnectDelayMs = DEFAULT_MAX_RECONNECT_DELAY_MS,
    setTimeoutImpl = setTimeout,
    clearTimeoutImpl = clearTimeout,
    onConnected = null,
    onFileReceived = null,
    onFileSkipped = null,
    onFileError = null,
    onReconnecting = null,
  } = options;

  if (rename && overwrite) {
    return Promise.reject(
      new Error('Cannot combine --rename with --overwrite.'),
    );
  }

  if (rename && resume) {
    return Promise.reject(new Error('Cannot combine --rename with --resume.'));
  }

  if (prompt && yes) {
    return Promise.reject(new Error('Cannot combine --prompt with --yes.'));
  }

  if (decrypt && keepEncrypted) {
    return Promise.reject(
      new Error('Cannot combine --decrypt with --keep-encrypted.'),
    );
  }

  let WebSocketCtor;
  let wsUrl;
  let hasCustomTls = false;
  let filterMatcher = null;
  try {
    if (Array.isArray(filter) && filter.length > 0) {
      filterMatcher = compileExcludeMatcher(filter);
    }
    wsUrl = buildPeersWsUrl(baseUrl, { pin, name });
    hasCustomTls = Boolean(
      wsUrl.startsWith('wss:') &&
      tlsOptions &&
      typeof tlsOptions === 'object' &&
      Object.keys(tlsOptions).length > 0,
    );
    WebSocketCtor =
      WebSocketImpl ||
      resolveWebSocketCtor({
        commandName: 'airbridge watch',
        preferWsPackage: hasCustomTls,
      });
  } catch (err) {
    return Promise.reject(err);
  }

  const resolvedOutDir = path.resolve(outDir);
  const createdDirs = new Set();
  const inFlightDirs = new Map();
  const inFlightBatches = new Set();
  const normalizedFrom = normalizeSenderFilters(from);
  const shouldPrompt = Boolean(
    prompt || (stdin && stdin.isTTY && !yes && !json),
  );
  const lineReader = createStdinLineReader(stdin);
  let promptQueue = Promise.resolve();

  const getPassphrase = createCachedPassphraseResolver({
    passphrase,
    passphraseEnv,
    passphraseFile,
    env,
    cwd,
    promptPassphrase,
    stdin,
    stderr,
    signal,
  });

  return new Promise((resolve, reject) => {
    let settled = false;
    let stopping = false;
    let activeWs = null;
    let activeUnsubscribers = [];
    let reconnectTimer = null;
    let reconnectAttempt = 0;
    let hasConnectedOnce = false;
    let downloadsCompleted = 0;

    const detachActiveSocket = (forceClose = false) => {
      for (const unsub of activeUnsubscribers.splice(0)) {
        try {
          unsub();
        } catch {
          // Ignore listener cleanup errors
        }
      }
      if (activeWs) {
        if (typeof activeWs.on === 'function') {
          activeWs.on('error', () => {});
        }
        closeSocketSafely(activeWs, forceClose, 'Watch stopped');
        activeWs = null;
      }
    };

    const clearReconnectTimer = () => {
      if (reconnectTimer !== null) {
        clearTimeoutImpl(reconnectTimer);
        reconnectTimer = null;
      }
    };

    const removeAbortListener = () => {
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
    };

    const finishResolve = () => {
      if (settled) return;
      settled = true;
      stopping = true;
      lineReader.close();
      removeAbortListener();
      clearReconnectTimer();
      detachActiveSocket(false);
      Promise.allSettled(inFlightBatches).then(() => {
        resolve({
          stopped: true,
          outDir: resolvedOutDir,
          downloadsCompleted,
        });
      });
    };

    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      stopping = true;
      lineReader.close();
      removeAbortListener();
      clearReconnectTimer();
      detachActiveSocket(true);
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const onAbort = () => {
      finishResolve();
    };

    if (signal) {
      if (signal.aborted) {
        finishResolve();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const confirmDownload = (info) => {
      if (!shouldPrompt) {
        return Promise.resolve(true);
      }
      const runPrompt = async () => {
        if (stopping || settled || (signal && signal.aborted)) {
          return false;
        }
        const promptText = formatReceivePrompt(info);
        if (stderr && typeof stderr.write === 'function') {
          stderr.write(promptText);
        }
        const answer = await lineReader.readLine();
        if (
          answer === null ||
          stopping ||
          settled ||
          (signal && signal.aborted)
        ) {
          return false;
        }
        const normalized = answer.trim().toLowerCase();
        return normalized === '' || normalized === 'y' || normalized === 'yes';
      };
      const queued = promptQueue.then(runPrompt, runPrompt);
      promptQueue = queued.then(
        () => {},
        () => {},
      );
      return queued;
    };

    const handleFilesUploaded = (msg) => {
      if (stopping || settled) return;
      if (msg.isSelfUpload === true) return;

      const uploadedFiles = extractUploadedFiles(msg.files);
      if (uploadedFiles.length === 0) return;

      const sender =
        typeof msg.sender === 'string' && msg.sender.trim()
          ? msg.sender.trim()
          : null;
      const senderDeviceId =
        typeof msg.senderDeviceId === 'string' && msg.senderDeviceId.trim()
          ? msg.senderDeviceId.trim()
          : null;

      if (!matchesSenderFilter(normalizedFrom, sender, senderDeviceId)) {
        return;
      }

      const batchPromise = mapWithConcurrency(
        uploadedFiles,
        concurrency,
        async ({ path: rawPath, size: announcedSize }) => {
          if (stopping || settled || (signal && signal.aborted)) {
            return;
          }
          try {
            const safeRel = normalizeSafeRelativePath(rawPath);
            if (filterMatcher && !filterMatcher.isEmpty) {
              const baseName = path.posix.basename(safeRel);
              if (!filterMatcher.isExcluded(safeRel, baseName, false)) {
                return;
              }
            }
            const accepted = await confirmDownload({
              remotePath: safeRel,
              size: announcedSize,
              sender,
              senderDeviceId,
            });
            if (!accepted) {
              if (!stopping && !settled && !(signal && signal.aborted)) {
                if (typeof onFileSkipped === 'function') {
                  onFileSkipped({
                    remotePath: safeRel,
                    size: announcedSize,
                    sender,
                    senderDeviceId,
                    reason: 'declined',
                  });
                }
              }
              return;
            }
            const { destPath } = resolveSafeOutputPath(resolvedOutDir, safeRel);
            const fileUrl = `${baseUrl}/api/files/${encodeRemotePath(safeRel)}`;
            const res = await downloadAndMaybeDecryptFile({
              url: fileUrl,
              destPath,
              remotePath: safeRel,
              outDir: resolvedOutDir,
              overwrite,
              rename,
              resume,
              pin,
              decrypt,
              keepEncrypted,
              getPassphrase,
              createdDirs,
              inFlightDirs,
              fetchImpl,
              signal,
            });
            downloadsCompleted += 1;
            if (typeof onFileReceived === 'function') {
              onFileReceived({
                remotePath: safeRel,
                localPath: res.localPath,
                size: res.size,
                renamed: res.decrypted
                  ? Boolean(res.renamed)
                  : res.localPath !== destPath,
                ...(res.decrypted ? { decrypted: true } : {}),
                ...(res.resumed ? { resumed: true } : {}),
                sender,
                senderDeviceId,
              });
            }
          } catch (err) {
            if ((stopping || (signal && signal.aborted)) && isAbortError(err)) {
              return;
            }
            if (typeof onFileError === 'function') {
              onFileError({
                remotePath: rawPath,
                error: err instanceof Error ? err : new Error(String(err)),
                sender,
                senderDeviceId,
              });
            }
          }
        },
      );

      inFlightBatches.add(batchPromise);
      batchPromise.finally(() => {
        inFlightBatches.delete(batchPromise);
      });
    };

    const scheduleReconnect = (reason) => {
      if (stopping || settled) return;
      clearReconnectTimer();
      const delayMs = computeReconnectDelayMs(reconnectAttempt, {
        initialDelayMs: initialReconnectDelayMs,
        maxDelayMs: maxReconnectDelayMs,
      });
      reconnectAttempt += 1;
      if (typeof onReconnecting === 'function') {
        onReconnecting({
          attempt: reconnectAttempt,
          delayMs,
          reason,
        });
      }
      reconnectTimer = setTimeoutImpl(() => {
        reconnectTimer = null;
        if (!stopping && !settled) {
          connect();
        }
      }, delayMs);
    };

    const connect = () => {
      if (stopping || settled) return;

      let ws;
      try {
        ws = hasCustomTls
          ? new WebSocketCtor(wsUrl, tlsOptions)
          : new WebSocketCtor(wsUrl);
      } catch (err) {
        scheduleReconnect(
          `Failed to open WebSocket: ${err && err.message ? err.message : String(err)}`,
        );
        return;
      }

      activeWs = ws;
      activeUnsubscribers = [];
      let connectionHandled = false;
      let lastErrorMessage = null;

      const onMessage = (eventOrRaw) => {
        if (stopping || settled || activeWs !== ws) return;
        decodeMessageData(eventOrRaw)
          .then((text) => {
            if (stopping || settled || activeWs !== ws || !text) return;
            let msg;
            try {
              msg = JSON.parse(text);
            } catch {
              return;
            }
            if (!msg || typeof msg !== 'object') return;

            if (msg.type === 'init') {
              const clientId =
                msg.clientId || (msg.deviceInfo && msg.deviceInfo.id) || null;
              const reconnected = hasConnectedOnce;
              hasConnectedOnce = true;
              reconnectAttempt = 0;
              if (typeof onConnected === 'function') {
                onConnected({
                  clientId,
                  baseUrl,
                  outDir: resolvedOutDir,
                  reconnected,
                });
              }
              return;
            }

            if (msg.type === 'files_uploaded') {
              handleFilesUploaded(msg);
              return;
            }

            if (msg.type === 'room_full') {
              const detail =
                msg.message ||
                `Room is full (${msg.currentCount || 0}/${msg.maxParticipants || 0} participants).`;
              finishReject(new Error(`Cannot watch files: ${detail}`));
              return;
            }

            if (msg.type === 'auth_required') {
              if (msg.requiresApproval) {
                finishReject(
                  new Error(
                    'Host device approval is required by Office Security before watching files.',
                  ),
                );
              } else {
                finishReject(
                  new Error(
                    'Office Security PIN is required. Re-run with --pin <pin>.',
                  ),
                );
              }
              return;
            }

            if (msg.type === 'device_id_conflict') {
              finishReject(
                new Error(
                  msg.error ||
                    'Device ID conflict while connecting to AirBridge.',
                ),
              );
            }
          })
          .catch(() => {
            // Ignore malformed frames and keep watching
          });
      };

      const onError = (errEvent) => {
        if (stopping || settled || activeWs !== ws) return;
        const formatted = formatWsErrorMessage(errEvent);
        lastErrorMessage = formatted;
        if (isFatalWsErrorEvent(errEvent)) {
          connectionHandled = true;
          finishReject(new Error(formatted));
          return;
        }
        if (connectionHandled) return;
        connectionHandled = true;
        detachActiveSocket(true);
        scheduleReconnect(formatted);
      };

      const onClose = (closeEvent) => {
        if (stopping || settled || activeWs !== ws || connectionHandled) return;
        connectionHandled = true;
        const code =
          closeEvent && typeof closeEvent === 'object'
            ? closeEvent.code
            : closeEvent;
        const reason =
          closeEvent && typeof closeEvent === 'object' ? closeEvent.reason : '';

        if (code === 4003) {
          finishReject(new Error('Cannot watch files: Room is full.'));
          return;
        }

        detachActiveSocket(false);
        const closeDetail =
          lastErrorMessage ||
          (reason
            ? `WebSocket closed: ${reason}`
            : code
              ? `WebSocket closed (code ${code})`
              : 'WebSocket closed');
        scheduleReconnect(closeDetail);
      };

      activeUnsubscribers.push(attachWsListener(ws, 'message', onMessage));
      activeUnsubscribers.push(attachWsListener(ws, 'error', onError));
      activeUnsubscribers.push(attachWsListener(ws, 'close', onClose));
    };

    connect();
  });
}

module.exports = {
  DEFAULT_INITIAL_RECONNECT_DELAY_MS,
  DEFAULT_MAX_RECONNECT_DELAY_MS,
  computeReconnectDelayMs,
  extractUploadedFiles,
  extractUploadedFilePaths,
  formatReceivePrompt,
  watchFiles,
};
