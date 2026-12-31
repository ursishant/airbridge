import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from 'playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '..');

const HARNESS_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>RemoteMediaCard Harness</title>
  </head>
  <body style="background: var(--bg); color: var(--text-primary);">
    <div id="root"></div>
    <script type="module" src="/@remote-media-card-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React, { useCallback, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import '/src/index.css';
import { RemoteMediaCard } from '/src/components/RemoteMediaCard.tsx';
import {
  reconcileIncomingMediaState,
  resolveMediaErrorTranslationKey,
  resolveRemoteMediaSyncPhase,
  shouldClearPendingVolumeOnError,
} from '/src/utils/remoteMedia.ts';

function Harness() {
  const [isConnected, setIsConnected] = useState(true);
  const [allowRemoteMediaControl, setAllowRemoteMediaControl] = useState(true);
  const [mediaState, setMediaState] = useState(null);
  const [mediaError, setMediaError] = useState(null);
  const [isSyncing, setIsSyncing] = useState(true);

  const seqRef = useRef(0);
  const errorSeqRef = useRef(0);
  const pendingVolumeRef = useRef(null);
  const lastConfirmedVolumeRef = useRef(null);
  const sentLogRef = useRef([]);

  const handleRequestMediaState = useCallback(() => {
    sentLogRef.current.push({ type: 'media_state_request' });
    setIsSyncing(true);
    setMediaError(null);
  }, []);

  const handleSendMediaCommand = useCallback((action) => {
    seqRef.current += 1;
    sentLogRef.current.push({ type: 'media_command', action, commandId: seqRef.current });
    return true;
  }, []);

  const handleSetHostVolume = useCallback((volume) => {
    seqRef.current += 1;
    const commandId = seqRef.current;
    if (pendingVolumeRef.current === null && mediaState) {
      lastConfirmedVolumeRef.current = mediaState.volume;
    }
    pendingVolumeRef.current = { commandId, targetVolume: volume };
    setMediaState((prev) => (prev ? { ...prev, volume } : prev));
    sentLogRef.current.push({ type: 'volume_set', volume, commandId });
    return true;
  }, [mediaState]);

  const handleSetHostMute = useCallback((muted) => {
    seqRef.current += 1;
    sentLogRef.current.push({ type: 'volume_mute', muted, commandId: seqRef.current });
    return true;
  }, []);

  window.__mediaHarness = {
    getSentLog: () => sentLogRef.current.slice(),
    clearSentLog: () => { sentLogRef.current = []; },
    pushMediaStateUpdate: (payload, ackCommandId = null) => {
      lastConfirmedVolumeRef.current = payload.volume;
      if (!payload.enabled) {
        pendingVolumeRef.current = null;
        setMediaState(null);
        setMediaError(null);
        setIsSyncing(false);
        return;
      }
      const { state, acknowledged } = reconcileIncomingMediaState(
        payload,
        ackCommandId,
        pendingVolumeRef.current
      );
      if (acknowledged) {
        pendingVolumeRef.current = null;
      }
      setMediaState(state);
      setMediaError(null);
      setIsSyncing(false);
    },
    pushMediaError: (err) => {
      const ackCommandId = typeof err.ackCommandId === 'number' ? err.ackCommandId : null;
      setIsSyncing(false);
      if (err.code === 'PERMISSION_DENIED' || err.reason === 'disabled_by_host') {
        pendingVolumeRef.current = null;
        lastConfirmedVolumeRef.current = null;
        setMediaState(null);
        setMediaError(null);
        setAllowRemoteMediaControl(false);
        return;
      }
      if (shouldClearPendingVolumeOnError(ackCommandId, pendingVolumeRef.current)) {
        pendingVolumeRef.current = null;
        const confirmed = lastConfirmedVolumeRef.current;
        setMediaState((prev) => (prev ? { ...prev, volume: confirmed } : prev));
      }
      errorSeqRef.current += 1;
      setMediaError({
        id: errorSeqRef.current,
        key: resolveMediaErrorTranslationKey(err),
        code: err.code,
        reason: err.reason,
        ackCommandId,
        timestamp: Date.now(),
      });
    },
    disconnect: () => {
      pendingVolumeRef.current = null;
      lastConfirmedVolumeRef.current = null;
      setIsConnected(false);
      setMediaState(null);
      setMediaError(null);
      setIsSyncing(false);
    },
    reconnect: () => {
      setIsConnected(true);
    },
    setHostEnabled: (enabled) => {
      setAllowRemoteMediaControl(enabled);
      if (!enabled) {
        pendingVolumeRef.current = null;
        lastConfirmedVolumeRef.current = null;
        setMediaState(null);
        setMediaError(null);
        setIsSyncing(false);
      }
    },
    setTheme: (theme) => {
      document.documentElement.classList.toggle('dark', theme === 'dark');
    },
  };

  const syncPhase = resolveRemoteMediaSyncPhase({
    isConnected,
    allowRemoteMediaControl,
    mediaState,
    isSyncing,
  });

  return React.createElement(
    'main',
    { className: 'min-h-screen p-6 max-w-3xl mx-auto' },
    React.createElement(
      'div',
      { className: 'ab-card', style: { borderColor: 'var(--border)' } },
      React.createElement(RemoteMediaCard, {
        isConnected,
        isHost: true,
        hostLabel: 'MacBook Pro',
        allowRemoteMediaControl,
        canUpdateRoomSettings: true,
        mediaState,
        syncPhase,
        mediaError,
        onRequestMediaState: handleRequestMediaState,
        onSendMediaCommand: handleSendMediaCommand,
        onSetHostVolume: handleSetHostVolume,
        onSetHostMute: handleSetHostMute,
        onUpdateRoomSettings: async () => true,
      })
    )
  );
}

