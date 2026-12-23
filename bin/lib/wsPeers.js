'use strict';

const {
  resolveWebSocketCtor,
  buildWsUrl,
  attachWsListener,
  decodeMessageData,
  formatWsErrorMessage,
  closeSocketSafely,
} = require('./wsClient');

const DEFAULT_WS_TIMEOUT_MS = 5000;

function buildPeersWsUrl(baseUrl, options = {}) {
  return buildWsUrl(baseUrl, options);
}

function fetchPeers(options) {
  const {
    baseUrl,
    pin = null,
    timeoutMs = DEFAULT_WS_TIMEOUT_MS,
    name = 'AirBridge CLI',
    WebSocketImpl = null,
  } = options;

  const WebSocketCtor = WebSocketImpl || resolveWebSocketCtor();
  const wsUrl = buildPeersWsUrl(baseUrl, { pin, name });

  return new Promise((resolve, reject) => {
    let ws;
    try {
      ws = new WebSocketCtor(wsUrl);
    } catch (err) {
      reject(
        new Error(
          `Failed to open WebSocket to ${wsUrl}: ${err && err.message ? err.message : String(err)}`,
        ),
      );
      return;
    }

    let settled = false;
    let lastErrorMessage = null;
    const unsubscribers = [];

    const cleanup = (forceClose = false) => {
      clearTimeout(timer);
      for (const unsub of unsubscribers.splice(0)) {
        try {
          unsub();
        } catch {
          // Ignore listener cleanup errors
        }
      }
      // Keep a no-op error listener on ws-style EventEmitters so late close/abort errors never crash Node
      if (typeof ws.on === 'function') {
        ws.on('error', () => {});
      }
      closeSocketSafely(ws, forceClose, 'Peer query complete');
    };

    const settleResolve = (value) => {
      if (settled) return;
      settled = true;
      cleanup(false);
      resolve(value);
    };

    const settleReject = (error, forceClose = false) => {
      if (settled) return;
      settled = true;
      cleanup(forceClose);
      reject(error instanceof Error ? error : new Error(String(error)));
    };

    const timer = setTimeout(
      () => {
        settleReject(
          new Error(
            `Timed out after ${timeoutMs}ms waiting for AirBridge peer list handshake.`,
          ),
          true,
        );
      },
      Math.max(100, Number(timeoutMs) || DEFAULT_WS_TIMEOUT_MS),
    );

    const onMessage = (eventOrRaw) => {
      if (settled) return;
      decodeMessageData(eventOrRaw)
        .then((text) => {
          if (settled || !text) return;
          let msg;
          try {
            msg = JSON.parse(text);
          } catch {
            return;
          }

          if (!msg || typeof msg !== 'object') return;

          if (msg.type === 'init') {
            const selfId =
              msg.clientId || (msg.deviceInfo && msg.deviceInfo.id) || null;
            const devices = Array.isArray(msg.devices) ? msg.devices : [];
            const peers = devices.filter(
              (device) => device && (!selfId || device.id !== selfId),
            );
            settleResolve({
              clientId: selfId,
              peers,
              totalConnected: devices.length,
            });
            return;
          }

          if (msg.type === 'room_full') {
            const detail =
              msg.message ||
              `Room is full (${msg.currentCount || 0}/${msg.maxParticipants || 0} participants).`;
            settleReject(new Error(`Cannot list peers: ${detail}`));
            return;
          }

          if (msg.type === 'auth_required') {
            if (msg.requiresApproval) {
              settleReject(
                new Error(
                  'Host device approval is required by Office Security before peers can be listed.',
                ),
              );
            } else {
              settleReject(
                new Error(
                  'Office Security PIN is required. Re-run with --pin <pin>.',
                ),
              );
            }
            return;
          }

          if (msg.type === 'device_id_conflict') {
            settleReject(
              new Error(
                msg.error ||
                  'Device ID conflict while connecting to AirBridge.',
              ),
            );
          }
        })
        .catch(() => {
          // Ignore malformed frame decoding errors and keep waiting until init or timeout
        });
    };

    const onError = (errEvent) => {
      if (settled) return;
      lastErrorMessage = formatWsErrorMessage(
        errEvent,
        'WebSocket connection failed while querying peers.',
      );
      settleReject(new Error(lastErrorMessage), true);
    };

    const onClose = (closeEvent) => {
      if (settled) return;
      const code =
        closeEvent && typeof closeEvent === 'object'
          ? closeEvent.code
          : closeEvent;
      const reason =
        closeEvent && typeof closeEvent === 'object' ? closeEvent.reason : '';
      if (code === 4003) {
        settleReject(new Error('Cannot list peers: Room is full.'));
        return;
      }
      if (lastErrorMessage) {
        settleReject(new Error(lastErrorMessage));
        return;
      }
      const suffix = reason ? `: ${reason}` : code ? ` (code ${code})` : '';
      settleReject(
        new Error(`WebSocket closed before receiving peer list${suffix}.`),
      );
    };

    unsubscribers.push(attachWsListener(ws, 'message', onMessage));
    unsubscribers.push(attachWsListener(ws, 'error', onError));
    unsubscribers.push(attachWsListener(ws, 'close', onClose));
  });
}

module.exports = {
  resolveWebSocketCtor,
  buildPeersWsUrl,
  fetchPeers,
};
