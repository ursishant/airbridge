import React, { useCallback, useEffect, useRef, useState } from 'react';
import { INTERACTIVE_FOCUS_RING_CLASS } from './InteractiveSurface';
import {
  PointerDeltaCoalescer,
  clampPointerDelta,
  clampScrollDelta,
  type MouseActionType,
  type MouseButtonType,
} from '../utils/remoteInput';
import { useTranslation } from '../i18n';

export type PointerPadVariant = 'touchpad' | 'presenter';
export type PointerStepMode = 'fine' | 'coarse';

export interface AccessiblePointerPadProps {
  variant: PointerPadVariant;
  expanded?: boolean;
  disabled?: boolean;
  onSendRemoteInput?: (payload: Record<string, unknown>) => boolean;
}

const TAP_MAX_DURATION_MS = 220;
const TAP_MAX_DISTANCE_PX = 8;
const POINTER_GAIN = 1.35;
const SCROLL_SCALE = 0.25;

const POINTER_STEP_PX: Record<PointerStepMode, number> = {
  fine: 12,
  coarse: 48,
};

const SCROLL_STEP_LINES: Record<PointerStepMode, number> = {
  fine: 3,
  coarse: 10,
};

interface ActivePointer {
  x: number;
  y: number;
  startX: number;
  startY: number;
  startTime: number;
}

const Glyph: React.FC<{
  d: string;
  className?: string;
  style?: React.CSSProperties;
}> = ({ d, className, style }) => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth={2}
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
    style={style}
    aria-hidden="true"
  >
    <path d={d} />
  </svg>
);

const MousePointer2: React.FC<{ className?: string; style?: React.CSSProperties }> = (p) => (
  <Glyph {...p} d="m4 4 7.07 17 2.51-7.39L21 11.07z" />
);
const ChevronUp: React.FC<{ className?: string; style?: React.CSSProperties }> = (p) => (
  <Glyph {...p} d="m18 15-6-6-6 6" />
);
const ChevronDown: React.FC<{ className?: string; style?: React.CSSProperties }> = (p) => (
  <Glyph {...p} d="m6 9 6 6 6-6" />
);
const ChevronLeft: React.FC<{ className?: string; style?: React.CSSProperties }> = (p) => (
  <Glyph {...p} d="m15 18-6-6 6-6" />
);
const ChevronRight: React.FC<{ className?: string; style?: React.CSSProperties }> = (p) => (
  <Glyph {...p} d="m9 18 6-6-6-6" />
);
const ArrowUp: React.FC<{ className?: string; style?: React.CSSProperties }> = (p) => (
  <Glyph {...p} d="M12 19V5m-7 7 7-7 7 7" />
);
const ArrowDown: React.FC<{ className?: string; style?: React.CSSProperties }> = (p) => (
  <Glyph {...p} d="M12 5v14m7-7-7 7-7-7" />
);

