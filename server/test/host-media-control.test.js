const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { WebSocket } = require('ws');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-host-media-test-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');
process.env.NODE_ENV = 'test';

const {
  HOST_MEDIA_ACTIONS,
  normalizeHostMediaAction,
  buildHostMediaCommand,
  createHostMediaController,
} = require('../lib/hostMediaControl');
const {
  server,
  stateStore,
  BOOT_HOST_SECRET,
  setHostMediaActionExecutor,
} = require('../index');

after(async () => {
  setHostMediaActionExecutor(null);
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

function connectSocket(url, options = {}) {
  return new Promise((resolve, reject) => {
    const messages = [];
    const waiters = [];
    const ws = new WebSocket(url, options);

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

describe('hostMediaControl command builder and executor', () => {
  it('validates only the 6 allowlisted media and volume actions', () => {
    for (const action of HOST_MEDIA_ACTIONS) {
      assert.equal(normalizeHostMediaAction(action), action);
      assert.equal(
        normalizeHostMediaAction(`  ${action.toUpperCase()}  `),
        action,
      );
    }

    for (const invalid of [
      '',
      '  ',
      'play',
      'mute',
      'volume_up; rm -rf /',
      null,
      42,
    ]) {
      assert.equal(normalizeHostMediaAction(invalid), null);
    }
  });

  it('builds zero-interpolation commands for darwin, linux, and win32', () => {
    for (const action of HOST_MEDIA_ACTIONS) {
      const macSpec = buildHostMediaCommand(action, 'darwin');
      assert.equal(macSpec.command, 'osascript');
      assert.equal(macSpec.args[0], '-e');

      const winSpec = buildHostMediaCommand(action, 'win32');
      assert.equal(winSpec.command, 'powershell');
      assert.equal(winSpec.args[0], '-NoProfile');
    }

    assert.deepEqual(buildHostMediaCommand('play_pause', 'linux'), {
      command: 'playerctl',
      args: ['play-pause'],
    });
    assert.deepEqual(buildHostMediaCommand('next', 'linux'), {
      command: 'playerctl',
      args: ['next'],
    });
    assert.deepEqual(buildHostMediaCommand('previous', 'linux'), {
      command: 'playerctl',
      args: ['previous'],
    });
    assert.deepEqual(buildHostMediaCommand('volume_up', 'linux'), {
      command: 'pactl',
      args: ['set-sink-volume', '@DEFAULT_SINK@', '+5%'],
    });
    assert.deepEqual(buildHostMediaCommand('volume_down', 'linux'), {
      command: 'pactl',
      args: ['set-sink-volume', '@DEFAULT_SINK@', '-5%'],
    });
    assert.deepEqual(buildHostMediaCommand('volume_mute', 'linux'), {
      command: 'pactl',
      args: ['set-sink-mute', '@DEFAULT_SINK@', 'toggle'],
    });

    assert.equal(buildHostMediaCommand('play_pause', 'sunos'), null);
    assert.equal(buildHostMediaCommand('invalid', 'linux'), null);
  });

  it('returns structured errors when OS command execution fails or platform is unsupported', async () => {
    const calls = [];
    const okCtrl = createHostMediaController({
      platform: 'linux',
      execFileImpl: (cmd, args, opts, cb) => {
        calls.push({ cmd, args, opts });
        cb(null, '', '');
      },
    });
    const okRes = await okCtrl.execute('volume_up');
    assert.deepEqual(okRes, { ok: true, action: 'volume_up' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].cmd, 'pactl');

    const failCtrl = createHostMediaController({
      platform: 'linux',
      execFileImpl: (_cmd, _args, _opts, cb) => {
        cb(new Error('ENOENT'));
      },
    });
    const failRes = await failCtrl.execute('play_pause');
    assert.equal(failRes.ok, false);
    assert.equal(failRes.reason, 'command_failed');

    const unsupCtrl = createHostMediaController({
      platform: 'freebsd',
      execFileImpl: () => {
        throw new Error('should not be called');
      },
    });
    const unsupRes = await unsupCtrl.execute('play_pause');
    assert.equal(unsupRes.ok, false);
    assert.equal(unsupRes.reason, 'unsupported_platform');
  });
});

describe('WebSocket host_media_action permission gating, allowlist, and rate limiting', () => {
  it('defaults allowRemoteMediaControl to false and enforces opt-in, allowlist, errors, and rate limits', async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const hostHeaders = { 'x-airbridge-host-token': BOOT_HOST_SECRET };

    const state = stateStore.getState();
    const prevAllowRemoteMedia = state.roomSettings.allowRemoteMediaControl;
    assert.equal(prevAllowRemoteMedia, false);

    const executed = [];
    let mockResult = { ok: true };
    setHostMediaActionExecutor(async (action) => {
      executed.push(action);
      return { ...mockResult, action };
    });

    let peerClient;
    let spamClient;
    let bystanderClient;

    try {
      peerClient = await connectSocket(
        `ws://127.0.0.1:${port}/ws?name=Pixel9&os=Android`,
        { headers: { 'x-airbridge-simulated-peer': 'true' } },
      );
      await peerClient.waitForMessage((m) => m.type === 'init');

      bystanderClient = await connectSocket(
        `ws://127.0.0.1:${port}/ws?name=iPad&os=iOS`,
        { headers: { 'x-airbridge-simulated-peer': 'true' } },
      );
      await bystanderClient.waitForMessage((m) => m.type === 'init');

      // 1. Disabled by default: peer receives forbidden and no OS command runs
      const forbiddenPromise = peerClient.waitForNextMessage(
        (m) => m.type === 'host_media_action_result',
      );
      peerClient.ws.send(
        JSON.stringify({ type: 'host_media_action', action: 'play_pause' }),
      );
      const forbiddenMsg = await forbiddenPromise;
      assert.equal(forbiddenMsg.ok, false);
      assert.equal(forbiddenMsg.reason, 'forbidden');
      assert.equal(executed.length, 0);

      // 2. Host enables allowRemoteMediaControl via /api/office/room-settings
      const enableRes = await fetch(`${baseUrl}/api/office/room-settings`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...hostHeaders,
        },
        body: JSON.stringify({ allowRemoteMediaControl: true }),
      });
      assert.equal(enableRes.status, 200);
      const enableBody = await enableRes.json();
      assert.equal(enableBody.roomSettings.allowRemoteMediaControl, true);

      // 3. Peer triggers all 6 allowlisted actions
      for (const action of HOST_MEDIA_ACTIONS) {
        const resPromise = peerClient.waitForNextMessage(
          (m) => m.type === 'host_media_action_result' && m.action === action,
        );
        peerClient.ws.send(
          JSON.stringify({ type: 'host_media_action', action }),
        );
        const ack = await resPromise;
        assert.equal(ack.ok, true);
      }
      assert.deepEqual(executed, [...HOST_MEDIA_ACTIONS]);
      assert.equal(
        bystanderClient.messages.some(
          (m) => m.type === 'host_media_action_result',
        ),
        false,
      );

      // 4. Invalid action returns invalid_action
      const invalidPromise = peerClient.waitForNextMessage(
        (m) => m.type === 'host_media_action_result',
      );
      peerClient.ws.send(
        JSON.stringify({ type: 'host_media_action', action: 'shutdown_host' }),
      );
      const invalidMsg = await invalidPromise;
      assert.equal(invalidMsg.ok, false);
      assert.equal(invalidMsg.reason, 'invalid_action');

      // 5. Failed OS command returns command_failed without crashing
      mockResult = {
        ok: false,
        reason: 'command_failed',
        message: 'Host media command failed to execute.',
      };
      const failPromise = peerClient.waitForNextMessage(
        (m) => m.type === 'host_media_action_result',
      );
      peerClient.ws.send(
        JSON.stringify({ type: 'host_media_action', action: 'volume_down' }),
      );
      const failMsg = await failPromise;
      assert.equal(failMsg.ok, false);
      assert.equal(failMsg.reason, 'command_failed');

      // 6. Rate limiting on fresh peer: 10 allowed, 11th returns rate_limited
      mockResult = { ok: true };
      spamClient = await connectSocket(
        `ws://127.0.0.1:${port}/ws?name=SpamPhone&os=Android`,
        { headers: { 'x-airbridge-simulated-peer': 'true' } },
      );
      await spamClient.waitForMessage((m) => m.type === 'init');

      for (let i = 0; i < 10; i++) {
        const p = spamClient.waitForNextMessage(
          (m) => m.type === 'host_media_action_result',
        );
        spamClient.ws.send(
          JSON.stringify({ type: 'host_media_action', action: 'volume_up' }),
        );
        const ack = await p;
        assert.equal(ack.ok, true);
      }
      const rlPromise = spamClient.waitForNextMessage(
        (m) => m.type === 'host_media_action_result',
      );
      spamClient.ws.send(
        JSON.stringify({ type: 'host_media_action', action: 'volume_up' }),
      );
      const rlMsg = await rlPromise;
      assert.equal(rlMsg.ok, false);
      assert.equal(rlMsg.reason, 'rate_limited');
    } finally {
      state.roomSettings.allowRemoteMediaControl = prevAllowRemoteMedia;
      setHostMediaActionExecutor(null);
      await Promise.all([
        closeSocket(peerClient?.ws),
        closeSocket(spamClient?.ws),
        closeSocket(bystanderClient?.ws),
      ]);
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
