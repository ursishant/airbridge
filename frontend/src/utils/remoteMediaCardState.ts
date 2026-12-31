import type {
  MediaAction,
  MediaPlaybackStatus,
  RemoteMediaState,
} from './remoteMedia.ts';

export type RemoteMediaCardState = 'disabled' | 'offline' | 'syncing' | 'unavailable' | 'ready';

export const VOLUME_DEBOUNCE_MS = 100;
export const VOLUME_RECONCILE_TIMEOUT_MS = 1500;

export interface VolumeDraftState {
  value: number;
  baselineMediaState: RemoteMediaState | null;
  sent: boolean;
  isDragging: boolean;
}

export function resolveRemoteMediaCardState(params: {
  isConnected: boolean;
  allowRemoteMediaControl: boolean;
  mediaState: RemoteMediaState | null;
}): RemoteMediaCardState {
  const { isConnected, allowRemoteMediaControl, mediaState } = params;
  if (!isConnected) {
    return 'offline';
  }
  if (!allowRemoteMediaControl || mediaState?.enabled === false) {
    return 'disabled';
  }
  if (!mediaState) {
    return 'syncing';
  }
  if (!mediaState.capabilities.media && !mediaState.capabilities.volume) {
    return 'unavailable';
  }
  return 'ready';
}

export function resolvePrimaryPlaybackAction(status: MediaPlaybackStatus): MediaAction {
  if (status === 'playing') return 'pause';
  if (status === 'unknown') return 'play_pause';
  return 'play';
}

export function resolveActiveDraftVolume(params: {
  cardState: RemoteMediaCardState;
  volumeDraft: VolumeDraftState | null;
  mediaState: RemoteMediaState | null;
}): number | null {
  const { cardState, volumeDraft, mediaState } = params;
  if (cardState !== 'ready' || volumeDraft === null) {
    return null;
  }
  const hasNewerServerState =
    volumeDraft.sent &&
    !volumeDraft.isDragging &&
    mediaState !== volumeDraft.baselineMediaState;
  return hasNewerServerState ? null : volumeDraft.value;
}
