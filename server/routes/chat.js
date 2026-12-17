const express = require('express');
const { getClientDeviceId, isHostRequest } = require('../middleware/auth');

function filterChatHistoryForClient(chatHistory, clientId) {
  if (!Array.isArray(chatHistory)) return [];
  const cleanClientId = typeof clientId === 'string' ? clientId.trim() : '';
  return chatHistory.filter((msg) => {
    if (!msg || typeof msg !== 'object') return false;
    const targetId = typeof msg.targetId === 'string' ? msg.targetId.trim() : '';
    if (!targetId) return true;
    if (!cleanClientId) return false;
    return msg.fromId === cleanClientId || targetId === cleanClientId;
  });
}

function createChatRouter(options) {
  const router = express.Router();
  const { stateStore, broadcast } = options;

  router.get('/', (req, res) => {
    const state = stateStore.getState();
    const clientId = getClientDeviceId(req);
    res.json({ messages: filterChatHistoryForClient(state.chatHistory, clientId) });
  });

  router.post('/clear', async (req, res) => {
    if (!isHostRequest(req, true)) {
      return res.status(403).json({ error: 'Only the host machine can clear chat history' });
    }
    if (typeof stateStore.recordChatClear === 'function') {
      await stateStore.recordChatClear();
    } else {
      const state = stateStore.getState();
      state.chatHistory = (state.chatHistory || []).filter((msg) => Boolean(msg && typeof msg.targetId === 'string' && msg.targetId.trim()));
      await stateStore.save();
    }
    broadcast({ type: 'chat_cleared', scope: 'room' });
    res.json({ success: true });
  });

  return router;
}

module.exports = { createChatRouter, filterChatHistoryForClient };
