import React, { useEffect, useId, useRef, useState } from 'react';
import {
  Lock,
  Music,
  Pause,
  Play,
  SkipBack,
  SkipForward,
  Volume2,
  VolumeX,
  WifiOff,
} from 'lucide-react';
import type { RoomSettings } from '../hooks/useWebSocket';
import {
  clampVolumePercent,
  type MediaAction,
  type RemoteMediaState,
} from '../utils/remoteMedia';
import {
  VOLUME_DEBOUNCE_MS,
  VOLUME_RECONCILE_TIMEOUT_MS,
  resolveActiveDraftVolume,
  resolvePrimaryPlaybackAction,
  resolveRemoteMediaCardState,
  type VolumeDraftState,
} from '../utils/remoteMediaCardState';
import {
  getRemoteMediaStatusAnnouncement,
  type RemoteMediaAnnouncementSnapshot,
} from '../utils/remoteMediaAnnouncements';
import { getAsyncActionControlState } from '../utils/aria';
import { LiveStatusRegion } from './LiveStatusRegion';
import { useTranslation } from '../i18n';

interface RemoteMediaCardProps {
  isConnected: boolean;
  isHost: boolean;
  hostLabel: string;
  allowRemoteMediaControl: boolean;
  canUpdateRoomSettings: boolean;
  mediaState: RemoteMediaState | null;
  onRequestMediaState?: () => void;
  onSendMediaCommand?: (action: MediaAction) => boolean;
  onSetHostVolume?: (volume: number) => boolean;
  onSetHostMute?: (muted?: boolean) => boolean;
  onUpdateRoomSettings?: (updates: Partial<RoomSettings>) => Promise<boolean>;
}

