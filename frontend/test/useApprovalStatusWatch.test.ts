import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  parseApprovalStatusOutcome,
  startApprovalStatusWatch,
  type ApprovalStatusEventSourceLike,
} from '../src/hooks/useApprovalStatusWatch.ts';
import type {
  VisibilityAwarePollDocumentTarget,
  VisibilityAwarePollTimerHandle,
} from '../src/hooks/useVisibilityAwarePoll.ts';

class FakeEventSource implements ApprovalStatusEventSourceLike {
  readonly url: string;
  closed = false;
  onerror: ((event: Event) => void) | null = null;
  private listeners = new Map<string, Set<(event: MessageEvent<string>) => void>>();

  constructor(url: string) {
    this.url = url;
  }

  addEventListener(type: string, listener: (event: MessageEvent<string>) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: (event: MessageEvent<string>) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  close(): void {
    this.closed = true;
  }

  emit(type: string, data: unknown): void {
    const payload = typeof data === 'string' ? data : JSON.stringify(data);
    const event = { data: payload } as MessageEvent<string>;
    for (const listener of Array.from(this.listeners.get(type) ?? [])) {
      listener(event);
    }
  }

  triggerError(): void {
    this.onerror?.(new Event('error'));
  }
}

class FakeDocumentTarget extends EventTarget implements VisibilityAwarePollDocumentTarget {
  hidden: boolean;

  constructor(hidden = false) {
    super();
    this.hidden = hidden;
  }

