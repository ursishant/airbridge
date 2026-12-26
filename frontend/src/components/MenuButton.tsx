import React from 'react';
import {
  useMenuButton,
  type CloseMenuOptions,
  type UseMenuButtonOptions,
} from '../hooks/useMenuButton';

export interface MenuButtonRenderControls {
  close: (options?: CloseMenuOptions) => void;
}

export interface MenuButtonProps extends UseMenuButtonOptions {
  triggerContent: React.ReactNode;
  triggerClassName?: string;
  triggerStyle?: React.CSSProperties;
  triggerTitle?: string;
  triggerAriaLabel?: string;
  onTriggerRef?: React.Ref<HTMLButtonElement>;
  menuClassName?: string;
  menuStyle?: React.CSSProperties;
  menuAriaLabel?: string;
  containerClassName?: string;
  children: React.ReactNode | ((controls: MenuButtonRenderControls) => React.ReactNode);
}

export const MenuButton: React.FC<MenuButtonProps> = ({
  isOpen: controlledOpen,
  defaultOpen,
  onOpenChange,
  menuId,
  triggerId,
  omitAriaLabelledBy,
  includeAriaDisabled,
  dismissOnTab,
  dismissOnFocusOut,
  triggerContent,
  triggerClassName,
  triggerStyle,
  triggerTitle,
  triggerAriaLabel,
  onTriggerRef,
  menuClassName,
  menuStyle,
  menuAriaLabel,
  containerClassName,
  children,
}) => {
  const { isOpen, close, getTriggerProps, getMenuProps, getWrapperProps } = useMenuButton({
    isOpen: controlledOpen,
    defaultOpen,
    onOpenChange,
    menuId,
    triggerId,
    omitAriaLabelledBy,
    includeAriaDisabled,
    dismissOnTab,
    dismissOnFocusOut,
  });

  const triggerProps = getTriggerProps({ ref: onTriggerRef });
  const menuProps = getMenuProps();
  const content = (
    <>
      <button
        {...triggerProps}
        className={triggerClassName}
        style={triggerStyle}
        title={triggerTitle}
        aria-label={triggerAriaLabel}
      >
        {triggerContent}
      </button>

      {isOpen && (
        <div
          {...menuProps}
          aria-label={menuAriaLabel}
          className={menuClassName}
          style={menuStyle}
        >
          {typeof children === 'function' ? children({ close }) : children}
        </div>
      )}
    </>
  );

  if (containerClassName || dismissOnFocusOut) {
    return (
      <div className={containerClassName} {...getWrapperProps()}>
        {content}
      </div>
    );
  }

  return content;
};
