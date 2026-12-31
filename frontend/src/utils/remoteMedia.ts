import type { TranslationKey } from '../i18n/types';

export type MediaPlaybackStatus = 'playing' | 'paused' | 'stopped' | 'unknown';

export type MediaAction = 'play' | 'pause' | 'play_pause' | 'next' | 'previous';

export type RemoteMediaSyncPhase =
  | 'disabled'
  | 'offline'
  | 'syncing'
  | 'unavailable'
  | 'ready';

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
  capabilities: RemoteMediaCapabilities;
  updatedAt: number;
}

export interface MediaErrorPayload {
  code?: unknown;
  reason?: unknown;
  message?: unknown;
  ackCommandId?: unknown;
}

export interface RemoteMediaInlineError {
  id: number;
  key: TranslationKey;
  code?: string;
  reason?: string;
  ackCommandId: number | null;
  timestamp: number;
}

export interface PendingVolumeCommand {
  commandId: number;
  targetVolume: number;
}

export const VOLUME_ACK_TIMEOUT_MS = 2000;

export const VALID_MEDIA_ACTIONS: ReadonlySet<MediaAction> = new Set([
  'play',
  'pause',
  'play_pause',
  'next',
  'previous',
]);

export function parseAckCommandId(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) {
    return raw;
  }
  return null;
}

export function reconcileIncomingMediaState(
  incoming: RemoteMediaState,
  ackCommandId: number | null,
  pendingVolume: PendingVolumeCommand | null
): { state: RemoteMediaState; acknowledged: boolean } {
  if (!pendingVolume) {
    return { state: incoming, acknowledged: true };
  }
  if (ackCommandId !== null && ackCommandId >= pendingVolume.commandId) {
    return { state: incoming, acknowledged: true };
  }
  return {
    state: {
      ...incoming,
      volume: pendingVolume.targetVolume,
    },
    acknowledged: false,
  };
}

export function shouldClearPendingVolumeOnError(
  ackCommandId: number | null,
  pendingVolume: PendingVolumeCommand | null
): boolean {
  if (!pendingVolume) return false;
  if (ackCommandId === null) return true;
  return ackCommandId >= pendingVolume.commandId;
}

export function resolveRemoteMediaSyncPhase(params: {
  isConnected: boolean;
  allowRemoteMediaControl: boolean;
  mediaState: RemoteMediaState | null;
  isSyncing?: boolean;
}): RemoteMediaSyncPhase {
  if (!params.allowRemoteMediaControl || params.mediaState?.enabled === false) {
    return 'disabled';
  }
  if (!params.isConnected) {
    return 'offline';
  }
  if (params.isSyncing || params.mediaState === null) {
    return 'syncing';
  }
  if (!params.mediaState.capabilities.media && !params.mediaState.capabilities.volume) {
    return 'unavailable';
  }
  return 'ready';
}

export function resolvePrimaryPlaybackAction(status: MediaPlaybackStatus): MediaAction {
  if (status === 'playing') return 'pause';
  if (status === 'unknown') return 'play_pause';
  return 'play';
}

export interface MediaSyncInternalRef {
  state: RemoteMediaState | null;
  cmdSeq: number;
  errSeq: number;
  pendingVol: PendingVolumeCommand | null;
  lastVol: number | null;
  timer: ReturnType<typeof setTimeout> | null;
}

export interface MediaSyncControllerCallbacks {
  clearPendingVolumeAck: () => void;
  setMediaState: (
    updater: RemoteMediaState | null | ((prev: RemoteMediaState | null) => RemoteMediaState | null)
  ) => void;
  setMediaError: (err: RemoteMediaInlineError | null) => void;
  setIsMediaSyncing: (syncing: boolean) => void;
}

export function handleIncomingMediaStateUpdate(
  rawPayload: unknown,
  rawAckId: unknown,
  ref: MediaSyncInternalRef,
  cb: MediaSyncControllerCallbacks
): void {
  const normalized = normalizeRemoteMediaState(rawPayload);
  if (!normalized) return;
  ref.lastVol = normalized.volume;
  const ackCommandId = parseAckCommandId(rawAckId);
  if (!normalized.enabled) {
    cb.clearPendingVolumeAck();
    ref.state = null;
    cb.setMediaState(null);
    cb.setMediaError(null);
    cb.setIsMediaSyncing(false);
    return;
  }
  const { state: reconciled, acknowledged } = reconcileIncomingMediaState(
    normalized,
    ackCommandId,
    ref.pendingVol
  );
  if (acknowledged && ref.pendingVol !== null) {
    cb.clearPendingVolumeAck();
  }
  ref.state = reconciled;
  cb.setMediaState(reconciled);
  cb.setMediaError(null);
  cb.setIsMediaSyncing(false);
}

export function handleIncomingMediaError(
  errorData: MediaErrorPayload,
  ref: MediaSyncInternalRef,
  cb: MediaSyncControllerCallbacks,
  onToastError: (key: TranslationKey) => void
): void {
  const errKey = resolveMediaErrorTranslationKey(errorData);
  const ackCommandId = parseAckCommandId(errorData.ackCommandId);
  onToastError(errKey);
  cb.setIsMediaSyncing(false);
  if (errorData.code === 'PERMISSION_DENIED' || errorData.reason === 'disabled_by_host') {
    cb.clearPendingVolumeAck();
    ref.lastVol = null;
    ref.state = null;
    cb.setMediaState(null);
    cb.setMediaError(null);
    return;
  }
  if (shouldClearPendingVolumeOnError(ackCommandId, ref.pendingVol)) {
    cb.clearPendingVolumeAck();
    const confirmedVolume = ref.lastVol;
    cb.setMediaState((prev) => {
      if (!prev) return prev;
      const reverted = { ...prev, volume: confirmedVolume };
      ref.state = reverted;
      return reverted;
    });
  }
  ref.errSeq += 1;
  cb.setMediaError({
    id: ref.errSeq,
    key: errKey,
    ...(typeof errorData.code === 'string' ? { code: errorData.code } : {}),
    ...(typeof errorData.reason === 'string' ? { reason: errorData.reason } : {}),
    ackCommandId,
    timestamp: Date.now(),
  });
}

export function clampVolumePercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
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

  const rawVol = obj.volume;
  const volume =
    typeof rawVol === 'number' && Number.isFinite(rawVol)
      ? clampVolumePercent(rawVol)
      : null;

  const muted = typeof obj.muted === 'boolean' ? obj.muted : null;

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
