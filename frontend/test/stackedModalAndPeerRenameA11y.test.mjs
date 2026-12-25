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
    <title>AirBridge Stacked Modal & Peer Rename A11y Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@stacked-modal-peer-rename-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { I18nProvider } from '/src/i18n/index.ts';
import { ShareLinkModal } from '/src/components/ShareLinkModal.tsx';
import { AccessibleModal } from '/src/components/AccessibleModal.tsx';
import { RoomDirectoryCard } from '/src/components/RoomDirectoryCard.tsx';
import { Header } from '/src/components/Header.tsx';
import { OnTheGoModal } from '/src/components/OnTheGoModal.tsx';
import { SystemAboutTabPanel } from '/src/components/SystemAboutTabPanel.tsx';
import { NetworkTabPanel } from '/src/components/NetworkTabPanel.tsx';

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

function ShareLinkStackedHarness() {
  const [open, setOpen] = useState(true);

  return React.createElement(
    'main',
    { className: 'min-h-screen p-6', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
    React.createElement('h1', { className: 'text-lg font-semibold mb-4' }, 'ShareLinkModal Stacked Harness'),
    React.createElement(
      'button',
      {
        type: 'button',
        'data-testid': 'open-share-modal-btn',
        className: 'ab-btn ab-btn-primary px-3 py-1.5 text-xs',
        onClick: () => setOpen(true),
      },
      'Open Share Link'
    ),
    React.createElement(ShareLinkModal, {
      target: open
        ? {
            relPath: 'quarterly-report.pdf',
            name: 'quarterly-report.pdf',
            size: 1048576,
          }
        : null,
      onClose: () => setOpen(false),
      serverInfo: MOCK_SERVER_INFO,
    })
  );
}

function StackedFallbackHarness() {
  const [parentOpen, setParentOpen] = useState(true);
  const [childOpen, setChildOpen] = useState(false);
  const [triggerRemoved, setTriggerRemoved] = useState(false);
  const [triggerDisabled, setTriggerDisabled] = useState(false);
  const [hideParentButtons, setHideParentButtons] = useState(false);

  return React.createElement(
    'main',
    { className: 'min-h-screen p-6', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
    React.createElement('h1', { className: 'text-lg font-semibold' }, 'Stacked Fallback Harness'),
    React.createElement(
      AccessibleModal,
      {
        isOpen: parentOpen,
        onClose: () => setParentOpen(false),
        ariaLabel: 'Parent dialog',
        className: 'max-w-md p-6',
      },
      React.createElement(
        'div',
        { className: 'space-y-3' },
        React.createElement('h2', { className: 'text-sm font-semibold' }, 'Parent Dialog'),
        !hideParentButtons &&
          React.createElement(
            'button',
            {
              type: 'button',
              'data-testid': 'parent-first-btn',
              className: 'ab-btn ab-btn-ghost px-3 py-1.5 text-xs',
            },
            'Parent First Control'
          ),
        !hideParentButtons &&
          !triggerRemoved &&
          React.createElement(
            'button',
            {
              type: 'button',
              'data-testid': 'open-child-btn',
              disabled: triggerDisabled,
              className: 'ab-btn ab-btn-primary px-3 py-1.5 text-xs',
              onClick: () => setChildOpen(true),
            },
            'Open Nested Modal'
          )
      )
    ),
    React.createElement(
      AccessibleModal,
      {
        isOpen: childOpen,
        onClose: () => setChildOpen(false),
        ariaLabel: 'Nested dialog',
        wrapperClassName: 'fixed inset-0 z-[60] flex items-center justify-center p-4',
        className: 'max-w-xs p-5',
      },
      React.createElement(
        'div',
        { className: 'space-y-3' },
        React.createElement('h3', { className: 'text-sm font-semibold' }, 'Nested Dialog'),
        React.createElement(
          'button',
          {
            type: 'button',
            'data-testid': 'detach-and-close-btn',
            className: 'ab-btn ab-btn-ghost px-2.5 py-1 text-xs',
            onClick: () => {
              setTriggerRemoved(true);
              setChildOpen(false);
            },
          },
          'Detach trigger & close'
        ),
        React.createElement(
          'button',
          {
            type: 'button',
            'data-testid': 'disable-and-close-btn',
            className: 'ab-btn ab-btn-ghost px-2.5 py-1 text-xs',
            onClick: () => {
              setTriggerDisabled(true);
              setChildOpen(false);
            },
          },
          'Disable trigger & close'
        ),
        React.createElement(
          'button',
          {
            type: 'button',
            'data-testid': 'remove-all-parent-controls-and-close-btn',
            className: 'ab-btn ab-btn-ghost px-2.5 py-1 text-xs',
            onClick: () => {
              setHideParentButtons(true);
              setChildOpen(false);
            },
          },
          'Remove all parent controls & close'
        )
      )
    )
  );
}

function RoomDirectoryRenameHarness() {
  const [peerPreferences, setPeerPreferences] = useState({
    'peer-iphone': {
      deviceId: 'peer-iphone',
      nickname: 'Desk Phone',
      isFavorite: false,
      lastKnownName: 'iPhone 15',
      lastKnownOs: 'iOS',
      lastSeenAt: Date.now() - 5000,
    },
  });

  const entries = [
    {
      deviceId: 'dev-host',
      roomAlias: null,
      isPinned: false,
      lastKnownName: 'MacBook Pro',
      os: 'macOS',
      lastSeenAt: Date.now(),
      isOnline: true,
      battery: { level: 92, charging: true },
    },
    {
      deviceId: 'peer-iphone',
      roomAlias: null,
      isPinned: false,
      lastKnownName: 'iPhone 15',
      os: 'iOS',
      lastSeenAt: Date.now() - 1000,
      isOnline: true,
      battery: { level: 78, charging: false },
    },
  ];

  const handleSetPeerNickname = async (peer, nickname) => {
    setPeerPreferences((prev) => ({
      ...prev,
      [peer.deviceId]: {
        deviceId: peer.deviceId,
        nickname,
        isFavorite: prev[peer.deviceId]?.isFavorite ?? false,
        lastKnownName: peer.name,
        lastKnownOs: peer.os,
        lastSeenAt: peer.lastSeenAt,
      },
    }));
    return nickname;
  };

  return React.createElement(
    'main',
    { className: 'min-h-screen p-4', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
    React.createElement('h1', { className: 'text-base font-semibold mb-4' }, 'Room Directory Rename Harness'),
    React.createElement(RoomDirectoryCard, {
      entries,
      isHost: false,
      myDeviceId: 'dev-host',
      isConnected: true,
      peerPreferences,
      onSetPeerNickname: handleSetPeerNickname,
    })
  );
}

function HeaderRenameHarness() {
  const [peerPreferences, setPeerPreferences] = useState({});
  const [uiPrefs, setUiPrefs] = useState({
    accentColor: 'blue',
    confettiEnabled: false,
    soundEnabled: false,
    compactStage: false,
    language: 'auto',
    desktopNotificationsEnabled: false,
    autoClearCompletedTransfers: false,
  });

  const devices = [
    {
      id: 'dev-host',
      name: 'MacBook Pro',
      os: 'macOS',
      connectedAt: Date.now() - 60000,
      battery: { level: 92, charging: true },
    },
    {
      id: 'peer-pixel',
      name: 'Pixel 9',
      os: 'Android',
      connectedAt: Date.now() - 20000,
      battery: { level: 64, charging: false },
    },
  ];

  const handleSetPeerNickname = async (peer, nickname) => {
    setPeerPreferences((prev) => ({
      ...prev,
      [peer.deviceId]: {
        deviceId: peer.deviceId,
        nickname,
        isFavorite: prev[peer.deviceId]?.isFavorite ?? false,
        lastKnownName: peer.name,
        lastKnownOs: peer.os,
        lastSeenAt: peer.lastSeenAt,
      },
    }));
    return nickname;
  };

  return React.createElement(
    'div',
    { className: 'min-h-screen pt-24 px-4', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
    React.createElement(Header, {
      isConnected: true,
      connectionState: 'connected',
      devices,
      myDeviceId: 'dev-host',
      serverInfo: MOCK_SERVER_INFO,
      deviceName: 'MacBook Pro',
      roomSettings: MOCK_ROOM_SETTINGS,
      uiPrefs,
      onUpdateUiPrefs: (patch) => setUiPrefs((prev) => ({ ...prev, ...patch })),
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
      peerPreferences,
      onSetPeerNickname: handleSetPeerNickname,
    }),
    React.createElement('main', { className: 'max-w-xl mx-auto' }, React.createElement('h1', null, 'Header Rename Harness'))
  );
}

function RoomDirectoryActionsHarness() {
  const [entries, setEntries] = useState([
    {
      deviceId: 'peer-1',
      roomAlias: null,
      isPinned: false,
      lastKnownName: 'Pixel 8',
      os: 'Android',
      lastSeenAt: Date.now() - 1000,
      isOnline: true,
      battery: { level: 82, charging: false },
    },
    {
      deviceId: 'peer-2',
      roomAlias: 'Studio Tablet',
      isPinned: false,
      lastKnownName: 'iPad Air',
      os: 'iOS',
      lastSeenAt: Date.now() - 2000,
      isOnline: false,
      battery: null,
    },
  ]);
  const [pendingRemovals, setPendingRemovals] = useState([]);
  const [peerPreferences, setPeerPreferences] = useState({
    'offline-fav-1': {
      deviceId: 'offline-fav-1',
      nickname: null,
      isFavorite: true,
      lastKnownName: 'Work Laptop',
      lastKnownOs: 'Windows',
      lastSeenAt: Date.now() - 60000,
    },
  });

  return React.createElement(
    'main',
    { className: 'min-h-screen p-6', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
    React.createElement('h1', { className: 'text-base font-semibold mb-4' }, 'Room Directory Actions Harness'),
    React.createElement(RoomDirectoryCard, {
      entries,
      isHost: true,
      myDeviceId: 'dev-host',
      isConnected: true,
      peerPreferences,
      pendingRemovals,
      onUpdateEntry: async (deviceId, updates) => {
        setEntries((prev) =>
          prev.map((item) =>
            item.deviceId === deviceId
              ? {
                  ...item,
                  ...(updates.roomAlias !== undefined ? { roomAlias: updates.roomAlias } : {}),
                  ...(updates.isPinned !== undefined ? { isPinned: updates.isPinned } : {}),
                }
              : item
          )
        );
        return true;
      },
      onRemoveEntry: async (deviceId) => {
        setEntries((prev) => {
          const target = prev.find((item) => item.deviceId === deviceId);
          if (target) {
            setPendingRemovals((p) => [...p, target]);
          }
          return prev.filter((item) => item.deviceId !== deviceId);
        });
        return true;
      },
      onToggleFavoritePeer: async (peer) => {
        setPeerPreferences((prev) => {
          const existing = prev[peer.deviceId];
          return {
            ...prev,
            [peer.deviceId]: {
              deviceId: peer.deviceId,
              nickname: existing?.nickname ?? null,
              isFavorite: !(existing?.isFavorite ?? false),
              lastKnownName: peer.name,
              lastKnownOs: peer.os,
              lastSeenAt: peer.lastSeenAt,
            },
          };
        });
        return true;
      },
      onSetPeerNickname: async () => null,
    })
  );
}

function OnTheGoFocusHarness() {
  const [open, setOpen] = useState(true);
  return React.createElement(
    'main',
    { className: 'min-h-screen p-6', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
    React.createElement('h1', { className: 'text-base font-semibold mb-4' }, 'OnTheGo Focus Harness'),
    React.createElement(
      'button',
      {
        type: 'button',
        'data-testid': 'open-onthego-btn',
        onClick: () => setOpen(true),
      },
      'Open On The Go'
    ),
    React.createElement(OnTheGoModal, {
      isOpen: open,
      onClose: () => setOpen(false),
      deferredPrompt: null,
      onInstallPwa: () => {},
    })
  );
}

function SystemAboutFocusHarness() {
  const [confirmingStop, setConfirmingStop] = useState(false);
  return React.createElement(
    'main',
    { className: 'min-h-screen p-6 space-y-4', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
    React.createElement('h1', { className: 'text-base font-semibold' }, 'System About Focus Harness'),
    React.createElement(
      'button',
      {
        type: 'button',
        'data-testid': 'external-focus-anchor',
        autoFocus: true,
      },
      'External Focus Anchor'
    ),
    React.createElement(SystemAboutTabPanel, {
      tabPanelProps: {
        role: 'tabpanel',
        id: 'panel-system',
        'aria-labelledby': 'tab-system',
        tabIndex: 0,
      },
      shouldReduceMotion: true,
      autostartEnabled: false,
      autostartSupported: true,
      autostartLoading: false,
      isTogglingAutostart: false,
      netActiveRuntime: { httpPort: 5050, httpsPort: 5443, httpsEnabled: true },
      confirmingStop,
      isStoppingServer: false,
      isRestartingServer: false,
      systemError: '',
      installedVersionTag: 'v1.1.0',
      readyVersionTag: '',
      releaseNotesUrl: 'https://example.com',
      updateStatusBusy: false,
      updateStatusSummary: 'Up to date',
      lastCheckedLabel: 'Just now',
      isUpdateReady: false,
      updateCheckError: '',
      onToggleAutostart: () => {},
      onStartStopConfirm: () => setConfirmingStop(true),
      onCancelStopConfirm: () => setConfirmingStop(false),
      onConfirmStopServer: () => {},
      onCheckForUpdates: () => {},
    })
  );
}

function NetworkTabFocusHarness() {
  const [patterns, setPatterns] = useState(['docker*', 'veth*', 'utun*']);
  const [patternInput, setPatternInput] = useState('');
  const customSpeedInputRef = React.useRef(null);
  return React.createElement(
    'main',
    { className: 'min-h-screen p-6 space-y-4', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
    React.createElement('h1', { className: 'text-base font-semibold' }, 'Network Tab Focus Harness'),
    React.createElement(NetworkTabPanel, {
      tabPanelProps: {
        role: 'tabpanel',
        id: 'panel-network',
        'aria-labelledby': 'tab-network',
        tabIndex: 0,
      },
      shouldReduceMotion: true,
      netHttpPort: '5050',
      netHttpsEnabled: true,
      netHttpsPort: '5443',
      netSpeedPreset: 'unlimited',
      netCustomSpeedMBs: '',
      customSpeedInputRef,
      netFilterMode: 'blocklist',
      netPatterns: patterns,
      netPatternInput: patternInput,
      netActiveRuntime: { httpPort: 5050, httpsPort: 5443, httpsEnabled: true },
      adapterPreview: {
        adapters: [{ interface: 'en0', address: '192.168.1.42', ignored: false, isPrimary: true }],
        primaryIp: '192.168.1.42',
        allIgnored: false,
      },
      showRestartBanner: false,
      parsedPendingHttp: 5050,
      parsedPendingHttps: 5443,
      networkInputsDisabled: false,
      loadingNetwork: false,
      refreshingAdapters: false,
      netLoadFailed: false,
      netError: '',
      isRestartingServer: false,
      isSavingNetwork: false,
      isStoppingServer: false,
      onHttpPortChange: () => {},
      onHttpsEnabledChange: () => {},
      onHttpsPortChange: () => {},
      onSelectSpeedPreset: () => {},
      onCustomSpeedChange: () => {},
      onFilterModeChange: () => {},
      onPatternInputChange: setPatternInput,
      onAddPattern: () => {},
      onRemovePattern: (pattern) => setPatterns((prev) => prev.filter((p) => p !== pattern)),
      onRefreshAdapters: () => {},
      onRetryLoad: () => {},
      onApplyAndRestart: () => {},
    })
  );
}

function App() {
  const params = new URLSearchParams(window.location.search);
  const mode = params.get('mode') || 'share-link';
  let content;
  if (mode === 'fallback') {
    content = React.createElement(StackedFallbackHarness);
  } else if (mode === 'room-directory') {
    content = React.createElement(RoomDirectoryRenameHarness);
  } else if (mode === 'room-directory-actions') {
    content = React.createElement(RoomDirectoryActionsHarness);
  } else if (mode === 'on-the-go') {
    content = React.createElement(OnTheGoFocusHarness);
  } else if (mode === 'system-about') {
    content = React.createElement(SystemAboutFocusHarness);
  } else if (mode === 'network-tab') {
    content = React.createElement(NetworkTabFocusHarness);
  } else if (mode === 'header') {
    content = React.createElement(HeaderRenameHarness);
  } else {
    content = React.createElement(ShareLinkStackedHarness);
  }
  return React.createElement(I18nProvider, null, content);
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

async function testShareLinkStackedModalFocusRestoration(browser, baseUrl) {
  console.log('Testing ShareLinkModal stacked QR Zoom modal focus restoration...');
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    reducedMotion: 'reduce',
    locale: 'en-US',
  });
  try {
    const page = await context.newPage();

    const mockLink = {
      id: 'link-stacked-test',
      mode: 'send',
      token: 'tok-stacked-1234',
      sharePath: '/s/tok-stacked-1234',
      relPath: 'quarterly-report.pdf',
      fileName: 'quarterly-report.pdf',
      fileSize: 1048576,
      createdAt: Date.now(),
      expiresAt: Date.now() + 3600_000,
      autoAccept: true,
      requirePin: false,
      pin: null,
      maxDownloads: 0,
      downloadCount: 0,
      pendingRequests: [],
    };

    await page.route('**/api/share-links**', async (route) => {
      const url = route.request().url();
      if (url.includes('/api/share-links/link-stacked-test')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(mockLink),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ links: [mockLink] }),
      });
    });

    await page.goto(`${baseUrl}/stacked-modal-peer-rename.html?mode=share-link`);
    const zoomBtn = page.getByTestId('share-qr-zoom-btn');
    await zoomBtn.waitFor({ state: 'visible', timeout: 5000 });

    // Focus and activate the QR Zoom button inside ShareLinkModal
    await zoomBtn.focus();
    await page.keyboard.press('Enter');

    const dialogs = page.locator('[role="dialog"]');
    await page.waitForFunction(() => document.querySelectorAll('[role="dialog"]').length === 2, { timeout: 5000 });
    assert.equal(await dialogs.count(), 2, 'Both ShareLinkModal and nested QR Zoom modal should be mounted');

    await maybeScreenshot(page, 'share-link-qr-zoom-stacked.png');

    // Close nested QR Zoom modal via Escape
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => document.querySelectorAll('[role="dialog"]').length === 1, { timeout: 5000 });

    const activeTestIdAfterEsc = await page.evaluate(() => document.activeElement?.getAttribute('data-testid'));
    assert.equal(
      activeTestIdAfterEsc,
      'share-qr-zoom-btn',
      'Closing nested QR Zoom modal via Escape must restore focus to share-qr-zoom-btn'
    );

    // Reopen QR Zoom and close via its Close button
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.querySelectorAll('[role="dialog"]').length === 2, { timeout: 5000 });
    await dialogs.nth(1).getByRole('button', { name: 'Close' }).click();
    await page.waitForFunction(() => document.querySelectorAll('[role="dialog"]').length === 1, { timeout: 5000 });

    const activeTestIdAfterBtn = await page.evaluate(() => document.activeElement?.getAttribute('data-testid'));
    assert.equal(
      activeTestIdAfterBtn,
      'share-qr-zoom-btn',
      'Closing nested QR Zoom modal via Close button must restore focus to share-qr-zoom-btn'
    );

    console.log('  [PASS] ShareLinkModal stacked QR Zoom modal focus restoration');
  } finally {
    await context.close();
  }
}

async function testStackedModalFallbackWhenTriggerUnavailable(browser, baseUrl) {
  console.log('Testing stacked modal fallback focus when trigger is detached or disabled...');
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    reducedMotion: 'reduce',
    locale: 'en-US',
  });
  try {
    // 1. Trigger detached while parent modal remains open -> falls back to parent modal's first focusable control
    const page1 = await context.newPage();
    await page1.goto(`${baseUrl}/stacked-modal-peer-rename.html?mode=fallback`);
    const openChildBtn1 = page1.getByTestId('open-child-btn');
    await openChildBtn1.waitFor({ state: 'visible', timeout: 5000 });
    await openChildBtn1.click();
    await page1.getByTestId('detach-and-close-btn').click();
    await page1.waitForFunction(() => document.querySelectorAll('[role="dialog"]').length === 1, { timeout: 5000 });

    assert.equal(
      await page1.evaluate(() => document.activeElement?.getAttribute('data-testid')),
      'parent-first-btn',
      'Detached trigger must fall back to parent modal first focusable control'
    );
    await page1.close();

    // 2. Trigger disabled while parent modal remains open -> falls back to parent modal's first focusable control
    const page2 = await context.newPage();
    await page2.goto(`${baseUrl}/stacked-modal-peer-rename.html?mode=fallback`);
    const openChildBtn2 = page2.getByTestId('open-child-btn');
    await openChildBtn2.waitFor({ state: 'visible', timeout: 5000 });
    await openChildBtn2.click();
    await page2.getByTestId('disable-and-close-btn').click();
    await page2.waitForFunction(() => document.querySelectorAll('[role="dialog"]').length === 1, { timeout: 5000 });

    assert.equal(
      await page2.evaluate(() => document.activeElement?.getAttribute('data-testid')),
      'parent-first-btn',
      'Disabled trigger must fall back to parent modal first focusable control'
    );
    await page2.close();

    // 3. No focusable controls left in parent modal -> falls back to parent modal container (not document.body)
    const page3 = await context.newPage();
    await page3.goto(`${baseUrl}/stacked-modal-peer-rename.html?mode=fallback`);
    const openChildBtn3 = page3.getByTestId('open-child-btn');
    await openChildBtn3.waitFor({ state: 'visible', timeout: 5000 });
    await openChildBtn3.click();
    await page3.getByTestId('remove-all-parent-controls-and-close-btn').click();
    await page3.waitForFunction(() => document.querySelectorAll('[role="dialog"]').length === 1, { timeout: 5000 });

    const activeFallbackContainer = await page3.evaluate(() => ({
      role: document.activeElement?.getAttribute('role'),
      ariaLabel: document.activeElement?.getAttribute('aria-label'),
      tag: document.activeElement?.tagName,
    }));
    assert.deepEqual(
      activeFallbackContainer,
      { role: 'dialog', ariaLabel: 'Parent dialog', tag: 'DIV' },
      'Parent modal without focusable controls must receive container focus instead of document.body'
    );
    await page3.close();

    console.log('  [PASS] Stacked modal fallback focus when trigger is detached or disabled');
  } finally {
    await context.close();
  }
}

