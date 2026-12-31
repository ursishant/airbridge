'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-remote-input-ws-test-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');
process.env.NODE_ENV = 'test';

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { WebSocket } = require('ws');
const { server, stateStore } = require('../index');
const {
  createOsInputController,
  setOsInputControllerForTest,
} = require('../lib/osInput');

function closeSocket(ws) {
  return new Promise((resolve) => {
    if (!ws || ws.readyState === WebSocket.CLOSED) return resolve();
    ws.once('close', () => resolve());
    ws.close();
  });
}

function connectSocket(url, options = {}) {
  return new Promise((resolve, reject) => {
    const messages = [];
    const waiters = [];
    const ws = new WebSocket(url, options);

    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      messages.push(msg);
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        if (waiters[i].predicate(msg)) {
          const waiter = waiters.splice(i, 1)[0];
          clearTimeout(waiter.timer);
          waiter.resolve(msg);
        }
      }
    });

    function waitForMessage(predicate, timeoutMs = 4000) {
      const idx = messages.findIndex(predicate);
      if (idx >= 0) return Promise.resolve(messages[idx]);
      return new Promise((res, rej) => {
        const timer = setTimeout(() => {
          const i = waiters.findIndex((w) => w.resolve === res);
          if (i >= 0) waiters.splice(i, 1);
          rej(new Error('Timed out waiting for WebSocket message'));
        }, timeoutMs);
        waiters.push({ predicate, resolve: res, timer });
      });
    }

    function waitForNextMessage(predicate, timeoutMs = 4000) {
      return new Promise((res, rej) => {
        const timer = setTimeout(() => {
          const i = waiters.findIndex((w) => w.resolve === res);
          if (i >= 0) waiters.splice(i, 1);
          rej(new Error('Timed out waiting for next WebSocket message'));
        }, timeoutMs);
        waiters.push({ predicate, resolve: res, timer });
      });
    }

    const openTimer = setTimeout(() => {
      ws.terminate();
      reject(new Error('Timed out waiting for WebSocket open'));
    }, 4000);

    ws.once('open', () => {
      clearTimeout(openTimer);
      resolve({ ws, messages, waitForMessage, waitForNextMessage });
    });

    ws.once('error', (err) => {
      clearTimeout(openTimer);
      reject(err);
    });
  });
}

