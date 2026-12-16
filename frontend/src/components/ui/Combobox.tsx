import React, { createContext, useContext, useId } from 'react';

interface ComboboxContextValue {
  open: boolean;
  listboxId: string;
  activeValue: string | null;
  getOptionId: (value: string) => string;
}

const ComboboxContext = createContext<ComboboxContextValue | null>(null);

function useComboboxContext(componentName: string): ComboboxContextValue {
  const ctx = useContext(ComboboxContext);
  if (!ctx) {
    throw new Error(`${componentName} must be used within a <Combobox> component.`);
  }
  return ctx;
}

function toSafeIdSegment(value: string): string {
  return encodeURIComponent(value).replace(/%/g, '_');
}

export interface ComboboxProps {
  open: boolean;
  activeValue: string | null;
  idPrefix?: string;
  children: React.ReactNode;
}

export const Combobox: React.FC<ComboboxProps> = ({
  open,
  activeValue,
  idPrefix,
  children,
}) => {
  const reactId = useId();
  const baseId = idPrefix ? `${idPrefix}-${reactId}` : reactId;
  const listboxId = `${baseId}-listbox`;

  const contextValue: ComboboxContextValue = {
    open,
    listboxId,
    activeValue,
    getOptionId: (value) => `${baseId}-option-${toSafeIdSegment(value)}`,
  };

  return (
    <ComboboxContext.Provider value={contextValue}>
      {children}
    </ComboboxContext.Provider>
  );
};

export interface ComboboxInputProps
  extends Omit<
    React.InputHTMLAttributes<HTMLInputElement>,
    'role' | 'aria-autocomplete' | 'aria-expanded' | 'aria-controls' | 'aria-activedescendant'
  > {
  inputRef?: React.Ref<HTMLInputElement>;
}

export const ComboboxInput: React.FC<ComboboxInputProps> = ({
  inputRef,
  ...rest
}) => {
  const { open, listboxId, activeValue, getOptionId } = useComboboxContext('ComboboxInput');
  const activeDescendantId =
    open && activeValue !== null ? getOptionId(activeValue) : undefined;

  return (
    <input
      ref={inputRef}
      role="combobox"
      aria-autocomplete="list"
      aria-expanded={open}
      aria-controls={open ? listboxId : undefined}
      aria-activedescendant={activeDescendantId}
      {...rest}
    />
  );
};

export interface ComboboxListProps
  extends Omit<React.HTMLAttributes<HTMLDivElement>, 'role' | 'id'> {
  'aria-label'?: string;
  'aria-labelledby'?: string;
}

export const ComboboxList: React.FC<ComboboxListProps> = ({
  children,
  ...rest
}) => {
  const { listboxId } = useComboboxContext('ComboboxList');

  return (
    <div role="listbox" id={listboxId} {...rest}>
      {children}
    </div>
  );
};

export interface ComboboxOptionProps
  extends Omit<
    React.ButtonHTMLAttributes<HTMLButtonElement>,
    'role' | 'type' | 'id' | 'aria-selected'
  > {
  value: string;
}

export const ComboboxOption: React.FC<ComboboxOptionProps> = ({
  value,
  children,
  ...rest
}) => {
  const { activeValue, getOptionId } = useComboboxContext('ComboboxOption');
  const isSelected = activeValue === value;

  return (
    <button
      type="button"
      role="option"
      id={getOptionId(value)}
      aria-selected={isSelected}
      tabIndex={-1}
      {...rest}
    >
      {children}
    </button>
  );
};
