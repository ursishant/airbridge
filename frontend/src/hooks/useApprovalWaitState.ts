import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import { serverUrl } from '../utils/serverUrl.ts';
import { useVisibilityAwarePoll } from './useVisibilityAwarePoll.ts';

export type ApprovalWaitStatus = 'idle' | 'waiting' | 'approved' | 'denied' | 'expired';
export type ApprovalResolutionStatus = 'approved' | 'denied' | 'expired';

export interface ApprovalStatusPayload {
  status?: 'approved' | 'pending' | 'denied' | 'expired';
  approved?: boolean;
  pending?: boolean;
  denied?: boolean;
  expired?: boolean;
  expiresAt?: number;
  expiresInMs?: number;
  resolvedAt?: number;
  deviceId?: string;
}

export interface ApprovalWsEvent {
  status: ApprovalResolutionStatus;
  deviceId?: string;
  resolvedAt?: number;
  seq: number;
}

export interface ApprovalWaitTiming {
  expiresAt?: number | null;
  expiresInMs?: number | null;
  receivedAt?: number;
  serverNow?: number | null;
}

export interface ApprovalWaitMachineState {
  status: ApprovalWaitStatus;
  deadlineMs: number | null;
  remainingMs: number | null;
  isReconciling: boolean;
  generation: number;
}

export type ApprovalWaitAction =
  | { type: 'START_WAITING'; timing?: ApprovalWaitTiming; now?: number }
  | { type: 'SYNC_EXPIRY'; timing?: ApprovalWaitTiming; now?: number }
  | { type: 'TICK'; now: number }
  | { type: 'SET_RECONCILING'; value: boolean }
  | { type: 'RESOLVE'; resolution: ApprovalResolutionStatus }
  | { type: 'RESET' };

export const INITIAL_APPROVAL_WAIT_STATE: ApprovalWaitMachineState = {
  status: 'idle',
  deadlineMs: null,
  remainingMs: null,
  isReconciling: false,
  generation: 0,
};

/**
 * Computes a client-local deadline timestamp from server expiry metadata.
 * Prefers relative `expiresInMs` anchored to `receivedAt` so minor clock skew
 * between host and guest devices never triggers premature client-side expiry.
 */
export function computeClientDeadlineMs(timing?: ApprovalWaitTiming | null): number | null {
  if (!timing) return null;
  const receivedAt =
    typeof timing.receivedAt === 'number' && Number.isFinite(timing.receivedAt)
      ? timing.receivedAt
      : Date.now();

  if (typeof timing.expiresInMs === 'number' && Number.isFinite(timing.expiresInMs)) {
    return receivedAt + Math.max(0, timing.expiresInMs);
  }
  if (typeof timing.expiresAt === 'number' && Number.isFinite(timing.expiresAt)) {
    if (typeof timing.serverNow === 'number' && Number.isFinite(timing.serverNow)) {
      return receivedAt + Math.max(0, timing.expiresAt - timing.serverNow);
    }
    return timing.expiresAt;
  }
  return null;
}

