import type { ChatMessage } from '../hooks/useWebSocket';
import { sanitizeChatAttachments, type ChatAttachment } from './chatAttachments.ts';
import type { PendingOutboxMessage } from './chatChannels.ts';

export const DEFAULT_OUTBOX_LIMIT_PER_PEER = 50;
export const OUTBOX_ACK_TIMEOUT_MS = 12_000;

export interface OutboxFlushGate {
  isSocketOpen: boolean;
  isOfficeLocked: boolean;
  canChat: boolean;
  isHydrated: boolean;
  hasLiveDevices: boolean;
}

export function hasOutboxContent(
  text: string | undefined,
  attachments?: ChatAttachment[]
): boolean {
  const cleanText = typeof text === 'string' ? text.trim() : '';
  if (cleanText.length > 0) return true;
  return Array.isArray(attachments) && attachments.length > 0;
}

export function normalizeOutboxAttachments(
  attachments: unknown
): ChatAttachment[] | undefined {
  const sanitized = sanitizeChatAttachments(attachments);
  return sanitized.length > 0 ? sanitized : undefined;
}

function sortOutboxByTimestamp(entries: PendingOutboxMessage[]): PendingOutboxMessage[] {
  return [...entries].sort((a, b) => a.timestamp - b.timestamp);
}

function enforcePerPeerLimit(
  entries: PendingOutboxMessage[],
  limitPerPeer: number
): PendingOutboxMessage[] {
  const sorted = sortOutboxByTimestamp(entries);
  const perPeerCounts = new Map<string, number>();
  const capped: PendingOutboxMessage[] = [];
  for (const item of sorted) {
    const count = perPeerCounts.get(item.targetId) || 0;
    if (count >= limitPerPeer) continue;
    perPeerCounts.set(item.targetId, count + 1);
    capped.push(item);
  }
  return capped;
}

export function hydrateOutbox(params: {
  persisted: PendingOutboxMessage[];
  current: PendingOutboxMessage[];
  deliveredIds: ReadonlySet<string>;
  limitPerPeer?: number;
}): PendingOutboxMessage[] {
  const {
    persisted,
    current,
    deliveredIds,
    limitPerPeer = DEFAULT_OUTBOX_LIMIT_PER_PEER,
  } = params;

  const merged = new Map<string, PendingOutboxMessage>();

  for (const item of persisted) {
    if (!item?.id || !item.targetId || deliveredIds.has(item.id)) continue;
    const attachments = normalizeOutboxAttachments(item.attachments);
    const text = typeof item.text === 'string' ? item.text.trim() : '';
    if (!hasOutboxContent(text, attachments)) continue;
    merged.set(item.id, {
      ...item,
      text,
      status: item.status === 'rejected' ? 'rejected' : 'queued',
      ...(attachments ? { attachments } : { attachments: undefined }),
    });
  }

  for (const item of current) {
    if (!item?.id || !item.targetId || deliveredIds.has(item.id)) continue;
    const attachments = normalizeOutboxAttachments(item.attachments);
    const text = typeof item.text === 'string' ? item.text.trim() : '';
    if (!hasOutboxContent(text, attachments)) continue;
    merged.set(item.id, {
      ...item,
      text,
      ...(attachments ? { attachments } : { attachments: undefined }),
    });
  }

  const cleaned = Array.from(merged.values()).map((item) => {
    if (item.attachments === undefined) {
      const { attachments: _unused, ...rest } = item;
      return rest;
    }
    return item;
  });

  return enforcePerPeerLimit(cleaned, limitPerPeer);
}

export interface EnqueueOutboxDraft {
  id: string;
  text: string;
  from: string;
  fromId: string;
  targetId: string;
  targetName?: string;
  timestamp: number;
  attachments?: ChatAttachment[];
}

export type EnqueueOutboxResult =
  | { ok: true; entries: PendingOutboxMessage[]; entry: PendingOutboxMessage }
  | { ok: false; entries: PendingOutboxMessage[]; reason: 'invalid_input' | 'outbox_full' };

