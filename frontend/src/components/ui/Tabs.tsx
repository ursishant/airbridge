import React, { createContext, useContext, useId, useRef } from 'react';

interface TabsContextValue {
  value: string;
  onValueChange: (value: string) => void;
  getTabId: (value: string) => string;
  getPanelId: (value: string) => string;
}

const TabsContext = createContext<TabsContextValue | null>(null);

function useTabsContext(componentName: string): TabsContextValue {
  const ctx = useContext(TabsContext);
  if (!ctx) {
    throw new Error(`${componentName} must be used within a <Tabs> component.`);
  }
  return ctx;
}

function toSafeIdSegment(value: string): string {
  return encodeURIComponent(value).replace(/%/g, '_');
}

export interface TabsProps<T extends string = string> {
  value: T;
  onValueChange: (value: T) => void;
  idPrefix?: string;
  children: React.ReactNode;
}

export function Tabs<T extends string = string>({
  value,
  onValueChange,
  idPrefix,
  children,
}: TabsProps<T>) {
  const reactId = useId();
  const baseId = idPrefix ? `${idPrefix}-${reactId}` : reactId;

  const contextValue: TabsContextValue = {
    value,
    onValueChange: (next) => onValueChange(next as T),
    getTabId: (tabValue) => `${baseId}-tab-${toSafeIdSegment(tabValue)}`,
    getPanelId: (tabValue) => `${baseId}-panel-${toSafeIdSegment(tabValue)}`,
  };

  return <TabsContext.Provider value={contextValue}>{children}</TabsContext.Provider>;
}

export interface TabListProps extends Omit<React.HTMLAttributes<HTMLDivElement>, 'role'> {
  'aria-label'?: string;
  'aria-labelledby'?: string;
}

export const TabList: React.FC<TabListProps> = ({
  onKeyDown,
  children,
  ...rest
}) => {
  const { onValueChange } = useTabsContext('TabList');
  const listRef = useRef<HTMLDivElement | null>(null);

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    onKeyDown?.(event);
    if (event.defaultPrevented) return;

    const listEl = listRef.current;
    if (!listEl) return;

    const tabs = Array.from(
      listEl.querySelectorAll<HTMLButtonElement>('[role="tab"]:not([disabled])')
    );
    if (tabs.length === 0) return;

    const currentIndex = tabs.findIndex((tab) => tab === document.activeElement);
    let nextIndex = -1;

    switch (event.key) {
      case 'ArrowRight':
        nextIndex = currentIndex === -1 ? 0 : (currentIndex + 1) % tabs.length;
        break;
      case 'ArrowLeft':
        nextIndex =
          currentIndex === -1
            ? tabs.length - 1
            : (currentIndex - 1 + tabs.length) % tabs.length;
        break;
      case 'Home':
        nextIndex = 0;
        break;
      case 'End':
        nextIndex = tabs.length - 1;
        break;
      default:
        return;
    }

    event.preventDefault();
    const nextTab = tabs[nextIndex];
    if (!nextTab) return;

    nextTab.focus();
    const nextValue = nextTab.dataset.tabValue;
    if (nextValue !== undefined) {
      onValueChange(nextValue);
    }
  };

  return (
    <div
      ref={listRef}
      role="tablist"
      aria-orientation="horizontal"
      onKeyDown={handleKeyDown}
      {...rest}
    >
      {children}
    </div>
  );
};

export interface TabRenderState {
  isSelected: boolean;
}

export interface TabProps
  extends Omit<
    React.ButtonHTMLAttributes<HTMLButtonElement>,
    'role' | 'type' | 'className' | 'style' | 'children'
  > {
  value: string;
  className?: string | ((state: TabRenderState) => string);
  style?: React.CSSProperties | ((state: TabRenderState) => React.CSSProperties);
  indicator?: React.ReactNode;
  children: React.ReactNode | ((state: TabRenderState) => React.ReactNode);
}

export const Tab: React.FC<TabProps> = ({
  value,
  className,
  style,
  indicator,
  children,
  onClick,
  disabled,
  ...rest
}) => {
  const { value: activeValue, onValueChange, getTabId, getPanelId } = useTabsContext('Tab');
  const isSelected = activeValue === value;
  const state: TabRenderState = { isSelected };

  const resolvedClassName =
    typeof className === 'function' ? className(state) : className;
  const resolvedStyle =
    typeof style === 'function' ? style(state) : style;
  const resolvedChildren =
    typeof children === 'function' ? children(state) : children;

  return (
    <button
      type="button"
      role="tab"
      id={getTabId(value)}
      data-tab-value={value}
      aria-selected={isSelected}
      aria-controls={isSelected ? getPanelId(value) : undefined}
      tabIndex={isSelected ? 0 : -1}
      disabled={disabled}
      onClick={(event) => {
        onClick?.(event);
        if (!event.defaultPrevented && !disabled) {
          onValueChange(value);
        }
      }}
      className={resolvedClassName}
      style={resolvedStyle}
      {...rest}
    >
      {isSelected && indicator}
      {resolvedChildren}
    </button>
  );
};

export interface TabPanelProps extends Omit<React.HTMLAttributes<HTMLDivElement>, 'role'> {
  value: string;
  forceMount?: boolean;
}

export const TabPanel: React.FC<TabPanelProps> = ({
  value,
  forceMount = false,
  children,
  ...rest
}) => {
  const { value: activeValue, getTabId, getPanelId } = useTabsContext('TabPanel');
  const isSelected = activeValue === value;

  if (!isSelected && !forceMount) {
    return null;
  }

  return (
    <div
      role="tabpanel"
      id={getPanelId(value)}
      aria-labelledby={getTabId(value)}
      hidden={!isSelected}
      {...rest}
    >
      {children}
    </div>
  );
};
