import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  VOLUME_ACK_TIMEOUT_MS,
  clampVolumePercent,
  normalizePlaybackStatus,
  normalizeRemoteMediaState,
  parseAckCommandId,
  reconcileIncomingMediaState,
  resolveMediaErrorTranslationKey,
  resolvePrimaryPlaybackAction,
  resolveRemoteMediaSyncPhase,
  shouldClearPendingVolumeOnError,
} from '../src/utils/remoteMedia.ts';
import { isCapabilitySupported } from '../src/utils/serverCapabilities.ts';

describe('remoteMedia frontend utilities and capability gating', () => {
  it('clamps volume percentages to integers between 0 and 100', () => {
    assert.equal(clampVolumePercent(-20), 0);
    assert.equal(clampVolumePercent(0), 0);
    assert.equal(clampVolumePercent(64.6), 65);
    assert.equal(clampVolumePercent(140), 100);
    assert.equal(clampVolumePercent(Number.NaN), 0);
  });

  it('normalizes playback status and media_state_update payloads safely', () => {
    assert.equal(normalizePlaybackStatus('Playing'), 'playing');
    assert.equal(normalizePlaybackStatus(' paused '), 'paused');
    assert.equal(normalizePlaybackStatus('stopped'), 'stopped');
    assert.equal(normalizePlaybackStatus('something_else'), 'unknown');

    assert.equal(normalizeRemoteMediaState(null), null);
    assert.equal(normalizeRemoteMediaState([]), null);

    const parsed = normalizeRemoteMediaState({
      enabled: true,
      title: '  Midnight City  ',
      artist: ' M83 ',
      status: 'PLAYING',
      volume: 120,
      muted: false,
      capabilities: { media: true, volume: false, platform: 'linux' },
      updatedAt: 1700000000000,
    });
    assert.deepEqual(parsed, {
      enabled: true,
      title: 'Midnight City',
      artist: 'M83',
      status: 'playing',
      volume: 100,
      muted: false,
      capabilities: { media: true, volume: false, platform: 'linux' },
      updatedAt: 1700000000000,
    });
  });

  it('maps structured media_error payloads to localized translation keys', () => {
    assert.equal(
      resolveMediaErrorTranslationKey({ code: 'PERMISSION_DENIED', reason: 'disabled_by_host' }),
      'ws.mediaErrorDisabled'
    );
    assert.equal(
      resolveMediaErrorTranslationKey({ code: 'RATE_LIMITED', reason: 'rate_limited' }),
      'ws.mediaErrorRateLimited'
    );
    assert.equal(
      resolveMediaErrorTranslationKey({ code: 'CAPABILITY_UNAVAILABLE' }),
      'ws.mediaErrorUnavailable'
    );
    assert.equal(
      resolveMediaErrorTranslationKey({ code: 'INVALID_ARGUMENT' }),
      'ws.mediaErrorInvalid'
    );
    assert.equal(
      resolveMediaErrorTranslationKey({ code: 'EXECUTION_FAILED' }),
      'ws.mediaErrorFailed'
    );
  });

  it('gates remoteMediaControl capability via ServerCapabilities contract', () => {
    assert.equal(isCapabilitySupported(undefined, 'remoteMediaControl'), true);
    assert.equal(isCapabilitySupported({ remoteMediaControl: true }, 'remoteMediaControl'), true);
    assert.equal(isCapabilitySupported({ remoteMediaControl: false }, 'remoteMediaControl'), false);
  });

  it('parses valid positive integer ackCommandId values and ignores invalid ones', () => {
    assert.equal(parseAckCommandId(1), 1);
    assert.equal(parseAckCommandId(42), 42);
    assert.equal(parseAckCommandId(0), null);
    assert.equal(parseAckCommandId(-3), null);
    assert.equal(parseAckCommandId(1.5), null);
    assert.equal(parseAckCommandId('5'), null);
    assert.equal(parseAckCommandId(undefined), null);
    assert.equal(VOLUME_ACK_TIMEOUT_MS, 2000);
  });

  it('suppresses stale volume updates until matching ackCommandId arrives while applying non-volume fields', () => {
    const incoming = {
      enabled: true,
      title: 'Updated Track',
      artist: 'M83',
      status: 'playing' as const,
      volume: 40,
      muted: false,
      capabilities: { media: true, volume: true },
      updatedAt: 2000,
    };

    // Unacknowledged poller broadcast while command 5 (target 85) is in flight
    const suppressed = reconcileIncomingMediaState(incoming, null, {
      commandId: 5,
      targetVolume: 85,
    });
    assert.equal(suppressed.acknowledged, false);
    assert.equal(suppressed.state.volume, 85);
    assert.equal(suppressed.state.title, 'Updated Track');

    // Older ackCommandId (4 < 5) is also suppressed
    const olderAck = reconcileIncomingMediaState(incoming, 4, {
      commandId: 5,
      targetVolume: 85,
    });
    assert.equal(olderAck.acknowledged, false);
    assert.equal(olderAck.state.volume, 85);

    // Matching ackCommandId (5 >= 5) accepts incoming volume and clears pending state
    const matched = reconcileIncomingMediaState(incoming, 5, {
      commandId: 5,
      targetVolume: 85,
    });
    assert.equal(matched.acknowledged, true);
    assert.equal(matched.state.volume, 40);

    // No pending command accepts incoming state directly
    const direct = reconcileIncomingMediaState(incoming, null, null);
    assert.equal(direct.acknowledged, true);
    assert.equal(direct.state.volume, 40);
  });

  it('clears pending volume on matching or unversioned media_error ackCommandId', () => {
    const pending = { commandId: 7, targetVolume: 90 };
    assert.equal(shouldClearPendingVolumeOnError(7, pending), true);
    assert.equal(shouldClearPendingVolumeOnError(8, pending), true);
    assert.equal(shouldClearPendingVolumeOnError(6, pending), false);
    assert.equal(shouldClearPendingVolumeOnError(null, pending), true);
    assert.equal(shouldClearPendingVolumeOnError(7, null), false);
  });

  it('resolves explicit syncPhase for disabled, offline, syncing, unavailable, and ready states', () => {
    const readyState = {
      enabled: true,
      title: 'Song',
      artist: 'Artist',
      status: 'playing' as const,
      volume: 70,
      muted: false,
      capabilities: { media: true, volume: true },
      updatedAt: 1000,
    };

    assert.equal(
      resolveRemoteMediaSyncPhase({
        isConnected: true,
        allowRemoteMediaControl: false,
        mediaState: readyState,
      }),
      'disabled'
    );
    assert.equal(
      resolveRemoteMediaSyncPhase({
        isConnected: true,
        allowRemoteMediaControl: true,
        mediaState: { ...readyState, enabled: false },
      }),
      'disabled'
    );
    assert.equal(
      resolveRemoteMediaSyncPhase({
        isConnected: false,
        allowRemoteMediaControl: true,
        mediaState: null,
      }),
      'offline'
    );
    assert.equal(
      resolveRemoteMediaSyncPhase({
        isConnected: true,
        allowRemoteMediaControl: true,
        mediaState: null,
      }),
      'syncing'
    );
    assert.equal(
      resolveRemoteMediaSyncPhase({
        isConnected: true,
        allowRemoteMediaControl: true,
        mediaState: readyState,
        isSyncing: true,
      }),
      'syncing'
    );
    assert.equal(
      resolveRemoteMediaSyncPhase({
        isConnected: true,
        allowRemoteMediaControl: true,
        mediaState: { ...readyState, capabilities: { media: false, volume: false } },
      }),
      'unavailable'
    );
    assert.equal(
      resolveRemoteMediaSyncPhase({
        isConnected: true,
        allowRemoteMediaControl: true,
        mediaState: readyState,
      }),
      'ready'
    );
  });

  it('dispatches play_pause for unknown playback status, pause for playing, and play for paused/stopped', () => {
    assert.equal(resolvePrimaryPlaybackAction('playing'), 'pause');
    assert.equal(resolvePrimaryPlaybackAction('paused'), 'play');
    assert.equal(resolvePrimaryPlaybackAction('stopped'), 'play');
    assert.equal(resolvePrimaryPlaybackAction('unknown'), 'play_pause');
  });
});
