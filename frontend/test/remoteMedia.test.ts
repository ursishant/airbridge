import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer, type ViteDevServer } from 'vite';
import {
  SUPPORTED_LOCALES,
  loadLocaleCatalog,
  translate,
} from '../src/i18n/locale.ts';
import {
  clampVolumePercent,
  normalizePlaybackStatus,
  normalizeRemoteMediaState,
  resolveMediaErrorTranslationKey,
  type RemoteMediaState,
} from '../src/utils/remoteMedia.ts';
import {
  VOLUME_DEBOUNCE_MS,
  VOLUME_RECONCILE_TIMEOUT_MS,
  resolveActiveDraftVolume,
  resolvePrimaryPlaybackAction,
  resolveRemoteMediaCardState,
} from '../src/utils/remoteMediaCardState.ts';
import { isCapabilitySupported } from '../src/utils/serverCapabilities.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '..');

function makeMediaState(overrides: Partial<RemoteMediaState> = {}): RemoteMediaState {
  return {
    enabled: true,
    title: 'Midnight City',
    artist: 'M83',
    status: 'playing',
    volume: 42,
    muted: false,
    capabilities: { media: true, volume: true, platform: 'darwin' },
    updatedAt: 1700000000000,
    ...overrides,
  };
}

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

  it('resolves all five explicit RemoteMediaCard states accurately', () => {
    const playingState = makeMediaState();
    assert.equal(
      resolveRemoteMediaCardState({
        isConnected: false,
        allowRemoteMediaControl: true,
        mediaState: playingState,
      }),
      'offline'
    );
    assert.equal(
      resolveRemoteMediaCardState({
        isConnected: true,
        allowRemoteMediaControl: false,
        mediaState: playingState,
      }),
      'disabled'
    );
    assert.equal(
      resolveRemoteMediaCardState({
        isConnected: true,
        allowRemoteMediaControl: true,
        mediaState: makeMediaState({ enabled: false }),
      }),
      'disabled'
    );
    assert.equal(
      resolveRemoteMediaCardState({
        isConnected: true,
        allowRemoteMediaControl: true,
        mediaState: null,
      }),
      'syncing'
    );
    assert.equal(
      resolveRemoteMediaCardState({
        isConnected: true,
        allowRemoteMediaControl: true,
        mediaState: makeMediaState({ capabilities: { media: false, volume: false } }),
      }),
      'unavailable'
    );
    assert.equal(
      resolveRemoteMediaCardState({
        isConnected: true,
        allowRemoteMediaControl: true,
        mediaState: playingState,
      }),
      'ready'
    );
  });

  it('dispatches play_pause for unknown playback status and pause/play for known statuses', () => {
    assert.equal(resolvePrimaryPlaybackAction('playing'), 'pause');
    assert.equal(resolvePrimaryPlaybackAction('paused'), 'play');
    assert.equal(resolvePrimaryPlaybackAction('stopped'), 'play');
    assert.equal(resolvePrimaryPlaybackAction('unknown'), 'play_pause');
  });

  it('holds optimistic draft volume across debounce sends and clears on newer server state or non-ready state', () => {
    assert.equal(VOLUME_DEBOUNCE_MS, 100);
    assert.equal(VOLUME_RECONCILE_TIMEOUT_MS, 1500);

    const initial = makeMediaState({ volume: 30, updatedAt: 1000 });
    const midDragAck = makeMediaState({ volume: 50, updatedAt: 1100 });
    const finalAck = makeMediaState({ volume: 75, updatedAt: 1200 });

    // While dragging and debouncing: holds user's target value
    assert.equal(
      resolveActiveDraftVolume({
        cardState: 'ready',
        volumeDraft: { value: 75, baselineMediaState: initial, sent: false, isDragging: true },
        mediaState: initial,
      }),
      75
    );

    // After debounce send while still dragging, even if an earlier server ack arrives: holds target value
    assert.equal(
      resolveActiveDraftVolume({
        cardState: 'ready',
        volumeDraft: { value: 75, baselineMediaState: initial, sent: true, isDragging: true },
        mediaState: midDragAck,
      }),
      75
    );

    // After release before newer server state arrives: holds target value
    assert.equal(
      resolveActiveDraftVolume({
        cardState: 'ready',
        volumeDraft: { value: 75, baselineMediaState: midDragAck, sent: true, isDragging: false },
        mediaState: midDragAck,
      }),
      75
    );

    // Once newer media_state_update arrives after release: clears draft cleanly
    assert.equal(
      resolveActiveDraftVolume({
        cardState: 'ready',
        volumeDraft: { value: 75, baselineMediaState: midDragAck, sent: true, isDragging: false },
        mediaState: finalAck,
      }),
      null
    );

    // If connection drops or card leaves ready state: clears draft immediately
    assert.equal(
      resolveActiveDraftVolume({
        cardState: 'offline',
        volumeDraft: { value: 75, baselineMediaState: initial, sent: true, isDragging: false },
        mediaState: null,
      }),
      null
    );
  });

  it('ships localized strings for offline notice, syncing status, and play-pause toggle across all locales', async () => {
    await Promise.all(SUPPORTED_LOCALES.map((locale) => loadLocaleCatalog(locale)));
    for (const locale of SUPPORTED_LOCALES) {
      assert.ok(translate(locale, 'tools.mediaOfflineNotice').trim().length > 0);
      assert.ok(translate(locale, 'tools.mediaSyncing').trim().length > 0);
      assert.ok(translate(locale, 'tools.mediaPlayPause').trim().length > 0);
    }
  });

  it('clears mediaState to null inside ws.onclose in useWebSocket.ts', () => {
    const wsSrc = fs.readFileSync(path.join(frontendRoot, 'src/hooks/useWebSocket.ts'), 'utf8');
    const oncloseIdx = wsSrc.indexOf('ws.onclose = (ev) => {');
    assert.notEqual(oncloseIdx, -1, 'Expected ws.onclose handler in useWebSocket.ts');
    const oncloseSlice = wsSrc.slice(oncloseIdx, oncloseIdx + 400);
    assert.match(oncloseSlice, /setIsConnected\(false\);/);
    assert.match(oncloseSlice, /setMediaState\(null\);/);
  });
});

