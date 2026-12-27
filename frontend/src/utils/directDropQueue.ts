export interface DirectPipeOffer {
  pipeId: string;
  senderId: string;
  senderName: string;
  targetId: string;
  filename: string;
  size: number;
  contentType: string;
  expiresAt: number;
  batchId?: string;
  batchIndex?: number;
  batchTotal?: number;
}

export type OutboundFileStatus = 'queued' | 'negotiating' | 'p2p' | 'pipe' | 'done' | 'error';
export type OutboundBatchStatus = 'queued' | 'active' | 'done' | 'error';

export interface OutboundFileItem {
  id: string;
  sessionId: string;
  pipeId: string;
  filename: string;
  size: number;
  mime: string;
  status: OutboundFileStatus;
  transferred: number;
  speedBps: number;
  etaSecs: number;
  error?: string;
  errorLang?: 'en';
}

export interface OutboundBatchCard {
  kind: 'outbound';
  id: string;
  peerId: string;
  peerName: string;
  status: OutboundBatchStatus;
  files: OutboundFileItem[];
  currentIndex: number;
  createdAt: number;
  error?: string;
  errorLang?: 'en';
}

export type IncomingFileStatus = 'incoming' | 'negotiating' | 'p2p' | 'pipe' | 'done' | 'error';

export interface IncomingFileItem {
  id: string;
  sessionId: string;
  pipeId: string;
  filename: string;
  size: number;
  mime: string;
  status: IncomingFileStatus;
  transferred: number;
  speedBps: number;
  etaSecs: number;
  batchIndex: number;
  batchTotal: number;
  pipeOffer?: DirectPipeOffer;
  downloadToken?: string;
  downloadUrl?: string;
  isBlobUrl?: boolean;
  autoTriggered?: boolean;
  progressSeen?: boolean;
  needsManualSave?: boolean;
  savedByUser?: boolean;
  error?: string;
  errorLang?: 'en';
}

export interface IncomingGroupCard {
  kind: 'incoming';
  id: string;
  batchId: string;
  peerId: string;
  peerName: string;
  batchTotal: number;
  autoAccepted: boolean;
  files: IncomingFileItem[];
  createdAt: number;
}

export type DirectDropCard = OutboundBatchCard | IncomingGroupCard;

export const MAX_CONCURRENT_OUTBOUND = 2;
export const DOWNLOAD_STALL_PROMPT_MS = 2000;
export const RETAINED_BLOB_WARN_BYTES = 128 * 1024 * 1024;

export interface OutboundBatchSummary {
  completedFiles: number;
  failedFiles: number;
  totalFiles: number;
  totalBytes: number;
  transferredBytes: number;
  percent: number;
  aggregateSpeedBps: number;
  etaSecs: number;
  isComplete: boolean;
  isTerminal: boolean;
  canDismiss: boolean;
}

export interface IncomingGroupSummary {
  pendingCount: number;
  activeCount: number;
  completedFiles: number;
  failedFiles: number;
  expectedTotal: number;
  totalBytes: number;
  transferredBytes: number;
  percent: number;
  aggregateSpeedBps: number;
  etaSecs: number;
  hasPendingInvite: boolean;
  hasManualSavePrompt: boolean;
  allTerminal: boolean;
  retainedBlobBytes: number;
}

export function buildPipeDownloadPath(pipeId: string, downloadToken?: string): string {
  const qs = downloadToken ? `?tok=${encodeURIComponent(downloadToken)}` : '';
  return `/api/direct-pipe/${encodeURIComponent(pipeId)}/download${qs}`;
}

export function calcEtaSecs(total: number, transferred: number, speedBps: number): number {
  if (!Number.isFinite(speedBps) || speedBps <= 0 || total <= transferred) return 0;
  return (total - transferred) / speedBps;
}