export function enqueueOutboxMessage(params: {
  current: PendingOutboxMessage[];
  draft: EnqueueOutboxDraft;
  limitPerPeer?: number;
}): EnqueueOutboxResult {
  const { current, draft, limitPerPeer = DEFAULT_OUTBOX_LIMIT_PER_PEER } = params;
  const cleanId = typeof draft.id === 'string' ? draft.id.trim() : '';
  const cleanTargetId = typeof draft.targetId === 'string' ? draft.targetId.trim() : '';
  const trimmedText = typeof draft.text === 'string' ? draft.text.trim() : '';
  const attachments = normalizeOutboxAttachments(draft.attachments);

  if (!cleanId || !cleanTargetId || !hasOutboxContent(trimmedText, attachments)) {
    return { ok: false, entries: current, reason: 'invalid_input' };
  }

  const peerCount = current.filter((m) => m.targetId === cleanTargetId && m.id !== cleanId).length;
  if (peerCount >= limitPerPeer) {
    return { ok: false, entries: current, reason: 'outbox_full' };
  }

  const cleanTargetName =
    typeof draft.targetName === 'string' && draft.targetName.trim().length > 0
      ? draft.targetName.trim()
      : undefined;

  const entry: PendingOutboxMessage = {
    id: cleanId,
    text: trimmedText,
    from: draft.from,
    fromId: draft.fromId,
    targetId: cleanTargetId,
    ...(cleanTargetName ? { targetName: cleanTargetName } : {}),
    ...(attachments ? { attachments } : {}),
    timestamp: draft.timestamp,
    status: 'queued',
  };

  const nextEntries = sortOutboxByTimestamp([
    ...current.filter((m) => m.id !== cleanId),
    entry,
  ]);
  return { ok: true, entries: nextEntries, entry };
}

export type EditOutboxResult =
  | { ok: true; entries: PendingOutboxMessage[]; entry: PendingOutboxMessage }
  | { ok: false; entries: PendingOutboxMessage[] };

export function editOutboxMessage(params: {
  current: PendingOutboxMessage[];
  id: string;
  text: string;
}): EditOutboxResult {
  const { current, id, text } = params;
  if (!id) return { ok: false, entries: current };

  const existing = current.find((m) => m.id === id);
  if (!existing || existing.status === 'sending') {
    return { ok: false, entries: current };
  }

  const trimmed = typeof text === 'string' ? text.trim() : '';
  const attachments = normalizeOutboxAttachments(existing.attachments);
  if (!hasOutboxContent(trimmed, attachments)) {
    return { ok: false, entries: current };
  }

  const updated: PendingOutboxMessage = {
    ...existing,
    text: trimmed,
    ...(attachments ? { attachments } : {}),
    status: existing.status === 'rejected' ? 'queued' : existing.status,
    errorReason: undefined,
  };
  if (!attachments) {
    delete updated.attachments;
  }

  const entries = current.map((m) => (m.id === id ? updated : m));
  return { ok: true, entries, entry: updated };
}

export function cancelOutboxMessageState(
  current: PendingOutboxMessage[],
  id: string
): PendingOutboxMessage[] {
  if (!id) return current;
  return current.filter((m) => m.id !== id);
}

export function acknowledgeOutboxDelivered(
  current: PendingOutboxMessage[],
  id: string
): { removed: boolean; entries: PendingOutboxMessage[] } {
  if (!id || !current.some((m) => m.id === id)) {
    return { removed: false, entries: current };
  }
  return {
    removed: true,
    entries: current.filter((m) => m.id !== id),
  };
}

export function isFlushGateOpen(gate: OutboxFlushGate): boolean {
  return (
    gate.isSocketOpen &&
    !gate.isOfficeLocked &&
    gate.canChat &&
    gate.isHydrated &&
    gate.hasLiveDevices
  );
}

