import React, { useRef } from 'react';
import { createPortal } from 'react-dom';
import { useModalFocusTrap } from '../hooks/useModalFocusTrap';
import { useAnimatedPresence } from '../hooks/useAnimatedPresence';
import {
  buildModalTransition,
  DEFAULT_EASE_OUT,
  modalStateToStyle,
  type ModalAnimationState,
  type ModalTransitionOptions,
} from '../utils/motion';

export interface AccessibleModalProps {
  isOpen: boolean;
  onClose?: () => void;
  role?: 'dialog' | 'alertdialog';
  ariaLabel?: string;
  ariaLabelledBy?: string;
  ariaDescribedBy?: string;
  dismissible?: boolean;
  initialFocusRef?: React.RefObject<HTMLElement | null>;
  className?: string;
  barePanel?: boolean;
  backdropClassName?: string;
  wrapperClassName?: string;
  panelInitial?: ModalAnimationState;
  panelAnimate?: ModalAnimationState;
  panelExit?: ModalAnimationState;
  panelTransition?: ModalTransitionOptions;
  backdropTransition?: ModalTransitionOptions;
  children: React.ReactNode;
}

const DEFAULT_PANEL_INITIAL: ModalAnimationState = {
  opacity: 0,
  scale: 0.96,
  y: 8,
};

const DEFAULT_PANEL_ANIMATE: ModalAnimationState = {
  opacity: 1,
  scale: 1,
  y: 0,
};

const DEFAULT_PANEL_EXIT: ModalAnimationState = {
  opacity: 0,
  scale: 0.96,
  y: 6,
};

const DEFAULT_PANEL_TRANSITION: ModalTransitionOptions = {
  durationMs: 220,
  easing: DEFAULT_EASE_OUT,
};

const DEFAULT_BACKDROP_TRANSITION: ModalTransitionOptions = {
  durationMs: 180,
  easing: DEFAULT_EASE_OUT,
};

export const AccessibleModal: React.FC<AccessibleModalProps> = ({
  isOpen,
  onClose,
  role = 'dialog',
  ariaLabel,
  ariaLabelledBy,
  ariaDescribedBy,
  dismissible = true,
  initialFocusRef,
  className = '',
  barePanel = false,
  backdropClassName = '',
  wrapperClassName = 'fixed inset-0 z-50 flex items-center justify-center p-4 sm:p-6 overflow-x-hidden overflow-y-auto',
  panelInitial = DEFAULT_PANEL_INITIAL,
  panelAnimate = DEFAULT_PANEL_ANIMATE,
  panelExit = DEFAULT_PANEL_EXIT,
  panelTransition = DEFAULT_PANEL_TRANSITION,
  backdropTransition = DEFAULT_BACKDROP_TRANSITION,
  children,
}) => {
  const portalRef = useRef<HTMLDivElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);

  const panelDurationMs = panelTransition.durationMs ?? DEFAULT_PANEL_TRANSITION.durationMs ?? 220;
  const backdropDurationMs =
    backdropTransition.durationMs ?? DEFAULT_BACKDROP_TRANSITION.durationMs ?? 180;
  const exitDurationMs = Math.max(panelDurationMs, backdropDurationMs);

  const { shouldRender, isVisible, phase, reducedMotion, onTransitionEnd } = useAnimatedPresence(
    isOpen,
    {
      exitDurationMs,
      animateOnMount: true,
    }
  );

  useModalFocusTrap({
    isOpen,
    containerRef: dialogRef,
    portalRef,
    initialFocusRef,
    dismissible,
    onClose,
  });

  if (typeof document === 'undefined') {
    return null;
  }

  const resolvedBackdropClass = backdropClassName
    ? `ab-modal-backdrop ${backdropClassName}`
    : 'ab-modal-backdrop';

  const resolvedPanelClass = barePanel
    ? `relative z-10 outline-none ${className}`.trim()
    : `ab-modal outline-none ${className}`.trim();

  const activePanelState =
    phase === 'entering' ? panelInitial : phase === 'exiting' ? panelExit : panelAnimate;

  const panelStyle: React.CSSProperties = {
    ...modalStateToStyle(activePanelState),
    transition: buildModalTransition(panelTransition, 220, reducedMotion),
  };

  const backdropStyle: React.CSSProperties = {
    opacity: isVisible ? 1 : 0,
    transition: buildModalTransition(backdropTransition, 180, reducedMotion),
  };

  const listenOnPanel = panelDurationMs >= backdropDurationMs;

  return createPortal(
    <div ref={portalRef} data-accessible-modal-portal="">
      {shouldRender && (
        <div
          className={`${wrapperClassName}${phase === 'exiting' ? ' pointer-events-none' : ''}`}
        >
          <div
            onClick={dismissible && isOpen ? onClose : undefined}
            onTransitionEnd={listenOnPanel ? undefined : onTransitionEnd}
            aria-hidden="true"
            className={resolvedBackdropClass}
            style={backdropStyle}
          />

          <div
            ref={dialogRef}
            role={role}
            aria-modal="true"
            aria-label={ariaLabel}
            aria-labelledby={ariaLabelledBy}
            aria-describedby={ariaDescribedBy}
            tabIndex={-1}
            onTransitionEnd={listenOnPanel ? onTransitionEnd : undefined}
            onClick={(e) => {
              if (barePanel && e.target === e.currentTarget && dismissible && onClose) {
                onClose();
              } else {
                e.stopPropagation();
              }
            }}
            className={resolvedPanelClass}
            style={panelStyle}
          >
            {children}
          </div>
        </div>
      )}
    </div>,
    document.body
  );
};
