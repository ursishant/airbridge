const os = require('os');

const DEFAULT_POLL_INTERVAL_MS = 900;
const DEFAULT_MAX_POLL_INTERVAL_MS = 5000;
const DEFAULT_IDLE_BACKOFF_SCHEDULE_MS = [900, 1800, 3000, 5000];

function buildBackoffSchedule({ pollIntervalMs, maxPollIntervalMs, idleBackoffScheduleMs, adaptiveBackoff }) {
  const base = Number.isFinite(pollIntervalMs) && pollIntervalMs > 0
    ? pollIntervalMs
    : DEFAULT_POLL_INTERVAL_MS;

  if (adaptiveBackoff === false) {
    return [base];
  }

  if (Array.isArray(idleBackoffScheduleMs) && idleBackoffScheduleMs.length > 0) {
    const cleaned = idleBackoffScheduleMs
      .filter((ms) => typeof ms === 'number' && Number.isFinite(ms) && ms > 0);
    if (cleaned.length > 0) {
      return cleaned;
    }
  }

  const maxInterval = Math.max(
    base,
    Number.isFinite(maxPollIntervalMs) && maxPollIntervalMs > 0
      ? maxPollIntervalMs
      : DEFAULT_MAX_POLL_INTERVAL_MS
  );

  if (base === DEFAULT_POLL_INTERVAL_MS && maxInterval === DEFAULT_MAX_POLL_INTERVAL_MS) {
    return DEFAULT_IDLE_BACKOFF_SCHEDULE_MS;
  }

  const steps = [
    base,
    Math.min(maxInterval, base * 2),
    Math.min(maxInterval, Math.round((base * 10) / 3)),
    maxInterval,
  ];
  return Array.from(new Set(steps)).sort((a, b) => a - b);
}

/**
 * Creates a serialized OS clipboard poller that:
 * - Never overlaps OS clipboard subprocesses (uses a self-scheduling setTimeout loop).
 * - Waits for the startup clipboard seed to settle before scheduling the first poll timer.
 * - Skips spawning OS reads when no clients are connected or allowClipboard is false.
 * - Uses combined snapshot probing when pollOsClipboardSnapshot is provided (1 subprocess/tick).
 * - Applies adaptive idle backoff up to 5000ms and resets immediately to 900ms on activity.
 * - Syncs both UTF-8 text and clipboard images (PNG/JPEG/TIFF->PNG) with echo suppression.
 * - Re-checks allowClipboard and stopped state after async awaits before mutating or broadcasting.
 * - Stops cleanly on shutdown, clearing any pending timer and preventing further scheduling.
 */