export const RemoteMediaCard: React.FC<RemoteMediaCardProps> = ({
  isConnected,
  isHost,
  hostLabel,
  allowRemoteMediaControl,
  canUpdateRoomSettings,
  mediaState,
  onRequestMediaState,
  onSendMediaCommand,
  onSetHostVolume,
  onSetHostMute,
  onUpdateRoomSettings,
}) => {
  const { t } = useTranslation();
  const baseId = useId();
  const cardTitleId = `${baseId}-title`;
  const cardDescId = `${baseId}-desc`;
  const hostToggleStateId = `${baseId}-state`;
  const volumeSliderId = `${baseId}-vol`;
  const [volumeDraft, setVolumeDraft] = useState<VolumeDraftState | null>(null);
  const [prevIsConnected, setPrevIsConnected] = useState(isConnected);
  const [togglingSetting, setTogglingSetting] = useState(false);
  const currentSnapshot: RemoteMediaAnnouncementSnapshot = {
    allowRemoteMediaControl,
    status: mediaState?.status ?? null,
    title: mediaState?.title ?? '',
    muted: mediaState ? Boolean(mediaState.muted) : null,
  };
  const [prevSnapshot, setPrevSnapshot] =
    useState<RemoteMediaAnnouncementSnapshot>(currentSnapshot);
  const [statusAnnouncement, setStatusAnnouncement] = useState('');
  const debounceTimerRef = useRef<number | null>(null);
  const reconcileTimerRef = useRef<number | null>(null);
  const pendingVolumeRef = useRef<number | null>(null);
  const isDraggingRef = useRef(false);
  const latestMediaStateRef = useRef<RemoteMediaState | null>(mediaState);

  if (prevIsConnected !== isConnected) {
    setPrevIsConnected(isConnected);
    if (!isConnected) {
      setVolumeDraft(null);
    }
  }

  const cardState = resolveRemoteMediaCardState({
    isConnected,
    allowRemoteMediaControl,
    mediaState,
  });

  useEffect(() => {
    latestMediaStateRef.current = mediaState;
  }, [mediaState]);

  useEffect(() => {
    if (isConnected && allowRemoteMediaControl && onRequestMediaState) {
      onRequestMediaState();
    }
  }, [isConnected, allowRemoteMediaControl, onRequestMediaState]);

  useEffect(() => {
    if (cardState !== 'ready') {
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
      if (reconcileTimerRef.current !== null) {
        window.clearTimeout(reconcileTimerRef.current);
        reconcileTimerRef.current = null;
      }
      pendingVolumeRef.current = null;
      isDraggingRef.current = false;
    }
  }, [cardState]);

  useEffect(() => {
    return () => {
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
      }
      if (reconcileTimerRef.current !== null) {
        window.clearTimeout(reconcileTimerRef.current);
      }
    };
  }, []);

  const scheduleReconciliation = () => {
    if (reconcileTimerRef.current !== null) {
      window.clearTimeout(reconcileTimerRef.current);
    }
    reconcileTimerRef.current = window.setTimeout(() => {
      reconcileTimerRef.current = null;
      if (!isDraggingRef.current && pendingVolumeRef.current === null) {
        setVolumeDraft(null);
      }
    }, VOLUME_RECONCILE_TIMEOUT_MS);
  };

  const commitVolume = (value: number, dragging: boolean) => {
    pendingVolumeRef.current = null;
    onSetHostVolume?.(value);
    setVolumeDraft({
      value,
      baselineMediaState: latestMediaStateRef.current,
      sent: true,
      isDragging: dragging,
    });
    scheduleReconciliation();
  };

  const handleVolumePointerDown = () => {
    isDraggingRef.current = true;
    setVolumeDraft((prev) => (prev ? { ...prev, isDragging: true } : prev));
  };

  const flushPendingVolume = () => {
    isDraggingRef.current = false;
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    if (pendingVolumeRef.current !== null) {
      commitVolume(pendingVolumeRef.current, false);
      return;
    }
    setVolumeDraft((prev) => {
      if (!prev) return null;
      if (prev.sent && latestMediaStateRef.current !== prev.baselineMediaState) {
        if (reconcileTimerRef.current !== null) {
          window.clearTimeout(reconcileTimerRef.current);
          reconcileTimerRef.current = null;
        }
        return null;
      }
      return { ...prev, isDragging: false };
    });
  };

  const handleVolumeChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const clamped = clampVolumePercent(Number(e.target.value));
    pendingVolumeRef.current = clamped;
    setVolumeDraft({
      value: clamped,
      baselineMediaState: mediaState,
      sent: false,
      isDragging: isDraggingRef.current,
    });
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
    }
    if (reconcileTimerRef.current !== null) {
      window.clearTimeout(reconcileTimerRef.current);
      reconcileTimerRef.current = null;
    }
    debounceTimerRef.current = window.setTimeout(() => {
      debounceTimerRef.current = null;
      if (pendingVolumeRef.current !== null) {
        commitVolume(pendingVolumeRef.current, isDraggingRef.current);
      }
    }, VOLUME_DEBOUNCE_MS);
  };

  const handleToggleHostOptIn = async () => {
    if (!onUpdateRoomSettings || !canUpdateRoomSettings || togglingSetting) return;
    setTogglingSetting(true);
    try {
      await onUpdateRoomSettings({
        allowRemoteMediaControl: !allowRemoteMediaControl,
      });
    } finally {
      setTogglingSetting(false);
    }
  };

  const activeDraftVolume = resolveActiveDraftVolume({
    cardState,
    volumeDraft,
    mediaState,
  });

  const playbackStatus = mediaState?.status ?? 'unknown';
  const isPlaying = playbackStatus === 'playing';
  const isPaused = playbackStatus === 'paused';
  const isStopped = playbackStatus === 'stopped';
  const isUnknownStatus = playbackStatus === 'unknown';
  const canControlMedia = Boolean(mediaState?.capabilities.media);
  const canControlVolume = Boolean(mediaState?.capabilities.volume);

  const displayedVolume =
    activeDraftVolume !== null
      ? activeDraftVolume
      : typeof mediaState?.volume === 'number'
      ? mediaState.volume
      : null;
  const isMuted = Boolean(mediaState?.muted);
  const primaryPlaybackAction = resolvePrimaryPlaybackAction(playbackStatus);
  const primaryPlaybackLabel = isPlaying
    ? t('tools.mediaPause')
    : isUnknownStatus
    ? t('tools.mediaPlayPause')
    : t('tools.mediaPlay');

  const statusLabel = isPlaying
    ? t('tools.mediaStatusPlaying')
    : isPaused
    ? t('tools.mediaStatusPaused')
    : isStopped
    ? t('tools.mediaStatusStopped')
    : null;

  const hostToggleControlState = getAsyncActionControlState(false, togglingSetting);

  if (
    prevSnapshot.allowRemoteMediaControl !== currentSnapshot.allowRemoteMediaControl ||
    prevSnapshot.status !== currentSnapshot.status ||
    prevSnapshot.title !== currentSnapshot.title ||
    prevSnapshot.muted !== currentSnapshot.muted
  ) {
    const nextAnnouncement = getRemoteMediaStatusAnnouncement(
      prevSnapshot,
      currentSnapshot,
      t,
      displayedVolume
    );
    setPrevSnapshot(currentSnapshot);
    if (nextAnnouncement) {
      setStatusAnnouncement(nextAnnouncement);
    }
  }

  return (
    <div
      className="p-4 space-y-3"
      style={{ borderColor: 'var(--border)' }}
      data-testid="remote-media-card"
      data-card-state={cardState}
    >
      <LiveStatusRegion
        politeness="polite"
        visuallyHidden
        data-testid="remote-media-status-live"
      >
        {statusAnnouncement}
      </LiveStatusRegion>
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <Music
            className="w-5 h-5 shrink-0"
            style={{
              color:
                cardState === 'ready' || cardState === 'syncing'
                  ? 'var(--accent)'
                  : 'var(--text-tertiary)',
            }}
            aria-hidden="true"
          />
          <div className="min-w-0">
            <p
              id={cardTitleId}
              className="font-display text-sm font-semibold"
              style={{ color: 'var(--text-primary)' }}
            >
              {t('tools.mediaTitle')}
            </p>
            <p
              id={cardDescId}
              className="text-xs truncate"
              style={{ color: 'var(--text-tertiary)' }}
            >
              {t('tools.mediaDesc', { host: hostLabel })}
            </p>
          </div>
        </div>

        {isHost && canUpdateRoomSettings && onUpdateRoomSettings && (
          <button
            type="button"
            role="switch"
            aria-checked={allowRemoteMediaControl}
            aria-labelledby={`${hostToggleStateId} ${cardTitleId}`}
            aria-describedby={cardDescId}
            data-testid="remote-media-host-toggle"
            disabled={hostToggleControlState.disabled}
            aria-disabled={hostToggleControlState['aria-disabled']}
            aria-busy={hostToggleControlState['aria-busy']}
            onClick={() => {
              if (hostToggleControlState.isInteractive) {
                void handleToggleHostOptIn();
              }
            }}
            className={`ab-btn ab-btn-ghost h-9 px-3 text-xs shrink-0 gap-2 ${
              hostToggleControlState.isInteractive ? '' : 'opacity-50 cursor-not-allowed'
            }`.trim()}
          >
            <span id={hostToggleStateId}>
              {allowRemoteMediaControl
                ? t('common.enabled')
                : t('common.disabled')}
            </span>
            <span
              aria-hidden="true"
              className={`w-7 h-4 rounded-full p-0.5 flex items-center transition-colors duration-150 ${
                allowRemoteMediaControl
                  ? 'bg-[var(--switch-track-on-success)]'
                  : 'bg-[var(--switch-track-off)]'
              }`}
            >
              <span
                className={`w-3 h-3 rounded-full bg-white shadow-sm transition-transform duration-150 ${
                  allowRemoteMediaControl
                    ? 'translate-x-3 rtl:-translate-x-3'
                    : 'translate-x-0'
                }`}
              />
            </span>
          </button>
        )}
      </div>

      {cardState === 'offline' ? (
        <div
          className="rounded-xl px-3.5 py-3 flex items-center gap-2.5 text-xs"
          style={{
            background: 'var(--surface-alt)',
            border: '1px solid var(--border)',
            color: 'var(--text-secondary)',
          }}
          data-testid="remote-media-offline-notice"
        >
          <WifiOff
            className="w-4 h-4 shrink-0"
            style={{ color: 'var(--text-tertiary)' }}
            aria-hidden="true"
          />
          <span>{t('tools.mediaOfflineNotice')}</span>
        </div>
      ) : cardState === 'disabled' ? (
        <div
          className="rounded-xl px-3.5 py-3 flex items-center gap-2.5 text-xs"
          style={{
            background: 'var(--surface-alt)',
            border: '1px solid var(--border)',
            color: 'var(--text-secondary)',
          }}
          data-testid="remote-media-disabled-notice"
        >
          <Lock className="w-4 h-4 shrink-0" style={{ color: 'var(--text-tertiary)' }} aria-hidden="true" />
          <span>
            {isHost
              ? t('tools.mediaDisabledHostHint')
              : t('tools.mediaDisabledPeerNotice', { host: hostLabel })}
          </span>
        </div>
      ) : cardState === 'syncing' ? (
        <div
          className="space-y-3"
          role="status"
          aria-label={t('tools.mediaSyncing')}
          data-testid="remote-media-syncing-skeleton"
        >
          <div
            className="rounded-xl p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3 ab-skeleton-pulse"
            style={{
              background: 'var(--surface-alt)',
              border: '1px solid var(--border)',
            }}
            aria-hidden="true"
          >
            <div className="min-w-0 flex-1 space-y-1.5">
              <div
                className="h-4 w-36 rounded"
                style={{ background: 'var(--border)' }}
              />
              <div
                className="h-3 w-24 rounded"
                style={{ background: 'var(--border)' }}
              />
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              <div className="h-9 w-9 rounded-lg" style={{ background: 'var(--border)' }} />
              <div className="h-9 w-9 rounded-lg" style={{ background: 'var(--border)' }} />
              <div className="h-9 w-9 rounded-lg" style={{ background: 'var(--border)' }} />
            </div>
          </div>
          <div
            className="rounded-xl p-3 flex items-center gap-3 ab-skeleton-pulse"
            style={{
              background: 'var(--surface-alt)',
              border: '1px solid var(--border)',
            }}
            aria-hidden="true"
          >
            <div className="h-9 w-9 rounded-lg shrink-0" style={{ background: 'var(--border)' }} />
            <div className="flex-1 h-2 rounded-full" style={{ background: 'var(--border)' }} />
            <div className="h-4 w-10 rounded shrink-0" style={{ background: 'var(--border)' }} />
          </div>
        </div>
      ) : cardState === 'unavailable' ? (
        <div
          className="rounded-xl px-3.5 py-3 text-xs"
          style={{
            background: 'var(--surface-alt)',
            border: '1px solid var(--border)',
            color: 'var(--text-secondary)',
          }}
          data-testid="remote-media-unavailable-notice"
        >
          {t('tools.mediaToolsUnavailable')}
        </div>
      ) : (
        <div className="space-y-3">
          {canControlMedia && (
            <div
              className="rounded-xl p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
              style={{
                background: 'var(--surface-alt)',
                border: '1px solid var(--border)',
              }}
              data-testid="remote-media-playback-section"
            >
              <div className="min-w-0 space-y-0.5">
                <div className="flex items-center gap-2">
                  <p
                    className="text-xs sm:text-sm font-semibold truncate"
                    style={{ color: 'var(--text-primary)' }}
                    data-testid="remote-media-track-title"
                  >
                    {mediaState?.title || t('tools.mediaNothingPlaying')}
                  </p>
                  {statusLabel && (
                    <span
                      className="text-[10px] font-mono uppercase tracking-wider px-1.5 py-0.5 rounded-md shrink-0"
                      style={{
                        background: 'var(--surface)',
                        color: isPlaying
                          ? 'var(--status-success-text)'
                          : 'var(--text-secondary)',
                        border: isPlaying
                          ? '1px solid color-mix(in srgb, var(--success) 40%, var(--border))'
                          : '1px solid var(--border)',
                      }}
                      data-testid="remote-media-status-badge"
                    >
                      {statusLabel}
                    </span>
                  )}
                </div>
                {mediaState?.artist && (
                  <p
                    className="text-xs truncate"
                    style={{ color: 'var(--text-secondary)' }}
                    data-testid="remote-media-track-artist"
                  >
                    {mediaState.artist}
                  </p>
                )}
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={() => onSendMediaCommand?.('previous')}
                  disabled={!isConnected || !onSendMediaCommand}
                  aria-label={t('tools.mediaPrevTrack')}
                  title={t('tools.mediaPrevTrack')}
                  data-testid="remote-media-prev"
                  className="ab-btn ab-btn-ghost h-9 w-9 p-0 justify-center"
                >
                  <SkipBack className="w-4 h-4" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  onClick={() => onSendMediaCommand?.(primaryPlaybackAction)}
                  disabled={!isConnected || !onSendMediaCommand}
                  aria-label={primaryPlaybackLabel}
                  title={primaryPlaybackLabel}
                  data-testid="remote-media-play-pause"
                  className="ab-btn ab-btn-primary h-9 w-9 p-0 justify-center"
                >
                  {isPlaying ? (
                    <Pause className="w-4 h-4" aria-hidden="true" />
                  ) : (
                    <Play className="w-4 h-4" aria-hidden="true" />
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => onSendMediaCommand?.('next')}
                  disabled={!isConnected || !onSendMediaCommand}
                  aria-label={t('tools.mediaNextTrack')}
                  title={t('tools.mediaNextTrack')}
                  data-testid="remote-media-next"
                  className="ab-btn ab-btn-ghost h-9 w-9 p-0 justify-center"
                >
                  <SkipForward className="w-4 h-4" aria-hidden="true" />
                </button>
              </div>
            </div>
          )}

          {canControlVolume && (
            <div
              className="rounded-xl p-3 flex items-center gap-3"
              style={{
                background: 'var(--surface-alt)',
                border: '1px solid var(--border)',
              }}
              data-testid="remote-media-volume-section"
            >
              <button
                type="button"
                onClick={() => onSetHostMute?.(!isMuted)}
                disabled={!isConnected || !onSetHostMute}
                aria-label={t('tools.mediaMute')}
                aria-pressed={isMuted}
                title={t('tools.mediaMute')}
                data-testid="remote-media-mute-toggle"
                className="ab-btn ab-btn-ghost h-9 w-9 p-0 justify-center shrink-0"
              >
                {isMuted || displayedVolume === 0 ? (
                  <VolumeX className="w-4 h-4" aria-hidden="true" />
                ) : (
                  <Volume2 className="w-4 h-4" aria-hidden="true" />
                )}
              </button>

              <div className="flex-1 min-w-0 flex items-center gap-3">
                <label htmlFor={volumeSliderId} className="sr-only">
                  {t('tools.mediaVolumeSliderAria')}
                </label>
                <input
                  id={volumeSliderId}
                  type="range"
                  min={0}
                  max={100}
                  step={1}
                  value={displayedVolume ?? 0}
                  disabled={!isConnected || !onSetHostVolume || displayedVolume === null}
                  onPointerDown={handleVolumePointerDown}
                  onChange={handleVolumeChange}
                  onPointerUp={flushPendingVolume}
                  onPointerCancel={flushPendingVolume}
                  onKeyUp={flushPendingVolume}
                  onBlur={flushPendingVolume}
                  aria-valuetext={
                    displayedVolume === null
                      ? isMuted
                        ? t('tools.mediaMutedShort')
                        : '--'
                      : isMuted
                        ? `${t('tools.mediaMutedShort')}, ${displayedVolume}%`
                        : `${displayedVolume}%`
                  }
                  data-testid="remote-media-volume-slider"
                  className="w-full h-2 rounded-lg cursor-pointer accent-[var(--accent)] disabled:opacity-50 disabled:cursor-not-allowed"
                />
                <div className="flex items-center justify-end gap-2 shrink-0">
                  <span
                    className="text-xs font-mono tabular-nums min-w-[2.5rem] text-end shrink-0"
                    style={{ color: 'var(--text-secondary)' }}
                    data-testid="remote-media-volume-value"
                  >
                    {isMuted
                      ? t('tools.mediaMutedShort')
                      : displayedVolume === null
                      ? '--'
                      : `${displayedVolume}%`}
                  </span>
                  {activeDraftVolume !== null && (
                    <span
                      className="text-[11px] font-mono shrink-0"
                      style={{ color: 'var(--text-tertiary)' }}
                      data-testid="remote-media-volume-syncing"
                    >
                      {t('tools.mediaSyncing')}
                    </span>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
