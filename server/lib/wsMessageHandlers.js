const { WebSocket } = require('ws');

const DEVICE_ID_CONFLICT_ERROR = 'Device ID is bound to another IP address';
const DEVICE_ID_CONFLICT_CLOSE_CODE = 4008;
const DEVICE_ID_CONFLICT_CLOSE_REASON = 'Device ID conflict';

function rejectDeviceIdConflict(
  ws,
  { type = 'device_id_conflict', clearAuth = false } = {},
) {
  if (clearAuth) {
    ws.isAuthenticated = false;
  }
  try {
    ws.send(
      JSON.stringify({
        type,
        error: DEVICE_ID_CONFLICT_ERROR,
      }),
    );
  } catch {}
  ws.close(DEVICE_ID_CONFLICT_CLOSE_CODE, DEVICE_ID_CONFLICT_CLOSE_REASON);
}

function generateChatMessageId(rawId) {
  return (
    (typeof rawId === 'string' && rawId.trim().slice(0, 80)) ||
    'msg_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6)
  );
}

function buildChatMessage({
  payload,
  text,
  defaultFrom,
  fromId,
  attachments = [],
  targetId = '',
  targetName = '',
}) {
  return {
    id: generateChatMessageId(payload.id),
    text,
    from:
      (typeof payload.from === 'string' && payload.from.trim().slice(0, 80)) ||
      defaultFrom,
    fromId,
    ...(targetId ? { targetId } : {}),
    ...(targetId && targetName ? { targetName } : {}),
    ...(attachments.length > 0 ? { attachments } : {}),
    timestamp:
      typeof payload.timestamp === 'number' &&
      Number.isFinite(payload.timestamp)
        ? payload.timestamp
        : Date.now(),
  };
}

function createChatMessageHandler({
  stateStore,
  broadcast,
  sanitizeChatAttachments,
  openReadyState = WebSocket.OPEN,
}) {
  return async function handleSendMessage({
    ws,
    msg,
    state,
    clientId,
    defaultFrom,
    connectedClients,
    clients,
  }) {
    if (
      !ws.isHost &&
      state?.roomSettings &&
      state.roomSettings.allowChat === false
    ) {
      ws.send(
        JSON.stringify({
          type: 'toast',
          message: 'Peer chat is disabled by the room host',
        }),
      );
      return;
    }

    if (!msg.payload || typeof msg.payload !== 'object') {
      return;
    }

    const trimmedText =
      typeof msg.payload.text === 'string'
        ? msg.payload.text.trim().slice(0, 16384)
        : '';
    const attachments = sanitizeChatAttachments(msg.payload.attachments);
    if (!trimmedText && attachments.length === 0) return;

    const rawTargetId =
      typeof msg.payload.targetId === 'string'
        ? msg.payload.targetId.trim().slice(0, 80)
        : '';
    const rawTargetName =
      typeof msg.payload.targetName === 'string'
        ? msg.payload.targetName.trim().slice(0, 80)
        : '';

    const isSecEnabled = Boolean(state?.officeSecurity?.enabled);
    let resolvedTargetName = rawTargetName;

    if (rawTargetId) {
      const targetSockets = [];

      for (const clientWs of clients) {
        if (clientWs.readyState !== openReadyState) continue;
        if (isSecEnabled && !clientWs.isAuthenticated && !clientWs.isHost) {
          continue;
        }
        const info = connectedClients.get(clientWs);
        if (info && info.id === rawTargetId) {
          targetSockets.push(clientWs);
          if (!resolvedTargetName && info.name) {
            resolvedTargetName = info.name;
          }
        }
      }

      if (targetSockets.length === 0 && rawTargetId !== clientId) {
        const offlineLabel = resolvedTargetName || 'Recipient';
        const rejectedId = generateChatMessageId(msg.payload.id);
        ws.send(
          JSON.stringify({
            type: 'chat_message_rejected',
            id: rejectedId,
            targetId: rawTargetId,
            ...(resolvedTargetName ? { targetName: resolvedTargetName } : {}),
            reason: 'peer_offline',
          }),
        );
        ws.send(
          JSON.stringify({
            type: 'toast',
            toastType: 'error',
            message: `${offlineLabel} is offline: private message not sent`,
            rejectedMessageId: rejectedId,
          }),
        );
        return;
      }
    }

    const chatMsg = buildChatMessage({
      payload: msg.payload,
      text: trimmedText,
      defaultFrom,
      fromId: clientId,
      attachments,
      targetId: rawTargetId,
      targetName: resolvedTargetName,
    });

    await stateStore.recordChatMessage(chatMsg);

    if (rawTargetId) {
      const serialized = JSON.stringify({
        type: 'chat_message',
        payload: chatMsg,
      });
      for (const clientWs of clients) {
        if (clientWs.readyState !== openReadyState) continue;
        if (isSecEnabled && !clientWs.isAuthenticated && !clientWs.isHost) {
          continue;
        }
        const info = connectedClients.get(clientWs);
        if (info && (info.id === clientId || info.id === rawTargetId)) {
          clientWs.send(serialized);
        }
      }
      return;
    }

    broadcast({
      type: 'chat_message',
      payload: chatMsg,
    });
  };
}

function createClipboardMessageHandlers({ clipboardService }) {
  async function handleDeleteClipboardItem({ ws, msg, clientId }) {
    const rawId =
      msg.payload && typeof msg.payload === 'object' ? msg.payload.id : msg.id;
    const id = typeof rawId === 'string' ? rawId.trim() : '';
    if (!id) return null;

    const result = await clipboardService.deleteItem({
      id,
      isHost: Boolean(ws.isHost),
      requesterId: clientId,
    });
    if (!result.ok && result.status === 403) {
      ws.send(
        JSON.stringify({
          type: 'toast',
          message: result.error,
        }),
      );
    }
    return result;
  }

  async function handleClearClipboard({ ws }) {
    const result = await clipboardService.clearHistory({
      isHost: Boolean(ws.isHost),
      includePinned: false,
    });
    if (!result.ok && result.status === 403) {
      ws.send(
        JSON.stringify({
          type: 'toast',
          message: result.error,
        }),
      );
    }
    return result;
  }

  return {
    handleDeleteClipboardItem,
    handleClearClipboard,
  };
}

module.exports = {
  DEVICE_ID_CONFLICT_CLOSE_CODE,
  DEVICE_ID_CONFLICT_CLOSE_REASON,
  DEVICE_ID_CONFLICT_ERROR,
  rejectDeviceIdConflict,
  buildChatMessage,
  createChatMessageHandler,
  createClipboardMessageHandlers,
};
