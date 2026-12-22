import type React from 'react';

export const DEFAULT_EASE_OUT = 'cubic-bezier(0.16, 1, 0.3, 1)';

export interface ModalAnimationState {
  opacity?: number;
  x?: number | string;
  y?: number | string;
  scale?: number;
  filter?: string;
}

export interface ModalTransitionOptions {
  /** Transition duration in milliseconds. */
  durationMs?: number;
  /** CSS easing curve (defaults to cubic-bezier(0.16, 1, 0.3, 1)). */
  easing?: string;
}

export interface IndicatorRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type SlidingIndicatorVariant = 'pill' | 'underline';

function toCssLength(value: number | string | undefined): string {
  if (value === undefined) return '0px';
  return typeof value === 'number' ? `${value}px` : value;
}

/**
 * Converts a plain modal animation state object into inline CSS properties
 * (`opacity`, `transform`, `filter`) without requiring Framer Motion.
 */
export function modalStateToStyle(state: ModalAnimationState): React.CSSProperties {
  const style: React.CSSProperties = {};
  if (state.opacity !== undefined) {
    style.opacity = state.opacity;
  }

  const transforms: string[] = [];
  if (state.x !== undefined || state.y !== undefined) {
    transforms.push(`translate3d(${toCssLength(state.x)}, ${toCssLength(state.y)}, 0)`);
  }
  if (state.scale !== undefined) {
    transforms.push(`scale(${state.scale})`);
  }
  if (transforms.length > 0) {
    style.transform = transforms.join(' ');
  }

  if (state.filter !== undefined) {
    style.filter = state.filter;
  }

  return style;
}

/**
 * Builds a CSS transition string for modal panels and backdrops, returning
 * `'none'` when reduced motion is preferred or duration is non-positive.
 */
export function buildModalTransition(
  options: ModalTransitionOptions | undefined,
  defaultDurationMs: number,
  reducedMotion: boolean
): string {
  const durationMs = options?.durationMs ?? defaultDurationMs;
  if (reducedMotion || durationMs <= 0) {
    return 'none';
  }
  const easing = options?.easing ?? DEFAULT_EASE_OUT;
  return `transform ${durationMs}ms ${easing}, opacity ${durationMs}ms ${easing}, filter ${durationMs}ms ${easing}`;
}

/**
 * Computes container-local coordinates for `SlidingIndicator` in either full-height
 * `'pill'` mode or 2px bottom `'underline'` mode.
 */
export function computeIndicatorGeometry(
  target: { offsetLeft: number; offsetTop: number; offsetWidth: number; offsetHeight: number },
  variant: SlidingIndicatorVariant = 'pill',
  underlineHeight = 2
): IndicatorRect {
  if (variant === 'underline') {
    const height = Math.max(1, underlineHeight);
    return {
      x: target.offsetLeft,
      y: target.offsetTop + Math.max(0, target.offsetHeight - height),
      width: target.offsetWidth,
      height,
    };
  }

  return {
    x: target.offsetLeft,
    y: target.offsetTop,
    width: target.offsetWidth,
    height: target.offsetHeight,
  };
}

/**
 * Synchronously reads whether the user currently prefers reduced motion.
 */
export function getPrefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}
