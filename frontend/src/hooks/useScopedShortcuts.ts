import { useEffect, useRef, type RefObject } from 'react';

export type ScopedShortcutHandler = (event: KeyboardEvent) => void;

export interface UseScopedShortcutsOptions {
  /** Container ref whose subtree must contain `document.activeElement` for shortcuts to fire. */
  containerRef: RefObject<HTMLElement | null>;
  /** Map of lowercase key values (e.g. 'k', 'm', ' ') to shortcut handlers. */
  shortcuts: Record<string, ScopedShortcutHandler>;
  /** Optional flag allowing callers to disable single-character shortcuts (WCAG 2.2 SC 2.1.4). Defaults to true. */
  enabled?: boolean;
}

const NON_TEXT_INPUT_TYPES = new Set([
  'button',
  'checkbox',
  'color',
  'file',
  'hidden',
  'image',
  'radio',
  'range',
  'reset',
  'submit',
]);

interface EditableLikeTarget {
  tagName?: string;
  type?: string;
  isContentEditable?: boolean;
  getAttribute?: (name: string) => string | null;
}

/**
 * Returns true when the event target or active element is an editable text control
 * where single-character shortcuts must not intercept typing.
 */
export function isEditableElement(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as EditableLikeTarget;
  if (el.isContentEditable) return true;
  const tag = el.tagName?.toUpperCase();
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag === 'INPUT') {
    const inputType = (el.type || 'text').toLowerCase();
    return !NON_TEXT_INPUT_TYPES.has(inputType);
  }
  const role = el.getAttribute?.('role');
  if (role === 'textbox' || role === 'searchbox' || role === 'combobox') {
    return true;
  }
  return false;
}

export interface ScopedShortcutCheckInput {
  enabled: boolean;
  containerContainsActive: boolean;
  shiftKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  target: EventTarget | null;
  activeElement: EventTarget | null;
}

/**
 * Pure decision helper for WCAG 2.2 SC 2.1.4 scoped single-character shortcuts.
 */
export function shouldTriggerScopedShortcut(input: ScopedShortcutCheckInput): boolean {
  if (!input.enabled) return false;
  if (!input.containerContainsActive) return false;
  if (input.shiftKey || input.ctrlKey || input.altKey || input.metaKey) return false;
  if (isEditableElement(input.target) || isEditableElement(input.activeElement)) return false;
  return true;
}

/**
 * Binds single-character keyboard shortcuts strictly to a focusable container ref
 * per WCAG 2.2 SC 2.1.4 Character Key Shortcuts (Technique G217).
 *
 * Shortcuts only fire when `enabled` is true, `containerRef.current.contains(document.activeElement)`
 * holds, no modifier key (`Shift`, `Ctrl`, `Alt`, `Meta`) is pressed, and focus is not in an
 * editable text element.
 */
export function useScopedShortcuts({
  containerRef,
  shortcuts,
  enabled = true,
}: UseScopedShortcutsOptions): void {
  const shortcutsRef = useRef(shortcuts);

  useEffect(() => {
    shortcutsRef.current = shortcuts;
  });

  useEffect(() => {
    if (!enabled) return;
    const container = containerRef.current;
    if (!container) return;

    const onKeyDown = (event: KeyboardEvent) => {
      const currentContainer = containerRef.current;
      const activeElement = typeof document !== 'undefined' ? document.activeElement : null;
      const containerContainsActive = Boolean(
        currentContainer && activeElement && currentContainer.contains(activeElement)
      );

      if (
        !shouldTriggerScopedShortcut({
          enabled: true,
          containerContainsActive,
          shiftKey: event.shiftKey,
          ctrlKey: event.ctrlKey,
          altKey: event.altKey,
          metaKey: event.metaKey,
          target: event.target,
          activeElement,
        })
      ) {
        return;
      }

      const key = event.key.toLowerCase();
      const handler = shortcutsRef.current[key];
      if (handler) {
        handler(event);
      }
    };

    container.addEventListener('keydown', onKeyDown);
    return () => container.removeEventListener('keydown', onKeyDown);
  }, [containerRef, enabled]);
}
