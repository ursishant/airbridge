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
    <title>AirBridge Dynamic Island Stacked Toast Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@dynamic-island-stacked-toast-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React, { useState, useRef, useCallback, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { I18nProvider } from '/src/i18n/index.ts';
import { Header } from '/src/components/Header.tsx';
import { LiveAnnouncerProvider } from '/src/components/LiveAnnouncer.tsx';
import {
  createEmptyToastQueue,
  dismissToastEntry,
  getActiveStandardToastEntry,
  getNextToastTimeoutMs,
  getNextUndoWarningTimeoutMs,
  isActiveUndoExpiringSoon,
  markExpiringUndoToasts,
  pauseStandardToast,
  pauseUndoToasts,
  pruneExpiredToasts,
  pushToastEntry,
  resumeStandardToast,
  resumeUndoToasts,
  setUndoToastsPinned,
} from '/src/utils/toastQueue.ts';

const MOCK_SERVER_INFO = {
  primaryIp: '192.168.1.42',
  port: 5050,
  httpsPort: 5443,
  mdnsActive: true,
  localHostname: 'airbridge.local',
  os: 'macOS',
  isMac: true,
  isWindows: false,
  isLinux: false,
  isHost: true,
  tlsFingerprint: 'AA:BB:CC:DD:EE:FF:11:22:33:44:55:66',
  allIps: [{ address: '192.168.1.42', interface: 'en0', isWifi: true }],
};

const MOCK_DEVICES = [
  { id: 'dev-host', name: 'MacBook Pro', os: 'macOS', isOnline: true, battery: { level: 92, charging: true } },
  { id: 'dev-pixel', name: 'Pixel 9 Pro', os: 'Android', isOnline: true, battery: { level: 74, charging: false } },
  { id: 'dev-ipad', name: 'iPad Air', os: 'iOS', isOnline: true, battery: { level: 61, charging: false } },
  { id: 'dev-linux', name: 'ThinkPad X1', os: 'Linux', isOnline: true, battery: { level: 88, charging: true } },
];

const MOCK_ROOM_SETTINGS = {
  roomName: 'AirBridge Room',
  maxParticipants: 0,
  allowUploads: true,
  allowChat: true,
  allowClipboard: true,
};

function StackedToastHarness() {
  const params = new URLSearchParams(window.location.search);
  const theme = params.get('theme') === 'dark' ? 'dark' : 'light';
  const [isTransferring, setIsTransferring] = useState(params.get('transfer') !== '0');
  const [activeToast, setActiveToast] = useState(null);
  const [undoToasts, setUndoToasts] = useState([]);
  const [isUndoPaused, setIsUndoPaused] = useState(false);
  const [isUndoPinned, setIsUndoPinned] = useState(false);
  const [isUndoExpiringSoon, setIsUndoExpiringSoon] = useState(false);
  const [uiPrefs, setUiPrefs] = useState({
    accentColor: 'blue',
    confettiEnabled: false,
    soundEnabled: false,
    compactStage: false,
    language: 'en',
    desktopNotificationsEnabled: false,
    autoClearCompletedTransfers: false,
  });

  const queueRef = useRef(createEmptyToastQueue());
  const toastTimeoutRef = useRef(null);
  const toastIdRef = useRef(0);
  const standardPausedRef = useRef(false);
  const undoPausedRef = useRef(false);
  const undoPinnedRef = useRef(false);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
  }, [theme]);

  const syncQueue = useCallback((nextQueue) => {
    const apply = (candidate) => {
      if (toastTimeoutRef.current) {
        clearTimeout(toastTimeoutRef.current);
        toastTimeoutRef.current = null;
      }
      const now = Date.now();
      const pruned = pruneExpiredToasts(candidate, now);
      const { state: marked } = markExpiringUndoToasts(pruned, now);
      queueRef.current = marked;
      const standardTop = getActiveStandardToastEntry(marked);
      setActiveToast(standardTop ? standardTop.toast : null);
      if (!standardTop) {
        standardPausedRef.current = false;
      }
      setUndoToasts(marked.undo.map((e) => e.toast));
      if (marked.undo.length === 0) {
        undoPausedRef.current = false;
        undoPinnedRef.current = false;
        setIsUndoPaused(false);
        setIsUndoPinned(false);
        setIsUndoExpiringSoon(false);
      } else {
        setIsUndoExpiringSoon(isActiveUndoExpiringSoon(marked, now));
      }
      const nextExpiry = getNextToastTimeoutMs(marked, now);
      const nextWarn = getNextUndoWarningTimeoutMs(marked, now);
      const nextDelay =
        nextExpiry !== null && nextWarn !== null
          ? Math.min(nextExpiry, nextWarn)
          : nextExpiry ?? nextWarn;
      if (nextDelay !== null) {
        toastTimeoutRef.current = setTimeout(() => {
          toastTimeoutRef.current = null;
          apply(queueRef.current);
        }, nextDelay);
      }
    };
    apply(nextQueue);
  }, []);

  const pauseStandardToastTimer = useCallback(() => {
    if (!queueRef.current.standard) return;
    standardPausedRef.current = true;
    syncQueue(pauseStandardToast(queueRef.current, Date.now()));
  }, [syncQueue]);

  const resumeStandardToastTimer = useCallback(() => {
    standardPausedRef.current = false;
    if (!queueRef.current.standard) return;
    syncQueue(resumeStandardToast(queueRef.current, Date.now()));
  }, [syncQueue]);

  const dismissStandardToast = useCallback(() => {
    const current = queueRef.current.standard;
    if (!current) return;
    standardPausedRef.current = false;
    if (current.toast.onDismiss) {
      current.toast.onDismiss();
      return;
    }
    syncQueue(dismissToastEntry(queueRef.current, current.id, Date.now()));
  }, [syncQueue]);

  const pauseUndoTimers = useCallback(() => {
    if (queueRef.current.undo.length === 0) return;
    undoPausedRef.current = true;
    setIsUndoPaused(true);
    setIsUndoExpiringSoon(false);
    syncQueue(pauseUndoToasts(queueRef.current, Date.now()));
  }, [syncQueue]);

  const resumeUndoTimers = useCallback(() => {
    undoPausedRef.current = false;
    setIsUndoPaused(false);
    if (queueRef.current.undo.length === 0) return;
    syncQueue(resumeUndoToasts(queueRef.current, Date.now()));
  }, [syncQueue]);

  const setUndoPinned = useCallback(
    (pinned) => {
      undoPinnedRef.current = pinned;
      setIsUndoPinned(pinned);
      if (pinned) setIsUndoExpiringSoon(false);
      if (queueRef.current.undo.length === 0) return;
      syncQueue(setUndoToastsPinned(queueRef.current, pinned, Date.now()));
    },
    [syncQueue]
  );

  const showToast = useCallback(
    (message, type = 'info', options) => {
      toastIdRef.current += 1;
      const toastId = toastIdRef.current;
      const isUndoable = Boolean(options?.onAction);
      const durationMs = options?.durationMs ?? (isUndoable ? 8000 : 4500);
      const toastObj = {
        id: toastId,
        message,
        type,
        ...(options?.lang ? { lang: options.lang } : {}),
        ...(options?.actionLabel ? { actionLabel: options.actionLabel } : {}),
        onDismiss: () => {
          const remaining = dismissToastEntry(queueRef.current, toastId, Date.now());
          syncQueue(remaining);
          options?.onDismiss?.();
        },
        ...(options?.onAction
          ? {
              onAction: () => {
                const remaining = dismissToastEntry(queueRef.current, toastId, Date.now());
                syncQueue(remaining);
                options.onAction();
              },
            }
          : {}),
      };
      const now = Date.now();
      const nextQueue = pushToastEntry(
        queueRef.current,
        {
          id: toastId,
          toast: toastObj,
          expiresAt: now + durationMs,
          durationMs,
          remainingMs: durationMs,
          paused: isUndoable ? undoPausedRef.current : standardPausedRef.current,
          pinned: isUndoable ? undoPinnedRef.current : false,
          isUndoable,
        },
        now
      );
      syncQueue(nextQueue);
    },
    [syncQueue]
  );

  useEffect(() => {
    window.__harness = {
      setTransferring: (val) => setIsTransferring(Boolean(val)),
      showStandardToast: (msg, type = 'warning', durationMs = 4500) =>
        showToast(msg, type, { durationMs }),
      showUndoToast: (msg = 'Removed iPad Air from room directory') =>
        showToast(msg, 'info', {
          actionLabel: 'Undo',
          durationMs: 12000,
          onAction: () => {},
        }),
      getQueueState: () => ({
        hasStandard: Boolean(queueRef.current.standard),
        standardPaused: Boolean(queueRef.current.standard?.paused),
        undoCount: queueRef.current.undo.length,
      }),
    };
  }, [showToast]);

  return React.createElement(
    'div',
    {
      className: 'min-h-screen pt-24 px-4',
      style: { background: 'var(--surface)', color: 'var(--text-primary)' },
    },
    React.createElement(Header, {
      isConnected: true,
      connectionState: 'connected',
      devices: MOCK_DEVICES,
      myDeviceId: 'dev-host',
      serverInfo: MOCK_SERVER_INFO,
      deviceName: 'MacBook Pro',
      roomSettings: MOCK_ROOM_SETTINGS,
      uiPrefs,
      onUpdateUiPrefs: (patch) => setUiPrefs((prev) => ({ ...prev, ...patch })),
      onUpdateRoomSettings: async () => true,
      theme,
      activeTab: 'files',
      onTabChange: () => {},
      latestClipboard: {
        id: 'clip-1',
        type: 'text',
        text: 'https://airbridge.local:5443/join',
        timestamp: Date.now(),
      },
      isTransferring,
      transferProgress: 64,
      transferFileName: 'project-archive.zip',
      transferSpeedMBs: 42.8,
      transferElapsedSecs: 14,
      activeToast,
      onPauseStandardToast: pauseStandardToastTimer,
      onResumeStandardToast: resumeStandardToastTimer,
      onDismissStandardToast: dismissStandardToast,
      undoToasts,
      isUndoPaused,
      isUndoPinned,
      isUndoExpiringSoon,
      onPauseUndoTimers: pauseUndoTimers,
      onResumeUndoTimers: resumeUndoTimers,
      onSetUndoPinned: setUndoPinned,
      onToggleTheme: () => {},
      onOpenQR: () => {},
      onUpdateName: () => {},
      onRingPhone: () => {},
      onPingMac: () => {},
      onShowToast: showToast,
    }),
    React.createElement(
      'main',
      { id: 'main-content', className: 'max-w-2xl mx-auto pt-8' },
      React.createElement('h1', { className: 'text-lg font-semibold' }, 'Dynamic Island Stacked Toast Harness')
    )
  );
}

