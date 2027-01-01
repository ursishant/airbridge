import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import type { ConnectedDevice } from './useWebSocket';
import {
  deletePeerPreference,
  getAllPeerPreferences,
  putPeerPreference,
  putPeerPreferences,
} from '../utils/historyStore.ts';
import {
  indexPeerPreferences,
  normalizePeerNickname,
  type PeerPreference,
} from '../utils/peerPreferences.ts';
import {
  PEER_PREFERENCES_SYNC_DEBOUNCE_MS,
  createPeerPreferenceSyncController,
  type PeerPreferenceSyncController,
  type PendingPeerMetadataPatch,
} from '../utils/peerPreferencesSync.ts';

export interface PeerIdentityInput {
  deviceId: string;
  name: string;
  os: string;
  lastSeenAt?: number;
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
  isHost?: boolean;
  syncedHostFavoriteDeviceIds?: string[];
  onSyncHostFavorites?: (favoriteDeviceIds: string[]) => Promise<boolean> | void;
}

export function extractFavoriteDeviceIds(
  preferences: Record<string, PeerPreference>
): string[] {
  return Array.from(
    new Set(
      Object.values(preferences)
        .filter((pref) => pref?.isFavorite && pref.deviceId?.trim())
        .map((pref) => pref.deviceId.trim())
    )
  ).sort();
}

export interface BuildPeerPreferenceOptions {
  deviceId: string;
  peer: PeerIdentityInput;
  isFavorite: boolean;
  nickname: string | null;
  existing?: PeerPreference;
  bufferedPatch?: PendingPeerMetadataPatch;
  now?: number;
}

export function buildPeerPreferenceRecord({
  deviceId,
  peer,
  isFavorite,
  nickname,
  existing,
  bufferedPatch,
  now = Date.now(),
}: BuildPeerPreferenceOptions): PeerPreference | null {
  if (!isFavorite && !nickname) {
    return null;
  }

  return {
    deviceId,
    isFavorite,
    nickname,
    lastKnownName:
      peer.name?.trim() || bufferedPatch?.lastKnownName || existing?.lastKnownName || 'Device',
    lastKnownOs: peer.os || bufferedPatch?.lastKnownOs || existing?.lastKnownOs || 'Browser',
    pinnedAt: isFavorite ? existing?.pinnedAt ?? now : null,
    lastSeenAt: peer.lastSeenAt ?? bufferedPatch?.lastSeenAt ?? existing?.lastSeenAt ?? now,
  };
}

