import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type {
  FocusEvent as ReactFocusEvent,
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  Ref,
} from 'react';
import {
  focusElement,
  getEnabledMenuItems,
} from '../utils/focusManagement.ts';
import { useFocusTransition } from './useFocusTransition.ts';

export type MenuInitialFocus = 'first' | 'last';

export interface CloseMenuOptions {
  restoreFocus?: boolean;
}

export interface MenuTriggerOverrides {
  ref?: Ref<HTMLButtonElement>;
  onClick?: (event: ReactMouseEvent<HTMLButtonElement>) => void;
  onKeyDown?: (event: ReactKeyboardEvent<HTMLButtonElement>) => void;
}

export interface MenuContainerOverrides {
  ref?: Ref<HTMLDivElement>;
  onKeyDown?: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
}

export interface MenuTriggerProps {
  ref: (el: HTMLButtonElement | null) => void;
  id: string;
  type: 'button';
  'aria-haspopup': 'menu';
  'aria-expanded': boolean;
  'aria-controls'?: string;
  onClick: (event: ReactMouseEvent<HTMLButtonElement>) => void;
  onKeyDown: (event: ReactKeyboardEvent<HTMLButtonElement>) => void;
}

export interface MenuContainerProps {
  ref: (el: HTMLDivElement | null) => void;
  id: string;
  role: 'menu';
  'aria-labelledby'?: string;
  onKeyDown: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
}

export interface GetMenuTriggerPropsOptions {
  triggerId: string;
  menuId: string;
  isOpen: boolean;
  onToggle: () => void;
  onOpenWithFocus: (initialFocus: MenuInitialFocus) => void;
  onRef?: (el: HTMLButtonElement | null) => void;
  onClick?: (event: ReactMouseEvent<HTMLButtonElement>) => void;
  onKeyDown?: (event: ReactKeyboardEvent<HTMLButtonElement>) => void;
}

export interface GetMenuContainerPropsOptions {
  menuId: string;
  triggerId?: string;
  onRef?: (el: HTMLDivElement | null) => void;
  onNavigateKeyDown: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
  onKeyDown?: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
}

function assignRef<T>(ref: Ref<T> | undefined, value: T | null): void {
  if (!ref) return;
  if (typeof ref === 'function') {
    ref(value);
    return;
  }
  (ref as { current: T | null }).current = value;
}

export function getMenuTriggerProps({
  triggerId,
  menuId,
  isOpen,
  onToggle,
  onOpenWithFocus,
  onRef,
  onClick,
  onKeyDown,
}: GetMenuTriggerPropsOptions): MenuTriggerProps {
  return {
    ref: (el: HTMLButtonElement | null) => {
      onRef?.(el);
    },
    id: triggerId,
    type: 'button',
    'aria-haspopup': 'menu',
    'aria-expanded': isOpen,
    'aria-controls': isOpen ? menuId : undefined,
    onClick: (event: ReactMouseEvent<HTMLButtonElement>) => {
      onClick?.(event);
      if (!event.defaultPrevented) {
        onToggle();
      }
    },
    onKeyDown: (event: ReactKeyboardEvent<HTMLButtonElement>) => {
      onKeyDown?.(event);
      if (event.defaultPrevented) return;
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        onOpenWithFocus('first');
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        onOpenWithFocus('last');
      }
    },
  };
}

export function getMenuContainerProps({
  menuId,
  triggerId,
  onRef,
  onNavigateKeyDown,
  onKeyDown,
}: GetMenuContainerPropsOptions): MenuContainerProps {
  const props: MenuContainerProps = {
    ref: (el: HTMLDivElement | null) => {
      onRef?.(el);
    },
    id: menuId,
    role: 'menu',
    onKeyDown: (event: ReactKeyboardEvent<HTMLDivElement>) => {
      onKeyDown?.(event);
      if (!event.defaultPrevented) {
        onNavigateKeyDown(event);
      }
    },
  };
  if (triggerId) {
    props['aria-labelledby'] = triggerId;
  }
  return props;
}

export interface MenuWrapperOverrides {
  ref?: Ref<HTMLDivElement>;
  onBlur?: (event: ReactFocusEvent<HTMLDivElement>) => void;
}

export interface MenuWrapperProps {
  ref: (el: HTMLDivElement | null) => void;
  onBlur?: (event: ReactFocusEvent<HTMLDivElement>) => void;
}

export interface GetMenuWrapperPropsOptions {
  isOpen: boolean;
  dismissOnFocusOut: boolean;
  onCloseOnFocusOut: () => void;
  onRef?: (el: HTMLDivElement | null) => void;
  onBlur?: (event: ReactFocusEvent<HTMLDivElement>) => void;
}

export interface MenuContainerLike {
  contains: (node: Node | null) => boolean;
}

