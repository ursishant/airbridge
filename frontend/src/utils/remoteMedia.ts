import type { TranslationKey } from '../i18n/types';

export type MediaPlaybackStatus = 'playing' | 'paused' | 'stopped' | 'unknown';

export type MediaAction = 'play' | 'pause' | 'play_pause' | 'next' | 'previous';

export interface RemoteMediaCapabilities {
  media: boolean;
  volume: boolean;
  platform?: string;
  nowPlaying?: boolean;
}

export interface RemoteMediaState {
  enabled: boolean;
  title: string;
  artist: string;
  status: MediaPlaybackStatus;
  positionMs: number | null;
  durationMs: number | null;
  canSeek: boolean;
  activePlayer: string;
  players: string[];
  artworkHash: string | null;
  volume: number | null;
  muted: boolean | null;
  capabilities: RemoteMediaCapabilities;
  updatedAt: number;
}

export interface MediaErrorPayload {
  code?: unknown;
  reason?: unknown;
  message?: unknown;
}

const ARTWORK_HASH_RE = /^[a-f0-9]{64}$/;

export const VALID_MEDIA_ACTIONS: ReadonlySet<MediaAction> = new Set([
  'play',
  'pause',
  'play_pause',
  'next',
  'previous',
]);

const isObj = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

export function clampVolumePercent(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(100, Math.round(value))) : 0;
}

export function normalizePlaybackStatus(raw: unknown): MediaPlaybackStatus {
  const cleaned = str(raw).toLowerCase();
  return cleaned === 'playing' || cleaned === 'paused' || cleaned === 'stopped'
    ? cleaned
    : 'unknown';
}

export function normalizeRemoteMediaState(raw: unknown): RemoteMediaState | null {
  if (!isObj(raw)) return null;
  const rawCaps = isObj(raw.capabilities) ? raw.capabilities : {};
  const num = (v: unknown, min: number): number | null => (isNum(v) && v >= min ? Math.round(v) : null);
  const players = Array.isArray(raw.players)
    ? [...new Set(raw.players.map((p) => str(p).slice(0, 128)).filter(Boolean))].slice(0, 20)
    : [];
  const rawHash = str(raw.artworkHash).toLowerCase();

  return {
    enabled: Boolean(raw.enabled),
    title: str(raw.title),
    artist: str(raw.artist),
    status: normalizePlaybackStatus(raw.status),
    positionMs: num(raw.positionMs, 0),
    durationMs: num(raw.durationMs, 1),
    canSeek: Boolean(raw.canSeek),
    activePlayer: str(raw.activePlayer).slice(0, 128),
    players,
    artworkHash: ARTWORK_HASH_RE.test(rawHash) ? rawHash : null,
    volume: isNum(raw.volume) ? clampVolumePercent(raw.volume) : null,
    muted: typeof raw.muted === 'boolean' ? raw.muted : null,
    capabilities: {
      media: Boolean(rawCaps.media),
      volume: Boolean(rawCaps.volume),
      ...(typeof rawCaps.platform === 'string' ? { platform: rawCaps.platform } : {}),
      ...(typeof rawCaps.nowPlaying === 'boolean' ? { nowPlaying: rawCaps.nowPlaying } : {}),
    },
    updatedAt: isNum(raw.updatedAt) ? raw.updatedAt : Date.now(),
  };
}

export function resolveMediaErrorTranslationKey(err: MediaErrorPayload): TranslationKey {
  const code = str(err.code).toUpperCase();
  const reason = str(err.reason).toLowerCase();
  if (code === 'PERMISSION_DENIED' || reason === 'disabled_by_host') return 'ws.mediaErrorDisabled';
  if (code === 'RATE_LIMITED' || reason === 'rate_limited') return 'ws.mediaErrorRateLimited';
  if (code === 'CAPABILITY_UNAVAILABLE' || reason === 'capability_unavailable') {
    return 'ws.mediaErrorUnavailable';
  }
  return code === 'INVALID_ARGUMENT' ? 'ws.mediaErrorInvalid' : 'ws.mediaErrorFailed';
}