export function reconcileOutboundBatchStatus(files: readonly OutboundFileItem[]): OutboundBatchStatus {
  if (files.length === 0) return 'done';
  let hasActive = false;
  let hasQueued = false;
  let hasDone = false;
  let hasError = false;
  for (const file of files) {
    if (file.status === 'negotiating' || file.status === 'p2p' || file.status === 'pipe') {
      hasActive = true;
    } else if (file.status === 'queued') {
      hasQueued = true;
    } else if (file.status === 'done') {
      hasDone = true;
    } else if (file.status === 'error') {
      hasError = true;
    }
  }
  if (hasActive) return 'active';
  if (hasQueued && (hasDone || hasError)) return 'active';
  if (hasQueued) return 'queued';
  if (hasError) return 'error';
  return 'done';
}

export function computeOutboundBatchSummary(batch: OutboundBatchCard): OutboundBatchSummary {
  let completedFiles = 0;
  let failedFiles = 0;
  let totalBytes = 0;
  let transferredBytes = 0;
  let aggregateSpeedBps = 0;

  for (const file of batch.files) {
    const fileSize = Math.max(0, file.size);
    totalBytes += fileSize;
    if (file.status === 'done') {
      completedFiles += 1;
      transferredBytes += fileSize;
    } else if (file.status === 'error') {
      failedFiles += 1;
      transferredBytes += Math.min(fileSize, Math.max(0, file.transferred));
    } else if (file.status === 'p2p' || file.status === 'pipe') {
      transferredBytes += Math.min(fileSize, Math.max(0, file.transferred));
      if (Number.isFinite(file.speedBps) && file.speedBps > 0) {
        aggregateSpeedBps += file.speedBps;
      }
    }
  }

  const totalFiles = batch.files.length;
  const isComplete = totalFiles > 0 && completedFiles === totalFiles;
  const isTerminal = totalFiles > 0 && completedFiles + failedFiles === totalFiles;
  const percent =
    isComplete
      ? 100
      : totalBytes > 0
        ? Math.min(100, Math.round((transferredBytes / totalBytes) * 100))
        : totalFiles > 0
          ? Math.round((completedFiles / totalFiles) * 100)
          : 0;
  const etaSecs = isTerminal ? 0 : calcEtaSecs(totalBytes, transferredBytes, aggregateSpeedBps);

  return {
    completedFiles,
    failedFiles,
    totalFiles,
    totalBytes,
    transferredBytes,
    percent,
    aggregateSpeedBps,
    etaSecs,
    isComplete,
    isTerminal,
    canDismiss: isTerminal,
  };
}

export function computeIncomingGroupSummary(group: IncomingGroupCard): IncomingGroupSummary {
  let pendingCount = 0;
  let activeCount = 0;
  let completedFiles = 0;
  let failedFiles = 0;
  let totalBytes = 0;
  let transferredBytes = 0;
  let aggregateSpeedBps = 0;
  let hasManualSavePrompt = false;
  let retainedBlobBytes = 0;

  for (const file of group.files) {
    const fileSize = Math.max(0, file.size);
    totalBytes += fileSize;
    if (file.status === 'incoming') {
      pendingCount += 1;
    } else if (file.status === 'negotiating' || file.status === 'p2p' || file.status === 'pipe') {
      activeCount += 1;
      transferredBytes += Math.min(fileSize, Math.max(0, file.transferred));
      if (Number.isFinite(file.speedBps) && file.speedBps > 0) {
        aggregateSpeedBps += file.speedBps;
      }
    } else if (file.status === 'done') {
      completedFiles += 1;
      transferredBytes += fileSize;
      if (file.isBlobUrl && file.downloadUrl) {
        retainedBlobBytes += fileSize;
      }
    } else if (file.status === 'error') {
      failedFiles += 1;
      transferredBytes += Math.min(fileSize, Math.max(0, file.transferred));
    }
    if (file.needsManualSave && file.status === 'pipe') {
      hasManualSavePrompt = true;
    }
  }

  const expectedTotal = Math.max(group.batchTotal || 0, group.files.length);
  const allArrived = group.files.length >= expectedTotal;
  const allTerminal =
    allArrived &&
    group.files.length > 0 &&
    pendingCount === 0 &&
    activeCount === 0 &&
    completedFiles + failedFiles === group.files.length;
  const percent =
    allTerminal && failedFiles === 0
      ? 100
      : totalBytes > 0
        ? Math.min(100, Math.round((transferredBytes / totalBytes) * 100))
        : expectedTotal > 0
          ? Math.round((completedFiles / expectedTotal) * 100)
          : 0;
  const etaSecs = allTerminal ? 0 : calcEtaSecs(totalBytes, transferredBytes, aggregateSpeedBps);

  return {
    pendingCount,
    activeCount,
    completedFiles,
    failedFiles,
    expectedTotal,
    totalBytes,
    transferredBytes,
    percent,
    aggregateSpeedBps,
    etaSecs,
    hasPendingInvite: pendingCount > 0,
    hasManualSavePrompt,
    allTerminal,
    retainedBlobBytes,
  };
}

