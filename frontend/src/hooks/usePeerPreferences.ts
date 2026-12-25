import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import type { ConnectedDevice } from './useWebSocket';
import {
  deletePeerPreference,
  getAllPeerPreferences,
  putPeerPreference,
  putPeerPreferences,
} from '../utils/historyStore';
import {
  indexPeerPreferences,
  normalizePeerNickname,
  type PeerPreference,
} from '../utils/peerPreferences';
import {
  PEER_PREFERENCES_SYNC_DEBOUNCE_MS,
  createPeerPreferenceSyncController,
  type PeerPreferenceSyncController,
} from '../utils/peerPreferencesSync';
import { ROOM_DIRECTORY_UNDO_WINDOW_MS } from '../utils/roomDirectory';

export interface PeerIdentityInput {
  deviceId: string;
  name: string;
  os: string;
  lastSeenAt?: number;
}

export interface ToggleFavoritePeerOptions {
  /**
   * When true and the peer is currently favorited, buffer unfavoriting for
   * `undoWindowMs` (default 5s) before persisting deletion/update so the user
   * can restore a local-only offline favorite via the inline undo strip.
   */
  deferRemoval?: boolean;
}

export interface UsePeerPreferencesOptions {
  /**
   * Shared peer preferences hydrated by `useWebSocket` on mount.
   * - `undefined`: standalone hook usage; falls back to `getAllPeerPreferences()`.
   * - `null`: shared hydration is in flight; skip duplicate IndexedDB read.
   * - `PeerPreference[]`: shared hydration completed.
   */
  hydratedPeerPreferences?: PeerPreference[] | null;
  debounceMs?: number;
  undoWindowMs?: number;
}

