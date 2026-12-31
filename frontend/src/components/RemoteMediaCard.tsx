import React, { useEffect, useId, useRef, useState } from 'react';
import {
  AlertCircle,
  Lock,
  Music,
  Pause,
  Play,
  RefreshCw,
  SkipBack,
  SkipForward,
  Volume2,
  VolumeX,
  WifiOff,
} from 'lucide-react';
import type { RoomSettings } from '../hooks/useWebSocket';
import {
  clampVolumePercent,
  resolvePrimaryPlaybackAction,
  resolveRemoteMediaSyncPhase,
  type MediaAction,
  type RemoteMediaInlineError,
  type RemoteMediaState,
  type RemoteMediaSyncPhase,
} from '../utils/remoteMedia';
import { useTranslation } from '../i18n';

interface RemoteMediaCardProps {
  isConnected: boolean;
  isHost: boolean;
  hostLabel: string;
  allowRemoteMediaControl: boolean;
  canUpdateRoomSettings: boolean;
  mediaState: RemoteMediaState | null;
  syncPhase?: RemoteMediaSyncPhase;
  mediaError?: RemoteMediaInlineError | null;
  onRequestMediaState?: () => void;
  onSendMediaCommand?: (action: MediaAction) => boolean;
  onSetHostVolume?: (volume: number) => boolean;
  onSetHostMute?: (muted?: boolean) => boolean;
  onUpdateRoomSettings?: (updates: Partial<RoomSettings>) => Promise<boolean>;
}

interface DraftVolumeState {
  volume: number;
  baseUpdatedAt: number | null;
  baseErrorId: number | null;
}

const VOLUME_DEBOUNCE_MS = 100;

