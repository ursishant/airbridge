import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  createEmptyToastQueue,
  dismissAllUndoToasts,
  dismissToastEntry,
  getActiveStandardToastEntry,
  getActiveUndoToastEntry,
  getNextToastTimeoutMs,
  pruneExpiredToasts,
  pushToastEntry,
  updateUndoToastExpiry,
  type QueuedToastEntry,
  type ToastQueueState,
} from '../src/utils/toastQueue.ts';

function makeEntry(
  id: number,
  message: string,
  expiresAt: number | null,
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

describe('toastQueue two-lane behavior', () => {
  it('stacks rapid consecutive undoable toasts in the undo lane without dropping earlier actions', () => {
    const t0 = 10_000;
    let queue: ToastQueueState = createEmptyToastQueue();

    queue = pushToastEntry(queue, makeEntry(1, 'Removed Device A', t0 + 5000, true), t0);
    assert.equal(getActiveUndoToastEntry(queue)?.id, 1);
    assert.equal(getActiveStandardToastEntry(queue), null);

    queue = pushToastEntry(queue, makeEntry(2, 'Removed Device B', t0 + 6000, true), t0 + 1000);
    assert.equal(queue.undo.length, 2);
    assert.equal(getActiveUndoToastEntry(queue)?.id, 2);
    assert.equal(getActiveStandardToastEntry(queue), null);

    // Dismissing/undoing Device B surfaces Device A while still within its 5s window
    queue = dismissToastEntry(queue, 2, t0 + 1500);
    assert.equal(queue.undo.length, 1);
    assert.equal(getActiveUndoToastEntry(queue)?.id, 1);
    assert.equal(getNextToastTimeoutMs(queue, t0 + 1500), 3500);
  });

  it('does not displace the active undoable toast when non-undoable info toasts arrive', () => {
    const t0 = 20_000;
    let queue: ToastQueueState = createEmptyToastQueue();

    queue = pushToastEntry(
      queue,
      makeEntry(1, 'Removed iPad Pro from saved favorites', t0 + 5000, true),
      t0
    );
    queue = pushToastEntry(queue, makeEntry(2, 'Copied to clipboard', t0 + 5500, false), t0 + 1000);

    // Standard lane shows the info toast, while the undo lane still exposes the active undo entry
    assert.equal(getActiveStandardToastEntry(queue)?.id, 2);
    assert.equal(getActiveUndoToastEntry(queue)?.id, 1);
    assert.equal(queue.undo.length, 1);

    // Another non-undoable toast replaces only the standard lane
    queue = pushToastEntry(queue, makeEntry(3, 'Synced clipboard', t0 + 6000, false), t0 + 1500);
    assert.equal(getActiveStandardToastEntry(queue)?.id, 3);
    assert.equal(getActiveUndoToastEntry(queue)?.id, 1);
    assert.deepEqual(
      queue.undo.map((e) => e.id),
      [1]
    );

    // Dismissing the undo toast leaves the standard toast intact
    queue = dismissToastEntry(queue, 1, t0 + 2000);
    assert.equal(getActiveUndoToastEntry(queue), null);
    assert.equal(getActiveStandardToastEntry(queue)?.id, 3);
    assert.equal(getNextToastTimeoutMs(queue, t0 + 2000), 4000);
  });

  it('prunes expired entries independently across both lanes and computes earliest timeout', () => {
    const t0 = 30_000;
    let queue: ToastQueueState = {
      standard: makeEntry(10, 'Peer connected', t0 + 4500, false),
      undo: [
        makeEntry(1, 'Removed Device A', t0 + 5000, true),
        makeEntry(2, 'Removed Device B', t0 + 6000, true),
      ],
    };

    assert.equal(getNextToastTimeoutMs(queue, t0 + 2000), 2500);

    // Standard toast expires first at t0 + 4500; undo lane remains untouched
    queue = pruneExpiredToasts(queue, t0 + 4500);
    assert.equal(getActiveStandardToastEntry(queue), null);
    assert.deepEqual(
      queue.undo.map((e) => e.id),
      [1, 2]
    );
    assert.equal(getNextToastTimeoutMs(queue, t0 + 4500), 500);

    // Device A expires at t0 + 5000; Device B remains active
    queue = pruneExpiredToasts(queue, t0 + 5000);
    assert.deepEqual(
      queue.undo.map((e) => e.id),
      [2]
    );

    // Device B expires at t0 + 6000; both lanes empty
    queue = pruneExpiredToasts(queue, t0 + 6000);
    assert.equal(queue.undo.length, 0);
    assert.equal(getActiveStandardToastEntry(queue), null);
    assert.equal(getActiveUndoToastEntry(queue), null);
    assert.equal(getNextToastTimeoutMs(queue, t0 + 6000), null);
  });

  it('supports manual-dismiss (expiresAt: null) undo entries, updateUndoToastExpiry, and dismissAllUndoToasts', () => {
    const t0 = 50_000;
    let queue: ToastQueueState = createEmptyToastQueue();

    queue = pushToastEntry(queue, makeEntry(1, 'Removed iPad Air', null, true), t0);
    queue = pushToastEntry(queue, makeEntry(2, 'Removed Studio Pixel', null, true), t0 + 500);
    queue = pushToastEntry(queue, makeEntry(3, 'Peer connected', t0 + 4500, false), t0 + 1000);

    // Next timeout reflects only the finite standard toast, not manual-dismiss undo entries
    assert.equal(getNextToastTimeoutMs(queue, t0 + 1000), 3500);

    // Far in the future, standard toast expires but manual-dismiss undo entries remain intact
    queue = pruneExpiredToasts(queue, t0 + 1_000_000);
    assert.equal(getActiveStandardToastEntry(queue), null);
    assert.deepEqual(
      queue.undo.map((e) => e.id),
      [1, 2]
    );
    assert.equal(getNextToastTimeoutMs(queue, t0 + 1_000_000), null);

    // Switching to an optional 30s timer assigns finite expiry to active undo entries
    queue = updateUndoToastExpiry(queue, 30_000, t0 + 1_000_000);
    assert.equal(getNextToastTimeoutMs(queue, t0 + 1_000_000), 30_000);

    // Switching back to Off (null) removes expiry timers again
    queue = updateUndoToastExpiry(queue, null, t0 + 1_005_000);
    assert.equal(getNextToastTimeoutMs(queue, t0 + 1_005_000), null);

    // dismissAllUndoToasts clears the undo lane while keeping standard toasts intact
    queue = pushToastEntry(queue, makeEntry(4, 'Copied text', t0 + 1_010_000, false), t0 + 1_005_000);
    queue = dismissAllUndoToasts(queue, t0 + 1_006_000);
    assert.equal(queue.undo.length, 0);
    assert.equal(getActiveStandardToastEntry(queue)?.id, 4);
  });
});
