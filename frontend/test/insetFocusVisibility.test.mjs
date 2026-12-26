import assert from 'node:assert/strict';
import fs from 'node:fs';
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
    <title>AirBridge Inset Focus Visibility Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@inset-focus-visibility-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React, { useState, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { I18nProvider } from '/src/i18n/index.ts';
import { TransferManagerProvider } from '/src/contexts/TransferManagerContext.tsx';
import { Header } from '/src/components/Header.tsx';
import { FileTransfer } from '/src/components/FileTransfer.tsx';
import { PeerChat } from '/src/components/PeerChat.tsx';
import { ROOM_BROADCAST_CHANNEL } from '/src/utils/chatChannels.ts';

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
  {
    id: 'dev-host',
    name: 'MacBook Pro',
    os: 'macOS',
    connectedAt: Date.now() - 120000,
    battery: { level: 92, charging: true },
  },
  {
    id: 'peer-1',
    name: 'Pixel 8',
    os: 'Android',
    connectedAt: Date.now() - 90000,
  },
];

const MOCK_ROOM_SETTINGS = {
  roomName: 'AirBridge Room',
  maxParticipants: 0,
  allowUploads: true,
  allowChat: true,
  allowClipboard: true,
  collisionPolicy: 'auto_suffix',
};

const SAMPLE_PNG_DATA_URI =
  'data:image/svg+xml;utf8,' +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180">' +
      '<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">' +
      '<stop offset="0%" stop-color="#0f172a"/><stop offset="50%" stop-color="#e2e8f0"/><stop offset="100%" stop-color="#1e293b"/>' +
      '</linearGradient></defs>' +
      '<rect width="320" height="180" fill="url(#g)"/>' +
      '<text x="160" y="96" text-anchor="middle" font-family="sans-serif" font-size="18" fill="#0f172a">Sample Photo</text>' +
      '</svg>'
  );

const CHAT_MESSAGES = [
  {
    id: 'msg-img-1',
    from: 'Pixel 8',
    fromId: 'peer-1',
    text: 'Here is the whiteboard snapshot',
    timestamp: Date.now() - 15000,
    attachments: [
      {
        name: 'whiteboard-photo.png',
        relativePath: 'whiteboard-photo.png',
        size: 184320,
        mimetype: 'image/png',
        uploadedAt: Date.now() - 15000,
      },
    ],
  },
];

const VAULT_FILES = [
  {
    name: 'design-notes.pdf',
    size: 42000,
    mtime: Date.now() - 60000,
    path: '/uploads/design-notes.pdf',
    isDirectory: false,
  },
];

function InsetFocusHarness() {
  const params = new URLSearchParams(window.location.search);
  const mode = params.get('mode') || 'customize';
  const theme = params.get('theme') === 'dark' ? 'dark' : 'light';
  const [roomSettings, setRoomSettings] = useState(MOCK_ROOM_SETTINGS);
  const [uiPrefs, setUiPrefs] = useState({
    accentColor: 'blue',
    confettiEnabled: false,
    soundEnabled: false,
    compactStage: false,
    language: 'en',
    desktopNotificationsEnabled: false,
    autoClearCompletedTransfers: false,
  });

  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
  }, [theme]);

  if (mode === 'customize') {
    return React.createElement(
      'div',
      {
        className: 'min-h-screen pt-24 px-6',
        style: { background: 'var(--surface)', color: 'var(--text-primary)' },
      },
      React.createElement(Header, {
        isConnected: true,
        connectionState: 'connected',
        devices: MOCK_DEVICES,
        myDeviceId: 'dev-host',
        serverInfo: MOCK_SERVER_INFO,
        deviceName: 'MacBook Pro',
        roomSettings,
        uiPrefs,
        onUpdateUiPrefs: (patch) => setUiPrefs((prev) => ({ ...prev, ...patch })),
        onUpdateRoomSettings: async (patch) => {
          setRoomSettings((prev) => ({ ...prev, ...patch }));
          return true;
        },
        theme,
        activeTab: 'files',
        onTabChange: () => {},
        onToggleTheme: () => {},
        onOpenQR: () => {},
        onOpenOnTheGo: () => {},
        onUpdateName: () => {},
        onOpenCommandPalette: () => {},
      })
    );
  }

  if (mode === 'vault') {
    return React.createElement(
      'main',
      {
        className: 'min-h-screen p-8 max-w-4xl mx-auto',
        style: { background: 'var(--surface)', color: 'var(--text-primary)' },
      },
      React.createElement(FileTransfer, {
        isMac: true,
        isWindows: false,
        serverInfo: MOCK_SERVER_INFO,
        files: VAULT_FILES,
        vaultStatus: 'ready',
        vaultError: null,
        isRefreshingVault: false,
        onOptimisticRemove: () => {},
        onRefreshFiles: () => {},
        autoReceiveDrops: false,
        onToggleAutoReceiveDrops: () => {},
        mobileTurboParallel: false,
        onToggleMobileTurboParallel: () => {},
        showToast: () => {},
        roomSettings,
        onUpdateRoomSettings: async (patch) => {
          setRoomSettings((prev) => ({ ...prev, ...patch }));
          return true;
        },
      })
    );
  }

  return React.createElement(
    'main',
    {
      className: 'min-h-screen p-8 max-w-3xl mx-auto',
      style: { background: 'var(--surface)', color: 'var(--text-primary)' },
    },
    React.createElement(PeerChat, {
      chatMessages: CHAT_MESSAGES,
      pendingOutbox: [],
      devices: MOCK_DEVICES,
      roomDirectory: [],
      myDeviceId: 'dev-host',
      deviceName: 'MacBook Pro',
      isHost: true,
      isMac: true,
      serverInfo: MOCK_SERVER_INFO,
      activeChannelId: ROOM_BROADCAST_CHANNEL,
      onSelectChannel: () => {},
      onSendMessage: () => true,
      onRingDevice: () => {},
      showToast: () => {},
      chatBubbleStyle: 'modern',
      chatDensity: 'comfortable',
    })
  );
}