export const RemoteMediaCard: React.FC<RemoteMediaCardProps> = ({
  isConnected,
  isHost,
  hostLabel,
  allowRemoteMediaControl,
  canUpdateRoomSettings,
  mediaState,
  syncPhase,
  mediaError = null,
  onRequestMediaState,
  onSendMediaCommand,
  onSetHostVolume,
  onSetHostMute,
  onUpdateRoomSettings,
}) => {
  const { t } = useTranslation();
  const volumeSliderId = useId();
  const [draftVolume, setDraftVolume] = useState<DraftVolumeState | null>(null);
  const [isDraggingVolume, setIsDraggingVolume] = useState(false);
  const [togglingSetting, setTogglingSetting] = useState(false);
  const debounceTimerRef = useRef<number | null>(null);
  const pendingVolumeRef = useRef<number | null>(null);

  const effectiveSyncPhase: RemoteMediaSyncPhase =
    syncPhase ??
    resolveRemoteMediaSyncPhase({
      isConnected,
      allowRemoteMediaControl,
      mediaState,
    });

  useEffect(() => {
    if (isConnected && allowRemoteMediaControl && onRequestMediaState) {
      onRequestMediaState();
    }
  }, [isConnected, allowRemoteMediaControl, onRequestMediaState]);

  useEffect(() => {
    return () => {
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
      }
    };
  }, []);

  const mediaUpdatedAt = mediaState?.updatedAt ?? null;
  const mediaErrorId = mediaError?.id ?? null;

  const commitVolume = (nextVolume: number) => {
    const sent = onSetHostVolume?.(nextVolume);
    if (sent === false) {
      setDraftVolume(null);
    }
  };

  const flushPendingVolume = () => {
    setIsDraggingVolume(false);
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    if (pendingVolumeRef.current !== null) {
      const next = pendingVolumeRef.current;
      pendingVolumeRef.current = null;
      commitVolume(next);
    }
  };

  const handleVolumeChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const clamped = clampVolumePercent(Number(e.target.value));
    setDraftVolume({
      volume: clamped,
      baseUpdatedAt: mediaUpdatedAt,
      baseErrorId: mediaErrorId,
    });
    pendingVolumeRef.current = clamped;
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
    }
    debounceTimerRef.current = window.setTimeout(() => {
      debounceTimerRef.current = null;
      if (pendingVolumeRef.current !== null) {
        const val = pendingVolumeRef.current;
        pendingVolumeRef.current = null;
        commitVolume(val);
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

  const handleRefresh = () => {
    if (!isConnected || !allowRemoteMediaControl || !onRequestMediaState) return;
    setDraftVolume(null);
    pendingVolumeRef.current = null;
    onRequestMediaState();
  };

  const isDisabled = effectiveSyncPhase === 'disabled';
  const isOffline = effectiveSyncPhase === 'offline';
  const isSyncing = effectiveSyncPhase === 'syncing';
  const isUnavailable = effectiveSyncPhase === 'unavailable';

  const canRenderControls =
    !isDisabled && !isOffline && !isUnavailable && mediaState !== null;

  const canControlMedia = canRenderControls && Boolean(mediaState.capabilities.media);
  const canControlVolume = canRenderControls && Boolean(mediaState.capabilities.volume);

  const effectiveDraftVolume =
    draftVolume !== null &&
    canRenderControls &&
    draftVolume.baseErrorId === mediaErrorId &&
    (isDraggingVolume || draftVolume.baseUpdatedAt === mediaUpdatedAt)
      ? draftVolume.volume
      : null;

  const hasVolumeValue =
    effectiveDraftVolume !== null || typeof mediaState?.volume === 'number';
  const displayedVolume =
    effectiveDraftVolume !== null
      ? effectiveDraftVolume
      : typeof mediaState?.volume === 'number'
      ? mediaState.volume
      : 0;
  const isMuted = Boolean(mediaState?.muted);

  const playbackStatus = mediaState?.status ?? 'unknown';
  const isPlaying = playbackStatus === 'playing';
  const isPaused = playbackStatus === 'paused';
  const isStopped = playbackStatus === 'stopped';
  const primaryPlaybackAction = resolvePrimaryPlaybackAction(playbackStatus);

  const statusLabel = isPlaying
    ? t('tools.mediaStatusPlaying')
    : isPaused
    ? t('tools.mediaStatusPaused')
    : isStopped
    ? t('tools.mediaStatusStopped')
    : t('tools.mediaStatusReady');

  const primaryPlaybackLabel =
    primaryPlaybackAction === 'pause'
      ? t('tools.mediaPause')
      : primaryPlaybackAction === 'play_pause'
      ? t('tools.mediaPlayPause')
      : t('tools.mediaPlay');

  const syncStatusLabel = isDisabled
    ? t('tools.mediaSyncDisabled')
    : isOffline
    ? t('tools.mediaSyncOffline')
    : isSyncing
    ? t('tools.mediaSyncSyncing')
    : isUnavailable
    ? t('tools.mediaSyncUnavailable')
    : t('tools.mediaSyncSynced');

  const syncDotColor = isDisabled
    ? 'var(--text-tertiary)'
    : isOffline
    ? 'var(--text-tertiary)'
    : isSyncing
    ? 'var(--accent)'
    : isUnavailable
    ? 'var(--text-tertiary)'
    : 'var(--success)';

  const syncTextColor =
    effectiveSyncPhase === 'ready'
      ? 'var(--success)'
      : isSyncing
      ? 'var(--accent)'
      : 'var(--text-secondary)';

  const canRefresh =
    isConnected &&
    allowRemoteMediaControl &&
    mediaState?.enabled !== false &&
    Boolean(onRequestMediaState);

  const showInlineError = Boolean(mediaError) && !isDisabled && !isOffline;

  return (
    <div
      className="p-4 space-y-3"
      style={{ borderColor: 'var(--border)' }}
      data-testid="remote-media-card"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <Music
            className="w-5 h-5 shrink-0"
            style={{
              color:
                isConnected && allowRemoteMediaControl && !isDisabled
                  ? 'var(--accent)'
                  : 'var(--text-tertiary)',
            }}
            aria-hidden="true"
          />
          <div className="min-w-0">
            <p
              className="font-display text-sm font-semibold"
              style={{ color: 'var(--text-primary)' }}
            >
              {t('tools.mediaTitle')}
            </p>
            <p className="text-xs truncate" style={{ color: 'var(--text-tertiary)' }}>
              {t('tools.mediaDesc', { host: hostLabel })}
            </p>
          </div>
        </div>

        {isHost && canUpdateRoomSettings && onUpdateRoomSettings && (
          <button
            type="button"
            role="switch"
            aria-checked={allowRemoteMediaControl}
            aria-label={t('tools.mediaHostToggleAria')}
            data-testid="remote-media-host-toggle"
            disabled={togglingSetting}
            onClick={() => void handleToggleHostOptIn()}
            className="ab-btn ab-btn-ghost h-9 px-3 text-xs shrink-0 gap-2"
          >
            <span>
              {allowRemoteMediaControl
                ? t('common.enabled')
                : t('common.disabled')}
            </span>
            <span
              aria-hidden="true"
              className={`w-7 h-4 rounded-full p-0.5 flex items-center transition-colors duration-150 ${
                allowRemoteMediaControl ? 'bg-emerald-500' : 'bg-zinc-500/70'
              }`}
            >
              <span
                className={`w-3 h-3 rounded-full bg-white shadow-sm transition-transform duration-150 ${
                  allowRemoteMediaControl ? 'translate-x-3' : 'translate-x-0'
                }`}
              />
            </span>
          </button>
        )}
      </div>

      {/* Inline Sync Status Strip */}
      <div
        className="rounded-lg px-3 py-1.5 flex items-center justify-between gap-2"
        style={{
          background: 'var(--surface-alt)',
          border: '1px solid var(--border)',
        }}
        data-testid="remote-media-sync-bar"
      >
        <div className="flex items-center gap-2 min-w-0">
          <span
            className="w-2 h-2 rounded-full shrink-0"
            style={{ background: syncDotColor }}
            aria-hidden="true"
          />
          <span
            className="text-xs font-mono truncate"
            style={{ color: syncTextColor }}
            data-testid="remote-media-sync-status"
          >
            {syncStatusLabel}
          </span>
        </div>

        <button
          type="button"
          onClick={handleRefresh}
          disabled={!canRefresh}
          aria-busy={isSyncing}
          data-testid="remote-media-refresh"
          className="ab-btn ab-btn-ghost h-7 px-2.5 text-xs shrink-0 gap-1.5"
        >
          <RefreshCw
            className={`w-3.5 h-3.5 ${isSyncing ? 'animate-spin motion-reduce:animate-none' : ''}`}
            aria-hidden="true"
          />
          <span>{t('tools.mediaRefresh')}</span>
        </button>
      </div>

      {showInlineError && mediaError && (
        <div
          role="alert"
          className="rounded-xl px-3 py-2 flex items-center justify-between gap-2.5 text-xs"
          style={{
            background: 'color-mix(in srgb, #dc2626 10%, var(--surface-alt))',
            border: '1px solid color-mix(in srgb, #dc2626 35%, var(--border))',
            color: 'var(--text-primary)',
          }}
          data-testid="remote-media-error-banner"
        >
          <div className="flex items-center gap-2 min-w-0">
            <AlertCircle className="w-4 h-4 shrink-0 text-rose-600 dark:text-rose-400" aria-hidden="true" />
            <span className="truncate">{t(mediaError.key)}</span>
          </div>
          {canRefresh && (
            <button
              type="button"
              onClick={handleRefresh}
              data-testid="remote-media-error-refresh"
              className="ab-btn ab-btn-ghost h-7 px-2.5 text-xs shrink-0 gap-1"
            >
              <RefreshCw className="w-3 h-3" aria-hidden="true" />
              <span>{t('tools.mediaRefresh')}</span>
            </button>
          )}
        </div>
      )}

      {isDisabled ? (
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
      ) : isOffline ? (
        <div
          className="rounded-xl px-3.5 py-3 flex items-center gap-2.5 text-xs"
          style={{
            background: 'var(--surface-alt)',
            border: '1px solid var(--border)',
            color: 'var(--text-secondary)',
          }}
          data-testid="remote-media-offline-notice"
        >
          <WifiOff className="w-4 h-4 shrink-0" style={{ color: 'var(--text-tertiary)' }} aria-hidden="true" />
          <span>{t('tools.mediaOfflineNotice')}</span>
        </div>
      ) : isUnavailable ? (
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
      ) : mediaState === null ? (
        <div
          className="rounded-xl px-3.5 py-3 flex items-center gap-2.5 text-xs"
          style={{
            background: 'var(--surface-alt)',
            border: '1px solid var(--border)',
            color: 'var(--text-secondary)',
          }}
          data-testid="remote-media-syncing-placeholder"
        >
          <RefreshCw
            className="w-4 h-4 shrink-0 animate-spin motion-reduce:animate-none"
            style={{ color: 'var(--accent)' }}
            aria-hidden="true"
          />
          <span>{t('tools.mediaSyncingPlaceholder', { host: hostLabel })}</span>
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
                    {mediaState.title || t('tools.mediaNothingPlaying')}
                  </p>
                  <span
                    className="text-[10px] font-mono uppercase tracking-wider px-1.5 py-0.5 rounded-md shrink-0"
                    style={{
                      background: isPlaying
                        ? 'color-mix(in srgb, var(--success) 16%, transparent)'
                        : 'var(--surface)',
                      color: isPlaying ? 'var(--success)' : 'var(--text-secondary)',
                      border: '1px solid var(--border)',
                    }}
                    data-testid="remote-media-status-badge"
                  >
                    {statusLabel}
                  </span>
                </div>
                {mediaState.artist && (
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
                aria-label={
                  isMuted ? t('tools.mediaUnmute') : t('tools.mediaMute')
                }
                aria-pressed={isMuted}
                title={isMuted ? t('tools.mediaUnmute') : t('tools.mediaMute')}
                data-testid="remote-media-mute-toggle"
                className="ab-btn ab-btn-ghost h-9 w-9 p-0 justify-center shrink-0"
              >
                {isMuted || (hasVolumeValue && displayedVolume === 0) ? (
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
                  value={displayedVolume}
                  disabled={!isConnected || !onSetHostVolume || !hasVolumeValue}
                  onPointerDown={() => setIsDraggingVolume(true)}
                  onChange={handleVolumeChange}
                  onPointerUp={flushPendingVolume}
                  onPointerCancel={flushPendingVolume}
                  onKeyUp={flushPendingVolume}
                  onBlur={flushPendingVolume}
                  aria-valuetext={
                    hasVolumeValue
                      ? `${displayedVolume}%`
                      : t('tools.mediaVolumeUnavailable')
                  }
                  data-testid="remote-media-volume-slider"
                  className="w-full h-2 rounded-lg cursor-pointer accent-[var(--accent)] disabled:opacity-50 disabled:cursor-not-allowed"
                />
                <span
                  className="text-xs font-mono tabular-nums min-w-[2.5rem] text-end shrink-0"
                  style={{ color: 'var(--text-secondary)' }}
                  data-testid="remote-media-volume-value"
                >
                  {isMuted
                    ? t('tools.mediaMutedShort')
                    : hasVolumeValue
                    ? `${displayedVolume}%`
                    : t('tools.mediaVolumeUnavailable')}
                </span>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