export function usePeerPreferences(
  onlineDevices: ConnectedDevice[],
  options?: UsePeerPreferencesOptions
) {
  const hasSharedHydration = options?.hydratedPeerPreferences !== undefined;
  const sharedHydrated = options?.hydratedPeerPreferences ?? null;
  const debounceMs = options?.debounceMs ?? PEER_PREFERENCES_SYNC_DEBOUNCE_MS;
  const isHost = Boolean(options?.isHost);
  const syncedHostFavoriteDeviceIds = options?.syncedHostFavoriteDeviceIds;
  const onSyncHostFavorites = options?.onSyncHostFavorites;

  const [standaloneHydrated, setStandaloneHydrated] = useState<PeerPreference[] | null>(null);
  const [overrides, setOverrides] = useState<Record<string, PeerPreference | null>>({});

  const effectiveHydrated = hasSharedHydration ? sharedHydrated : standaloneHydrated;
  const isHydrated = effectiveHydrated !== null;

  const peerPreferences = useMemo(() => {
    const merged = indexPeerPreferences(effectiveHydrated ?? []);
    for (const [deviceId, value] of Object.entries(overrides)) {
      if (value === null) {
        delete merged[deviceId];
      } else {
        merged[deviceId] = value;
      }
    }
    return merged;
  }, [effectiveHydrated, overrides]);

  const prefsRef = useRef<Record<string, PeerPreference>>({});
  const controllerRef = useRef<PeerPreferenceSyncController | null>(null);
  const hostSyncRef = useRef({ isHost, onSyncHostFavorites, hydrated: false });

  useEffect(() => {
    prefsRef.current = peerPreferences;
  }, [peerPreferences]);

  useEffect(() => {
    hostSyncRef.current.isHost = isHost;
    hostSyncRef.current.onSyncHostFavorites = onSyncHostFavorites;
  }, [isHost, onSyncHostFavorites]);

  const syncHostFavoritesIfNeeded = useCallback(
    (nextSnapshot: Record<string, PeerPreference>) => {
      if (hostSyncRef.current.isHost && hostSyncRef.current.onSyncHostFavorites) {
        void hostSyncRef.current.onSyncHostFavorites(extractFavoriteDeviceIds(nextSnapshot));
      }
    },
    []
  );

  useEffect(() => {
    if (!isHost || !isHydrated || !onSyncHostFavorites || hostSyncRef.current.hydrated) return;
    hostSyncRef.current.hydrated = true;
    const localIds = extractFavoriteDeviceIds(prefsRef.current);
    const serverIds = Array.isArray(syncedHostFavoriteDeviceIds)
      ? [...syncedHostFavoriteDeviceIds].sort()
      : [];
    if (localIds.length > 0 && localIds.join('\0') !== serverIds.join('\0')) {
      void onSyncHostFavorites(localIds);
    }
  }, [isHost, isHydrated, onSyncHostFavorites, syncedHostFavoriteDeviceIds]);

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

    // Best-effort flush before tab teardown; note browsers may still abort async
    // IndexedDB transactions started during pagehide if the page terminates immediately.
    const handlePageHide = () => {
      void controller.flush();
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', handlePageHide);
    }

    return () => {
      if (typeof window !== 'undefined') {
        window.removeEventListener('pagehide', handlePageHide);
      }
      controllerRef.current = null;
      void controller.dispose();
    };
  }, [debounceMs]);

  // Buffer background lastKnownName, lastKnownOs, and lastSeenAt updates for saved peers
  useEffect(() => {
    if (onlineDevices.length === 0) return;
    controllerRef.current?.enqueueOnlineDevices(onlineDevices);
  }, [onlineDevices, isHydrated]);

  const commitPeerPreference = useCallback(
    async (
      deviceId: string,
      nextPreference: PeerPreference | null,
      controller: PeerPreferenceSyncController | null
    ): Promise<void> => {
      if (nextPreference === null) {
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

      prefsRef.current = {
        ...prefsRef.current,
        [deviceId]: nextPreference,
      };
      setOverrides((prev) => ({
        ...prev,
        [deviceId]: nextPreference,
      }));
      if (controller) {
        await controller.persistImmediatePut(nextPreference);
      } else {
        await putPeerPreference(nextPreference);
      }
    },
    []
  );

  const toggleFavoritePeer = useCallback(
    async (peer: PeerIdentityInput): Promise<boolean> => {
      const deviceId = peer.deviceId.trim();
      if (!deviceId) return false;

      const controller = controllerRef.current;
      const bufferedPatch = controller?.consumePendingPatch(deviceId);
      const existing = prefsRef.current[deviceId];
      const nextIsFavorite = !existing?.isFavorite;
      const nickname = existing?.nickname ?? null;
      const nextPreference = buildPeerPreferenceRecord({
        deviceId,
        peer,
        isFavorite: nextIsFavorite,
        nickname,
        existing,
        bufferedPatch,
      });

      await commitPeerPreference(deviceId, nextPreference, controller);
      syncHostFavoritesIfNeeded(prefsRef.current);
      return nextIsFavorite;
    },
    [commitPeerPreference, syncHostFavoritesIfNeeded]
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
      const nextPreference = buildPeerPreferenceRecord({
        deviceId,
        peer,
        isFavorite,
        nickname: normalized,
        existing,
        bufferedPatch,
      });

      await commitPeerPreference(deviceId, nextPreference, controller);
      return normalized;
    },
    [commitPeerPreference]
  );

  const clearFavoritePeer = useCallback(
    async (rawDeviceId: string): Promise<void> => {
      const deviceId = rawDeviceId.trim();
      if (!deviceId) return;

      const controller = controllerRef.current;
      const bufferedPatch = controller?.consumePendingPatch(deviceId);
      const existing = prefsRef.current[deviceId];
      if (!existing || !existing.isFavorite) return;

      const nextPreference: PeerPreference | null = existing.nickname
        ? {
            ...existing,
            lastKnownName: bufferedPatch?.lastKnownName || existing.lastKnownName,
            lastKnownOs: bufferedPatch?.lastKnownOs || existing.lastKnownOs,
            lastSeenAt: bufferedPatch?.lastSeenAt ?? existing.lastSeenAt,
            isFavorite: false,
            pinnedAt: null,
          }
        : null;

      await commitPeerPreference(deviceId, nextPreference, controller);
      syncHostFavoritesIfNeeded(prefsRef.current);
    },
    [commitPeerPreference, syncHostFavoritesIfNeeded]
  );

  const restorePeerPreference = useCallback(async (snapshot: PeerPreference): Promise<void> => {
    const deviceId = snapshot.deviceId.trim();
    if (!deviceId) return;

    const controller = controllerRef.current;
    controller?.consumePendingPatch(deviceId);

    const restored: PeerPreference = {
      ...snapshot,
      deviceId,
    };

    prefsRef.current = {
      ...prefsRef.current,
      [deviceId]: restored,
    };
    setOverrides((prev) => ({
      ...prev,
      [deviceId]: restored,
    }));

    if (controller) {
      await controller.persistImmediatePut(restored);
    } else {
      await putPeerPreference(restored);
    }
    syncHostFavoritesIfNeeded(prefsRef.current);
  }, [syncHostFavoritesIfNeeded]);

  return {
    peerPreferences,
    toggleFavoritePeer,
    setPeerNickname,
    clearFavoritePeer,
    restorePeerPreference,
  };
}
