const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { WebSocket } = require('ws');

const TEST_ROOT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-chat-channels-test-'));
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const { server, stateStore, BOOT_HOST_SECRET } = require('../index');
const { issueDeviceToken } = require('../middleware/auth');

after(async () => {
  try { await stateStore?.writeQueue; } catch {}
  try { fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true }); } catch {}
});

function connectPeer(port, id, name) {
  return new Promise((resolve, reject) => {
    const messages = [];
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?id=${encodeURIComponent(id)}&name=${encodeURIComponent(name)}`, {
      headers: {
        'x-airbridge-simulated-peer': 'true',
        'x-airbridge-device-token': issueDeviceToken(id),
      },
    });
    let initPayload = null;
    ws.on('message', (raw) => {
      const parsed = JSON.parse(raw.toString());
      messages.push(parsed);
      if (parsed.type === 'init' && !initPayload) {
        initPayload = parsed;
        resolve({ ws, messages, initPayload });
      }
    });
    ws.on('error', reject);
  });
}

function waitForMessage(messages, predicate, timeoutMs = 2500) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const check = () => {
      const found = messages.find(predicate);
      if (found) return resolve(found);
      if (Date.now() - start > timeoutMs) {
        return reject(new Error('Timed out waiting for WebSocket message'));
      }
      setTimeout(check, 20);
    };
    check();
  });
}

describe('Peer Chat 1:1 Direct Messages & Room Broadcast Channels', () => {
  it('isolates 1:1 DMs, broadcasts room messages, rejects offline targets, and filters init/REST/clear', async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    const state = stateStore.getState();
    const prevSec = state.officeSecurity.enabled;
    const prevChat = [...state.chatHistory];

    let peerA = null;
    let peerB = null;
    let peerC = null;
    let peerCReloaded = null;
    let peerBReloaded = null;

    try {
      state.officeSecurity.enabled = false;
      state.chatHistory = [];

      peerA = await connectPeer(port, 'dev_chat_a', 'Alice Mac');
      peerB = await connectPeer(port, 'dev_chat_b', 'Pixel 9 Pro');
      peerC = await connectPeer(port, 'dev_chat_c', 'Work ThinkPad');

      // 1. Room broadcast reaches all 3 peers
      peerA.ws.send(JSON.stringify({
        type: 'send_message',
        payload: { id: 'msg_room_1', text: 'Standup in 5 mins', from: 'Alice Mac', timestamp: Date.now() },
      }));

      await Promise.all([
        waitForMessage(peerA.messages, (m) => m.type === 'chat_message' && m.payload.id === 'msg_room_1'),
        waitForMessage(peerB.messages, (m) => m.type === 'chat_message' && m.payload.id === 'msg_room_1'),
        waitForMessage(peerC.messages, (m) => m.type === 'chat_message' && m.payload.id === 'msg_room_1'),
      ]);

      // 2. Private 1:1 DM from Alice -> Pixel 9 Pro reaches ONLY A and B, never C
      peerA.ws.send(JSON.stringify({
        type: 'send_message',
        payload: {
          id: 'msg_dm_1',
          text: 'Wi-Fi password is Summit2026!',
          from: 'Alice Mac',
          targetId: 'dev_chat_b',
          targetName: 'Pixel 9 Pro',
          timestamp: Date.now() + 1,
        },
      }));

      const [dmOnA, dmOnB] = await Promise.all([
        waitForMessage(peerA.messages, (m) => m.type === 'chat_message' && m.payload.id === 'msg_dm_1'),
        waitForMessage(peerB.messages, (m) => m.type === 'chat_message' && m.payload.id === 'msg_dm_1'),
      ]);

      assert.equal(dmOnA.payload.targetId, 'dev_chat_b');
      assert.equal(dmOnA.payload.targetName, 'Pixel 9 Pro');
      assert.equal(dmOnB.payload.fromId, 'dev_chat_a');
      assert.equal(dmOnB.payload.targetId, 'dev_chat_b');

      // Wait briefly to confirm peer C never receives the private message
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(
        peerC.messages.some((m) => m.type === 'chat_message' && m.payload.id === 'msg_dm_1'),
        false,
        'Third-party peer C must not receive private DM'
      );

      // 3. Targeting an offline peer rejects with warning toast instead of broadcasting
      peerA.ws.send(JSON.stringify({
        type: 'send_message',
        payload: {
          id: 'msg_dm_offline',
          text: 'Are you there?',
          from: 'Alice Mac',
          targetId: 'dev_offline_ghost',
          targetName: 'Offline iPad',
          timestamp: Date.now() + 2,
        },
      }));

      const offlineWarning = await waitForMessage(
        peerA.messages,
        (m) => m.type === 'toast' && typeof m.message === 'string' && m.message.includes('Offline iPad')
      );
      assert.ok(offlineWarning.message.toLowerCase().includes('offline'));
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(
        peerB.messages.some((m) => m.type === 'chat_message' && m.payload.id === 'msg_dm_offline'),
        false,
        'Offline-targeted DM must not fall back to room broadcast'
      );
      assert.equal(
        peerC.messages.some((m) => m.type === 'chat_message' && m.payload.id === 'msg_dm_offline'),
        false
      );

      // 4. Reload (WS init hydration) filters private DMs per clientId
      peerC.ws.close();
      peerB.ws.close();
      await new Promise((r) => setTimeout(r, 50));

      peerCReloaded = await connectPeer(port, 'dev_chat_c', 'Work ThinkPad');
      peerBReloaded = await connectPeer(port, 'dev_chat_b', 'Pixel 9 Pro');

      const cInitIds = peerCReloaded.initPayload.chatHistory.map((m) => m.id);
      const bInitIds = peerBReloaded.initPayload.chatHistory.map((m) => m.id);
      assert.deepEqual(cInitIds, ['msg_room_1']);
      assert.deepEqual(bInitIds, ['msg_room_1', 'msg_dm_1']);

      // 5. GET /api/chat filters private DMs per requesting clientId
      const restC = await fetch(`${baseUrl}/api/chat`, {
        headers: {
          'x-airbridge-simulated-peer': 'true',
          'x-airbridge-device-token': issueDeviceToken('dev_chat_c'),
        },
      });
      assert.equal(restC.status, 200);
      const restCData = await restC.json();
      assert.deepEqual(restCData.messages.map((m) => m.id), ['msg_room_1']);

      const restAnon = await fetch(`${baseUrl}/api/chat`, {
        headers: { 'x-airbridge-simulated-peer': 'true' },
      });
      assert.equal(restAnon.status, 200);
      const restAnonData = await restAnon.json();
      assert.deepEqual(restAnonData.messages.map((m) => m.id), ['msg_room_1']);

      const restB = await fetch(`${baseUrl}/api/chat`, {
        headers: {
          'x-airbridge-simulated-peer': 'true',
          'x-airbridge-device-token': issueDeviceToken('dev_chat_b'),
        },
      });
      assert.equal(restB.status, 200);
      const restBData = await restB.json();
      assert.deepEqual(restBData.messages.map((m) => m.id), ['msg_room_1', 'msg_dm_1']);

      // 6. Host-only POST /api/chat/clear clears room messages without leaking private DMs
      const peerClearRes = await fetch(`${baseUrl}/api/chat/clear`, {
        method: 'POST',
        headers: { 'x-airbridge-simulated-peer': 'true' },
      });
      assert.equal(peerClearRes.status, 403);

      const hostClearRes = await fetch(`${baseUrl}/api/chat/clear`, {
        method: 'POST',
        headers: { 'x-airbridge-host-token': BOOT_HOST_SECRET },
      });
      assert.equal(hostClearRes.status, 200);

      const clearEventC = await waitForMessage(
        peerCReloaded.messages,
        (m) => m.type === 'chat_cleared' && m.scope === 'room'
      );
      assert.equal(clearEventC.scope, 'room');

      const restCAfterClear = await fetch(`${baseUrl}/api/chat`, {
        headers: {
          'x-airbridge-simulated-peer': 'true',
          'x-airbridge-device-token': issueDeviceToken('dev_chat_c'),
        },
      });
      const restCAfterClearData = await restCAfterClear.json();
      assert.deepEqual(restCAfterClearData.messages, []);

      const restBAfterClear = await fetch(`${baseUrl}/api/chat`, {
        headers: {
          'x-airbridge-simulated-peer': 'true',
          'x-airbridge-device-token': issueDeviceToken('dev_chat_b'),
        },
      });
      const restBAfterClearData = await restBAfterClear.json();
      assert.deepEqual(restBAfterClearData.messages.map((m) => m.id), ['msg_dm_1']);
    } finally {
      state.officeSecurity.enabled = prevSec;
      state.chatHistory = prevChat;
      [peerA, peerB, peerC, peerCReloaded, peerBReloaded].forEach((p) => {
        if (p?.ws && p.ws.readyState === WebSocket.OPEN) p.ws.close();
      });
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
