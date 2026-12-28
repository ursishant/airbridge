import type { ToastInfo } from '../hooks/useWebSocket';

export interface QueuedToastEntry {
  id: number;
  toast: ToastInfo;
  /** Epoch ms when the entry expires, or `null` for manual-dismiss mode (no auto-expiry). */
  expiresAt: number | null;
  isUndoable: boolean;
}

export interface ToastQueueState {
  standard: QueuedToastEntry | null;
  undo: QueuedToastEntry[];
}

export function createEmptyToastQueue(): ToastQueueState {
  return { standard: null, undo: [] };
}

function isEntryActive(entry: QueuedToastEntry, now: number): boolean {
  return entry.expiresAt === null || entry.expiresAt > now;
}

/**
 * Removes expired toast entries from both lanes as of `now`.
 * Entries with `expiresAt === null` (manual-dismiss mode) never auto-expire.
 */
export function pruneExpiredToasts(
  state: ToastQueueState,
  now: number
): ToastQueueState {
  const nextStandard =
    state.standard && isEntryActive(state.standard, now) ? state.standard : null;

  let undoChanged = false;
  const nextUndo: QueuedToastEntry[] = [];
  for (const entry of state.undo) {
    if (isEntryActive(entry, now)) {
      nextUndo.push(entry);
    } else {
      undoChanged = true;
    }
  }

  return {
    standard: nextStandard,
    undo: undoChanged ? nextUndo : [...state.undo],
  };
}

/**
 * Pushes a new toast into its dedicated lane so undoable and non-undoable
 * toasts track active items independently:
 * - Undoable toasts (with `onAction`) accumulate in LIFO order in the priority
 *   `undo` lane so rapid consecutive removals never drop earlier undo actions.
 * - Non-undoable toasts replace only the `standard` lane and never cover,
 *   delay, or displace active undoable entries.
 */
export function pushToastEntry(
  state: ToastQueueState,
  entry: QueuedToastEntry,
  now: number
): ToastQueueState {
  const active = pruneExpiredToasts(state, now);
  if (entry.isUndoable) {
    return {
      standard: active.standard,
      undo: [...active.undo, entry],
    };
  }
  return {
    standard: entry,
    undo: active.undo,
  };
}

/**
 * Removes a specific toast by ID from whichever lane holds it (e.g. when its
 * Undo or Dismiss action is clicked) and prunes expired items from both lanes.
 */
export function dismissToastEntry(
  state: ToastQueueState,
  toastId: number,
  now: number
): ToastQueueState {
  const active = pruneExpiredToasts(state, now);
  return {
    standard: active.standard?.id === toastId ? null : active.standard,
    undo: active.undo.filter((entry) => entry.id !== toastId),
  };
}

/**
 * Clears all entries from the priority undo lane (e.g. after Undo all) while
 * preserving any active standard toast.
 */
export function dismissAllUndoToasts(
  state: ToastQueueState,
  now: number
): ToastQueueState {
  const active = pruneExpiredToasts(state, now);
  return {
    standard: active.standard,
    undo: [],
  };
}

/**
 * Updates expiration timestamps for all active undo entries when the user
 * changes the undo timer preference (`null` = manual-dismiss / Off).
 */
export function updateUndoToastExpiry(
  state: ToastQueueState,
  durationMs: number | null,
  now: number
): ToastQueueState {
  const active = pruneExpiredToasts(state, now);
  const nextExpiresAt =
    typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0
      ? now + durationMs
      : null;
  return {
    standard: active.standard,
    undo: active.undo.map((entry) => ({
      ...entry,
      expiresAt: nextExpiresAt,
    })),
  };
}

/**
 * Returns the currently active standard (non-undoable) toast entry, or null.
 */
export function getActiveStandardToastEntry(
  state: ToastQueueState
): QueuedToastEntry | null {
  return state.standard;
}

/**
 * Returns the currently active (latest) undoable toast entry, or null if the
 * priority undo lane is empty.
 */
export function getActiveUndoToastEntry(
  state: ToastQueueState
): QueuedToastEntry | null {
  return state.undo.length > 0 ? state.undo[state.undo.length - 1] : null;
}

/**
 * Returns the delay in milliseconds until the earliest timed toast expiration
 * across both lanes should fire, or null if no active entry has a finite timer.
 */
export function getNextToastTimeoutMs(
  state: ToastQueueState,
  now: number
): number | null {
  let earliest = Infinity;
  if (state.standard && state.standard.expiresAt !== null && state.standard.expiresAt < earliest) {
    earliest = state.standard.expiresAt;
  }
  for (const entry of state.undo) {
    if (entry.expiresAt !== null && entry.expiresAt < earliest) {
      earliest = entry.expiresAt;
    }
  }
  return earliest === Infinity ? null : Math.max(0, earliest - now);
}