async function testPeerRenameInRoomDirectory(browser, baseUrl) {
  console.log('Testing PeerRenamePopover modal semantics & keyboard flows in RoomDirectoryCard...');
  const context = await browser.newContext({
    viewport: { width: 320, height: 640 },
    reducedMotion: 'reduce',
    locale: 'en-US',
  });
  try {
    const page = await context.newPage();
    await page.goto(`${baseUrl}/stacked-modal-peer-rename.html?mode=room-directory`);

    const moreBtn = page.getByRole('button', { name: 'More options for Desk Phone' });
    await moreBtn.waitFor({ state: 'visible', timeout: 5000 });
    await moreBtn.click();

    const renameMenuItem = page.getByRole('menuitem', { name: 'Edit personal nickname' });
    await renameMenuItem.waitFor({ state: 'visible', timeout: 5000 });

    // Verify aria-haspopup="dialog" and absence of aria-expanded
    assert.equal(await renameMenuItem.getAttribute('aria-haspopup'), 'dialog', 'Edit personal nickname menuitem must have aria-haspopup="dialog"');
    assert.equal(await renameMenuItem.getAttribute('aria-expanded'), null, 'Edit personal nickname menuitem must not have aria-expanded');

    // Open rename modal
    await renameMenuItem.click();
    const dialog = page.getByRole('dialog', { name: 'Rename iPhone 15' });
    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    assert.equal(await dialog.getAttribute('aria-modal'), 'true', 'PeerRenamePopover must have aria-modal="true"');

    // Verify compact layout on 320px viewport (no horizontal overflow)
    const layoutMetrics = await page.evaluate(() => {
      const dlg = document.querySelector('[role="dialog"]');
      const rect = dlg?.getBoundingClientRect();
      return {
        dialogLeft: rect?.left ?? -1,
        dialogRight: rect?.right ?? 9999,
        viewportWidth: window.innerWidth,
        docOverflow: document.documentElement.scrollWidth > window.innerWidth,
      };
    });
    assert.ok(layoutMetrics.dialogLeft >= 0, 'Dialog must not clip past left edge on 320px viewport');
    assert.ok(layoutMetrics.dialogRight <= layoutMetrics.viewportWidth, 'Dialog must fit within 320px viewport');
    assert.equal(layoutMetrics.docOverflow, false, 'Page must not overflow horizontally on 320px viewport');

    await maybeScreenshot(page, 'peer-rename-modal-room-directory-320px.png');

    // Focus must land on the nickname input
    assert.equal(
      await page.evaluate(() => document.activeElement?.tagName),
      'INPUT',
      'Initial focus must land on the nickname input'
    );

    // Tab cycling must stay trapped inside the dialog (Input -> Reset -> Cancel -> Save -> Input)
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), 'Reset');
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), 'Cancel');
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), 'Save');
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement?.tagName), 'INPUT', 'Tab from Save must wrap to input');
    await page.keyboard.press('Shift+Tab');
    assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), 'Save', 'Shift+Tab from input must wrap to Save');

    // Pressing Escape while focused on Save button must close the dialog and restore focus to More trigger
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached', timeout: 5000 });
    assert.equal(
      await page.evaluate(() => document.activeElement?.getAttribute('aria-label')),
      'More options for Desk Phone',
      'Escape from Save button must restore focus to triggering More button'
    );

    // Reopen, edit nickname, and Save -> closes and restores focus to the triggering More button
    await moreBtn.click();
    await renameMenuItem.waitFor({ state: 'visible', timeout: 5000 });
    await renameMenuItem.click();
    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    const input = dialog.locator('input[type="text"]');
    await input.fill('Studio Phone');
    await dialog.getByRole('button', { name: 'Save' }).click();
    await dialog.waitFor({ state: 'detached', timeout: 5000 });

    assert.equal(
      await page.evaluate(() => document.activeElement?.getAttribute('aria-label')),
      'More options for Studio Phone',
      'Saving nickname must restore focus to triggering More button'
    );

    console.log('  [PASS] PeerRenamePopover modal semantics & keyboard flows in RoomDirectoryCard');
  } finally {
    await context.close();
  }
}

