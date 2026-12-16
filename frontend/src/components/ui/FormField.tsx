import React, { forwardRef, useId } from 'react';

export interface FormFieldRenderProps {
  id: string;
  descriptionId?: string;
  describedBy?: string;
}

export interface FormFieldProps extends Omit<React.HTMLAttributes<HTMLDivElement>, 'children'> {
  /** Label text linked to the rendered form control via `htmlFor` / `id`. */
  label: React.ReactNode;
  /** Optional helper description linked to the form control via `aria-describedby`. */
  description?: React.ReactNode;
  /** Visually hide the label using Tailwind's `sr-only` utility. */
  srOnly?: boolean;
  /** Optional explicit id for the control; defaults to a stable React `useId()`. */
  id?: string;
  /** Optional classes applied to the `<label>` element. */
  labelClassName?: string;
  /** Optional classes applied to the description `<p>` element. */
  descriptionClassName?: string;
  /** Optional classes applied to the label + description group wrapper when `description` is present. */
  labelGroupClassName?: string;
  /** Render without an outer wrapper `<div>` when the parent already owns flex/relative layout. */
  asFragment?: boolean;
  /** Form control element (`input`, `textarea`, `select`) or render function. */
  children:
    | React.ReactElement<Record<string, unknown>>
    | ((props: FormFieldRenderProps) => React.ReactNode);
}

/**
 * Accessible form field wrapper that uses React `useId` to programmatically associate
 * a `<label htmlFor>` (and optional `aria-describedby` helper text) with its child control.
 */
export const FormField = forwardRef<HTMLDivElement, FormFieldProps>(function FormField(
  {
    label,
    description,
    srOnly = false,
    id: explicitId,
    labelClassName,
    descriptionClassName,
    labelGroupClassName,
    asFragment = false,
    children,
    ...rest
  },
  ref
) {
  const generatedId = useId();
  const childId =
    typeof children !== 'function' && React.isValidElement<Record<string, unknown>>(children)
      ? typeof children.props.id === 'string'
        ? children.props.id
        : undefined
      : undefined;

  const controlId = explicitId ?? childId ?? generatedId;
  const descriptionId = description ? `${controlId}-description` : undefined;

  let renderedControl: React.ReactNode;
  if (typeof children === 'function') {
    renderedControl = children({
      id: controlId,
      descriptionId,
      describedBy: descriptionId,
    });
  } else if (React.isValidElement<Record<string, unknown>>(children)) {
    const existingDescribedBy =
      typeof children.props['aria-describedby'] === 'string'
        ? children.props['aria-describedby']
        : undefined;
    const mergedDescribedBy = [existingDescribedBy, descriptionId].filter(Boolean).join(' ') || undefined;

    renderedControl = React.cloneElement(children, {
      id: controlId,
      ...(mergedDescribedBy ? { 'aria-describedby': mergedDescribedBy } : {}),
    });
  } else {
    renderedControl = children;
  }

  const combinedLabelClassName = [srOnly ? 'sr-only' : undefined, labelClassName]
    .filter(Boolean)
    .join(' ') || undefined;

  const labelElement = (
    <label htmlFor={controlId} className={combinedLabelClassName}>
      {label}
    </label>
  );

  const labelAndDescription = description ? (
    <div className={labelGroupClassName}>
      {labelElement}
      <p id={descriptionId} className={descriptionClassName}>
        {description}
      </p>
    </div>
  ) : (
    labelElement
  );

  if (asFragment) {
    return (
      <>
        {labelAndDescription}
        {renderedControl}
      </>
    );
  }

  return (
    <div ref={ref} {...rest}>
      {labelAndDescription}
      {renderedControl}
    </div>
  );
});