function App() {
  return React.createElement(
    I18nProvider,
    null,
    React.createElement(LiveAnnouncerProvider, null, React.createElement(StackedToastHarness))
  );
}

createRoot(document.getElementById('root')).render(
  React.createElement(LazyMotion, { features: domAnimation, strict: true }, React.createElement(App))
);
`;

async function runTests() {
  const viteServer = await createServer({
    root: frontendRoot,
    configFile: path.join(frontendRoot, 'vite.config.ts'),
    server: { port: 0, strictPort: false },
    logLevel: 'silent',
    plugins: [
      {
        name: 'dynamic-island-stacked-toast-harness',
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            const urlPath = req.url ? req.url.split('?')[0] : '';
            if (urlPath === '/stacked-toast-harness') {
              const transformed = await server.transformIndexHtml(req.url, HARNESS_HTML);
              res.setHeader('Content-Type', 'text/html');
              res.end(transformed);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/@dynamic-island-stacked-toast-harness') return '\0dynamic-island-stacked-toast-harness';
          return null;
        },
        load(id) {
          if (id === '\0dynamic-island-stacked-toast-harness') return HARNESS_ENTRY;
          return null;
        },
      },
    ],
  });

  await viteServer.listen();
  const address = viteServer.httpServer.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const executablePath = resolveChromiumExecutable();
  const browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
    args: ['--no-sandbox', '--disable-gpu'],
  });

  try {
    // 1. Desktop 1280x800: concurrent transfer + toast (collapsed & expanded), drawer toast, dismiss, hover/focus pause
    {
      const context = await browser.newContext({
        viewport: { width: 1280, height: 800 },
        serviceWorkers: 'block',
      });
      const page = await context.newPage();
      await page.goto(`${baseUrl}/stacked-toast-harness?theme=dark&transfer=1`, {
        waitUntil: 'domcontentloaded',
      });
      await page.waitForSelector('[data-testid="island-transfer-row"]');

      // Fire a warning toast while transfer is active (collapsed state)
      await page.evaluate(() => {
        window.__harness.showStandardToast(
          'Use Download on HTTP or open HTTPS to copy images',
          'warning',
          4500
        );
      });
      await page.waitForFunction(() => {
        const el = document.querySelector('[data-testid="island-toast-row"]');
        return Boolean(el && el.getBoundingClientRect().height > 20);
      });

      // Both transfer progress row and standard toast row are visible simultaneously, stacked vertically with a hairline border
      const stackedGeometry = await page.evaluate(() => {
        const transferRow = document.querySelector('[data-testid="island-transfer-row"]');
        const toastRow = document.querySelector('[data-testid="island-toast-row"]');
        const transferRect = transferRow.getBoundingClientRect();
        const toastRect = toastRow.getBoundingClientRect();
        const toastBorderTop = getComputedStyle(toastRow).borderTopWidth;
        return {
          transferVisible: transferRect.height > 20,
          toastVisible: toastRect.height > 20,
          toastBelowTransfer: toastRect.top >= transferRect.bottom - 1,
          toastBorderTop,
          horizontalOverflow: document.documentElement.scrollWidth > window.innerWidth,
        };
      });
      assert.equal(stackedGeometry.transferVisible, true, 'Transfer row should be visible');
      assert.equal(stackedGeometry.toastVisible, true, 'Toast row should be visible alongside transfer row');
      assert.equal(stackedGeometry.toastBelowTransfer, true, 'Toast row should stack directly underneath transfer row');
      assert.notEqual(stackedGeometry.toastBorderTop, '0px', 'Hairline border should separate transfer and toast rows');
      assert.equal(stackedGeometry.horizontalOverflow, false, 'No horizontal overflow on desktop');

      // Expand Dynamic Island while both rows are active -> toast row remains visible above drawer tabs
      const expandBtn = page.locator('button[aria-expanded]').first();
      await expandBtn.click();
      await page.waitForSelector('[data-testid="island-expanded-scroll-body"]');
      await page.waitForTimeout(260);

      const expandedCheck = await page.evaluate(() => {
        const transferRect = document.querySelector('[data-testid="island-transfer-row"]').getBoundingClientRect();
        const toastRect = document.querySelector('[data-testid="island-toast-row"]').getBoundingClientRect();
        const tabsRect = document.querySelector('[role="tablist"]').getBoundingClientRect();
        return {
          transferVisible: transferRect.height > 20,
          toastVisible: toastRect.height > 20,
          toastAboveTabs: toastRect.bottom <= tabsRect.top + 1,
        };
      });
      assert.equal(expandedCheck.transferVisible, true, 'Transfer row stays visible when expanded');
      assert.equal(expandedCheck.toastVisible, true, 'Toast row stays visible when expanded');
      assert.equal(expandedCheck.toastAboveTabs, true, 'Toast row is pinned above the drawer tabs');

      if (captureScreenshots) {
        await page.screenshot({ path: '/tmp/dynamic-island-stacked-desktop-dark.png' });
      }

      // Click compact dismiss button -> collapses ONLY the toast row; transfer row & expanded drawer remain open
      await page.locator('[data-testid="island-toast-dismiss"]').click();
      await page.waitForFunction(() => !document.querySelector('[data-testid="island-toast-row"]'));

      const afterDismiss = await page.evaluate(() => ({
        transferStillVisible: Boolean(document.querySelector('[data-testid="island-transfer-row"]')),
        drawerStillOpen: Boolean(document.querySelector('[data-testid="island-expanded-scroll-body"]')),
      }));
      assert.equal(afterDismiss.transferStillVisible, true, 'Transfer row must stay visible after dismissing toast');
      assert.equal(afterDismiss.drawerStillOpen, true, 'Expanded drawer must stay open after dismissing toast');

      // Trigger a toast from an expanded drawer control (Ring Device button) -> appears above drawer tabs
      await page.getByRole('button', { name: /Ring/i }).first().click();
      await page.waitForSelector('[data-testid="island-toast-row"]');
      const ringToastText = await page.locator('[data-testid="island-toast-row"]').textContent();
      assert.ok(ringToastText && ringToastText.trim().length > 0, 'Drawer control toast should render inside Dynamic Island');

      // Hover pauses auto-dismiss, leaving resumes auto-dismiss
      await page.evaluate(() => {
        window.__harness.showStandardToast('Hover pause verification toast', 'info', 450);
      });
      await page.waitForSelector('[data-testid="island-toast-row"]');
      await page.locator('[data-testid="island-toast-row"]').hover();
      await page.waitForTimeout(650);
      const stillVisibleWhileHovered = await page.evaluate(() => ({
        visible: Boolean(document.querySelector('[data-testid="island-toast-row"]')),
        paused: window.__harness.getQueueState().standardPaused,
      }));
      assert.equal(stillVisibleWhileHovered.visible, true, 'Toast should stay visible while hovered');
      assert.equal(stillVisibleWhileHovered.paused, true, 'Standard toast timer should be paused while hovered');

      // Move mouse away -> resumes and auto-dismisses
      await page.mouse.move(10, 700);
      await page.waitForFunction(() => !document.querySelector('[data-testid="island-toast-row"]'), null, {
        timeout: 2500,
      });

      // Focus on dismiss button pauses auto-dismiss, blur resumes auto-dismiss
      await page.evaluate(() => {
        window.__harness.showStandardToast('Focus pause verification toast', 'error', 450);
      });
      await page.waitForSelector('[data-testid="island-toast-dismiss"]');
      await page.locator('[data-testid="island-toast-dismiss"]').focus();
      await page.waitForTimeout(650);
      const stillVisibleWhileFocused = await page.evaluate(() => ({
        visible: Boolean(document.querySelector('[data-testid="island-toast-row"]')),
        paused: window.__harness.getQueueState().standardPaused,
      }));
      assert.equal(stillVisibleWhileFocused.visible, true, 'Toast should stay visible while focused');
      assert.equal(stillVisibleWhileFocused.paused, true, 'Standard toast timer should be paused while focused');

      // Blur to a drawer tab -> resumes and auto-dismisses
      await page.locator('[role="tab"]').first().focus();
      await page.waitForFunction(() => !document.querySelector('[data-testid="island-toast-row"]'), null, {
        timeout: 2500,
      });

      // Desktop 1280x800 with transfer + standard toast + Undo pill all active simultaneously
      await page.evaluate(() => {
        window.__harness.showStandardToast(
          'Use Download on HTTP or open HTTPS to copy images',
          'warning',
          15000
        );
        window.__harness.showUndoToast('Removed iPad Air from room directory');
      });
      await page.waitForSelector('[data-testid="island-toast-row"]');
      await page.waitForSelector('[data-testid="docked-undo-pill"]');

      // Switch to Customize tab (tallest tab) and verify scrollability and no viewport clipping
      await page.getByRole('tab', { name: /Customize/i }).click();
      await page.waitForTimeout(250);

      const desktopBudget = await page.evaluate(() => {
        const header = document.querySelector('header');
        const scrollBody = document.querySelector('[data-testid="island-expanded-scroll-body"]');
        const undoPill = document.querySelector('[data-testid="docked-undo-pill"]');
        scrollBody.scrollTop = scrollBody.scrollHeight;
        return {
          headerBottom: header.getBoundingClientRect().bottom,
          undoBottom: undoPill.getBoundingClientRect().bottom,
          viewportHeight: window.innerHeight,
          canScrollOrFits: scrollBody.scrollHeight <= scrollBody.clientHeight || scrollBody.scrollTop > 0,
          horizontalOverflow: document.documentElement.scrollWidth > window.innerWidth,
        };
      });
      assert.ok(
        desktopBudget.undoBottom <= desktopBudget.viewportHeight + 1,
        `Desktop Undo pill bottom (${desktopBudget.undoBottom}) should stay within viewport (${desktopBudget.viewportHeight})`
      );
      assert.equal(desktopBudget.canScrollOrFits, true, 'Desktop expanded drawer must be scrollable or fit cleanly');
      assert.equal(desktopBudget.horizontalOverflow, false, 'No horizontal overflow on desktop with all layers active');

      await context.close();
    }

    // 2. Mobile 390x844 (Light mode): transfer + wrapped standard toast + Undo pill + expanded drawer scrollability
    {
      const context = await browser.newContext({
        viewport: { width: 390, height: 844 },
        serviceWorkers: 'block',
      });
      const page = await context.newPage();
      await page.goto(`${baseUrl}/stacked-toast-harness?theme=light&transfer=1`, {
        waitUntil: 'domcontentloaded',
      });
      await page.waitForSelector('[data-testid="island-transfer-row"]');

      const expandBtn = page.locator('button[aria-expanded]').first();
      await expandBtn.click();
      await page.waitForSelector('[data-testid="island-expanded-scroll-body"]');

      await page.evaluate(() => {
        window.__harness.showStandardToast(
          'Use Download on HTTP or open HTTPS to copy images',
          'warning',
          15000
        );
        window.__harness.showUndoToast('Removed iPad Air from room directory');
      });
      await page.waitForSelector('[data-testid="island-toast-row"]');
      await page.waitForSelector('[data-testid="docked-undo-pill"]');
      await page.waitForTimeout(250);

      if (captureScreenshots) {
        await page.screenshot({ path: '/tmp/dynamic-island-stacked-mobile-light.png' });
      }

      const mobileBudget = await page.evaluate(() => {
        const scrollBody = document.querySelector('[data-testid="island-expanded-scroll-body"]');
        const undoPill = document.querySelector('[data-testid="docked-undo-pill"]');
        const toastRow = document.querySelector('[data-testid="island-toast-row"]');
        const dismissBtn = document.querySelector('[data-testid="island-toast-dismiss"]');
        scrollBody.scrollTop = scrollBody.scrollHeight;
        return {
          undoBottom: undoPill.getBoundingClientRect().bottom,
          viewportHeight: window.innerHeight,
          toastWidth: toastRow.getBoundingClientRect().width,
          dismissRect: dismissBtn.getBoundingClientRect(),
          canScrollOrFits: scrollBody.scrollHeight <= scrollBody.clientHeight || scrollBody.scrollTop > 0,
          horizontalOverflow: document.documentElement.scrollWidth > window.innerWidth,
        };
      });
      assert.ok(
        mobileBudget.undoBottom <= mobileBudget.viewportHeight + 1,
        `Mobile Undo pill bottom (${mobileBudget.undoBottom}) should stay within viewport (${mobileBudget.viewportHeight})`
      );
      assert.ok(mobileBudget.dismissRect.width >= 24 && mobileBudget.dismissRect.height >= 24, 'Dismiss button must meet 24x24 minimum target size');
      assert.equal(mobileBudget.canScrollOrFits, true, 'Mobile expanded drawer must remain scrollable');
      assert.equal(mobileBudget.horizontalOverflow, false, 'No horizontal overflow on 390px mobile viewport');

      await context.close();
    }

    console.log('dynamicIslandStackedToast.test.mjs: all assertions passed');
  } finally {
    await browser.close();
    await viteServer.close();
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
