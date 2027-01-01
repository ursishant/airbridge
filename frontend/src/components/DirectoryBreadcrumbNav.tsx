import React from 'react';
import { ArrowLeft, ChevronRight } from 'lucide-react';

export interface DirectoryBreadcrumbItem {
  label: string;
  path: string;
}

export interface DirectoryBreadcrumbNavProps {
  /** Ordered breadcrumb segments from root to active directory. */
  items: readonly DirectoryBreadcrumbItem[];
  /** Accessible label for the <nav> landmark. */
  ariaLabel: string;
  /** Called when a navigable breadcrumb segment is activated. */
  onNavigate: (path: string) => void;
  /** Value for aria-current on the active (final) segment. Defaults to 'page'. */
  currentAria?: 'page' | 'location';
  /** When true, renders the active (final) segment as an interactive button instead of a span. */
  interactiveCurrent?: boolean;
  /** Optional handler for the parent-folder ("up") button. Button renders only when provided. */
  onNavigateUp?: () => void;
  /** Accessible label (and title) for the parent-folder button. */
  upButtonLabel?: string;
  /** Optional ref forwarded to the parent-folder button. */
  upButtonRef?: React.Ref<HTMLButtonElement>;
  /** Optional ref forwarded to the <nav> landmark. */
  navRef?: React.Ref<HTMLElement>;
  /** Optional icon rendered before the root (index 0) segment label. */
  rootIcon?: React.ReactNode;
  /** Compact spacing variant (e.g., inside modals). */
  compact?: boolean;
  /** Optional drag-over path currently highlighted as a drop target. */
  dragTargetPath?: string | null;
  /** Optional drag-over handler for non-current segments. */
  onSegmentDragOver?: (e: React.DragEvent<HTMLButtonElement>, item: DirectoryBreadcrumbItem) => void;
  /** Optional drag-leave handler for non-current segments. */
  onSegmentDragLeave?: (e: React.DragEvent<HTMLButtonElement>, item: DirectoryBreadcrumbItem) => void;
  /** Optional drop handler for non-current segments. */
  onSegmentDrop?: (e: React.DragEvent<HTMLButtonElement>, item: DirectoryBreadcrumbItem) => void;
  /** Optional test ID for the <nav> element. */
  navTestId?: string;
  /** Optional test ID for the parent-folder button. */
  upButtonTestId?: string;
  /** Optional callback returning a data-testid for each segment by item and 0-based index. */
  getSegmentTestId?: (item: DirectoryBreadcrumbItem, index: number) => string | undefined;
  /** Optional className override for the <nav> element. */
  className?: string;
  /** Optional inline style override for the <nav> element. */
  style?: React.CSSProperties;
  /** Optional className override for the <ol> list. */
  listClassName?: string;
}

