import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Check, ChevronDown } from 'lucide-react';
import { DeviceIdentityBadge } from './DeviceIdentityBadge';

export interface DeviceTargetOption {
  value: string;
  label: string;
  os?: string;
  collisionTag?: string;
  /** Render a custom leading icon instead of DeviceOsIcon (e.g. for "Ring all" or "This host") */
  customIcon?: React.ReactNode;
}

export interface DeviceTargetPickerProps {
  id?: string;
  options: DeviceTargetOption[];
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  ariaLabel?: string;
  ariaLabelledBy?: string;
  placeholder?: string;
  testId?: string;
  className?: string;
}

/**
 * Accessible custom ARIA listbox picker for selecting remote target devices.
 * Renders DeviceIdentityBadge (display name, OS icon, and #XXXX collision pill)
 * with full keyboard navigation (ArrowUp/ArrowDown/Home/End/Enter/Space/Escape).
 */
export const DeviceTargetPicker: React.FC<DeviceTargetPickerProps> = ({
  id,
  options,
  value,
  onChange,
  disabled = false,
  ariaLabel,
  ariaLabelledBy,
  placeholder = '',
  testId,
  className = '',
}) => {
  const generatedId = useId();
  const triggerId = id || `${generatedId}-trigger`;
  const listboxId = `${generatedId}-listbox`;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const listboxRef = useRef<HTMLDivElement | null>(null);

  const [isOpen, setIsOpen] = useState(false);
  const [highlightedIndex, setHighlightedIndex] = useState<number>(0);

  const selectedIndex = Math.max(
    0,
    options.findIndex((opt) => opt.value === value)
  );
  const selectedOption = options.find((opt) => opt.value === value) ?? null;

  const safeHighlightedIndex =
    options.length === 0
      ? -1
      : Math.min(Math.max(highlightedIndex, 0), options.length - 1);

  const closeMenu = useCallback((restoreFocus = false) => {
    setIsOpen(false);
    if (restoreFocus) {
      requestAnimationFrame(() => {
        triggerRef.current?.focus();
      });
    }
  }, []);

  const openMenu = useCallback(
    (initialIdx?: number) => {
      if (disabled || options.length === 0) return;
      const targetIdx =
        typeof initialIdx === 'number'
          ? Math.min(Math.max(initialIdx, 0), options.length - 1)
          : selectedIndex;
      setHighlightedIndex(targetIdx);
      setIsOpen(true);
      requestAnimationFrame(() => {
        listboxRef.current?.focus();
      });
    },
    [disabled, options.length, selectedIndex]
  );

  const commitSelection = useCallback(
    (index: number) => {
      const opt = options[index];
      if (!opt) return;
      onChange(opt.value);
      closeMenu(true);
    },
    [options, onChange, closeMenu]
  );

  useEffect(() => {
    if (!isOpen) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (
        containerRef.current &&
        event.target instanceof Node &&
        !containerRef.current.contains(event.target)
      ) {
        setIsOpen(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    return () => document.removeEventListener('mousedown', handlePointerDown);
  }, [isOpen]);

  const handleTriggerKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (disabled || options.length === 0) return;
    if (event.key === 'ArrowDown' || event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      openMenu(selectedIndex);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      openMenu(selectedIndex);
    } else if (event.key === 'Home') {
      event.preventDefault();
      openMenu(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      openMenu(options.length - 1);
    }
  };

  const handleListboxKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (options.length === 0) return;

    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        setHighlightedIndex((prev) => (prev + 1) % options.length);
        break;
      case 'ArrowUp':
        event.preventDefault();
        setHighlightedIndex((prev) => (prev - 1 + options.length) % options.length);
        break;
      case 'Home':
        event.preventDefault();
        setHighlightedIndex(0);
        break;
      case 'End':
        event.preventDefault();
        setHighlightedIndex(options.length - 1);
        break;
      case 'Enter':
      case ' ':
        event.preventDefault();
        if (safeHighlightedIndex >= 0) {
          commitSelection(safeHighlightedIndex);
        }
        break;
      case 'Escape':
        event.preventDefault();
        event.stopPropagation();
        closeMenu(true);
        break;
      case 'Tab':
        closeMenu(false);
        break;
      default:
        break;
    }
  };

  const renderOptionContent = (opt: DeviceTargetOption) => {
    if (opt.customIcon) {
      return (
        <span className="flex items-center gap-2 min-w-0">
          <span className="inline-flex items-center justify-center shrink-0" aria-hidden="true">
            {opt.customIcon}
          </span>
          <span className="text-xs font-medium truncate" style={{ color: 'var(--text-primary)' }}>
            {opt.label}
          </span>
        </span>
      );
    }
    return (
      <DeviceIdentityBadge
        name={opt.label}
        os={opt.os}
        collisionTag={opt.collisionTag}
        iconVariant="inline"
        nameClassName="text-xs font-medium truncate"
      />
    );
  };

  const activeDescendantId =
    isOpen && safeHighlightedIndex >= 0
      ? `${listboxId}-opt-${safeHighlightedIndex}`
      : undefined;

  return (
    <div ref={containerRef} className={`relative ${className}`.trim()}>
      <button
        ref={triggerRef}
        id={triggerId}
        type="button"
        disabled={disabled}
        data-testid={testId}
        aria-haspopup="listbox"
        aria-expanded={isOpen}
        aria-controls={isOpen ? listboxId : undefined}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        onClick={() => {
          if (isOpen) {
            closeMenu(false);
          } else {
            openMenu(selectedIndex);
          }
        }}
        onKeyDown={handleTriggerKeyDown}
        className="ab-input w-full h-9 px-2.5 text-xs flex items-center justify-between gap-2 text-start disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
      >
        <span className="min-w-0 flex-1 overflow-hidden">
          {selectedOption ? (
            renderOptionContent(selectedOption)
          ) : (
            <span className="truncate" style={{ color: 'var(--text-tertiary)' }}>
              {placeholder}
            </span>
          )}
        </span>
        <ChevronDown
          className={`w-3.5 h-3.5 shrink-0 transition-transform duration-150 ${
            isOpen ? 'rotate-180' : ''
          }`}
          style={{ color: 'var(--text-tertiary)' }}
          aria-hidden="true"
        />
      </button>

      {isOpen && options.length > 0 && (
        <div
          ref={listboxRef}
          id={listboxId}
          role="listbox"
          tabIndex={-1}
          aria-label={ariaLabel}
          aria-labelledby={ariaLabelledBy}
          aria-activedescendant={activeDescendantId}
          onKeyDown={handleListboxKeyDown}
          onBlur={(event) => {
            if (
              containerRef.current &&
              event.relatedTarget instanceof Node &&
              containerRef.current.contains(event.relatedTarget)
            ) {
              return;
            }
            setIsOpen(false);
          }}
          className="absolute z-50 mt-1.5 w-full min-w-[14rem] max-h-60 overflow-y-auto rounded-xl p-1 shadow-xl border outline-none"
          style={{
            background: 'var(--surface)',
            borderColor: 'var(--border)',
          }}
        >
          {options.map((opt, idx) => {
            const isSelected = opt.value === value;
            const isHighlighted = idx === safeHighlightedIndex;
            const optionId = `${listboxId}-opt-${idx}`;
            return (
              <div
                key={opt.value}
                id={optionId}
                role="option"
                aria-selected={isSelected}
                data-testid={testId ? `${testId}-option-${opt.value}` : undefined}
                onMouseEnter={() => setHighlightedIndex(idx)}
                onMouseDown={(e) => {
                  // Prevent blur before click selection commits
                  e.preventDefault();
                }}
                onClick={() => commitSelection(idx)}
                className="flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg cursor-pointer transition-colors"
                style={{
                  background: isHighlighted
                    ? 'var(--accent-soft)'
                    : isSelected
                      ? 'var(--surface-alt)'
                      : 'transparent',
                }}
              >
                <div className="min-w-0 flex-1">{renderOptionContent(opt)}</div>
                {isSelected && (
                  <Check
                    className="w-3.5 h-3.5 shrink-0"
                    style={{ color: 'var(--accent)' }}
                    aria-hidden="true"
                  />
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
