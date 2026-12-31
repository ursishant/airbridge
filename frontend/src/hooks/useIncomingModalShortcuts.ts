import { useEffect, useRef, type RefObject } from 'react';

export const INCOMING_MODAL_EDITABLE_TARGET_SELECTOR =
  'input, textarea, select, [contenteditable=""], [contenteditable="true"]';
export const INCOMING_MODAL_LINK_TARGET_SELECTOR = 'a[href], [role="link"]';
export const INCOMING_MODAL_BUTTON_TARGET_SELECTOR = 'button, [role="button"]';

export interface IncomingModalKeyDownEventLike {
  key: string;
  defaultPrevented: boolean;
  isComposing: boolean;
  repeat: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  target: EventTarget | null;
  preventDefault: () => void;
}

export interface IncomingModalShortcutHandlerOptions {
  canAccept: boolean;
  acceptButton: HTMLElement | null;
  onAccept: () => void | Promise<void>;
  onEscape?: () => void | Promise<void>;
}

export interface UseIncomingModalShortcutsOptions {
  enabled: boolean;
  canAccept?: boolean;
  acceptButtonRef: RefObject<HTMLElement | null>;
  onAccept: () => void | Promise<void>;
  onEscape?: () => void | Promise<void>;
}

function asHtmlElement(target: EventTarget | null): HTMLElement | null {
  if (typeof HTMLElement !== 'undefined') {
    return target instanceof HTMLElement ? target : null;
  }
  if (
    target &&
    typeof target === 'object' &&
    'closest' in target &&
    typeof (target as HTMLElement).closest === 'function'
  ) {
    return target as HTMLElement;
  }
  return null;
}

export function isIncomingModalEditableTarget(target: EventTarget | null): boolean {
  const element = asHtmlElement(target);
  if (!element) return false;
  return (
    element.isContentEditable ||
    Boolean(element.closest(INCOMING_MODAL_EDITABLE_TARGET_SELECTOR))
  );
}

export function handleIncomingModalKeyDown(
  event: IncomingModalKeyDownEventLike,
  options: IncomingModalShortcutHandlerOptions
): 'accept' | 'escape' | null {
  if (event.defaultPrevented || event.isComposing || event.repeat) return null;
  if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return null;
  if (isIncomingModalEditableTarget(event.target)) return null;

  if (event.key === 'Escape') {
    if (!options.onEscape) return null;
    event.preventDefault();
    void options.onEscape();
    return 'escape';
  }

  if (event.key === 'Enter') {
    if (!options.canAccept) return null;
    const target = asHtmlElement(event.target);
    if (target) {
      if (target.closest(INCOMING_MODAL_LINK_TARGET_SELECTOR)) return null;
      const button = target.closest(INCOMING_MODAL_BUTTON_TARGET_SELECTOR);
      if (button && button !== options.acceptButton) return null;
    }
    event.preventDefault();
    void options.onAccept();
    return 'accept';
  }

  return null;
}

export function useIncomingModalShortcuts({
  enabled,
  canAccept = true,
  acceptButtonRef,
  onAccept,
  onEscape,
}: UseIncomingModalShortcutsOptions): void {
  const onAcceptRef = useRef(onAccept);
  const onEscapeRef = useRef(onEscape);

  useEffect(() => {
    onAcceptRef.current = onAccept;
    onEscapeRef.current = onEscape;
  });

  useEffect(() => {
    if (!enabled) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      handleIncomingModalKeyDown(event, {
        canAccept,
        acceptButton: acceptButtonRef.current,
        onAccept: () => onAcceptRef.current(),
        onEscape: onEscapeRef.current ? () => onEscapeRef.current?.() : undefined,
      });
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [acceptButtonRef, canAccept, enabled]);
}
