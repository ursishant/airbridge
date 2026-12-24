import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ChatAttachment } from '../src/utils/chatAttachments.ts';
import type { PendingOutboxMessage } from '../src/utils/chatChannels.ts';
import {
  DEFAULT_OUTBOX_LIMIT_PER_PEER,
  acknowledgeOutboxDelivered,
  beginManualOutboxRetry,
  buildChatPayloadFromOutboxItem,
  cancelOutboxMessageState,
  editOutboxMessage,
  enqueueOutboxMessage,
  hydrateOutbox,
  isFlushGateOpen,
  rejectOutboxMessage,
  resetSendingOutboxOnDisconnect,
  rollbackOutboxSendFailure,
  selectFlushableOutboxItems,
  timeoutSendingOutboxItem,
  type OutboxFlushGate,
} from '../src/utils/outboxStateMachine.ts';

const OPEN_GATE: OutboxFlushGate = {
  isSocketOpen: true,
  isOfficeLocked: false,
  canChat: true,
  isHydrated: true,
  hasLiveDevices: true,
};

const SAMPLE_IMAGE: ChatAttachment = {
  name: 'design-mockup.png',
  relativePath: 'design-mockup.png',
  path: '/api/files/design-mockup.png',
  size: 245_760,
  mimetype: 'image/png',
  uploadedAt: 1_700_000_000_000,
};

const SAMPLE_PDF: ChatAttachment = {
  name: 'specs.pdf',
  relativePath: 'docs/specs.pdf',
  path: '/api/files/docs/specs.pdf',
  size: 512_000,
  mimetype: 'application/pdf',
};

function makeOutboxItem(overrides: Partial<PendingOutboxMessage> = {}): PendingOutboxMessage {
  return {
    id: 'msg_1',
    text: 'Hello peer',
    from: 'MacBook',
    fromId: 'dev_me',
    targetId: 'dev_peer_a',
    targetName: 'Pixel 9',
    timestamp: 1000,
    status: 'queued',
    ...overrides,
  };
}