export function computeTotalRetainedBlobBytes(cards: readonly DirectDropCard[]): number {
  let total = 0;
  for (const card of cards) {
    if (card.kind !== 'incoming') continue;
    for (const file of card.files) {
      if (file.isBlobUrl && file.downloadUrl) {
        total += Math.max(0, file.size);
      }
    }
  }
  return total;
}

export function countActiveOutboundBatches(cards: readonly DirectDropCard[]): number {
  let count = 0;
  for (const card of cards) {
    if (card.kind === 'outbound' && card.status === 'active') {
      count += 1;
    }
  }
  return count;
}

export function pickNextQueuedOutboundBatch(
  cards: readonly DirectDropCard[],
  maxConcurrent: number = MAX_CONCURRENT_OUTBOUND
): OutboundBatchCard | null {
  if (countActiveOutboundBatches(cards) >= maxConcurrent) return null;
  for (const card of cards) {
    if (card.kind === 'outbound' && card.status === 'queued') {
      return card;
    }
  }
  return null;
}

export function createOutboundBatchCard(params: {
  batchId: string;
  peerId: string;
  peerName: string;
  files: ReadonlyArray<{ name: string; size: number; type?: string }>;
  createdAt?: number;
}): OutboundBatchCard {
  const { batchId, peerId, peerName, files, createdAt = Date.now() } = params;
  return {
    kind: 'outbound',
    id: batchId,
    peerId,
    peerName,
    status: 'queued',
    currentIndex: 0,
    createdAt,
    files: files.map((file, index) => ({
      id: `${batchId}_f${index}`,
      sessionId: '',
      pipeId: '',
      filename: file.name || `file-${index + 1}`,
      size: Math.max(0, file.size || 0),
      mime: file.type || 'application/octet-stream',
      status: 'queued',
      transferred: 0,
      speedBps: 0,
      etaSecs: 0,
    })),
  };
}

export function findOutboundFileBySessionId(
  cards: readonly DirectDropCard[],
  sessionId: string
): { batch: OutboundBatchCard; file: OutboundFileItem; fileIndex: number } | null {
  if (!sessionId) return null;
  for (const card of cards) {
    if (card.kind !== 'outbound') continue;
    const idx = card.files.findIndex((f) => f.sessionId === sessionId);
    if (idx !== -1) {
      return { batch: card, file: card.files[idx], fileIndex: idx };
    }
  }
  return null;
}

export function findOutboundFileByPipeId(
  cards: readonly DirectDropCard[],
  pipeId: string
): { batch: OutboundBatchCard; file: OutboundFileItem; fileIndex: number } | null {
  if (!pipeId) return null;
  for (const card of cards) {
    if (card.kind !== 'outbound') continue;
    const idx = card.files.findIndex((f) => f.pipeId === pipeId);
    if (idx !== -1) {
      return { batch: card, file: card.files[idx], fileIndex: idx };
    }
  }
  return null;
}

export function findIncomingFileBySessionId(
  cards: readonly DirectDropCard[],
  sessionId: string
): { group: IncomingGroupCard; file: IncomingFileItem; fileIndex: number } | null {
  if (!sessionId) return null;
  for (const card of cards) {
    if (card.kind !== 'incoming') continue;
    const idx = card.files.findIndex((f) => f.sessionId === sessionId);
    if (idx !== -1) {
      return { group: card, file: card.files[idx], fileIndex: idx };
    }
  }
  return null;
}

