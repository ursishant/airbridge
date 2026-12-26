import { useCallback, useEffect, useId, useState } from 'react';
import type { MouseEvent, RefObject } from 'react';
import { useFocusTransition, type FocusTransitionScheduler } from './useFocusTransition.ts';

export interface DisclosureTriggerOverrides {
  onClick?: (event: MouseEvent<HTMLButtonElement>) => void;
}

export interface DisclosureTriggerProps {
  type: 'button';
  'aria-expanded': boolean;
  'aria-controls'?: string;
  onClick: (event: MouseEvent<HTMLButtonElement>) => void;
}

export interface DisclosurePanelProps {
  id: string;
}

export interface GetDisclosureTriggerPropsOptions {
  isOpen: boolean;
  panelId: string;
  onToggle: () => void;
  onClick?: (event: MouseEvent<HTMLButtonElement>) => void;
}

export function getDisclosureTriggerProps({
  isOpen,
  panelId,
  onToggle,
  onClick,
}: GetDisclosureTriggerPropsOptions): DisclosureTriggerProps {
  return {
    type: 'button',
    'aria-expanded': isOpen,
    'aria-controls': isOpen ? panelId : undefined,
    onClick: (event: MouseEvent<HTMLButtonElement>) => {
      onClick?.(event);
      if (!event.defaultPrevented) {
        onToggle();
      }
    },
  };
}

export function getDisclosurePanelProps(panelId: string): DisclosurePanelProps {
  return {
    id: panelId,
  };
}

export interface DisclosureEscapeHandlerOptions {
  onClose: () => void;
  getTriggerElement: () => HTMLElement | null | undefined;
  scheduleFocus: FocusTransitionScheduler['scheduleFocus'];
}

export function createDisclosureEscapeHandler({
  onClose,
  getTriggerElement,
  scheduleFocus,
}: DisclosureEscapeHandlerOptions): (event: Pick<KeyboardEvent, 'key' | 'defaultPrevented' | 'preventDefault'>) => void {
  return (event) => {
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    event.preventDefault();
    onClose();
    scheduleFocus(getTriggerElement);
  };
}

export interface UseDisclosureOptions {
  isOpen?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (nextOpen: boolean) => void;
  panelId?: string;
  restoreFocusOnEscape?: boolean;
  triggerRef?: RefObject<HTMLButtonElement | null>;
}

export interface UseDisclosureResult {
  isOpen: boolean;
  panelId: string;
  setIsOpen: (nextOpen: boolean) => void;
  open: () => void;
  close: () => void;
  toggle: () => void;
  getTriggerProps: (overrides?: DisclosureTriggerOverrides) => DisclosureTriggerProps;
  getPanelProps: () => DisclosurePanelProps;
}

export function useDisclosure({
  isOpen: controlledOpen,
  defaultOpen = false,
  onOpenChange,
  panelId: explicitPanelId,
  restoreFocusOnEscape = false,
  triggerRef,
}: UseDisclosureOptions = {}): UseDisclosureResult {
  const generatedId = useId();
  const panelId = explicitPanelId ?? `${generatedId}-panel`;
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen);
  const isControlled = controlledOpen !== undefined;
  const isOpen = isControlled ? controlledOpen : uncontrolledOpen;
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

  const open = useCallback(() => {
    setIsOpen(true);
  }, [setIsOpen]);

  const close = useCallback(() => {
    setIsOpen(false);
  }, [setIsOpen]);

  const toggle = useCallback(() => {
    setIsOpen(!isOpen);
  }, [isOpen, setIsOpen]);

  useEffect(() => {
    if (!isOpen || !restoreFocusOnEscape) return;
    const handleKeyDown = createDisclosureEscapeHandler({
      onClose: close,
      getTriggerElement: () => triggerRef?.current,
      scheduleFocus,
    });
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [close, isOpen, restoreFocusOnEscape, scheduleFocus, triggerRef]);

  const getTriggerProps = useCallback(
    (overrides?: DisclosureTriggerOverrides): DisclosureTriggerProps =>
      getDisclosureTriggerProps({
        isOpen,
        panelId,
        onToggle: toggle,
        onClick: overrides?.onClick,
      }),
    [isOpen, panelId, toggle]
  );

  const getPanelProps = useCallback(
    (): DisclosurePanelProps => getDisclosurePanelProps(panelId),
    [panelId]
  );

  return {
    isOpen,
    panelId,
    setIsOpen,
    open,
    close,
    toggle,
    getTriggerProps,
    getPanelProps,
  };
}
