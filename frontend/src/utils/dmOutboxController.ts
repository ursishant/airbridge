import type { ChatMessage, ConnectedDevice } from '../hooks/useWebSocket';
import { sanitizeChatAttachments } from './chatAttachments.ts';
import type { PendingOutboxMessage } from './chatChannels';
import { OUTBOX_LIMIT_PER_PEER } from './historyStore.ts';

export const DEFAULT_OUTBOX_ACK_TIMEOUT_MS = 10_000;

export interface OutboxPersistence {
  put: (message: PendingOutboxMessage) => Promise<void> | void;
  delete: (id: string) => Promise<void> | void;
}

export interface OutboxTransport {
  isOpen: () => boolean;
  send: (payload: ChatMessage) => void;
}

export interface OutboxEnvironment {
  isConnected: boolean;
  hasLiveDevices: boolean;
  isOfficeLocked: boolean;
  isHost: boolean;
  allowChat: boolean;
  myDeviceId: string;
  deviceName: string;
  devices: ConnectedDevice[];
}

export interface EnqueueOutboxParams {
  text: string;
  targetId: string;
  targetName?: string | null;
  id?: string;
  timestamp?: number;
}

export type EnqueueOutboxResult =
  | { ok: true; entry: PendingOutboxMessage }
  | { ok: false; reason: 'invalid' | 'chat_disabled' | 'limit_reached' };

export interface RetryOutboxResult {
  ok: boolean;
  reason?: 'not_found' | 'chat_disabled';
}

export interface HandleRejectedParams {
  id: string;
  targetId?: string;
  targetName?: string;
  reason?: string;
}

export interface HandleRejectedResult {
  rejected: boolean;
  reason?: 'limit_reached';
}

export interface DmOutboxControllerOptions {
  persistence: OutboxPersistence;
  ackTimeoutMs?: number;
  now?: () => number;
  createId?: () => string;
  setTimer?: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
}

export interface DmOutboxController {
  getMessages: () => PendingOutboxMessage[];
  isHydrated: () => boolean;
  getInFlightCount: () => number;
  subscribe: (listener: (messages: PendingOutboxMessage[]) => void) => () => void;
  setTransport: (transport: OutboxTransport | null) => void;
  updateEnvironment: (patch: Partial<OutboxEnvironment>) => void;
  hydrate: (persistedOutbox: PendingOutboxMessage[], deliveredIds: ReadonlySet<string>) => void;
  enqueue: (params: EnqueueOutboxParams) => EnqueueOutboxResult;
  update: (id: string, text: string) => boolean;
  cancel: (id: string) => void;
  cancelForChannel: (targetId: string) => number;
  retry: (id: string) => RetryOutboxResult;
  trackDirectDmSend: (payload: ChatMessage) => void;
  untrackDirectDmSend: (id: string) => void;
  handleMessageAck: (incomingId: string) => void;
  handleMessageRejected: (params: HandleRejectedParams) => HandleRejectedResult;
  handleDisconnect: () => void;
  dispose: () => void;
}

const DEFAULT_ENVIRONMENT: OutboxEnvironment = {
  isConnected: false,
  hasLiveDevices: false,
  isOfficeLocked: false,
  isHost: false,
  allowChat: true,
  myDeviceId: '',
  deviceName: '',
  devices: [],
};

function defaultCreateId(now: () => number): string {
  return 'msg_' + now() + '_' + Math.random().toString(36).substring(2, 6);
}

