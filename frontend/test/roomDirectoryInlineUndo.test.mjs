import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from 'playwright';
import AxeBuilder from '@axe-core/playwright';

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
    <title>AirBridge Room Directory Inline Undo Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@room-directory-inline-undo-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { Header } from '/src/components/Header.tsx';
import { RoomDirectoryCard } from '/src/components/RoomDirectoryCard.tsx';
import { LiveAnnouncerProvider } from '/src/components/LiveAnnouncer.tsx';
import { loadLocaleCatalog } from '/src/i18n/locale.ts';
import { I18nProvider } from '/src/i18n/index.ts';

const MOCK_DEVICES = [
  { id: 'dev-host', name: 'Host Mac', os: 'macOS', isOnline: true },
  { id: 'dev-mbp', name: 'Studio MacBook Pro', os: 'macOS', isOnline: true },
  { id: 'dev-pixel', name: 'Pixel 9 Pro', os: 'Android', isOnline: true },
];

const INITIAL_ENTRIES = [
  {
    deviceId: 'dev-mbp',
    roomAlias: 'Studio MacBook Pro',
    isPinned: false,
    lastKnownName: 'MacBook Pro',
    os: 'macOS',
    lastSeenAt: Date.now() - 5000,
    isOnline: true,
    battery: { level: 92, charging: true },
  },
  {
    deviceId: 'dev-pixel',
    roomAlias: null,
    isPinned: false,
    lastKnownName: 'Pixel 9 Pro',
    os: 'Android',
    lastSeenAt: Date.now() - 12000,
    isOnline: true,
    battery: { level: 78, charging: false },
  },
  {
    deviceId: 'dev-ipad',
    roomAlias: null,
    isPinned: false,
    lastKnownName: 'iPad Air',
    os: 'iPadOS',
    lastSeenAt: Date.now() - 180000,
    isOnline: false,
    battery: null,
  },
];

const INITIAL_PREFS = {
  'dev-mbp': {
    deviceId: 'dev-mbp',
    isFavorite: true,
    nickname: null,
    lastKnownName: 'MacBook Pro',
    lastKnownOs: 'macOS',
    pinnedAt: Date.now() - 100000,
    lastSeenAt: Date.now() - 5000,
  },
  'dev-local-fav': {
    deviceId: 'dev-local-fav',
    isFavorite: true,
    nickname: null,
    lastKnownName: 'Studio iPad Mini',
    lastKnownOs: 'iPadOS',
    pinnedAt: Date.now() - 500000,
    lastSeenAt: Date.now() - 360000,
  },
};

const ACTIVE_UPLOAD = {
  fileName: 'design-handoff.zip',
  progress: 64,
  speedMBs: 42.8,
  kind: 'upload',
};

