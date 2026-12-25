import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

export interface VirtualItem {
  index: number;
  key: string | number;
  start: number;
  size: number;
}

export interface VirtualLayout {
  offsets: Float64Array;
  sizes: Float64Array;
  totalSize: number;
}

export interface VirtualRange {
  startIndex: number;
  endIndex: number;
}

export interface UseWindowVirtualizerOptions {
  count: number;
  estimateSize: number;
  overscan?: number;
  gap?: number;
  getItemKey?: (index: number) => string | number;
}

export interface UseWindowVirtualizerResult {
  containerRef: React.RefObject<HTMLDivElement | null>;
  virtualItems: VirtualItem[];
  totalSize: number;
  paddingTop: number;
  paddingBottom: number;
  measureElement: (key: string | number) => (node: HTMLDivElement | null) => void;
}

/**
 * Computes prefix offsets and total height for `count` items using cached
 * measurements with `estimateSize` fallback and optional inter-item `gap`.
 */
export function computeVirtualLayout(
  count: number,
  estimateSize: number,
  gap: number,
  measuredSizes: ReadonlyMap<string | number, number>,
  getItemKey: (index: number) => string | number
): VirtualLayout {
  const offsets = new Float64Array(count);
  const sizes = new Float64Array(count);
  if (count <= 0) {
    return { offsets, sizes, totalSize: 0 };
  }

  let cursor = 0;
  for (let i = 0; i < count; i += 1) {
    offsets[i] = cursor;
    const measured = measuredSizes.get(getItemKey(i));
    const size = measured !== undefined && measured > 0 ? measured : estimateSize;
    sizes[i] = size;
    cursor += size;
    if (i < count - 1) {
      cursor += gap;
    }
  }

  return { offsets, sizes, totalSize: cursor };
}

/**
 * Binary-searches the layout offsets to determine the visible item index range
 * plus overscan for a viewport slice [visibleTop, visibleBottom] in container coordinates.
 */
export function computeVisibleRange(
  layout: VirtualLayout,
  count: number,
  visibleTop: number,
  visibleBottom: number,
  overscan: number
): VirtualRange {
  if (count <= 0) {
    return { startIndex: 0, endIndex: -1 };
  }

  const { offsets, sizes } = layout;

  // Find first index whose bottom (offsets[i] + sizes[i]) > visibleTop
  let lo = 0;
  let hi = count - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid] + sizes[mid] <= visibleTop) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  const firstVisible = lo;

  // Find last index whose top (offsets[i]) < visibleBottom
  lo = firstVisible;
  hi = count - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (offsets[mid] < visibleBottom) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  const lastVisible = lo;

  return {
    startIndex: Math.max(0, firstVisible - overscan),
    endIndex: Math.min(count - 1, lastVisible + overscan),
  };
}

const DEFAULT_KEY_FN = (index: number): number => index;

/**
 * Pure TypeScript window-scroll virtualizer using spacer padding and ResizeObserver
 * dynamic height measurement. Renders only visible items + overscan in normal
 * document flow with no nested scroll containers.
 */
