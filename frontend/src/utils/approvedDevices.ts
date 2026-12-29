import type { ConnectedDevice } from '../hooks/useWebSocket.ts';
import type { RoomDirectoryEntry } from './roomDirectory.ts';

export type ApprovedDeviceInput =
  | string
  | {
      id?: string;
      deviceId?: string;
      name?: string;
      os?: string;
      lastSeenAt?: number;
    };

export interface ResolvedApprovedDevice {
  deviceId: string;
  displayName: string;
  os: string | null;
  isOnline: boolean;
  lastSeenAt: number | null;
  hasMetadata: boolean;
  isFallbackId: boolean;
}

export interface BulkRevokeOfflineResult {
  revokedIds: string[];
  failedIds: string[];
}

export function truncateDeviceId(deviceId: string): string {
  const trimmed = deviceId.trim();
  if (trimmed.length <= 14) {
    return trimmed;
  }
  return `${trimmed.slice(0, 8)}…${trimmed.slice(-4)}`;
}

function normalizeApprovedEntry(
  entry: ApprovedDeviceInput | null | undefined
): { deviceId: string; fallbackName: string | null; fallbackOs: string | null; fallbackLastSeenAt: number | null } | null {
  if (typeof entry === 'string') {
    const deviceId = entry.trim();
    if (!deviceId) return null;
    return {
      deviceId,
      fallbackName: null,
      fallbackOs: null,
      fallbackLastSeenAt: null,
    };
  }
  if (!entry || typeof entry !== 'object') {
    return null;
  }
  const rawId = typeof entry.deviceId === 'string' ? entry.deviceId : entry.id;
  const deviceId = typeof rawId === 'string' ? rawId.trim() : '';
  if (!deviceId) return null;
  const fallbackName =
    typeof entry.name === 'string' && entry.name.trim().length > 0 ? entry.name.trim() : null;
  const fallbackOs =
    typeof entry.os === 'string' && entry.os.trim().length > 0 ? entry.os.trim() : null;
  const fallbackLastSeenAt =
    typeof entry.lastSeenAt === 'number' && Number.isFinite(entry.lastSeenAt) && entry.lastSeenAt > 0
      ? entry.lastSeenAt
      : null;
  return { deviceId, fallbackName, fallbackOs, fallbackLastSeenAt };
}

function pickTimestamp(...candidates: Array<number | null | undefined>): number | null {
  for (const value of candidates) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      return value;
    }
  }
  return null;
}

export function resolveApprovedDevices(
  approvedDevices: ReadonlyArray<ApprovedDeviceInput> | null | undefined,
  connectedDevices?: ReadonlyArray<ConnectedDevice> | null,
  roomDirectory?: ReadonlyArray<RoomDirectoryEntry> | null
): ResolvedApprovedDevice[] {
  if (!Array.isArray(approvedDevices) || approvedDevices.length === 0) {
    return [];
  }

  const hasConnectedList = Array.isArray(connectedDevices);
  const connectedById = new Map<string, ConnectedDevice>();
  if (hasConnectedList) {
    for (const dev of connectedDevices) {
      if (dev && typeof dev.id === 'string' && dev.id.trim()) {
        connectedById.set(dev.id.trim(), dev);
      }
    }
  }

  const directoryById = new Map<string, RoomDirectoryEntry>();
  if (Array.isArray(roomDirectory)) {
    for (const entry of roomDirectory) {
      if (entry && typeof entry.deviceId === 'string' && entry.deviceId.trim()) {
        directoryById.set(entry.deviceId.trim(), entry);
      }
    }
  }

  const seenIds = new Set<string>();
  const resolved: ResolvedApprovedDevice[] = [];

  for (const rawEntry of approvedDevices) {
    const normalized = normalizeApprovedEntry(rawEntry);
    if (!normalized || seenIds.has(normalized.deviceId)) {
      continue;
    }
    seenIds.add(normalized.deviceId);

    const livePeer = connectedById.get(normalized.deviceId);
    const dirEntry = directoryById.get(normalized.deviceId);

    const alias =
      (typeof dirEntry?.roomAlias === 'string' && dirEntry.roomAlias.trim()) ||
      (typeof livePeer?.roomAlias === 'string' && livePeer.roomAlias.trim()) ||
      '';
    const liveName = typeof livePeer?.name === 'string' ? livePeer.name.trim() : '';
    const lastKnownName =
      typeof dirEntry?.lastKnownName === 'string' ? dirEntry.lastKnownName.trim() : '';
    const resolvedLabel = alias || liveName || lastKnownName || normalized.fallbackName || '';

    const isFallbackId = resolvedLabel.length === 0;
    const displayName = isFallbackId ? truncateDeviceId(normalized.deviceId) : resolvedLabel;

    const liveOs = typeof livePeer?.os === 'string' ? livePeer.os.trim() : '';
    const dirOs = typeof dirEntry?.os === 'string' ? dirEntry.os.trim() : '';
    const os = liveOs || dirOs || normalized.fallbackOs || null;

    const isOnline = livePeer
      ? true
      : hasConnectedList
        ? false
        : Boolean(dirEntry?.isOnline);

    const lastSeenAt = pickTimestamp(
      livePeer?.lastSeenAt,
      livePeer?.lastSeen,
      dirEntry?.lastSeenAt,
      livePeer?.connectedAt,
      normalized.fallbackLastSeenAt
    );

    const hasMetadata = Boolean(livePeer || dirEntry || normalized.fallbackName || normalized.fallbackOs);

    resolved.push({
      deviceId: normalized.deviceId,
      displayName,
      os,
      isOnline,
      lastSeenAt,
      hasMetadata,
      isFallbackId,
    });
  }

  return resolved.sort((a, b) => {
    if (a.isOnline !== b.isOnline) {
      return a.isOnline ? -1 : 1;
    }
    if (a.isOnline) {
      return (
        a.displayName.toLowerCase().localeCompare(b.displayName.toLowerCase()) ||
        a.deviceId.localeCompare(b.deviceId)
      );
    }
    const aTime = a.lastSeenAt ?? -1;
    const bTime = b.lastSeenAt ?? -1;
    if (aTime !== bTime) {
      return bTime - aTime;
    }
    return (
      a.displayName.toLowerCase().localeCompare(b.displayName.toLowerCase()) ||
      a.deviceId.localeCompare(b.deviceId)
    );
  });
}

export async function revokeOfflineApprovedDevices(
  offlineDeviceIds: ReadonlyArray<string>,
  onKickDevice: (deviceId: string) => Promise<boolean>
): Promise<BulkRevokeOfflineResult> {
  const uniqueIds = Array.from(
    new Set(
      offlineDeviceIds
        .map((id) => (typeof id === 'string' ? id.trim() : ''))
        .filter((id) => id.length > 0)
    )
  );
  const revokedIds: string[] = [];
  const failedIds: string[] = [];

  for (const deviceId of uniqueIds) {
    try {
      const ok = await onKickDevice(deviceId);
      if (ok) {
        revokedIds.push(deviceId);
      } else {
        failedIds.push(deviceId);
      }
    } catch {
      failedIds.push(deviceId);
    }
  }

  return { revokedIds, failedIds };
}
