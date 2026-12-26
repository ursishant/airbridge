import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  dismissToastEntry,
  getActiveToastEntry,
  getNextToastTimeoutMs,
  pruneExpiredToasts,
  pushToastEntry,
  type QueuedToastEntry,
} from '../src/utils/toastQueue.ts';

function makeEntry(
  id: number,
  message: string,
  expiresAt: number,
  isUndoable: boolean
): QueuedToastEntry {
  return {
    id,
    expiresAt,
    isUndoable,
    toast: {
      id,
      message,
      type: 'info',
      ...(isUndoable ? { actionLabel: 'Undo', onAction: () => {} } : {}),
    },
  };
}

describe('toastQueue stack behavior', () => {
  it('stacks rapid consecutive undoable toasts without dropping earlier undo actions', () => {
    const t0 = 10_000;
    let stack: QueuedToastEntry[] = [];

    stack = pushToastEntry(stack, makeEntry(1, 'Removed Device A', t0 + 5000, true), t0);
    assert.equal(getActiveToastEntry(stack)?.id, 1);

    stack = pushToastEntry(stack, makeEntry(2, 'Removed Device B', t0 + 6000, true), t0 + 1000);
    assert.equal(stack.length, 2);
    assert.equal(getActiveToastEntry(stack)?.id, 2);

    // Dismissing/undoing Device B surfaces Device A while still within its 5s window
    stack = dismissToastEntry(stack, 2, t0 + 1500);
    assert.equal(stack.length, 1);
    assert.equal(getActiveToastEntry(stack)?.id, 1);
    assert.equal(getNextToastTimeoutMs(stack, t0 + 1500), 3500);
  });

  it('preserves pending undoable toasts underneath non-undoable info toasts', () => {
    const t0 = 20_000;
    let stack: QueuedToastEntry[] = [];

    stack = pushToastEntry(stack, makeEntry(1, 'Removed iPad Pro from saved favorites', t0 + 5000, true), t0);
    stack = pushToastEntry(stack, makeEntry(2, 'Copied to clipboard', t0 + 2500, false), t0 + 500);

    // Non-undoable toast is shown on top
    assert.equal(getActiveToastEntry(stack)?.id, 2);
    assert.equal(stack.length, 2);

    // Another non-undoable toast replaces only the prior non-undoable toast
    stack = pushToastEntry(stack, makeEntry(3, 'Synced clipboard', t0 + 3000, false), t0 + 1000);
    assert.equal(stack.length, 2);
    assert.deepEqual(
      stack.map((e) => e.id),
      [1, 3]
    );

    // Once the info toast expires at t0 + 3000, the undo toast resurfaces
    stack = pruneExpiredToasts(stack, t0 + 3000);
    assert.equal(stack.length, 1);
    assert.equal(getActiveToastEntry(stack)?.id, 1);
    assert.equal(getNextToastTimeoutMs(stack, t0 + 3000), 2000);
  });

  it('prunes expired toasts and returns null timeout when empty', () => {
    const t0 = 30_000;
    let stack: QueuedToastEntry[] = [
      makeEntry(1, 'Removed Device A', t0 + 5000, true),
      makeEntry(2, 'Removed Device B', t0 + 6000, true),
    ];

    assert.equal(getNextToastTimeoutMs(stack, t0 + 2000), 3000);

    stack = pruneExpiredToasts(stack, t0 + 5000);
    assert.deepEqual(
      stack.map((e) => e.id),
      [2]
    );

    stack = pruneExpiredToasts(stack, t0 + 6000);
    assert.equal(stack.length, 0);
    assert.equal(getActiveToastEntry(stack), null);
    assert.equal(getNextToastTimeoutMs(stack, t0 + 6000), null);
  });
});
