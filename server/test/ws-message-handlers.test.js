const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { WebSocket } = require('ws');
const {
  rejectDeviceIdConflict,
  buildChatMessage,
  createChatMessageHandler,
  createClipboardMessageHandlers,
} = require('../lib/wsMessageHandlers');
const { createClipboardService } = require('../lib/clipboardService');

function createMockWs({
  isHost = false,
  isAuthenticated = true,
  readyState = WebSocket.OPEN,
  throwOnSend = false,
} = {}) {
  const sent = [];
  const closed = [];
  return {
    isHost,
    isAuthenticated,
    readyState,
    sent,
    closed,
    send(raw) {
      if (throwOnSend) {
        throw new Error('socket closed');
      }
      sent.push(JSON.parse(raw));
    },
    close(code, reason) {
      closed.push({ code, reason });
    },
  };
}

describe('wsMessageHandlers', () => {
  describe('rejectDeviceIdConflict', () => {
    it('sends device_id_conflict and closes with code 4008 by default', () => {
      const ws = createMockWs({ isAuthenticated: true });
      rejectDeviceIdConflict(ws);

      assert.equal(ws.isAuthenticated, true);
      assert.deepEqual(ws.sent, [
        {
          type: 'device_id_conflict',
          error: 'Device ID is bound to another IP address',
        },
      ]);
      assert.deepEqual(ws.closed, [
        { code: 4008, reason: 'Device ID conflict' },
      ]);
    });

    it('sends auth_failed, clears auth, and closes with code 4008 when requested', () => {
      const ws = createMockWs({ isAuthenticated: true });
      rejectDeviceIdConflict(ws, { type: 'auth_failed', clearAuth: true });

      assert.equal(ws.isAuthenticated, false);
      assert.deepEqual(ws.sent, [
        {
          type: 'auth_failed',
          error: 'Device ID is bound to another IP address',
        },
      ]);
      assert.deepEqual(ws.closed, [
        { code: 4008, reason: 'Device ID conflict' },
      ]);
    });

    it('still closes socket with 4008 if ws.send throws', () => {
      const ws = createMockWs({ throwOnSend: true });
      rejectDeviceIdConflict(ws);

      assert.deepEqual(ws.closed, [
        { code: 4008, reason: 'Device ID conflict' },
      ]);
    });
  });

  describe('buildChatMessage', () => {
    it('builds broadcast and direct chat messages uniformly', () => {
      const broadcastMsg = buildChatMessage({
        payload: { id: '  m1  ', from: '  Alice  ', timestamp: 12345 },
        text: 'hello room',
        defaultFrom: 'Fallback',
        fromId: 'dev-a',
        attachments: [],
      });
      assert.deepEqual(broadcastMsg, {
        id: 'm1',
        text: 'hello room',
        from: 'Alice',
        fromId: 'dev-a',
        timestamp: 12345,
      });

      const dmMsg = buildChatMessage({
        payload: { timestamp: 67890 },
        text: 'secret',
        defaultFrom: 'Fallback',
        fromId: 'dev-a',
        attachments: [{ name: 'a.txt', size: 10 }],
        targetId: 'dev-b',
        targetName: 'Bob',
      });
      assert.equal(dmMsg.text, 'secret');
      assert.equal(dmMsg.from, 'Fallback');
      assert.equal(dmMsg.fromId, 'dev-a');
      assert.equal(dmMsg.targetId, 'dev-b');
      assert.equal(dmMsg.targetName, 'Bob');
      assert.deepEqual(dmMsg.attachments, [{ name: 'a.txt', size: 10 }]);
      assert.equal(dmMsg.timestamp, 67890);
      assert.match(dmMsg.id, /^msg_\d+_/);
    });
  });

  describe('createChatMessageHandler', () => {
    it('blocks non-host peers when allowChat is false', async () => {
      const recorded = [];
      const broadcasts = [];
      const handleSendMessage = createChatMessageHandler({
        stateStore: {
          recordChatMessage: async (m) => recorded.push(m),
        },
        broadcast: (m) => broadcasts.push(m),
        sanitizeChatAttachments: () => [],
      });

      const ws = createMockWs({ isHost: false });
      await handleSendMessage({
        ws,
        msg: { type: 'send_message', payload: { text: 'hello' } },
        state: { roomSettings: { allowChat: false } },
        clientId: 'peer-1',
        defaultFrom: 'Phone',
        connectedClients: new Map(),
        clients: new Set([ws]),
      });

      assert.equal(recorded.length, 0);
      assert.equal(broadcasts.length, 0);
      assert.deepEqual(ws.sent, [
        {
          type: 'toast',
          message: 'Peer chat is disabled by the room host',
        },
      ]);
    });

    it('records and broadcasts room chat messages', async () => {
      const recorded = [];
      const broadcasts = [];
      const handleSendMessage = createChatMessageHandler({
        stateStore: {
          recordChatMessage: async (m) => recorded.push(m),
        },
        broadcast: (m) => broadcasts.push(m),
        sanitizeChatAttachments: (list) => (Array.isArray(list) ? list : []),
      });

      const ws = createMockWs({ isHost: false });
      await handleSendMessage({
        ws,
        msg: {
          type: 'send_message',
          payload: { id: 'msg_1', text: '  hello all  ', timestamp: 111 },
        },
        state: { roomSettings: { allowChat: true } },
        clientId: 'peer-1',
        defaultFrom: 'Phone',
        connectedClients: new Map([[ws, { id: 'peer-1', name: 'Phone' }]]),
        clients: new Set([ws]),
      });

      assert.equal(recorded.length, 1);
      assert.deepEqual(recorded[0], {
        id: 'msg_1',
        text: 'hello all',
        from: 'Phone',
        fromId: 'peer-1',
        timestamp: 111,
      });
      assert.deepEqual(broadcasts, [
        { type: 'chat_message', payload: recorded[0] },
      ]);
    });

    it('rejects direct messages when recipient is offline', async () => {
      const recorded = [];
      const handleSendMessage = createChatMessageHandler({
        stateStore: {
          recordChatMessage: async (m) => recorded.push(m),
        },
        broadcast: () => {},
        sanitizeChatAttachments: () => [],
      });

      const senderWs = createMockWs({ isAuthenticated: true });
      const connectedClients = new Map([
        [senderWs, { id: 'peer-1', name: 'Phone' }],
      ]);

      await handleSendMessage({
        ws: senderWs,
        msg: {
          type: 'send_message',
          payload: {
            id: 'dm_offline',
            text: 'are you there?',
            targetId: 'peer-2',
            targetName: 'Tablet',
          },
        },
        state: { officeSecurity: { enabled: false } },
        clientId: 'peer-1',
        defaultFrom: 'Phone',
        connectedClients,
        clients: new Set([senderWs]),
      });

      assert.equal(recorded.length, 0);
      assert.deepEqual(senderWs.sent, [
        {
          type: 'chat_message_rejected',
          id: 'dm_offline',
          targetId: 'peer-2',
          targetName: 'Tablet',
          reason: 'peer_offline',
        },
        {
          type: 'toast',
          toastType: 'error',
          message: 'Tablet is offline: private message not sent',
          rejectedMessageId: 'dm_offline',
        },
      ]);
    });

    it('delivers direct messages only to sender and authorized target sockets', async () => {
      const recorded = [];
      const broadcasts = [];
      const handleSendMessage = createChatMessageHandler({
        stateStore: {
          recordChatMessage: async (m) => recorded.push(m),
        },
        broadcast: (m) => broadcasts.push(m),
        sanitizeChatAttachments: () => [],
      });

      const senderWs = createMockWs({ isAuthenticated: true });
      const targetWs = createMockWs({ isAuthenticated: true });
      const unauthTargetWs = createMockWs({
        isAuthenticated: false,
        isHost: false,
      });
      const bystanderWs = createMockWs({ isAuthenticated: true });

      const connectedClients = new Map([
        [senderWs, { id: 'peer-1', name: 'Phone' }],
        [targetWs, { id: 'peer-2', name: 'Laptop' }],
        [unauthTargetWs, { id: 'peer-2', name: 'Laptop' }],
        [bystanderWs, { id: 'peer-3', name: 'Other' }],
      ]);

      await handleSendMessage({
        ws: senderWs,
        msg: {
          type: 'send_message',
          payload: {
            id: 'dm_1',
            text: 'private note',
            targetId: 'peer-2',
            timestamp: 222,
          },
        },
        state: { officeSecurity: { enabled: true } },
        clientId: 'peer-1',
        defaultFrom: 'Phone',
        connectedClients,
        clients: new Set([senderWs, targetWs, unauthTargetWs, bystanderWs]),
      });

      assert.equal(broadcasts.length, 0);
      assert.equal(recorded.length, 1);
      assert.equal(recorded[0].targetName, 'Laptop');
      assert.deepEqual(senderWs.sent, [
        { type: 'chat_message', payload: recorded[0] },
      ]);
      assert.deepEqual(targetWs.sent, [
        { type: 'chat_message', payload: recorded[0] },
      ]);
      assert.deepEqual(unauthTargetWs.sent, []);
      assert.deepEqual(bystanderWs.sent, []);
    });
  });

  describe('createClipboardMessageHandlers', () => {
    it('handles delete_clipboard_item no-ops, 403 toast, and successful deletion', async () => {
      let clipboardHistory = [
        { id: 'clip_1', kind: 'text', text: 'a', fromId: 'peer-a' },
      ];
      const broadcasts = [];
      const clipboardService = createClipboardService({
        stateStore: {
          getState: () => ({ clipboardHistory }),
          recordClipboardDelete: async (id) => {
            clipboardHistory = clipboardHistory.filter((c) => c.id !== id);
          },
          recordClipboardClear: async () => {},
        },
        clipboardImageStore: null,
        broadcast: (m) => broadcasts.push(m),
      });
      const { handleDeleteClipboardItem } = createClipboardMessageHandlers({
        clipboardService,
      });

      const peerB = createMockWs({ isHost: false });

      // Empty id -> silent no-op
      await handleDeleteClipboardItem({
        ws: peerB,
        msg: { type: 'delete_clipboard_item', payload: { id: '   ' } },
        clientId: 'peer-b',
      });
      assert.deepEqual(peerB.sent, []);

      // Unknown id -> silent no-op
      await handleDeleteClipboardItem({
        ws: peerB,
        msg: { type: 'delete_clipboard_item', id: 'missing' },
        clientId: 'peer-b',
      });
      assert.deepEqual(peerB.sent, []);

      // Unauthorized peer -> toast error
      await handleDeleteClipboardItem({
        ws: peerB,
        msg: { type: 'delete_clipboard_item', payload: { id: 'clip_1' } },
        clientId: 'peer-b',
      });
      assert.deepEqual(peerB.sent, [
        {
          type: 'toast',
          message:
            'Only the host or original sender can delete this clipboard item',
        },
      ]);

      // Original sender using top-level msg.id -> succeeds
      const peerA = createMockWs({ isHost: false });
      await handleDeleteClipboardItem({
        ws: peerA,
        msg: { type: 'delete_clipboard_item', id: 'clip_1' },
        clientId: 'peer-a',
      });
      assert.deepEqual(peerA.sent, []);
      assert.deepEqual(broadcasts, [
        { type: 'clipboard_delete', id: 'clip_1' },
      ]);
    });

    it('handles clear_clipboard host enforcement and preserves pinned items', async () => {
      const clearCalls = [];
      const broadcasts = [];
      const pruned = [];
      let clipboardHistory = [
        { id: 'clip_pinned', kind: 'text', pinned: true },
        { id: 'clip_unpinned', kind: 'text', pinned: false },
      ];
      const clipboardService = createClipboardService({
        stateStore: {
          getState: () => ({ clipboardHistory }),
          recordClipboardDelete: async () => {},
          recordClipboardClear: async (opts) => {
            clearCalls.push(opts);
            clipboardHistory = clipboardHistory.filter((c) => c.pinned);
          },
        },
        clipboardImageStore: {
          pruneToItems: async (items) => pruned.push(items.map((c) => c.id)),
          clearAll: async () => {
            throw new Error('clearAll should not be called by WS clear');
          },
        },
        broadcast: (m) => broadcasts.push(m),
      });
      const { handleClearClipboard } = createClipboardMessageHandlers({
        clipboardService,
      });

      const peerWs = createMockWs({ isHost: false });
      await handleClearClipboard({ ws: peerWs });
      assert.deepEqual(peerWs.sent, [
        {
          type: 'toast',
          message: 'Only the host machine can clear clipboard history',
        },
      ]);
      assert.equal(clearCalls.length, 0);

      const hostWs = createMockWs({ isHost: true });
      await handleClearClipboard({ ws: hostWs });
      assert.deepEqual(hostWs.sent, []);
      assert.deepEqual(clearCalls, [{ includePinned: false }]);
      assert.deepEqual(pruned, [['clip_pinned']]);
      assert.deepEqual(broadcasts, [
        { type: 'clipboard_cleared', preservedPinned: true },
      ]);
    });
  });
});