export function findIncomingFileByPipeId(
  cards: readonly DirectDropCard[],
  pipeId: string
): { group: IncomingGroupCard; file: IncomingFileItem; fileIndex: number } | null {
  if (!pipeId) return null;
  for (const card of cards) {
    if (card.kind !== 'incoming') continue;
    const idx = card.files.findIndex((f) => f.pipeId === pipeId);
    if (idx !== -1) {
      return { group: card, file: card.files[idx], fileIndex: idx };
    }
  }
  return null;
}

export function getIncomingGroupId(peerId: string, batchId: string, fallbackKey: string): string {
  if (batchId) {
    return `batch:${peerId}:${batchId}`;
  }
  return `session:${fallbackKey}`;
}

export function upsertIncomingInvite(
  cards: readonly DirectDropCard[],
  params: {
    sessionId: string;
    peerId: string;
    peerName: string;
    filename: string;
    size: number;
    mime: string;
    batchId: string;
    batchIndex: number;
    batchTotal: number;
    autoAccept: boolean;
    trusted: boolean;
    createdAt?: number;
  }
): { cards: DirectDropCard[]; groupId: string; fileId: string } {
  const {
    sessionId,
    peerId,
    peerName,
    filename,
    size,
    mime,
    batchId,
    batchIndex,
    batchTotal,
    autoAccept,
    trusted,
    createdAt = Date.now(),
  } = params;

  const existingBySession = findIncomingFileBySessionId(cards, sessionId);
  if (existingBySession) {
    return {
      cards: [...cards],
      groupId: existingBySession.group.id,
      fileId: existingBySession.file.id,
    };
  }

  const groupId = getIncomingGroupId(peerId, batchId, sessionId);
  const newFile: IncomingFileItem = {
    id: sessionId,
    sessionId,
    pipeId: '',
    filename,
    size,
    mime,
    status: autoAccept ? 'negotiating' : 'incoming',
    transferred: 0,
    speedBps: 0,
    etaSecs: 0,
    batchIndex,
    batchTotal,
  };

  const existingGroupIdx = cards.findIndex((c) => c.kind === 'incoming' && c.id === groupId);
  if (existingGroupIdx !== -1) {
    const existingGroup = cards[existingGroupIdx] as IncomingGroupCard;
    const updatedGroup: IncomingGroupCard = {
      ...existingGroup,
      peerName: peerName || existingGroup.peerName,
      batchTotal: Math.max(existingGroup.batchTotal, batchTotal || 0),
      autoAccepted: existingGroup.autoAccepted || trusted,
      files: [...existingGroup.files, newFile],
    };
    const next = [...cards];
    next[existingGroupIdx] = updatedGroup;
    return { cards: next, groupId, fileId: newFile.id };
  }

  const newGroup: IncomingGroupCard = {
    kind: 'incoming',
    id: groupId,
    batchId,
    peerId,
    peerName,
    batchTotal: Math.max(batchTotal || 0, 1),
    autoAccepted: trusted,
    files: [newFile],
    createdAt,
  };
  return { cards: [...cards, newGroup], groupId, fileId: newFile.id };
}

