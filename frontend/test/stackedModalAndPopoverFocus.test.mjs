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
    <title>AirBridge Stacked Modal & Popover Focus Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@stacked-modal-popover-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { I18nProvider } from '/src/i18n/index.ts';
import { AccessibleModal } from '/src/components/AccessibleModal.tsx';
import { ShareLinkModal } from '/src/components/ShareLinkModal.tsx';
import { RoomDirectoryCard } from '/src/components/RoomDirectoryCard.tsx';
import { Header } from '/src/components/Header.tsx';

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

const MOCK_ROOM_SETTINGS = {
  roomName: 'AirBridge Room',
  maxParticipants: 0,
  allowUploads: true,
  allowChat: true,
  allowClipboard: true,
};

const MOCK_DEVICES = [
  {
    id: 'dev-host',
    name: 'MacBook Pro',
    os: 'macOS',
    connectedAt: Date.now() - 60000,
    battery: { level: 92, charging: true },
  },
  {
    id: 'dev-pixel',
    name: 'Pixel 9 Pro',
    os: 'Android',
    connectedAt: Date.now() - 30000,
    battery: { level: 76, charging: false },
  },
];

const MOCK_DIRECTORY_ENTRIES = [
  {
    deviceId: 'dev-host',
    roomAlias: null,
    isPinned: false,
    lastKnownName: 'MacBook Pro',
    os: 'macOS',
    lastSeenAt: Date.now(),
    isOnline: true,
    isHost: true,
  },
  {
    deviceId: 'dev-pixel',
    roomAlias: null,
    isPinned: false,
    lastKnownName: 'Pixel 9 Pro',
    os: 'Android',
    lastSeenAt: Date.now(),
    isOnline: true,
    isHost: false,
  },
];

const MOCK_UI_PREFS = {
  accentColor: 'blue',
  confettiEnabled: false,
  soundEnabled: false,
  compactStage: false,
  language: 'en',
  desktopNotificationsEnabled: false,
  autoClearCompletedTransfers: false,
};

