import React, { forwardRef } from 'react';

export type InlineTextInputSize = 'compact' | 'default';
export type InlineTextInputFocusMode = 'outset' | 'inset';

export interface InlineTextInputProps
  extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'size'> {
  size?: InlineTextInputSize;
  mono?: boolean;
  focusMode?: InlineTextInputFocusMode;
}

const OUTLINE_SUPPRESSION_TOKEN_RE = /^(?:[a-z0-9_-]+:)*outline-none$/i;

function sanitizeClassName(className?: string): string {
  if (!className) return '';
  return className
    .split(/\s+/)
    .filter((token) => token.length > 0 && !OUTLINE_SUPPRESSION_TOKEN_RE.test(token))
    .join(' ');
}

export const InlineTextInput = forwardRef<HTMLInputElement, InlineTextInputProps>(
  function InlineTextInput(
    {
      size = 'default',
      mono = false,
      focusMode = 'outset',
      type = 'text',
      className,
      ...rest
    },
    ref
  ) {
    const classes = [
      'ab-inline-input',
      size === 'compact' ? 'ab-inline-input-compact' : 'ab-inline-input-default',
      mono ? 'ab-inline-input-mono' : '',
      focusMode === 'inset' ? 'ab-inline-input-inset' : '',
      sanitizeClassName(className),
    ]
      .filter(Boolean)
      .join(' ');

    return <input ref={ref} type={type} className={classes} {...rest} />;
  }
);
