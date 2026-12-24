import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  createDmOutboxController,
  type OutboxEnvironment,
} from '../src/utils/dmOutboxController.ts';
import type { ChatMessage, ConnectedDevice } from '../src/hooks/useWebSocket.ts';
import type { PendingOutboxMessage } from '../src/utils/chatChannels.ts';

function createTestHarness(options?: { ackTimeoutMs?: number }) {
  const persisted = new Map<string, PendingOutboxMessage>();
  const deletedIds: string[] = [];
  const sentPayloads: ChatMessage[] = [];
  let socketOpen = true;
  let throwOnSend: Error | null = null;
  let currentTime = 1_000;

  let nextTimerId = 1;
  const timers = new Map<number, { cb: () => void; runAt: number }>();

  const controller = createDmOutboxController({
    persistence: {
      put: (msg) => {
        persisted.set(msg.id, msg);
      },
      delete: (id) => {
        persisted.delete(id);
        deletedIds.push(id);
      },
    },
    ackTimeoutMs: options?.ackTimeoutMs ?? 5_000,
    now: () => currentTime,
    createId: () => `gen_${currentTime}`,
    setTimer: (cb, ms) => {
      const id = nextTimerId++;
      timers.set(id, { cb, runAt: currentTime + ms });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: (handle) => {
      timers.delete(handle as unknown as number);
    },
  });

  controller.setTransport({
    isOpen: () => socketOpen,
    send: (payload) => {
      if (throwOnSend) {
        throw throwOnSend;
      }
      sentPayloads.push(payload);
    },
  });

  const advanceTime = (ms: number) => {
    currentTime += ms;
    const due = Array.from(timers.entries())
      .filter(([, entry]) => entry.runAt <= currentTime)
      .sort((a, b) => a[1].runAt - b[1].runAt);
    for (const [id, entry] of due) {
      if (timers.has(id)) {
        timers.delete(id);
        entry.cb();
      }
    }
  };

  return {
    controller,
    persisted,
    deletedIds,
    sentPayloads,
    timers,
    setSocketOpen: (open: boolean) => {
      socketOpen = open;
    },
    setThrowOnSend: (err: Error | null) => {
      throwOnSend = err;
    },
    setTime: (ts: number) => {
      currentTime = ts;
    },
    advanceTime,
  };
}

const MY_ID = 'dev-me';
const PEER_PIXEL: ConnectedDevice = {
  id: 'peer-pixel',
  name: 'Pixel 9',
  os: 'Android',
  ip: '192.168.1.20',
  connectedAt: 100,
};

function makeOnlineEnv(overrides?: Partial<OutboxEnvironment>): OutboxEnvironment {
  return {
    isConnected: true,
    hasLiveDevices: true,
    isOfficeLocked: false,
    isHost: false,
    allowChat: true,
    myDeviceId: MY_ID,
    deviceName: 'MacBook',
    devices: [PEER_PIXEL],
    ...overrides,
  };
}

function makeQueuedItem(overrides?: Partial<PendingOutboxMessage>): PendingOutboxMessage {
  return {
    id: 'msg-1',
    text: 'Hey when you are back',
    from: 'MacBook',
    fromId: MY_ID,
    targetId: PEER_PIXEL.id,
    targetName: PEER_PIXEL.name,
    timestamp: 500,
    status: 'queued',
    ...overrides,
  };
}

describe('DmOutboxController state machine', () => {
  it('flushes persisted queued messages immediately when hydration completes after live devices arrive', () => {
    const h = createTestHarness();
    h.controller.updateEnvironment(makeOnlineEnv());
    assert.equal(h.sentPayloads.length, 0);

    h.controller.hydrate([makeQueuedItem()], new Set());

    assert.equal(h.controller.isHydrated(), true);
    assert.equal(h.sentPayloads.length, 1);
    assert.equal(h.sentPayloads[0].id, 'msg-1');
    assert.equal(h.controller.getMessages()[0].status, 'sending');
    assert.equal(h.controller.getInFlightCount(), 1);
  });

  it('flushes persisted queued messages immediately when live devices arrive after hydration', () => {
    const h = createTestHarness();
    h.controller.hydrate([makeQueuedItem()], new Set());
    assert.equal(h.sentPayloads.length, 0);

    h.controller.updateEnvironment(makeOnlineEnv());

    assert.equal(h.sentPayloads.length, 1);
    assert.equal(h.sentPayloads[0].id, 'msg-1');
    assert.equal(h.controller.getMessages()[0].status, 'sending');
  });

  it('dispatches an edited rejected message immediately when target peer is online', () => {
    const h = createTestHarness();
    h.controller.updateEnvironment(makeOnlineEnv());
    h.controller.hydrate(
      [makeQueuedItem({ status: 'rejected', errorReason: 'peer_offline' })],
      new Set()
    );
    // Peer was newly online on hydrate, so rejected item flushes; simulate a rejection while peer stays online
    h.controller.handleMessageRejected({
      id: 'msg-1',
      targetId: PEER_PIXEL.id,
      reason: 'peer_offline',
    });
    assert.equal(h.controller.getMessages()[0].status, 'rejected');
    const sendsBeforeEdit = h.sentPayloads.length;

    const updated = h.controller.update('msg-1', 'Fixed message text');
    assert.equal(updated, true);
    assert.equal(h.sentPayloads.length, sendsBeforeEdit + 1);
    assert.equal(h.sentPayloads[h.sentPayloads.length - 1].text, 'Fixed message text');
    assert.equal(h.controller.getMessages()[0].status, 'sending');
  });

  it('reverts item from sending to queued and clears inFlightDm when ws.send throws during flush or manual retry', () => {
    const h = createTestHarness();
    h.setThrowOnSend(new Error('socket write failed'));
    h.controller.updateEnvironment(makeOnlineEnv());

    // Flush during hydration throws synchronously
    h.controller.hydrate([makeQueuedItem()], new Set());

    assert.equal(h.sentPayloads.length, 0);
    assert.equal(h.controller.getMessages()[0].status, 'queued');
    assert.equal(h.controller.getInFlightCount(), 0);
    assert.equal(h.timers.size, 0);

    // Manual retry while ws.send still throws also reverts cleanly without throwing
    const retryFailed = h.controller.retry('msg-1');
    assert.equal(retryFailed.ok, true);
    assert.equal(h.controller.getMessages()[0].status, 'queued');
    assert.equal(h.controller.getInFlightCount(), 0);

    // Once transport recovers, manual retry succeeds
    h.setThrowOnSend(null);
    const retryOk = h.controller.retry('msg-1');
    assert.equal(retryOk.ok, true);
    assert.equal(h.sentPayloads.length, 1);
    assert.equal(h.controller.getMessages()[0].status, 'sending');
    assert.equal(h.controller.getInFlightCount(), 1);
  });

  it('returns sending item to retryable queued state after bounded ack timeout', () => {
    const h = createTestHarness({ ackTimeoutMs: 4_000 });
    h.controller.updateEnvironment(makeOnlineEnv());
    h.controller.hydrate([makeQueuedItem()], new Set());

    assert.equal(h.controller.getMessages()[0].status, 'sending');
    assert.equal(h.controller.getInFlightCount(), 1);

    // Before timeout: still sending
    h.advanceTime(3_999);
    assert.equal(h.controller.getMessages()[0].status, 'sending');

    // At timeout: reverts to queued and clears in-flight state without auto-looping
    h.advanceTime(1);
    assert.equal(h.controller.getMessages()[0].status, 'queued');
    assert.equal(h.controller.getInFlightCount(), 0);
    assert.equal(h.sentPayloads.length, 1);

    // User can manually retry again
    h.controller.retry('msg-1');
    assert.equal(h.sentPayloads.length, 2);
    assert.equal(h.controller.getMessages()[0].status, 'sending');
  });

  it('flushes queued messages automatically when Office PIN unlocks or allowChat becomes true', () => {
    const h = createTestHarness();
    h.controller.hydrate([makeQueuedItem()], new Set());

    // Office locked: must not flush
    h.controller.updateEnvironment(makeOnlineEnv({ isOfficeLocked: true, allowChat: true }));
    assert.equal(h.sentPayloads.length, 0);
    assert.equal(h.controller.getMessages()[0].status, 'queued');

    // Unlock office, but chat disabled by host: still must not flush for non-host
    h.controller.updateEnvironment({ isOfficeLocked: false, allowChat: false });
    assert.equal(h.sentPayloads.length, 0);
    assert.equal(h.controller.getMessages()[0].status, 'queued');

    // room_settings_updated sets allowChat: true -> flushes immediately
    h.controller.updateEnvironment({ allowChat: true });
    assert.equal(h.sentPayloads.length, 1);
    assert.equal(h.controller.getMessages()[0].status, 'sending');
  });

  it('prevents duplicate sends under strict-mode repeated updates and rapid reconnects', () => {
    const h = createTestHarness();
    const env = makeOnlineEnv();
    h.controller.hydrate([makeQueuedItem()], new Set());

    // Simulate React Strict Mode double-effect invocation
    h.controller.updateEnvironment(env);
    h.controller.updateEnvironment(env);
    h.controller.updateEnvironment(env);
    assert.equal(h.sentPayloads.length, 1);

    // Ack removes item from outbox and cancels ack timer
    h.controller.handleMessageAck('msg-1');
    assert.equal(h.controller.getMessages().length, 0);
    assert.equal(h.timers.size, 0);
    assert.equal(h.controller.getInFlightCount(), 0);

    // Reconnect after ack must not re-send
    h.controller.updateEnvironment({ isConnected: false, hasLiveDevices: false });
    h.controller.updateEnvironment(env);
    assert.equal(h.sentPayloads.length, 1);
  });

  it('cancels all queued messages for a dismissed offline channel and deletes them from persistence', () => {
    const h = createTestHarness();
    h.controller.hydrate(
      [
        makeQueuedItem({ id: 'm1', targetId: 'peer-a', timestamp: 100 }),
        makeQueuedItem({ id: 'm2', targetId: 'peer-a', timestamp: 200 }),
        makeQueuedItem({ id: 'm3', targetId: 'peer-b', timestamp: 300 }),
      ],
      new Set()
    );

    const canceled = h.controller.cancelForChannel('peer-a');
    assert.equal(canceled, 2);
    assert.deepEqual(
      h.controller.getMessages().map((m) => m.id),
      ['m3']
    );
    assert.deepEqual(h.deletedIds, ['m1', 'm2']);
  });

  it('preserves sanitized attachments across rejection, attachment-only edit, and retry dispatch', () => {
    const h = createTestHarness();
    h.controller.hydrate([], new Set());
    h.controller.updateEnvironment(makeOnlineEnv());

    const attachment = {
      name: 'report.pdf',
      relativePath: 'docs/report.pdf',
      path: '/api/files/docs/report.pdf',
      size: 2048,
      mimetype: 'application/pdf',
    };

    h.controller.trackDirectDmSend({
      id: 'att-msg-1',
      text: '',
      from: 'MacBook',
      fromId: MY_ID,
      targetId: PEER_PIXEL.id,
      targetName: PEER_PIXEL.name,
      attachments: [attachment],
      timestamp: 500,
    });

    const rejected = h.controller.handleMessageRejected({
      id: 'att-msg-1',
      targetId: PEER_PIXEL.id,
      reason: 'peer_offline',
    });
    assert.equal(rejected.rejected, true);
    assert.equal(h.controller.getMessages().length, 1);
    assert.deepEqual(h.controller.getMessages()[0].attachments, [attachment]);

    // Clearing caption on an attachment-only message is allowed and triggers flush when online
    const updated = h.controller.update('att-msg-1', '   ');
    assert.equal(updated, true);
    assert.equal(h.sentPayloads.length, 1);
    assert.deepEqual(h.sentPayloads[0].attachments, [attachment]);
  });
});
