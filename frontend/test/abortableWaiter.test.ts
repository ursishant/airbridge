import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isAbortError } from '../src/utils/abortError.ts';
import { createAbortableWaiter } from '../src/utils/abortableWaiter.ts';

function createTrackedSignal() {
  const controller = new AbortController();
  const signal = controller.signal;
  let activeAbortListeners = 0;

  const origAdd = signal.addEventListener.bind(signal);
  const origRemove = signal.removeEventListener.bind(signal);

  signal.addEventListener = ((
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions
  ) => {
    if (type === 'abort') activeAbortListeners++;
    return origAdd(type, listener, options);
  }) as typeof signal.addEventListener;

  signal.removeEventListener = ((
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | EventListenerOptions
  ) => {
    if (type === 'abort') activeAbortListeners = Math.max(0, activeAbortListeners - 1);
    return origRemove(type, listener, options);
  }) as typeof signal.removeEventListener;

  return {
    controller,
    signal,
    getActiveAbortListeners: () => activeAbortListeners,
  };
}

describe('createAbortableWaiter', () => {
  it('resolves immediately when predicate is already true, even if signal is aborted', async () => {
    const { controller, signal, getActiveAbortListeners } = createTrackedSignal();
    controller.abort();

    const waiter = createAbortableWaiter(signal);
    await waiter.waitUntil(() => true);
    assert.equal(getActiveAbortListeners(), 0);
  });

  it('rejects immediately with AbortError when signal is pre-aborted and predicate is false', async () => {
    const { controller, signal, getActiveAbortListeners } = createTrackedSignal();
    controller.abort();

    const waiter = createAbortableWaiter(signal);
    await assert.rejects(
      () => waiter.waitUntil(() => false),
      (err: unknown) => isAbortError(err)
    );
    assert.equal(getActiveAbortListeners(), 0);
  });

  it('wakes up via notify when predicate becomes true and cleans up abort listener', async () => {
    const { signal, getActiveAbortListeners } = createTrackedSignal();
    const waiter = createAbortableWaiter(signal);

    let ready = false;
    let resolved = false;
    const pending = waiter.waitUntil(() => ready).then(() => {
      resolved = true;
    });

    assert.equal(getActiveAbortListeners(), 1);

    // Notify while predicate is still false keeps waiter pending
    waiter.notify();
    await Promise.resolve();
    assert.equal(resolved, false);
    assert.equal(getActiveAbortListeners(), 1);

    // Flip predicate and notify
    ready = true;
    waiter.notify();
    await pending;

    assert.equal(resolved, true);
    assert.equal(getActiveAbortListeners(), 0);
  });

  it('rejects with AbortError when signal aborts while waiting and cleans up listener', async () => {
    const { controller, signal, getActiveAbortListeners } = createTrackedSignal();
    const waiter = createAbortableWaiter(signal);

    const pending = waiter.waitUntil(() => false, 5000, 'should not timeout');
    assert.equal(getActiveAbortListeners(), 1);

    controller.abort();

    await assert.rejects(
      () => pending,
      (err: unknown) => isAbortError(err)
    );
    assert.equal(getActiveAbortListeners(), 0);
  });

  it('rejects with custom timeoutMessage on timeout and cleans up abort listener', async () => {
    const { signal, getActiveAbortListeners } = createTrackedSignal();
    const waiter = createAbortableWaiter(signal);

    const pending = waiter.waitUntil(
      () => false,
      20,
      'Service worker download stream timed out'
    );
    assert.equal(getActiveAbortListeners(), 1);

    await assert.rejects(
      () => pending,
      (err: unknown) =>
        err instanceof Error && err.message === 'Service worker download stream timed out'
    );
    assert.equal(getActiveAbortListeners(), 0);
  });

  it('rejects with default timeout message when timeoutMessage is omitted', async () => {
    const { signal } = createTrackedSignal();
    const waiter = createAbortableWaiter(signal);

    await assert.rejects(
      () => waiter.waitUntil(() => false, 20),
      (err: unknown) => err instanceof Error && err.message.length > 0
    );
  });

  it('handles re-entrant notify calls and multiple waiters safely', async () => {
    const { signal, getActiveAbortListeners } = createTrackedSignal();
    const waiter = createAbortableWaiter(signal);

    let step = 0;
    let reentrantTriggered = false;

    const first = waiter.waitUntil(() => {
      if (step === 1 && !reentrantTriggered) {
        reentrantTriggered = true;
        step = 2;
        // Re-entrant notify during wake-up of first waiter
        waiter.notify();
        return true;
      }
      return step >= 1;
    });

    const second = waiter.waitUntil(() => step >= 2);
    assert.equal(getActiveAbortListeners(), 2);

    step = 1;
    waiter.notify();

    await Promise.all([first, second]);
    assert.equal(reentrantTriggered, true);
    assert.equal(getActiveAbortListeners(), 0);
  });

  it('stops waking waiters after clear is called', async () => {
    const { controller, signal } = createTrackedSignal();
    const waiter = createAbortableWaiter(signal);

    let predicateChecks = 0;
    let ready = false;
    const pending = waiter.waitUntil(() => {
      predicateChecks++;
      return ready;
    });
    assert.equal(predicateChecks, 1);

    waiter.clear();
    ready = true;
    waiter.notify();
    await Promise.resolve();
    assert.equal(predicateChecks, 1);

    // Abort to cleanly settle the dangling promise
    controller.abort();
    await assert.rejects(
      () => pending,
      (err: unknown) => isAbortError(err)
    );
  });
});
