export type PeerDeviceOs = 'Android' | 'macOS' | 'Windows' | 'iOS' | 'Linux' | 'Browser';

export interface PeerPreferenceRecord {
  deviceId: string;
  isFavorite: boolean;
  nickname: string | null;
  lastKnownName: string;
  lastKnownOs: PeerDeviceOs;
  pinnedAt: number | null;
  lastSeenAt: number;
}

export interface PeerLike {
  id: string;
  name: string;
  os?: string;
  connectedAt?: number;
}

export interface ResolvedPeerDisplayLabel {
  primaryName: string;
  rawName: string;
  hasCustomNickname: boolean;
  secondaryLabel: string;
  isFavorite: boolean;
}

export const PEER_NICKNAME_MAX_LENGTH = 40;

const VALID_OS_VALUES: ReadonlySet<string> = new Set([
  'Android',
  'macOS',
  'Windows',
  'iOS',
  'Linux',
  'Browser',
]);

export function normalizePeerOs(os: unknown): PeerDeviceOs {
  if (typeof os === 'string' && VALID_OS_VALUES.has(os)) {
    return os as PeerDeviceOs;
  }
  return 'Browser';
}

/**
 * Strips ASCII/C1 control characters, trims surrounding whitespace,
 * and limits the nickname to 40 Unicode code points.
 * Returns null when the resulting string is empty.
 */
export function sanitizePeerNickname(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  let cleaned = '';
  for (const ch of raw) {
    const code = ch.codePointAt(0) ?? 0;
    // Skip C0 control chars (0x00-0x1F) and DEL + C1 control chars (0x7F-0x9F)
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      continue;
    }
    cleaned += ch;
  }
  const trimmed = cleaned.trim();
  if (!trimmed) return null;
  const limited = Array.from(trimmed).slice(0, PEER_NICKNAME_MAX_LENGTH).join('').trim();
  return limited.length > 0 ? limited : null;
}

export function resolvePeerDisplayLabel(
  device: PeerLike,
  pref?: PeerPreferenceRecord | null,
): ResolvedPeerDisplayLabel {
  const rawName = (device.name || 'Device').trim() || 'Device';
  const sanitizedNickname = sanitizePeerNickname(pref?.nickname);
  const hasCustomNickname = Boolean(sanitizedNickname);
  const primaryName = sanitizedNickname ?? rawName;
  const osLabel = typeof device.os === 'string' ? device.os.trim() : '';
  const secondaryLabel = hasCustomNickname
    ? osLabel
      ? `${rawName} · ${osLabel}`
      : rawName
    : osLabel;

  return {
    primaryName,
    rawName,
    hasCustomNickname,
    secondaryLabel,
    isFavorite: Boolean(pref?.isFavorite),
  };
}

export function sortPeersByFavorite<T extends PeerLike>(
  devices: T[],
  prefsMap: Record<string, PeerPreferenceRecord>,
): T[] {
  return devices
    .map((device, index) => ({ device, index }))
    .sort((a, b) => {
      const prefA = prefsMap[a.device.id];
      const prefB = prefsMap[b.device.id];
      const favA = Boolean(prefA?.isFavorite);
      const favB = Boolean(prefB?.isFavorite);
      if (favA !== favB) {
        return favA ? -1 : 1;
      }
      if (favA && favB) {
        const pinA = typeof prefA?.pinnedAt === 'number' ? prefA.pinnedAt : 0;
        const pinB = typeof prefB?.pinnedAt === 'number' ? prefB.pinnedAt : 0;
        if (pinA !== pinB) {
          return pinB - pinA;
        }
      }
      return a.index - b.index;
    })
    .map((entry) => entry.device);
}

export function getOfflineFavorites(
  onlineDevices: PeerLike[],
  prefsMap: Record<string, PeerPreferenceRecord>,
  myDeviceId?: string,
): PeerPreferenceRecord[] {
  const onlineIds = new Set(onlineDevices.map((d) => d.id));
  return Object.values(prefsMap)
    .filter(
      (pref) =>
        pref.isFavorite &&
        pref.deviceId !== myDeviceId &&
        !onlineIds.has(pref.deviceId),
    )
    .sort((a, b) => {
      const pinA = typeof a.pinnedAt === 'number' ? a.pinnedAt : 0;
      const pinB = typeof b.pinnedAt === 'number' ? b.pinnedAt : 0;
      if (pinA !== pinB) return pinB - pinA;
      return b.lastSeenAt - a.lastSeenAt;
    });
}

export function formatLastSeen(lastSeenAt: number, now: number = Date.now()): string {
  if (!Number.isFinite(lastSeenAt) || lastSeenAt <= 0) {
    return 'recently';
  }
  const diffMs = Math.max(0, now - lastSeenAt);
  const diffMins = Math.floor(diffMs / 60_000);
  if (diffMins < 1) return 'just now';
  if (diffMins < 60) return `${diffMins}m ago`;
  const diffHours = Math.floor(diffMins / 60);
  if (diffHours < 24) return `${diffHours}h ago`;
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays === 1) return 'yesterday';
  if (diffDays < 30) return `${diffDays}d ago`;
  const diffMonths = Math.floor(diffDays / 30);
  return `${diffMonths}mo ago`;
}