createRoot(document.getElementById('root')).render(React.createElement(Harness));
`;

function createHarnessPlugin() {
  return {
    name: 'remote-media-card-harness',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const reqPath = (req.url || '').split('?')[0];
        if (reqPath === '/__remote_media_card_harness') {
          const transformed = await server.transformIndexHtml(req.url, HARNESS_HTML);
          res.statusCode = 200;
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
          res.end(transformed);
          return;
        }
        next();
      });
    },
    resolveId(id) {
      if (id === '/@remote-media-card-harness') {
        return '\0remote-media-card-harness';
      }
      return null;
    },
    load(id) {
      if (id === '\0remote-media-card-harness') {
        return HARNESS_ENTRY;
      }
      return null;
    },
  };
}

const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined;
const captureScreenshots = process.env.CAPTURE_SCREENSHOTS === '1';

const vite = await createServer({
  root: frontendRoot,
  configFile: path.join(frontendRoot, 'vite.config.ts'),
  logLevel: 'error',
  server: { port: 0, strictPort: false },
  plugins: [createHarnessPlugin()],
});

let browser;
try {
  await vite.listen();
  const address = vite.httpServer.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  browser = await chromium.launch({
    headless: true,
    executablePath,
    args: ['--no-sandbox', '--disable-gpu'],
  });

  const context = await browser.newContext({
    viewport: { width: 1024, height: 760 },
    serviceWorkers: 'block',
  });
  const page = await context.newPage();

  await page.goto(`${baseUrl}/__remote_media_card_harness`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-testid="remote-media-card"]');

  // 1. Initial load before media_state_update: Syncing placeholder, never 50% volume or Stopped badge
  assert.equal(await page.getByTestId('remote-media-sync-status').textContent(), 'Syncing');
  assert.equal(await page.getByTestId('remote-media-syncing-placeholder').isVisible(), true);
  assert.equal(await page.getByTestId('remote-media-volume-slider').count(), 0);
  assert.equal(await page.getByTestId('remote-media-status-badge').count(), 0);

  // 2. Push ready state with playing track
  await page.evaluate(() => {
    window.__mediaHarness.pushMediaStateUpdate({
      enabled: true,
      title: 'Midnight City',
      artist: 'M83',
      status: 'playing',
      volume: 72,
      muted: false,
      capabilities: { media: true, volume: true, platform: 'darwin' },
      updatedAt: 1000,
    });
  });

  assert.equal(await page.getByTestId('remote-media-sync-status').textContent(), 'Synced');
  assert.equal(await page.getByTestId('remote-media-track-title').textContent(), 'Midnight City');
  assert.equal(await page.getByTestId('remote-media-status-badge').textContent(), 'Playing');
  assert.equal(await page.getByTestId('remote-media-volume-value').textContent(), '72%');

  if (captureScreenshots) {
    await page.evaluate(() => window.__mediaHarness.setTheme('light'));
    await page.getByTestId('remote-media-card').screenshot({
      path: '/tmp/remote-media-card-synced-light.png',
    });
    await page.evaluate(() => window.__mediaHarness.setTheme('dark'));
    await page.getByTestId('remote-media-card').screenshot({
      path: '/tmp/remote-media-card-synced-dark.png',
    });
    await page.evaluate(() => window.__mediaHarness.setTheme('light'));
  }

  // 3. Rapid volume scrubbing stays locked to target even when older poller broadcast arrives
  await page.evaluate(() => window.__mediaHarness.clearSentLog());
  const slider = page.getByTestId('remote-media-volume-slider');
  await slider.evaluate((el) => {
    el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(el, '88');
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
  });

  // Confirm volume_set was sent with commandId
  const sentAfterScrub = await page.evaluate(() => window.__mediaHarness.getSentLog());
  const volCmd = sentAfterScrub.find((m) => m.type === 'volume_set');
  assert.ok(volCmd, 'expected volume_set command to be sent');
  assert.equal(volCmd.volume, 88);
  assert.equal(typeof volCmd.commandId, 'number');
  assert.equal(await page.getByTestId('remote-media-volume-value').textContent(), '88%');

  // Stale osMediaPoller broadcast arrives without ackCommandId (volume still 72)
  await page.evaluate(() => {
    window.__mediaHarness.pushMediaStateUpdate({
      enabled: true,
      title: 'Midnight City',
      artist: 'M83',
      status: 'playing',
      volume: 72,
      muted: false,
      capabilities: { media: true, volume: true, platform: 'darwin' },
      updatedAt: 2000,
    }, null);
  });
  // Slider must NOT snap back to 72%
  assert.equal(await page.getByTestId('remote-media-volume-value').textContent(), '88%');
  assert.equal(await slider.inputValue(), '88');

  // Matching ackCommandId arrives with confirmed volume 88
  await page.evaluate((ackId) => {
    window.__mediaHarness.pushMediaStateUpdate({
      enabled: true,
      title: 'Midnight City',
      artist: 'M83',
      status: 'playing',
      volume: 88,
      muted: false,
      capabilities: { media: true, volume: true, platform: 'darwin' },
      updatedAt: 3000,
    }, ackId);
  }, volCmd.commandId);
  assert.equal(await page.getByTestId('remote-media-volume-value').textContent(), '88%');

  // 4. Rate-limited media_error with matching ackCommandId reverts slider & shows inline recovery + Refresh
  await page.evaluate(() => window.__mediaHarness.clearSentLog());
  await slider.evaluate((el) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(el, '30');
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
  });
  assert.equal(await page.getByTestId('remote-media-volume-value').textContent(), '30%');

  const sentBeforeErr = await page.evaluate(() => window.__mediaHarness.getSentLog());
  const volCmd2 = sentBeforeErr.find((m) => m.type === 'volume_set');
  assert.ok(volCmd2);

  await page.evaluate((ackId) => {
    window.__mediaHarness.pushMediaError({
      code: 'RATE_LIMITED',
      reason: 'rate_limited',
      ackCommandId: ackId,
    });
  }, volCmd2.commandId);

  // Reverts cleanly to last confirmed volume (88%) and displays inline recovery banner
  assert.equal(await page.getByTestId('remote-media-volume-value').textContent(), '88%');
  assert.equal(await page.getByTestId('remote-media-error-banner').isVisible(), true);

  if (captureScreenshots) {
    await page.getByTestId('remote-media-card').screenshot({
      path: '/tmp/remote-media-card-error-recovery.png',
    });
  }

  // Clicking Refresh dispatches media_state_request
  await page.evaluate(() => window.__mediaHarness.clearSentLog());
  await page.getByTestId('remote-media-refresh').click();
  const sentAfterRefresh = await page.evaluate(() => window.__mediaHarness.getSentLog());
  assert.equal(sentAfterRefresh.some((m) => m.type === 'media_state_request'), true);
  assert.equal(await page.getByTestId('remote-media-sync-status').textContent(), 'Syncing');

  // 5. Unknown playback status labels badge as Ready and dispatches play_pause; null volume disables slider
  await page.evaluate(() => {
    window.__mediaHarness.pushMediaStateUpdate({
      enabled: true,
      title: '',
      artist: '',
      status: 'unknown',
      volume: null,
      muted: false,
      capabilities: { media: true, volume: true, platform: 'linux' },
      updatedAt: 4000,
    });
  });
  assert.equal(await page.getByTestId('remote-media-status-badge').textContent(), 'Ready');
  assert.equal(await page.getByTestId('remote-media-volume-slider').isDisabled(), true);
  assert.equal(await page.getByTestId('remote-media-volume-value').textContent(), 'Unavailable');

  await page.evaluate(() => window.__mediaHarness.clearSentLog());
  await page.getByTestId('remote-media-play-pause').click();
  const sentAfterPlayPause = await page.evaluate(() => window.__mediaHarness.getSentLog());
  const playPauseCmd = sentAfterPlayPause.find((m) => m.type === 'media_command');
  assert.ok(playPauseCmd);
  assert.equal(playPauseCmd.action, 'play_pause');

  // 6. Disconnect clears stale track metadata and updates sync bar to Offline
  await page.evaluate(() => {
    window.__mediaHarness.pushMediaStateUpdate({
      enabled: true,
      title: 'Stale Song',
      artist: 'Stale Artist',
      status: 'playing',
      volume: 60,
      muted: false,
      capabilities: { media: true, volume: true, platform: 'darwin' },
      updatedAt: 5000,
    });
  });
  assert.equal(await page.getByTestId('remote-media-track-title').textContent(), 'Stale Song');

  await page.evaluate(() => window.__mediaHarness.disconnect());
  assert.equal(await page.getByTestId('remote-media-sync-status').textContent(), 'Offline');
  assert.equal(await page.getByTestId('remote-media-track-title').count(), 0);
  assert.equal(await page.getByTestId('remote-media-offline-notice').isVisible(), true);
  assert.equal(await page.getByTestId('remote-media-refresh').isDisabled(), true);

  // 7. Reconnect and disable host media control clears track metadata and shows Disabled
  await page.evaluate(() => {
    window.__mediaHarness.reconnect();
    window.__mediaHarness.pushMediaStateUpdate({
      enabled: true,
      title: 'Another Song',
      artist: 'Another Artist',
      status: 'playing',
      volume: 55,
      muted: false,
      capabilities: { media: true, volume: true, platform: 'darwin' },
      updatedAt: 6000,
    });
  });
  assert.equal(await page.getByTestId('remote-media-track-title').textContent(), 'Another Song');

  await page.evaluate(() => window.__mediaHarness.setHostEnabled(false));
  assert.equal(await page.getByTestId('remote-media-sync-status').textContent(), 'Disabled');
  assert.equal(await page.getByTestId('remote-media-track-title').count(), 0);
  assert.equal(await page.getByTestId('remote-media-disabled-notice').isVisible(), true);

  if (captureScreenshots) {
    // Capture mobile viewport screenshot of synced state
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => {
      window.__mediaHarness.setHostEnabled(true);
      window.__mediaHarness.pushMediaStateUpdate({
        enabled: true,
        title: 'Midnight City',
        artist: 'M83',
        status: 'playing',
        volume: 72,
        muted: false,
        capabilities: { media: true, volume: true, platform: 'darwin' },
        updatedAt: 7000,
      });
    });
    await page.getByTestId('remote-media-card').screenshot({
      path: '/tmp/remote-media-card-mobile.png',
    });
  }

  console.log('remoteMediaCard.test.mjs passed');
} finally {
  if (browser) await browser.close();
  await vite.close();
}
