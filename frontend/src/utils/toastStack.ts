export const MAX_VISIBLE_TOASTS = 3;

export interface StackableToast {
  id?: number;
  message: string;
  type: 'info' | 'success' | 'error' | 'warning';
  actionLabel?: string;
  onAction?: () => void;
}

export function isActionableToast(toast: StackableToast): boolean {
  return Boolean(toast.actionLabel && toast.onAction);
}

/**
 * Cap the visible toast stack to `maxVisible` pills while always preserving
 * active actionable (e.g. Undo) toasts ahead of transient status toasts.
 * Returned toasts retain their chronological order.
 */
export function selectVisibleToasts<T extends StackableToast>(
  toasts: readonly T[],
  maxVisible: number = MAX_VISIBLE_TOASTS
): T[] {
  if (maxVisible <= 0 || toasts.length === 0) {
    return [];
  }
  if (toasts.length <= maxVisible) {
    return [...toasts];
  }

  const actionableIndices: number[] = [];
  const transientIndices: number[] = [];

  for (let i = 0; i < toasts.length; i++) {
    if (isActionableToast(toasts[i])) {
      actionableIndices.push(i);
    } else {
      transientIndices.push(i);
    }
  }

  // Keep the most recent actionable toasts up to maxVisible
  const keptActionable = actionableIndices.slice(-maxVisible);
  const remainingSlots = Math.max(0, maxVisible - keptActionable.length);
  // Fill any remaining slots with the most recent transient toasts
  const keptTransient = remainingSlots > 0 ? transientIndices.slice(-remainingSlots) : [];

  const keptIndices = new Set([...keptActionable, ...keptTransient]);
  return toasts.filter((_, index) => keptIndices.has(index));
}
