import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useWindowVirtualizer } from '@tanstack/react-virtual';
import {
  GRID_LG_BREAKPOINT_PX,
  GRID_SM_BREAKPOINT_PX,
  getResponsiveGridColumns,
  type ResponsiveGridColumns,
} from '../utils/virtualGrid';

function useScrollMargin(ref: React.RefObject<HTMLDivElement | null>): number {
  const [scrollMargin, setScrollMargin] = useState(0);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || typeof window === 'undefined') return;

    let rafId = 0;
    const updateMargin = () => {
      const node = ref.current;
      if (!node) return;
      const next = Math.max(0, Math.round(node.getBoundingClientRect().top + window.scrollY));
      setScrollMargin((prev) => (prev === next ? prev : next));
    };

    const scheduleUpdate = () => {
      if (rafId) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(updateMargin);
    };

    scheduleUpdate();
    window.addEventListener('resize', scheduleUpdate, { passive: true });

    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined' && document.body) {
      resizeObserver = new ResizeObserver(scheduleUpdate);
      resizeObserver.observe(document.body);
    }

    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      window.removeEventListener('resize', scheduleUpdate);
      resizeObserver?.disconnect();
    };
  }, [ref]);

  return scrollMargin;
}

function useResponsiveGridColumns(): ResponsiveGridColumns {
  const [columns, setColumns] = useState<ResponsiveGridColumns>(() => {
    if (typeof window === 'undefined') return 1;
    return getResponsiveGridColumns(window.innerWidth);
  });

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;

    const lgQuery = window.matchMedia(`(min-width: ${GRID_LG_BREAKPOINT_PX}px)`);
    const smQuery = window.matchMedia(`(min-width: ${GRID_SM_BREAKPOINT_PX}px)`);

    const syncColumns = () => {
      const next: ResponsiveGridColumns = lgQuery.matches ? 3 : smQuery.matches ? 2 : 1;
      setColumns((prev) => (prev === next ? prev : next));
    };

    syncColumns();
    lgQuery.addEventListener('change', syncColumns);
    smQuery.addEventListener('change', syncColumns);

    return () => {
      lgQuery.removeEventListener('change', syncColumns);
      smQuery.removeEventListener('change', syncColumns);
    };
  }, []);

  return columns;
}

export interface VirtualizedWindowListProps<T> {
  items: readonly T[];
  estimateSize: number;
  overscan?: number;
  getItemKey: (item: T, index: number) => string | number;
  renderItem: (item: T, index: number, meta: { isFirst: boolean; isLast: boolean }) => React.ReactNode;
  className?: string;
  style?: React.CSSProperties;
  itemTestId?: string;
  ariaLabel?: string;
}

export function VirtualizedWindowList<T>({
  items,
  estimateSize,
  overscan = 6,
  getItemKey,
  renderItem,
  className,
  style,
  itemTestId,
  ariaLabel,
}: VirtualizedWindowListProps<T>) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const scrollMargin = useScrollMargin(listRef);

  // oxlint-disable-next-line react/incompatible-library
  const virtualizer = useWindowVirtualizer({
    count: items.length,
    estimateSize: () => estimateSize,
    overscan,
    scrollMargin,
    getItemKey: (index) => {
      const item = items[index];
      return item !== undefined ? getItemKey(item, index) : index;
    },
  });

  const virtualItems = virtualizer.getVirtualItems();
  const totalCount = items.length;

  return (
    <div
      ref={listRef}
      role="list"
      aria-label={ariaLabel}
      className={className}
      style={{
        ...style,
        position: 'relative',
        height: `${virtualizer.getTotalSize()}px`,
      }}
    >
      {virtualItems.map((virtualRow) => {
        const item = items[virtualRow.index];
        if (item === undefined) return null;
        return (
          <div
            key={virtualRow.key}
            role="listitem"
            aria-setsize={totalCount}
            aria-posinset={virtualRow.index + 1}
            data-index={virtualRow.index}
            data-testid={itemTestId}
            ref={virtualizer.measureElement}
            className="focus-within:z-20"
            style={{
              position: 'absolute',
              top: 0,
              left: 0,
              width: '100%',
              transform: `translateY(${virtualRow.start - virtualizer.options.scrollMargin}px)`,
              borderTop: virtualRow.index > 0 ? '1px solid var(--border)' : undefined,
            }}
          >
            {renderItem(item, virtualRow.index, {
              isFirst: virtualRow.index === 0,
              isLast: virtualRow.index === totalCount - 1,
            })}
          </div>
        );
      })}
    </div>
  );
}

export interface VirtualizedWindowGridProps<T> {
  items: readonly T[];
  estimateRowHeight: number;
  overscan?: number;
  gap?: number;
  getItemKey: (item: T, index: number) => string | number;
  renderItem: (item: T, index: number) => React.ReactNode;
  itemTestId?: string;
  ariaLabel?: string;
}

export function VirtualizedWindowGrid<T>({
  items,
  estimateRowHeight,
  overscan = 5,
  gap = 12,
  getItemKey,
  renderItem,
  itemTestId,
  ariaLabel,
}: VirtualizedWindowGridProps<T>) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const scrollMargin = useScrollMargin(listRef);
  const columnCount = useResponsiveGridColumns();
  const rowCount = Math.ceil(items.length / columnCount);

  // oxlint-disable-next-line react/incompatible-library
  const virtualizer = useWindowVirtualizer({
    count: rowCount,
    estimateSize: () => estimateRowHeight,
    overscan,
    gap,
    scrollMargin,
    getItemKey: (rowIndex) => {
      const firstIndex = rowIndex * columnCount;
      const firstItem = items[firstIndex];
      return firstItem !== undefined
        ? `${columnCount}:${getItemKey(firstItem, firstIndex)}`
        : `${columnCount}:${rowIndex}`;
    },
  });

  useEffect(() => {
    virtualizer.measure();
  }, [columnCount, virtualizer]);

  const virtualRows = virtualizer.getVirtualItems();
  const totalCount = items.length;

  return (
    <div
      ref={listRef}
      role="list"
      aria-label={ariaLabel}
      data-columns={columnCount}
      style={{
        position: 'relative',
        height: `${virtualizer.getTotalSize()}px`,
      }}
    >
      {virtualRows.map((virtualRow) => {
        const startIndex = virtualRow.index * columnCount;
        const endIndex = Math.min(startIndex + columnCount, totalCount);
        const rowItems = items.slice(startIndex, endIndex);

        return (
          <div
            key={virtualRow.key}
            role="presentation"
            data-index={virtualRow.index}
            ref={virtualizer.measureElement}
            className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 focus-within:z-20"
            style={{
              position: 'absolute',
              top: 0,
              left: 0,
              width: '100%',
              transform: `translateY(${virtualRow.start - virtualizer.options.scrollMargin}px)`,
            }}
          >
            {rowItems.map((item, offset) => {
              const itemIndex = startIndex + offset;
              return (
                <div
                  key={getItemKey(item, itemIndex)}
                  role="listitem"
                  aria-setsize={totalCount}
                  aria-posinset={itemIndex + 1}
                  data-testid={itemTestId}
                  className="min-w-0 flex flex-col focus-within:z-20"
                >
                  {renderItem(item, itemIndex)}
                </div>
              );
            })}
          </div>
        );
      })}
    </div>
  );
}
