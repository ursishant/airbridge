import { useCallback, useEffect, useRef, useState } from 'react';
import { getAuthHeaders } from '../utils/device.ts';
import { serverUrl } from '../utils/serverUrl.ts';
import {
  startVisibilityAwarePoll,
  useVisibilityAwarePoll,
  type VisibilityAwarePollController,
  type VisibilityAwarePollDocumentTarget,
  type VisibilityAwarePollTimerHandle,
} from './useVisibilityAwarePoll.ts';

export const DEFAULT_APPROVAL_POLL_INTERVAL_MS = 2000;

export type ApprovalStatusOutcome = 'approved' | 'pending' | 'denied' | 'expired' | 'unknown';
export type ApprovalStatusSource = 'sse' | 'poll';

export interface ApprovalStatusPayload {
  status?: string;
  approved?: boolean;
  pending?: boolean;
  denied?: boolean;
  expired?: boolean;
  deviceId?: string;
  resolvedAt?: number;
}

export interface ApprovalStatusEventSourceLike {
  addEventListener: (type: string, listener: (event: MessageEvent<string>) => void) => void;
  removeEventListener?: (type: string, listener: (event: MessageEvent<string>) => void) => void;
  close: () => void;
  onerror: ((event: Event) => void) | null;
}

export type ApprovalStatusEventSourceFactory = (url: string) => ApprovalStatusEventSourceLike;

export type ApprovalStatusFetchLike = (
  input: string,
  init?: RequestInit
) => Promise<{ ok: boolean; json: () => Promise<unknown> }>;

export interface ApprovalStatusWatchCallbacks {
  onApproved?: () => void;
  onDenied?: () => void;
  onExpired?: () => void;
  onPending?: () => void;
  onFallbackPollStart?: () => void;
}

export interface StartApprovalStatusWatchOptions extends ApprovalStatusWatchCallbacks {
  intervalMs?: number;
  sseUrl?: string;
  pollUrl?: string;
  getHeaders?: () => Record<string, string>;
  createEventSource?: ApprovalStatusEventSourceFactory | null;
  fetchFn?: ApprovalStatusFetchLike;
  documentTarget?: VisibilityAwarePollDocumentTarget | null;
  setTimeoutFn?: (callback: () => void, ms: number) => VisibilityAwarePollTimerHandle;
  clearTimeoutFn?: (id: VisibilityAwarePollTimerHandle) => void;
}

export interface ApprovalStatusWatchController {
  dispose: () => void;
}

export interface UseApprovalStatusWatchOptions extends ApprovalStatusWatchCallbacks {
  enabled: boolean;
  intervalMs?: number;
}

/**
 * Normalizes approval status payloads from both SSE `approval_resolved` events
 * and `GET /api/office/approval-status` JSON poll responses.
 *
 * Note: For `approval_resolved` SSE events, `approved: false` (without
 * `pending: true` or `expired: true`) represents a host denial. For poll
 * responses, `{ approved: false }` without explicit `denied`/`expired`/`status`
 * fields is treated as non-terminal so polling continues safely.
 */
export function parseApprovalStatusOutcome(
  payload: unknown,
  source: ApprovalStatusSource = 'poll'
): ApprovalStatusOutcome {
  if (!payload || typeof payload !== 'object') {
    return 'unknown';
  }

  const record = payload as ApprovalStatusPayload;
  const normalizedStatus =
    typeof record.status === 'string' ? record.status.trim().toLowerCase() : '';

  if (record.approved === true || normalizedStatus === 'approved') {
    return 'approved';
  }
  if (record.expired === true || normalizedStatus === 'expired') {
    return 'expired';
  }
  if (record.denied === true || normalizedStatus === 'denied') {
    return 'denied';
  }
  if (source === 'sse' && record.approved === false && record.pending !== true) {
    return 'denied';
  }
  if (record.pending === true || normalizedStatus === 'pending') {
    return 'pending';
  }

  return 'unknown';
}

function defaultCreateEventSource(url: string): ApprovalStatusEventSourceLike | null {
  if (typeof EventSource !== 'function') {
    return null;
  }
  return new EventSource(url);
}

/**
 * Imperative SSE-first approval watcher with visibility-aware polling fallback.
 * Exported for deterministic unit testing and non-React callers.
 */
