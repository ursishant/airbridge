import { useEffect, useRef } from 'react';
import type { RefObject } from 'react';

export interface UsePopoverDismissalOptions {
  /** Whether the popover is currently open (defaults to true for conditionally mounted popovers). */
  isOpen?: boolean;
  /** Ref to the popover container element. */
  containerRef: RefObject<HTMLElement | null>;
  /** Callback invoked when the popover is dismissed via Escape or outside pointer-down. */
  onDismiss: () => void;
  /** Optional ref to the trigger element that opened the popover. Falls back to document.activeElement on open. */
  triggerRef?: RefObject<HTMLElement | null>;
  /** Optional ref to the element that should receive initial focus when the popover opens. */
  initialFocusRef?: RefObject<HTMLElement | null>;
  /** When true and initialFocusRef points to an input or textarea, selects its text on initial focus. */
  selectInitialFocus?: boolean;
  /** Whether to restore focus to the trigger on keyboard/action dismissal (defaults to true). */
  restoreFocus?: boolean;
}

function isFocusableTrigger(el: HTMLElement | null): el is HTMLElement {
  return Boolean(
    el &&
      el.isConnected &&
      !el.hasAttribute('disabled') &&
      !el.closest('[inert]') &&
      !el.closest('[hidden]')
  );
}

/**
 * Shared dismissal and focus-restoration hook for non-modal popovers.
 *
 * - Focuses `initialFocusRef` when opened (optionally selecting input text).
 * - Handles `Escape` on both the popover container and `document` with
 *   `preventDefault()` and `stopPropagation()` so parent disclosure panels
 *   (e.g. Dynamic Island) do not also dismiss.
 * - Dismisses on outside `pointerdown` without stealing focus away from the
 *   clicked external control.
 * - Restores focus to `triggerRef` (or the previously active element captured
 *   on open) when dismissed via keyboard or form actions.
 */
export function usePopoverDismissal({
  isOpen = true,
  containerRef,
  onDismiss,
  triggerRef,
  initialFocusRef,
  selectInitialFocus = false,
  restoreFocus = true,
}: UsePopoverDismissalOptions): void {
  const onDismissRef = useRef(onDismiss);
  const suppressFocusRestoreRef = useRef(false);

  useEffect(() => {
    onDismissRef.current = onDismiss;
  }, [onDismiss]);

  useEffect(() => {
    if (!isOpen) return;

    // Capture trigger before moving focus into the popover
    const activeAtOpen =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const capturedTrigger = triggerRef?.current ?? activeAtOpen;
    suppressFocusRestoreRef.current = false;

    const initialTarget = initialFocusRef?.current;
    if (initialTarget) {
      initialTarget.focus({ preventScroll: true });
      if (
        selectInitialFocus &&
        (initialTarget instanceof HTMLInputElement || initialTarget instanceof HTMLTextAreaElement)
      ) {
        initialTarget.select();
      }
    }

    const resolveTrigger = (): HTMLElement | null => triggerRef?.current ?? capturedTrigger;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      suppressFocusRestoreRef.current = false;
      onDismissRef.current();
    };

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (containerRef.current?.contains(target)) return;
      // Ignore pointer-down on the opening trigger itself so toggle buttons close cleanly without reopening
      const triggerEl = resolveTrigger();
      if (triggerEl && triggerEl.contains(target)) return;

      suppressFocusRestoreRef.current = true;
      onDismissRef.current();
    };

    const containerEl = containerRef.current;
    containerEl?.addEventListener('keydown', handleKeyDown);
    document.addEventListener('keydown', handleKeyDown);
    document.addEventListener('pointerdown', handlePointerDown);

    return () => {
      containerEl?.removeEventListener('keydown', handleKeyDown);
      document.removeEventListener('keydown', handleKeyDown);
      document.removeEventListener('pointerdown', handlePointerDown);

      if (restoreFocus && !suppressFocusRestoreRef.current) {
        const triggerEl = resolveTrigger();
        if (isFocusableTrigger(triggerEl)) {
          triggerEl.focus({ preventScroll: true });
        }
      }
    };
  }, [isOpen, containerRef, triggerRef, initialFocusRef, selectInitialFocus, restoreFocus]);
}
