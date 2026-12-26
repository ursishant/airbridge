import type { ToastInfo } from '../hooks/useWebSocket';

export interface QueuedToastEntry {
  id: number;
  toast: ToastInfo;
  expiresAt: number;
  isUndoable: boolean;
}

/**
 * Removes expired toast entries as of `now`.
 */
export function pruneExpiredToasts(
  stack: readonly QueuedToastEntry[],
  now: number
): QueuedToastEntry[] {
  let changed = false;
  const next: QueuedToastEntry[] = [];
  for (const entry of stack) {
    if (entry.expiresAt > now) {
      next.push(entry);
    } else {
      changed = true;
    }
  }
  return changed ? next : [...stack];
}

/**
 * Pushes a new toast onto the stack while preserving active undoable toasts underneath.
 * - Undoable toasts (with `onAction`) accumulate in LIFO order so rapid consecutive
 *   removals never silently drop earlier undo actions.
 * - Non-undoable toasts replace only previous non-undoable toasts while keeping any
 *   still-valid undoable toasts underneath so they resurface once the info toast expires.
 */
export function pushToastEntry(
  stack: readonly QueuedToastEntry[],
  entry: QueuedToastEntry,
  now: number
): QueuedToastEntry[] {
  const active = pruneExpiredToasts(stack, now);
  if (entry.isUndoable) {
    return [...active, entry];
  }
  const preservedUndoables = active.filter((item) => item.isUndoable);
  return [...preservedUndoables, entry];
}

/**
 * Removes a specific toast by ID (e.g. when its Undo action is clicked) and prunes expired items.
 */
export function dismissToastEntry(
  stack: readonly QueuedToastEntry[],
  toastId: number,
  now: number
): QueuedToastEntry[] {
  return pruneExpiredToasts(stack, now).filter((entry) => entry.id !== toastId);
}

/**
 * Returns the currently visible top toast entry, or null if the stack is empty.
 */
export function getActiveToastEntry(
  stack: readonly QueuedToastEntry[]
): QueuedToastEntry | null {
  return stack.length > 0 ? stack[stack.length - 1] : null;
}

/**
 * Returns the delay in milliseconds until the next toast expiration timer should fire,
 * prioritizing the top toast's expiration (or the earliest expiring entry if shorter).
 */
export function getNextToastTimeoutMs(
  stack: readonly QueuedToastEntry[],
  now: number
): number | null {
  if (stack.length === 0) return null;
  let earliest = Infinity;
  for (const entry of stack) {
    if (entry.expiresAt < earliest) {
      earliest = entry.expiresAt;
    }
  }
  return Math.max(0, earliest - now);
}
