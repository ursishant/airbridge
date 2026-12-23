import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_VISIBLE_TOASTS,
  isActionableToast,
  selectVisibleToasts,
  type StackableToast,
} from '../src/utils/toastStack.ts';

describe('toastStack multi-toast selection', () => {
  it('detects actionable toasts only when both actionLabel and onAction exist', () => {
    assert.equal(isActionableToast({ id: 1, message: 'Synced', type: 'info' }), false);
    assert.equal(
      isActionableToast({ id: 2, message: 'Removed', type: 'info', actionLabel: 'Undo' }),
      false
    );
    assert.equal(
      isActionableToast({
        id: 3,
        message: 'Removed',
        type: 'info',
        actionLabel: 'Undo',
        onAction: () => {},
      }),
      true
    );
  });

  it('keeps all active undo toasts visible when transient status toasts arrive', () => {
    assert.equal(MAX_VISIBLE_TOASTS, 3);
    const noop = () => {};
    const toasts: StackableToast[] = [
      { id: 1, message: 'Removed Studio iPad', type: 'info', actionLabel: 'Undo', onAction: noop },
      { id: 2, message: 'Removed Pixel 8 Pro', type: 'info', actionLabel: 'Undo', onAction: noop },
      { id: 3, message: 'Clipboard synced', type: 'success' },
      { id: 4, message: 'Another peer joined', type: 'info' },
    ];

    const visible = selectVisibleToasts(toasts);
    assert.equal(visible.length, 3);
    assert.deepEqual(
      visible.map((t) => t.id),
      [1, 2, 4]
    );
  });

  it('caps at 3 concurrent pills even when more than 3 undo toasts exist, preserving newest undo toasts', () => {
    const noop = () => {};
    const toasts: StackableToast[] = [
      { id: 1, message: 'Transient first', type: 'info' },
      { id: 2, message: 'Undo A', type: 'info', actionLabel: 'Undo', onAction: noop },
      { id: 3, message: 'Undo B', type: 'info', actionLabel: 'Undo', onAction: noop },
      { id: 4, message: 'Undo C', type: 'info', actionLabel: 'Undo', onAction: noop },
      { id: 5, message: 'Undo D', type: 'info', actionLabel: 'Undo', onAction: noop },
    ];

    const visible = selectVisibleToasts(toasts, 3);
    assert.deepEqual(
      visible.map((t) => t.id),
      [3, 4, 5]
    );
  });

  it('returns all toasts in order when count is within the cap and handles empty lists', () => {
    assert.deepEqual(selectVisibleToasts([]), []);
    const toasts: StackableToast[] = [
      { id: 10, message: 'One', type: 'info' },
      { id: 11, message: 'Two', type: 'success' },
    ];
    assert.deepEqual(
      selectVisibleToasts(toasts).map((t) => t.id),
      [10, 11]
    );
  });
});