export function shouldCloseMenuOnFocusOut(
  container: MenuContainerLike | null,
  relatedTarget: EventTarget | null
): boolean {
  if (!container || !relatedTarget) return true;
  if (typeof Node !== 'undefined' && !(relatedTarget instanceof Node)) {
    return true;
  }
  return !container.contains(relatedTarget as Node);
}

export function getMenuWrapperProps({
  isOpen,
  dismissOnFocusOut,
  onCloseOnFocusOut,
  onRef,
  onBlur,
}: GetMenuWrapperPropsOptions): MenuWrapperProps {
  const props: MenuWrapperProps = {
    ref: (el: HTMLDivElement | null) => {
      onRef?.(el);
    },
  };
  if (dismissOnFocusOut || onBlur) {
    props.onBlur = (event: ReactFocusEvent<HTMLDivElement>) => {
      onBlur?.(event);
      if (
        dismissOnFocusOut &&
        isOpen &&
        !event.defaultPrevented &&
        shouldCloseMenuOnFocusOut(event.currentTarget, event.relatedTarget)
      ) {
        onCloseOnFocusOut();
      }
    };
  }
  return props;
}

export interface NavigateMenuItemsOptions {
  dismissOnTab?: boolean;
}

export function navigateMenuItems(
  key: string,
  items: readonly HTMLElement[],
  activeElement: Element | null,
  options: NavigateMenuItemsOptions = {}
): { handled: boolean; nextItem: HTMLElement | null; dismiss: boolean } {
  const { dismissOnTab = false } = options;

  if (key === 'Escape') {
    return { handled: true, nextItem: null, dismiss: true };
  }
  if (dismissOnTab && key === 'Tab') {
    return { handled: false, nextItem: null, dismiss: true };
  }
  if (items.length === 0) {
    return { handled: false, nextItem: null, dismiss: false };
  }

  const currentIndex = activeElement ? items.indexOf(activeElement as HTMLElement) : -1;

  if (key === 'ArrowDown') {
    const nextIndex = currentIndex === -1 ? 0 : (currentIndex + 1) % items.length;
    return { handled: true, nextItem: items[nextIndex] ?? null, dismiss: false };
  }
  if (key === 'ArrowUp') {
    const nextIndex =
      currentIndex === -1 ? items.length - 1 : (currentIndex - 1 + items.length) % items.length;
    return { handled: true, nextItem: items[nextIndex] ?? null, dismiss: false };
  }
  if (key === 'Home') {
    return { handled: true, nextItem: items[0] ?? null, dismiss: false };
  }
  if (key === 'End') {
    return { handled: true, nextItem: items[items.length - 1] ?? null, dismiss: false };
  }

  return { handled: false, nextItem: null, dismiss: false };
}

export interface UseMenuButtonOptions {
  isOpen?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (nextOpen: boolean) => void;
  menuId?: string;
  triggerId?: string;
  /** When true, omits aria-labelledby on the menu (use when providing aria-label directly). */
  omitAriaLabelledBy?: boolean;
  /** When true, aria-disabled="true" menuitems remain focusable during keyboard navigation. */
  includeAriaDisabled?: boolean;
  /** When true, pressing Tab inside the menu dismisses it without preventing default navigation. */
  dismissOnTab?: boolean;
  /** When true, moving focus outside the menu wrapper container dismisses the menu. */
  dismissOnFocusOut?: boolean;
}

export interface UseMenuButtonResult {
  isOpen: boolean;
  menuId: string;
  triggerId: string;
  open: (initialFocus?: MenuInitialFocus) => void;
  close: (options?: CloseMenuOptions) => void;
  toggle: () => void;
  getTriggerProps: (overrides?: MenuTriggerOverrides) => MenuTriggerProps;
  getMenuProps: (overrides?: MenuContainerOverrides) => MenuContainerProps;
  getWrapperProps: (overrides?: MenuWrapperOverrides) => MenuWrapperProps;
}

