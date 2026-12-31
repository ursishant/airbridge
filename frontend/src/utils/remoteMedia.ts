import type { TranslationKey } from '../i18n/types';

export type MediaPlaybackStatus = 'playing' | 'paused' | 'stopped' | 'unknown';

export type MediaAction = 'play' | 'pause' | 'play_pause' | 'next' | 'previous';

export interface RemoteMediaCapabilities {
  media: boolean;
  volume: boolean;
  platform?: string;
}

export interface RemoteMediaState {
  enabled: boolean;
  title: string;
  artist: string;
  status: MediaPlaybackStatus;
  volume: number | null;
  muted: boolean | null;
  positionMs: number | null;
  durationMs: number | null;
  canSeek: boolean;
  activePlayer: string | null;
  players: string[];
  capabilities: RemoteMediaCapabilities;
  updatedAt: number;
}

export interface MediaErrorPayload {
  code?: unknown;
  reason?: unknown;
  message?: unknown;
}

export const VALID_MEDIA_ACTIONS: ReadonlySet<MediaAction> = new Set([
  'play',
  'pause',
  'play_pause',
  'next',
  'previous',
]);

export function clampVolumePercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

export function clampSeekPositionMs(
  positionMs: number,
  durationMs?: number | null
): number {
  if (!Number.isFinite(positionMs) || positionMs <= 0) return 0;
  const rounded = Math.round(positionMs);
  if (typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0) {
    return Math.min(rounded, Math.round(durationMs));
  }
  return rounded;
}

export function formatMediaTime(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) {
    return '0:00';
  }
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const secStr = String(seconds).padStart(2, '0');
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${secStr}`;
  }
  return `${minutes}:${secStr}`;
}

export function formatPlayerDisplayName(playerId: string): string {
  const trimmed = playerId.trim();
  if (!trimmed) return '';
  let base = trimmed;
  // Strip MPRIS instance suffixes like chromium.instance1234
  const instanceIdx = base.indexOf('.instance');
  if (instanceIdx > 0) {
    base = base.slice(0, instanceIdx);
  }
  // Strip Windows .exe suffix or UWP package family suffixes
  base = base.replace(/\.exe$/i, '');
  const bangIdx = base.indexOf('!');
  if (bangIdx > 0) {
    base = base.slice(bangIdx + 1);
  }
  if (!base) return trimmed;
  return base.charAt(0).toUpperCase() + base.slice(1);
}

export function normalizePlaybackStatus(raw: unknown): MediaPlaybackStatus {
  if (typeof raw !== 'string') return 'unknown';
  const cleaned = raw.trim().toLowerCase();
  if (cleaned === 'playing') return 'playing';
  if (cleaned === 'paused') return 'paused';
  if (cleaned === 'stopped') return 'stopped';
  return 'unknown';
}

export function normalizeRemoteMediaState(raw: unknown): RemoteMediaState | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const rawCaps =
    obj.capabilities && typeof obj.capabilities === 'object' && !Array.isArray(obj.capabilities)
      ? (obj.capabilities as Record<string, unknown>)
      : {};

  const numOrNull = (v: unknown, min: number): number | null =>
    typeof v === 'number' && Number.isFinite(v) && v >= min ? Math.round(v) : null;

  const volume =
    typeof obj.volume === 'number' && Number.isFinite(obj.volume)
      ? clampVolumePercent(obj.volume)
      : null;
  const muted = typeof obj.muted === 'boolean' ? obj.muted : null;
  const positionMs = numOrNull(obj.positionMs, 0);
  const durationMs = numOrNull(obj.durationMs, 1);
  const canSeek = Boolean(obj.canSeek) && durationMs !== null;
  const players = Array.isArray(obj.players)
    ? Array.from(
        new Set(
          obj.players
            .filter((x): x is string => typeof x === 'string')
            .map((x) => x.trim())
            .filter(Boolean)
        )
      )
    : [];
  const activePlayer =
    typeof obj.activePlayer === 'string' && obj.activePlayer.trim()
      ? obj.activePlayer.trim()
      : null;

  const updatedAt =
    typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt)
      ? obj.updatedAt
      : Date.now();

  return {
    enabled: Boolean(obj.enabled),
    title: typeof obj.title === 'string' ? obj.title.trim() : '',
    artist: typeof obj.artist === 'string' ? obj.artist.trim() : '',
    status: normalizePlaybackStatus(obj.status),
    volume,
    muted,
    positionMs,
    durationMs,
    canSeek,
    activePlayer,
    players,
    capabilities: {
      media: Boolean(rawCaps.media),
      volume: Boolean(rawCaps.volume),
      ...(typeof rawCaps.platform === 'string' ? { platform: rawCaps.platform } : {}),
    },
    updatedAt,
  };
}

export function resolveMediaErrorTranslationKey(err: MediaErrorPayload): TranslationKey {
  const code = typeof err.code === 'string' ? err.code.trim().toUpperCase() : '';
  const reason = typeof err.reason === 'string' ? err.reason.trim().toLowerCase() : '';

  if (code === 'PERMISSION_DENIED' || reason === 'disabled_by_host') {
    return 'ws.mediaErrorDisabled';
  }
  if (code === 'RATE_LIMITED' || reason === 'rate_limited') {
    return 'ws.mediaErrorRateLimited';
  }
  if (code === 'CAPABILITY_UNAVAILABLE' || reason === 'capability_unavailable') {
    return 'ws.mediaErrorUnavailable';
  }
  if (code === 'INVALID_ARGUMENT') {
    return 'ws.mediaErrorInvalid';
  }
  return 'ws.mediaErrorFailed';
}
