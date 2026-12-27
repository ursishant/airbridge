const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { WebSocket } = require('ws');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-direct-drop-cap-test-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');
process.env.NODE_ENV = 'test';

const { server, stateStore } = require('../index');

after(async () => {
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

function closeSocket(ws) {
  return new Promise((resolve) => {
    if (!ws || ws.readyState === WebSocket.CLOSED) return resolve();
    ws.once('close', () => resolve());
    ws.close();
  });
}

function connectSocket(url) {
  return new Promise((resolve, reject) => {
    const messages = [];
    const waiters = [];
    const ws = new WebSocket(url);

    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      messages.push(msg);
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].predicate(msg)) {
          const waiter = waiters.splice(i, 1)[0];
          clearTimeout(waiter.timer);
          waiter.resolve(msg);
        }
      }
    });

    function waitForMessage(predicate, timeoutMs = 4000) {
      const existing = messages.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise((res, rej) => {
        const timer = setTimeout(() => {
          const idx = waiters.findIndex((w) => w.resolve === res);
          if (idx >= 0) waiters.splice(idx, 1);
          rej(new Error('Timed out waiting for WebSocket message'));
        }, timeoutMs);
        waiters.push({ predicate, resolve: res, timer });
      });
    }

    function waitForNextMessage(predicate, timeoutMs = 4000) {
      return new Promise((res, rej) => {
        const timer = setTimeout(() => {
          const idx = waiters.findIndex((w) => w.resolve === res);
          if (idx >= 0) waiters.splice(idx, 1);
          rej(new Error('Timed out waiting for next WebSocket message'));
        }, timeoutMs);
        waiters.push({ predicate, resolve: res, timer });
      });
    }

    ws.once('open', () => resolve({ ws, waitForMessage, waitForNextMessage }));
    ws.once('error', reject);
  });
}

describe('Node.js server Direct Drop capability and direct_signal handling', () => {
  it('advertises directDropSupported: false in /api/info and WS init, and returns direct_signal_error unsupported', async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    let client = null;

    try {
      const infoRes = await fetch(`http://127.0.0.1:${port}/api/info`);
      assert.equal(infoRes.status, 200);
      const infoBody = await infoRes.json();
      assert.equal(infoBody.directDropSupported, false);

      client = await connectSocket(
        `ws://127.0.0.1:${port}/?id=sender_1&name=Sender`,
      );
      const initMsg = await client.waitForMessage((m) => m.type === 'init');
      assert.equal(initMsg.serverInfo?.directDropSupported, false);

      const errWithTargetPromise = client.waitForNextMessage(
        (m) => m.type === 'direct_signal_error',
      );
      client.ws.send(
        JSON.stringify({
          type: 'direct_signal',
          payload: {
            targetId: 'peer_2',
            signal: { kind: 'invite', sessionId: 'dd_test_1' },
          },
        }),
      );
      const errWithTarget = await errWithTargetPromise;
      assert.deepEqual(errWithTarget, {
        type: 'direct_signal_error',
        targetId: 'peer_2',
        reason: 'unsupported',
      });

      const errWithoutTargetPromise = client.waitForNextMessage(
        (m) => m.type === 'direct_signal_error',
      );
      client.ws.send(
        JSON.stringify({
          type: 'direct_signal',
          payload: {},
        }),
      );
      const errWithoutTarget = await errWithoutTargetPromise;
      assert.deepEqual(errWithoutTarget, {
        type: 'direct_signal_error',
        reason: 'unsupported',
      });
    } finally {
      await closeSocket(client?.ws);
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