window.__SAMPLE_PNG_DATA_URI = SAMPLE_PNG_DATA_URI;

function App() {
  return React.createElement(
    I18nProvider,
    null,
    React.createElement(
      TransferManagerProvider,
      null,
      React.createElement(InsetFocusHarness)
    )
  );
}

createRoot(document.getElementById('root')).render(
  React.createElement(LazyMotion, { features: domAnimation, strict: true }, React.createElement(App))
);
`;

function resolveChromiumExecutable() {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
    return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  }
  try {
    const bundled = chromium.executablePath();
    if (bundled && fs.existsSync(bundled)) {
      return bundled;
    }
  } catch {
    // Fall through to system browsers
  }
  const fallbacks = ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
  for (const candidate of fallbacks) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

async function maybeScreenshot(page, filename) {
  const dir = process.env.A11Y_SCREENSHOT_DIR;
  if (!dir) return;
  fs.mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: path.join(dir, filename) });
}

/**
 * Press Tab until the target locator becomes document.activeElement,
 * triggering real keyboard :focus-visible state.
 */
async function tabToElement(page, locator, maxTabs = 60) {
  const handle = await locator.elementHandle();
  assert.ok(handle, 'Expected target element handle to exist before tabbing');

  for (let step = 0; step < maxTabs; step += 1) {
    const isFocused = await page.evaluate(
      (target) => document.activeElement === target,
      handle
    );
    if (isFocused) {
      return;
    }
    await page.keyboard.press('Tab');
  }

  const activeDesc = await page.evaluate(() => {
    const el = document.activeElement;
    if (!el) return 'null';
    return `${el.tagName.toLowerCase()}[aria-label="${el.getAttribute('aria-label') || ''}"][data-testid="${el.getAttribute('data-testid') || ''}"]`;
  });
  assert.fail(
    `Failed to reach target element via Tab within ${maxTabs} steps (activeElement=${activeDesc})`
  );
}

/**
 * Verifies that the currently focused element displays a complete, unclipped
 * inset two-color focus indicator (WCAG 2.2 SC 2.4.7 / C40 / G195).
 */
async function assertInsetFocusVisible(page, locator, label) {
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  );
  const info = await locator.evaluate((el) => {
    const style = window.getComputedStyle(el);
    const rect = el.getBoundingClientRect();

    // Check every clipping ancestor so the inset ring inside el's rect is fully visible
    let clippedBy = null;
    let ancestor = el.parentElement;
    while (ancestor && ancestor !== document.documentElement) {
      const aStyle = window.getComputedStyle(ancestor);
      const clipsX = aStyle.overflowX === 'hidden' || aStyle.overflowX === 'clip';
      const clipsY = aStyle.overflowY === 'hidden' || aStyle.overflowY === 'clip';
      if (clipsX || clipsY) {
        const aRect = ancestor.getBoundingClientRect();
        const tolerance = 1.5;
        if (
          rect.top < aRect.top - tolerance ||
          rect.left < aRect.left - tolerance ||
          rect.right > aRect.right + tolerance ||
          rect.bottom > aRect.bottom + tolerance
        ) {
          clippedBy = {
            tag: ancestor.tagName.toLowerCase(),
            className: ancestor.className,
            elRect: { top: rect.top, left: rect.left, right: rect.right, bottom: rect.bottom },
            ancestorRect: {
              top: aRect.top,
              left: aRect.left,
              right: aRect.right,
              bottom: aRect.bottom,
            },
          };
          break;
        }
      }
      ancestor = ancestor.parentElement;
    }

    return {
      isActive: document.activeElement === el,
      matchesFocusVisible: el.matches(':focus-visible'),
      hasInsetClass: el.classList.contains('ab-focus-inset'),
      outlineStyle: style.outlineStyle,
      outlineWidth: parseFloat(style.outlineWidth),
      outlineOffset: parseFloat(style.outlineOffset),
      outlineColor: style.outlineColor,
      boxShadow: style.boxShadow,
      clippedBy,
    };
  });

  assert.equal(info.isActive, true, `${label}: element must be document.activeElement`);
  assert.equal(info.matchesFocusVisible, true, `${label}: element must match :focus-visible`);
  assert.equal(info.hasInsetClass, true, `${label}: element must have .ab-focus-inset class`);
  assert.notEqual(
    info.outlineStyle,
    'none',
    `${label}: outlineStyle must not be "none" (got ${info.outlineStyle})`
  );
  assert.ok(
    info.outlineWidth >= 2,
    `${label}: outlineWidth must be >= 2px (got ${info.outlineWidth}px)`
  );
  assert.ok(
    info.outlineOffset <= -2,
    `${label}: outlineOffset must be <= -2px so outline is inset (got ${info.outlineOffset}px; info=${JSON.stringify(info)})`
  );
  assert.match(
    info.boxShadow,
    /inset/i,
    `${label}: boxShadow must include an inset ring for two-color contrast (got "${info.boxShadow}")`
  );
  assert.equal(
    info.clippedBy,
    null,
    `${label}: focused control rect must not be clipped by overflow-hidden ancestor (${JSON.stringify(info.clippedBy)})`
  );
}

async function testCustomizeStudioControls(browser, baseUrl, theme) {
  console.log(`  [${theme}] Customization Studio: search input + SwitchRow...`);
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    reducedMotion: 'reduce',
    locale: 'en-US',
  });
  try {
    const page = await context.newPage();
    await page.addInitScript(() => {
      localStorage.removeItem('airbridge_ui_prefs');
    });
    await page.goto(`${baseUrl}/?mode=customize&theme=${theme}`, { waitUntil: 'networkidle' });

    // Open Dynamic Island menu -> Customize tab
    const islandToggle = page.locator('header button[aria-expanded]').first();
    await islandToggle.waitFor({ state: 'visible' });
    await islandToggle.click();

    const customizeTab = page.getByRole('tab', { name: 'Customize' });
    await customizeTab.waitFor({ state: 'visible' });
    await customizeTab.click();

    // 1. Search input
    const searchInput = page.getByRole('textbox', { name: /find a setting/i });
    await searchInput.waitFor({ state: 'visible' });
    await tabToElement(page, searchInput, 40);
    await assertInsetFocusVisible(page, searchInput, `Customize search input (${theme})`);
    await maybeScreenshot(page, `customize-search-${theme}.png`);

    // 2. SwitchRow inside overflow-hidden card (switch to Behavior tab where SwitchRows live)
    const behaviorTab = page.getByRole('tab', { name: /behavior/i });
    if ((await behaviorTab.count()) > 0) {
      await behaviorTab.first().click();
    }

    const firstSwitchRow = page.locator('button[role="switch"]').first();
    await firstSwitchRow.waitFor({ state: 'visible' });
    await tabToElement(page, firstSwitchRow, 40);
    await assertInsetFocusVisible(page, firstSwitchRow, `Customize SwitchRow (${theme})`);
    await maybeScreenshot(page, `customize-switchrow-${theme}.png`);
  } finally {
    await context.close();
  }
}

async function testSharedVaultCollisionSelect(browser, baseUrl, theme) {
  console.log(`  [${theme}] Shared Vault: collision policy <select>...`);
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    reducedMotion: 'reduce',
    locale: 'en-US',
  });
  try {
    const page = await context.newPage();
    page.on('pageerror', (err) => console.error('[vault pageerror]', err));
    await page.route('**/api/share-links**', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ links: [] }) })
    );
    await page.route('**/api/**', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: '{}' })
    );
    await page.goto(`${baseUrl}/?mode=vault&theme=${theme}`, { waitUntil: 'networkidle' });

    const moreOptionsBtn = page.getByRole('button', { name: /more.*options|options/i }).first();
    await moreOptionsBtn.waitFor({ state: 'visible', timeout: 10000 });
    await moreOptionsBtn.click();

    const collisionSelect = page.locator('[data-testid="collision-policy-select"]');
    await collisionSelect.waitFor({ state: 'visible' });

    // Start keyboard focus on the menu trigger and Tab to the <select>
    await moreOptionsBtn.focus();
    await tabToElement(page, collisionSelect, 20);
    await assertInsetFocusVisible(page, collisionSelect, `Shared Vault collision <select> (${theme})`);
    await maybeScreenshot(page, `vault-collision-select-${theme}.png`);
  } finally {
    await context.close();
  }
}

async function testPeerChatImagePreviewButton(browser, baseUrl, theme) {
  console.log(`  [${theme}] Peer Chat: image attachment preview <button>...`);
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    reducedMotion: 'reduce',
    locale: 'en-US',
  });
  try {
    const page = await context.newPage();
    const svgImage =
      '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180">' +
      '<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">' +
      '<stop offset="0%" stop-color="#0f172a"/><stop offset="50%" stop-color="#e2e8f0"/><stop offset="100%" stop-color="#1e293b"/>' +
      '</linearGradient></defs>' +
      '<rect width="320" height="180" fill="url(#g)"/>' +
      '<text x="160" y="96" text-anchor="middle" font-family="sans-serif" font-size="18" fill="#0f172a">Whiteboard Photo</text>' +
      '</svg>';

    await page.route('**/api/thumbnails/**', (route) =>
      route.fulfill({ status: 200, contentType: 'image/svg+xml', body: svgImage })
    );
    await page.route('**/api/files-raw/**', (route) =>
      route.fulfill({ status: 200, contentType: 'image/svg+xml', body: svgImage })
    );
    await page.route('**/api/files/**', (route) =>
      route.fulfill({ status: 200, contentType: 'image/svg+xml', body: svgImage })
    );

    await page.goto(`${baseUrl}/?mode=chat&theme=${theme}`, { waitUntil: 'networkidle' });

    const previewBtn = page.locator('button[aria-label*="whiteboard-photo.png"]').first();
    await previewBtn.waitFor({ state: 'visible' });
    await tabToElement(page, previewBtn, 40);
    await assertInsetFocusVisible(page, previewBtn, `Peer Chat image preview button (${theme})`);
    await maybeScreenshot(page, `peerchat-image-preview-${theme}.png`);
  } finally {
    await context.close();
  }
}

async function main() {
  const server = await createServer({
    root: frontendRoot,
    configFile: path.join(frontendRoot, 'vite.config.ts'),
    logLevel: 'error',
    server: {
      host: '127.0.0.1',
      port: 0,
      strictPort: false,
    },
    plugins: [
      {
        name: 'inset-focus-visibility-harness',
        configureServer(devServer) {
          devServer.middlewares.use(async (req, res, next) => {
            const urlPath = (req.url || '/').split('?')[0];
            if (urlPath === '/' || urlPath === '/index.html') {
              try {
                const html = await devServer.transformIndexHtml(req.url || '/', HARNESS_HTML);
                res.statusCode = 200;
                res.setHeader('Content-Type', 'text/html');
                res.end(html);
                return;
              } catch (err) {
                next(err);
                return;
              }
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/@inset-focus-visibility-harness') {
            return '\0inset-focus-visibility-harness';
          }
          return null;
        },
        load(id) {
          if (id === '\0inset-focus-visibility-harness') {
            return HARNESS_ENTRY;
          }
          return null;
        },
      },
    ],
  });

  await server.listen();
  const address = server.httpServer?.address();
  const port = typeof address === 'object' && address ? address.port : 5173;
  const baseUrl = `http://127.0.0.1:${port}`;

  const executablePath = resolveChromiumExecutable();
  const browser = await chromium.launch({
    headless: true,
    executablePath,
    args: ['--no-sandbox', '--disable-gpu'],
  });

  try {
    console.log('Testing inset keyboard focus visibility across light and dark themes...');
    for (const theme of ['light', 'dark']) {
      await testCustomizeStudioControls(browser, baseUrl, theme);
      await testSharedVaultCollisionSelect(browser, baseUrl, theme);
      await testPeerChatImagePreviewButton(browser, baseUrl, theme);
    }
  } finally {
    await browser.close();
    await server.close();
  }

  console.log('\nAll inset focus visibility keyboard tests passed.');
}

main().catch((err) => {
  console.error('Inset focus visibility test failed:', err);
  process.exit(1);
});