describe('outboxStateMachine', () => {
  it('hydrates persisted and in-memory entries, reconciles delivered IDs, preserves attachments, and caps per peer', () => {
    const persisted: PendingOutboxMessage[] = [
      makeOutboxItem({ id: 'delivered_1', timestamp: 100 }),
      makeOutboxItem({
        id: 'sending_on_crash',
        status: 'sending',
        text: '',
        attachments: [SAMPLE_IMAGE],
        timestamp: 200,
      }),
      makeOutboxItem({
        id: 'rejected_with_bad_att',
        status: 'rejected',
        text: 'Keep safe file',
        attachments: [
          SAMPLE_PDF,
          { name: '.env', relativePath: '.env', path: '/api/files/.env', size: 12 },
        ],
        errorReason: 'peer_offline',
        timestamp: 300,
      }),
    ];

    const current: PendingOutboxMessage[] = [
      makeOutboxItem({ id: 'mem_1', text: 'In-memory queued', timestamp: 400 }),
    ];

    const hydrated = hydrateOutbox({
      persisted,
      current,
      deliveredIds: new Set(['delivered_1']),
      limitPerPeer: DEFAULT_OUTBOX_LIMIT_PER_PEER,
    });

    assert.deepEqual(
      hydrated.map((m) => m.id),
      ['sending_on_crash', 'rejected_with_bad_att', 'mem_1']
    );
    assert.equal(hydrated[0].status, 'queued');
    assert.equal(hydrated[0].text, '');
    assert.equal(hydrated[0].attachments?.length, 1);
    assert.equal(hydrated[0].attachments?.[0].name, 'design-mockup.png');

    assert.equal(hydrated[1].status, 'rejected');
    assert.equal(hydrated[1].attachments?.length, 1);
    assert.equal(hydrated[1].attachments?.[0].name, 'specs.pdf');
  });

  it('enforces flush gate conditions and flushes queued items immediately when gate opens', () => {
    const items = [
      makeOutboxItem({ id: 'q1', targetId: 'peer_a', status: 'queued', timestamp: 100 }),
      makeOutboxItem({ id: 'r1', targetId: 'peer_a', status: 'rejected', timestamp: 200 }),
      makeOutboxItem({ id: 'q2', targetId: 'peer_b', status: 'queued', timestamp: 300 }),
    ];

    // Closed gates block flushing
    const closedGates: OutboxFlushGate[] = [
      { ...OPEN_GATE, isSocketOpen: false },
      { ...OPEN_GATE, isOfficeLocked: true },
      { ...OPEN_GATE, canChat: false },
      { ...OPEN_GATE, isHydrated: false },
      { ...OPEN_GATE, hasLiveDevices: false },
    ];
    for (const gate of closedGates) {
      assert.equal(isFlushGateOpen(gate), false);
      const res = selectFlushableOutboxItems({
        current: items,
        onlinePeerIds: new Set(['peer_a', 'peer_b']),
        newlyOnlinePeerIds: new Set(['peer_a', 'peer_b']),
        gate,
      });
      assert.equal(res.toFlush.length, 0);
    }

    // Peer A already online (not newly online) -> flushes queued q1, does NOT loop rejected r1
    const steadyOnline = selectFlushableOutboxItems({
      current: items,
      onlinePeerIds: new Set(['peer_a']),
      newlyOnlinePeerIds: new Set(),
      gate: OPEN_GATE,
    });
    assert.deepEqual(steadyOnline.toFlush.map((m) => m.id), ['q1']);
    assert.equal(steadyOnline.nextEntries.find((m) => m.id === 'q1')?.status, 'sending');
    assert.equal(steadyOnline.nextEntries.find((m) => m.id === 'r1')?.status, 'rejected');

    // Peer A newly comes online (e.g., reconnect or unlock) -> flushes both queued and rejected
    const newlyOnline = selectFlushableOutboxItems({
      current: items,
      onlinePeerIds: new Set(['peer_a']),
      newlyOnlinePeerIds: new Set(['peer_a']),
      gate: OPEN_GATE,
    });
    assert.deepEqual(newlyOnline.toFlush.map((m) => m.id), ['q1', 'r1']);
  });

  it('transitions rejected items back to queued on edit while preserving attachments and allowing empty caption with attachments', () => {
    const initial = [
      makeOutboxItem({
        id: 'm_att',
        text: 'Old caption',
        attachments: [SAMPLE_IMAGE],
        status: 'rejected',
        errorReason: 'peer_offline',
      }),
      makeOutboxItem({
        id: 'm_text',
        text: 'Only text',
        status: 'rejected',
      }),
    ];

    const editedWithNewCaption = editOutboxMessage({
      current: initial,
      id: 'm_att',
      text: 'Updated caption',
    });
    assert.equal(editedWithNewCaption.ok, true);
    if (editedWithNewCaption.ok) {
      assert.equal(editedWithNewCaption.entry.text, 'Updated caption');
      assert.equal(editedWithNewCaption.entry.status, 'queued');
      assert.equal(editedWithNewCaption.entry.errorReason, undefined);
      assert.equal(editedWithNewCaption.entry.attachments?.length, 1);
      assert.equal(editedWithNewCaption.entry.attachments?.[0].name, 'design-mockup.png');
    }

    // Clearing caption on an attachment item is valid
    const clearedCaption = editOutboxMessage({
      current: initial,
      id: 'm_att',
      text: '   ',
    });
    assert.equal(clearedCaption.ok, true);
    if (clearedCaption.ok) {
      assert.equal(clearedCaption.entry.text, '');
      assert.equal(clearedCaption.entry.attachments?.length, 1);
    }

    // Clearing text on a text-only item is rejected
    const invalidClear = editOutboxMessage({
      current: initial,
      id: 'm_text',
      text: '   ',
    });
    assert.equal(invalidClear.ok, false);
  });

  it('rolls back send failures, disconnects, and ack timeouts from sending to rejected', () => {
    const sendingItems = [
      makeOutboxItem({ id: 'm1', status: 'sending', attachments: [SAMPLE_IMAGE] }),
      makeOutboxItem({ id: 'm2', status: 'queued' }),
    ];

    const rolledBack = rollbackOutboxSendFailure(sendingItems, 'm1', 'send_failed');
    assert.equal(rolledBack.entry?.status, 'rejected');
    assert.equal(rolledBack.entry?.errorReason, 'send_failed');
    assert.equal(rolledBack.entry?.attachments?.length, 1);

    const timedOut = timeoutSendingOutboxItem(sendingItems, 'm1', 'ack_timeout');
    assert.equal(timedOut.entry?.status, 'rejected');
    assert.equal(timedOut.entry?.errorReason, 'ack_timeout');

    const disconnected = resetSendingOutboxOnDisconnect(sendingItems, 'disconnected');
    assert.equal(disconnected.updatedEntries.length, 1);
    assert.equal(disconnected.updatedEntries[0].id, 'm1');
    assert.equal(disconnected.updatedEntries[0].status, 'rejected');
    assert.equal(disconnected.updatedEntries[0].errorReason, 'disconnected');
    assert.equal(disconnected.entries.find((m) => m.id === 'm2')?.status, 'queued');
  });

  it('queues rejected in-flight attachment-only and text+attachment DMs and refuses when outbox is full', () => {
    // Attachment-only in-flight DM rejected
    const attOnly = rejectOutboxMessage({
      current: [],
      rejectedId: 'msg_att_only',
      targetId: 'peer_a',
      targetName: 'Pixel 9',
      reason: 'peer_offline',
      inFlight: {
        id: 'msg_att_only',
        text: '',
        from: 'MacBook',
        fromId: 'dev_me',
        targetId: 'peer_a',
        targetName: 'Pixel 9',
        timestamp: 5000,
        attachments: [SAMPLE_IMAGE, SAMPLE_PDF],
      },
      fallbackFrom: 'MacBook',
      fallbackFromId: 'dev_me',
    });

    assert.equal(attOnly.queued, true);
    if (attOnly.queued) {
      assert.equal(attOnly.entry.text, '');
      assert.equal(attOnly.entry.status, 'rejected');
      assert.equal(attOnly.entry.attachments?.length, 2);
      const payload = buildChatPayloadFromOutboxItem(attOnly.entry, 'MacBook', 'dev_me');
      assert.equal(payload.attachments?.length, 2);
      assert.equal(payload.attachments?.[0].path, '/api/files/design-mockup.png');
    }

    // Outbox full returns queued: false so caller does not suppress server toast
    const fullEntries = Array.from({ length: 3 }, (_, i) =>
      makeOutboxItem({ id: `existing_${i}`, targetId: 'peer_a', timestamp: 100 + i })
    );
    const fullResult = rejectOutboxMessage({
      current: fullEntries,
      rejectedId: 'msg_overflow',
      targetId: 'peer_a',
      inFlight: {
        id: 'msg_overflow',
        text: 'Overflow message',
        from: 'MacBook',
        fromId: 'dev_me',
        targetId: 'peer_a',
        timestamp: 999,
      },
      fallbackFrom: 'MacBook',
      fallbackFromId: 'dev_me',
      limitPerPeer: 3,
    });
    assert.equal(fullResult.queued, false);
    if (!fullResult.queued) {
      assert.equal(fullResult.reason, 'outbox_full');
    }
  });

  it('supports manual retry for both queued and rejected items, enqueue limits, cancel, and delivery ack', () => {
    const enqueued = enqueueOutboxMessage({
      current: [],
      draft: {
        id: 'q_new',
        text: 'Queued note',
        from: 'MacBook',
        fromId: 'dev_me',
        targetId: 'peer_a',
        timestamp: 1000,
      },
      limitPerPeer: 1,
    });
    assert.equal(enqueued.ok, true);
    if (!enqueued.ok) return;

    const overflow = enqueueOutboxMessage({
      current: enqueued.entries,
      draft: {
        id: 'q_2',
        text: 'Second note',
        from: 'MacBook',
        fromId: 'dev_me',
        targetId: 'peer_a',
        timestamp: 2000,
      },
      limitPerPeer: 1,
    });
    assert.equal(overflow.ok, false);

    // Manual retry when peer is online sends immediately
    const retrySend = beginManualOutboxRetry({
      current: enqueued.entries,
      id: 'q_new',
      canSendNow: true,
    });
    assert.equal(retrySend.action, 'send');
    if (retrySend.action === 'send') {
      assert.equal(retrySend.entry.status, 'sending');
    }

    // Ack removes delivered item
    const ack = acknowledgeOutboxDelivered(retrySend.entries, 'q_new');
    assert.equal(ack.removed, true);
    assert.equal(ack.entries.length, 0);

    // Cancel removes item
    const afterCancel = cancelOutboxMessageState(enqueued.entries, 'q_new');
    assert.equal(afterCancel.length, 0);
  });
});