export function usePeerPreferences(
  onlineDevices: ConnectedDevice[],
  options?: UsePeerPreferencesOptions
) {
  const hasSharedHydration = options?.hydratedPeerPreferences !== undefined;
  const sharedHydrated = options?.hydratedPeerPreferences ?? null;
  const debounceMs = options?.debounceMs ?? PEER_PREFERENCES_SYNC_DEBOUNCE_MS;
  const undoWindowMs = options?.undoWindowMs ?? ROOM_DIRECTORY_UNDO_WINDOW_MS;

  const [standaloneHydrated, setStandaloneHydrated] = useState<PeerPreference[] | null>(null);
  const [overrides, setOverrides] = useState<Record<string, PeerPreference | null>>({});
  const [pendingFavoriteRemovals, setPendingFavoriteRemovals] = useState<PeerPreference[]>([]);

  const effectiveHydrated = hasSharedHydration ? sharedHydrated : standaloneHydrated;
  const isHydrated = effectiveHydrated !== null;

  const pendingRemovalsRef = useRef<
    Map<string, { pref: PeerPreference; timer: ReturnType<typeof setTimeout> }>
  >(new Map());

  const peerPreferences = useMemo(() => {
    const merged = indexPeerPreferences(effectiveHydrated ?? []);
    for (const [deviceId, value] of Object.entries(overrides)) {
      if (value === null) {
        delete merged[deviceId];
      } else {
        merged[deviceId] = value;
      }
    }
    for (const pending of pendingFavoriteRemovals) {
      const current = merged[pending.deviceId];
      if (!current) continue;
      if (!current.nickname) {
        delete merged[pending.deviceId];
      } else {
        merged[pending.deviceId] = {
          ...current,
          isFavorite: false,
          pinnedAt: null,
        };
      }
    }
    return merged;
  }, [effectiveHydrated, overrides, pendingFavoriteRemovals]);

  const prefsRef = useRef<Record<string, PeerPreference>>({});
  const controllerRef = useRef<PeerPreferenceSyncController | null>(null);

  useEffect(() => {
    prefsRef.current = peerPreferences;
  }, [peerPreferences]);

  // Fallback mount hydration when used standalone without shared useWebSocket hydration
  useEffect(() => {
    if (hasSharedHydration) return;
    let cancelled = false;
    void getAllPeerPreferences().then((records) => {
      if (cancelled) return;
      setStandaloneHydrated(records);
    });
    return () => {
      cancelled = true;
    };
  }, [hasSharedHydration]);

  // Create debounced batch write controller and register pagehide/unmount flush
  useEffect(() => {
    const controller = createPeerPreferenceSyncController({
      debounceMs,
      getCurrentPreferences: () => prefsRef.current,
      onFlushApplied: (batch) => {
        setOverrides((prev) => {
          const next = { ...prev };
          for (const pref of batch) {
            const latest = prefsRef.current[pref.deviceId];
            if (!latest) continue;
            next[pref.deviceId] = {
              ...latest,
              lastKnownName: pref.lastKnownName,
              lastKnownOs: pref.lastKnownOs,
              lastSeenAt: Math.max(latest.lastSeenAt || 0, pref.lastSeenAt),
            };
          }
          return next;
        });
      },
      putBatch: putPeerPreferences,
      putSingle: putPeerPreference,
      deleteSingle: deletePeerPreference,
    });
    controllerRef.current = controller;

    const commitPendingFavoriteRemoval = (snapshot: PeerPreference) => {
      const deviceId = snapshot.deviceId;
      const controller = controllerRef.current;
      const bufferedPatch = controller?.consumePendingPatch(deviceId);

      if (!snapshot.nickname) {
        const nextSnapshot = { ...prefsRef.current };
        delete nextSnapshot[deviceId];
        prefsRef.current = nextSnapshot;

        setOverrides((prev) => ({
          ...prev,
          [deviceId]: null,
        }));
        if (controller) {
          void controller.persistImmediateDelete(deviceId);
        } else {
          void deletePeerPreference(deviceId);
        }
        return;
      }

      const updated: PeerPreference = {
        ...snapshot,
        lastKnownName: bufferedPatch?.lastKnownName || snapshot.lastKnownName,
        lastKnownOs: bufferedPatch?.lastKnownOs || snapshot.lastKnownOs,
        lastSeenAt: bufferedPatch?.lastSeenAt ?? snapshot.lastSeenAt,
        isFavorite: false,
        pinnedAt: null,
      };
      prefsRef.current = {
        ...prefsRef.current,
        [deviceId]: updated,
      };
      setOverrides((prev) => ({
        ...prev,
        [deviceId]: updated,
      }));
      if (controller) {
        void controller.persistImmediatePut(updated);
      } else {
        void putPeerPreference(updated);
      }
    };

    const flushPendingFavoriteRemovals = () => {
      if (pendingRemovalsRef.current.size === 0) return;
      const entries = Array.from(pendingRemovalsRef.current.values());
      pendingRemovalsRef.current.clear();
      for (const record of entries) {
        clearTimeout(record.timer);
        commitPendingFavoriteRemoval(record.pref);
      }
    };

    // Best-effort flush before tab teardown; note browsers may still abort async
    // IndexedDB transactions started during pagehide if the page terminates immediately.
    const handlePageHide = () => {
      flushPendingFavoriteRemovals();
      void controller.flush();
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', handlePageHide);
    }

    return () => {
      if (typeof window !== 'undefined') {
        window.removeEventListener('pagehide', handlePageHide);
      }
      flushPendingFavoriteRemovals();
      controllerRef.current = null;
      void controller.dispose();
    };
  }, [debounceMs]);

  const syncPendingRemovalsState = useCallback(() => {
    setPendingFavoriteRemovals(
      Array.from(pendingRemovalsRef.current.values(), (record) => record.pref)
    );
  }, []);

  const commitDeferredFavoriteRemoval = useCallback(async (snapshot: PeerPreference) => {
    const deviceId = snapshot.deviceId;
    const controller = controllerRef.current;
    const bufferedPatch = controller?.consumePendingPatch(deviceId);

    if (!snapshot.nickname) {
      const nextSnapshot = { ...prefsRef.current };
      delete nextSnapshot[deviceId];
      prefsRef.current = nextSnapshot;

      setOverrides((prev) => ({
        ...prev,
        [deviceId]: null,
      }));
      if (controller) {
        await controller.persistImmediateDelete(deviceId);
      } else {
        await deletePeerPreference(deviceId);
      }
      return;
    }

    const updated: PeerPreference = {
      ...snapshot,
      lastKnownName: bufferedPatch?.lastKnownName || snapshot.lastKnownName,
      lastKnownOs: bufferedPatch?.lastKnownOs || snapshot.lastKnownOs,
      lastSeenAt: bufferedPatch?.lastSeenAt ?? snapshot.lastSeenAt,
      isFavorite: false,
      pinnedAt: null,
    };

    prefsRef.current = {
      ...prefsRef.current,
      [deviceId]: updated,
    };
    setOverrides((prev) => ({
      ...prev,
      [deviceId]: updated,
    }));
    if (controller) {
      await controller.persistImmediatePut(updated);
    } else {
      await putPeerPreference(updated);
    }
  }, []);

  const undoFavoriteRemoval = useCallback(
    (rawDeviceId: string): boolean => {
      const deviceId = rawDeviceId.trim();
      const record = pendingRemovalsRef.current.get(deviceId);
      if (!record) return false;
      clearTimeout(record.timer);
      pendingRemovalsRef.current.delete(deviceId);
      syncPendingRemovalsState();
      return true;
    },
    [syncPendingRemovalsState]
  );

  const undoAllFavoriteRemovals = useCallback((): number => {
    const count = pendingRemovalsRef.current.size;
    if (count === 0) return 0;
    for (const record of pendingRemovalsRef.current.values()) {
      clearTimeout(record.timer);
    }
    pendingRemovalsRef.current.clear();
    syncPendingRemovalsState();
    return count;
  }, [syncPendingRemovalsState]);

  // Buffer background lastKnownName, lastKnownOs, and lastSeenAt updates for saved peers
  useEffect(() => {
    if (onlineDevices.length === 0) return;
    controllerRef.current?.enqueueOnlineDevices(onlineDevices);
  }, [onlineDevices, isHydrated]);

  const toggleFavoritePeer = useCallback(
    async (peer: PeerIdentityInput, toggleOptions?: ToggleFavoritePeerOptions): Promise<boolean> => {
      const deviceId = peer.deviceId.trim();
      if (!deviceId) return false;

      const controller = controllerRef.current;
      const bufferedPatch = controller?.consumePendingPatch(deviceId);
      const pendingRecord = pendingRemovalsRef.current.get(deviceId);
      const existing = pendingRecord?.pref ?? prefsRef.current[deviceId];

      if (toggleOptions?.deferRemoval && existing?.isFavorite) {
        if (pendingRemovalsRef.current.has(deviceId)) {
          return false;
        }
        const snapshot: PeerPreference = {
          ...existing,
          lastKnownName:
            peer.name?.trim() || bufferedPatch?.lastKnownName || existing.lastKnownName || 'Device',
          lastKnownOs: peer.os || bufferedPatch?.lastKnownOs || existing.lastKnownOs || 'Browser',
          lastSeenAt: peer.lastSeenAt ?? bufferedPatch?.lastSeenAt ?? existing.lastSeenAt,
        };
        const timer = setTimeout(() => {
          const current = pendingRemovalsRef.current.get(deviceId);
          if (!current) return;
          pendingRemovalsRef.current.delete(deviceId);
          syncPendingRemovalsState();
          void commitDeferredFavoriteRemoval(current.pref);
        }, undoWindowMs);
        pendingRemovalsRef.current.set(deviceId, { pref: snapshot, timer });
        syncPendingRemovalsState();
        return false;
      }

      if (pendingRecord) {
        clearTimeout(pendingRecord.timer);
        pendingRemovalsRef.current.delete(deviceId);
        syncPendingRemovalsState();
      }

      const nextIsFavorite = !existing?.isFavorite;
      const now = Date.now();
      const nickname = existing?.nickname ?? null;

      if (!nextIsFavorite && !nickname) {
        const nextSnapshot = { ...prefsRef.current };
        delete nextSnapshot[deviceId];
        prefsRef.current = nextSnapshot;

        setOverrides((prev) => ({
          ...prev,
          [deviceId]: null,
        }));
        if (controller) {
          await controller.persistImmediateDelete(deviceId);
        } else {
          await deletePeerPreference(deviceId);
        }
        return false;
      }

      const updated: PeerPreference = {
        deviceId,
        isFavorite: nextIsFavorite,
        nickname,
        lastKnownName:
          peer.name?.trim() || bufferedPatch?.lastKnownName || existing?.lastKnownName || 'Device',
        lastKnownOs: peer.os || bufferedPatch?.lastKnownOs || existing?.lastKnownOs || 'Browser',
        pinnedAt: nextIsFavorite ? existing?.pinnedAt ?? now : null,
        lastSeenAt: peer.lastSeenAt ?? bufferedPatch?.lastSeenAt ?? existing?.lastSeenAt ?? now,
      };

      prefsRef.current = {
        ...prefsRef.current,
        [deviceId]: updated,
      };
      setOverrides((prev) => ({
        ...prev,
        [deviceId]: updated,
      }));

      if (controller) {
        await controller.persistImmediatePut(updated);
      } else {
        await putPeerPreference(updated);
      }
      return nextIsFavorite;
    },
    [commitDeferredFavoriteRemoval, syncPendingRemovalsState, undoWindowMs]
  );

  const setPeerNickname = useCallback(
    async (peer: PeerIdentityInput, rawNickname: string | null): Promise<string | null> => {
      const deviceId = peer.deviceId.trim();
      if (!deviceId) return null;

      const controller = controllerRef.current;
      const bufferedPatch = controller?.consumePendingPatch(deviceId);
      const existing = prefsRef.current[deviceId];
      const normalized = normalizePeerNickname(rawNickname);
      const isFavorite = Boolean(existing?.isFavorite);
      const now = Date.now();

      if (!normalized && !isFavorite) {
        const nextSnapshot = { ...prefsRef.current };
        delete nextSnapshot[deviceId];
        prefsRef.current = nextSnapshot;

        setOverrides((prev) => ({
          ...prev,
          [deviceId]: null,
        }));
        if (controller) {
          await controller.persistImmediateDelete(deviceId);
        } else {
          await deletePeerPreference(deviceId);
        }
        return null;
      }

      const updated: PeerPreference = {
        deviceId,
        isFavorite,
        nickname: normalized,
        lastKnownName:
          peer.name?.trim() || bufferedPatch?.lastKnownName || existing?.lastKnownName || 'Device',
        lastKnownOs: peer.os || bufferedPatch?.lastKnownOs || existing?.lastKnownOs || 'Browser',
        pinnedAt: isFavorite ? existing?.pinnedAt ?? now : null,
        lastSeenAt: peer.lastSeenAt ?? bufferedPatch?.lastSeenAt ?? existing?.lastSeenAt ?? now,
      };

      prefsRef.current = {
        ...prefsRef.current,
        [deviceId]: updated,
      };
      setOverrides((prev) => ({
        ...prev,
        [deviceId]: updated,
      }));

      if (controller) {
        await controller.persistImmediatePut(updated);
      } else {
        await putPeerPreference(updated);
      }
      return normalized;
    },
    []
  );

  const clearFavoritePeer = useCallback(
    async (rawDeviceId: string): Promise<void> => {
      const deviceId = rawDeviceId.trim();
      if (!deviceId) return;

      const pendingRecord = pendingRemovalsRef.current.get(deviceId);
      if (pendingRecord) {
        clearTimeout(pendingRecord.timer);
        pendingRemovalsRef.current.delete(deviceId);
        syncPendingRemovalsState();
      }

      const controller = controllerRef.current;
      const bufferedPatch = controller?.consumePendingPatch(deviceId);
      const existing = pendingRecord?.pref ?? prefsRef.current[deviceId];
      if (!existing || !existing.isFavorite) return;

    if (!existing.nickname) {
      const nextSnapshot = { ...prefsRef.current };
      delete nextSnapshot[deviceId];
      prefsRef.current = nextSnapshot;

      setOverrides((prev) => ({
        ...prev,
        [deviceId]: null,
      }));
      if (controller) {
        await controller.persistImmediateDelete(deviceId);
      } else {
        await deletePeerPreference(deviceId);
      }
      return;
    }

    const updated: PeerPreference = {
      ...existing,
      lastKnownName: bufferedPatch?.lastKnownName || existing.lastKnownName,
      lastKnownOs: bufferedPatch?.lastKnownOs || existing.lastKnownOs,
      lastSeenAt: bufferedPatch?.lastSeenAt ?? existing.lastSeenAt,
      isFavorite: false,
      pinnedAt: null,
    };

    prefsRef.current = {
      ...prefsRef.current,
      [deviceId]: updated,
    };
    setOverrides((prev) => ({
      ...prev,
      [deviceId]: updated,
    }));
    if (controller) {
      await controller.persistImmediatePut(updated);
    } else {
      await putPeerPreference(updated);
    }
  }, [syncPendingRemovalsState]);

  return {
    peerPreferences,
    pendingFavoriteRemovals,
    toggleFavoritePeer,
    setPeerNickname,
    clearFavoritePeer,
    undoFavoriteRemoval,
    undoAllFavoriteRemovals,
  };
}
