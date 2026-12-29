import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  countActiveStreamingPeers,
  createOutgoingPeerSession,
  findPeerSessionByBatchId,
  findPeerSessionByPipeId,
  findPeerSessionBySessionId,
  isPeerSessionInFlight,
  markPeerSessionAccepted,
  markPeerSessionCanceled,
  markPeerSessionDeclined,
  markPeerSessionFailed,
  MAX_CONCURRENT_FANOUT_PEERS,
  preparePeerSessionRetry,
  selectNextQueuedPeerIds,
  summarizeFanoutSessions,
  type OutgoingPeerSessionMap,
} from '../src/utils/directDropFanout.ts';
import { DirectDropTransportRegistry } from '../src/utils/directDropTransport.ts';

function makeFile(name: string, size: number, type = 'application/octet-stream'): File {
  return new File([new Uint8Array(size)], name, { type });
}

function makeItems() {
  return [
    { file: makeFile('deck.pdf', 1200, 'application/pdf'), relativePath: 'deck.pdf' },
    { file: makeFile('hero.png', 2400, 'image/png'), relativePath: 'hero.png' },
  ];
}

describe('directDropFanout state helpers', () => {
  it('caps concurrent active streaming peers at MAX_CONCURRENT_FANOUT_PEERS and promotes queued peers in FIFO order', () => {
    assert.equal(MAX_CONCURRENT_FANOUT_PEERS, 4);
    const items = makeItems();
    const sessions: OutgoingPeerSessionMap = {};

    for (let i = 1; i <= 6; i += 1) {
      const peerId = `peer-${i}`;
      const base = createOutgoingPeerSession({
        peerId,
        peerName: `Device ${i}`,
        batchId: `batch-${i}`,
        sessionId: `dd-${i}`,
        items,
        createdAt: 1000 + i * 10,
      });
      sessions[peerId] = markPeerSessionAccepted(base, ['f_1', 'f_2'], false, false);
    }

    // All 6 are queued; only first 4 should be selected to start streaming
    const firstBatch = selectNextQueuedPeerIds(sessions, MAX_CONCURRENT_FANOUT_PEERS);
    assert.deepEqual(firstBatch, ['peer-1', 'peer-2', 'peer-3', 'peer-4']);

    for (const peerId of firstBatch) {
      sessions[peerId] = { ...sessions[peerId], status: 'transferring' };
    }
    assert.equal(countActiveStreamingPeers(sessions), 4);
    assert.deepEqual(selectNextQueuedPeerIds(sessions, MAX_CONCURRENT_FANOUT_PEERS), []);

    // When peer-2 completes and peer-3 fails, peer-5 and peer-6 are promoted
    sessions['peer-2'] = { ...sessions['peer-2'], status: 'completed' };
    sessions['peer-3'] = markPeerSessionFailed(sessions['peer-3'], 'Peer offline');
    assert.equal(countActiveStreamingPeers(sessions), 2);

    const nextBatch = selectNextQueuedPeerIds(sessions, MAX_CONCURRENT_FANOUT_PEERS);
    assert.deepEqual(nextBatch, ['peer-5', 'peer-6']);
  });

  it('isolates decline, cancel, failure, and retry per recipient without mutating other peers', () => {
    const items = makeItems();
    const peerA = createOutgoingPeerSession({
      peerId: 'peer-a',
      peerName: 'MacBook Pro',
      batchId: 'batch-a',
      sessionId: 'dd-a',
      items,
      createdAt: 100,
    });
    const peerB = createOutgoingPeerSession({
      peerId: 'peer-b',
      peerName: 'iPad Air',
      batchId: 'batch-b',
      sessionId: 'dd-b',
      items,
      createdAt: 200,
    });
    const peerC = createOutgoingPeerSession({
      peerId: 'peer-c',
      peerName: 'Pixel 9',
      batchId: 'batch-c',
      sessionId: 'dd-c',
      items,
      createdAt: 300,
    });

    const declinedA = markPeerSessionDeclined(peerA, 'Declined by receiver');
    assert.equal(declinedA.status, 'declined');
    assert.equal(isPeerSessionInFlight(declinedA), false);

    const acceptedB = markPeerSessionAccepted(peerB, ['f_1', 'f_2'], true, false);
    assert.equal(acceptedB.status, 'queued');
    assert.equal(acceptedB.receiverIsMobile, true);
    assert.equal(isPeerSessionInFlight(acceptedB), true);

    const canceledC = markPeerSessionCanceled(peerC);
    assert.equal(canceledC.status, 'canceled');
    assert.equal(isPeerSessionInFlight(canceledC), false);

    // Retrying a declined peer requires a fresh batch_offer
    const retryA = preparePeerSessionRetry(declinedA);
    assert.equal(retryA.needsOffer, true);
    assert.equal(retryA.session.error, undefined);
    assert.equal(retryA.session.rows.every((r) => r.status === 'queued'), true);

    // Retrying an accepted peer with one failed file does not require a new offer and preserves done files
    const partialB = {
      ...acceptedB,
      status: 'failed' as const,
      error: 'Relay error',
      rows: acceptedB.rows.map((r) =>
        r.fileId === 'f_1'
          ? { ...r, status: 'done' as const, transferred: r.size }
          : { ...r, status: 'failed' as const, error: 'Relay error' }
      ),
    };
    const retryB = preparePeerSessionRetry(partialB, 'f_2');
    assert.equal(retryB.needsOffer, false);
    assert.equal(retryB.session.status, 'queued');
    assert.equal(retryB.session.rows[0].status, 'done');
    assert.equal(retryB.session.rows[1].status, 'queued');

    const map: OutgoingPeerSessionMap = {
      'peer-a': declinedA,
      'peer-b': { ...acceptedB, status: 'transferring', activePipeId: 'pipe-b-1' },
      'peer-c': canceledC,
    };

    assert.equal(findPeerSessionByBatchId(map, 'batch-b')?.peerId, 'peer-b');
    assert.equal(findPeerSessionBySessionId(map, 'dd-a')?.peerId, 'peer-a');
    assert.equal(findPeerSessionByPipeId(map, 'pipe-b-1')?.peerId, 'peer-b');

    const summary = summarizeFanoutSessions(map);
    assert.equal(summary.totalPeers, 3);
    assert.equal(summary.activePeers, 1);
    assert.equal(summary.declinedPeers, 1);
    assert.equal(summary.canceledPeers, 1);
    assert.equal(summary.hasInFlight, true);
  });

  it('tears down a single peer transferId in DirectDropTransportRegistry without aborting other peers', () => {
    const registry = new DirectDropTransportRegistry({ current: [] });
    const handleA = registry.getOrCreate('tx-peer-a');
    const handleB = registry.getOrCreate('tx-peer-b');

    let abortedA = false;
    let abortedB = false;
    handleA.signal.addEventListener('abort', () => {
      abortedA = true;
    });
    handleB.signal.addEventListener('abort', () => {
      abortedB = true;
    });

    registry.teardown('tx-peer-a');

    assert.equal(abortedA, true);
    assert.equal(handleA.signal.aborted, true);
    assert.equal(registry.get('tx-peer-a'), undefined);

    assert.equal(abortedB, false);
    assert.equal(handleB.signal.aborted, false);
    assert.equal(registry.get('tx-peer-b'), handleB);

    registry.teardown('tx-peer-b');
    assert.equal(abortedB, true);
  });
});