export function startApprovalStatusWatch(
  options: StartApprovalStatusWatchOptions
): ApprovalStatusWatchController {
  const {
    intervalMs = DEFAULT_APPROVAL_POLL_INTERVAL_MS,
    sseUrl,
    pollUrl,
    getHeaders = () => getAuthHeaders(),
    createEventSource = defaultCreateEventSource,
    fetchFn = (input, init) => fetch(input, init),
    documentTarget,
    setTimeoutFn,
    clearTimeoutFn,
    onApproved,
    onDenied,
    onExpired,
    onPending,
    onFallbackPollStart,
  } = options;

  const resolvedPollUrl = () => pollUrl ?? serverUrl('/api/office/approval-status');
  const resolvedSseUrl = () => sseUrl ?? serverUrl('/api/office/pairing-events');

  let disposed = false;
  let resolved = false;
  let eventSource: ApprovalStatusEventSourceLike | null = null;
  let pollController: VisibilityAwarePollController | null = null;

  const closeEventSource = () => {
    const active = eventSource;
    eventSource = null;
    if (!active) return;
    active.onerror = null;
    try {
      active.close();
    } catch {
      // Ignore EventSource close errors during teardown
    }
  };

  const stopPoll = () => {
    if (pollController) {
      pollController.dispose();
      pollController = null;
    }
  };

  const handleOutcome = (outcome: ApprovalStatusOutcome): boolean => {
    if (disposed || resolved) return true;

    if (outcome === 'approved') {
      resolved = true;
      closeEventSource();
      stopPoll();
      onApproved?.();
      return true;
    }
    if (outcome === 'denied') {
      resolved = true;
      closeEventSource();
      stopPoll();
      onDenied?.();
      return true;
    }
    if (outcome === 'expired') {
      resolved = true;
      closeEventSource();
      stopPoll();
      onExpired?.();
      return true;
    }
    if (outcome === 'pending') {
      onPending?.();
    }
    return false;
  };

  const startFallbackPoll = () => {
    if (disposed || resolved || pollController) return;
    onFallbackPollStart?.();
    pollController = startVisibilityAwarePoll({
      intervalMs,
      documentTarget,
      setTimeoutFn,
      clearTimeoutFn,
      poll: async (signal: AbortSignal) => {
        if (disposed || resolved || signal.aborted) return true;
        const res = await fetchFn(resolvedPollUrl(), {
          credentials: 'same-origin',
          headers: getHeaders(),
          signal,
        });
        if (!res.ok || disposed || resolved || signal.aborted) {
          return false;
        }
        const data = await res.json().catch(() => null);
        if (disposed || resolved || signal.aborted) {
          return true;
        }
        const outcome = parseApprovalStatusOutcome(data, 'poll');
        return handleOutcome(outcome);
      },
    });
  };

  let createdSource: ApprovalStatusEventSourceLike | null = null;
  if (typeof createEventSource === 'function') {
    try {
      createdSource = createEventSource(resolvedSseUrl());
    } catch {
      createdSource = null;
    }
  }

  if (!createdSource) {
    startFallbackPoll();
  } else {
    eventSource = createdSource;
    const handleApprovalResolved = (event: MessageEvent<string>) => {
      if (disposed || resolved || eventSource !== createdSource) return;
      try {
        const parsed: unknown = JSON.parse(event.data || '{}');
        handleOutcome(parseApprovalStatusOutcome(parsed, 'sse'));
      } catch {
        // Ignore malformed SSE payloads
      }
    };

    createdSource.addEventListener('approval_resolved', handleApprovalResolved);
    createdSource.onerror = () => {
      if (disposed || resolved || eventSource !== createdSource) return;
      createdSource.removeEventListener?.('approval_resolved', handleApprovalResolved);
      closeEventSource();
      startFallbackPoll();
    };
  }

  return {
    dispose: () => {
      if (disposed) return;
      disposed = true;
      closeEventSource();
      stopPoll();
    },
  };
}

/**
 * Watches host approval resolution via SSE (`GET /api/office/pairing-events`)
 * and falls back to visibility-aware polling (`GET /api/office/approval-status`
 * with `x-airbridge-device-id`) when `EventSource` is unavailable or errors.
 */