async function testPeerRenameInHeaderDynamicIsland(browser, baseUrl) {
  console.log('Testing PeerRenamePopover in Header Dynamic Island (Escape, backdrop, Save)...');
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    reducedMotion: 'reduce',
    locale: 'en-US',
  });
  try {
    const page = await context.newPage();
    await page.goto(`${baseUrl}/stacked-modal-peer-rename.html?mode=header`);

    const leftToggle = page.locator('header button[aria-expanded]').first();
    await leftToggle.waitFor({ state: 'visible', timeout: 5000 });
    await leftToggle.click();
    assert.equal(await leftToggle.getAttribute('aria-expanded'), 'true', 'Dynamic Island must expand');

    const renameBtn = page.getByRole('button', { name: 'Rename Pixel 9' });
    await renameBtn.waitFor({ state: 'visible', timeout: 5000 });
    assert.equal(await renameBtn.getAttribute('aria-haspopup'), 'dialog', 'Header Rename button must have aria-haspopup="dialog"');
    assert.equal(await renameBtn.getAttribute('aria-expanded'), null, 'Header Rename button must not have aria-expanded');

    // 1. Open rename modal, move focus to Cancel button, press Escape -> closes modal, keeps Dynamic Island open, restores focus
    await renameBtn.click();
    const dialog = page.getByRole('dialog', { name: 'Rename Pixel 9' });
    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    assert.equal(await dialog.getAttribute('aria-modal'), 'true');

    await maybeScreenshot(page, 'peer-rename-modal-header-desktop.png');

    await dialog.getByRole('button', { name: 'Cancel' }).focus();
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached', timeout: 5000 });

    assert.equal(
      await leftToggle.getAttribute('aria-expanded'),
      'true',
      'Pressing Escape in PeerRenamePopover must NOT close Header Dynamic Island'
    );
    assert.equal(
      await page.evaluate(() => document.activeElement?.getAttribute('aria-label')),
      'Rename Pixel 9',
      'Escape in Header PeerRenamePopover must restore focus to Rename button'
    );

    // 2. Reopen rename modal and click modal backdrop -> closes modal, keeps Dynamic Island open, restores focus
    await renameBtn.click();
    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    const backdrop = page.locator('[data-accessible-modal-portal] .ab-modal-backdrop');
    await backdrop.click({ position: { x: 16, y: 16 } });
    await dialog.waitFor({ state: 'detached', timeout: 5000 });

    assert.equal(
      await leftToggle.getAttribute('aria-expanded'),
      'true',
      'Clicking PeerRenamePopover backdrop must NOT close Header Dynamic Island'
    );
    assert.equal(
      await page.evaluate(() => document.activeElement?.getAttribute('aria-label')),
      'Rename Pixel 9',
      'Backdrop click in Header PeerRenamePopover must restore focus to Rename button'
    );

    // 3. Reopen rename modal, submit new nickname -> closes modal, keeps Dynamic Island open, restores focus
    await renameBtn.click();
    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    const input = dialog.locator('input[type="text"]');
    await input.fill('Android Test');
    await page.keyboard.press('Enter');
    await dialog.waitFor({ state: 'detached', timeout: 5000 });

    assert.equal(
      await leftToggle.getAttribute('aria-expanded'),
      'true',
      'Saving PeerRenamePopover must NOT close Header Dynamic Island'
    );
    assert.equal(
      await page.evaluate(() => document.activeElement?.getAttribute('aria-label')),
      'Rename Android Test',
      'Saving in Header PeerRenamePopover must restore focus to Rename button'
    );

    console.log('  [PASS] PeerRenamePopover in Header Dynamic Island (Escape, backdrop, Save)');
  } finally {
    await context.close();
  }
}