export const AccessiblePointerPad: React.FC<AccessiblePointerPadProps> = ({
  variant,
  expanded = false,
  disabled = false,
  onSendRemoteInput,
}) => {
  const { t } = useTranslation();
  const [stepMode, setStepMode] = useState<PointerStepMode>('fine');
  const [isPointerActive, setIsPointerActive] = useState(false);

  const pointersRef = useRef<Map<number, ActivePointer>>(new Map());
  const gestureMaxPointersRef = useRef(0);
  const gestureMovedRef = useRef(false);
  const sendRemoteInputRef = useRef(onSendRemoteInput);
  const coalescerRef = useRef<PointerDeltaCoalescer | null>(null);

  useEffect(() => {
    sendRemoteInputRef.current = onSendRemoteInput;
  }, [onSendRemoteInput]);

  useEffect(() => {
    const coalescer = new PointerDeltaCoalescer((payload) => {
      const msg: Record<string, unknown> = {
        type: 'input_pointer_delta',
        dx: clampPointerDelta(payload.dx),
        dy: clampPointerDelta(payload.dy),
      };
      if (typeof payload.scrollX === 'number' && payload.scrollX !== 0) {
        msg.scrollX = clampScrollDelta(payload.scrollX);
      }
      if (typeof payload.scrollY === 'number' && payload.scrollY !== 0) {
        msg.scrollY = clampScrollDelta(payload.scrollY);
      }
      sendRemoteInputRef.current?.(msg);
    });
    coalescerRef.current = coalescer;
    return () => {
      coalescer.reset();
      coalescerRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!disabled) return;
    coalescerRef.current?.reset();
    pointersRef.current.clear();
    gestureMaxPointersRef.current = 0;
    gestureMovedRef.current = false;
  }, [disabled]);

  const sendMouseAction = useCallback(
    (action: MouseActionType, button?: MouseButtonType) => {
      if (disabled) return;
      onSendRemoteInput?.({
        type: 'input_mouse_action',
        action,
        ...(button ? { button } : {}),
      });
    },
    [disabled, onSendRemoteInput]
  );

  const sendPointerStep = useCallback(
    (dx: number, dy: number) => {
      if (disabled) return;
      onSendRemoteInput?.({
        type: 'input_pointer_delta',
        dx: clampPointerDelta(dx),
        dy: clampPointerDelta(dy),
      });
    },
    [disabled, onSendRemoteInput]
  );

  const sendScrollStep = useCallback(
    (scrollY: number) => {
      if (disabled) return;
      const clamped = clampScrollDelta(scrollY);
      if (clamped === 0) return;
      onSendRemoteInput?.({
        type: 'input_pointer_delta',
        dx: 0,
        dy: 0,
        scrollY: clamped,
      });
    },
    [disabled, onSendRemoteInput]
  );

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (disabled) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    pointersRef.current.set(e.pointerId, {
      x: e.clientX,
      y: e.clientY,
      startX: e.clientX,
      startY: e.clientY,
      startTime: Date.now(),
    });
    if (pointersRef.current.size > gestureMaxPointersRef.current) {
      gestureMaxPointersRef.current = pointersRef.current.size;
    }
    if (pointersRef.current.size === 1) {
      gestureMovedRef.current = false;
    }
    setIsPointerActive(true);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const prev = pointersRef.current.get(e.pointerId);
    if (!prev || disabled) return;

    const rawDx = e.clientX - prev.x;
    const rawDy = e.clientY - prev.y;
    prev.x = e.clientX;
    prev.y = e.clientY;

    const totalDist = Math.hypot(e.clientX - prev.startX, e.clientY - prev.startY);
    if (totalDist > TAP_MAX_DISTANCE_PX) {
      gestureMovedRef.current = true;
    }

    if (pointersRef.current.size >= 2) {
      coalescerRef.current?.enqueue({
        dx: 0,
        dy: 0,
        scrollX: Math.round(-rawDx * SCROLL_SCALE),
        scrollY: Math.round(-rawDy * SCROLL_SCALE),
      });
    } else {
      coalescerRef.current?.enqueue({
        dx: rawDx * POINTER_GAIN,
        dy: rawDy * POINTER_GAIN,
      });
    }
  };

  const handlePointerUpOrCancel = (
    e: React.PointerEvent<HTMLDivElement>,
    cancelled: boolean
  ) => {
    const info = pointersRef.current.get(e.pointerId);
    pointersRef.current.delete(e.pointerId);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {
        // ignore release error
      }
    }
    coalescerRef.current?.flush();

    if (pointersRef.current.size === 0) {
      setIsPointerActive(false);
      if (!cancelled && !disabled && info && !gestureMovedRef.current) {
        const elapsed = Date.now() - info.startTime;
        if (elapsed <= TAP_MAX_DURATION_MS) {
          if (gestureMaxPointersRef.current >= 2) {
            sendMouseAction('right_click', 'right');
          } else {
            sendMouseAction('click', 'left');
          }
        }
      }
      gestureMaxPointersRef.current = 0;
      gestureMovedRef.current = false;
    }
  };

  const handleSurfaceKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (disabled) return;

    const activeStepMode: PointerStepMode =
      e.shiftKey && stepMode === 'fine' ? 'coarse' : stepMode;
    const step = POINTER_STEP_PX[activeStepMode];
    const scrollStep = SCROLL_STEP_LINES[activeStepMode];

    switch (e.key) {
      case 'ArrowUp':
        e.preventDefault();
        sendPointerStep(0, -step);
        return;
      case 'ArrowDown':
        e.preventDefault();
        sendPointerStep(0, step);
        return;
      case 'ArrowLeft':
        e.preventDefault();
        sendPointerStep(-step, 0);
        return;
      case 'ArrowRight':
        e.preventDefault();
        sendPointerStep(step, 0);
        return;
      case 'PageUp':
        e.preventDefault();
        sendScrollStep(-scrollStep);
        return;
      case 'PageDown':
        e.preventDefault();
        sendScrollStep(scrollStep);
        return;
      case 'Enter':
      case ' ':
        e.preventDefault();
        if (e.shiftKey) {
          sendMouseAction('right_click', 'right');
        } else {
          sendMouseAction('click', 'left');
        }
        return;
      case 'ContextMenu':
        e.preventDefault();
        sendMouseAction('right_click', 'right');
        return;
      case 'F10':
        if (e.shiftKey) {
          e.preventDefault();
          sendMouseAction('right_click', 'right');
        }
        return;
      default:
        return;
    }
  };

  const isPresenter = variant === 'presenter';
  const currentStep = POINTER_STEP_PX[stepMode];
  const currentScrollStep = SCROLL_STEP_LINES[stepMode];
  const showActiveBorder = isPointerActive && !disabled;

  return (
    <div
      className={
        expanded
          ? 'grid grid-cols-1 lg:grid-cols-12 gap-4 items-stretch'
          : 'space-y-3'
      }
      data-testid={
        isPresenter ? 'remote-input-presenter-pad-container' : 'remote-input-touchpad-container'
      }
    >
      {/* Pointer Gesture & Keyboard Surface */}
      <div
        role="group"
        tabIndex={0}
        aria-label={
          isPresenter
            ? t('tools.inputPresenterPointerAria')
            : t('tools.inputTouchpadSurfaceAria')
        }
        aria-disabled={disabled || undefined}
        data-testid={
          isPresenter ? 'remote-input-presenter-pad' : 'remote-input-touchpad'
        }
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={(e) => handlePointerUpOrCancel(e, false)}
        onPointerCancel={(e) => handlePointerUpOrCancel(e, true)}
        onKeyDown={handleSurfaceKeyDown}
        style={{
          touchAction: 'none',
          background: showActiveBorder
            ? 'color-mix(in srgb, var(--accent) 8%, var(--surface-alt))'
            : 'var(--surface-alt)',
          border: showActiveBorder
            ? '1px solid var(--accent)'
            : '1px solid var(--border)',
        }}
        className={`w-full rounded-2xl select-none cursor-crosshair flex flex-col items-center justify-center text-center px-4 transition-colors ${INTERACTIVE_FOCUS_RING_CLASS} ${
          disabled ? 'opacity-60 cursor-not-allowed' : ''
        } ${
          expanded
            ? isPresenter
              ? 'lg:col-span-7 min-h-[11rem] lg:min-h-[13rem]'
              : 'lg:col-span-7 min-h-[12rem] lg:min-h-[22rem]'
            : isPresenter
            ? 'h-32'
            : 'h-44'
        }`}
      >
        <div
          className="w-11 h-11 rounded-full flex items-center justify-center mb-2.5"
          style={{
            background: 'var(--surface)',
            border: '1px solid var(--border)',
          }}
        >
          <MousePointer2
            className="w-5 h-5"
            style={{
              color: showActiveBorder ? 'var(--accent)' : 'var(--text-tertiary)',
            }}
          />
        </div>
        <p
          className="text-xs font-medium"
          style={{ color: 'var(--text-secondary)' }}
        >
          {isPresenter
            ? t('tools.inputPresenterPointerHint')
            : t('tools.inputTouchpadHint')}
        </p>
      </div>

      {/* Precision Single-Pointer & Keyboard Control Deck */}
      <div
        className={`${
          expanded ? 'lg:col-span-5' : ''
        } rounded-2xl p-4 flex flex-col justify-between gap-4`}
        style={{
          background: 'var(--surface-alt)',
          border: '1px solid var(--border)',
        }}
        data-testid="remote-input-pointer-controls"
      >
        {/* Header & Step-Size Selector */}
        <div className="flex items-center justify-between gap-2">
          <span
            className="text-xs font-semibold"
            style={{ color: 'var(--text-primary)' }}
          >
            {t('tools.inputPointerControls')}
          </span>
          <div
            role="group"
            aria-label={t('tools.inputStepSizeAria')}
            className="p-0.5 rounded-lg inline-flex items-center gap-0.5"
            style={{
              background: 'var(--surface)',
              border: '1px solid var(--border)',
            }}
          >
            <button
              type="button"
              aria-pressed={stepMode === 'fine'}
              data-testid="remote-input-step-fine"
              onClick={() => setStepMode('fine')}
              className={`px-2.5 py-1 rounded-md text-xs font-medium transition-colors ${INTERACTIVE_FOCUS_RING_CLASS} ${
                stepMode === 'fine'
                  ? 'bg-[var(--accent)] text-[var(--accent-on)] shadow-sm'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              {t('tools.inputStepFine')}
            </button>
            <button
              type="button"
              aria-pressed={stepMode === 'coarse'}
              data-testid="remote-input-step-coarse"
              onClick={() => setStepMode('coarse')}
              className={`px-2.5 py-1 rounded-md text-xs font-medium transition-colors ${INTERACTIVE_FOCUS_RING_CLASS} ${
                stepMode === 'coarse'
                  ? 'bg-[var(--accent)] text-[var(--accent-on)] shadow-sm'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              {t('tools.inputStepCoarse')}
            </button>
          </div>
        </div>

        {/* Cross-Shaped 4-Way D-Pad */}
        <div className="flex items-center justify-center py-1">
          <div className="grid grid-cols-3 gap-2 w-40">
            <div aria-hidden="true" />
            <button
              type="button"
              disabled={disabled}
              aria-label={t('tools.inputMoveUp')}
              data-testid="remote-input-dpad-up"
              onClick={() => sendPointerStep(0, -currentStep)}
              style={{ background: 'var(--surface)' }}
              className="ab-btn ab-btn-ghost h-11 w-full p-0 justify-center"
            >
              <ChevronUp className="w-4 h-4" />
            </button>
            <div aria-hidden="true" />

            <button
              type="button"
              disabled={disabled}
              aria-label={t('tools.inputMoveLeft')}
              data-testid="remote-input-dpad-left"
              onClick={() => sendPointerStep(-currentStep, 0)}
              style={{ background: 'var(--surface)' }}
              className="ab-btn ab-btn-ghost h-11 w-full p-0 justify-center"
            >
              <ChevronLeft className="w-4 h-4" />
            </button>
            <div
              aria-hidden="true"
              className="h-11 rounded-lg flex items-center justify-center"
              style={{
                background: 'var(--surface)',
                border: '1px solid var(--border)',
              }}
            >
              <span
                className="w-1.5 h-1.5 rounded-full"
                style={{ background: 'var(--text-tertiary)' }}
              />
            </div>
            <button
              type="button"
              disabled={disabled}
              aria-label={t('tools.inputMoveRight')}
              data-testid="remote-input-dpad-right"
              onClick={() => sendPointerStep(currentStep, 0)}
              style={{ background: 'var(--surface)' }}
              className="ab-btn ab-btn-ghost h-11 w-full p-0 justify-center"
            >
              <ChevronRight className="w-4 h-4" />
            </button>

            <div aria-hidden="true" />
            <button
              type="button"
              disabled={disabled}
              aria-label={t('tools.inputMoveDown')}
              data-testid="remote-input-dpad-down"
              onClick={() => sendPointerStep(0, currentStep)}
              style={{ background: 'var(--surface)' }}
              className="ab-btn ab-btn-ghost h-11 w-full p-0 justify-center"
            >
              <ChevronDown className="w-4 h-4" />
            </button>
            <div aria-hidden="true" />
          </div>
        </div>

        {/* Scroll & Click Button Rows */}
        <div className="flex flex-col gap-2">
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              disabled={disabled}
              onClick={() => sendScrollStep(-currentScrollStep)}
              data-testid="remote-input-scroll-up"
              style={{ background: 'var(--surface)' }}
              className="ab-btn ab-btn-ghost h-10 text-xs justify-center gap-1.5"
            >
              <ArrowUp className="w-3.5 h-3.5 shrink-0" />
              <span className="truncate">{t('tools.inputScrollUp')}</span>
            </button>
            <button
              type="button"
              disabled={disabled}
              onClick={() => sendScrollStep(currentScrollStep)}
              data-testid="remote-input-scroll-down"
              style={{ background: 'var(--surface)' }}
              className="ab-btn ab-btn-ghost h-10 text-xs justify-center gap-1.5"
            >
              <ArrowDown className="w-3.5 h-3.5 shrink-0" />
              <span className="truncate">{t('tools.inputScrollDown')}</span>
            </button>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              disabled={disabled}
              onClick={() => sendMouseAction('click', 'left')}
              data-testid="remote-input-left-click"
              style={{ background: 'var(--surface)' }}
              className="ab-btn ab-btn-ghost h-10 text-xs justify-center"
            >
              {t('tools.inputLeftClick')}
            </button>
            <button
              type="button"
              disabled={disabled}
              onClick={() => sendMouseAction('right_click', 'right')}
              data-testid="remote-input-right-click"
              style={{ background: 'var(--surface)' }}
              className="ab-btn ab-btn-ghost h-10 text-xs justify-center"
            >
              {t('tools.inputRightClick')}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

export default AccessiblePointerPad;