export function useApprovalStatusWatch({
  enabled,
  intervalMs = DEFAULT_APPROVAL_POLL_INTERVAL_MS,
  onApproved,
  onDenied,
  onExpired,
  onPending,
  onFallbackPollStart,
}: UseApprovalStatusWatchOptions): void {
  const callbacksRef = useRef<ApprovalStatusWatchCallbacks>({
    onApproved,
    onDenied,
    onExpired,
    onPending,
    onFallbackPollStart,
  });

  useEffect(() => {
    callbacksRef.current = {
      onApproved,
      onDenied,
      onExpired,
      onPending,
      onFallbackPollStart,
    };
  }, [onApproved, onDenied, onExpired, onPending, onFallbackPollStart]);

  const resolvedRef = useRef(false);
  const eventSourceRef = useRef<EventSource | null>(null);
  const [sseFailed, setSseFailed] = useState(false);
  const [prevEnabled, setPrevEnabled] = useState(enabled);

  if (prevEnabled !== enabled) {
    setPrevEnabled(enabled);
    if (sseFailed) {
      setSseFailed(false);
    }
  }

  const sseSupported = typeof EventSource === 'function';

  const closeActiveEventSource = useCallback(() => {
    const active = eventSourceRef.current;
    eventSourceRef.current = null;
    if (!active) return;
    active.onerror = null;
    try {
      active.close();
    } catch {
      // Ignore EventSource close errors during teardown
    }
  }, []);

  const dispatchOutcome = useCallback(
    (outcome: ApprovalStatusOutcome): boolean => {
      if (resolvedRef.current) return true;

      if (outcome === 'approved') {
        resolvedRef.current = true;
        closeActiveEventSource();
        callbacksRef.current.onApproved?.();
        return true;
      }
      if (outcome === 'denied') {
        resolvedRef.current = true;
        closeActiveEventSource();
        callbacksRef.current.onDenied?.();
        return true;
      }
      if (outcome === 'expired') {
        resolvedRef.current = true;
        closeActiveEventSource();
        callbacksRef.current.onExpired?.();
        return true;
      }
      if (outcome === 'pending') {
        callbacksRef.current.onPending?.();
      }
      return false;
    },
    [closeActiveEventSource]
  );

  // SSE subscription effect
  useEffect(() => {
    if (!enabled) {
      resolvedRef.current = false;
      closeActiveEventSource();
      return;
    }

    resolvedRef.current = false;

    if (!sseSupported) {
      callbacksRef.current.onFallbackPollStart?.();
      return;
    }

    let cancelled = false;
    let es: EventSource | null = null;

    try {
      es = new EventSource(serverUrl('/api/office/pairing-events'));
      eventSourceRef.current = es;
    } catch {
      callbacksRef.current.onFallbackPollStart?.();
      queueMicrotask(() => {
        if (!cancelled) {
          setSseFailed(true);
        }
      });
      return () => {
        cancelled = true;
      };
    }

    const handleApprovalResolved = (event: Event) => {
      if (cancelled || resolvedRef.current || eventSourceRef.current !== es) return;
      const messageEvent = event as MessageEvent<string>;
      try {
        const parsed: unknown = JSON.parse(messageEvent.data || '{}');
        dispatchOutcome(parseApprovalStatusOutcome(parsed, 'sse'));
      } catch {
        // Ignore malformed SSE payloads
      }
    };

    es.addEventListener('approval_resolved', handleApprovalResolved);
    es.onerror = () => {
      if (cancelled || resolvedRef.current || eventSourceRef.current !== es) return;
      es.removeEventListener('approval_resolved', handleApprovalResolved);
      closeActiveEventSource();
      callbacksRef.current.onFallbackPollStart?.();
      setSseFailed(true);
    };

    return () => {
      cancelled = true;
      if (es) {
        es.removeEventListener('approval_resolved', handleApprovalResolved);
      }
      closeActiveEventSource();
    };
  }, [closeActiveEventSource, dispatchOutcome, enabled, sseSupported]);

  // Fallback visibility-aware polling when SSE is unavailable or errors
  const pollApprovalStatus = useCallback(
    async (signal: AbortSignal) => {
      if (resolvedRef.current || signal.aborted) return true;

      const res = await fetch(serverUrl('/api/office/approval-status'), {
        credentials: 'same-origin',
        headers: getAuthHeaders(),
        signal,
      });

      if (!res.ok || resolvedRef.current || signal.aborted) {
        return false;
      }

      const data: unknown = await res.json().catch(() => null);
      if (resolvedRef.current || signal.aborted) {
        return true;
      }

      return dispatchOutcome(parseApprovalStatusOutcome(data, 'poll'));
    },
    [dispatchOutcome]
  );

  useVisibilityAwarePoll({
    enabled: enabled && (!sseSupported || sseFailed),
    intervalMs,
    poll: pollApprovalStatus,
  });
}
