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
import {
  getRemoteMediaStatusAnnouncement,
  type RemoteMediaAnnouncementSnapshot,
} from '../src/utils/remoteMediaAnnouncements.ts';
import type { TranslationKey } from '../src/i18n/types.ts';
import { isCapabilitySupported } from '../src/utils/serverCapabilities.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '..');
const srcRoot = path.resolve(__dirname, '../src');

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

function hexToRelativeLuminance(hex: string): number {
  const normalized = hex.replace('#', '');
  const channels = [0, 2, 4].map((offset) => {
    const srgb = parseInt(normalized.slice(offset, offset + 2), 16) / 255;
    return srgb <= 0.03928 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function contrastRatio(fgHex: string, bgHex: string): number {
  const l1 = hexToRelativeLuminance(fgHex);
  const l2 = hexToRelativeLuminance(bgHex);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function extractCssVar(cssBlock: string, varName: string): string {
  const match = cssBlock.match(new RegExp(`${varName}:\\s*(#[0-9A-Fa-f]{6})`));
  assert.ok(match, `Expected ${varName} hex token in CSS block`);
  return match[1];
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

  it('uses accessible surface and status-success-text tokens on the Playing badge across all light and dark themes', () => {
    const cardSrc = fs.readFileSync(path.join(srcRoot, 'components/RemoteMediaCard.tsx'), 'utf8');
    const badgeMatch = cardSrc.match(
      /<span[\s\S]*?data-testid="remote-media-status-badge"[\s\S]*?<\/span>/
    );
    assert.ok(badgeMatch, 'Expected remote-media-status-badge in RemoteMediaCard.tsx');
    const badgeMarkup = badgeMatch[0];

    assert.equal(
      badgeMarkup.includes('color-mix(in srgb, var(--success) 16%, transparent)'),
      false,
      'Playing badge must not use low-contrast 16% success tint'
    );
    assert.match(badgeMarkup, /background:\s*'var\(--surface\)'/);
    assert.match(badgeMarkup, /var\(--status-success-text\)/);
    assert.match(
      badgeMarkup,
      /1px solid color-mix\(in srgb, var\(--success\) 40%, var\(--border\)\)/
    );

    const css = fs.readFileSync(path.join(srcRoot, 'index.css'), 'utf8');
    const rootBlock = css.match(/:root\s*\{[\s\S]*?\}/)?.[0] ?? '';
    const lightSoftBlock = css.match(/html\[data-surface-style="soft"\]\s*\{[\s\S]*?\}/)?.[0] ?? '';
    const lightCrispBlock = css.match(/html\[data-surface-style="crisp"\]\s*\{[\s\S]*?\}/)?.[0] ?? '';
    const darkBlock = css.match(/\.dark\s*\{[\s\S]*?\}/)?.[0] ?? '';
    const darkSoftBlock = css.match(/html\.dark\[data-surface-style="soft"\]\s*\{[\s\S]*?\}/)?.[0] ?? '';
    const darkCrispBlock = css.match(/html\.dark\[data-surface-style="crisp"\]\s*\{[\s\S]*?\}/)?.[0] ?? '';

    const lightSuccessText = extractCssVar(rootBlock, '--status-success-text');
    const darkSuccessText = extractCssVar(darkBlock, '--status-success-text');

    const themePairs: Array<[string, string, string]> = [
      ['light-default', lightSuccessText, extractCssVar(rootBlock, '--surface')],
      ['light-soft', lightSuccessText, extractCssVar(lightSoftBlock, '--surface')],
      ['light-crisp', lightSuccessText, extractCssVar(lightCrispBlock, '--surface')],
      ['dark-default', darkSuccessText, extractCssVar(darkBlock, '--surface')],
      ['dark-soft', darkSuccessText, extractCssVar(darkSoftBlock, '--surface')],
      ['dark-crisp', darkSuccessText, extractCssVar(darkCrispBlock, '--surface')],
    ];

    for (const [themeName, fg, bg] of themePairs) {
      const ratio = contrastRatio(fg, bg);
      assert.ok(
        ratio >= 4.5,
        `Expected Playing badge contrast >= 4.5:1 in ${themeName}, got ${ratio.toFixed(2)}:1 (${fg} on ${bg})`
      );
    }
  });

  it('exposes stable mute button semantics, muted volume slider aria-valuetext, and a polite LiveStatusRegion', () => {
    const cardSrc = fs.readFileSync(path.join(srcRoot, 'components/RemoteMediaCard.tsx'), 'utf8');

    const muteMatch = cardSrc.match(
      /<button[\s\S]*?data-testid="remote-media-mute-toggle"[\s\S]*?<\/button>/
    );
    assert.ok(muteMatch, 'Expected remote-media-mute-toggle in RemoteMediaCard.tsx');
    const muteMarkup = muteMatch[0];
    assert.match(muteMarkup, /aria-label=\{t\('tools\.mediaMute'\)\}/);
    assert.match(muteMarkup, /title=\{t\('tools\.mediaMute'\)\}/);
    assert.match(muteMarkup, /aria-pressed=\{isMuted\}/);
    assert.equal(
      muteMarkup.includes("t('tools.mediaUnmute')"),
      false,
      'Mute toggle must keep a stable accessible name when aria-pressed toggles'
    );

    const sliderMatch = cardSrc.match(
      /<input[\s\S]*?data-testid="remote-media-volume-slider"[\s\S]*?\/>/
    );
    assert.ok(sliderMatch, 'Expected remote-media-volume-slider in RemoteMediaCard.tsx');
    const sliderMarkup = sliderMatch[0];
    assert.match(
      sliderMarkup,
      /aria-valuetext=\{[\s\S]*?isMuted\s*\?\s*`\$\{t\('tools\.mediaMutedShort'\)\}, \$\{displayedVolume\}%`\s*:\s*`\$\{displayedVolume\}%`[\s\S]*?\}/s
    );

    assert.match(
      cardSrc,
      /<LiveStatusRegion[\s\S]*?politeness="polite"[\s\S]*?visuallyHidden[\s\S]*?data-testid="remote-media-status-live"/
    );
  });

  it('computes concise polite live-region announcements only for meaningful state transitions', () => {
    const mockStrings: Partial<Record<TranslationKey, string>> = {
      'tools.mediaTitle': 'Media & Volume',
      'common.enabled': 'Enabled',
      'common.disabled': 'Disabled',
      'tools.mediaStatusPlaying': 'Playing',
      'tools.mediaStatusPaused': 'Paused',
      'tools.mediaStatusStopped': 'Stopped',
      'tools.mediaVolumeSliderAria': 'Host volume level',
      'tools.mediaMutedShort': 'Muted',
    };
    const t = (key: TranslationKey) => mockStrings[key] ?? key;

    const base: RemoteMediaAnnouncementSnapshot = {
      allowRemoteMediaControl: true,
      status: 'playing',
      title: 'Midnight City',
      muted: false,
    };

    // Unchanged snapshot (e.g. initial mount or volume scrub) must stay silent.
    assert.equal(getRemoteMediaStatusAnnouncement(base, { ...base }, t, 65), null);
    assert.equal(getRemoteMediaStatusAnnouncement(base, { ...base }, t, 80), null);

    // Host opt-in toggle off/on
    assert.equal(
      getRemoteMediaStatusAnnouncement(
        base,
        { ...base, allowRemoteMediaControl: false },
        t,
        65
      ),
      'Media & Volume: Disabled'
    );
    assert.equal(
      getRemoteMediaStatusAnnouncement(
        { allowRemoteMediaControl: false, status: null, title: '', muted: null },
        { allowRemoteMediaControl: true, status: null, title: '', muted: null },
        t,
        65
      ),
      'Media & Volume: Enabled'
    );

    // Playback status and track title updates
    assert.equal(
      getRemoteMediaStatusAnnouncement(
        { ...base, status: 'paused' },
        { ...base, status: 'playing' },
        t,
        65
      ),
      'Playing: Midnight City'
    );
    assert.equal(
      getRemoteMediaStatusAnnouncement(
        base,
        { ...base, title: 'Wait' },
        t,
        65
      ),
      'Playing: Wait'
    );
    assert.equal(
      getRemoteMediaStatusAnnouncement(
        base,
        { ...base, status: 'stopped', title: '' },
        t,
        65
      ),
      'Stopped'
    );

    // Mute / unmute updates
    assert.equal(
      getRemoteMediaStatusAnnouncement(
        base,
        { ...base, muted: true },
        t,
        65
      ),
      'Host volume level: Muted'
    );
    assert.equal(
      getRemoteMediaStatusAnnouncement(
        { ...base, muted: true },
        { ...base, muted: false },
        t,
        65
      ),
      'Host volume level: 65%'
    );

    // Initial hydration with muted=false should not emit a spurious unmute announcement
    assert.equal(
      getRemoteMediaStatusAnnouncement(
        { allowRemoteMediaControl: true, status: null, title: '', muted: null },
        { allowRemoteMediaControl: true, status: 'playing', title: 'Midnight City', muted: false },
        t,
        65
      ),
      'Playing: Midnight City'
    );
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

