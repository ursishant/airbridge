import React, { useLayoutEffect, useRef } from 'react';
import { usePrefersReducedMotion } from '../hooks/useAnimatedPresence';
import {
  computeIndicatorGeometry,
  DEFAULT_EASE_OUT,
  type IndicatorRect,
  type SlidingIndicatorVariant,
} from '../utils/motion';

interface SlidingIndicatorProps {
  activeKey: string | number;
  className?: string;
  style?: React.CSSProperties;
  /** Selector matching the active sibling element inside the positioned parent container. */
  activeSelector?: string;
  /** Visual geometry mode: full-height pill (default) or 2px bottom underline. */
  variant?: SlidingIndicatorVariant;
  /** Underline height in pixels when `variant="underline"` (default: 2). */
  underlineHeight?: number;
  /** Animation duration in milliseconds (default: 220). */
  durationMs?: number;
  /** CSS easing curve for Web Animations API transitions. */
  easing?: string;
  /** Optional key that forces an immediate re-measure/re-snap (for example, language or layout changes). */
  measureKey?: string | number | boolean;
}

function applyIndicatorGeometry(el: HTMLDivElement, rect: IndicatorRect): void {
  el.style.transform = `translate3d(${rect.x}px, ${rect.y}px, 0)`;
  el.style.width = `${rect.width}px`;
  el.style.height = `${rect.height}px`;
  el.dataset.ready = 'true';
}

/**
 * Container-local sliding active pill or underline driven by offset coordinates
 * and the Web Animations API (`element.animate`), keeping animations immune to
 * page scroll clamping (inside `position: fixed` headers/navs) and vertical
 * sibling layout shifts without depending on Framer Motion.
 */
export const SlidingIndicator: React.FC<SlidingIndicatorProps> = ({
  activeKey,
  className = '',
  style,
  activeSelector = '[data-sliding-active="true"]',
  variant = 'pill',
  underlineHeight = 2,
  durationMs = 220,
  easing = DEFAULT_EASE_OUT,
  measureKey,
}) => {
  const indicatorRef = useRef<HTMLDivElement>(null);
  const currentRectRef = useRef<IndicatorRect | null>(null);
  const prevKeyRef = useRef<string | number>(activeKey);
  const activeAnimationRef = useRef<Animation | null>(null);
  const shouldReduceMotion = usePrefersReducedMotion();

  useLayoutEffect(() => {
    const el = indicatorRef.current;
    const parent = el?.parentElement;
    if (!el || !parent) return;

    const stopAnimation = () => {
      if (activeAnimationRef.current) {
        activeAnimationRef.current.cancel();
        activeAnimationRef.current = null;
      }
    };

    const measureAndApply = (allowAnimate: boolean) => {
      const target = parent.querySelector<HTMLElement>(activeSelector);
      if (!target || target.offsetWidth === 0 || target.offsetHeight === 0) {
        return;
      }

      const next = computeIndicatorGeometry(target, variant, underlineHeight);
      const prev = currentRectRef.current;

      stopAnimation();
      applyIndicatorGeometry(el, next);
      currentRectRef.current = next;

      if (
        !allowAnimate ||
        !prev ||
        shouldReduceMotion ||
        durationMs <= 0 ||
        typeof el.animate !== 'function'
      ) {
        return;
      }

      if (
        prev.x === next.x &&
        prev.y === next.y &&
        prev.width === next.width &&
        prev.height === next.height
      ) {
        return;
      }

      const anim = el.animate(
        [
          {
            transform: `translate3d(${prev.x}px, ${prev.y}px, 0)`,
            width: `${prev.width}px`,
            height: `${prev.height}px`,
          },
          {
            transform: `translate3d(${next.x}px, ${next.y}px, 0)`,
            width: `${next.width}px`,
            height: `${next.height}px`,
          },
        ],
        {
          duration: durationMs,
          easing,
          fill: 'none',
        }
      );

      activeAnimationRef.current = anim;
      anim.onfinish = () => {
        if (activeAnimationRef.current === anim) {
          activeAnimationRef.current = null;
        }
      };
    };

    const keyChanged = prevKeyRef.current !== activeKey;
    prevKeyRef.current = activeKey;
    measureAndApply(keyChanged);

    if (typeof ResizeObserver === 'undefined') {
      return () => {
        stopAnimation();
      };
    }

    const activeTarget = parent.querySelector<HTMLElement>(activeSelector);
    let lastParentW = parent.clientWidth;
    let lastParentH = parent.clientHeight;
    let lastTargetX = activeTarget?.offsetLeft ?? 0;
    let lastTargetY = activeTarget?.offsetTop ?? 0;
    let lastTargetW = activeTarget?.offsetWidth ?? 0;
    let lastTargetH = activeTarget?.offsetHeight ?? 0;

    const observer = new ResizeObserver(() => {
      const target = parent.querySelector<HTMLElement>(activeSelector);
      const pw = parent.clientWidth;
      const ph = parent.clientHeight;
      const tx = target?.offsetLeft ?? 0;
      const ty = target?.offsetTop ?? 0;
      const tw = target?.offsetWidth ?? 0;
      const th = target?.offsetHeight ?? 0;
      // Ignore ResizeObserver's initial fire (and no-op notifications) so running animations are not canceled.
      if (
        currentRectRef.current &&
        pw === lastParentW &&
        ph === lastParentH &&
        tx === lastTargetX &&
        ty === lastTargetY &&
        tw === lastTargetW &&
        th === lastTargetH
      ) {
        return;
      }
      lastParentW = pw;
      lastParentH = ph;
      lastTargetX = tx;
      lastTargetY = ty;
      lastTargetW = tw;
      lastTargetH = th;
      measureAndApply(false);
    });
    observer.observe(parent);
    if (activeTarget) observer.observe(activeTarget);

    return () => {
      observer.disconnect();
      stopAnimation();
    };
  }, [
    activeKey,
    activeSelector,
    durationMs,
    easing,
    measureKey,
    shouldReduceMotion,
    underlineHeight,
    variant,
  ]);

  return (
    <div
      ref={indicatorRef}
      aria-hidden="true"
      className={`ab-sliding-indicator absolute top-0 left-0 pointer-events-none z-0 ${className}`}
      style={style}
    />
  );
};
