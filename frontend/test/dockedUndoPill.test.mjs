import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from 'playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '..');
const captureScreenshots = process.env.CAPTURE_SCREENSHOTS === '1';

function resolveChromiumExecutable() {
  const candidates = [
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

const HARNESS_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>AirBridge Undo Recovery Banner Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@undo-recovery-banner-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React, { useState, useRef, useCallback, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { I18nProvider } from '/src/i18n/index.ts';
import { Header } from '/src/components/Header.tsx';
import { UndoRecoveryBanner } from '/src/components/UndoRecoveryBanner.tsx';
import { RoomDirectoryCard } from '/src/components/RoomDirectoryCard.tsx';
import { LiveAnnouncerProvider } from '/src/components/LiveAnnouncer.tsx';
import {
  createDeferredRemovalQueue,
  restoreRemovedRoomDirectoryEntry,
} from '/src/utils/roomDirectory.ts';
import { resolveUndoTimerMs } from '/src/utils/uiPreferences.ts';
import {
  createEmptyToastQueue,
  dismissAllUndoToasts,
  dismissToastEntry,
  getActiveStandardToastEntry,
  getNextToastTimeoutMs,
  pruneExpiredToasts,
  pushToastEntry,
  updateUndoToastExpiry,
} from '/src/utils/toastQueue.ts';

const INITIAL_DIRECTORY = [
  {
    deviceId: 'dev-mac',
    roomAlias: 'Studio MacBook Pro',
    isPinned: true,
    lastKnownName: 'Studio MacBook Pro',
    os: 'macOS',
    lastSeenAt: Date.now(),
    isOnline: true,
    battery: null,
  },
  {
    deviceId: 'dev-pixel',
    roomAlias: 'Pixel 9 Pro',
    isPinned: false,
    lastKnownName: 'Pixel 9 Pro',
    os: 'Android',
    lastSeenAt: Date.now(),
    isOnline: true,
    battery: null,
  },
  {
    deviceId: 'dev-ipad-air',
    roomAlias: 'iPad Air',
    isPinned: false,
    lastKnownName: 'iPad Air',
    os: 'iOS',
    lastSeenAt: Date.now() - 120_000,
    isOnline: false,
    battery: null,
  },
  {
    deviceId: 'dev-studio-pixel',
    roomAlias: 'Studio Pixel',
    isPinned: false,
    lastKnownName: 'Studio Pixel',
    os: 'Android',
    lastSeenAt: Date.now() - 240_000,
    isOnline: false,
    battery: null,
  },
];

const INITIAL_PREFS = {
  'dev-local-ipad-pro': {
    deviceId: 'dev-local-ipad-pro',
    isFavorite: true,
    nickname: null,
    lastKnownName: 'iPad Pro',
    lastKnownOs: 'iOS',
    pinnedAt: Date.now() - 500_000,
    lastSeenAt: Date.now() - 300_000,
  },
};

const MOCK_DEVICES = [
  { id: 'dev-host', name: 'MacBook Pro', os: 'macOS', isOnline: true },
  { id: 'dev-mac', name: 'Studio MacBook Pro', os: 'macOS', isOnline: true },
  { id: 'dev-pixel', name: 'Pixel 9 Pro', os: 'Android', isOnline: true },
];

function HarnessApp() {
  const params = new URLSearchParams(window.location.search);
  const theme = params.get('theme') === 'dark' ? 'dark' : 'light';
  const [directory, setDirectory] = useState(INITIAL_DIRECTORY);
  const [peerPreferences, setPeerPreferences] = useState(INITIAL_PREFS);
  const [isTransferring, setIsTransferring] = useState(params.get('transfer') !== '0');
  const [activeToast, setActiveToast] = useState(null);
  const [undoToasts, setUndoToasts] = useState([]);
  const [committedIds, setCommittedIds] = useState([]);
  const [uiPrefs, setUiPrefs] = useState({
    accentColor: 'blue',
    confettiEnabled: false,
    soundEnabled: false,
    compactStage: false,
    language: 'en',
    desktopNotificationsEnabled: false,
    autoClearCompletedTransfers: false,
    undoTimer: 'off',
  });

  const queueRef = useRef(createEmptyToastQueue());
  const toastTimeoutRef = useRef(null);
  const toastIdRef = useRef(0);
  const undoTimeoutMsRef = useRef(resolveUndoTimerMs(uiPrefs.undoTimer));

  const removalQueueRef = useRef(null);
  if (!removalQueueRef.current) {
    removalQueueRef.current = createDeferredRemovalQueue({
      delayMs: undoTimeoutMsRef.current,
      onCommit: (deviceId) => {
        setCommittedIds((prev) => [...prev, deviceId]);
      },
    });
  }

  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
  }, [theme]);

  const syncQueue = useCallback((nextQueue) => {
    if (toastTimeoutRef.current) {
      clearTimeout(toastTimeoutRef.current);
      toastTimeoutRef.current = null;
    }
    const now = Date.now();
    const pruned = pruneExpiredToasts(nextQueue, now);
    queueRef.current = pruned;
    const standardTop = getActiveStandardToastEntry(pruned);
    setActiveToast(standardTop ? standardTop.toast : null);
    setUndoToasts(pruned.undo.map((e) => e.toast));

    const nextDelay = getNextToastTimeoutMs(pruned, now);
    if (nextDelay !== null) {
      toastTimeoutRef.current = setTimeout(() => {
        toastTimeoutRef.current = null;
        syncQueue(queueRef.current);
      }, nextDelay);
    }
  }, []);

  const updateUiPrefs = useCallback((patch) => {
    setUiPrefs((prev) => {
      const next = { ...prev, ...patch };
      const nextMs = resolveUndoTimerMs(next.undoTimer);
      undoTimeoutMsRef.current = nextMs;
      removalQueueRef.current?.setDelayMs(nextMs);
      if (queueRef.current.undo.length > 0) {
        const updated = updateUndoToastExpiry(queueRef.current, nextMs, Date.now());
        queueRef.current = updated;
      }
      return next;
    });
  }, []);

  const showToast = useCallback(
    (message, type = 'info', options) => {
      toastIdRef.current += 1;
      const toastId = toastIdRef.current;
      const isUndoable = Boolean(options?.onAction);
      const durationMs = isUndoable
        ? options?.durationMs !== undefined
          ? options.durationMs
          : undoTimeoutMsRef.current
        : options?.durationMs ?? 4500;
      const toastObj = {
        id: toastId,
        message,
        type,
        ...(options?.lang ? { lang: options.lang } : {}),
        ...(options?.actionLabel ? { actionLabel: options.actionLabel } : {}),
        ...(options?.restoreFocusDeviceId ? { restoreFocusDeviceId: options.restoreFocusDeviceId } : {}),
        ...(options?.undoSource ? { undoSource: options.undoSource } : {}),
        ...(options?.onAction
          ? {
              onAction: () => {
                const remaining = dismissToastEntry(queueRef.current, toastId, Date.now());
                syncQueue(remaining);
                options.onAction();
              },
              onDismiss: () => {
                const remaining = dismissToastEntry(queueRef.current, toastId, Date.now());
                syncQueue(remaining);
                options.onDismiss?.();
              },
            }
          : {}),
      };
      const now = Date.now();
      const expiresAt =
        typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0
          ? now + durationMs
          : null;
      const nextQueue = pushToastEntry(
        queueRef.current,
        { id: toastId, toast: toastObj, expiresAt, isUndoable },
        now
      );
      syncQueue(nextQueue);
    },
    [syncQueue]
  );

  const handleUndoAll = useCallback(() => {
    const pendingToasts = [...queueRef.current.undo];
    syncQueue(dismissAllUndoToasts(queueRef.current, Date.now()));
    const restoredDirectory = removalQueueRef.current?.cancelAll() || [];
    if (restoredDirectory.length > 0) {
      setDirectory((prev) => {
        let next = prev;
        for (const item of restoredDirectory) {
          next = restoreRemovedRoomDirectoryEntry(next, item);
        }
        return next;
      });
    }
    for (const entry of pendingToasts) {
      if (entry.toast.undoSource !== 'room-directory' && entry.toast.onAction) {
        entry.toast.onAction();
      }
    }
  }, [syncQueue]);

  window.__setTransferring = (val) => setIsTransferring(Boolean(val));
  window.__pushInfoToast = (msg) => showToast(msg, 'info');
  window.__getCommittedIds = () => committedIds;
  window.__getUndoTimer = () => uiPrefs.undoTimer;

  return React.createElement(
    I18nProvider,
    null,
    React.createElement(
      LiveAnnouncerProvider,
      null,
      React.createElement(
        'div',
        {
          className: 'min-h-screen flex flex-col',
          style: { background: 'var(--bg)', color: 'var(--text-primary)' },
        },
        React.createElement(Header, {
          isConnected: true,
          connectionState: 'connected',
          devices: MOCK_DEVICES,
          myDeviceId: 'dev-host',
          deviceName: 'MacBook Pro',
          serverInfo: { isHost: true, platform: 'darwin', hostname: 'MacBook Pro', primaryIp: '192.168.1.42', port: 5050 },
          officeSecurityEnabled: false,
          officePin: '',
          roomSettings: { roomName: 'AirBridge Room', maxParticipants: 0, allowUploads: true, allowClipboard: true, allowChat: true },
          uiPrefs,
          onUpdateUiPrefs: updateUiPrefs,
          onUpdateRoomSettings: async () => true,
          theme,
          activeTab: 'files',
          onTabChange: () => {},
          isTransferring,
          transferProgress: 64,
          transferFileName: 'design-handoff.zip',
          transferSpeedMBs: 42.8,
          activeToast,
          onToggleTheme: () => {},
          onOpenQR: () => {},
          onUpdateName: () => {},
          onRingPhone: () => {},
          onPingMac: () => {},
          onShowToast: showToast,
        }),
        React.createElement(
          'main',
          {
            id: 'main-content',
            tabIndex: -1,
            className: 'ab-main-container relative z-10 flex-1 max-w-5xl w-full mx-auto px-3.5 sm:px-6 pt-16 sm:pt-24 pb-24 space-y-6 focus:outline-none',
          },
          React.createElement(UndoRecoveryBanner, {
            undoToasts,
            undoTimer: uiPrefs.undoTimer,
            onUndoAll: handleUndoAll,
          }),
          React.createElement(RoomDirectoryCard, {
            entries: directory,
            isHost: true,
            myDeviceId: 'dev-host',
            isConnected: true,
            pendingRemovals: [],
            peerPreferences,
            onRemoveEntry: async (deviceId) => {
              const target = directory.find((d) => d.deviceId === deviceId);
              if (target && removalQueueRef.current?.schedule(target, undoTimeoutMsRef.current)) {
                setDirectory((prev) => prev.filter((d) => d.deviceId !== deviceId));
                showToast(
                  'Removed ' + (target.roomAlias || target.lastKnownName) + ' from room directory',
                  'info',
                  {
                    actionLabel: 'Undo',
                    durationMs: undoTimeoutMsRef.current,
                    restoreFocusDeviceId: deviceId,
                    undoSource: 'room-directory',
                    onAction: () => {
                      const restored = removalQueueRef.current?.cancel(deviceId);
                      if (restored) {
                        setDirectory((prev) => restoreRemovedRoomDirectoryEntry(prev, restored));
                      }
                    },
                    onDismiss: () => {
                      removalQueueRef.current?.commit(deviceId);
                    },
                  }
                );
              }
              return true;
            },
            onToggleFavoritePeer: async (peer) => {
              setPeerPreferences((prev) => {
                const next = { ...prev };
                delete next[peer.deviceId];
                return next;
              });
              return false;
            },
            onRestorePeerPreference: async (snapshot) => {
              setPeerPreferences((prev) => ({ ...prev, [snapshot.deviceId]: snapshot }));
            },
            showToast,
          })
        )
      )
    )
  );
}

createRoot(document.getElementById('root')).render(
  React.createElement(LazyMotion, { features: domAnimation, strict: true }, React.createElement(HarnessApp))
);
`;

async function run() {
  const server = await createServer({
    root: frontendRoot,
    logLevel: 'silent',
    server: { port: 0, host: '127.0.0.1' },
    plugins: [
      {
        name: 'undo-recovery-banner-harness',
        configureServer(viteServer) {
          viteServer.middlewares.use(async (req, res, next) => {
            const urlPath = req.url ? req.url.split('?')[0] : '';
            if (urlPath === '/harness') {
              const transformed = await viteServer.transformIndexHtml(req.url, HARNESS_HTML);
              res.setHeader('Content-Type', 'text/html');
              res.end(transformed);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/@undo-recovery-banner-harness') return '\0undo-recovery-banner-harness';
          return null;
        },
        load(id) {
          if (id === '\0undo-recovery-banner-harness') return HARNESS_ENTRY;
          return null;
        },
      },
    ],
  });

  await server.listen();
  const address = server.httpServer.address();
  const baseUrl = `http://127.0.0.1:${address.port}/harness`;

  const browser = await chromium.launch({
    headless: true,
    executablePath: resolveChromiumExecutable(),
    args: ['--no-sandbox', '--disable-gpu'],
  });

  try {
    // ── Desktop checks (1280x800, dark theme) ──
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      reducedMotion: 'reduce',
    });
    const page = await context.newPage();
    await page.goto(`${baseUrl}?theme=dark&transfer=1`, { waitUntil: 'networkidle' });

    // 1. Persistent LiveStatusRegion inside <main> before any undo action, no docked pill in <header>
    console.log('1. Verifying persistent live region in <main> and fixed <header> height...');
    const liveRegion = page.locator('main#main-content [data-testid="undo-recovery-live-region"]');
    assert.equal(await liveRegion.count(), 1);
    assert.equal(await liveRegion.getAttribute('role'), 'status');
    assert.equal(await liveRegion.getAttribute('aria-live'), 'polite');
    assert.equal(await liveRegion.getAttribute('aria-atomic'), 'true');
    assert.equal(await page.locator('header [data-testid="docked-undo-pill"]').count(), 0);

    const headerHeightBefore = await page.locator('header').evaluate((el) => el.getBoundingClientRect().bottom);

    await page.getByRole('button', { name: 'More options for iPad Air' }).click();
    await page.getByRole('menuitem', { name: 'Remove from room' }).click();

    const banner = page.locator('main#main-content [data-testid="undo-recovery-banner"]');
    await banner.waitFor({ state: 'visible' });
    assert.equal(await page.locator('header [data-testid="docked-undo-pill"]').count(), 0);
    assert.equal(await liveRegion.locator('button').count(), 0, 'No buttons may be nested inside live region');

    const bannerPosition = await banner.evaluate((el) => window.getComputedStyle(el).position);
    assert.ok(
      bannerPosition !== 'fixed' && bannerPosition !== 'sticky',
      `UndoRecoveryBanner must be in normal document flow (got position: ${bannerPosition})`
    );

    const headerBottomAfter = await page.locator('header').evaluate((el) => el.getBoundingClientRect().bottom);
    assert.ok(
      Math.abs(headerBottomAfter - headerHeightBefore) <= 1,
      `Fixed <header> bottom must not grow when undo banner appears (before=${headerHeightBefore}, after=${headerBottomAfter})`
    );
    assert.ok(
      headerBottomAfter <= 96,
      `Desktop <header> bottom (${headerBottomAfter}px) must stay within scroll-padding-top (96px)`
    );

    assert.match((await banner.textContent()) || '', /Removed iPad Air from room directory/);
    assert.match((await banner.textContent()) || '', /stays open until you undo or dismiss/);
    assert.match((await liveRegion.textContent()) || '', /Removed iPad Air from room directory/);
    console.log('  [PASS] In-flow banner inside <main>, persistent live region, and fixed <header> height verified');

    // 2. Multiple rapid removals: count badge, Undo all, and screenshot
    console.log('2. Verifying multiple rapid removals, count badge, and Undo all focus restoration...');
    await page.getByRole('button', { name: 'More options for Studio Pixel' }).click();
    await page.getByRole('menuitem', { name: 'Remove from room' }).click();

    assert.match((await banner.textContent()) || '', /Removed Studio Pixel from room directory/);
    const countBadge = page.getByTestId('undo-recovery-count');
    await countBadge.waitFor({ state: 'visible' });
    assert.equal((await countBadge.textContent())?.trim(), '+1 more');
    await page.getByTestId('undo-recovery-undo-all-btn').waitFor({ state: 'visible' });

    if (captureScreenshots) {
      await page.screenshot({ path: '/tmp/undo-recovery-banner-desktop-dark.png' });
    }

    // Activate Undo all via keyboard and confirm focus stays inside <main> on restored device trigger
    const undoAllBtn = page.getByTestId('undo-recovery-undo-all-btn');
    await undoAllBtn.focus();
    await page.keyboard.press('Enter');
    await banner.waitFor({ state: 'hidden' });
    await page.getByText('Studio Pixel', { exact: true }).waitFor({ state: 'visible' });
    await page.getByText('iPad Air', { exact: true }).waitFor({ state: 'visible' });

    const focusAfterUndoAll = await page.evaluate(() => ({
      tag: document.activeElement?.tagName,
      inMain: Boolean(document.activeElement?.closest('#main-content')),
      triggerFor: document.activeElement?.getAttribute('data-directory-trigger-for'),
    }));
    assert.notEqual(focusAfterUndoAll.tag, 'BODY', 'Focus must never drop to document.body after Undo all');
    assert.equal(focusAfterUndoAll.inMain, true, 'Focus must stay inside #main-content after Undo all');
    assert.equal(focusAfterUndoAll.triggerFor, 'dev-studio-pixel', 'Focus should restore to restored device row trigger');
    console.log('  [PASS] Undo all restores all devices and moves focus to restored row trigger inside <main>');

    // 3. Explicit Dismiss commits immediately and restores focus inside <main>
    console.log('3. Verifying Dismiss commits immediately and restores focus inside <main>...');
    await page.getByRole('button', { name: 'More options for iPad Air' }).click();
    await page.getByRole('menuitem', { name: 'Remove from room' }).click();
    await banner.waitFor({ state: 'visible' });

    const dismissBtn = page.getByTestId('undo-recovery-dismiss-btn');
    await dismissBtn.focus();
    await page.keyboard.press('Enter');
    await banner.waitFor({ state: 'hidden' });

    const committedIds = await page.evaluate(() => window.__getCommittedIds());
    assert.deepEqual(committedIds, ['dev-ipad-air']);

    const focusAfterDismiss = await page.evaluate(() => ({
      tag: document.activeElement?.tagName,
      inMain: Boolean(document.activeElement?.closest('#main-content')),
    }));
    assert.notEqual(focusAfterDismiss.tag, 'BODY', 'Focus must never drop to document.body after Dismiss');
    assert.equal(focusAfterDismiss.inMain, true, 'Focus must stay inside #main-content after Dismiss');
    console.log('  [PASS] Dismiss commits immediately and keeps focus inside <main>');

    // 4. Local favorite removal + standard info toast coexistence + keyboard Undo focus restoration
    console.log('4. Verifying local favorite undo, standard info toast coexistence, and keyboard Undo...');
    await page.evaluate(() => window.__setTransferring(false));
    await page.getByRole('button', { name: 'Remove iPad Pro from favorites' }).click();
    await banner.waitFor({ state: 'visible' });
    assert.match((await banner.textContent()) || '', /Removed iPad Pro from saved favorites/);

    await page.evaluate(() => window.__pushInfoToast('Peer connected: Pixel 9 Pro'));
    await page.getByText('Peer connected: Pixel 9 Pro').waitFor({ state: 'visible' });
    assert.equal(await banner.isVisible(), true);

    const undoBtn = page.getByTestId('undo-recovery-undo-btn');
    await undoBtn.focus();
    await page.keyboard.press('Enter');
    await banner.waitFor({ state: 'hidden' });
    await page.getByText('iPad Pro', { exact: true }).waitFor({ state: 'visible' });

    const focusAfterUndo = await page.evaluate(() => ({
      tag: document.activeElement?.tagName,
      inMain: Boolean(document.activeElement?.closest('#main-content')),
    }));
    assert.notEqual(focusAfterUndo.tag, 'BODY', 'Focus must never drop to document.body after Undo');
    assert.equal(focusAfterUndo.inMain, true, 'Focus must stay inside #main-content after Undo');
    console.log('  [PASS] Local favorite undo, standard toast coexistence, and focus restoration verified');

    // 5. Adjustable timer preference in HeaderCustomizeTab (Off / 30s / 60s)
    console.log('5. Verifying adjustable Undo Timer preference (Off / 30s / 60s) in Customize tab...');
    const expandBtn = page.locator('header button[aria-expanded]').last();
    await expandBtn.click();
    await page.getByRole('tab', { name: 'Customize' }).click();
    const timer30s = page.locator('label:has(input[type="radio"][value="30s"])');
    await timer30s.waitFor({ state: 'visible' });
    await timer30s.click();
    assert.equal(await page.evaluate(() => window.__getUndoTimer()), '30s');
    await expandBtn.click();

    await page.getByRole('button', { name: 'More options for Studio Pixel' }).click();
    await page.getByRole('menuitem', { name: 'Remove from room' }).click();
    await banner.waitFor({ state: 'visible' });
    assert.match((await banner.textContent()) || '', /auto-dismisses after 30s/);
    await page.getByTestId('undo-recovery-undo-btn').click();
    await banner.waitFor({ state: 'hidden' });
    console.log('  [PASS] Adjustable timer preference updates banner hint and queue timer');

    // Capture light theme desktop screenshot too
    if (captureScreenshots) {
      const lightPage = await context.newPage();
      await lightPage.goto(`${baseUrl}?theme=light&transfer=0`, { waitUntil: 'networkidle' });
      await lightPage.getByRole('button', { name: 'More options for iPad Air' }).click();
      await lightPage.getByRole('menuitem', { name: 'Remove from room' }).click();
      await lightPage.getByRole('button', { name: 'More options for Studio Pixel' }).click();
      await lightPage.getByRole('menuitem', { name: 'Remove from room' }).click();
      await lightPage.getByTestId('undo-recovery-banner').waitFor({ state: 'visible' });
      await lightPage.screenshot({ path: '/tmp/undo-recovery-banner-desktop-light.png' });
      await lightPage.close();
    }

    await context.close();

    // ── Mobile viewport check (375x812, dark theme) ──
    console.log('6. Verifying mobile viewport (375x812) layout, header height, and zero focus obscuration...');
    const mobileContext = await browser.newContext({
      viewport: { width: 375, height: 812 },
      reducedMotion: 'reduce',
    });
    const mobilePage = await mobileContext.newPage();
    await mobilePage.goto(`${baseUrl}?theme=dark&transfer=0`, { waitUntil: 'networkidle' });

    const mobileHeaderBefore = await mobilePage.locator('header').evaluate((el) => el.getBoundingClientRect().bottom);
    assert.ok(
      mobileHeaderBefore <= 72,
      `Mobile idle <header> bottom (${mobileHeaderBefore}px) must stay within scroll-padding-top (72px)`
    );

    await mobilePage.getByRole('button', { name: 'More options for iPad Air' }).click();
    await mobilePage.getByRole('menuitem', { name: 'Remove from room' }).click();
    await mobilePage.getByRole('button', { name: 'More options for Studio Pixel' }).click();
    await mobilePage.getByRole('menuitem', { name: 'Remove from room' }).click();

    const mobileBanner = mobilePage.getByTestId('undo-recovery-banner');
    await mobileBanner.waitFor({ state: 'visible' });

    const mobileHeaderBottom = await mobilePage.locator('header').evaluate((el) => el.getBoundingClientRect().bottom);
    assert.ok(
      Math.abs(mobileHeaderBottom - mobileHeaderBefore) <= 1,
      `Mobile <header> bottom must not grow when undo banner appears (before=${mobileHeaderBefore}, after=${mobileHeaderBottom})`
    );
    assert.ok(
      mobileHeaderBottom <= 72,
      `Mobile <header> bottom (${mobileHeaderBottom}px) must stay within scroll-padding-top (72px)`
    );

    const mobileBannerBox = await mobileBanner.boundingBox();
    assert.ok(mobileBannerBox, 'Expected bounding box for mobile UndoRecoveryBanner');
    assert.ok(
      mobileBannerBox.x >= 0 && mobileBannerBox.x + mobileBannerBox.width <= 375,
      `Expected mobile UndoRecoveryBanner to fit within 375px viewport (got x=${mobileBannerBox.x}, width=${mobileBannerBox.width})`
    );
    assert.ok(
      mobileBannerBox.y >= mobileHeaderBottom - 1,
      `Expected mobile UndoRecoveryBanner (top=${mobileBannerBox.y}) to render below fixed header (bottom=${mobileHeaderBottom})`
    );

    if (captureScreenshots) {
      await mobilePage.screenshot({ path: '/tmp/undo-recovery-banner-mobile-dark.png' });
    }

    // Focus top controls in banner and RoomDirectoryCard and verify zero obscuration by fixed header
    for (const locator of [
      mobilePage.getByTestId('undo-recovery-undo-btn'),
      mobilePage.getByTestId('undo-recovery-undo-all-btn'),
      mobilePage.getByTestId('undo-recovery-dismiss-btn'),
      mobilePage.getByRole('button', { name: 'More options for Studio MacBook Pro' }),
    ]) {
      await locator.focus();
      const rect = await locator.evaluate((el) => el.getBoundingClientRect());
      assert.ok(
        rect.top >= mobileHeaderBottom - 1,
        `Focused control (top=${rect.top}px) must not be obscured by fixed header (bottom=${mobileHeaderBottom}px)`
      );
    }

    // Keyboard Undo all on mobile
    await mobilePage.getByTestId('undo-recovery-undo-all-btn').focus();
    await mobilePage.keyboard.press('Enter');
    await mobileBanner.waitFor({ state: 'hidden' });
    await mobilePage.getByText('iPad Air', { exact: true }).waitFor({ state: 'visible' });
    const mobileFocusAfter = await mobilePage.evaluate(() => ({
      tag: document.activeElement?.tagName,
      inMain: Boolean(document.activeElement?.closest('#main-content')),
    }));
    assert.notEqual(mobileFocusAfter.tag, 'BODY');
    assert.equal(mobileFocusAfter.inMain, true);

    await mobileContext.close();
    console.log('  [PASS] Mobile viewport layout, header height, zero focus obscuration, and focus restoration verified');

    console.log('\nAll in-flow UndoRecoveryBanner E2E tests passed.');
  } finally {
    await browser.close();
    await server.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
