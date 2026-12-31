import React from 'react';

export interface ShortcutKeyBadgeProps {
  children: React.ReactNode;
  className?: string;
  style?: React.CSSProperties;
}

const BASE_CLASS_NAME =
  'hidden sm:inline-flex items-center rounded border px-1.5 py-0.5 font-mono text-[10px] font-medium leading-none';

export const ShortcutKeyBadge: React.FC<ShortcutKeyBadgeProps> = ({
  children,
  className,
  style,
}) => (
  <kbd
    aria-hidden="true"
    lang="en"
    className={className ? `${BASE_CLASS_NAME} ${className}` : BASE_CLASS_NAME}
    style={style}
  >
    {children}
  </kbd>
);