describe('Node WebSocket remote presenter and keyboard shortcuts', () => {
  let baseUrl;
  let wsUrl;
  let executedCalls;

  before(async () => {
    await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        baseUrl = `http://127.0.0.1:${addr.port}`;
        wsUrl = `ws://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  after(async () => {
    setOsInputControllerForTest(null);
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    try {
      await stateStore?.writeQueue;
    } catch {}
    try {
      fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
    } catch {}
  });

  beforeEach(() => {
    executedCalls = [];
    const fakeController = createOsInputController({
      platform: 'linux',
      whichSync: (bin) => (bin === 'xdotool' ? '/usr/bin/xdotool' : null),
      execFileAsync: async (file, args) => {
        executedCalls.push({ file, args });
        return '';
      },
    });
    setOsInputControllerForTest(fakeController);
    stateStore.getState().roomSettings.allowRemoteInput = false;
  });

  it('advertises remoteInputControl capability and allowRemoteInput=false in /api/info', async () => {
    const res = await fetch(`${baseUrl}/api/info`);
    assert.equal(res.status, 200);
    const info = await res.json();
    assert.equal(info.capabilities?.remoteInputControl, true);
    assert.equal(info.roomSettings?.allowRemoteInput, false);
  });

  it('rejects presenter and key commands with PERMISSION_DENIED when allowRemoteInput is false', async () => {
    const client = await connectSocket(wsUrl);
    try {
      await client.waitForMessage((m) => m.type === 'init');

      const statePromise = client.waitForNextMessage(
        (m) => m.type === 'remote_input_state_update',
      );
      client.ws.send(JSON.stringify({ type: 'remote_input_state_request' }));
      const stateMsg = await statePromise;
      assert.equal(stateMsg.payload.enabled, false);
      assert.equal(stateMsg.payload.capabilities.presenter, true);

      const errPromise1 = client.waitForNextMessage(
        (m) => m.type === 'remote_input_error',
      );
      client.ws.send(
        JSON.stringify({ type: 'presenter_command', action: 'next_slide' }),
      );
      const err1 = await errPromise1;
      assert.equal(err1.code, 'PERMISSION_DENIED');
      assert.equal(err1.reason, 'disabled_by_host');

      const errPromise2 = client.waitForNextMessage(
        (m) => m.type === 'remote_input_error',
      );
      client.ws.send(
        JSON.stringify({ type: 'remote_key_action', key: 'escape' }),
      );
      const err2 = await errPromise2;
      assert.equal(err2.code, 'PERMISSION_DENIED');
      assert.equal(err2.reason, 'disabled_by_host');

      assert.equal(executedCalls.length, 0);
    } finally {
      await closeSocket(client.ws);
    }
  });

  it('executes allowlisted presenter and key actions when enabled and rejects unknown identifiers', async () => {
    stateStore.getState().roomSettings.allowRemoteInput = true;
    const client = await connectSocket(wsUrl);
    try {
      await client.waitForMessage((m) => m.type === 'init');

      const ack1Promise = client.waitForNextMessage(
        (m) => m.type === 'remote_input_ack',
      );
      client.ws.send(
        JSON.stringify({ type: 'presenter_command', action: 'next_slide' }),
      );
      const ack1 = await ack1Promise;
      assert.equal(ack1.payload.action, 'next_slide');
      assert.deepEqual(executedCalls[0], {
        file: 'xdotool',
        args: ['key', '--clearmodifiers', 'Right'],
      });

      const ack2Promise = client.waitForNextMessage(
        (m) => m.type === 'remote_input_ack',
      );
      client.ws.send(
        JSON.stringify({ type: 'remote_key_action', key: 'space' }),
      );
      const ack2 = await ack2Promise;
      assert.equal(ack2.payload.key, 'space');
      assert.deepEqual(executedCalls[1], {
        file: 'xdotool',
        args: ['key', '--clearmodifiers', 'space'],
      });

      const invalidActionPromise = client.waitForNextMessage(
        (m) => m.type === 'remote_input_error',
      );
      client.ws.send(
        JSON.stringify({ type: 'presenter_command', action: 'shell_exec' }),
      );
      const invalidAction = await invalidActionPromise;
      assert.equal(invalidAction.code, 'INVALID_ARGUMENT');

      const invalidKeyPromise = client.waitForNextMessage(
        (m) => m.type === 'remote_input_error',
      );
      client.ws.send(
        JSON.stringify({ type: 'remote_key_action', key: 'ctrl+c' }),
      );
      const invalidKey = await invalidKeyPromise;
      assert.equal(invalidKey.code, 'INVALID_ARGUMENT');

      assert.equal(executedCalls.length, 2);
    } finally {
      await closeSocket(client.ws);
    }
  });

  it('enforces per-client sliding-window rate limit of 20 commands per 10 seconds', async () => {
    stateStore.getState().roomSettings.allowRemoteInput = true;
    const client = await connectSocket(wsUrl);
    try {
      await client.waitForMessage((m) => m.type === 'init');

      for (let i = 0; i < 20; i += 1) {
        const ackPromise = client.waitForNextMessage(
          (m) => m.type === 'remote_input_ack',
        );
        client.ws.send(
          JSON.stringify({ type: 'presenter_command', action: 'next_slide' }),
        );
        await ackPromise;
      }
      assert.equal(executedCalls.length, 20);

      const rateLimitPromise = client.waitForNextMessage(
        (m) => m.type === 'remote_input_error',
      );
      client.ws.send(
        JSON.stringify({ type: 'presenter_command', action: 'next_slide' }),
      );
      const rateLimitErr = await rateLimitPromise;
      assert.equal(rateLimitErr.code, 'RATE_LIMITED');
      assert.equal(rateLimitErr.reason, 'rate_limited');
      assert.equal(executedCalls.length, 20);
    } finally {
      await closeSocket(client.ws);
    }
  });
});