function createOsClipboardPoller({
  readOsClipboard = null,
  pollOsClipboardSnapshot = null,
  readOsClipboardImage = null,
  getOsClipboardImageSignature = null,
  clipboardImageStore = null,
  stateStore,
  connectedClients,
  broadcast,
  getLastSyncedOsClip,
  setLastSyncedOsClip,
  getLastSyncedOsClipImageHash = null,
  setLastSyncedOsClipImageHash = null,
  getHostName = () => os.hostname().split('.')[0] || 'Host',
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  maxPollIntervalMs = DEFAULT_MAX_POLL_INTERVAL_MS,
  idleBackoffScheduleMs = null,
  adaptiveBackoff = true,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  seedOnStart = true,
}) {
  const backoffSchedule = buildBackoffSchedule({
    pollIntervalMs,
    maxPollIntervalMs,
    idleBackoffScheduleMs,
    adaptiveBackoff,
  });

  let internalLastSynced = '';
  const readLastSynced = getLastSyncedOsClip || (() => internalLastSynced);
  const writeLastSynced = setLastSyncedOsClip || ((val) => {
    internalLastSynced = val;
  });

  let internalLastImageHash = '';
  const readLastImageHash = getLastSyncedOsClipImageHash || (() => internalLastImageHash);
  const writeLastImageHash = setLastSyncedOsClipImageHash || ((val) => {
    internalLastImageHash = val;
  });

  let lastSeenImageSignature = '';
  let idleStep = 0;
  let backoffResetDuringPoll = false;
  let currentTimerDelayMs = backoffSchedule[0];
  let timer = null;
  let stopped = false;
  let started = false;

  function isClipboardAllowed() {
    const s = stateStore.getState();
    return !(s && s.roomSettings && s.roomSettings.allowClipboard === false);
  }

  function getCurrentPollIntervalMs() {
    return backoffSchedule[idleStep];
  }

  function scheduleNext() {
    if (stopped) return;
    const delay = getCurrentPollIntervalMs();
    currentTimerDelayMs = delay;
    timer = setTimeoutFn(() => {
      timer = null;
      void pollOnce();
    }, delay);
    if (timer && typeof timer.unref === 'function') {
      timer.unref();
    }
  }

  function resetBackoff() {
    idleStep = 0;
    backoffResetDuringPoll = true;
    if (!stopped && started && timer !== null && currentTimerDelayMs > backoffSchedule[0]) {
      clearTimeoutFn(timer);
      timer = null;
      scheduleNext();
    }
  }

  async function syncTextIfChanged(text) {
    if (stopped || !isClipboardAllowed()) return false;
    if (!text || !text.trim() || text === readLastSynced()) return false;

    writeLastSynced(text);
    const clipItem = {
      id: 'clip_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
      kind: 'text',
      text,
      from: getHostName(),
      timestamp: Date.now(),
      isUrl: /^https?:\/\//i.test(text.trim()),
      isPhone: /^\+?[0-9\s-]{7,15}$/.test(text.trim()),
    };
    await stateStore.recordClipboardItem(clipItem);
    if (stopped || !isClipboardAllowed()) return true;
    broadcast({ type: 'clipboard_sync', payload: clipItem });
    return true;
  }

  async function pollTextOnce() {
    if (!readOsClipboard) return false;
    const text = await readOsClipboard();
    return syncTextIfChanged(text);
  }

  async function syncImageIfChanged(signature, imageDescriptor = null, hasSignatureProbe = true) {
    if (!readOsClipboardImage || !clipboardImageStore) return false;
    if (stopped || !isClipboardAllowed()) return false;

    if (hasSignatureProbe) {
      if (!signature) {
        lastSeenImageSignature = '';
        return false;
      }
      if (signature === lastSeenImageSignature) {
        return false;
      }
    }

    const image = await readOsClipboardImage(
      imageDescriptor ? { imageDescriptor } : undefined
    );
    if (stopped || !isClipboardAllowed()) return false;
    if (signature) {
      lastSeenImageSignature = signature;
    }
    if (!image || !image.buffer || !image.sha256) return false;
    if (image.sha256 === readLastImageHash()) return false;

    const saved = await clipboardImageStore.saveImage(image.buffer, {
      timestamp: Date.now(),
    });
    if (stopped || !isClipboardAllowed()) return false;

    writeLastImageHash(saved.sha256);
    if (!signature && image.signature) {
      lastSeenImageSignature = image.signature;
    }

    const clipItem = {
      id: saved.id,
      kind: 'image',
      text: '',
      imageId: saved.imageId,
      imageUrl: saved.imageUrl,
      mimeType: saved.mimeType,
      size: saved.size,
      filename: saved.filename,
      sha256: saved.sha256,
      from: getHostName(),
      timestamp: saved.timestamp,
      isUrl: false,
      isPhone: false,
    };
    await stateStore.recordClipboardItem(clipItem);
    await clipboardImageStore.pruneToItems(stateStore.getState().clipboardHistory);
    if (stopped || !isClipboardAllowed()) return true;
    broadcast({ type: 'clipboard_sync', payload: clipItem });
    return true;
  }

  async function pollImageOnce() {
    if (!readOsClipboardImage || !clipboardImageStore) return false;
    if (stopped || !isClipboardAllowed()) return false;

    let signature = '';
    const hasSignatureProbe = Boolean(getOsClipboardImageSignature);
    if (hasSignatureProbe) {
      signature = await getOsClipboardImageSignature();
      if (stopped || !isClipboardAllowed()) return false;
    }

    return syncImageIfChanged(signature, null, hasSignatureProbe);
  }

  async function pollOnce() {
    if (stopped) return;
    let polled = false;
    let changed = false;
    backoffResetDuringPoll = false;
    try {
      if (connectedClients.size === 0 || !isClipboardAllowed()) {
        idleStep = 0;
        return;
      }

      polled = true;
      if (pollOsClipboardSnapshot) {
        const snapshot = await pollOsClipboardSnapshot();
        if (stopped || !isClipboardAllowed()) return;
        const text = snapshot && typeof snapshot.text === 'string' ? snapshot.text : '';
        const imageSignature = snapshot && typeof snapshot.imageSignature === 'string'
          ? snapshot.imageSignature
          : '';
        const imageDescriptor = snapshot && snapshot.imageDescriptor
          ? snapshot.imageDescriptor
          : null;

        if (!imageSignature) {
          lastSeenImageSignature = '';
        }

        const syncedText = await syncTextIfChanged(text);
        let syncedImage = false;
        if (!syncedText && readOsClipboardImage && clipboardImageStore) {
          syncedImage = await syncImageIfChanged(imageSignature, imageDescriptor, true);
        }
        changed = syncedText || syncedImage;
      } else {
        const syncedText = await pollTextOnce();
        let syncedImage = false;
        if (!syncedText && readOsClipboardImage && clipboardImageStore) {
          syncedImage = await pollImageOnce();
        }
        changed = syncedText || syncedImage;
      }
    } catch (_) {
      // Keep the polling loop resilient if clipboard read or state recording rejects
    } finally {
      if (!stopped) {
        if (polled) {
          if (changed || backoffResetDuringPoll) {
            idleStep = 0;
          } else {
            idleStep = Math.min(idleStep + 1, backoffSchedule.length - 1);
          }
        }
        scheduleNext();
      }
    }
  }

  function start() {
    if (started || stopped) return Promise.resolve();
    started = true;

    const seedPromise = seedOnStart && isClipboardAllowed()
      ? Promise.resolve()
        .then(async () => {
          if (pollOsClipboardSnapshot) {
            const snapshot = await pollOsClipboardSnapshot();
            if (stopped || !isClipboardAllowed() || !snapshot) return;
            if (snapshot.text) {
              writeLastSynced(snapshot.text);
            }
            if (snapshot.imageSignature && readOsClipboardImage) {
              lastSeenImageSignature = snapshot.imageSignature;
              const img = await readOsClipboardImage(
                snapshot.imageDescriptor ? { imageDescriptor: snapshot.imageDescriptor } : undefined
              );
              if (!stopped && isClipboardAllowed() && img && img.sha256) {
                writeLastImageHash(img.sha256);
              }
            }
            return;
          }

          if (readOsClipboard) {
            const t = await readOsClipboard();
            if (!stopped && isClipboardAllowed() && t) {
              writeLastSynced(t);
            }
          }
          if (stopped || !isClipboardAllowed() || !readOsClipboardImage || !getOsClipboardImageSignature) {
            return;
          }
          const sig = await getOsClipboardImageSignature();
          if (!stopped && isClipboardAllowed() && sig) {
            lastSeenImageSignature = sig;
            const img = await readOsClipboardImage();
            if (!stopped && isClipboardAllowed() && img && img.sha256) {
              writeLastImageHash(img.sha256);
            }
          }
        })
        .catch(() => {})
      : Promise.resolve();

    return seedPromise.finally(() => {
      if (!stopped) {
        scheduleNext();
      }
    });
  }

  function stop() {
    stopped = true;
    if (timer !== null) {
      clearTimeoutFn(timer);
      timer = null;
    }
  }

  return {
    start,
    stop,
    pollOnce,
    resetBackoff,
    getCurrentPollIntervalMs,
    isStopped: () => stopped,
  };
}

module.exports = {
  DEFAULT_IDLE_BACKOFF_SCHEDULE_MS,
  createOsClipboardPoller,
};