async function testRoomDirectoryMenuAndActionFocusHandoffs(browser, baseUrl) {
  console.log('Testing RoomDirectoryCard menu keyboard open and action focus handoffs...');
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    reducedMotion: 'reduce',
    locale: 'en-US',
  });
  try {
    const page = await context.newPage();
    await page.goto(`${baseUrl}/stacked-modal-peer-rename.html?mode=room-directory-actions`);

    const pixelMore = page.getByRole('button', { name: 'More options for Pixel 8' });
    await pixelMore.waitFor({ state: 'visible', timeout: 5000 });

    // 1. ArrowDown on More opens menu and focuses first enabled menuitem
    await pixelMore.focus();
    await page.keyboard.press('ArrowDown');
    await page.waitForFunction(
      () => document.activeElement?.getAttribute('role') === 'menuitem' &&
        document.activeElement?.textContent?.includes('Edit personal nickname'),
      null,
      { timeout: 3000 }
    );

    // Escape closes menu and restores focus to trigger
    await page.keyboard.press('Escape');
    await page.waitForFunction(
      () => document.activeElement?.getAttribute('aria-label') === 'More options for Pixel 8',
      null,
      { timeout: 3000 }
    );

    // 2. ArrowUp on More opens menu and focuses last enabled menuitem (Edit shared alias)
    await page.keyboard.press('ArrowUp');
    await page.waitForFunction(
      () => document.activeElement?.getAttribute('role') === 'menuitem' &&
        document.activeElement?.textContent?.includes('Edit shared alias'),
      null,
      { timeout: 3000 }
    );

    // 3. Open shared inline alias editor -> Cancel restores focus to More trigger
    await page.keyboard.press('Enter');
    const aliasInput = page.getByLabel('Shared alias for Pixel 8');
    await aliasInput.waitFor({ state: 'visible', timeout: 3000 });
    await page.keyboard.press('Escape');
    await page.waitForFunction(
      () => document.activeElement?.getAttribute('aria-label') === 'More options for Pixel 8',
      null,
      { timeout: 3000 }
    );

    // 4. Open shared inline alias editor -> Save restores focus to More trigger
    await page.keyboard.press('ArrowUp');
    await page.waitForFunction(
      () => document.activeElement?.textContent?.includes('Edit shared alias'),
      null,
      { timeout: 3000 }
    );
    await page.keyboard.press('Enter');
    await aliasInput.waitFor({ state: 'visible', timeout: 3000 });
    await aliasInput.fill('Studio Pixel');
    await page.keyboard.press('Enter');
    await page.waitForFunction(
      () => document.activeElement?.getAttribute('aria-label') === 'More options for Studio Pixel',
      null,
      { timeout: 3000 }
    );

    // 5. Pin in room -> restores focus to More trigger after row moves to Pinned section
    const studioMore = page.getByRole('button', { name: 'More options for Studio Pixel' });
    await studioMore.click();
    await page.waitForFunction(
      () => document.activeElement?.getAttribute('role') === 'menuitem',
      null,
      { timeout: 3000 }
    );
    await page.getByRole('menuitem', { name: 'Pin in room' }).click();
    await page.waitForFunction(
      () => document.activeElement?.getAttribute('aria-label') === 'More options for Studio Pixel',
      null,
      { timeout: 3000 }
    );

    // 6. Remove offline-only favorite from favorites -> row unmounts, focus moves to surviving row trigger
    const favMore = page.getByRole('button', { name: 'More options for Work Laptop' });
    await favMore.focus();
    await page.keyboard.press('ArrowUp');
    await page.waitForFunction(
      () => document.activeElement?.textContent?.includes('Remove from favorites'),
      null,
      { timeout: 3000 }
    );
    await page.keyboard.press('Enter');
    await page.waitForFunction(
      () => document.activeElement !== document.body &&
        document.activeElement?.getAttribute('aria-label') === 'More options for Studio Tablet',
      null,
      { timeout: 3000 }
    );

    // 7. Remove Studio Tablet from room -> row unmounts, focus moves to surviving Studio Pixel trigger
    await page.keyboard.press('ArrowUp');
    await page.waitForFunction(
      () => document.activeElement?.textContent?.includes('Remove from room'),
      null,
      { timeout: 3000 }
    );
    await page.keyboard.press('Enter');
    await page.waitForFunction(
      () => document.activeElement !== document.body &&
        document.activeElement?.getAttribute('aria-label') === 'More options for Studio Pixel',
      null,
      { timeout: 3000 }
    );

    console.log('  [PASS] RoomDirectoryCard menu keyboard open and action focus handoffs');
  } finally {
    await context.close();
  }
}