describe('RemoteMediaCard explicit state rendering', () => {
  let vite: ViteDevServer;

  before(async () => {
    vite = await createServer({
      root: frontendRoot,
      logLevel: 'silent',
      server: { middlewareMode: true, hmr: false },
      appType: 'custom',
    });
  });

  after(async () => {
    await vite?.close();
  });

  async function renderCard(props: Record<string, unknown>): Promise<string> {
    const localeMod = (await vite.ssrLoadModule('/src/i18n/locale.ts')) as typeof import('../src/i18n/locale.ts');
    await localeMod.loadLocaleCatalog('en');
    const { I18nProvider } = (await vite.ssrLoadModule('/src/i18n/index.ts')) as {
      I18nProvider: React.ComponentType<{ children?: React.ReactNode }>;
    };
    const { RemoteMediaCard } = (await vite.ssrLoadModule('/src/components/RemoteMediaCard.tsx')) as {
      RemoteMediaCard: React.ComponentType<Record<string, unknown>>;
    };

    return renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(RemoteMediaCard, {
          isConnected: true,
          isHost: false,
          hostLabel: 'MacBook Pro',
          allowRemoteMediaControl: true,
          canUpdateRoomSettings: false,
          mediaState: null,
          onSendMediaCommand: () => true,
          onSetHostVolume: () => true,
          onSetHostMute: () => true,
          ...props,
        })
      )
    );
  }

  it('renders syncing skeleton with ab-skeleton-pulse instead of fabricated 50% volume or Stopped badge', async () => {
    const html = await renderCard({
      isConnected: true,
      allowRemoteMediaControl: true,
      mediaState: null,
    });
    assert.match(html, /data-card-state="syncing"/);
    assert.match(html, /data-testid="remote-media-syncing-skeleton"/);
    assert.match(html, /ab-skeleton-pulse/);
    assert.doesNotMatch(html, /50%/);
    assert.doesNotMatch(html, /Stopped/);
  });

  it('hides stale track metadata immediately when offline or host-disabled', async () => {
    const playingState = makeMediaState({ title: 'Midnight City', artist: 'M83', status: 'playing' });

    const offlineHtml = await renderCard({
      isConnected: false,
      allowRemoteMediaControl: true,
      mediaState: playingState,
    });
    assert.match(offlineHtml, /data-card-state="offline"/);
    assert.match(offlineHtml, /data-testid="remote-media-offline-notice"/);
    assert.doesNotMatch(offlineHtml, /Midnight City/);
    assert.doesNotMatch(offlineHtml, /M83/);
    assert.doesNotMatch(offlineHtml, /Playing/);

    const disabledByErrorHtml = await renderCard({
      isConnected: true,
      allowRemoteMediaControl: true,
      mediaState: makeMediaState({ enabled: false, title: 'Midnight City', artist: 'M83', status: 'playing' }),
    });
    assert.match(disabledByErrorHtml, /data-card-state="disabled"/);
    assert.match(disabledByErrorHtml, /data-testid="remote-media-disabled-notice"/);
    assert.doesNotMatch(disabledByErrorHtml, /Midnight City/);
    assert.doesNotMatch(disabledByErrorHtml, /M83/);
    assert.doesNotMatch(disabledByErrorHtml, /Playing/);
  });

  it('displays -- and disables the volume slider when mediaState.volume is null in ready state', async () => {
    const html = await renderCard({
      isConnected: true,
      allowRemoteMediaControl: true,
      mediaState: makeMediaState({ volume: null, muted: false }),
    });
    assert.match(html, /data-card-state="ready"/);
    assert.match(html, /data-testid="remote-media-volume-value">--<\/span>/);
    assert.match(html, /<input[^>]*disabled=""[^>]*data-testid="remote-media-volume-slider"/);
    assert.doesNotMatch(html, /50%/);
  });

  it('labels primary playback button as Play or pause and omits Stopped badge when status is unknown', async () => {
    const html = await renderCard({
      isConnected: true,
      allowRemoteMediaControl: true,
      mediaState: makeMediaState({ status: 'unknown', title: '' }),
    });
    assert.match(html, /data-card-state="ready"/);
    assert.match(html, /aria-label="Play or pause"[^>]*data-testid="remote-media-play-pause"/);
    assert.doesNotMatch(html, /data-testid="remote-media-status-badge"/);
  });
});

