import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import type { ConnectedDevice } from './useWebSocket';
import {
  deletePeerPreference,
  getAllPeerPreferences,
  putPeerPreference,
  putPeerPreferences,
} from '../utils/historyStore';
import {
  getOfflineFavorites,
  normalizePeerOs,
  sanitizePeerNickname,
  type PeerDeviceOs,
  type PeerPreferenceRecord,
} from '../utils/peerPreferences';

export interface PeerTargetMeta {
  id: string;
  name: string;
  os: PeerDeviceOs | string;
  isOnline?: boolean;
}

const LAST_SEEN_SYNC_INTERVAL_MS = 30_000;

export function usePeerPreferences(devices: ConnectedDevice[], myDeviceId: string) {
  const [peerPreferences, setPeerPreferences] = useState<Record<string, PeerPreferenceRecord>>({});
  const prefsRef = useRef<Record<string, PeerPreferenceRecord>>({});
  const hydratedRef = useRef(false);

  useEffect(() => {
    prefsRef.current = peerPreferences;
  }, [peerPreferences]);

  // Hydrate saved peer preferences from IndexedDB on mount
  useEffect(() => {
    let cancelled = false;
    getAllPeerPreferences().then((records) => {
      if (cancelled) return;
      hydratedRef.current = true;
      setPeerPreferences((prev) => {
        const next: Record<string, PeerPreferenceRecord> = {};
        for (const rec of records) {
          next[rec.deviceId] = rec;
        }
        // Preserve any edits made before hydration resolved
        for (const [id, rec] of Object.entries(prev)) {
          next[id] = rec;
        }
        prefsRef.current = next;
        return next;
      });
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // Refresh lastKnownName, lastKnownOs, and lastSeenAt whenever saved peers are seen online
  useEffect(() => {
    if (!hydratedRef.current || devices.length === 0) return;

    const currentPrefs = prefsRef.current;
    const now = Date.now();
    const updates: PeerPreferenceRecord[] = [];

    for (const dev of devices) {
      if (!dev || !dev.id || dev.id === myDeviceId) continue;
      const existing = currentPrefs[dev.id];
      if (!existing) continue;

      const normalizedOs = normalizePeerOs(dev.os);
      const nextName = (dev.name || existing.lastKnownName || 'Device').trim() || 'Device';
      const nameChanged = existing.lastKnownName !== nextName;
      const osChanged = existing.lastKnownOs !== normalizedOs;
      const seenStale = now - existing.lastSeenAt >= LAST_SEEN_SYNC_INTERVAL_MS;

      if (nameChanged || osChanged || seenStale) {
        updates.push({
          ...existing,
          lastKnownName: nextName,
          lastKnownOs: normalizedOs,
          lastSeenAt: now,
        });
      }
    }

    if (updates.length === 0) return;

    let cancelled = false;
    void putPeerPreferences(updates).then(() => {
      if (cancelled) return;
      setPeerPreferences((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const rec of updates) {
          const cur = next[rec.deviceId];
          if (!cur) continue;
          // Preserve any newer nickname/isFavorite edits while applying refreshed metadata
          next[rec.deviceId] = {
            ...cur,
            lastKnownName: rec.lastKnownName,
            lastKnownOs: rec.lastKnownOs,
            lastSeenAt: Math.max(cur.lastSeenAt, rec.lastSeenAt),
          };
          changed = true;
        }
        return changed ? next : prev;
      });
    });

    return () => {
      cancelled = true;
    };
  }, [devices, myDeviceId]);

  const toggleFavorite = useCallback((peer: PeerTargetMeta): boolean => {
    if (!peer.id) return false;
    const now = Date.now();
    const existing = prefsRef.current[peer.id];
    const nextIsFavorite = !existing?.isFavorite;
    const nickname = existing?.nickname ?? null;

    if (!nextIsFavorite && !nickname) {
      setPeerPreferences((prev) => {
        if (!(peer.id in prev)) return prev;
        const next = { ...prev };
        delete next[peer.id];
        prefsRef.current = next;
        return next;
      });
      void deletePeerPreference(peer.id);
      return false;
    }

    const record: PeerPreferenceRecord = {
      deviceId: peer.id,
      isFavorite: nextIsFavorite,
      nickname,
      lastKnownName: (peer.name || existing?.lastKnownName || 'Device').trim() || 'Device',
      lastKnownOs: normalizePeerOs(peer.os || existing?.lastKnownOs),
      pinnedAt: nextIsFavorite ? now : null,
      lastSeenAt: peer.isOnline === false ? existing?.lastSeenAt ?? now : now,
    };

    setPeerPreferences((prev) => {
      const next = { ...prev, [peer.id]: record };
      prefsRef.current = next;
      return next;
    });
    void putPeerPreference(record);
    return nextIsFavorite;
  }, []);

  const setNickname = useCallback(
    (peer: PeerTargetMeta, rawNickname: string): string | null => {
      if (!peer.id) return null;
      const now = Date.now();
      const existing = prefsRef.current[peer.id];
      const sanitized = sanitizePeerNickname(rawNickname);
      const isFavorite = Boolean(existing?.isFavorite);

      if (!sanitized && !isFavorite) {
        setPeerPreferences((prev) => {
          if (!(peer.id in prev)) return prev;
          const next = { ...prev };
          delete next[peer.id];
          prefsRef.current = next;
          return next;
        });
        void deletePeerPreference(peer.id);
        return null;
      }

      const record: PeerPreferenceRecord = {
        deviceId: peer.id,
        isFavorite,
        nickname: sanitized,
        lastKnownName: (peer.name || existing?.lastKnownName || 'Device').trim() || 'Device',
        lastKnownOs: normalizePeerOs(peer.os || existing?.lastKnownOs),
        pinnedAt: isFavorite ? existing?.pinnedAt ?? now : null,
        lastSeenAt: peer.isOnline === false ? existing?.lastSeenAt ?? now : now,
      };

      setPeerPreferences((prev) => {
        const next = { ...prev, [peer.id]: record };
        prefsRef.current = next;
        return next;
      });
      void putPeerPreference(record);
      return sanitized;
    },
    [],
  );

  const offlineFavorites = useMemo(
    () => getOfflineFavorites(devices, peerPreferences, myDeviceId),
    [devices, peerPreferences, myDeviceId],
  );

  return {
    peerPreferences,
    offlineFavorites,
    toggleFavorite,
    setNickname,
  };
}