export function formatApprovalCountdown(remainingMs: number | null): string | null {
  if (remainingMs === null || !Number.isFinite(remainingMs)) {
    return null;
  }
  const totalSeconds = Math.ceil(Math.max(0, remainingMs) / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

export function classifyApprovalResolution(
  payload: ApprovalStatusPayload | null | undefined,
  options?: { fromSse?: boolean }
): ApprovalResolutionStatus | 'pending' | null {
  if (!payload || typeof payload !== 'object') return null;
  if (payload.approved === true || payload.status === 'approved') {
    return 'approved';
  }
  if (payload.expired === true || payload.status === 'expired') {
    return 'expired';
  }
  if (
    payload.denied === true ||
    payload.status === 'denied' ||
    (options?.fromSse &&
      payload.approved === false &&
      !payload.pending &&
      payload.status !== 'pending')
  ) {
    return 'denied';
  }
  if (payload.pending === true || payload.status === 'pending') {
    return 'pending';
  }
  return null;
}

export function approvalWaitReducer(
  state: ApprovalWaitMachineState,
  action: ApprovalWaitAction
): ApprovalWaitMachineState {
  switch (action.type) {
    case 'START_WAITING': {
      const now = typeof action.now === 'number' ? action.now : Date.now();
      const deadlineMs = computeClientDeadlineMs(
        action.timing ? { ...action.timing, receivedAt: action.timing.receivedAt ?? now } : null
      );
      return {
        status: 'waiting',
        deadlineMs,
        remainingMs: deadlineMs !== null ? Math.max(0, deadlineMs - now) : null,
        isReconciling: false,
        generation: state.generation + 1,
      };
    }

    case 'SYNC_EXPIRY': {
      if (state.status !== 'waiting') return state;
      const now = typeof action.now === 'number' ? action.now : Date.now();
      const deadlineMs = computeClientDeadlineMs(
        action.timing ? { ...action.timing, receivedAt: action.timing.receivedAt ?? now } : null
      );
      if (deadlineMs === null) {
        return { ...state, isReconciling: false };
      }
      return {
        ...state,
        deadlineMs,
        remainingMs: Math.max(0, deadlineMs - now),
        isReconciling: false,
      };
    }

    case 'TICK': {
      if (state.status !== 'waiting' || state.deadlineMs === null) return state;
      const nextRemaining = Math.max(0, state.deadlineMs - action.now);
      if (
        state.remainingMs !== null &&
        Math.ceil(state.remainingMs / 1000) === Math.ceil(nextRemaining / 1000) &&
        (nextRemaining > 0) === (state.remainingMs > 0)
      ) {
        return state;
      }
      return {
        ...state,
        remainingMs: nextRemaining,
      };
    }

    case 'SET_RECONCILING': {
      if (state.status !== 'waiting' || state.isReconciling === action.value) return state;
      return {
        ...state,
        isReconciling: action.value,
      };
    }

    case 'RESOLVE': {
      if (state.status !== 'waiting') return state;
      return {
        status: action.resolution,
        deadlineMs: null,
        remainingMs: action.resolution === 'expired' ? 0 : null,
        isReconciling: false,
        generation: state.generation,
      };
    }

    case 'RESET': {
      if (
        state.status === 'idle' &&
        state.deadlineMs === null &&
        state.remainingMs === null &&
        !state.isReconciling
      ) {
        return state;
      }
      return {
        ...INITIAL_APPROVAL_WAIT_STATE,
        generation: state.generation + 1,
      };
    }

    default:
      return state;
  }
}

export interface UseApprovalWaitStateOptions {
  transport: 'sse' | 'websocket';
  isConnected?: boolean;
  wsEvent?: ApprovalWsEvent | null;
  externalPending?: boolean;
  externalDisabled?: boolean;
  externalTiming?: ApprovalWaitTiming | null;
  initialStatus?: ApprovalWaitStatus;
  initialTiming?: ApprovalWaitTiming | null;
  pollIntervalMs?: number;
  getHeaders?: () => Record<string, string>;
  onApproved?: () => void;
  onDenied?: () => void;
  onExpired?: () => void;
}

export interface UseApprovalWaitStateResult {
  status: ApprovalWaitStatus;
  isWaiting: boolean;
  isReconciling: boolean;
  deadlineMs: number | null;
  remainingMs: number | null;
  formattedCountdown: string | null;
  startWaiting: (timing?: ApprovalWaitTiming | null) => void;
  reset: () => void;
  reconcileNow: () => Promise<boolean>;
}

const DEFAULT_POLL_INTERVAL_MS = 2000;

export function useApprovalWaitState(
  options: UseApprovalWaitStateOptions
): UseApprovalWaitStateResult {
  const {
    transport,
    isConnected = true,
    wsEvent = null,
    externalPending = false,
    externalDisabled = false,
    externalTiming = null,
    initialStatus = 'idle',
    initialTiming = null,
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    getHeaders,
    onApproved,
    onDenied,
    onExpired,
  } = options;

  const [state, dispatch] = useReducer(approvalWaitReducer, undefined, () => {
    const startAsWaiting = !externalDisabled && (initialStatus === 'waiting' || externalPending);
    if (startAsWaiting) {
      return approvalWaitReducer(INITIAL_APPROVAL_WAIT_STATE, {
        type: 'START_WAITING',
        timing: (initialTiming ?? externalTiming) ?? undefined,
      });
    }
    return {
      ...INITIAL_APPROVAL_WAIT_STATE,
      status: externalDisabled ? 'idle' : initialStatus,
      remainingMs: !externalDisabled && initialStatus === 'expired' ? 0 : null,
    };
  });

  const [sseFallbackGeneration, setSseFallbackGeneration] = useState<number | null>(null);
  const sseFallbackActive = sseFallbackGeneration === state.generation;
  const [lastProcessedWsSeq, setLastProcessedWsSeq] = useState(() => wsEvent?.seq ?? 0);
  const [prevExternalSync, setPrevExternalSync] = useState({
    externalPending,
    externalDisabled,
  });

  if (
    prevExternalSync.externalPending !== externalPending ||
    prevExternalSync.externalDisabled !== externalDisabled
  ) {
    setPrevExternalSync({ externalPending, externalDisabled });
    if (externalDisabled) {
      dispatch({ type: 'RESET' });
    } else if (externalPending && !prevExternalSync.externalPending && state.status !== 'waiting') {
      dispatch({
        type: 'START_WAITING',
        timing: externalTiming ?? undefined,
      });
    }
  }

  if (transport === 'websocket' && wsEvent && wsEvent.seq > lastProcessedWsSeq) {
    setLastProcessedWsSeq(wsEvent.seq);
    if (state.status === 'waiting') {
      dispatch({ type: 'RESOLVE', resolution: wsEvent.status });
    }
  }

  const generationRef = useRef(state.generation);
  const statusRef = useRef<ApprovalWaitStatus>(state.status);
  const prevStatusRef = useRef<ApprovalWaitStatus>(state.status);
  const getHeadersRef = useRef(getHeaders);
  const onApprovedRef = useRef(onApproved);
  const onDeniedRef = useRef(onDenied);
  const onExpiredRef = useRef(onExpired);

  useEffect(() => {
    generationRef.current = state.generation;
    statusRef.current = state.status;
    getHeadersRef.current = getHeaders;
    onApprovedRef.current = onApproved;
    onDeniedRef.current = onDenied;
    onExpiredRef.current = onExpired;
  }, [state.generation, state.status, getHeaders, onApproved, onDenied, onExpired]);

  useEffect(() => {
    const prev = prevStatusRef.current;
    prevStatusRef.current = state.status;
    if (prev === 'waiting' && state.status !== 'waiting') {
      if (state.status === 'approved') {
        onApprovedRef.current?.();
      } else if (state.status === 'denied') {
        onDeniedRef.current?.();
      } else if (state.status === 'expired') {
        onExpiredRef.current?.();
      }
    }
  }, [state.status]);

  const startWaiting = useCallback((timing?: ApprovalWaitTiming | null) => {
    dispatch({
      type: 'START_WAITING',
      timing: timing ?? undefined,
      now: Date.now(),
    });
  }, []);

  const reset = useCallback(() => {
    dispatch({ type: 'RESET' });
  }, []);

  const reconcileStatusOnce = useCallback(async (signal?: AbortSignal): Promise<boolean> => {
    if (statusRef.current !== 'waiting') return true;
    const activeGen = generationRef.current;
    const headers = getHeadersRef.current ? getHeadersRef.current() : {};

    try {
      const res = await fetch(serverUrl('/api/office/approval-status'), {
        credentials: 'same-origin',
        headers,
        signal,
      });
      if (!res.ok) return false;
      const data = (await res.json()) as ApprovalStatusPayload;
      if (signal?.aborted || activeGen !== generationRef.current || statusRef.current !== 'waiting') {
        return true;
      }

      const resolution = classifyApprovalResolution(data, { fromSse: false });
      if (resolution === 'approved' || resolution === 'denied' || resolution === 'expired') {
        dispatch({ type: 'RESOLVE', resolution });
        return true;
      }
      if (resolution === 'pending') {
        dispatch({
          type: 'SYNC_EXPIRY',
          timing: {
            expiresAt: data.expiresAt,
            expiresInMs: data.expiresInMs,
            receivedAt: Date.now(),
          },
          now: Date.now(),
        });
      }
    } catch {
      // Transient fetch error or abort; keep waiting until next check/event
    }
    return false;
  }, []);

  // SSE transport subscription (JoinRoomPage)
  useEffect(() => {
    if (transport !== 'sse' || state.status !== 'waiting' || sseFallbackActive) {
      return;
    }

    const activeGen = state.generation;
    let disposed = false;
    let es: EventSource | null = null;
    const controller = new AbortController();

    const activateFallback = () => {
      if (disposed || activeGen !== generationRef.current) return;
      if (es) {
        try {
          es.close();
        } catch {}
        es = null;
      }
      setSseFallbackGeneration(activeGen);
      void reconcileStatusOnce(controller.signal);
    };

    if (typeof EventSource !== 'function') {
      queueMicrotask(activateFallback);
      return () => {
        disposed = true;
        controller.abort();
      };
    }

    try {
      es = new EventSource(serverUrl('/api/office/pairing-events'));
      es.addEventListener('approval_resolved', (event: MessageEvent<string>) => {
        if (disposed || activeGen !== generationRef.current) return;
        try {
          const payload = JSON.parse(event.data || '{}') as ApprovalStatusPayload;
          const resolution = classifyApprovalResolution(payload, { fromSse: true });
          if (resolution === 'approved' || resolution === 'denied' || resolution === 'expired') {
            dispatch({ type: 'RESOLVE', resolution });
          }
        } catch {}
      });
      es.onerror = () => {
        activateFallback();
      };
    } catch {
      queueMicrotask(activateFallback);
    }

    return () => {
      disposed = true;
      controller.abort();
      if (es) {
        try {
          es.close();
        } catch {}
        es = null;
      }
    };
  }, [transport, state.status, state.generation, sseFallbackActive, reconcileStatusOnce]);

  // Immediate one-shot reconciliation when WebSocket disconnects while waiting
  useEffect(() => {
    if (transport !== 'websocket' || state.status !== 'waiting' || isConnected) {
      return;
    }
    const controller = new AbortController();
    void reconcileStatusOnce(controller.signal);
    return () => {
      controller.abort();
    };
  }, [transport, state.status, isConnected, reconcileStatusOnce]);

  // Fallback polling when transport is disconnected / degraded
  const fallbackPollEnabled =
    state.status === 'waiting' &&
    (transport === 'sse' ? sseFallbackActive : !isConnected);

  useVisibilityAwarePoll({
    enabled: fallbackPollEnabled,
    intervalMs: pollIntervalMs,
    poll: reconcileStatusOnce,
  });

  // Countdown ticker and zero-countdown server reconciliation
  useEffect(() => {
    if (state.status !== 'waiting' || state.deadlineMs === null) {
      return;
    }

    const deadlineMs = state.deadlineMs;
    const activeGen = state.generation;
    let disposed = false;
    let reconcileController: AbortController | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let zeroTriggered = false;

    const triggerZeroReconcile = () => {
      if (disposed || zeroTriggered || activeGen !== generationRef.current) return;
      zeroTriggered = true;
      dispatch({ type: 'SET_RECONCILING', value: true });
      reconcileController?.abort();
      reconcileController = new AbortController();
      void reconcileStatusOnce(reconcileController.signal).then((resolved) => {
        if (disposed || resolved || activeGen !== generationRef.current) return;
        dispatch({ type: 'SET_RECONCILING', value: false });
        // Server still reports pending (e.g. slight skew) or network hiccup; retry shortly
        retryTimer = setTimeout(() => {
          retryTimer = null;
          zeroTriggered = false;
          if (!disposed && Date.now() >= deadlineMs) {
            triggerZeroReconcile();
          }
        }, pollIntervalMs);
      });
    };

    const tick = () => {
      if (disposed) return;
      const now = Date.now();
      dispatch({ type: 'TICK', now });
      if (now >= deadlineMs) {
        triggerZeroReconcile();
      }
    };

    if (Date.now() >= deadlineMs) {
      queueMicrotask(tick);
    }

    const intervalId = setInterval(tick, 1000);
    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && !document.hidden) {
        tick();
      }
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }

    return () => {
      disposed = true;
      clearInterval(intervalId);
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
      }
      reconcileController?.abort();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
    };
  }, [state.status, state.deadlineMs, state.generation, pollIntervalMs, reconcileStatusOnce]);

  return {
    status: state.status,
    isWaiting: state.status === 'waiting',
    isReconciling: state.isReconciling,
    deadlineMs: state.deadlineMs,
    remainingMs: state.remainingMs,
    formattedCountdown: formatApprovalCountdown(state.remainingMs),
    startWaiting,
    reset,
    reconcileNow: () => reconcileStatusOnce(),
  };
}
