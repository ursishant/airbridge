import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  createSequentialPoller,
  type SequentialPollerTimeoutHandle,
} from '../src/utils/sequentialPoller.ts';

class FakeDocumentTarget extends EventTarget {
  hidden = false;
}

interface ScheduledTimer {
  id: number;
  callback: () => void;
  delayMs: number;
  fireAt: number;
  cleared: boolean;
}

function createFakeScheduler() {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, ScheduledTimer>();

  const setTimeoutFn = (callback: () => void, ms: number): SequentialPollerTimeoutHandle => {
    const id = nextId++;
    timers.set(id, {
      id,
      callback,
      delayMs: ms,
      fireAt: now + ms,
      cleared: false,
    });
    return id as unknown as SequentialPollerTimeoutHandle;
  };

  const clearTimeoutFn = (handle: SequentialPollerTimeoutHandle) => {
    const id = handle as unknown as number;
    const entry = timers.get(id);
    if (entry) {
      entry.cleared = true;
      timers.delete(id);
    }
  };

  const advanceBy = async (ms: number) => {
    const target = now + ms;
    while (true) {
      let earliest: ScheduledTimer | null = null;
      for (const entry of timers.values()) {
        if (!entry.cleared && entry.fireAt <= target) {
          if (!earliest || entry.fireAt < earliest.fireAt || (entry.fireAt === earliest.fireAt && entry.id < earliest.id)) {
            earliest = entry;
          }
        }
      }
      if (!earliest) break;
      now = earliest.fireAt;
      timers.delete(earliest.id);
      earliest.callback();
      await flushMicrotasks();
    }
    now = target;
  };

  return {
    setTimeoutFn,
    clearTimeoutFn,
    advanceBy,
    pendingCount: () => timers.size,
    getNow: () => now,
  };
}

