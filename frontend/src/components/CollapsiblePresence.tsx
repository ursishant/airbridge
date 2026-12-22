import React from 'react';
import { useAnimatedPresence } from '../hooks/useAnimatedPresence';
import { DEFAULT_EASE_OUT } from '../utils/motion';

export interface CollapsiblePresenceProps {
  isOpen: boolean;
  id?: string;
  className?: string;
  durationMs?: number;
  easing?: string;
  animateOnMount?: boolean;
  children: React.ReactNode;
}

/**
 * Pure CSS Grid (`grid-template-rows: 0fr` <-> `1fr`) height + opacity collapsible
 * container backed by `useAnimatedPresence` so closed panels unmount cleanly.
 */
export const CollapsiblePresence: React.FC<CollapsiblePresenceProps> = ({
  isOpen,
  id,
  className = '',
  durationMs = 160,
  easing = DEFAULT_EASE_OUT,
  animateOnMount = false,
  children,
}) => {
  const { shouldRender, isVisible, reducedMotion, onTransitionEnd } = useAnimatedPresence(isOpen, {
    exitDurationMs: durationMs,
    animateOnMount,
  });

  if (!shouldRender) return null;

  return (
    <div
      id={id}
      onTransitionEnd={onTransitionEnd}
      className={`grid overflow-hidden ${className}`.trim()}
      style={{
        gridTemplateRows: isVisible ? '1fr' : '0fr',
        opacity: isVisible ? 1 : 0,
        transition: reducedMotion
          ? 'none'
          : `grid-template-rows ${durationMs}ms ${easing}, opacity ${Math.min(durationMs, 160)}ms ease-out`,
      }}
    >
      <div className="min-h-0 overflow-hidden">{children}</div>
    </div>
  );
};