export const DirectoryBreadcrumbNav: React.FC<DirectoryBreadcrumbNavProps> = ({
  items,
  ariaLabel,
  onNavigate,
  currentAria = 'page',
  interactiveCurrent = false,
  onNavigateUp,
  upButtonLabel,
  upButtonRef,
  navRef,
  rootIcon,
  compact = false,
  dragTargetPath = null,
  onSegmentDragOver,
  onSegmentDragLeave,
  onSegmentDrop,
  navTestId,
  upButtonTestId,
  getSegmentTestId,
  className,
  style,
  listClassName,
}) => {
  const defaultNavClassName = compact
    ? 'flex items-center gap-1 flex-wrap px-2.5 py-2 rounded-xl text-xs'
    : 'flex items-center gap-1.5 flex-wrap px-3 py-2 rounded-xl text-xs';

  const defaultNavStyle: React.CSSProperties = {
    background: 'var(--surface-alt)',
    border: '1px solid var(--border)',
  };

  const defaultListClassName = compact
    ? 'flex items-center gap-1 flex-wrap min-w-0'
    : 'flex items-center gap-1 flex-wrap min-w-0';

  const separatorClassName = compact
    ? 'w-3 h-3 shrink-0 rtl:rotate-180'
    : 'w-3.5 h-3.5 shrink-0 rtl:rotate-180';

  const maxWidthClass = compact ? 'max-w-[140px]' : 'max-w-[180px]';
  const currentMaxWidthClass = compact ? 'max-w-[140px]' : 'max-w-[200px]';

  return (
    <nav
      ref={navRef}
      aria-label={ariaLabel}
      data-testid={navTestId}
      className={className ?? defaultNavClassName}
      style={style ?? defaultNavStyle}
    >
      {onNavigateUp && (
        <button
          ref={upButtonRef}
          type="button"
          onClick={onNavigateUp}
          data-testid={upButtonTestId}
          aria-label={upButtonLabel}
          title={upButtonLabel}
          className={
            compact
              ? 'inline-flex items-center justify-center w-6 h-6 rounded-md transition-colors hover:bg-black/[0.06] dark:hover:bg-white/[0.08] me-1 shrink-0'
              : 'apple-press inline-flex items-center justify-center w-7 h-7 rounded-lg transition-colors hover:bg-black/[0.06] dark:hover:bg-white/[0.08] shrink-0'
          }
          style={{ color: 'var(--text-secondary)' }}
        >
          <ArrowLeft className="w-3.5 h-3.5 rtl:rotate-180" aria-hidden="true" />
        </button>
      )}
      <ol className={listClassName ?? defaultListClassName}>
        {items.map((crumb, idx) => {
          const isLast = idx === items.length - 1;
          const isRoot = idx === 0;
          const isDropHighlight = dragTargetPath === crumb.path && !isLast;
          const segmentTestId = getSegmentTestId?.(crumb, idx);
          const key = crumb.path || '__root__';

          return (
            <li key={key} className="flex items-center gap-1 min-w-0 shrink-0">
              {idx > 0 && (
                <ChevronRight
                  className={separatorClassName}
                  style={{ color: 'var(--text-tertiary)' }}
                  aria-hidden="true"
                />
              )}
              {isLast && !interactiveCurrent ? (
                <span
                  aria-current={currentAria}
                  data-testid={segmentTestId}
                  className={`inline-flex items-center gap-1.5 font-semibold px-1.5 py-0.5 truncate ${currentMaxWidthClass}`}
                  style={{ color: 'var(--text-primary)' }}
                >
                  {isRoot && rootIcon}
                  <span className="truncate">{crumb.label}</span>
                </span>
              ) : (
                <button
                  type="button"
                  onClick={() => onNavigate(crumb.path)}
                  aria-current={isLast ? currentAria : undefined}
                  data-testid={segmentTestId}
                  onDragOver={
                    !isLast && onSegmentDragOver
                      ? (e) => onSegmentDragOver(e, crumb)
                      : undefined
                  }
                  onDragLeave={
                    !isLast && onSegmentDragLeave
                      ? (e) => onSegmentDragLeave(e, crumb)
                      : undefined
                  }
                  onDrop={
                    !isLast && onSegmentDrop
                      ? (e) => onSegmentDrop(e, crumb)
                      : undefined
                  }
                  className={`inline-flex items-center gap-1.5 px-1.5 py-0.5 rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] ${
                    isLast ? 'font-semibold' : 'hover:underline'
                  } ${
                    isDropHighlight ? 'ring-2 ring-[var(--accent)] bg-[var(--accent-soft)]' : ''
                  }`}
                  style={{
                    color: isLast ? 'var(--text-primary)' : 'var(--text-secondary)',
                  }}
                >
                  {isRoot && rootIcon}
                  <span className={`truncate block ${isRoot && rootIcon ? 'max-w-[160px]' : maxWidthClass}`}>
                    {crumb.label}
                  </span>
                </button>
              )}
            </li>
          );
        })}
      </ol>
    </nav>
  );
};