  setHidden(nextHidden: boolean): void {
    this.hidden = nextHidden;
    this.dispatchEvent(new Event('visibilitychange'));
  }
}

function createFakeTimerScheduler() {
  let nextId = 1;
  const timers = new Map<number, { callback: () => void; ms: number }>();

  return {
    setTimeoutFn: (callback: () => void, ms: number) => {
      const id = nextId++;
      timers.set(id, { callback, ms });
      return id as unknown as VisibilityAwarePollTimerHandle;
    },
    clearTimeoutFn: (handle: VisibilityAwarePollTimerHandle) => {
      timers.delete(handle as unknown as number);
    },
    pendingCount: () => timers.size,
    fireNext: () => {
      const first = timers.entries().next();
      if (first.done) return false;
      const [id, entry] = first.value;
      timers.delete(id);
      entry.callback();
      return true;
    },
  };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('parseApprovalStatusOutcome', () => {
  it('parses approved, pending, denied, and expired fields from poll responses', () => {
    assert.equal(
      parseApprovalStatusOutcome({ status: 'approved', approved: true, pending: false, denied: false, expired: false }, 'poll'),
      'approved'
    );
    assert.equal(
      parseApprovalStatusOutcome({ status: 'pending', approved: false, pending: true, denied: false, expired: false }, 'poll'),
      'pending'
    );
    assert.equal(
      parseApprovalStatusOutcome({ status: 'denied', approved: false, pending: false, denied: true, expired: false }, 'poll'),
      'denied'
    );
    assert.equal(
      parseApprovalStatusOutcome({ status: 'expired', approved: false, pending: false, denied: false, expired: true }, 'poll'),
      'expired'
    );
    // Legacy/minimal poll response with only { approved: false } must stay non-terminal
    assert.equal(parseApprovalStatusOutcome({ approved: false }, 'poll'), 'unknown');
    assert.equal(parseApprovalStatusOutcome(null, 'poll'), 'unknown');
  });

  it('treats approval_resolved SSE payload with approved: false as denied', () => {
    assert.equal(parseApprovalStatusOutcome({ approved: true }, 'sse'), 'approved');
    assert.equal(parseApprovalStatusOutcome({ approved: false }, 'sse'), 'denied');
    assert.equal(parseApprovalStatusOutcome({ approved: false, status: 'denied' }, 'sse'), 'denied');
    assert.equal(parseApprovalStatusOutcome({ approved: false, expired: true }, 'sse'), 'expired');
    assert.equal(parseApprovalStatusOutcome({ approved: false, pending: true }, 'sse'), 'pending');
  });
});

describe('startApprovalStatusWatch', () => {
  it('subscribes to SSE approval_resolved and resolves denial immediately without starting fallback polling', () => {
    const sources: FakeEventSource[] = [];
    const doc = new FakeDocumentTarget(false);
    const scheduler = createFakeTimerScheduler();
    let fetchCalls = 0;
    const outcomes: string[] = [];

    const controller = startApprovalStatusWatch({
      sseUrl: '/api/office/pairing-events',
      pollUrl: '/api/office/approval-status',
      documentTarget: doc,
      setTimeoutFn: scheduler.setTimeoutFn,
      clearTimeoutFn: scheduler.clearTimeoutFn,
      createEventSource: (url) => {
        const es = new FakeEventSource(url);
        sources.push(es);
        return es;
      },
      fetchFn: async () => {
        fetchCalls += 1;
        return { ok: true, json: async () => ({ pending: true }) };
      },
      onApproved: () => outcomes.push('approved'),
      onDenied: () => outcomes.push('denied'),
      onExpired: () => outcomes.push('expired'),
    });

    assert.equal(sources.length, 1);
    assert.equal(sources[0].url, '/api/office/pairing-events');
    assert.equal(scheduler.pendingCount(), 0);

    sources[0].emit('approval_resolved', { approved: false });
    assert.deepEqual(outcomes, ['denied']);
    assert.equal(sources[0].closed, true);
    assert.equal(fetchCalls, 0);
    assert.equal(scheduler.pendingCount(), 0);

    // Late duplicate event or error after resolution must be ignored
    sources[0].emit('approval_resolved', { approved: true });
    sources[0].triggerError();
    assert.deepEqual(outcomes, ['denied']);
    assert.equal(scheduler.pendingCount(), 0);

    controller.dispose();
  });

  it('falls back to visibility-aware polling with x-airbridge-device-id when SSE errors and handles expired', async () => {
    const sources: FakeEventSource[] = [];
    const doc = new FakeDocumentTarget(false);
    const scheduler = createFakeTimerScheduler();
    const seenRequests: Array<{ url: string; credentials?: RequestCredentials; headers?: HeadersInit }> = [];
    const outcomes: string[] = [];
    let fallbackStarted = 0;
    let pollAttempt = 0;

    const controller = startApprovalStatusWatch({
      intervalMs: 2000,
      sseUrl: '/api/office/pairing-events',
      pollUrl: '/api/office/approval-status',
      getHeaders: () => ({ 'x-airbridge-device-id': 'dev_test_123' }),
      documentTarget: doc,
      setTimeoutFn: scheduler.setTimeoutFn,
      clearTimeoutFn: scheduler.clearTimeoutFn,
      createEventSource: (url) => {
        const es = new FakeEventSource(url);
        sources.push(es);
        return es;
      },
      fetchFn: async (url, init) => {
        pollAttempt += 1;
        seenRequests.push({
          url,
          credentials: init?.credentials,
          headers: init?.headers,
        });
        if (pollAttempt === 1) {
          return {
            ok: true,
            json: async () => ({ status: 'pending', approved: false, pending: true, denied: false, expired: false }),
          };
        }
        return {
          ok: true,
          json: async () => ({ status: 'expired', approved: false, pending: false, denied: false, expired: true }),
        };
      },
      onApproved: () => outcomes.push('approved'),
      onDenied: () => outcomes.push('denied'),
      onExpired: () => outcomes.push('expired'),
      onPending: () => outcomes.push('pending'),
      onFallbackPollStart: () => {
        fallbackStarted += 1;
      },
    });

    sources[0].triggerError();
    assert.equal(sources[0].closed, true);
    assert.equal(fallbackStarted, 1);
    assert.equal(scheduler.pendingCount(), 1);

    // Pausing when hidden clears the scheduled fallback timer
    doc.setHidden(true);
    assert.equal(scheduler.pendingCount(), 0);

    // Becoming visible triggers an immediate poll
    doc.setHidden(false);
    await flushMicrotasks();
    assert.equal(seenRequests.length, 1);
    assert.equal(seenRequests[0].url, '/api/office/approval-status');
    assert.equal(seenRequests[0].credentials, 'same-origin');
    assert.deepEqual(seenRequests[0].headers, { 'x-airbridge-device-id': 'dev_test_123' });
    assert.deepEqual(outcomes, ['pending']);
    assert.equal(scheduler.pendingCount(), 1);

    // Second poll returns expired and stops polling permanently
    assert.equal(scheduler.fireNext(), true);
    await flushMicrotasks();
    assert.deepEqual(outcomes, ['pending', 'expired']);
    assert.equal(scheduler.pendingCount(), 0);

    controller.dispose();
  });

  it('falls back immediately when EventSource is unavailable and stops on dispose', async () => {
    const doc = new FakeDocumentTarget(false);
    const scheduler = createFakeTimerScheduler();
    const signals: AbortSignal[] = [];
    const outcomes: string[] = [];

    const controller = startApprovalStatusWatch({
      intervalMs: 2000,
      pollUrl: '/api/office/approval-status',
      getHeaders: () => ({ 'x-airbridge-device-id': 'dev_no_sse' }),
      documentTarget: doc,
      setTimeoutFn: scheduler.setTimeoutFn,
      clearTimeoutFn: scheduler.clearTimeoutFn,
      createEventSource: null,
      fetchFn: async (_url, init) => {
        if (init?.signal) signals.push(init.signal);
        return {
          ok: true,
          json: async () => ({ status: 'denied', approved: false, pending: false, denied: true, expired: false }),
        };
      },
      onDenied: () => outcomes.push('denied'),
    });

    assert.equal(scheduler.pendingCount(), 1);
    controller.dispose();
    assert.equal(scheduler.pendingCount(), 0);
    assert.deepEqual(outcomes, []);
    assert.equal(signals.length, 0);
  });
});
