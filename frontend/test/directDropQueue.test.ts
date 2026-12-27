import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPipeDownloadPath,
  computeIncomingGroupSummary,
  computeOutboundBatchSummary,
  computeTotalRetainedBlobBytes,
  countActiveOutboundBatches,
  createOutboundBatchCard,
  findIncomingFileByPipeId,
  findIncomingFileBySessionId,
  findOutboundFileByPipeId,
  findOutboundFileBySessionId,
  MAX_CONCURRENT_OUTBOUND,
  pickNextQueuedOutboundBatch,
  reconcileOutboundBatchStatus,
  upsertIncomingInvite,
  upsertIncomingPipeOffer,
  type DirectDropCard,
  type OutboundBatchCard,
} from '../src/utils/directDropQueue.ts';

describe('directDropQueue', () => {
  it('builds encoded live-relay download paths with optional tokens', () => {
    assert.equal(
      buildPipeDownloadPath('dp_123', 'tok+abc/1='),
      '/api/direct-pipe/dp_123/download?tok=tok%2Babc%2F1%3D'
    );
    assert.equal(buildPipeDownloadPath('dp_plain'), '/api/direct-pipe/dp_plain/download');
  });

  it('keeps multi-file outbound batches active across inter-file transitions until the final file finishes', () => {
    const batch: OutboundBatchCard = createOutboundBatchCard({
      batchId: 'batch_1',
      peerId: 'peer-a',
      peerName: 'MacBook Pro',
      files: [
        { name: 'one.png', size: 1000, type: 'image/png' },
        { name: 'two.png', size: 3000, type: 'image/png' },
      ],
    });

    assert.equal(batch.status, 'queued');
    assert.equal(computeOutboundBatchSummary(batch).canDismiss, false);

    // File 1 finishes while file 2 is still queued during QUEUE_ADVANCE_DELAY_MS
    batch.files[0] = { ...batch.files[0], status: 'done', transferred: 1000 };
    batch.status = reconcileOutboundBatchStatus(batch.files);
    const midSummary = computeOutboundBatchSummary(batch);

    assert.equal(batch.status, 'active');
    assert.equal(midSummary.completedFiles, 1);
    assert.equal(midSummary.totalFiles, 2);
    assert.equal(midSummary.percent, 25);
    assert.equal(midSummary.isComplete, false);
    assert.equal(midSummary.canDismiss, false);

    // File 2 completes
    batch.files[1] = { ...batch.files[1], status: 'done', transferred: 3000 };
    batch.status = reconcileOutboundBatchStatus(batch.files);
    const finalSummary = computeOutboundBatchSummary(batch);

    assert.equal(batch.status, 'done');
    assert.equal(finalSummary.completedFiles, 2);
    assert.equal(finalSummary.percent, 100);
    assert.equal(finalSummary.isComplete, true);
    assert.equal(finalSummary.canDismiss, true);
  });

  it('caps concurrent active outbound batches and picks queued batches as slots free up', () => {
    const b1 = createOutboundBatchCard({
      batchId: 'b1',
      peerId: 'peer-1',
      peerName: 'Peer 1',
      files: [{ name: 'a.bin', size: 100 }],
    });
    const b2 = createOutboundBatchCard({
      batchId: 'b2',
      peerId: 'peer-2',
      peerName: 'Peer 2',
      files: [{ name: 'b.bin', size: 100 }],
    });
    const b3 = createOutboundBatchCard({
      batchId: 'b3',
      peerId: 'peer-3',
      peerName: 'Peer 3',
      files: [{ name: 'c.bin', size: 100 }],
    });

    b1.status = 'active';
    b2.status = 'active';
    const cards: DirectDropCard[] = [b1, b2, b3];

    assert.equal(countActiveOutboundBatches(cards), MAX_CONCURRENT_OUTBOUND);
    assert.equal(pickNextQueuedOutboundBatch(cards), null);

    // Once b1 completes, b3 is eligible
    b1.status = 'done';
    const next = pickNextQueuedOutboundBatch(cards);
    assert.equal(next?.id, 'b3');
  });

  it('keeps concurrent incoming invites from two peers isolated and routes lookups by sessionId/pipeId', () => {
    let cards: DirectDropCard[] = [];

    const peerA = upsertIncomingInvite(cards, {
      sessionId: 'sess-a',
      peerId: 'peer-a',
      peerName: 'Alice Mac',
      filename: 'deck.pdf',
      size: 2048,
      mime: 'application/pdf',
      batchId: '',
      batchIndex: 0,
      batchTotal: 0,
      autoAccept: false,
      trusted: false,
    });
    cards = peerA.cards;

    const peerB = upsertIncomingPipeOffer(cards, {
      offer: {
        pipeId: 'dp_b1',
        senderId: 'peer-b',
        senderName: 'Bob Phone',
        targetId: 'me',
        filename: 'clip.mp4',
        size: 8192,
        contentType: 'video/mp4',
        expiresAt: Date.now() + 60000,
      },
      downloadToken: 'tok-b1',
      downloadUrl: '/api/direct-pipe/dp_b1/download?tok=tok-b1',
      autoStart: false,
      trusted: false,
    });
    cards = peerB.cards;

    assert.equal(cards.length, 2);
    assert.equal(findIncomingFileBySessionId(cards, 'sess-a')?.file.filename, 'deck.pdf');
    assert.equal(findIncomingFileByPipeId(cards, 'dp_b1')?.file.filename, 'clip.mp4');
    assert.equal(findIncomingFileByPipeId(cards, 'dp_unknown'), null);
  });

  it('upgrades a negotiating incoming invite when the matching live relay pipe offer arrives', () => {
    let cards: DirectDropCard[] = [];
    cards = upsertIncomingInvite(cards, {
      sessionId: 'sess-1',
      peerId: 'peer-a',
      peerName: 'Alice',
      filename: 'archive.zip',
      size: 50_000_000,
      mime: 'application/zip',
      batchId: 'batch-x',
      batchIndex: 1,
      batchTotal: 2,
      autoAccept: true,
      trusted: false,
    }).cards;

    const upgraded = upsertIncomingPipeOffer(cards, {
      offer: {
        pipeId: 'dp_zip1',
        senderId: 'peer-a',
        senderName: 'Alice',
        targetId: 'me',
        filename: 'archive.zip',
        size: 50_000_000,
        contentType: 'application/zip',
        expiresAt: Date.now() + 60000,
        batchId: 'batch-x',
        batchIndex: 1,
        batchTotal: 2,
      },
      downloadToken: 'tok-zip',
      downloadUrl: '/api/direct-pipe/dp_zip1/download?tok=tok-zip',
      autoStart: true,
      trusted: false,
    });

    assert.equal(upgraded.cards.length, 1);
    assert.equal(upgraded.matchedExistingSessionId, 'sess-1');
    assert.equal(upgraded.shouldAutoDownload, true);
    const matched = findIncomingFileByPipeId(upgraded.cards, 'dp_zip1');
    assert.equal(matched?.file.status, 'pipe');
    assert.equal(matched?.file.downloadUrl, '/api/direct-pipe/dp_zip1/download?tok=tok-zip');
  });

  it('tracks retained P2P Blob memory and outbound session/pipe lookups accurately', () => {
    const outbound = createOutboundBatchCard({
      batchId: 'batch-out',
      peerId: 'peer-z',
      peerName: 'Zoe',
      files: [{ name: 'a.txt', size: 10 }],
    });
    outbound.files[0].sessionId = 'sess-out-1';
    outbound.files[0].pipeId = 'dp_out_1';

    let cards: DirectDropCard[] = [outbound];
    const incoming = upsertIncomingInvite(cards, {
      sessionId: 'sess-in-1',
      peerId: 'peer-y',
      peerName: 'Yuki',
      filename: 'photo.raw',
      size: 5_000_000,
      mime: 'application/octet-stream',
      batchId: '',
      batchIndex: 0,
      batchTotal: 0,
      autoAccept: true,
      trusted: false,
    });
    cards = incoming.cards;
    const group = cards[1];
    assert.equal(group.kind, 'incoming');
    group.files[0] = {
      ...group.files[0],
      status: 'done',
      transferred: 5_000_000,
      downloadUrl: 'blob:http://localhost/fake-1',
      isBlobUrl: true,
    };

    assert.equal(findOutboundFileBySessionId(cards, 'sess-out-1')?.batch.id, 'batch-out');
    assert.equal(findOutboundFileByPipeId(cards, 'dp_out_1')?.batch.id, 'batch-out');
    assert.equal(computeTotalRetainedBlobBytes(cards), 5_000_000);
    assert.equal(computeIncomingGroupSummary(group).allTerminal, true);
  });
});