export function upsertIncomingPipeOffer(
  cards: readonly DirectDropCard[],
  params: {
    offer: DirectPipeOffer;
    downloadToken?: string;
    downloadUrl: string;
    autoStart: boolean;
    trusted: boolean;
    createdAt?: number;
  }
): {
  cards: DirectDropCard[];
  groupId: string;
  fileId: string;
  matchedExistingSessionId: string;
  shouldAutoDownload: boolean;
} {
  const { offer, downloadToken, downloadUrl, autoStart, trusted, createdAt = Date.now() } = params;
  const existingByPipe = findIncomingFileByPipeId(cards, offer.pipeId);
  if (existingByPipe) {
    return {
      cards: [...cards],
      groupId: existingByPipe.group.id,
      fileId: existingByPipe.file.id,
      matchedExistingSessionId: existingByPipe.file.sessionId,
      shouldAutoDownload: false,
    };
  }

  // Check if this pipe offer is the Live Relay fallback for an already-accepted invite from this sender.
  for (let i = 0; i < cards.length; i += 1) {
    const card = cards[i];
    if (card.kind !== 'incoming' || card.peerId !== offer.senderId) continue;
    const matchIdx = card.files.findIndex((f) => {
      if (f.pipeId) return false;
      if (f.status !== 'negotiating' && f.status !== 'p2p') return false;
      if (offer.batchId && card.batchId === offer.batchId) {
        if (offer.batchIndex && f.batchIndex === offer.batchIndex) return true;
      }
      return f.filename === offer.filename && f.size === offer.size;
    });
    if (matchIdx !== -1) {
      const targetFile = card.files[matchIdx];
      const updatedFile: IncomingFileItem = {
        ...targetFile,
        pipeId: offer.pipeId,
        status: 'pipe',
        transferred: 0,
        speedBps: 0,
        etaSecs: 0,
        pipeOffer: offer,
        downloadToken,
        downloadUrl,
        autoTriggered: true,
        progressSeen: false,
        needsManualSave: false,
      };
      const updatedFiles = [...card.files];
      updatedFiles[matchIdx] = updatedFile;
      const next = [...cards];
      next[i] = {
        ...card,
        batchTotal: Math.max(card.batchTotal, offer.batchTotal || 0),
        autoAccepted: card.autoAccepted || trusted,
        files: updatedFiles,
      };
      return {
        cards: next,
        groupId: card.id,
        fileId: updatedFile.id,
        matchedExistingSessionId: targetFile.sessionId,
        shouldAutoDownload: true,
      };
    }
  }

  const batchId = offer.batchId || '';
  const groupId = getIncomingGroupId(offer.senderId, batchId, offer.pipeId);
  const newFile: IncomingFileItem = {
    id: offer.pipeId,
    sessionId: offer.pipeId,
    pipeId: offer.pipeId,
    filename: offer.filename,
    size: offer.size,
    mime: offer.contentType || 'application/octet-stream',
    status: autoStart ? 'pipe' : 'incoming',
    transferred: 0,
    speedBps: 0,
    etaSecs: 0,
    batchIndex: offer.batchIndex || 0,
    batchTotal: offer.batchTotal || 0,
    pipeOffer: offer,
    downloadToken,
    downloadUrl,
    autoTriggered: autoStart,
    progressSeen: false,
    needsManualSave: false,
  };

  const existingGroupIdx = cards.findIndex((c) => c.kind === 'incoming' && c.id === groupId);
  if (existingGroupIdx !== -1) {
    const existingGroup = cards[existingGroupIdx] as IncomingGroupCard;
    const updatedGroup: IncomingGroupCard = {
      ...existingGroup,
      peerName: offer.senderName || existingGroup.peerName,
      batchTotal: Math.max(existingGroup.batchTotal, offer.batchTotal || 0),
      autoAccepted: existingGroup.autoAccepted || trusted,
      files: [...existingGroup.files, newFile],
    };
    const next = [...cards];
    next[existingGroupIdx] = updatedGroup;
    return {
      cards: next,
      groupId,
      fileId: newFile.id,
      matchedExistingSessionId: '',
      shouldAutoDownload: autoStart,
    };
  }

  const newGroup: IncomingGroupCard = {
    kind: 'incoming',
    id: groupId,
    batchId,
    peerId: offer.senderId,
    peerName: offer.senderName || 'LAN Device',
    batchTotal: Math.max(offer.batchTotal || 0, 1),
    autoAccepted: trusted,
    files: [newFile],
    createdAt,
  };
  return {
    cards: [...cards, newGroup],
    groupId,
    fileId: newFile.id,
    matchedExistingSessionId: '',
    shouldAutoDownload: autoStart,
  };
}
