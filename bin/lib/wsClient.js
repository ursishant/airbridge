'use strict';

const path = require('node:path');

const DEFAULT_SERVER_WS_PATH = path.resolve(
  __dirname,
  '../../server/node_modules/ws',
);
const DEFAULT_RECONNECT_BASE_DELAY_MS = 500;
const DEFAULT_RECONNECT_MAX_DELAY_MS = 15000;

function resolveWebSocketCtor(options = {}) {
  const hasGlobalOverride = Object.prototype.hasOwnProperty.call(
    options,
    'globalWebSocket',
  );
  const globalCtor = hasGlobalOverride
    ? options.globalWebSocket
    : globalThis.WebSocket;
  if (typeof globalCtor === 'function') {
    return globalCtor;
  }

  const requireFn = options.requireFn || require;
  const wsModulePath = options.wsModulePath || DEFAULT_SERVER_WS_PATH;

  try {
    const wsModule = requireFn(wsModulePath);
    const ctor =
      typeof wsModule === 'function'
        ? wsModule
        : wsModule && typeof wsModule.WebSocket === 'function'
          ? wsModule.WebSocket
          : null;
    if (ctor) {
      return ctor;
    }
  } catch {
    // Fall through to actionable runtime error
  }

  throw new Error(
    'WebSocket support is unavailable for "airbridge peers". Use Node.js 22+ or install server dependencies (cd server && npm install).',
  );
}

function buildWsUrl(baseUrl, options = {}) {
  const { pin = null, name = 'AirBridge CLI' } = options;
  let urlObj;
  try {
    urlObj = new URL(baseUrl);
  } catch {
    throw new Error(`Invalid server URL: ${baseUrl}`);
  }

  if (urlObj.protocol === 'http:') {
    urlObj.protocol = 'ws:';
  } else if (urlObj.protocol === 'https:') {
    urlObj.protocol = 'wss:';
  } else if (urlObj.protocol !== 'ws:' && urlObj.protocol !== 'wss:') {
    throw new Error(
      `Unsupported protocol for WebSocket peer discovery: ${urlObj.protocol}`,
    );
  }

  urlObj.pathname = '/ws';
  urlObj.search = '';
  if (name) {
    urlObj.searchParams.set('name', name);
  }
  if (pin) {
    urlObj.searchParams.set('pin', pin);
  }

  return urlObj.toString();
}

function attachWsListener(ws, eventName, handler) {
  if (typeof ws.addEventListener === 'function') {
    ws.addEventListener(eventName, handler);
    return () => {
      if (typeof ws.removeEventListener === 'function') {
        ws.removeEventListener(eventName, handler);
      }
    };
  }
  if (typeof ws.on === 'function') {
    ws.on(eventName, handler);
    return () => {
      if (typeof ws.off === 'function') {
        ws.off(eventName, handler);
      } else if (typeof ws.removeListener === 'function') {
        ws.removeListener(eventName, handler);
      }
    };
  }
  throw new Error('WebSocket implementation does not support event listeners.');
}

async function decodeMessageData(eventOrRaw) {
  const data =
    eventOrRaw && typeof eventOrRaw === 'object' && 'data' in eventOrRaw
      ? eventOrRaw.data
      : eventOrRaw;

  if (typeof data === 'string') {
    return data;
  }
  if (Buffer.isBuffer(data)) {
    return data.toString('utf8');
  }
  if (data instanceof ArrayBuffer) {
    return Buffer.from(data).toString('utf8');
  }
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString(
      'utf8',
    );
  }
  if (data && typeof data.text === 'function') {
    return data.text();
  }
  return String(data || '');
}

function formatWsErrorMessage(
  errEvent,
  fallback = 'WebSocket connection failed.',
) {
  const rawMessage =
    (errEvent && errEvent.error && errEvent.error.message) ||
    (errEvent && errEvent.message) ||
    '';

  if (/\b401\b/.test(rawMessage)) {
    return 'Authentication required (HTTP 401). Provide a valid Office Security Room PIN with --pin <pin>.';
  }
  if (/\b429\b/.test(rawMessage)) {
    return 'Too many requests (HTTP 429). Wait before retrying.';
  }
  if (/\b503\b/.test(rawMessage)) {
    return 'Server WebSocket capacity reached (HTTP 503). Try again shortly.';
  }
  if (/\b403\b/.test(rawMessage)) {
    return 'WebSocket connection forbidden by server (HTTP 403).';
  }
  return rawMessage || fallback;
}