export function selectFlushableOutboxItems(params: {
  current: PendingOutboxMessage[];
  onlinePeerIds: ReadonlySet<string>;
  newlyOnlinePeerIds: ReadonlySet<string>;
  gate: OutboxFlushGate;
}): { toFlush: PendingOutboxMessage[]; nextEntries: PendingOutboxMessage[] } {
  const { current, onlinePeerIds, newlyOnlinePeerIds, gate } = params;
  if (!isFlushGateOpen(gate) || current.length === 0) {
    return { toFlush: [], nextEntries: current };
  }

  const toFlush = current
    .filter((item) => {
      if (!onlinePeerIds.has(item.targetId)) return false;
      if (item.status === 'queued') return true;
      if (item.status === 'rejected' && newlyOnlinePeerIds.has(item.targetId)) return true;
      return false;
    })
    .sort((a, b) => a.timestamp - b.timestamp);

  if (toFlush.length === 0) {
    return { toFlush: [], nextEntries: current };
  }

  const flushIds = new Set(toFlush.map((item) => item.id));
  const nextEntries = current.map((item) =>
    flushIds.has(item.id)
      ? { ...item, status: 'sending' as const, errorReason: undefined }
      : item
  );
  const sendingItems = nextEntries
    .filter((item) => flushIds.has(item.id))
    .sort((a, b) => a.timestamp - b.timestamp);

  return { toFlush: sendingItems, nextEntries };
}

export type ManualRetryResult =
  | { action: 'noop'; entries: PendingOutboxMessage[] }
  | { action: 'send'; entries: PendingOutboxMessage[]; entry: PendingOutboxMessage }
  | { action: 'queue'; entries: PendingOutboxMessage[]; entry: PendingOutboxMessage };

export function beginManualOutboxRetry(params: {
  current: PendingOutboxMessage[];
  id: string;
  canSendNow: boolean;
}): ManualRetryResult {
  const { current, id, canSendNow } = params;
  const item = current.find((m) => m.id === id);
  if (!item || item.status === 'sending') {
    return { action: 'noop', entries: current };
  }

  if (canSendNow) {
    const sendingEntry: PendingOutboxMessage = {
      ...item,
      status: 'sending',
      errorReason: undefined,
    };
    const entries = current.map((m) => (m.id === id ? sendingEntry : m));
    return { action: 'send', entries, entry: sendingEntry };
  }

  const queuedEntry: PendingOutboxMessage = {
    ...item,
    status: 'queued',
    errorReason: undefined,
  };
  const entries = current.map((m) => (m.id === id ? queuedEntry : m));
  return { action: 'queue', entries, entry: queuedEntry };
}

export function rollbackOutboxSendFailure(
  current: PendingOutboxMessage[],
  id: string,
  errorReason = 'send_failed'
): { entries: PendingOutboxMessage[]; entry: PendingOutboxMessage | null } {
  const existing = current.find((m) => m.id === id);
  if (!existing) {
    return { entries: current, entry: null };
  }

  const reverted: PendingOutboxMessage = {
    ...existing,
    status: 'rejected',
    errorReason,
  };
  const entries = current.map((m) => (m.id === id ? reverted : m));
  return { entries, entry: reverted };
}

export function resetSendingOutboxOnDisconnect(
  current: PendingOutboxMessage[],
  errorReason = 'disconnected'
): { entries: PendingOutboxMessage[]; updatedEntries: PendingOutboxMessage[] } {
  if (!current.some((m) => m.status === 'sending')) {
    return { entries: current, updatedEntries: [] };
  }

  const updatedEntries: PendingOutboxMessage[] = [];
  const entries = current.map((m) => {
    if (m.status !== 'sending') return m;
    const next: PendingOutboxMessage = {
      ...m,
      status: 'rejected',
      errorReason,
    };
    updatedEntries.push(next);
    return next;
  });

  return { entries, updatedEntries };
}

export function timeoutSendingOutboxItem(
  current: PendingOutboxMessage[],
  id: string,
  errorReason = 'ack_timeout'
): { entries: PendingOutboxMessage[]; entry: PendingOutboxMessage | null } {
  const existing = current.find((m) => m.id === id);
  if (!existing || existing.status !== 'sending') {
    return { entries: current, entry: null };
  }

  const timedOut: PendingOutboxMessage = {
    ...existing,
    status: 'rejected',
    errorReason,
  };
  const entries = current.map((m) => (m.id === id ? timedOut : m));
  return { entries, entry: timedOut };
}

export type RejectOutboxResult =
  | { queued: true; entries: PendingOutboxMessage[]; entry: PendingOutboxMessage }
  | {
      queued: false;
      entries: PendingOutboxMessage[];
      reason: 'missing_id' | 'missing_target' | 'empty_content' | 'outbox_full';
    };