function Harness() {
  const [shareOpen, setShareOpen] = useState(false);
  const [fallbackParentOpen, setFallbackParentOpen] = useState(false);
  const [fallbackChildOpen, setFallbackChildOpen] = useState(false);
  const [showFallbackTrigger, setShowFallbackTrigger] = useState(true);
  const [showParentExtraButtons, setShowParentExtraButtons] = useState(true);

  const [peerPrefs, setPeerPrefs] = useState({});
  const [outsideClickCount, setOutsideClickCount] = useState(0);

  window.__removeFallbackTrigger = () => setShowFallbackTrigger(false);
  window.__removeAllParentFocusables = () => {
    setShowFallbackTrigger(false);
    setShowParentExtraButtons(false);
  };
  window.__resetFallbackState = () => {
    setShowFallbackTrigger(true);
    setShowParentExtraButtons(true);
    setFallbackChildOpen(false);
    setFallbackParentOpen(false);
  };

  const handleSetPeerNickname = async (peer, nickname) => {
    setPeerPrefs((prev) => {
      const existing = prev[peer.deviceId] || {
        deviceId: peer.deviceId,
        nickname: null,
        isFavorite: false,
        lastKnownName: peer.name,
        os: peer.os,
        lastSeenAt: peer.lastSeenAt || Date.now(),
      };
      return {
        ...prev,
        [peer.deviceId]: {
          ...existing,
          nickname,
        },
      };
    });
    return nickname;
  };

  const handleToggleFavorite = async (peer) => {
    setPeerPrefs((prev) => {
      const existing = prev[peer.deviceId] || {
        deviceId: peer.deviceId,
        nickname: null,
        isFavorite: false,
        lastKnownName: peer.name,
        os: peer.os,
        lastSeenAt: peer.lastSeenAt || Date.now(),
      };
      return {
        ...prev,
        [peer.deviceId]: {
          ...existing,
          isFavorite: !existing.isFavorite,
        },
      };
    });
    return true;
  };

  return React.createElement(
    'div',
    {
      className: 'min-h-screen pt-24 px-6 pb-16 space-y-6',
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
      uiPrefs: MOCK_UI_PREFS,
      onUpdateUiPrefs: () => {},
      onUpdateRoomSettings: async () => true,
      theme: 'light',
      activeTab: 'files',
      onTabChange: () => {},
      onToggleTheme: () => {},
      onOpenQR: () => {},
      onOpenOnTheGo: () => {},
      onUpdateName: () => {},
      onRingPhone: () => {},
      onPingMac: () => {},
      peerPreferences: peerPrefs,
      onToggleFavoritePeer: handleToggleFavorite,
      onSetPeerNickname: handleSetPeerNickname,
    }),
    React.createElement(
      'main',
      { className: 'max-w-2xl mx-auto space-y-6', style: { paddingTop: '96px' } },
      React.createElement(
        'div',
        { className: 'flex flex-wrap items-center gap-3' },
        React.createElement(
          'button',
          {
            type: 'button',
            'data-testid': 'open-share-modal-btn',
            className: 'ab-btn ab-btn-primary px-3 py-1.5 text-xs',
            onClick: () => setShareOpen(true),
          },
          'Open Share Link Modal'
        ),
        React.createElement(
          'button',
          {
            type: 'button',
            'data-testid': 'open-fallback-parent-btn',
            className: 'ab-btn ab-btn-ghost px-3 py-1.5 text-xs',
            onClick: () => setFallbackParentOpen(true),
          },
          'Open Stacked Fallback Modal'
        ),
        React.createElement(
          'button',
          {
            type: 'button',
            'data-testid': 'outside-action-btn',
            className: 'ab-btn ab-btn-ghost px-3 py-1.5 text-xs',
            onClick: () => setOutsideClickCount((c) => c + 1),
          },
          'Outside Action (' + outsideClickCount + ')'
        )
      ),
      React.createElement(RoomDirectoryCard, {
        entries: MOCK_DIRECTORY_ENTRIES,
        isHost: true,
        myDeviceId: 'dev-host',
        isConnected: true,
        peerPreferences: peerPrefs,
        onToggleFavoritePeer: handleToggleFavorite,
        onSetPeerNickname: handleSetPeerNickname,
      })
    ),
    React.createElement(ShareLinkModal, {
      target: shareOpen
        ? {
            relPath: 'report.pdf',
            name: 'report.pdf',
            size: 102400,
          }
        : null,
      onClose: () => setShareOpen(false),
      serverInfo: MOCK_SERVER_INFO,
      showToast: () => {},
    }),
    React.createElement(
      AccessibleModal,
      {
        isOpen: fallbackParentOpen,
        onClose: () => setFallbackParentOpen(false),
        ariaLabel: 'Parent fallback dialog',
        className: 'max-w-md w-full p-5 space-y-3',
      },
      React.createElement('h2', { className: 'text-sm font-semibold' }, 'Parent Fallback Dialog'),
      showParentExtraButtons &&
        React.createElement(
          'button',
          {
            type: 'button',
            'data-testid': 'parent-first-focusable',
            className: 'ab-btn ab-btn-ghost px-3 py-1.5 text-xs',
            onClick: () => {},
          },
          'Parent First Control'
        ),
      showFallbackTrigger &&
        React.createElement(
          'button',
          {
            type: 'button',
            'data-testid': 'open-nested-fallback-btn',
            className: 'ab-btn ab-btn-primary px-3 py-1.5 text-xs',
            onClick: () => setFallbackChildOpen(true),
          },
          'Open Nested Dialog'
        )
    ),
    React.createElement(
      AccessibleModal,
      {
        isOpen: fallbackChildOpen,
        onClose: () => setFallbackChildOpen(false),
        ariaLabel: 'Nested fallback dialog',
        wrapperClassName: 'fixed inset-0 z-[60] flex items-center justify-center p-4',
        className: 'max-w-sm w-full p-5 space-y-3',
      },
      React.createElement('h3', { className: 'text-sm font-semibold' }, 'Nested Fallback Dialog'),
      React.createElement(
        'button',
        {
          type: 'button',
          'data-testid': 'close-nested-fallback-btn',
          className: 'ab-btn ab-btn-primary px-3 py-1.5 text-xs',
          onClick: () => setFallbackChildOpen(false),
        },
        'Close Nested Dialog'
      )
    )
  );
}