function HarnessApp() {
  const params = new URLSearchParams(window.location.search);
  const mode = params.get('mode') || 'full';
  const theme = params.get('theme') === 'dark' ? 'dark' : 'light';

  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
  }, [theme]);

  const [entries, setEntries] = useState(() =>
    mode === 'single'
      ? [INITIAL_ENTRIES[2]]
      : mode === 'single-favorite'
        ? []
        : INITIAL_ENTRIES
  );
  const [pendingRemovals, setPendingRemovals] = useState([]);
  const [peerPreferences, setPeerPreferences] = useState(() =>
    mode === 'single'
      ? {}
      : mode === 'single-favorite'
        ? { 'dev-local-fav': INITIAL_PREFS['dev-local-fav'] }
        : INITIAL_PREFS
  );
  const [activeToast, setActiveToast] = useState(null);
  const [isTransferring, setIsTransferring] = useState(mode === 'full');
  const [hasPendingFavoriteUndo, setHasPendingFavoriteUndo] = useState(false);

  const showToast = (message, type = 'info') => {
    setActiveToast({ id: Date.now(), message, type });
  };

  window.__triggerInfoToast = (msg) => showToast(msg, 'info');
  window.__setTransferring = (next) => setIsTransferring(Boolean(next));
  window.__getHasPendingFavoriteUndo = () => hasPendingFavoriteUndo;

  const shouldRenderCard =
    entries.length > 0 ||
    pendingRemovals.length > 0 ||
    hasPendingFavoriteUndo ||
    Object.values(peerPreferences).some((p) => p.isFavorite);

  return React.createElement(
    I18nProvider,
    null,
    React.createElement(
      LiveAnnouncerProvider,
      null,
      React.createElement(
        'div',
        {
          className: 'min-h-screen',
          style: { background: 'var(--surface-alt)', color: 'var(--text-primary)' },
        },
        React.createElement(Header, {
          isConnected: true,
          devices: MOCK_DEVICES,
          myDeviceId: 'dev-host',
          deviceName: 'Host Mac',
          serverInfo: { isHost: true, platform: 'darwin', hostname: 'Host Mac' },
          officeSecurityEnabled: false,
          officePin: null,
          roomSettings: {
            roomName: 'AirBridge Room',
            memberLimit: 5,
            allowUploads: true,
            allowClipboard: true,
            allowChat: true,
          },
          uiPrefs: {
            accentColor: 'blue',
            confettiEnabled: false,
            soundEnabled: false,
            compactStage: false,
            language: 'en',
            desktopNotificationsEnabled: false,
            autoClearCompletedTransfers: false,
          },
          onUpdateUiPrefs: () => {},
          onUpdateRoomSettings: async () => true,
          theme,
          activeTab: 'files',
          onTabChange: () => {},
          activeToast,
          isTransferring,
          transferProgress: isTransferring ? ACTIVE_UPLOAD.progress : 0,
          transferFileName: isTransferring ? ACTIVE_UPLOAD.fileName : '',
          transferSpeedMBs: isTransferring ? ACTIVE_UPLOAD.speedMBs : 0,
          onToggleTheme: () => {},
          onOpenQR: () => {},
          onUpdateName: () => {},
          onRingPhone: () => {},
          onPingMac: () => {},
        }),
        React.createElement(
          'main',
          {
            className: 'max-w-3xl mx-auto px-6 pb-16 space-y-6',
            style: { paddingTop: '112px' },
          },
          React.createElement('h1', { className: 'sr-only' }, 'Room Directory Inline Undo Harness'),
          shouldRenderCard
            ? React.createElement(RoomDirectoryCard, {
                entries,
                isHost: true,
                myDeviceId: 'dev-host',
                isConnected: true,
                pendingRemovals,
                peerPreferences,
                onRemoveEntry: async (deviceId) => {
                  const target = entries.find((item) => item.deviceId === deviceId);
                  if (target) {
                    setEntries((prev) => prev.filter((item) => item.deviceId !== deviceId));
                    setPendingRemovals((prev) => [...prev, target]);
                  }
                  return true;
                },
                onUndoRemoveEntry: (deviceId) => {
                  const target = pendingRemovals.find((item) => item.deviceId === deviceId);
                  if (!target) return false;
                  setPendingRemovals((prev) => prev.filter((item) => item.deviceId !== deviceId));
                  setEntries((prev) => [...prev, target]);
                  return true;
                },
                onUndoAllRemovedEntries: () => {
                  const count = pendingRemovals.length;
                  if (count === 0) return 0;
                  setEntries((prev) => [...prev, ...pendingRemovals]);
                  setPendingRemovals([]);
                  return count;
                },
                onPendingFavoriteUndoChange: setHasPendingFavoriteUndo,
                onToggleFavoritePeer: async (peer) => {
                  setPeerPreferences((prev) => {
                    const existing = prev[peer.deviceId];
                    if (existing?.isFavorite) {
                      const next = { ...prev };
                      delete next[peer.deviceId];
                      return next;
                    }
                    return {
                      ...prev,
                      [peer.deviceId]: {
                        deviceId: peer.deviceId,
                        isFavorite: true,
                        nickname: existing?.nickname ?? null,
                        lastKnownName: peer.name,
                        lastKnownOs: peer.os,
                        lastSeenAt: peer.lastSeenAt,
                      },
                    };
                  });
                  return false;
                },
                onRestorePeerPreference: async (snapshot) => {
                  setPeerPreferences((prev) => ({ ...prev, [snapshot.deviceId]: snapshot }));
                },
                showToast,
              })
            : React.createElement(
                'div',
                { 'data-testid': 'directory-unmounted' },
                'Directory unmounted'
              )
        )
      )
    )
  );
}

