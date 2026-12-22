import { useCallback, useEffect, useState } from 'react';
import type React from 'react';
import { getPrefersReducedMotion } from '../utils/motion';

export type PresencePhase = 'entering' | 'entered' | 'exiting' | 'unmounted';

export interface UseAnimatedPresenceOptions {
  /** Duration of the exit transition in milliseconds (default: 180). */
  exitDurationMs?: number;
  /**
   * When true, an initially-open component starts in `'entering'` and animates to `'entered'`.
   * When false (default, matching `AnimatePresence initial={false}`), an initially-open
   * component mounts directly in `'entered'`.
   */
  animateOnMount?: boolean;
}

export interface AnimatedPresenceState {
  /** Whether the element should be rendered in the DOM. */
  shouldRender: boolean;
  /** Whether the element is in its visible (`'entered'`) state. */
  isVisible: boolean;
  /** Fine-grained lifecycle phase for distinct initial/animate/exit styles. */
  phase: PresencePhase;
  /** Whether the user prefers reduced motion. */
  reducedMotion: boolean;
  /** Optional transitionend handler to unmount immediately when exit completes. */
  onTransitionEnd: (event: React.TransitionEvent<HTMLElement>) => void;
}

/**
 * Subscribes to `prefers-reduced-motion: reduce` media query changes.
 */
export function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState<boolean>(getPrefersReducedMotion);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return;
    }
    const mediaQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
    const handleChange = (event: MediaQueryListEvent) => {
      setReduced(event.matches);
    };
    mediaQuery.addEventListener('change', handleChange);
    return () => {
      mediaQuery.removeEventListener('change', handleChange);
    };
  }, []);

  return reduced;
}

/**
 * Lightweight native replacement for Framer Motion's `AnimatePresence`.
 * Manages enter/exit transition phases, honors `prefers-reduced-motion`,
 * and guarantees DOM unmounting via a fallback timer even when `transitionend`
 * events are skipped (e.g. in headless tests or detached subtrees).
 */
export function useAnimatedPresence(
  isOpen: boolean,
  options: UseAnimatedPresenceOptions = {}
): AnimatedPresenceState {
  const { exitDurationMs = 180, animateOnMount = false } = options;
  const reducedMotion = usePrefersReducedMotion();

  const [prevOpen, setPrevOpen] = useState(isOpen);
  const [phase, setPhase] = useState<PresencePhase>(() => {
    if (!isOpen) return 'unmounted';
    return animateOnMount && !reducedMotion ? 'entering' : 'entered';
  });

  if (prevOpen !== isOpen) {
    setPrevOpen(isOpen);
    if (isOpen) {
      setPhase(reducedMotion ? 'entered' : 'entering');
    } else {
      setPhase(reducedMotion || exitDurationMs <= 0 ? 'unmounted' : 'exiting');
    }
  }

  useEffect(() => {
    if (phase !== 'entering') return;
    if (reducedMotion) {
      const id = globalThis.setTimeout(() => setPhase('entered'), 0);
      return () => globalThis.clearTimeout(id);
    }
    let raf2 = 0;
    const raf1 = window.requestAnimationFrame(() => {
      raf2 = window.requestAnimationFrame(() => {
        setPhase('entered');
      });
    });
    return () => {
      window.cancelAnimationFrame(raf1);
      if (raf2) window.cancelAnimationFrame(raf2);
    };
  }, [phase, reducedMotion]);

  useEffect(() => {
    if (phase !== 'exiting') return;
    const delayMs = reducedMotion ? 0 : Math.max(0, exitDurationMs) + 50;
    const timer: ReturnType<typeof globalThis.setTimeout> = globalThis.setTimeout(() => {
      setPhase('unmounted');
    }, delayMs);
    return () => globalThis.clearTimeout(timer);
  }, [phase, exitDurationMs, reducedMotion]);

  const onTransitionEnd = useCallback(
    (event: React.TransitionEvent<HTMLElement>) => {
      if (event.target !== event.currentTarget) return;
      if (phase === 'exiting') {
        setPhase('unmounted');
      }
    },
    [phase]
  );

  return {
    shouldRender: phase !== 'unmounted',
    isVisible: phase === 'entered',
    phase,
    reducedMotion,
    onTransitionEnd,
  };
}