createRoot(document.getElementById('root')).render(
  React.createElement(
    LazyMotion,
    { features: domAnimation, strict: true },
    React.createElement(I18nProvider, null, React.createElement(Harness))
  )
);
`;

const MOCK_SHARE_LINK = {
  id: 'link-test-1',
  mode: 'send',
  sharePath: '/s/test-token-123',
  items: [{ relPath: 'report.pdf', name: 'report.pdf', size: 102400 }],
  expiresIn: '1h',
  expiresAt: Date.now() + 3600_000,
  createdAt: Date.now() - 5000,
  requirePin: false,
  pin: null,
  singleUse: false,
  autoAccept: false,
  downloads: 0,
  pendingRequests: [],
};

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

async function testShareLinkNestedQrZoomFocus(browser, baseUrl) {
  console.log('Testing ShareLinkModal nested QR Zoom focus restoration...');
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    reducedMotion: 'reduce',
    locale: 'en-US',
  });

  try {
    const page = await context.newPage();
    await page.goto(`${baseUrl}/stacked-modal-popover.html`);

    const openShareBtn = page.getByTestId('open-share-modal-btn');
    await openShareBtn.waitFor({ state: 'visible', timeout: 5000 });
    await openShareBtn.click();

    const zoomBtn = page.getByTestId('share-qr-zoom-btn');
    await zoomBtn.waitFor({ state: 'visible', timeout: 5000 });

    // Open nested QR Zoom modal via keyboard from share-qr-zoom-btn
    await zoomBtn.focus();
    await page.keyboard.press('Enter');

    const qrZoomDialog = page.getByRole('dialog', { name: /QR Code/i });
    await qrZoomDialog.waitFor({ state: 'visible', timeout: 5000 });
    await maybeScreenshot(page, 'stacked-qr-zoom-open.png');

    // Verify parent modal portal is inert while nested QR Zoom portal is active
    const nestedInertState = await page.evaluate(() => {
      const portals = Array.from(document.querySelectorAll('[data-accessible-modal-portal]'));
      const openPortals = portals.filter((p) => p.querySelector('[role="dialog"]'));
      return {
        openPortalCount: openPortals.length,
        parentInert: openPortals[0]?.hasAttribute('inert') ?? false,
        childInert: openPortals[1]?.hasAttribute('inert') ?? false,
      };
    });
    assert.equal(nestedInertState.openPortalCount, 2, 'Expected both parent ShareLinkModal and nested QR Zoom modal open');
    assert.equal(nestedInertState.parentInert, true, 'Parent modal portal must be inert while nested modal is open');
    assert.equal(nestedInertState.childInert, false, 'Nested modal portal must not be inert');

    // 1. Close nested QR Zoom modal with Escape -> focus must return to share-qr-zoom-btn inside parent modal
    await page.keyboard.press('Escape');
    await qrZoomDialog.waitFor({ state: 'detached', timeout: 5000 });

    const afterEscape = await page.evaluate(() => {
      const active = document.activeElement;
      const parentDialog = document.querySelector('[role="dialog"][aria-modal="true"]');
      const parentPortal = parentDialog?.closest('[data-accessible-modal-portal]');
      return {
        activeTestId: active?.getAttribute('data-testid') ?? null,
        activeTag: active?.tagName ?? null,
        inParentDialog: Boolean(parentDialog && active && parentDialog.contains(active)),
        parentPortalInert: parentPortal?.hasAttribute('inert') ?? false,
      };
    });
    assert.equal(afterEscape.parentPortalInert, false, 'Parent modal portal must be un-inerted after closing nested modal');
    assert.equal(afterEscape.inParentDialog, true, 'Focus must remain inside parent ShareLinkModal after closing QR Zoom');
    assert.equal(afterEscape.activeTestId, 'share-qr-zoom-btn', 'Escape in QR Zoom must restore focus to share-qr-zoom-btn');
    await maybeScreenshot(page, 'stacked-qr-zoom-focus-restored.png');

    // 2. Open QR Zoom modal again and close via its Close button -> focus must also return to share-qr-zoom-btn
    await zoomBtn.click();
    await qrZoomDialog.waitFor({ state: 'visible', timeout: 5000 });
    await qrZoomDialog.getByRole('button', { name: 'Close' }).click();
    await qrZoomDialog.waitFor({ state: 'detached', timeout: 5000 });

    const afterCloseBtn = await page.evaluate(() => ({
      activeTestId: document.activeElement?.getAttribute('data-testid') ?? null,
      activeTag: document.activeElement?.tagName ?? null,
    }));
    assert.equal(afterCloseBtn.activeTestId, 'share-qr-zoom-btn', 'Close button in QR Zoom must restore focus to share-qr-zoom-btn');

    // 3. Closing the parent ShareLinkModal with Escape still restores focus to the original page trigger
    await page.keyboard.press('Escape');
    await page.waitForFunction(
      () => document.querySelectorAll('[role="dialog"][aria-modal="true"]').length === 0,
      null,
      { timeout: 5000 }
    );
    assert.equal(
      await page.evaluate(() => document.activeElement?.getAttribute('data-testid')),
      'open-share-modal-btn',
      'Closing parent ShareLinkModal must still restore focus to page trigger'
    );

    console.log('  [PASS] ShareLinkModal nested QR Zoom focus restoration');
  } finally {
    await context.close();
  }
}

async function testStackedModalRemovedTriggerFallback(browser, baseUrl) {
  console.log('Testing stacked modal fallback when original trigger is removed...');
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    reducedMotion: 'reduce',
    locale: 'en-US',
  });

  try {
    const page = await context.newPage();
    await page.goto(`${baseUrl}/stacked-modal-popover.html`);

    // Case A: Trigger removed while parent modal still has another focusable button
    await page.getByTestId('open-fallback-parent-btn').click();
    const nestedTrigger = page.getByTestId('open-nested-fallback-btn');
    await nestedTrigger.waitFor({ state: 'visible', timeout: 5000 });
    await nestedTrigger.focus();
    await page.keyboard.press('Enter');

    const nestedDialog = page.getByRole('dialog', { name: 'Nested fallback dialog' });
    await nestedDialog.waitFor({ state: 'visible', timeout: 5000 });

    await page.evaluate(() => window.__removeFallbackTrigger());
    await page.keyboard.press('Escape');
    await nestedDialog.waitFor({ state: 'detached', timeout: 5000 });

    const fallbackToFirst = await page.evaluate(() => {
      const active = document.activeElement;
      const parentDialog = document.querySelector('[role="dialog"][aria-label="Parent fallback dialog"]');
      return {
        activeTestId: active?.getAttribute('data-testid') ?? null,
        activeTag: active?.tagName ?? null,
        inParentDialog: Boolean(parentDialog && active && parentDialog.contains(active)),
      };
    });
    assert.equal(fallbackToFirst.inParentDialog, true, 'Focus must move inside parent dialog when trigger is removed');
    assert.equal(fallbackToFirst.activeTestId, 'parent-first-focusable', 'Focus must land on parent dialog first focusable control');

    // Reset and test Case B: All focusable controls removed from parent modal -> focus lands on parent dialog container
    await page.evaluate(() => window.__resetFallbackState());
    await page.getByTestId('open-fallback-parent-btn').click();
    await nestedTrigger.waitFor({ state: 'visible', timeout: 5000 });
    await nestedTrigger.click();
    await nestedDialog.waitFor({ state: 'visible', timeout: 5000 });

    await page.evaluate(() => window.__removeAllParentFocusables());
    await page.keyboard.press('Escape');
    await nestedDialog.waitFor({ state: 'detached', timeout: 5000 });

    const fallbackToContainer = await page.evaluate(() => {
      const active = document.activeElement;
      const parentDialog = document.querySelector('[role="dialog"][aria-label="Parent fallback dialog"]');
      return {
        isParentContainer: active === parentDialog,
        activeTag: active?.tagName ?? null,
      };
    });
    assert.equal(
      fallbackToContainer.isParentContainer,
      true,
      `Focus must fall back to parent dialog container when no focusables remain (got ${fallbackToContainer.activeTag})`
    );

    console.log('  [PASS] Stacked modal fallback when original trigger is removed');
  } finally {
    await context.close();
  }
}

async function testPeerRenamePopoverInRoomDirectory(browser, baseUrl) {
  console.log('Testing PeerRenamePopover keyboard dismissal and focus in RoomDirectoryCard...');
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    reducedMotion: 'reduce',
    locale: 'en-US',
  });

  try {
    const page = await context.newPage();
    await page.goto(`${baseUrl}/stacked-modal-popover.html`);

    const renameBtn = page.locator('main').getByRole('button', { name: /Rename Pixel 9 Pro/i });
    await renameBtn.waitFor({ state: 'visible', timeout: 5000 });

    // 1. Open via keyboard -> input focused -> Escape from input restores focus to Rename button
    await renameBtn.focus();
    await page.keyboard.press('Enter');
    const popover = page.locator('main [role="region"][aria-label*="Rename"]');
    await popover.waitFor({ state: 'visible', timeout: 5000 });
    assert.equal(await page.evaluate(() => document.activeElement?.tagName), 'INPUT', 'Input must receive initial focus');
    await maybeScreenshot(page, 'room-directory-rename-popover-open.png');

    await page.keyboard.press('Escape');
    await popover.waitFor({ state: 'detached', timeout: 5000 });
    assert.equal(
      await renameBtn.evaluate((el) => document.activeElement === el),
      true,
      'Escape from input must restore focus to Rename button'
    );

    // 2. Escape from Cancel and Save buttons restores focus to Rename button
    for (const btnName of ['Cancel', 'Save']) {
      await renameBtn.click();
      await popover.waitFor({ state: 'visible', timeout: 5000 });
      await popover.getByRole('button', { name: btnName }).focus();
      await page.keyboard.press('Escape');
      await popover.waitFor({ state: 'detached', timeout: 5000 });
      assert.equal(
        await renameBtn.evaluate((el) => document.activeElement === el),
        true,
        `Escape from ${btnName} button must restore focus to Rename button`
      );
    }

    // 3. Activating Cancel button restores focus to Rename button
    await renameBtn.click();
    await popover.waitFor({ state: 'visible', timeout: 5000 });
    await popover.getByRole('button', { name: 'Cancel' }).click();
    await popover.waitFor({ state: 'detached', timeout: 5000 });
    assert.equal(
      await renameBtn.evaluate((el) => document.activeElement === el),
      true,
      'Activating Cancel must restore focus to Rename button'
    );

    // 4. Saving a nickname restores focus to Rename button
    await renameBtn.click();
    await popover.waitFor({ state: 'visible', timeout: 5000 });
    const input = popover.locator('input[type="text"]');
    await input.fill('Work Phone');
    await popover.getByRole('button', { name: 'Save' }).click();
    await popover.waitFor({ state: 'detached', timeout: 5000 });

    const renamedBtn = page.locator('main').getByRole('button', { name: /Rename Work Phone/i });
    assert.equal(
      await renamedBtn.evaluate((el) => document.activeElement === el),
      true,
      'Saving nickname must restore focus to Rename button'
    );

    // 5. Escape from Reset button (now visible because nickname exists) restores focus to Rename button
    await renamedBtn.click();
    await popover.waitFor({ state: 'visible', timeout: 5000 });
    const resetBtn = popover.getByRole('button', { name: /Reset/i });
    await resetBtn.waitFor({ state: 'visible', timeout: 3000 });
    await resetBtn.focus();
    await page.keyboard.press('Escape');
    await popover.waitFor({ state: 'detached', timeout: 5000 });
    assert.equal(
      await renamedBtn.evaluate((el) => document.activeElement === el),
      true,
      'Escape from Reset button must restore focus to Rename button'
    );

    // 6. Activating Reset restores focus to Rename button
    await renamedBtn.click();
    await popover.waitFor({ state: 'visible', timeout: 5000 });
    await popover.getByRole('button', { name: /Reset/i }).click();
    await popover.waitFor({ state: 'detached', timeout: 5000 });
    assert.equal(
      await renameBtn.evaluate((el) => document.activeElement === el),
      true,
      'Activating Reset must restore focus to Rename button'
    );

    // 7. Clicking outside onto another interactive button closes popover WITHOUT stealing focus
    await renameBtn.click();
    await popover.waitFor({ state: 'visible', timeout: 5000 });
    const outsideBtn = page.getByTestId('outside-action-btn');
    await outsideBtn.click();
    await popover.waitFor({ state: 'detached', timeout: 5000 });
    assert.equal(
      await outsideBtn.evaluate((el) => document.activeElement === el),
      true,
      'Clicking outside onto another button must leave focus on that clicked button'
    );

    console.log('  [PASS] PeerRenamePopover keyboard dismissal and focus in RoomDirectoryCard');
  } finally {
    await context.close();
  }
}

async function testPeerRenamePopoverInHeaderDynamicIsland(browser, baseUrl) {
  console.log('Testing PeerRenamePopover inside Header Dynamic Island...');
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    reducedMotion: 'reduce',
    locale: 'en-US',
  });

  try {
    const page = await context.newPage();
    await page.goto(`${baseUrl}/stacked-modal-popover.html`);

    const islandToggle = page.locator('header button[aria-expanded]').first();
    await islandToggle.waitFor({ state: 'visible', timeout: 5000 });
    await islandToggle.click();
    assert.equal(await islandToggle.getAttribute('aria-expanded'), 'true', 'Dynamic Island must expand');

    const headerRenameBtn = page.locator('header').getByRole('button', { name: /Rename Pixel 9 Pro/i });
    await headerRenameBtn.waitFor({ state: 'visible', timeout: 5000 });

    const headerPopover = page.locator('header [role="region"][aria-label*="Rename"]');

    // 1. Open popover -> Escape from input closes ONLY popover, keeps Dynamic Island open, restores focus to Rename button
    await headerRenameBtn.click();
    await headerPopover.waitFor({ state: 'visible', timeout: 5000 });
    await maybeScreenshot(page, 'header-island-rename-popover-open.png');

    await page.keyboard.press('Escape');
    await headerPopover.waitFor({ state: 'detached', timeout: 5000 });
    assert.equal(
      await islandToggle.getAttribute('aria-expanded'),
      'true',
      'Escape inside PeerRenamePopover must NOT close the Dynamic Island panel'
    );
    assert.equal(
      await headerRenameBtn.evaluate((el) => document.activeElement === el),
      true,
      'Escape from input in Header popover must restore focus to Rename button'
    );

    // 2. Escape from Cancel and Save buttons keeps Dynamic Island open and restores focus to Rename button
    for (const btnName of ['Cancel', 'Save']) {
      await headerRenameBtn.click();
      await headerPopover.waitFor({ state: 'visible', timeout: 5000 });
      await headerPopover.getByRole('button', { name: btnName }).focus();
      await page.keyboard.press('Escape');
      await headerPopover.waitFor({ state: 'detached', timeout: 5000 });
      assert.equal(
        await islandToggle.getAttribute('aria-expanded'),
        'true',
        `Escape from ${btnName} inside PeerRenamePopover must NOT close Dynamic Island`
      );
      assert.equal(
        await headerRenameBtn.evaluate((el) => document.activeElement === el),
        true,
        `Escape from ${btnName} in Header popover must restore focus to Rename button`
      );
    }

    // 3. Save nickname -> restores focus to Rename button; then Escape from Reset -> keeps Dynamic Island open & restores focus
    await headerRenameBtn.click();
    await headerPopover.waitFor({ state: 'visible', timeout: 5000 });
    await headerPopover.locator('input[type="text"]').fill('Desk Pixel');
    await headerPopover.getByRole('button', { name: 'Save' }).click();
    await headerPopover.waitFor({ state: 'detached', timeout: 5000 });

    const renamedHeaderBtn = page.locator('header').getByRole('button', { name: /Rename Desk Pixel/i });
    assert.equal(await islandToggle.getAttribute('aria-expanded'), 'true', 'Dynamic Island must remain open after Save');
    assert.equal(
      await renamedHeaderBtn.evaluate((el) => document.activeElement === el),
      true,
      'Save in Header popover must restore focus to Rename button'
    );

    await renamedHeaderBtn.click();
    await headerPopover.waitFor({ state: 'visible', timeout: 5000 });
    await headerPopover.getByRole('button', { name: /Reset/i }).focus();
    await page.keyboard.press('Escape');
    await headerPopover.waitFor({ state: 'detached', timeout: 5000 });
    assert.equal(await islandToggle.getAttribute('aria-expanded'), 'true', 'Escape from Reset must NOT close Dynamic Island');
    assert.equal(
      await renamedHeaderBtn.evaluate((el) => document.activeElement === el),
      true,
      'Escape from Reset in Header popover must restore focus to Rename button'
    );

    // 4. Reset nickname -> restores focus to Rename button
    await renamedHeaderBtn.click();
    await headerPopover.waitFor({ state: 'visible', timeout: 5000 });
    await headerPopover.getByRole('button', { name: /Reset/i }).click();
    await headerPopover.waitFor({ state: 'detached', timeout: 5000 });
    assert.equal(
      await headerRenameBtn.evaluate((el) => document.activeElement === el),
      true,
      'Reset in Header popover must restore focus to Rename button'
    );

    // 5. Clicking outside onto another button inside Header leaves focus on that clicked button
    await headerRenameBtn.click();
    await headerPopover.waitFor({ state: 'visible', timeout: 5000 });
    const favBtn = page.locator('header button[aria-pressed]').first();
    await favBtn.click();
    await headerPopover.waitFor({ state: 'detached', timeout: 5000 });
    assert.equal(
      await favBtn.evaluate((el) => document.activeElement === el),
      true,
      'Clicking outside onto Favorite button must keep focus on Favorite button'
    );

    console.log('  [PASS] PeerRenamePopover inside Header Dynamic Island');
  } finally {
    await context.close();
  }
}

async function main() {
  const server = await createServer({
    root: frontendRoot,
    logLevel: 'error',
    server: {
      host: '127.0.0.1',
      port: 0,
      strictPort: false,
    },
    plugins: [
      {
        name: 'airbridge-stacked-modal-popover-harness',
        configureServer(devServer) {
          devServer.middlewares.use(async (req, res, next) => {
            const urlPath = req.url ? req.url.split('?')[0] : '';
            if (urlPath === '/stacked-modal-popover.html') {
              const transformed = await devServer.transformIndexHtml(req.url, HARNESS_HTML);
              res.setHeader('Content-Type', 'text/html');
              res.end(transformed);
              return;
            }
            if (urlPath === '/api/share-links') {
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify({ links: [MOCK_SHARE_LINK] }));
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/@stacked-modal-popover-harness') return '\0stacked-modal-popover-harness';
          return null;
        },
        load(id) {
          if (id === '\0stacked-modal-popover-harness') return HARNESS_ENTRY;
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
    await testShareLinkNestedQrZoomFocus(browser, baseUrl);
    await testStackedModalRemovedTriggerFallback(browser, baseUrl);
    await testPeerRenamePopoverInRoomDirectory(browser, baseUrl);
    await testPeerRenamePopoverInHeaderDynamicIsland(browser, baseUrl);
  } finally {
    await browser.close();
    await server.close();
  }

  console.log('\nAll stacked modal and popover focus accessibility tests passed.');
}

main().catch((err) => {
  console.error('Stacked modal and popover focus test failed:', err);
  process.exit(1);
});
