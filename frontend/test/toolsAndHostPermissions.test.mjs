import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from 'playwright';
import AxeBuilder from '@axe-core/playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '..');

const HARNESS_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>AirBridge Tools &amp; Host Permissions Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@tools-host-permissions-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { I18nProvider } from '/src/i18n/index.ts';
import { DeviceRemoteTools } from '/src/components/DeviceRemoteTools.tsx';
import { Header } from '/src/components/Header.tsx';
import { SecurityTabPanel } from '/src/components/SecurityTabPanel.tsx';

const DEFAULT_DEVICES = [
  {
    id: 'host-mac',
    name: 'Host MacBook Pro',
    os: 'macOS',
    ip: '192.168.1.10',
    connectedAt: Date.now() - 60000,
    battery: 92,
  },
  {
    id: 'peer-pixel',
    name: 'Pixel 9',
    os: 'Android',
    ip: '192.168.1.42',
    connectedAt: Date.now() - 30000,
    battery: 84,
  },
];

const DEFAULT_SETTINGS = {
  roomName: 'Studio Room',
  maxParticipants: 0,
  allowUploads: true,
  allowChat: true,
  allowClipboard: true,
  allowRemoteInput: false,
  allowRemoteMediaControl: false,
  allowRemoteHostCommands: false,
  remoteHostCommandPresets: {
    lockScreen: true,
    sleep: false,
    displayOff: false,
  },
};

const FULL_CAPABILITIES = {
  openUrl: true,
  roomSettings: true,
  remoteMediaControl: true,
  remoteInputControl: true,
  remoteHostCommands: true,
  remoteHostCommandPresets: ['lockScreen', 'sleep', 'displayOff'],
  remoteInput: {
    supported: true,
    permissionRequired: false,
    platform: 'darwin',
  },
};

function ToolsHarness({ isHost, hasPeers }) {
  const [roomSettings, setRoomSettings] = useState(DEFAULT_SETTINGS);
  const [securityOpenedCount, setSecurityOpenedCount] = useState(0);

  const handleUpdateRoomSettings = async (updates) => {
    setRoomSettings((prev) => ({ ...prev, ...updates }));
    return true;
  };

  const devices = hasPeers ? DEFAULT_DEVICES : [DEFAULT_DEVICES[0]];

  return React.createElement(
    'main',
    {
      className: 'min-h-screen p-6 space-y-4',
      style: { background: 'var(--bg)', color: 'var(--text-primary)' },
    },
    React.createElement('span', { 'data-testid': 'security-opened-count', className: 'sr-only' }, String(securityOpenedCount)),
    React.createElement(DeviceRemoteTools, {
      isConnected: true,
      devices,
      myDeviceId: isHost ? 'host-mac' : 'peer-pixel',
      serverInfo: {
        isHost,
        primaryIp: '192.168.1.10',
        port: 5050,
        httpsPort: 5443,
        os: 'macOS',
        isMac: true,
        capabilities: FULL_CAPABILITIES,
        roomSettings,
      },
      roomSettings,
      onUpdateRoomSettings: handleUpdateRoomSettings,
      onRingDevice: () => {},
      onPingMac: () => {},
      onSendUrlToDevice: () => true,
      onOpenPairing: () => {},
      onOpenSecuritySettings: () => setSecurityOpenedCount((c) => c + 1),
      showToast: () => {},
    })
  );
}

function HeaderPermissionsHarness({ isHost }) {
  const [roomSettings, setRoomSettings] = useState(DEFAULT_SETTINGS);
  const [isDark, setIsDark] = useState(true);

  return React.createElement(
    'div',
    {
      className: 'min-h-screen p-6',
      style: { background: 'var(--bg)', color: 'var(--text-primary)' },
    },
    React.createElement(Header, {
      isConnected: true,
      activeTab: 'tools',
      onTabChange: () => {},
      devices: DEFAULT_DEVICES,
      myDeviceId: isHost ? 'host-mac' : 'peer-pixel',
      serverInfo: {
        isHost,
        primaryIp: '192.168.1.10',
        port: 5050,
        httpsPort: 5443,
        os: 'macOS',
        isMac: true,
        capabilities: FULL_CAPABILITIES,
        roomSettings,
      },
      roomSettings,
      isDark,
      onToggleTheme: () => setIsDark((d) => !d),
      onUpdateRoomSettings: async (updates) => {
        setRoomSettings((prev) => ({ ...prev, ...updates }));
        return true;
      },
      onOpenPairing: () => {},
      onOpenDiagnostics: () => {},
      onOpenSecuritySettings: () => {},
      onOpenCommandPalette: () => {},
      uiPrefs: { compactMode: false, soundEffects: true, notifications: true, accentColor: 'blue' },
      onUpdateUiPrefs: () => {},
      onShowToast: () => {},
    })
  );
}