async function testOnTheGoModalFocusHandoffs(browser, baseUrl) {
  console.log('Testing OnTheGoModal wizard step transitions and Reset Progress focus handoffs...');
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    reducedMotion: 'no-preference',
    locale: 'en-US',
  });
  try {
    const page = await context.newPage();
    await page.goto(`${baseUrl}/stacked-modal-peer-rename.html?mode=on-the-go`);
    await page.waitForSelector('[role="dialog"]', { timeout: 5000 });

    // Initial open must not steal focus to Step 1 heading
    const initialTag = await page.evaluate(() => document.activeElement?.tagName);
    assert.notEqual(initialTag, 'H3', 'Initial modal mount must not steal focus to step heading');

    // Step 1 -> Step 2 via Continue to Setup (with AnimatePresence mode="wait")
    const continueBtn = page.getByRole('button', { name: 'Continue to Setup' });
    await continueBtn.focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction(
      () =>
        document.activeElement?.tagName === 'H3' &&
        document.activeElement?.textContent?.includes('Setup progress'),
      null,
      { timeout: 5000 }
    );

    // Toggle first checklist step, then activate Reset Progress -> focus moves to first checklist step before disabling
    const firstStepBtn = page.locator('[role="dialog"] button[aria-pressed]').first();
    await firstStepBtn.click();
    const resetBtn = page.getByRole('button', { name: 'Reset progress' });
    assert.equal(await resetBtn.isDisabled(), false, 'Reset Progress should be enabled after checking a step');
    await resetBtn.focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction(
      () =>
        document.activeElement !== document.body &&
        document.activeElement?.tagName === 'BUTTON' &&
        document.activeElement?.getAttribute('aria-pressed') === 'false',
      null,
      { timeout: 3000 }
    );
    assert.equal(await resetBtn.isDisabled(), true, 'Reset Progress should be disabled after reset');

    // Step 2 -> Step 1 via Back to Devices
    const backBtn = page.getByRole('button', { name: 'Back to Devices' });
    await backBtn.focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction(
      () =>
        document.activeElement?.tagName === 'H3' &&
        document.activeElement?.textContent?.includes('Computer'),
      null,
      { timeout: 5000 }
    );

    console.log('  [PASS] OnTheGoModal wizard step transitions and Reset Progress focus handoffs');
  } finally {
    await context.close();
  }
}