function isFatalWsErrorEvent(errEvent) {
  const rawMessage =
    (errEvent && errEvent.error && errEvent.error.message) ||
    (errEvent && errEvent.message) ||
    '';
  return /\b(401|403)\b/.test(rawMessage);
}

function isFatalWsCloseCode(code) {
  return code === 4003;
}

function formatFatalFrameError(msg, actionLabel = 'connect') {
  if (!msg || typeof msg !== 'object') {
    return null;
  }

  if (msg.type === 'room_full') {
    const detail =
      msg.message ||
      `Room is full (${msg.currentCount || 0}/${msg.maxParticipants || 0} participants).`;
    const err = new Error(`Cannot ${actionLabel}: ${detail}`);
    err.code = 'ROOM_FULL';
    err.fatal = true;
    return err;
  }

  if (msg.type === 'auth_required') {
    const err = msg.requiresApproval
      ? new Error(
          `Host device approval is required by Office Security before you can ${actionLabel}.`,
        )
      : new Error('Office Security PIN is required. Re-run with --pin <pin>.');
    err.code = 'AUTH_REQUIRED';
    err.fatal = true;
    return err;
  }

  if (msg.type === 'device_id_conflict') {
    const err = new Error(
      msg.error || 'Device ID conflict while connecting to AirBridge.',
    );
    err.code = 'DEVICE_ID_CONFLICT';
    err.fatal = true;
    return err;
  }

  return null;
}

function closeSocketSafely(ws, force = false, reason = 'Client closed') {
  if (!ws) return;
  try {
    if (force && typeof ws.terminate === 'function') {
      ws.terminate();
      return;
    }
    if (typeof ws.close === 'function') {
      const readyState = typeof ws.readyState === 'number' ? ws.readyState : 1;
      // 0 = CONNECTING, 1 = OPEN
      if (readyState === 0 || readyState === 1) {
        ws.close(1000, reason);
      }
    }
  } catch {
    // Ignore close errors during cleanup
  }
}