loadLocaleCatalog('en').then(() => {
  createRoot(document.getElementById('root')).render(
    React.createElement(LazyMotion, { features: domAnimation, strict: true }, React.createElement(HarnessApp))
  );
});
`;

async function run() {
  const server = await createServer({
    root: frontendRoot,
    logLevel: 'silent',
    server: { port: 0, host: '127.0.0.1' },
    plugins: [
      {
        name: 'room-directory-inline-undo-harness',
        configureServer(viteServer) {
          viteServer.middlewares.use(async (req, res, next) => {
            const urlPath = req.url ? req.url.split('?')[0] : '';
            if (urlPath === '/inline-undo-harness') {
              const transformed = await viteServer.transformIndexHtml(req.url, HARNESS_HTML);
              res.setHeader('Content-Type', 'text/html');
              res.end(transformed);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/@room-directory-inline-undo-harness') {
            return '\0room-directory-inline-undo-harness';
          }
          return null;
        },
        load(id) {
          if (id === '\0room-directory-inline-undo-harness') return HARNESS_ENTRY;
          return null;
        },
      },
    ],
  });

  await server.listen();
  const address = server.httpServer.address();
  const baseUrl = `http://127.0.0.1:${address.port}/inline-undo-harness`;

  const browser = await chromium.launch({
    headless: true,
    executablePath: resolveChromiumExecutable(),
    args: ['--no-sandbox', '--disable-gpu'],
  });

  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    reducedMotion: 'reduce',
  });
  const page = await context.newPage();

  try {
    // 1. Active upload in Dynamic Island + remove device -> inline banner stays visible while upload runs
    console.log('1. Verifying inline undo banner during active upload, expanded header, and info toast...');
    await page.goto(`${baseUrl}?mode=full&theme=light`, { waitUntil: 'networkidle' });
    await page.getByText('design-handoff.zip').waitFor({ state: 'visible' });

    await page.getByRole('button', { name: 'More options for iPad Air' }).click();
    await page.getByRole('menuitem', { name: 'Remove from room' }).click();

    const banner = page.locator('[data-testid="room-directory-undo-banner"]');
    await banner.waitFor({ state: 'visible' });
    assert.match((await banner.textContent()) || '', /Removed iPad Air from room directory/);

    // Upload strip remains visible and undisturbed in Dynamic Island
    await page.getByText('design-handoff.zip').waitFor({ state: 'visible' });

    if (captureScreenshots) {
      await page.waitForTimeout(200);
      await page.screenshot({ path: '/tmp/verify-room-directory-inline-undo-light.png' });
    }

    // Run axe accessibility audit on light mode with inline banner visible
    const lightAxe = await new AxeBuilder({ page }).analyze();
    assert.deepEqual(
      lightAxe.violations,
      [],
      `Expected 0 axe violations in light mode, got: ${JSON.stringify(lightAxe.violations, null, 2)}`
    );

    // Expanding Dynamic Island and firing an info toast must NOT hide or interrupt the inline Undo banner
    await page.evaluate(() => {
      window.__setTransferring(false);
      window.__triggerInfoToast('Clipboard synced from Studio MacBook Pro');
    });
    await page.waitForTimeout(150);
    assert.equal(await banner.isVisible(), true, 'Inline undo banner must stay visible when info toast arrives');

    const expandBtn = page.locator('header button[aria-expanded]').first();
    if ((await expandBtn.count()) > 0) {
      await expandBtn.click();
      await page.waitForTimeout(150);
      assert.equal(await banner.isVisible(), true, 'Inline undo banner must stay visible when header expands');
      await expandBtn.click();
    }

    // Clicking Undo restores iPad Air
    await banner.getByRole('button', { name: 'Undo', exact: true }).click();
    await page.getByText('iPad Air', { exact: true }).waitFor({ state: 'visible' });
    assert.equal(await banner.count(), 0, 'Inline undo banner must clear after Undo');
    console.log('  [PASS] Inline undo banner stays visible during uploads, expanded header, and info toasts');

    // 2. Dark mode + multiple rapid removals (server + offline favorite) + Undo all
    console.log('2. Verifying dark mode, offline local favorite undo, and multiple rapid removals + Undo all...');
    await page.goto(`${baseUrl}?mode=full&theme=dark`, { waitUntil: 'networkidle' });

    // Remove server-backed iPad Air
    await page.getByRole('button', { name: 'More options for iPad Air' }).click();
    await page.getByRole('menuitem', { name: 'Remove from room' }).click();
    await banner.waitFor({ state: 'visible' });

    if (captureScreenshots) {
      await page.waitForTimeout(200);
      await page.screenshot({ path: '/tmp/verify-room-directory-inline-undo-dark.png' });
    }

    // Run axe accessibility audit on dark mode with inline banner visible
    const darkAxe = await new AxeBuilder({ page }).analyze();
    assert.deepEqual(
      darkAxe.violations,
      [],
      `Expected 0 axe violations in dark mode, got: ${JSON.stringify(darkAxe.violations, null, 2)}`
    );

    // Rapidly unfavorite offline local-only peer (Studio iPad Mini)
    await page.getByRole('button', { name: 'Remove Studio iPad Mini from favorites' }).click();
    assert.equal(
      await page.getByRole('button', { name: 'Remove Studio iPad Mini from favorites' }).count(),
      0
    );
    assert.match((await banner.textContent()) || '', /Removed Studio iPad Mini from saved favorites/);
    await banner.getByRole('button', { name: 'Undo all', exact: true }).waitFor({ state: 'visible' });

    // Clicking Undo all restores BOTH devices
    await banner.getByRole('button', { name: 'Undo all', exact: true }).click();
    await page.getByText('iPad Air', { exact: true }).waitFor({ state: 'visible' });
    await page.getByText('Studio iPad Mini', { exact: true }).waitFor({ state: 'visible' });
    assert.equal(await banner.count(), 0);
    console.log('  [PASS] Dark mode, offline local favorite undo, and Undo all');

    // 3. Removing the last visible device keeps card mounted with inline undo banner and safe focus
    console.log('3. Verifying last-device removal keeps RoomDirectoryCard mounted with safe keyboard focus...');
    await page.goto(`${baseUrl}?mode=single&theme=light`, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'More options for iPad Air' }).click();
    await page.getByRole('menuitem', { name: 'Remove from room' }).click();
    await banner.waitFor({ state: 'visible' });
    assert.equal(await page.locator('[data-testid="directory-unmounted"]').count(), 0);
    await page.waitForTimeout(80);
    const activeAfterLastRemoval = await page.evaluate(() => ({
      tag: document.activeElement?.tagName || null,
      text: (document.activeElement?.textContent || '').trim(),
      isBody: document.activeElement === document.body,
    }));
    assert.equal(activeAfterLastRemoval.isBody, false, 'Focus must not drop to document.body when removing last device');
    assert.equal(activeAfterLastRemoval.text, 'Undo', 'Focus should land on inline Undo button when last device is removed');

    await banner.getByRole('button', { name: 'Undo', exact: true }).click();
    await page.getByText('iPad Air', { exact: true }).waitFor({ state: 'visible' });
    console.log('  [PASS] Last-device removal keeps card visible and moves focus to Undo');

    // 4. Unfavoriting the last local-only offline favorite keeps card mounted until Undo or expiry
    console.log('4. Verifying last local-only offline favorite removal keeps RoomDirectoryCard mounted...');
    await page.goto(`${baseUrl}?mode=single-favorite&theme=light`, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'Remove Studio iPad Mini from favorites' }).click();
    await banner.waitFor({ state: 'visible' });
    assert.equal(await page.locator('[data-testid="directory-unmounted"]').count(), 0);
    assert.match((await banner.textContent()) || '', /Removed Studio iPad Mini from saved favorites/);

    await banner.getByRole('button', { name: 'Undo', exact: true }).click();
    await page.getByText('Studio iPad Mini', { exact: true }).waitFor({ state: 'visible' });
    console.log('  [PASS] Last offline favorite removal keeps card mounted and restores cleanly');

    console.log('\nAll RoomDirectoryCard inline undo banner E2E tests passed.');
  } finally {
    await context.close();
    await browser.close();
    await server.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