async function flushMicrotasks(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

describe('createSequentialPoller', () => {
  it('caps in-flight concurrency at 1 on slow responses and schedules next poll only after settle', async () => {
    const scheduler = createFakeScheduler();
    const docTarget = new FakeDocumentTarget();
    let inFlight = 0;
    let peakConcurrent = 0;
    let pollCount = 0;
    const resolvers: Array<() => void> = [];

    const poller = createSequentialPoller({
      intervalMs: 1200,
      documentTarget: docTarget,
      setTimeoutFn: scheduler.setTimeoutFn,
      clearTimeoutFn: scheduler.clearTimeoutFn,
      poll: async () => {
        pollCount += 1;
        inFlight += 1;
        peakConcurrent = Math.max(peakConcurrent, inFlight);
        try {
          await new Promise<void>((resolve) => {
            resolvers.push(resolve);
          });
        } finally {
          inFlight -= 1;
        }
      },
    });

    poller.start();
    assert.equal(pollCount, 0);
    assert.equal(scheduler.pendingCount(), 1);

    // First poll fires at 1200ms
    await scheduler.advanceBy(1200);
    assert.equal(pollCount, 1);
    assert.equal(inFlight, 1);
    assert.equal(scheduler.pendingCount(), 0);

    // Simulate a slow 7.5s response: advancing 7500ms must NOT start overlapping polls
    await scheduler.advanceBy(7500);
    assert.equal(pollCount, 1);
    assert.equal(peakConcurrent, 1);
    assert.equal(scheduler.pendingCount(), 0);

    // Resolve the first slow response -> next timeout is scheduled for 1200ms from now
    resolvers.shift()?.();
    await flushMicrotasks();
    assert.equal(inFlight, 0);
    assert.equal(scheduler.pendingCount(), 1);

    // Advancing 1199ms must not fire yet
    await scheduler.advanceBy(1199);
    assert.equal(pollCount, 1);

    // Advancing 1ms more fires the second poll
    await scheduler.advanceBy(1);
    assert.equal(pollCount, 2);
    assert.equal(peakConcurrent, 1);

    resolvers.shift()?.();
    await flushMicrotasks();
    poller.stop();
  });

  it('aborts the active AbortController on stop() with 0 post-stop callbacks or timers', async () => {
    const scheduler = createFakeScheduler();
    const docTarget = new FakeDocumentTarget();
    const observedSignals: AbortSignal[] = [];
    let abortEventCount = 0;
    let postStopApplyCount = 0;
    let pollCalls = 0;

    const poller = createSequentialPoller({
      intervalMs: 2000,
      documentTarget: docTarget,
      setTimeoutFn: scheduler.setTimeoutFn,
      clearTimeoutFn: scheduler.clearTimeoutFn,
      poll: async ({ signal }) => {
        pollCalls += 1;
        observedSignals.push(signal);
        await new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => {
            abortEventCount += 1;
            resolve();
          });
        });
        if (!signal.aborted) {
          postStopApplyCount += 1;
        }
      },
    });

    poller.start();
    await scheduler.advanceBy(2000);
    assert.equal(pollCalls, 1);
    assert.equal(observedSignals[0]?.aborted, false);

    // Unmount / stop while fetch is in-flight
    poller.stop();
    await flushMicrotasks();

    assert.equal(poller.isRunning(), false);
    assert.equal(observedSignals[0]?.aborted, true);
    assert.equal(abortEventCount, 1);
    assert.equal(postStopApplyCount, 0);
    assert.equal(scheduler.pendingCount(), 0);

    // Advancing time and firing visibilitychange after stop must not trigger any polls
    await scheduler.advanceBy(10_000);
    docTarget.hidden = true;
    docTarget.dispatchEvent(new Event('visibilitychange'));
    docTarget.hidden = false;
    docTarget.dispatchEvent(new Event('visibilitychange'));
    await flushMicrotasks();

    assert.equal(pollCalls, 1);
    assert.equal(scheduler.pendingCount(), 0);
  });

  it('allows stopping cleanly from inside the poll callback on terminal states', async () => {
    const scheduler = createFakeScheduler();
    const docTarget = new FakeDocumentTarget();
    const statuses = ['pending', 'pending', 'approved', 'should-never-run'];
    const seen: string[] = [];

    const poller = createSequentialPoller({
      intervalMs: 1200,
      documentTarget: docTarget,
      setTimeoutFn: scheduler.setTimeoutFn,
      clearTimeoutFn: scheduler.clearTimeoutFn,
      poll: async ({ stop }) => {
        const status = statuses.shift() ?? 'unknown';
        seen.push(status);
        if (status === 'approved') {
          stop();
        }
      },
    });

    poller.start();
    await scheduler.advanceBy(1200);
    assert.deepEqual(seen, ['pending']);
    assert.equal(poller.isRunning(), true);
    assert.equal(scheduler.pendingCount(), 1);

    await scheduler.advanceBy(1200);
    assert.deepEqual(seen, ['pending', 'pending']);
    assert.equal(poller.isRunning(), true);

    await scheduler.advanceBy(1200);
    assert.deepEqual(seen, ['pending', 'pending', 'approved']);
    assert.equal(poller.isRunning(), false);
    assert.equal(scheduler.pendingCount(), 0);

    await scheduler.advanceBy(10_000);
    assert.deepEqual(seen, ['pending', 'pending', 'approved']);
  });

  it('pauses scheduling while document is hidden and runs one immediate check on return to visible', async () => {
    const scheduler = createFakeScheduler();
    const docTarget = new FakeDocumentTarget();
    let pollCalls = 0;

    // Start while hidden: no timer should be scheduled
    docTarget.hidden = true;
    const poller = createSequentialPoller({
      intervalMs: 1200,
      documentTarget: docTarget,
      setTimeoutFn: scheduler.setTimeoutFn,
      clearTimeoutFn: scheduler.clearTimeoutFn,
      poll: async () => {
        pollCalls += 1;
      },
    });

    poller.start();
    assert.equal(scheduler.pendingCount(), 0);
    await scheduler.advanceBy(5000);
    assert.equal(pollCalls, 0);

    // Return to visible: triggers one immediate check, then schedules next timer
    docTarget.hidden = false;
    docTarget.dispatchEvent(new Event('visibilitychange'));
    await flushMicrotasks();
    assert.equal(pollCalls, 1);
    assert.equal(scheduler.pendingCount(), 1);

    // Hide again before next timer fires: pending timer is cancelled
    await scheduler.advanceBy(600);
    docTarget.hidden = true;
    docTarget.dispatchEvent(new Event('visibilitychange'));
    assert.equal(scheduler.pendingCount(), 0);

    await scheduler.advanceBy(5000);
    assert.equal(pollCalls, 1);

    // Return to visible again: triggers immediate check and resumes 1200ms cadence
    docTarget.hidden = false;
    docTarget.dispatchEvent(new Event('visibilitychange'));
    await flushMicrotasks();
    assert.equal(pollCalls, 2);

    await scheduler.advanceBy(1200);
    assert.equal(pollCalls, 3);

    poller.stop();
  });

  it('does not schedule a follow-up timer when tab becomes hidden mid-flight', async () => {
    const scheduler = createFakeScheduler();
    const docTarget = new FakeDocumentTarget();
    let pollCalls = 0;
    const resolvers: Array<() => void> = [];

    const poller = createSequentialPoller({
      intervalMs: 1200,
      documentTarget: docTarget,
      setTimeoutFn: scheduler.setTimeoutFn,
      clearTimeoutFn: scheduler.clearTimeoutFn,
      poll: async () => {
        pollCalls += 1;
        await new Promise<void>((resolve) => {
          resolvers.push(resolve);
        });
      },
    });

    poller.start();
    await scheduler.advanceBy(1200);
    assert.equal(pollCalls, 1);

    // Hide tab while first poll is still in-flight
    docTarget.hidden = true;
    docTarget.dispatchEvent(new Event('visibilitychange'));

    // First poll settles while hidden -> must NOT schedule next timer
    resolvers.shift()?.();
    await flushMicrotasks();
    assert.equal(scheduler.pendingCount(), 0);

    await scheduler.advanceBy(5000);
    assert.equal(pollCalls, 1);

    poller.stop();
  });

  it('continues sequential polling after transient poll errors and provides fresh AbortSignals', async () => {
    const scheduler = createFakeScheduler();
    const docTarget = new FakeDocumentTarget();
    const signals: AbortSignal[] = [];
    let attempt = 0;

    const poller = createSequentialPoller({
      intervalMs: 1200,
      immediate: true,
      documentTarget: docTarget,
      setTimeoutFn: scheduler.setTimeoutFn,
      clearTimeoutFn: scheduler.clearTimeoutFn,
      poll: async ({ signal }) => {
        attempt += 1;
        signals.push(signal);
        if (attempt === 1) {
          throw new Error('transient network failure');
        }
      },
    });

    poller.start();
    await flushMicrotasks();
    assert.equal(attempt, 1);
    assert.equal(scheduler.pendingCount(), 1);

    await scheduler.advanceBy(1200);
    assert.equal(attempt, 2);
    assert.notEqual(signals[0], signals[1]);

    poller.stop();
  });
});