export function useMenuButton({
  isOpen: controlledOpen,
  defaultOpen = false,
  onOpenChange,
  menuId: explicitMenuId,
  triggerId: explicitTriggerId,
  omitAriaLabelledBy = false,
  includeAriaDisabled = false,
  dismissOnTab = false,
  dismissOnFocusOut = false,
}: UseMenuButtonOptions = {}): UseMenuButtonResult {
  const generatedId = useId();
  const menuId = explicitMenuId ?? `${generatedId}-menu`;
  const triggerId = explicitTriggerId ?? `${generatedId}-trigger`;

  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen);
  const isControlled = controlledOpen !== undefined;
  const isOpen = isControlled ? controlledOpen : uncontrolledOpen;

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const pendingFocusRef = useRef<MenuInitialFocus | null>(null);
  const { scheduleFocus } = useFocusTransition();

  const setIsOpen = useCallback(
    (nextOpen: boolean) => {
      if (!isControlled) {
        setUncontrolledOpen(nextOpen);
      }
      onOpenChange?.(nextOpen);
    },
    [isControlled, onOpenChange]
  );

  const focusMenuItem = useCallback(
    (position: MenuInitialFocus) => {
      scheduleFocus(
        () => {
          const menuEl = menuRef.current;
          if (!menuEl) return null;
          const items = getEnabledMenuItems(menuEl, { includeAriaDisabled });
          if (items.length === 0) return menuEl;
          return position === 'last' ? items[items.length - 1] : items[0];
        },
        { allowProgrammaticTabIndex: true }
      );
    },
    [includeAriaDisabled, scheduleFocus]
  );

  const open = useCallback(
    (initialFocus: MenuInitialFocus = 'first') => {
      if (isOpen) {
        focusMenuItem(initialFocus);
        return;
      }
      pendingFocusRef.current = initialFocus;
      setIsOpen(true);
    },
    [focusMenuItem, isOpen, setIsOpen]
  );

  const close = useCallback(
    ({ restoreFocus = false }: CloseMenuOptions = {}) => {
      pendingFocusRef.current = null;
      setIsOpen(false);
      if (restoreFocus) {
        scheduleFocus(() => triggerRef.current);
      }
    },
    [scheduleFocus, setIsOpen]
  );

  const toggle = useCallback(() => {
    if (isOpen) {
      close({ restoreFocus: false });
    } else {
      open('first');
    }
  }, [close, isOpen, open]);

  useEffect(() => {
    if (!isOpen) {
      pendingFocusRef.current = null;
      return;
    }

    const pendingFocus = pendingFocusRef.current;
    if (pendingFocus) {
      pendingFocusRef.current = null;
      focusMenuItem(pendingFocus);
    }

    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (
        (menuRef.current && target && menuRef.current.contains(target)) ||
        (triggerRef.current && target && triggerRef.current.contains(target))
      ) {
        return;
      }
      close({ restoreFocus: false });
    };

    const handleDocumentKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        close({ restoreFocus: true });
      }
    };

    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleDocumentKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleDocumentKeyDown);
    };
  }, [close, focusMenuItem, isOpen]);

  const handleMenuNavigateKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      const items = getEnabledMenuItems(event.currentTarget, { includeAriaDisabled });
      const result = navigateMenuItems(
        event.key,
        items,
        typeof document !== 'undefined' ? document.activeElement : null,
        { dismissOnTab }
      );

      if (result.dismiss) {
        if (result.handled) {
          event.preventDefault();
          event.stopPropagation();
        }
        close({ restoreFocus: result.handled });
        return;
      }
      if (!result.handled) return;
      event.preventDefault();
      if (result.nextItem) {
        focusElement(result.nextItem);
      }
    },
    [close, dismissOnTab, includeAriaDisabled]
  );

  const getTriggerProps = useCallback(
    (overrides?: MenuTriggerOverrides): MenuTriggerProps =>
      getMenuTriggerProps({
        triggerId,
        menuId,
        isOpen,
        onToggle: toggle,
        onOpenWithFocus: open,
        onRef: (el) => {
          triggerRef.current = el;
          assignRef(overrides?.ref, el);
        },
        onClick: overrides?.onClick,
        onKeyDown: overrides?.onKeyDown,
      }),
    [isOpen, menuId, open, toggle, triggerId]
  );

  const getMenuProps = useCallback(
    (overrides?: MenuContainerOverrides): MenuContainerProps =>
      getMenuContainerProps({
        menuId,
        triggerId: omitAriaLabelledBy ? undefined : triggerId,
        onRef: (el) => {
          menuRef.current = el;
          assignRef(overrides?.ref, el);
        },
        onNavigateKeyDown: handleMenuNavigateKeyDown,
        onKeyDown: overrides?.onKeyDown,
      }),
    [handleMenuNavigateKeyDown, menuId, omitAriaLabelledBy, triggerId]
  );

  const getWrapperProps = useCallback(
    (overrides?: MenuWrapperOverrides): MenuWrapperProps =>
      getMenuWrapperProps({
        isOpen,
        dismissOnFocusOut,
        onCloseOnFocusOut: () => close({ restoreFocus: false }),
        onRef: (el) => {
          assignRef(overrides?.ref, el);
        },
        onBlur: overrides?.onBlur,
      }),
    [close, dismissOnFocusOut, isOpen]
  );

  return {
    isOpen,
    menuId,
    triggerId,
    open,
    close,
    toggle,
    getTriggerProps,
    getMenuProps,
    getWrapperProps,
  };
}
