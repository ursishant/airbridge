export const DEFAULT_SKELETON_DELAY_MS = 150;

export interface DelayedRevealTimerApi {
  setTimeout: (callback: () => void, ms: number) => ReturnType<typeof globalThis.setTimeout>;
  clearTimeout: (handle: ReturnType<typeof globalThis.setTimeout>) => void;
}

const DEFAULT_TIMER_API: DelayedRevealTimerApi = {
  setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle),
};

/**
 * Schedules a delayed skeleton reveal callback and returns an idempotent cleanup
 * function that cancels the pending timer when the fallback unmounts early.
 */
export function scheduleDelayedReveal(
  delayMs: number,
  onReveal: () => void,
  timerApi: DelayedRevealTimerApi = DEFAULT_TIMER_API,
): () => void {
  const normalizedDelay = Number.isFinite(delayMs) ? Math.max(0, delayMs) : DEFAULT_SKELETON_DELAY_MS;
  let cancelled = false;

  if (normalizedDelay === 0) {
    onReveal();
    return () => {
      cancelled = true;
    };
  }

  const handle = timerApi.setTimeout(() => {
    if (!cancelled) {
      onReveal();
    }
  }, normalizedDelay);

  return () => {
    if (cancelled) return;
    cancelled = true;
    timerApi.clearTimeout(handle);
  };
}

export interface SkeletonStatusProps {
  role: 'status';
  'aria-live': 'polite';
  'aria-busy': true;
  'aria-label': string;
}

export function getSkeletonStatusProps(label: string): SkeletonStatusProps {
  return {
    role: 'status',
    'aria-live': 'polite',
    'aria-busy': true,
    'aria-label': label,
  };
}