export function createDmOutboxController(options: DmOutboxControllerOptions): DmOutboxController {
  const persistence = options.persistence;
  const ackTimeoutMs = options.ackTimeoutMs ?? DEFAULT_OUTBOX_ACK_TIMEOUT_MS;
  const now = options.now ?? (() => Date.now());
  const createId = options.createId ?? (() => defaultCreateId(now));
  const setTimer = options.setTimer ?? ((cb, ms) => setTimeout(cb, ms));
  const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle));

  let messages: PendingOutboxMessage[] = [];
  let hydrated = false;
  let transport: OutboxTransport | null = null;
  let env: OutboxEnvironment = { ...DEFAULT_ENVIRONMENT };

  const listeners = new Set<(next: PendingOutboxMessage[]) => void>();
  const inFlightDm = new Map<string, ChatMessage>();
  const ackTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const prevOnlinePeerIds = new Set<string>();
  const suppressedAutoFlushIds = new Set<string>();

  const notify = () => {
    for (const listener of listeners) {
      listener(messages);
    }
  };

  const setMessages = (next: PendingOutboxMessage[]) => {
    messages = next;
    notify();
  };

  const clearAckTimer = (id: string) => {
    const handle = ackTimers.get(id);
    if (handle !== undefined) {
      clearTimer(handle);
      ackTimers.delete(id);
    }
  };

  const clearAllAckTimers = () => {
    for (const handle of ackTimers.values()) {
      clearTimer(handle);
    }
    ackTimers.clear();
  };

  const getOnlinePeerIds = (): Set<string> => {
    const onlineIds = new Set<string>();
    if (!env.hasLiveDevices) return onlineIds;
    for (const dev of env.devices) {
      if (dev?.id && dev.id !== env.myDeviceId) {
        onlineIds.add(dev.id);
      }
    }
    return onlineIds;
  };

  const canChat = (): boolean => env.isHost || env.allowChat;

  const canTransmit = (): boolean =>
    env.isConnected &&
    env.hasLiveDevices &&
    !env.isOfficeLocked &&
    canChat() &&
    Boolean(transport?.isOpen());

  const revertSendingItemToQueued = (id: string, suppressAutoFlush: boolean) => {
    clearAckTimer(id);
    inFlightDm.delete(id);
    if (suppressAutoFlush) {
      suppressedAutoFlushIds.add(id);
    }

    const existing = messages.find((m) => m.id === id);
    if (!existing || existing.status !== 'sending') return;

    const reverted: PendingOutboxMessage = {
      ...existing,
      status: 'queued',
      errorReason: undefined,
    };
    setMessages(messages.map((m) => (m.id === id ? reverted : m)));
    void persistence.put(reverted);
  };

  const dispatchItems = (items: PendingOutboxMessage[]): boolean => {
    if (items.length === 0 || !transport || !transport.isOpen()) {
      return false;
    }

    const eligibleToSend = items.filter((item) => {
      const current = messages.find((m) => m.id === item.id);
      if (!current) return false;
      if (current.status === 'sending' || ackTimers.has(current.id)) return false;
      return true;
    });

    if (eligibleToSend.length === 0) {
      return false;
    }

    const sendIds = new Set(eligibleToSend.map((item) => item.id));
    setMessages(
      messages.map((item) =>
        sendIds.has(item.id)
          ? { ...item, status: 'sending' as const, errorReason: undefined }
          : item
      )
    );

    let anyDispatched = false;
    for (const item of eligibleToSend) {
      const payload: ChatMessage = {
        id: item.id,
        text: item.text,
        from: item.from || env.deviceName,
        fromId: item.fromId || env.myDeviceId,
        targetId: item.targetId,
        ...(item.targetName ? { targetName: item.targetName } : {}),
        ...(item.attachments && item.attachments.length > 0 ? { attachments: item.attachments } : {}),
        timestamp: item.timestamp,
      };

      inFlightDm.set(item.id, payload);
      if (ackTimeoutMs > 0) {
        const timerHandle = setTimer(() => {
          ackTimers.delete(item.id);
          revertSendingItemToQueued(item.id, true);
        }, ackTimeoutMs);
        ackTimers.set(item.id, timerHandle);
      }

      try {
        transport.send(payload);
        anyDispatched = true;
      } catch {
        revertSendingItemToQueued(item.id, true);
      }
    }

    return anyDispatched;
  };

  const flushEligible = () => {
    if (!hydrated || !canTransmit()) {
      return;
    }

    const onlineIds = getOnlinePeerIds();
    const newlyOnlineIds = new Set<string>();
    for (const id of onlineIds) {
      if (!prevOnlinePeerIds.has(id)) {
        newlyOnlineIds.add(id);
      }
    }
    prevOnlinePeerIds.clear();
    for (const id of onlineIds) {
      prevOnlinePeerIds.add(id);
    }

    if (newlyOnlineIds.size > 0) {
      for (const item of messages) {
        if (newlyOnlineIds.has(item.targetId)) {
          suppressedAutoFlushIds.delete(item.id);
        }
      }
    }

    if (onlineIds.size === 0 || messages.length === 0) {
      return;
    }

    const toFlush = messages
      .filter((item) => {
        if (!onlineIds.has(item.targetId)) return false;
        if (suppressedAutoFlushIds.has(item.id)) return false;
        if (item.status === 'queued') return true;
        if (item.status === 'rejected' && newlyOnlineIds.has(item.targetId)) return true;
        return false;
      })
      .sort((a, b) => a.timestamp - b.timestamp);

    if (toFlush.length > 0) {
      dispatchItems(toFlush);
    }
  };

  const handleDisconnect = () => {
    prevOnlinePeerIds.clear();
    suppressedAutoFlushIds.clear();
    clearAllAckTimers();

    const outboxIds = new Set(messages.map((m) => m.id));
    for (const id of outboxIds) {
      inFlightDm.delete(id);
    }

    if (messages.some((m) => m.status === 'sending')) {
      setMessages(
        messages.map((m) => (m.status === 'sending' ? { ...m, status: 'queued' as const } : m))
      );
    }
  };

  return {
    getMessages: () => messages,
    isHydrated: () => hydrated,
    getInFlightCount: () => inFlightDm.size,

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    setTransport(nextTransport) {
      transport = nextTransport;
      flushEligible();
    },

    updateEnvironment(patch) {
      const prevEnv = env;
      env = { ...env, ...patch };

      if (prevEnv.isConnected && !env.isConnected) {
        handleDisconnect();
        return;
      }

      const unlocked = prevEnv.isOfficeLocked && !env.isOfficeLocked;
      const chatRestored = (!prevEnv.isHost && !prevEnv.allowChat) && (env.isHost || env.allowChat);
      const reconnected = !prevEnv.isConnected && env.isConnected;
      if (unlocked || chatRestored || reconnected) {
        suppressedAutoFlushIds.clear();
      }

      flushEligible();
    },

    hydrate(persistedOutbox, deliveredIds) {
      const map = new Map<string, PendingOutboxMessage>();
      for (const item of persistedOutbox) {
        if (!deliveredIds.has(item.id)) {
          map.set(item.id, item);
        }
      }
      for (const item of messages) {
        if (!deliveredIds.has(item.id)) {
          map.set(item.id, item);
        }
      }
      const merged = Array.from(map.values()).sort((a, b) => a.timestamp - b.timestamp);
      hydrated = true;
      setMessages(merged);
      flushEligible();
    },

    enqueue(params) {
      const trimmed = params.text.trim();
      const cleanTargetId = typeof params.targetId === 'string' ? params.targetId.trim() : '';
      if (!trimmed || !cleanTargetId) {
        return { ok: false, reason: 'invalid' };
      }
      if (!canChat()) {
        return { ok: false, reason: 'chat_disabled' };
      }

      const peerCount = messages.filter((m) => m.targetId === cleanTargetId).length;
      if (peerCount >= OUTBOX_LIMIT_PER_PEER) {
        return { ok: false, reason: 'limit_reached' };
      }

      const cleanTargetName =
        typeof params.targetName === 'string' && params.targetName.trim().length > 0
          ? params.targetName.trim()
          : undefined;

      const entry: PendingOutboxMessage = {
        id: params.id || createId(),
        text: trimmed,
        from: env.deviceName,
        fromId: env.myDeviceId,
        targetId: cleanTargetId,
        ...(cleanTargetName ? { targetName: cleanTargetName } : {}),
        timestamp: params.timestamp ?? now(),
        status: 'queued',
      };

      const nextOutbox = [...messages, entry].sort((a, b) => a.timestamp - b.timestamp);
      setMessages(nextOutbox);
      void persistence.put(entry);
      flushEligible();
      return { ok: true, entry };
    },

    update(id, text) {
      if (!id) return false;
      const existing = messages.find((m) => m.id === id);
      if (!existing || existing.status === 'sending') return false;
      const trimmed = text.trim();
      const hasAttachments = Boolean(existing.attachments && existing.attachments.length > 0);
      if (!trimmed && !hasAttachments) return false;

      const updated: PendingOutboxMessage = {
        ...existing,
        text: trimmed,
        status: 'queued',
        errorReason: undefined,
      };
      suppressedAutoFlushIds.delete(id);
      setMessages(messages.map((m) => (m.id === id ? updated : m)));
      void persistence.put(updated);
      flushEligible();
      return true;
    },

    cancel(id) {
      if (!id) return;
      clearAckTimer(id);
      inFlightDm.delete(id);
      suppressedAutoFlushIds.delete(id);
      const nextOutbox = messages.filter((m) => m.id !== id);
      if (nextOutbox.length !== messages.length) {
        setMessages(nextOutbox);
      }
      void persistence.delete(id);
    },

    cancelForChannel(targetId) {
      const cleanTargetId = typeof targetId === 'string' ? targetId.trim() : '';
      if (!cleanTargetId) return 0;

      const toCancel = messages.filter((m) => m.targetId === cleanTargetId);
      if (toCancel.length === 0) return 0;

      const cancelIds = new Set<string>();
      for (const item of toCancel) {
        cancelIds.add(item.id);
        clearAckTimer(item.id);
        inFlightDm.delete(item.id);
        suppressedAutoFlushIds.delete(item.id);
      }

      setMessages(messages.filter((m) => !cancelIds.has(m.id)));
      for (const id of cancelIds) {
        void persistence.delete(id);
      }
      return toCancel.length;
    },

    retry(id) {
      const item = messages.find((m) => m.id === id);
      if (!item) return { ok: false, reason: 'not_found' };
      if (!canChat()) {
        return { ok: false, reason: 'chat_disabled' };
      }

      suppressedAutoFlushIds.delete(id);

      if (item.status === 'sending') {
        return { ok: true };
      }

      const onlineIds = getOnlinePeerIds();
      if (onlineIds.has(item.targetId) && canTransmit()) {
        dispatchItems([item]);
        return { ok: true };
      }

      const queuedEntry: PendingOutboxMessage = {
        ...item,
        status: 'queued',
        errorReason: undefined,
      };
      setMessages(messages.map((m) => (m.id === id ? queuedEntry : m)));
      void persistence.put(queuedEntry);
      return { ok: true };
    },

    trackDirectDmSend(payload) {
      inFlightDm.set(payload.id, payload);
    },

    untrackDirectDmSend(id) {
      inFlightDm.delete(id);
    },

    handleMessageAck(incomingId) {
      clearAckTimer(incomingId);
      inFlightDm.delete(incomingId);
      suppressedAutoFlushIds.delete(incomingId);
      if (messages.some((m) => m.id === incomingId)) {
        setMessages(messages.filter((m) => m.id !== incomingId));
        void persistence.delete(incomingId);
      }
    },

    handleMessageRejected(params) {
      const rejectedId = typeof params.id === 'string' ? params.id.trim() : '';
      if (!rejectedId) return { rejected: false };

      clearAckTimer(rejectedId);
      suppressedAutoFlushIds.delete(rejectedId);
      const inFlight = inFlightDm.get(rejectedId);
      inFlightDm.delete(rejectedId);

      const existingOutbox = messages.find((m) => m.id === rejectedId);
      const targetId = typeof params.targetId === 'string' ? params.targetId.trim() : '';
      const resolvedTargetId = targetId || existingOutbox?.targetId || inFlight?.targetId || '';
      if (!resolvedTargetId) return { rejected: false };

      const reason =
        typeof params.reason === 'string' && params.reason.trim()
          ? params.reason.trim()
          : 'peer_offline';
      const resolvedTargetName =
        (typeof params.targetName === 'string' && params.targetName.trim()) ||
        existingOutbox?.targetName ||
        (typeof inFlight?.targetName === 'string' ? inFlight.targetName : undefined);

      const resolvedAttachments = sanitizeChatAttachments(
        existingOutbox?.attachments ?? inFlight?.attachments
      );

      const rejectedEntry: PendingOutboxMessage = existingOutbox
        ? {
            ...existingOutbox,
            ...(resolvedTargetName ? { targetName: resolvedTargetName } : {}),
            ...(resolvedAttachments.length > 0 ? { attachments: resolvedAttachments } : {}),
            status: 'rejected',
            errorReason: reason,
          }
        : {
            id: rejectedId,
            text: inFlight?.text || '',
            from: inFlight?.from || env.deviceName,
            fromId: inFlight?.fromId || env.myDeviceId,
            targetId: resolvedTargetId,
            ...(resolvedTargetName ? { targetName: resolvedTargetName } : {}),
            ...(resolvedAttachments.length > 0 ? { attachments: resolvedAttachments } : {}),
            timestamp: inFlight?.timestamp || now(),
            status: 'rejected',
            errorReason: reason,
          };

      if (!rejectedEntry.text && !rejectedEntry.attachments?.length) return { rejected: false };

      const currentPeerCount = messages.filter(
        (m) => m.targetId === resolvedTargetId && m.id !== rejectedId
      ).length;
      if (currentPeerCount >= OUTBOX_LIMIT_PER_PEER && !existingOutbox) {
        return { rejected: false, reason: 'limit_reached' };
      }

      const nextOutbox = [
        ...messages.filter((m) => m.id !== rejectedId),
        rejectedEntry,
      ].sort((a, b) => a.timestamp - b.timestamp);
      setMessages(nextOutbox);
      void persistence.put(rejectedEntry);
      return { rejected: true };
    },

    handleDisconnect,

    dispose() {
      clearAllAckTimers();
    },
  };
}
