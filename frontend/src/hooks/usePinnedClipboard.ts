import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import type { ClipboardItem } from './useWebSocket';
import {
  PINNED_CLIPBOARD_LIMIT,
  deletePinnedClipboardItem,
  getAllPinnedClipboardItems,
  putPinnedClipboardItem,
  type PinnedClipboardItem,
} from '../utils/historyStore';

export function usePinnedClipboard() {
  const [pinnedItems, setPinnedItems] = useState<PinnedClipboardItem[]>([]);
  const pinnedItemsRef = useRef<PinnedClipboardItem[]>([]);

  useEffect(() => {
    pinnedItemsRef.current = pinnedItems;
  }, [pinnedItems]);

  useEffect(() => {
    let cancelled = false;
    void getAllPinnedClipboardItems().then((records) => {
      if (cancelled || records.length === 0) return;
      setPinnedItems((prev) => {
        const merged = new Map<string, PinnedClipboardItem>();
        for (const record of records) {
          merged.set(record.id, record);
        }
        for (const item of prev) {
          merged.set(item.id, item);
        }
        return Array.from(merged.values())
          .sort((a, b) => b.pinnedAt - a.pinnedAt)
          .slice(0, PINNED_CLIPBOARD_LIMIT);
      });
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const pinnedIds = useMemo(() => new Set(pinnedItems.map((item) => item.id)), [pinnedItems]);

  const unpinItem = useCallback(async (id: string): Promise<void> => {
    if (!id) return;
    setPinnedItems((prev) => prev.filter((item) => item.id !== id));
    await deletePinnedClipboardItem(id);
  }, []);

  const togglePinItem = useCallback(async (item: ClipboardItem): Promise<{ pinned: boolean; evictedOldest: boolean }> => {
    const alreadyPinned = pinnedItemsRef.current.some((existing) => existing.id === item.id);
    if (alreadyPinned) {
      setPinnedItems((prev) => prev.filter((existing) => existing.id !== item.id));
      await deletePinnedClipboardItem(item.id);
      return { pinned: false, evictedOldest: false };
    }

    const snapshot: PinnedClipboardItem = {
      ...item,
      pinnedAt: Date.now(),
    };
    const evictedOldest = pinnedItemsRef.current.length >= PINNED_CLIPBOARD_LIMIT;
    setPinnedItems((prev) => {
      const withoutDup = prev.filter((existing) => existing.id !== snapshot.id);
      return [snapshot, ...withoutDup].slice(0, PINNED_CLIPBOARD_LIMIT);
    });
    await putPinnedClipboardItem(snapshot);
    return { pinned: true, evictedOldest };
  }, []);

  return {
    pinnedItems,
    pinnedIds,
    togglePinItem,
    unpinItem,
  };
}