function SecurityPanelHarness({ isHost }) {
  const [roomSettings, setRoomSettings] = useState(DEFAULT_SETTINGS);
  const [updatingKey, setUpdatingKey] = useState(null);

  const handleToggleRemoteHostControl = async (key, nextValue) => {
    setUpdatingKey(key);
    setRoomSettings((prev) => ({ ...prev, [key]: nextValue }));
    setUpdatingKey(null);
  };

  return React.createElement(
    'main',
    {
      className: 'min-h-screen p-6 max-w-xl mx-auto',
      style: { background: 'var(--bg)', color: 'var(--text-primary)' },
    },
    React.createElement(SecurityTabPanel, {
      shouldReduceMotion: true,
      isHost,
      serverInfo: {
        isHost,
        os: 'macOS',
        isMac: true,
        pendingApprovalRequests: [],
        approvedDevices: [],
        roomSettings,
      },
      roomSettings,
      officePin: '1234',
      customPin: '',
      localEnabled: false,
      localRequireApproval: false,
      localRequireReceiveReview: false,
      defaultFolderInput: '~/Downloads/AirBridge',
      isSavingDefaultFolder: false,
      defaultFolderError: '',
      customLimit: '0',
      approvingId: null,
      isGeneratingPin: false,
      copiedPin: false,
      copiedLink: false,
      copiedFingerprint: false,
      auditState: { loading: false, error: '', events: [] },
      auditViewState: 'empty',
      expandedAuditIds: new Set(),
      installedVersionTag: 'v1.1.0',
      hasUpdateVaultDestination: false,
      hasUpdateRoomSettings: true,
      hasApproveDevice: false,
      updatingRemoteHostControlKey: updatingKey,
      onToggleRemoteHostControl: (key, nextValue) => void handleToggleRemoteHostControl(key, nextValue),
      onToggleProtection: () => {},
      onDefaultFolderInputChange: () => {},
      onSaveDefaultFolder: (e) => e.preventDefault(),
      onToggleReceiveReview: () => {},
      onCustomLimitChange: () => {},
      onCustomLimitBlur: () => {},
      onSelectRoomLimitPreset: () => {},
      onToggleRequireApproval: () => {},
      onApproveDeviceDecision: async () => {},
      onGenerateNewPin: () => {},
      onCopyPin: () => {},
      onCopyLink: () => {},
      onCopyFingerprint: () => {},
      onRefreshAuditEvents: () => {},
      onToggleExpandedAuditId: () => {},
    })
  );
}

function HarnessApp() {
  const params = new URLSearchParams(window.location.search);
  const view = params.get('view') || 'tools';
  const isHost = params.get('isHost') !== 'false';
  const hasPeers = params.get('hasPeers') !== 'false';
  const theme = params.get('theme') || 'dark';

  document.documentElement.classList.toggle('dark', theme === 'dark');

  if (view === 'header') {
    return React.createElement(HeaderPermissionsHarness, { isHost });
  }
  if (view === 'security') {
    return React.createElement(SecurityPanelHarness, { isHost });
  }
  return React.createElement(ToolsHarness, { isHost, hasPeers });
}

createRoot(document.getElementById('root')).render(
  React.createElement(
    I18nProvider,
    null,
    React.createElement(
      LazyMotion,
      { features: domAnimation, strict: true },
      React.createElement(HarnessApp)
    )
  )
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

function createHarnessPlugin() {
  return {
    name: 'tools-host-permissions-harness',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const pathname = (req.url || '').split('?')[0];
        if (pathname === '/tools-host-permissions.html') {
          const transformed = await server.transformIndexHtml(req.url, HARNESS_HTML);
          res.statusCode = 200;
          res.setHeader('Content-Type', 'text/html');
          res.end(transformed);
          return;
        }
        next();
      });
    },
    resolveId(id) {
      if (id === '/@tools-host-permissions-harness') {
        return '\0tools-host-permissions-harness';
      }
      return null;
    },
    load(id) {
      if (id === '\0tools-host-permissions-harness') {
        return HARNESS_ENTRY;
      }
      return null;
    },
  };
}

async function runAxe(page, label, includeSelector) {
  let builder = new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']);
  if (includeSelector) {
    builder = builder.include(includeSelector);
  }
  const results = await builder.analyze();
  assert.equal(
    results.violations.length,
    0,
    `${label} axe violations:\n${results.violations.map((v) => `${v.id}: ${v.help}`).join('\n')}`
  );
}

