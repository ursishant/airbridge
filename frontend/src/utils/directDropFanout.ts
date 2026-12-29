import {
  applyAcceptedFileIds,
  buildBatchRowsFromComposerItems,
  findNextQueuedRow,
  markRowsForRetry,
  summarizeBatchProgress,
  type DirectBatchComposerItem,
  type DirectBatchRow,
} from './directBatch.ts';

export const MAX_CONCURRENT_FANOUT_PEERS = 4;

export type OutgoingPeerSessionStatus =
  | 'queued'
  | 'offering'
  | 'awaiting_accept'
  | 'transferring'
  | 'completed'
  | 'failed'
  | 'declined'
  | 'timed_out'
  | 'canceled';

export interface OutgoingPeerBatchSession {
  peerId: string;
  peerName: string;
  batchId: string;
  sessionId: string;
  folderName: string | null;
  negotiated: boolean;
  receiverIsMobile: boolean;
  legacyFallback: boolean;
  status: OutgoingPeerSessionStatus;
  transport: 'p2p' | 'pipe' | null;
  rows: DirectBatchRow[];
  activeFileId: string;
  activeTransferId: string | null;
  activeSessionId: string;
  activePipeId: string;
  speedBps: number;
  etaSecs: number;
  error?: string;
  errorLang?: 'en';
  createdAt: number;
}

export type OutgoingPeerSessionMap = Record<string, OutgoingPeerBatchSession>;

export interface FanoutSummary {
  totalPeers: number;
  activePeers: number;
  offeringPeers: number;
  queuedPeers: number;
  completedPeers: number;
  failedPeers: number;
  declinedPeers: number;
  canceledPeers: number;
  hasInFlight: boolean;
  transferredBytes: number;
  expectedBytes: number;
}

export function createOutgoingPeerSession({
  peerId,
  peerName,
  batchId,
  sessionId,
  items,
  createdAt = Date.now(),
}: {
  peerId: string;
  peerName: string;
  batchId: string;
  sessionId: string;
  items: DirectBatchComposerItem[];
  createdAt?: number;
}): OutgoingPeerBatchSession {
  const { rows, folderName } = buildBatchRowsFromComposerItems(items);
  return {
    peerId,
    peerName,
    batchId,
    sessionId,
    folderName,
    negotiated: false,
    receiverIsMobile: false,
    legacyFallback: false,
    status: 'offering',
    transport: null,
    rows,
    activeFileId: '',
    activeTransferId: null,
    activeSessionId: '',
    activePipeId: '',
    speedBps: 0,
    etaSecs: 0,
    createdAt,
  };
}

export function isPeerSessionStreaming(session: OutgoingPeerBatchSession): boolean {
  return session.status === 'transferring';
}

export function isPeerSessionInFlight(session: OutgoingPeerBatchSession): boolean {
  return (
    session.status === 'offering' ||
    session.status === 'awaiting_accept' ||
    session.status === 'queued' ||
    session.status === 'transferring'
  );
}

export function canReofferPeerSession(session: OutgoingPeerBatchSession): boolean {
  return session.status === 'declined' || session.status === 'timed_out';
}

export function markPeerSessionAcked(
  session: OutgoingPeerBatchSession
): OutgoingPeerBatchSession {
  if (session.status !== 'offering') return session;
  return {
    ...session,
    negotiated: true,
    status: 'awaiting_accept',
  };
}

export function markPeerSessionTimedOut(
  session: OutgoingPeerBatchSession,
  reason: string
): OutgoingPeerBatchSession {
  if (session.status !== 'offering' && session.status !== 'awaiting_accept') return session;
  return {
    ...session,
    status: 'timed_out',
    activeFileId: '',
    activeTransferId: null,
    activeSessionId: '',
    activePipeId: '',
    speedBps: 0,
    etaSecs: 0,
    error: reason,
    errorLang: undefined,
  };
}

export function countActiveStreamingPeers(sessions: OutgoingPeerSessionMap): number {
  let count = 0;
  for (const session of Object.values(sessions)) {
    if (isPeerSessionStreaming(session)) {
      count += 1;
    }
  }
  return count;
}

export function selectNextQueuedPeerIds(
  sessions: OutgoingPeerSessionMap,
  maxConcurrent: number = MAX_CONCURRENT_FANOUT_PEERS
): string[] {
  const activeCount = countActiveStreamingPeers(sessions);
  const availableSlots = Math.max(0, maxConcurrent - activeCount);
  if (availableSlots === 0) return [];

  return Object.values(sessions)
    .filter((s) => s.status === 'queued' && Boolean(findNextQueuedRow(s.rows)))
    .sort((a, b) => a.createdAt - b.createdAt)
    .slice(0, availableSlots)
    .map((s) => s.peerId);
}

export function markPeerSessionAccepted(
  session: OutgoingPeerBatchSession,
  acceptedFileIds: readonly string[],
  receiverIsMobile: boolean,
  canStartNow: boolean
): OutgoingPeerBatchSession {
  const nextRows = applyAcceptedFileIds(session.rows, acceptedFileIds);
  const hasQueued = Boolean(findNextQueuedRow(nextRows));
  return {
    ...session,
    negotiated: true,
    receiverIsMobile,
    rows: nextRows,
    status: !hasQueued ? 'completed' : canStartNow ? 'transferring' : 'queued',
    error: undefined,
    errorLang: undefined,
  };
}