export function rejectOutboxMessage(params: {
  current: PendingOutboxMessage[];
  rejectedId: string;
  targetId?: string;
  targetName?: string;
  reason?: string;
  inFlight?: ChatMessage;
  fallbackFrom: string;
  fallbackFromId: string;
  now?: number;
  limitPerPeer?: number;
}): RejectOutboxResult {
  const {
    current,
    rejectedId,
    targetId = '',
    targetName,
    reason = 'peer_offline',
    inFlight,
    fallbackFrom,
    fallbackFromId,
    now = Date.now(),
    limitPerPeer = DEFAULT_OUTBOX_LIMIT_PER_PEER,
  } = params;

  const cleanId = typeof rejectedId === 'string' ? rejectedId.trim() : '';
  if (!cleanId) {
    return { queued: false, entries: current, reason: 'missing_id' };
  }

  const existingOutbox = current.find((m) => m.id === cleanId);
  const resolvedTargetId =
    (typeof targetId === 'string' ? targetId.trim() : '') ||
    existingOutbox?.targetId ||
    (typeof inFlight?.targetId === 'string' ? inFlight.targetId.trim() : '') ||
    '';
  if (!resolvedTargetId) {
    return { queued: false, entries: current, reason: 'missing_target' };
  }

  const resolvedTargetName =
    (typeof targetName === 'string' && targetName.trim()) ||
    existingOutbox?.targetName ||
    (typeof inFlight?.targetName === 'string' && inFlight.targetName.trim()
      ? inFlight.targetName.trim()
      : undefined);

  const resolvedText =
    existingOutbox !== undefined
      ? existingOutbox.text.trim()
      : typeof inFlight?.text === 'string'
        ? inFlight.text.trim()
        : '';

  const resolvedAttachments = normalizeOutboxAttachments(
    existingOutbox?.attachments ?? inFlight?.attachments
  );

  if (!hasOutboxContent(resolvedText, resolvedAttachments)) {
    return { queued: false, entries: current, reason: 'empty_content' };
  }

  const currentPeerCount = current.filter(
    (m) => m.targetId === resolvedTargetId && m.id !== cleanId
  ).length;
  if (currentPeerCount >= limitPerPeer && !existingOutbox) {
    return { queued: false, entries: current, reason: 'outbox_full' };
  }

  const cleanReason =
    typeof reason === 'string' && reason.trim().length > 0
      ? reason.trim()
      : 'peer_offline';

  const rejectedEntry: PendingOutboxMessage = existingOutbox
    ? {
        ...existingOutbox,
        text: resolvedText,
        ...(resolvedTargetName ? { targetName: resolvedTargetName } : {}),
        ...(resolvedAttachments ? { attachments: resolvedAttachments } : {}),
        status: 'rejected',
        errorReason: cleanReason,
      }
    : {
        id: cleanId,
        text: resolvedText,
        from: inFlight?.from || fallbackFrom,
        fromId: inFlight?.fromId || fallbackFromId,
        targetId: resolvedTargetId,
        ...(resolvedTargetName ? { targetName: resolvedTargetName } : {}),
        ...(resolvedAttachments ? { attachments: resolvedAttachments } : {}),
        timestamp: inFlight?.timestamp || now,
        status: 'rejected',
        errorReason: cleanReason,
      };

  if (!resolvedAttachments) {
    delete rejectedEntry.attachments;
  }

  const entries = sortOutboxByTimestamp([
    ...current.filter((m) => m.id !== cleanId),
    rejectedEntry,
  ]);
  return { queued: true, entries, entry: rejectedEntry };
}

export function buildChatPayloadFromOutboxItem(
  item: PendingOutboxMessage,
  fallbackFrom: string,
  fallbackFromId: string
): ChatMessage {
  const attachments = normalizeOutboxAttachments(item.attachments);
  return {
    id: item.id,
    text: item.text,
    from: item.from || fallbackFrom,
    fromId: item.fromId || fallbackFromId,
    targetId: item.targetId,
    ...(item.targetName ? { targetName: item.targetName } : {}),
    ...(attachments ? { attachments } : {}),
    timestamp: item.timestamp,
  };
}