async function withPage(browser, viewport, fn) {
  const context = await browser.newContext({ viewport, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();
    return await fn(page);
  } finally {
    await context.close();
  }
}

async function main() {
  const captureScreenshots = process.env.CAPTURE_SCREENSHOTS === '1';
  const viteServer = await createServer({
    root: frontendRoot,
    logLevel: 'error',
    server: { port: 0, host: '127.0.0.1' },
    plugins: [createHarnessPlugin()],
  });
  await viteServer.listen();
  const address = viteServer.httpServer.address();
  const baseUrl = `http://127.0.0.1:${address.port}/tools-host-permissions.html`;

  const executablePath = resolveChromiumExecutable();
  const browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });

  try {
    // 1. Default room Tools tab as Host (desktop dark)
    await withPage(browser, { width: 1280, height: 800 }, async (hostPage) => {
      await hostPage.goto(`${baseUrl}?view=tools&isHost=true&theme=dark`, { waitUntil: 'networkidle' });
      await hostPage.waitForSelector('[data-testid="remote-send-url-card"]');

      // No RoomDirectoryCard rendered
      assert.equal(await hostPage.locator('[data-testid="room-directory-card"]').count(), 0);
      assert.equal(await hostPage.getByText('Connected Devices').count(), 0);

      // No full-width disabled notices rendered
      assert.equal(await hostPage.locator('[data-testid="remote-input-disabled-notice"]').count(), 0);
      assert.equal(await hostPage.locator('[data-testid="remote-media-disabled-notice"]').count(), 0);
      assert.equal(await hostPage.locator('[data-testid="remote-host-commands-disabled-notice"]').count(), 0);

      // Peer utilities are above the fold on desktop
      const findPhoneBox = await hostPage.getByText('Find My Phone').boundingBox();
      const pingHostBox = await hostPage.getByText('Ping Host Computer').first().boundingBox();
      const sendUrlBox = await hostPage.locator('[data-testid="remote-send-url-card"]').boundingBox();
      const lockedCardBox = await hostPage.locator('[data-testid="locked-host-controls-card"]').boundingBox();
      assert.ok(findPhoneBox && pingHostBox && sendUrlBox && lockedCardBox, 'Expected all main sections to render');
      assert.ok(findPhoneBox.y < pingHostBox.y && pingHostBox.y < sendUrlBox.y, 'Peer utilities should stack in order');
      assert.ok(sendUrlBox.y + sendUrlBox.height <= 800, 'Peer utilities must be above the fold on 1280x800');
      assert.ok(sendUrlBox.y < lockedCardBox.y, 'Locked Host Controls must appear below active peer utilities');

      // Host sees 3 inline switches inside Locked Host Controls
      const lockedSwitches = hostPage.locator('[data-testid="locked-host-controls-toggles"] [role="switch"]');
      assert.equal(await lockedSwitches.count(), 3);
      await runAxe(hostPage, 'Tools tab (Host default, dark)');

      if (captureScreenshots) {
        await hostPage.screenshot({ path: '/tmp/tools-host-default-dark.png', fullPage: true });
      }

      // Security settings shortcut button works
      await hostPage.locator('[data-testid="locked-host-controls-security-link"]').click();
      assert.equal(await hostPage.locator('[data-testid="security-opened-count"]').textContent(), '1');

      // Enabling Remote Input promotes RemoteInputCard into active section and removes it from locked card
      await hostPage.locator('[data-testid="locked-host-control-toggle-allowRemoteInput"]').click();
      assert.equal(await hostPage.locator('[data-testid="locked-host-control-toggle-allowRemoteInput"]').count(), 0);
      assert.equal(await lockedSwitches.count(), 2);
      assert.ok(await hostPage.getByText('Remote Input').first().isVisible());

      // Enabling remaining two removes the Locked Host Controls card completely
      await hostPage.locator('[data-testid="locked-host-control-toggle-allowRemoteMediaControl"]').click();
      await hostPage.locator('[data-testid="locked-host-control-toggle-allowRemoteHostCommands"]').click();
      assert.equal(await hostPage.locator('[data-testid="locked-host-controls-card"]').count(), 0);
    });

    // 2. Default room Tools tab as Remote Peer (desktop light)
    await withPage(browser, { width: 1280, height: 800 }, async (peerPage) => {
      await peerPage.goto(`${baseUrl}?view=tools&isHost=false&theme=light`, { waitUntil: 'networkidle' });
      await peerPage.waitForSelector('[data-testid="locked-host-controls-peer-summary"]');
      assert.equal(await peerPage.locator('[data-testid="locked-host-controls-toggles"]').count(), 0);
      const peerSummary = await peerPage.locator('[data-testid="locked-host-controls-peer-summary"]').textContent();
      assert.ok(
        peerSummary.includes('Remote Input') &&
          peerSummary.includes('Media & Volume') &&
          peerSummary.includes('Remote Host Commands'),
        `Peer summary must list all three disabled host controls, got: ${peerSummary}`
      );
      await runAxe(peerPage, 'Tools tab (Peer default, light)');
      if (captureScreenshots) {
        await peerPage.screenshot({ path: '/tmp/tools-peer-default-light.png', fullPage: true });
      }
    });

    // 3. Mobile viewport check (no horizontal overflow)
    await withPage(browser, { width: 375, height: 812 }, async (mobilePage) => {
      await mobilePage.goto(`${baseUrl}?view=tools&isHost=true&theme=dark`, { waitUntil: 'networkidle' });
      await mobilePage.waitForSelector('[data-testid="locked-host-controls-card"]');
      const overflow = await mobilePage.evaluate(
        () => document.documentElement.scrollWidth > document.documentElement.clientWidth
      );
      assert.equal(overflow, false, 'Mobile Tools tab must not overflow horizontally');
      if (captureScreenshots) {
        await mobilePage.screenshot({ path: '/tmp/tools-host-mobile-dark.png', fullPage: true });
      }
    });

    // 4. Header Room Permissions grid has all 6 switches including Host Commands
    await withPage(browser, { width: 1280, height: 800 }, async (headerPage) => {
      await headerPage.goto(`${baseUrl}?view=header&isHost=true&theme=dark`, { waitUntil: 'networkidle' });
      const expandBtn = headerPage.locator('button[aria-expanded]').first();
      await expandBtn.click();
      const roomTab = headerPage.getByRole('tab', { name: /Room/i });
      await roomTab.click();
      const hostCmdSwitch = headerPage.getByRole('switch', { name: /Host Commands/i });
      await hostCmdSwitch.waitFor({ state: 'visible' });
      assert.equal(await hostCmdSwitch.getAttribute('aria-checked'), 'false');
      await hostCmdSwitch.click();
      assert.equal(await hostCmdSwitch.getAttribute('aria-checked'), 'true');
      const allPermSwitches = headerPage.locator('[role="tabpanel"] [role="switch"]');
      assert.equal(await allPermSwitches.count(), 6, 'Header Room Permissions grid must render all 6 permission switches');
      if (captureScreenshots) {
        await headerPage.screenshot({ path: '/tmp/header-room-permissions-dark.png' });
      }
    });

    // 5. SecurityTabPanel shows 3 switches for Host and 3 read-only status indicators for Peer
    await withPage(browser, { width: 1280, height: 900 }, async (secHostPage) => {
      await secHostPage.goto(`${baseUrl}?view=security&isHost=true&theme=dark`, { waitUntil: 'networkidle' });
      const secSection = secHostPage.locator('[data-testid="remote-host-controls-section"]');
      await secSection.waitFor({ state: 'visible' });
      const secSwitches = secSection.locator('[role="switch"]');
      assert.equal(await secSwitches.count(), 3, 'Host SecurityTabPanel must render 3 remote host control switches');
      assert.equal(await secSwitches.nth(0).getAttribute('aria-checked'), 'false');
      await secSwitches.nth(0).click();
      assert.equal(await secSwitches.nth(0).getAttribute('aria-checked'), 'true');
      await runAxe(secHostPage, 'SecurityTabPanel (Host, dark)', '[data-testid="remote-host-controls-section"]');
      if (captureScreenshots) {
        await secHostPage.screenshot({ path: '/tmp/security-panel-host-dark.png', fullPage: true });
      }
    });

    await withPage(browser, { width: 1280, height: 900 }, async (secPeerPage) => {
      await secPeerPage.goto(`${baseUrl}?view=security&isHost=false&theme=light`, { waitUntil: 'networkidle' });
      const peerSecSection = secPeerPage.locator('[data-testid="remote-host-controls-section"]');
      await peerSecSection.waitFor({ state: 'visible' });
      assert.equal(await peerSecSection.locator('[role="switch"]').count(), 0, 'Peer SecurityTabPanel must not render interactive host control switches');
      assert.equal(await peerSecSection.locator('[data-testid="remote-host-control-status-allowRemoteInput"]').count(), 1);
      assert.equal(await peerSecSection.locator('[data-testid="remote-host-control-status-allowRemoteMediaControl"]').count(), 1);
      assert.equal(await peerSecSection.locator('[data-testid="remote-host-control-status-allowRemoteHostCommands"]').count(), 1);
      await runAxe(secPeerPage, 'SecurityTabPanel (Peer, light)', '[data-testid="remote-host-controls-section"]');
    });

    console.log('PASS: toolsAndHostPermissions.test.mjs');
  } finally {
    await browser.close();
    await viteServer.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
