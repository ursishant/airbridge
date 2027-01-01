import type { TranslationKey } from '../i18n/types';

export type MediaPlaybackStatus = 'playing' | 'paused' | 'stopped' | 'unknown';

export type MediaAction = 'play' | 'pause' | 'play_pause' | 'next' | 'previous';

export interface AudioOutputDevice {
  id: string;
  name: string;
  isDefault: boolean;
}

export interface RemoteMediaCapabilities {
  media: boolean;
  volume: boolean;
  outputSwitch: boolean;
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
  audioOutputs: AudioOutputDevice[];
  activeAudioOutputId: string;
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

export function clampVolumePercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

const str = (v: unknown, max?: number): string =>
  typeof v === 'string' ? (max ? v.trim().slice(0, max) : v.trim()) : '';

export function normalizePlaybackStatus(raw: unknown): MediaPlaybackStatus {
  const cleaned = str(raw).toLowerCase();
  if (cleaned === 'playing' || cleaned === 'paused' || cleaned === 'stopped') {
    return cleaned;
  }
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

  const players: string[] = [];
  if (Array.isArray(obj.players)) {
    for (const item of obj.players) {
      const cleaned = str(item, 128);
      if (cleaned && !players.includes(cleaned)) {
        players.push(cleaned);
        if (players.length >= 20) break;
      }
    }
  }

  const audioOutputs: AudioOutputDevice[] = [];
  let activeAudioOutputId = str(obj.activeAudioOutputId, 256);
  if (Array.isArray(obj.audioOutputs)) {
    for (const item of obj.audioOutputs) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const id = str(rec.id, 256);
      if (!id || audioOutputs.some((o) => o.id === id)) continue;
      const isDefault = activeAudioOutputId ? id === activeAudioOutputId : Boolean(rec.isDefault);
      if (isDefault) activeAudioOutputId = id;
      audioOutputs.push({ id, name: str(rec.name, 128) || id.slice(0, 128), isDefault });
      if (audioOutputs.length >= 20) break;
    }
  }
  if (activeAudioOutputId && !audioOutputs.some((o) => o.id === activeAudioOutputId)) {
    activeAudioOutputId = '';
  }

  const rawHash = str(obj.artworkHash).toLowerCase();

  return {
    enabled: Boolean(obj.enabled),
    title: str(obj.title),
    artist: str(obj.artist),
    status: normalizePlaybackStatus(obj.status),
    positionMs: numOrNull(obj.positionMs, 0),
    durationMs: numOrNull(obj.durationMs, 1),
    canSeek: Boolean(obj.canSeek),
    activePlayer: str(obj.activePlayer, 128),
    players,
    artworkHash: ARTWORK_HASH_RE.test(rawHash) ? rawHash : null,
    volume:
      typeof obj.volume === 'number' && Number.isFinite(obj.volume)
        ? clampVolumePercent(obj.volume)
        : null,
    muted: typeof obj.muted === 'boolean' ? obj.muted : null,
    audioOutputs,
    activeAudioOutputId,
    capabilities: {
      media: Boolean(rawCaps.media),
      volume: Boolean(rawCaps.volume),
      outputSwitch: Boolean(rawCaps.outputSwitch),
      ...(typeof rawCaps.platform === 'string' ? { platform: rawCaps.platform } : {}),
      ...(typeof rawCaps.nowPlaying === 'boolean' ? { nowPlaying: rawCaps.nowPlaying } : {}),
    },
    updatedAt:
      typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt)
        ? obj.updatedAt
        : Date.now(),
  };
}

export function resolveMediaErrorTranslationKey(err: MediaErrorPayload): TranslationKey {
  const code = str(err.code).toUpperCase();
  const reason = str(err.reason).toLowerCase();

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
