import React, { createContext, useContext, useId } from 'react';

interface DisclosureContextValue {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  panelId: string;
}

const DisclosureContext = createContext<DisclosureContextValue | null>(null);

function useDisclosureContext(componentName: string): DisclosureContextValue {
  const ctx = useContext(DisclosureContext);
  if (!ctx) {
    throw new Error(`${componentName} must be used within a <Disclosure> component.`);
  }
  return ctx;
}

export interface DisclosureProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  idPrefix?: string;
  children: React.ReactNode;
}

export const Disclosure: React.FC<DisclosureProps> = ({
  open,
  onOpenChange,
  idPrefix,
  children,
}) => {
  const reactId = useId();
  const panelId = idPrefix ? `${idPrefix}-${reactId}-panel` : `${reactId}-panel`;

  return (
    <DisclosureContext.Provider value={{ open, onOpenChange, panelId }}>
      {children}
    </DisclosureContext.Provider>
  );
};

export interface DisclosureTriggerProps
  extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'type' | 'aria-expanded' | 'aria-controls'> {}

export const DisclosureTrigger: React.FC<DisclosureTriggerProps> = ({
  onClick,
  disabled,
  children,
  ...rest
}) => {
  const { open, onOpenChange, panelId } = useDisclosureContext('DisclosureTrigger');

  return (
    <button
      type="button"
      aria-expanded={open}
      aria-controls={open ? panelId : undefined}
      disabled={disabled}
      onClick={(event) => {
        onClick?.(event);
        if (!event.defaultPrevented && !disabled) {
          onOpenChange(!open);
        }
      }}
      {...rest}
    >
      {children}
    </button>
  );
};

export interface DisclosureContentProps extends Omit<React.HTMLAttributes<HTMLDivElement>, 'id'> {}

export const DisclosureContent: React.FC<DisclosureContentProps> = ({
  children,
  ...rest
}) => {
  const { panelId } = useDisclosureContext('DisclosureContent');

  return (
    <div id={panelId} {...rest}>
      {children}
    </div>
  );
};