export function useWindowVirtualizer({
  count,
  estimateSize,
  overscan = 6,
  gap = 0,
  getItemKey = DEFAULT_KEY_FN,
}: UseWindowVirtualizerOptions): UseWindowVirtualizerResult {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [measuredSizes, setMeasuredSizes] = useState<ReadonlyMap<string | number, number>>(
    () => new Map()
  );

  // Track latest observed sizes inside observer callbacks without reading refs in render
  const pendingSizesRef = useRef<Map<string | number, number>>(new Map());
  const observedNodesRef = useRef<Map<HTMLDivElement, string | number>>(new Map());
  const keyToNodeRef = useRef<Map<string | number, HTMLDivElement>>(new Map());
  const observerRef = useRef<ResizeObserver | null>(null);
  const sizeFlushRafRef = useRef<number | null>(null);

  const layout = useMemo(
    () => computeVirtualLayout(count, estimateSize, gap, measuredSizes, getItemKey),
    [count, estimateSize, gap, measuredSizes, getItemKey]
  );

  const initialViewportHeight =
    typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 900;

  const [viewportSlice, setViewportSlice] = useState<{ top: number; bottom: number }>(() => ({
    top: 0,
    bottom: initialViewportHeight,
  }));

  const scheduleSizeFlush = useCallback(() => {
    if (sizeFlushRafRef.current !== null || typeof window === 'undefined') {
      return;
    }
    sizeFlushRafRef.current = window.requestAnimationFrame(() => {
      sizeFlushRafRef.current = null;
      const pending = pendingSizesRef.current;
      if (pending.size === 0) return;

      setMeasuredSizes((prev) => {
        let changed = false;
        for (const [k, h] of pending) {
          const existing = prev.get(k);
          if (existing === undefined || Math.abs(existing - h) >= 1) {
            changed = true;
            break;
          }
        }
        if (!changed) {
          pending.clear();
          return prev;
        }
        const next = new Map(prev);
        for (const [k, h] of pending) {
          next.set(k, h);
        }
        pending.clear();
        return next;
      });
    });
  }, []);

  useEffect(() => {
    if (typeof ResizeObserver === 'undefined') {
      return undefined;
    }
    const ro = new ResizeObserver((entries) => {
      let dirty = false;
      for (let i = 0; i < entries.length; i += 1) {
        const entry = entries[i];
        const node = entry.target as HTMLDivElement;
        const key = observedNodesRef.current.get(node);
        if (key === undefined) continue;
        const nextHeight = Math.ceil(node.getBoundingClientRect().height);
        if (nextHeight > 0) {
          const prevPending = pendingSizesRef.current.get(key);
          if (prevPending === undefined || Math.abs(prevPending - nextHeight) >= 1) {
            pendingSizesRef.current.set(key, nextHeight);
            dirty = true;
          }
        }
      }
      if (dirty) {
        scheduleSizeFlush();
      }
    });
    observerRef.current = ro;

    // Observe any nodes that mounted before this effect ran
    for (const node of observedNodesRef.current.keys()) {
      ro.observe(node);
    }

    return () => {
      ro.disconnect();
      observerRef.current = null;
      if (sizeFlushRafRef.current !== null && typeof window !== 'undefined') {
        window.cancelAnimationFrame(sizeFlushRafRef.current);
        sizeFlushRafRef.current = null;
      }
    };
  }, [scheduleSizeFlush]);

  // Ref callback factory cached by key so React doesn't churn ref attaches
  const refCallbacksRef = useRef<Map<string | number, (node: HTMLDivElement | null) => void>>(
    new Map()
  );

  const measureElement = useCallback(
    (key: string | number) => {
      let cb = refCallbacksRef.current.get(key);
      if (!cb) {
        cb = (node: HTMLDivElement | null) => {
          const prevNode = keyToNodeRef.current.get(key);
          if (prevNode && prevNode !== node) {
            observerRef.current?.unobserve(prevNode);
            observedNodesRef.current.delete(prevNode);
            keyToNodeRef.current.delete(key);
          }
          if (node) {
            keyToNodeRef.current.set(key, node);
            observedNodesRef.current.set(node, key);
            observerRef.current?.observe(node);
            const h = Math.ceil(node.getBoundingClientRect().height);
            if (h > 0) {
              pendingSizesRef.current.set(key, h);
              scheduleSizeFlush();
            }
          }
        };
        refCallbacksRef.current.set(key, cb);
      }
      return cb;
    },
    [scheduleSizeFlush]
  );

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;

    let rafId: number | null = null;

    const updateViewport = () => {
      rafId = null;
      const el = containerRef.current;
      const vh = window.innerHeight || 900;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const top = Math.max(0, -rect.top);
      const bottom = Math.max(0, vh - rect.top);
      setViewportSlice((prev) =>
        Math.abs(prev.top - top) < 4 && Math.abs(prev.bottom - bottom) < 4
          ? prev
          : { top, bottom }
      );
    };

    const scheduleUpdate = () => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(updateViewport);
    };

    scheduleUpdate();
    window.addEventListener('scroll', scheduleUpdate, { passive: true });
    window.addEventListener('resize', scheduleUpdate, { passive: true });

    return () => {
      window.removeEventListener('scroll', scheduleUpdate);
      window.removeEventListener('resize', scheduleUpdate);
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, [count]);

  const range = useMemo(
    () =>
      computeVisibleRange(
        layout,
        count,
        viewportSlice.top,
        viewportSlice.bottom,
        overscan
      ),
    [layout, count, viewportSlice.top, viewportSlice.bottom, overscan]
  );

  const { virtualItems, paddingTop, paddingBottom } = useMemo(() => {
    if (count <= 0 || range.endIndex < range.startIndex) {
      return { virtualItems: [] as VirtualItem[], paddingTop: 0, paddingBottom: 0 };
    }

    const startIdx = Math.min(range.startIndex, count - 1);
    const endIdx = Math.min(range.endIndex, count - 1);
    const items: VirtualItem[] = [];
    for (let i = startIdx; i <= endIdx; i += 1) {
      items.push({
        index: i,
        key: getItemKey(i),
        start: layout.offsets[i],
        size: layout.sizes[i],
      });
    }

    const topPad = layout.offsets[startIdx];
    const bottomEdge = layout.offsets[endIdx] + layout.sizes[endIdx];
    const bottomPad = Math.max(0, layout.totalSize - bottomEdge);

    return {
      virtualItems: items,
      paddingTop: topPad,
      paddingBottom: bottomPad,
    };
  }, [count, range.startIndex, range.endIndex, layout, getItemKey]);

  return {
    containerRef,
    virtualItems,
    totalSize: layout.totalSize,
    paddingTop,
    paddingBottom,
    measureElement,
  };
}

/**
 * Resolves the responsive column count matching Tailwind's
 * `grid-cols-1 sm:grid-cols-2 lg:grid-cols-3` breakpoints.
 */
export function resolveGridColumnCount(viewportWidth: number): 1 | 2 | 3 {
  if (viewportWidth >= 1024) return 3;
  if (viewportWidth >= 640) return 2;
  return 1;
}

export function useResponsiveGridColumns(): 1 | 2 | 3 {
  const [columns, setColumns] = useState<1 | 2 | 3>(() =>
    typeof window !== 'undefined' ? resolveGridColumnCount(window.innerWidth) : 3
  );

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;

    const update = () => {
      const next = resolveGridColumnCount(window.innerWidth);
      setColumns((prev) => (prev === next ? prev : next));
    };

    const lgQuery = typeof window.matchMedia === 'function' ? window.matchMedia('(min-width: 1024px)') : null;
    const smQuery = typeof window.matchMedia === 'function' ? window.matchMedia('(min-width: 640px)') : null;

    lgQuery?.addEventListener('change', update);
    smQuery?.addEventListener('change', update);
    window.addEventListener('resize', update, { passive: true });

    return () => {
      lgQuery?.removeEventListener('change', update);
      smQuery?.removeEventListener('change', update);
      window.removeEventListener('resize', update);
    };
  }, []);

  return columns;
}
