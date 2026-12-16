import React, { forwardRef } from 'react';

export interface IconButtonProps
  extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'aria-label'> {
  /** Required accessible name announced by screen readers and voice control. */
  label: string;
  /** Optional tooltip text displayed on hover. */
  title?: string;
  children: React.ReactNode;
}

/**
 * Accessible icon-only button primitive.
 * Enforces a required `label` prop for `aria-label`, defaults `type` to `"button"`,
 * and marks decorative icon children `aria-hidden="true"` without wrapping them
 * in extra DOM nodes (preserving Framer Motion layout animations and flex styling).
 */
export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  { label, title, type = 'button', children, ...rest },
  ref
) {
  const decorativeChildren = React.Children.map(children, (child) => {
    if (React.isValidElement<Record<string, unknown>>(child)) {
      if (child.props['aria-hidden'] === undefined) {
        return React.cloneElement(child, { 'aria-hidden': true });
      }
    }
    return child;
  });

  return (
    <button ref={ref} type={type} aria-label={label} title={title} {...rest}>
      {decorativeChildren}
    </button>
  );
});