function createPersistentWsClient(options) {
  const {
    baseUrl,
    pin = null,
    name = 'AirBridge CLI',
    WebSocketImpl = null,
    reconnectBaseDelayMs = DEFAULT_RECONNECT_BASE_DELAY_MS,
    reconnectMaxDelayMs = DEFAULT_RECONNECT_MAX_DELAY_MS,
    onInit = null,
    onFilesUploaded = null,
    onClipboardSync = null,
    onMessage = null,
    onDisconnect = null,
    onReconnect = null,
    onFatalError = null,
  } = options;

  const WebSocketCtor = WebSocketImpl || resolveWebSocketCtor();
  const wsUrl = buildWsUrl(baseUrl, { pin, name });
  const baseDelay = Math.max(10, Number(reconnectBaseDelayMs) || 500);
  const maxDelay = Math.max(baseDelay, Number(reconnectMaxDelayMs) || 15000);

  let closed = false;
  let activeWs = null;
  let activeUnsubs = [];
  let reconnectTimer = null;
  let reconnectAttempt = 0;

  function detachActiveSocket(forceClose = false) {
    const ws = activeWs;
    activeWs = null;
    for (const unsub of activeUnsubs.splice(0)) {
      try {
        unsub();
      } catch {
        // Ignore listener cleanup errors
      }
    }
    if (ws && typeof ws.on === 'function') {
      ws.on('error', () => {});
    }
    closeSocketSafely(ws, forceClose, 'Watch session closed');
  }

  function failFatally(err) {
    if (closed) return;
    closed = true;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    detachActiveSocket(true);
    if (typeof onFatalError === 'function') {
      onFatalError(err instanceof Error ? err : new Error(String(err)));
    }
  }

  function scheduleReconnect(info = {}) {
    if (closed) return;
    reconnectAttempt += 1;
    const rawDelay = baseDelay * 2 ** Math.min(reconnectAttempt - 1, 20);
    const nextRetryMs = Math.min(maxDelay, rawDelay);

    if (typeof onDisconnect === 'function') {
      onDisconnect({
        ...info,
        attempt: reconnectAttempt,
        nextRetryMs,
      });
    }

    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (closed) return;
      if (typeof onReconnect === 'function') {
        onReconnect({ attempt: reconnectAttempt });
      }
      connect();
    }, nextRetryMs);
  }

  function connect() {
    if (closed) return;

    let ws;
    try {
      ws = new WebSocketCtor(wsUrl);
    } catch (err) {
      scheduleReconnect({
        reason: err && err.message ? err.message : String(err),
      });
      return;
    }

    activeWs = ws;
    activeUnsubs = [];
    let socketEnded = false;
    let lastErrorMessage = null;

    const handleMessage = (eventOrRaw) => {
      if (closed || socketEnded || activeWs !== ws) return;
      decodeMessageData(eventOrRaw)
        .then((text) => {
          if (closed || socketEnded || activeWs !== ws || !text) return;
          let msg;
          try {
            msg = JSON.parse(text);
          } catch {
            return;
          }
          if (!msg || typeof msg !== 'object') return;

          const fatalErr = formatFatalFrameError(msg, 'watch room');
          if (fatalErr) {
            socketEnded = true;
            failFatally(fatalErr);
            return;
          }

          if (msg.type === 'init') {
            const wasReconnect = reconnectAttempt > 0;
            reconnectAttempt = 0;
            if (typeof onInit === 'function') {
              onInit(msg, { reconnected: wasReconnect });
            }
            return;
          }

          if (msg.type === 'files_uploaded') {
            if (typeof onFilesUploaded === 'function') {
              onFilesUploaded(msg);
            }
            return;
          }

          if (msg.type === 'clipboard_sync') {
            if (typeof onClipboardSync === 'function') {
              onClipboardSync(msg);
            }
            return;
          }

          if (typeof onMessage === 'function') {
            onMessage(msg);
          }
        })
        .catch(() => {
          // Ignore malformed frame decoding errors
        });
    };

    const handleError = (errEvent) => {
      if (closed || socketEnded || activeWs !== ws) return;
      lastErrorMessage = formatWsErrorMessage(
        errEvent,
        'WebSocket connection failed.',
      );
      socketEnded = true;
      if (isFatalWsErrorEvent(errEvent)) {
        const err = new Error(lastErrorMessage);
        err.fatal = true;
        failFatally(err);
        return;
      }
      detachActiveSocket(true);
      scheduleReconnect({ reason: lastErrorMessage });
    };

    const handleClose = (closeEvent) => {
      if (closed || socketEnded || activeWs !== ws) return;
      socketEnded = true;
      const code =
        closeEvent && typeof closeEvent === 'object'
          ? closeEvent.code
          : closeEvent;
      const reason =
        closeEvent && typeof closeEvent === 'object' ? closeEvent.reason : '';

      if (isFatalWsCloseCode(code)) {
        const err = new Error('Cannot watch room: Room is full.');
        err.code = 'ROOM_FULL';
        err.closeCode = code;
        err.fatal = true;
        failFatally(err);
        return;
      }

      detachActiveSocket(false);
      scheduleReconnect({
        code: typeof code === 'number' ? code : null,
        reason: reason || lastErrorMessage || '',
      });
    };

    activeUnsubs.push(attachWsListener(ws, 'message', handleMessage));
    activeUnsubs.push(attachWsListener(ws, 'error', handleError));
    activeUnsubs.push(attachWsListener(ws, 'close', handleClose));
  }

  function close() {
    if (closed) return;
    closed = true;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    detachActiveSocket(false);
  }

  return {
    wsUrl,
    start: connect,
    close,
    isClosed: () => closed,
  };
}

module.exports = {
  DEFAULT_RECONNECT_BASE_DELAY_MS,
  DEFAULT_RECONNECT_MAX_DELAY_MS,
  resolveWebSocketCtor,
  buildWsUrl,
  attachWsListener,
  decodeMessageData,
  formatWsErrorMessage,
  isFatalWsErrorEvent,
  isFatalWsCloseCode,
  formatFatalFrameError,
  closeSocketSafely,
  createPersistentWsClient,
};
