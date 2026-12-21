const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { WebSocket } = require('ws');

const TEST_ROOT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-direct-text-test-'));
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const { server, stateStore, BOOT_HOST_SECRET } = require('../index');

after(async () => {
  try { await stateStore?.writeQueue; } catch (_) {}
  try { fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true }); } catch (_) {}
});

function connectPeer(port, id, name, { isHost = false, extraHeaders = {} } = {}) {
  return new Promise((resolve, reject) => {
    const messages = [];
    const waiters = [];
    const headers = isHost
      ? { 'x-airbridge-host-token': BOOT_HOST_SECRET, ...extraHeaders }
      : { 'x-airbridge-simulated-peer': 'true', ...extraHeaders };
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?id=${encodeURIComponent(id)}&name=${encodeURIComponent(name)}`, {
      headers,
    });
    let initMsg = null;

    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      messages.push(msg);
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        const w = waiters[i];
        if (w.predicate(msg)) {
          clearTimeout(w.timer);
          waiters.splice(i, 1);
          w.resolve(msg);
        }
      }
      if (msg.type === 'init' && !initMsg) {
        initMsg = msg;
        resolve({
          ws,
          clientId: msg.clientId,
          initMsg,
          messages,
          waitFor(predicate, timeoutMs = 2000) {
            const existing = messages.find(predicate);
            if (existing) return Promise.resolve(existing);
            return new Promise((res, rej) => {
              const timer = setTimeout(() => {
                rej(new Error(`Timed out waiting for message on ${id}`));
              }, timeoutMs);
              waiters.push({ predicate, resolve: res, timer });
            });
          },
          clearMessages() {
            messages.length = 0;
          },
        });
      }
    });

    ws.on('error', reject);
  });
}

describe('Ephemeral Direct Text Routing (send_direct_text)', () => {
  it('routes direct_text_received only to targeted peers, never persists to chatHistory, and handles offline/guardrails', async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    const state = stateStore.getState();
    const prevSettings = { ...(state.roomSettings || {}) };
    const prevSec = state.officeSecurity.enabled;

    let peerA = null;
    let peerB = null;
    let peerC = null;
    let peerFresh = null;
    let unauthPeer = null;

    try {
      state.officeSecurity.enabled = false;
      state.roomSettings = {
        ...state.roomSettings,
        allowChat: true,
      };

      peerA = await connectPeer(port, 'dev_dt_a', 'Alice Laptop');
      peerB = await connectPeer(port, 'dev_dt_b', 'Pixel 9 Pro');
      peerC = await connectPeer(port, 'dev_dt_c', 'Work ThinkPad');

      peerA.clearMessages();
      peerB.clearMessages();
      peerC.clearMessages();

      // 1. Single-target delivery: A -> B only (C must NOT receive)
      peerA.ws.send(JSON.stringify({
        type: 'send_direct_text',
        payload: {
          id: 'dtxt_secret_1',
          text: 'Guest Wi-Fi password: Summit2026!',
          from: 'Alice Laptop',
          targetIds: [peerB.clientId],
          timestamp: Date.now(),
        },
      }));

      const receivedByB = await peerB.waitFor((m) => m.type === 'direct_text_received');
      assert.equal(receivedByB.payload.id, 'dtxt_secret_1');
      assert.equal(receivedByB.payload.text, 'Guest Wi-Fi password: Summit2026!');
      assert.equal(receivedByB.payload.from, 'Alice Laptop');
      assert.equal(receivedByB.payload.fromId, peerA.clientId);

      const sentToastA = await peerA.waitFor((m) => m.type === 'toast');
      assert.equal(sentToastA.toastType, 'success');

      // Give event loop a brief tick and verify C never received direct_text_received or chat_message
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(
        peerC.messages.some((m) => m.type === 'direct_text_received' || m.type === 'chat_message'),
        false,
        'Untargeted peer C must never receive direct text'
      );

      // 2. Ephemeral guarantee: GET /api/chat and fresh init must not contain the direct text
      const chatRes = await fetch(`${baseUrl}/api/chat`, {
        headers: { 'x-airbridge-host-token': BOOT_HOST_SECRET },
      });
      assert.equal(chatRes.status, 200);
      const chatBody = await chatRes.json();
      assert.equal(
        JSON.stringify(chatBody).includes('Summit2026!'),
        false,
        'GET /api/chat must never expose direct text snippets'
      );

      peerFresh = await connectPeer(port, 'dev_dt_fresh', 'Fresh Client');
      assert.equal(
        JSON.stringify(peerFresh.initMsg.chatHistory || []).includes('Summit2026!'),
        false,
        'WebSocket init chatHistory must never expose direct text snippets'
      );

      // 3. Multi-target delivery: A -> [B, C]
      peerA.clearMessages();
      peerB.clearMessages();
      peerC.clearMessages();

      peerA.ws.send(JSON.stringify({
        type: 'send_direct_text',
        payload: {
          id: 'dtxt_multi_1',
          text: 'https://example.com/shared-note',
          from: 'Alice Laptop',
          targetIds: [peerB.clientId, peerC.clientId],
        },
      }));

      const multiB = await peerB.waitFor((m) => m.type === 'direct_text_received' && m.payload.id === 'dtxt_multi_1');
      const multiC = await peerC.waitFor((m) => m.type === 'direct_text_received' && m.payload.id === 'dtxt_multi_1');
      assert.equal(multiB.payload.text, 'https://example.com/shared-note');
      assert.equal(multiC.payload.text, 'https://example.com/shared-note');

      // 4. 16,384-character clamp
      peerB.clearMessages();
      const longText = 'X'.repeat(20000);
      peerA.ws.send(JSON.stringify({
        type: 'send_direct_text',
        payload: {
          id: 'dtxt_long_1',
          text: longText,
          targetIds: [peerB.clientId],
        },
      }));
      const receivedLong = await peerB.waitFor((m) => m.type === 'direct_text_received' && m.payload.id === 'dtxt_long_1');
      assert.equal(receivedLong.payload.text.length, 16384);

      // 5. Offline target peer returns error toast to sender
      peerA.clearMessages();
      peerA.ws.send(JSON.stringify({
        type: 'send_direct_text',
        payload: {
          id: 'dtxt_offline_1',
          text: 'Are you there?',
          targetIds: ['dev_dt_offline_ghost'],
        },
      }));
      const offlineToast = await peerA.waitFor((m) => m.type === 'toast' && m.toastType === 'error');
      assert.match(offlineToast.message, /offline/i);

      // 6. roomSettings.allowChat === false blocks non-host sender
      state.roomSettings.allowChat = false;
      peerA.clearMessages();
      peerB.clearMessages();
      peerA.ws.send(JSON.stringify({
        type: 'send_direct_text',
        payload: {
          id: 'dtxt_blocked_1',
          text: 'Should be blocked',
          targetIds: [peerB.clientId],
        },
      }));
      const blockedToast = await peerA.waitFor((m) => m.type === 'toast' && m.toastType === 'error');
      assert.match(blockedToast.message, /disabled/i);
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(
        peerB.messages.some((m) => m.type === 'direct_text_received'),
        false,
        'Target must not receive direct text when allowChat is false'
      );

      // 7. Office security enabled via API: unauthenticated sockets must not receive direct text
      state.roomSettings.allowChat = true;
      peerB.clearMessages();
      const secRes = await fetch(`${baseUrl}/api/office/configure`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ enabled: true, pin: '4321' }),
      });
      assert.equal(secRes.status, 200);

      const hostPeer = await connectPeer(port, 'dev_dt_host', 'Host Mac', { isHost: true });
      hostPeer.clearMessages();
      hostPeer.ws.send(JSON.stringify({
        type: 'send_direct_text',
        payload: {
          id: 'dtxt_unauth_1',
          text: 'Top secret',
          targetIds: [peerB.clientId],
        },
      }));
      const hostOfflineToast = await hostPeer.waitFor((m) => m.type === 'toast' && m.toastType === 'error');
      assert.match(hostOfflineToast.message, /offline/i);
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(
        peerB.messages.some((m) => m.type === 'direct_text_received'),
        false,
        'Unauthenticated socket must never receive direct text under office security'
      );
      hostPeer.ws.close();
    } finally {
      try { peerA?.ws?.close(); } catch (_) {}
      try { peerB?.ws?.close(); } catch (_) {}
      try { peerC?.ws?.close(); } catch (_) {}
      try { peerFresh?.ws?.close(); } catch (_) {}
      try { unauthPeer?.ws?.close(); } catch (_) {}
      state.officeSecurity.enabled = prevSec;
      state.roomSettings = {
        roomName: prevSettings.roomName || 'AirBridge Room',
        maxParticipants: prevSettings.maxParticipants || 0,
        allowUploads: prevSettings.allowUploads !== false,
        allowChat: prevSettings.allowChat !== false,
        allowClipboard: prevSettings.allowClipboard !== false,
      };
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
