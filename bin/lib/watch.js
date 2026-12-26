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
const {
  DEFAULT_CONCURRENCY,
  normalizeConcurrency,
  getDefaultDecryptConcurrency,
  resolveDecryptConcurrency,
  resolveMaxPendingDecryptions,
  shouldDecryptTarget,
  makeTempPath,
  normalizeSafeRelativePath,
  resolveSafeOutputPath,
  encodeRemotePath,
  ensureDirCached,
  downloadUrlToFile,
  decryptDownloadedFile,
} = require('./receive');
const { unlinkQuietly } = require('./transferHelpers');
const { resolvePassphrase } = require('./e2ee');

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

function extractUploadedFilePaths(files) {
  if (!Array.isArray(files) || files.length === 0) {
    return [];
  }
  const paths = [];
  for (const item of files) {
    if (typeof item === 'string' && item.trim()) {
      paths.push(item.trim());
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
      paths.push(candidate);
    }
  }
  return paths;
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

function resolveWatchDecryptConcurrency(value = null) {
  const num = Number(value);
  if (Number.isFinite(num) && num >= 1) {
    return resolveDecryptConcurrency(num);
  }
  const uvPool = Number.parseInt(process.env.UV_THREADPOOL_SIZE || '', 10);
  const threadpoolSize =
    Number.isFinite(uvPool) && uvPool > 0 ? Math.min(uvPool, 1024) : 4;
  const libuvSafeCap = threadpoolSize > 1 ? threadpoolSize - 1 : 1;
  return Math.max(1, Math.min(getDefaultDecryptConcurrency(), libuvSafeCap));
}

function watchFiles(options) {
  const {
    baseUrl,
    outDir = process.cwd(),
    overwrite = false,
    rename = false,
    concurrency = DEFAULT_CONCURRENCY,
    decryptConcurrency = null,
    maxPendingDecryptions = null,
    decryptFileImpl = decryptDownloadedFile,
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
    onFileError = null,
    onReconnecting = null,
  } = options;

  if (rename && overwrite) {
    return Promise.reject(
      new Error('Cannot combine --rename with --overwrite.'),
    );
  }

  if (decrypt && keepEncrypted) {
    return Promise.reject(
      new Error('Cannot combine --decrypt with --keep-encrypted.'),
    );
  }

  let WebSocketCtor;
  let wsUrl;
  let hasCustomTls = false;
  try {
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
  const downloadConcurrency = normalizeConcurrency(concurrency);
  const decryptConcurrencyLimit =
    resolveWatchDecryptConcurrency(decryptConcurrency);
  const maxPendingDecrypt = resolveMaxPendingDecryptions(
    maxPendingDecryptions,
    decryptConcurrencyLimit,
  );

  let cachedPassphrasePromise = null;
  const getPassphrase = () => {
    if (!cachedPassphrasePromise) {
      cachedPassphrasePromise = resolvePassphrase({
        passphrase,
        passphraseEnv,
        passphraseFile,
        env,
        cwd,
        promptPassphrase,
        stdin,
        stderr,
        signal,
      }).catch((err) => {
        cachedPassphrasePromise = null;
        throw err;
      });
    }
    return cachedPassphrasePromise;
  };

  return new Promise((resolve, reject) => {
    let settled = false;
    let stopping = false;
    let activeWs = null;
    let activeUnsubscribers = [];
    let reconnectTimer = null;
    let reconnectAttempt = 0;
    let hasConnectedOnce = false;
    let downloadsCompleted = 0;

    // Persistent two-stage bounded pipeline state
    const downloadQueue = [];
    let queuedPlainCount = 0;
    const queuedByPath = new Map();
    const activePaths = new Set();
    const pendingFollowUpByPath = new Map();
    const decryptQueue = [];
    const activeTasks = new Set();
    let activeDownloads = 0;
    let activeDecrypts = 0;
    let reservedDecryptSlots = 0;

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

    const clearPendingQueuesAndCleanup = () => {
      downloadQueue.length = 0;
      queuedPlainCount = 0;
      queuedByPath.clear();
      pendingFollowUpByPath.clear();

      const cleanupPromises = [];
      const unstartedDecrypts = decryptQueue.splice(0);
      for (const item of unstartedDecrypts) {
        reservedDecryptSlots = Math.max(0, reservedDecryptSlots - 1);
        activePaths.delete(item.remotePath);
        cleanupPromises.push(unlinkQuietly(item.tempEncPath));
      }
      return cleanupPromises;
    };

    const finishResolve = () => {
      if (settled) return;
      settled = true;
      stopping = true;
      removeAbortListener();
      clearReconnectTimer();
      detachActiveSocket(false);
      const cleanupPromises = clearPendingQueuesAndCleanup();
      Promise.allSettled([...activeTasks, ...cleanupPromises]).then(() => {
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
      removeAbortListener();
      clearReconnectTimer();
      detachActiveSocket(true);
      clearPendingQueuesAndCleanup();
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

    const enqueueJob = (job) => {
      if (stopping || settled || (signal && signal.aborted)) return;

      if (activePaths.has(job.remotePath)) {
        pendingFollowUpByPath.set(job.remotePath, job);
        return;
      }

      const existingQueued = queuedByPath.get(job.remotePath);
      if (existingQueued) {
        existingQueued.sender = job.sender;
        existingQueued.senderDeviceId = job.senderDeviceId;
        return;
      }

      queuedByPath.set(job.remotePath, job);
      downloadQueue.push(job);
      if (!job.needsDecrypt) {
        queuedPlainCount += 1;
      }
    };

    const releaseActivePath = (remotePath) => {
      activePaths.delete(remotePath);
      const followUp = pendingFollowUpByPath.get(remotePath);
      if (!followUp) return;
      pendingFollowUpByPath.delete(remotePath);
      if (stopping || settled || (signal && signal.aborted)) return;
      enqueueJob(followUp);
    };

    const dequeueNextDownloadJob = () => {
      if (downloadQueue.length === 0) return null;
      if (reservedDecryptSlots < maxPendingDecrypt) {
        const job = downloadQueue.shift();
        queuedByPath.delete(job.remotePath);
        if (!job.needsDecrypt) {
          queuedPlainCount -= 1;
        }
        return job;
      }
      if (queuedPlainCount === 0) {
        return null;
      }
      const idx = downloadQueue.findIndex((item) => !item.needsDecrypt);
      if (idx === -1) {
        return null;
      }
      const [job] = downloadQueue.splice(idx, 1);
      queuedByPath.delete(job.remotePath);
      queuedPlainCount -= 1;
      return job;
    };

    const trackTask = (promise) => {
      activeTasks.add(promise);
      promise.finally(() => {
        activeTasks.delete(promise);
      });
    };

    const runDecryptJob = async (item) => {
      try {
        if (stopping || settled || (signal && signal.aborted)) {
          await unlinkQuietly(item.tempEncPath);
          return;
        }
        const resolvedPassphrase = await getPassphrase();
        if (stopping || settled || (signal && signal.aborted)) {
          await unlinkQuietly(item.tempEncPath);
          return;
        }
        const decrypted = await decryptFileImpl({
          encryptedPath: item.tempEncPath,
          removeEncryptedSource: true,
          targetDir: item.targetDir,
          outDir: resolvedOutDir,
          fallbackName: path.basename(item.destPath),
          overwrite,
          rename,
          passphrase: resolvedPassphrase,
          createdDirs,
          inFlightDirs,
          signal,
        });
        downloadsCompleted += 1;
        if (typeof onFileReceived === 'function') {
          onFileReceived({
            remotePath: item.remotePath,
            localPath: decrypted.localPath,
            size: decrypted.size,
            renamed: Boolean(decrypted.renamed),
            decrypted: true,
            sender: item.sender,
            senderDeviceId: item.senderDeviceId,
          });
        }
      } catch (err) {
        await unlinkQuietly(item.tempEncPath);
        if ((stopping || (signal && signal.aborted)) && isAbortError(err)) {
          return;
        }
        if (typeof onFileError === 'function') {
          onFileError({
            remotePath: item.remotePath,
            error: err instanceof Error ? err : new Error(String(err)),
            sender: item.sender,
            senderDeviceId: item.senderDeviceId,
          });
        }
      } finally {
        activeDecrypts -= 1;
        reservedDecryptSlots = Math.max(0, reservedDecryptSlots - 1);
        releaseActivePath(item.remotePath);
        pumpDecrypts();
        pumpDownloads();
      }
    };

    const pumpDecrypts = () => {
      if (stopping || settled || (signal && signal.aborted)) return;
      while (
        activeDecrypts < decryptConcurrencyLimit &&
        decryptQueue.length > 0
      ) {
        const item = decryptQueue.shift();
        activeDecrypts += 1;
        trackTask(runDecryptJob(item));
      }
    };

    const runPlainDownloadJob = async (job) => {
      try {
        if (stopping || settled || (signal && signal.aborted)) {
          return;
        }
        const fileUrl = `${baseUrl}/api/files/${encodeRemotePath(job.remotePath)}`;
        const res = await downloadUrlToFile({
          url: fileUrl,
          destPath: job.destPath,
          overwrite,
          rename,
          resume: false,
          pin,
          createdDirs,
          inFlightDirs,
          fetchImpl,
          signal,
        });
        downloadsCompleted += 1;
        if (typeof onFileReceived === 'function') {
          onFileReceived({
            remotePath: job.remotePath,
            localPath: res.path,
            size: res.bytesWritten,
            renamed: res.path !== job.destPath,
            sender: job.sender,
            senderDeviceId: job.senderDeviceId,
          });
        }
      } catch (err) {
        if ((stopping || (signal && signal.aborted)) && isAbortError(err)) {
          return;
        }
        if (typeof onFileError === 'function') {
          onFileError({
            remotePath: job.remotePath,
            error: err instanceof Error ? err : new Error(String(err)),
            sender: job.sender,
            senderDeviceId: job.senderDeviceId,
          });
        }
      } finally {
        activeDownloads -= 1;
        releaseActivePath(job.remotePath);
        pumpDownloads();
      }
    };

    const runEncryptedDownloadJob = async (job) => {
      let tempEncPath = null;
      let handedOffToDecrypt = false;
      try {
        if (stopping || settled || (signal && signal.aborted)) {
          return;
        }
        const targetDir = path.dirname(job.destPath);
        await ensureDirCached(targetDir, createdDirs, inFlightDirs);
        if (stopping || settled || (signal && signal.aborted)) {
          return;
        }
        tempEncPath = makeTempPath(targetDir, 'enc');
        const fileUrl = `${baseUrl}/api/files/${encodeRemotePath(job.remotePath)}`;
        await downloadUrlToFile({
          url: fileUrl,
          destPath: tempEncPath,
          overwrite: true,
          resume: false,
          pin,
          createdDirs,
          inFlightDirs,
          fetchImpl,
          signal,
        });
        if (stopping || settled || (signal && signal.aborted)) {
          await unlinkQuietly(tempEncPath);
          tempEncPath = null;
          return;
        }
        decryptQueue.push({
          remotePath: job.remotePath,
          destPath: job.destPath,
          targetDir,
          tempEncPath,
          sender: job.sender,
          senderDeviceId: job.senderDeviceId,
        });
        handedOffToDecrypt = true;
      } catch (err) {
        if (tempEncPath) {
          await unlinkQuietly(tempEncPath);
        }
        if ((stopping || (signal && signal.aborted)) && isAbortError(err)) {
          return;
        }
        if (typeof onFileError === 'function') {
          onFileError({
            remotePath: job.remotePath,
            error: err instanceof Error ? err : new Error(String(err)),
            sender: job.sender,
            senderDeviceId: job.senderDeviceId,
          });
        }
      } finally {
        activeDownloads -= 1;
        if (!handedOffToDecrypt) {
          reservedDecryptSlots = Math.max(0, reservedDecryptSlots - 1);
          releaseActivePath(job.remotePath);
        } else {
          pumpDecrypts();
        }
        pumpDownloads();
      }
    };

    const pumpDownloads = () => {
      if (stopping || settled || (signal && signal.aborted)) return;
      while (activeDownloads < downloadConcurrency) {
        const job = dequeueNextDownloadJob();
        if (!job) break;
        activeDownloads += 1;
        activePaths.add(job.remotePath);
        if (job.needsDecrypt) {
          reservedDecryptSlots += 1;
          trackTask(runEncryptedDownloadJob(job));
        } else {
          trackTask(runPlainDownloadJob(job));
        }
      }
    };

    const handleFilesUploaded = (msg) => {
      if (stopping || settled) return;
      if (msg.isSelfUpload === true) return;

      const rawPaths = extractUploadedFilePaths(msg.files);
      if (rawPaths.length === 0) return;

      const sender =
        typeof msg.sender === 'string' && msg.sender.trim()
          ? msg.sender.trim()
          : null;
      const senderDeviceId =
        typeof msg.senderDeviceId === 'string' && msg.senderDeviceId.trim()
          ? msg.senderDeviceId.trim()
          : null;

      for (const rawPath of rawPaths) {
        if (stopping || settled || (signal && signal.aborted)) {
          break;
        }
        let safeRel;
        let destPath;
        try {
          safeRel = normalizeSafeRelativePath(rawPath);
          ({ destPath } = resolveSafeOutputPath(resolvedOutDir, safeRel));
        } catch (err) {
          if (typeof onFileError === 'function') {
            onFileError({
              remotePath: rawPath,
              error: err instanceof Error ? err : new Error(String(err)),
              sender,
              senderDeviceId,
            });
          }
          continue;
        }

        const needsDecrypt = shouldDecryptTarget(safeRel, {
          decrypt,
          keepEncrypted,
        });
        enqueueJob({
          remotePath: safeRel,
          destPath,
          sender,
          senderDeviceId,
          needsDecrypt,
        });
      }

      pumpDownloads();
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
  extractUploadedFilePaths,
  resolveWatchDecryptConcurrency,
  watchFiles,
};