async function testSystemAboutAndNetworkTabFocusHandoffs(browser, baseUrl) {
  console.log('Testing SystemAboutTabPanel and NetworkTabPanel focus handoffs...');
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    reducedMotion: 'reduce',
    locale: 'en-US',
  });
  try {
    // 1. SystemAboutTabPanel
    const sysPage = await context.newPage();
    await sysPage.goto(`${baseUrl}/stacked-modal-peer-rename.html?mode=system-about`);
    await sysPage.waitForSelector('[data-testid="external-focus-anchor"]', { timeout: 5000 });

    // Initial mount must not steal focus from external anchor
    await sysPage.waitForTimeout(100);
    assert.equal(
      await sysPage.evaluate(() => document.activeElement?.getAttribute('data-testid')),
      'external-focus-anchor',
      'SystemAboutTabPanel must not steal focus on initial mount'
    );

    // Stop Server -> focuses Cancel
    const stopBtn = sysPage.getByRole('button', { name: 'Stop Server' });
    await stopBtn.focus();
    await sysPage.keyboard.press('Enter');
    await sysPage.waitForFunction(
      () => document.activeElement?.textContent?.trim() === 'Cancel',
      null,
      { timeout: 3000 }
    );

    // Cancel -> returns focus to Stop Server
    await sysPage.keyboard.press('Enter');
    await sysPage.waitForFunction(
      () => document.activeElement?.textContent?.includes('Stop Server'),
      null,
      { timeout: 3000 }
    );
    await sysPage.close();

    // 2. NetworkTabPanel
    const netPage = await context.newPage();
    await netPage.goto(`${baseUrl}/stacked-modal-peer-rename.html?mode=network-tab`);
    const removeDocker = netPage.getByRole('button', { name: /Remove docker\*/i });
    const removeUtun = netPage.getByRole('button', { name: /Remove utun\*/i });
    const removeVeth = netPage.getByRole('button', { name: /Remove veth\*/i });
    await removeDocker.waitFor({ state: 'visible', timeout: 5000 });

    // Remove first chip -> focuses next chip (veth*)
    await removeDocker.focus();
    await netPage.keyboard.press('Enter');
    await netPage.waitForFunction(
      () => /Remove veth\*/i.test(document.activeElement?.getAttribute('aria-label') || ''),
      null,
      { timeout: 3000 }
    );

    // Remove last chip (utun*) -> focuses previous chip (veth*)
    await removeUtun.focus();
    await netPage.keyboard.press('Enter');
    await netPage.waitForFunction(
      () => /Remove veth\*/i.test(document.activeElement?.getAttribute('aria-label') || ''),
      null,
      { timeout: 3000 }
    );

    // Remove sole remaining chip (veth*) -> focuses pattern input
    await removeVeth.focus();
    await netPage.keyboard.press('Enter');
    await netPage.waitForFunction(
      () =>
        document.activeElement?.tagName === 'INPUT' &&
        (document.activeElement?.getAttribute('aria-label') || '').toLowerCase().includes('pattern'),
      null,
      { timeout: 3000 }
    );
    await netPage.close();

    console.log('  [PASS] SystemAboutTabPanel and NetworkTabPanel focus handoffs');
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
        name: 'airbridge-stacked-modal-peer-rename-harness',
        configureServer(devServer) {
          devServer.middlewares.use(async (req, res, next) => {
            if (req.url && req.url.split('?')[0] === '/stacked-modal-peer-rename.html') {
              const transformed = await devServer.transformIndexHtml(req.url, HARNESS_HTML);
              res.setHeader('Content-Type', 'text/html');
              res.end(transformed);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/@stacked-modal-peer-rename-harness') return '\0stacked-modal-peer-rename-harness';
          return null;
        },
        load(id) {
          if (id === '\0stacked-modal-peer-rename-harness') return HARNESS_ENTRY;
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
    await testShareLinkStackedModalFocusRestoration(browser, baseUrl);
    await testStackedModalFallbackWhenTriggerUnavailable(browser, baseUrl);
    await testPeerRenameInRoomDirectory(browser, baseUrl);
    await testPeerRenameInHeaderDynamicIsland(browser, baseUrl);
    await testRoomDirectoryMenuAndActionFocusHandoffs(browser, baseUrl);
    await testOnTheGoModalFocusHandoffs(browser, baseUrl);
    await testSystemAboutAndNetworkTabFocusHandoffs(browser, baseUrl);
  } finally {
    await browser.close();
    await server.close();
  }

  console.log('\nAll stacked modal and PeerRenamePopover accessibility tests passed.');
}

main().catch((err) => {
  console.error('Stacked modal and PeerRenamePopover accessibility test failed:', err);
  process.exit(1);
});