export function markPeerSessionDeclined(
  session: OutgoingPeerBatchSession,
  reason: string
): OutgoingPeerBatchSession {
  return {
    ...session,
    status: 'declined',
    activeFileId: '',
    activeTransferId: null,
    activeSessionId: '',
    activePipeId: '',
    speedBps: 0,
    etaSecs: 0,
    error: reason,
    errorLang: undefined,
    rows: session.rows.map((row) =>
      row.status === 'done' || row.status === 'skipped'
        ? row
        : { ...row, status: 'failed', error: reason }
    ),
  };
}

export function markPeerSessionCanceled(
  session: OutgoingPeerBatchSession
): OutgoingPeerBatchSession {
  return {
    ...session,
    status: 'canceled',
    activeFileId: '',
    activeTransferId: null,
    activeSessionId: '',
    activePipeId: '',
    speedBps: 0,
    etaSecs: 0,
    error: undefined,
    errorLang: undefined,
    rows: session.rows.map((row) =>
      row.status === 'done' || row.status === 'skipped'
        ? row
        : { ...row, status: 'failed', error: undefined }
    ),
  };
}

export function markPeerSessionFailed(
  session: OutgoingPeerBatchSession,
  error: string,
  errorLang?: 'en'
): OutgoingPeerBatchSession {
  const activeFileId = session.activeFileId;
  const nextRows = session.rows.map((row) => {
    if (activeFileId && row.fileId === activeFileId) {
      return { ...row, status: 'failed' as const, error };
    }
    if (!activeFileId && row.status !== 'done' && row.status !== 'skipped') {
      return { ...row, status: 'failed' as const, error };
    }
    return row;
  });
  return {
    ...session,
    status: 'failed',
    activeFileId: '',
    activeTransferId: null,
    activeSessionId: '',
    activePipeId: '',
    speedBps: 0,
    etaSecs: 0,
    error,
    errorLang,
    rows: nextRows,
  };
}

export function preparePeerSessionRetry(
  session: OutgoingPeerBatchSession,
  targetFileId?: string
): { session: OutgoingPeerBatchSession; needsOffer: boolean; hasWork: boolean } {
  const needsOffer =
    session.status === 'declined' ||
    session.status === 'timed_out' ||
    (!session.negotiated &&
      !session.legacyFallback &&
      (session.status === 'failed' || session.status === 'canceled'));

  const nextRows = needsOffer
    ? session.rows.map((row) =>
        row.status === 'done'
          ? row
          : { ...row, selected: true, status: 'queued' as const, transferred: 0, error: undefined }
      )
    : markRowsForRetry(session.rows, targetFileId);

  const hasWork = Boolean(findNextQueuedRow(nextRows));
  if (!hasWork) {
    return { session, needsOffer: false, hasWork: false };
  }

  return {
    session: {
      ...session,
      status: needsOffer ? 'offering' : 'queued',
      activeFileId: '',
      activeTransferId: null,
      activeSessionId: '',
      activePipeId: '',
      speedBps: 0,
      etaSecs: 0,
      error: undefined,
      errorLang: undefined,
      rows: nextRows,
    },
    needsOffer,
    hasWork: true,
  };
}

export function findPeerSessionByBatchId(
  sessions: OutgoingPeerSessionMap,
  batchId: string
): OutgoingPeerBatchSession | undefined {
  if (!batchId) return undefined;
  return Object.values(sessions).find((s) => s.batchId === batchId);
}

export function findPeerSessionBySessionId(
  sessions: OutgoingPeerSessionMap,
  sessionId: string
): OutgoingPeerBatchSession | undefined {
  if (!sessionId) return undefined;
  return Object.values(sessions).find(
    (s) => s.activeSessionId === sessionId || s.sessionId === sessionId
  );
}

export function findPeerSessionByPipeId(
  sessions: OutgoingPeerSessionMap,
  pipeId: string
): OutgoingPeerBatchSession | undefined {
  if (!pipeId) return undefined;
  return Object.values(sessions).find((s) => s.activePipeId === pipeId);
}

export function summarizeFanoutSessions(sessions: OutgoingPeerSessionMap): FanoutSummary {
  const list = Object.values(sessions);
  let activePeers = 0;
  let offeringPeers = 0;
  let queuedPeers = 0;
  let completedPeers = 0;
  let failedPeers = 0;
  let declinedPeers = 0;
  let canceledPeers = 0;
  let transferredBytes = 0;
  let expectedBytes = 0;

  for (const session of list) {
    if (session.status === 'transferring') activePeers += 1;
    else if (session.status === 'offering' || session.status === 'awaiting_accept') offeringPeers += 1;
    else if (session.status === 'queued') queuedPeers += 1;
    else if (session.status === 'completed') completedPeers += 1;
    else if (session.status === 'failed' || session.status === 'timed_out') failedPeers += 1;
    else if (session.status === 'declined') declinedPeers += 1;
    else if (session.status === 'canceled') canceledPeers += 1;

    const prog = summarizeBatchProgress(session.rows);
    transferredBytes += prog.transferredBytes;
    expectedBytes += prog.expectedBytes;
  }

  return {
    totalPeers: list.length,
    activePeers,
    offeringPeers,
    queuedPeers,
    completedPeers,
    failedPeers,
    declinedPeers,
    canceledPeers,
    hasInFlight: activePeers > 0 || offeringPeers > 0 || queuedPeers > 0,
    transferredBytes,
    expectedBytes,
  };
}
