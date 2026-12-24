import { useCallback, useEffect, useRef, useState } from 'react';

export const MAX_ADAPTIVE_TIMEOUT_MS = 2_147_483_647;

export type AdaptiveCountdownFormat = 'localized' | 'compact' | 'expiry';

export interface CountdownTarget {
  expiresAt: number;
  format: AdaptiveCountdownFormat;
}

export interface UseAdaptiveCountdownOptions {
  targets: readonly CountdownTarget[];
  enabled?: boolean;
  onTick?: (nowMs: number) => void;
  fireImmediatelyIfExpired?: boolean;
}

export interface UseAdaptiveCountdownResult {
  nowMs: number;
  syncNow: () => void;
}

/**
 * Returns the exact number of milliseconds until the countdown text or expiry
 * state for a target changes, or `null` if the target is already expired.
 */
export function getNextCountdownChangeDelayMs(
  expiresAt: number,
  nowMs: number,
  format: AdaptiveCountdownFormat
): number | null {
  if (!Number.isFinite(expiresAt) || !Number.isFinite(nowMs)) {
    return null;
  }
  const diffMs = expiresAt - nowMs;
  if (diffMs <= 0) {
    return null;
  }

  if (format === 'expiry') {
    return diffMs;
  }

  if (format === 'localized') {
    const totalSeconds = Math.ceil(diffMs / 1000);
    if (totalSeconds < 3600) {
      const nextDiffMs = (totalSeconds - 1) * 1000;
      return diffMs - nextDiffMs;
    }
    const totalMinutes = Math.floor(totalSeconds / 60);
    const totalHours = Math.floor(totalMinutes / 60);
    if (totalHours >= 24) {
      const nextDiffMs = (totalHours * 3600 - 1) * 1000;
      return diffMs - nextDiffMs;
    }
    const nextDiffMs = (totalMinutes * 60 - 1) * 1000;
    return diffMs - nextDiffMs;
  }

  // format === 'compact' (matches formatShareCountdown in useShareLinks.ts)
  const totalSeconds = Math.ceil(diffMs / 1000);
  if (totalSeconds < 60) {
    const nextDiffMs = (totalSeconds - 1) * 1000;
    return diffMs - nextDiffMs;
  }
  const totalMinutes = Math.ceil(diffMs / 60_000);
  if (totalMinutes === 1) {
    return diffMs - 59_000;
  }
  if (totalMinutes < 60) {
    const nextDiffMs = (totalMinutes - 1) * 60_000;
    return diffMs - nextDiffMs;
  }
  const totalHours = Math.floor(totalMinutes / 60);
  if (totalHours >= 24) {
    const nextDiffMs = (totalHours * 60 - 1) * 60_000;
    return diffMs - nextDiffMs;
  }
  const nextDiffMs = (totalMinutes - 1) * 60_000;
  return diffMs - nextDiffMs;
}

/**
 * Returns the earliest positive wakeup delay across all watched targets,
 * clamped to the 32-bit `setTimeout` maximum, or `null` if no future targets exist.
 */
export function computeNextAdaptiveDelayMs(
  targets: readonly CountdownTarget[],
  nowMs: number
): number | null {
  let minDelay: number | null = null;
  for (const target of targets) {
    const delay = getNextCountdownChangeDelayMs(target.expiresAt, nowMs, target.format);
    if (delay === null) continue;
    if (minDelay === null || delay < minDelay) {
      minDelay = delay;
    }
  }
  if (minDelay === null) {
    return null;
  }
  return Math.max(1, Math.min(minDelay, MAX_ADAPTIVE_TIMEOUT_MS));
}

export function useAdaptiveCountdown({
  targets,
  enabled = true,
  onTick,
  fireImmediatelyIfExpired = false,
}: UseAdaptiveCountdownOptions): UseAdaptiveCountdownResult {
  const [nowMs, setNowMs] = useState(() => Date.now());
  const onTickRef = useRef(onTick);
  const wasEnabledRef = useRef(enabled);

  useEffect(() => {
    onTickRef.current = onTick;
  }, [onTick]);

  const syncNow = useCallback(() => {
    setNowMs(Date.now());
  }, []);

  useEffect(() => {
    if (!enabled) {
      wasEnabledRef.current = false;
      return;
    }

    let disposed = false;
    let timeoutId: ReturnType<typeof setTimeout> | null = null;

    const clearScheduledTimeout = () => {
      if (timeoutId !== null) {
        clearTimeout(timeoutId);
        timeoutId = null;
      }
    };

    const schedule = (currentMs: number) => {
      clearScheduledTimeout();
      if (disposed) return;

      const delay = computeNextAdaptiveDelayMs(targets, currentMs);
      if (delay !== null) {
        timeoutId = setTimeout(() => {
          timeoutId = null;
          if (disposed) return;
          const nextNow = Date.now();
          setNowMs(nextNow);
          onTickRef.current?.(nextNow);
          schedule(nextNow);
        }, delay);
        return;
      }

      if (
        fireImmediatelyIfExpired &&
        targets.some((target) => Number.isFinite(target.expiresAt) && target.expiresAt <= currentMs)
      ) {
        timeoutId = setTimeout(() => {
          timeoutId = null;
          if (disposed) return;
          const nextNow = Date.now();
          setNowMs(nextNow);
          onTickRef.current?.(nextNow);
        }, 0);
      }
    };

    if (!wasEnabledRef.current) {
      wasEnabledRef.current = true;
      timeoutId = setTimeout(() => {
        timeoutId = null;
        if (disposed) return;
        const nextNow = Date.now();
        setNowMs(nextNow);
        onTickRef.current?.(nextNow);
        schedule(nextNow);
      }, 0);
    } else {
      schedule(Date.now());
    }

    const handleVisibilityChange = () => {
      if (disposed || typeof document === 'undefined' || document.visibilityState !== 'visible') {
        return;
      }
      const nextNow = Date.now();
      setNowMs(nextNow);
      onTickRef.current?.(nextNow);
      schedule(nextNow);
    };

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }

    return () => {
      disposed = true;
      clearScheduledTimeout();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
    };
  }, [enabled, fireImmediatelyIfExpired, targets]);

  return { nowMs, syncNow };
}
