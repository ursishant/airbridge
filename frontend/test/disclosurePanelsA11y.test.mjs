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
    <title>AirBridge Disclosure Panels Accessibility Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@disclosure-panels-a11y-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { I18nProvider } from '/src/i18n/index.ts';
import { Header } from '/src/components/Header.tsx';
import { FirstRunPairingStage } from '/src/components/FirstRunPairingStage.tsx';
import { TransferTray } from '/src/components/TransferTray.tsx';
import { NetworkTroubleshooterModal } from '/src/components/NetworkTroubleshooterModal.tsx';
import { ActiveLinksDrawer } from '/src/components/ActiveLinksDrawer.tsx';
import { TransferManagerContext } from '/src/hooks/useTransferManager.ts';

const MOCK_SERVER_INFO = {
  primaryIp: '192.168.1.42',
  port: 5050,
  httpsPort: 5443,
  mdnsActive: true,
  localHostname: 'airbridge.local',
  mdnsUrl: 'http://airbridge.local:5050',
  mdnsHttpsUrl: 'https://airbridge.local:5443',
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
    connectedAt: Date.now() - 60000,
    battery: { level: 92, charging: true },
  },
];

const MOCK_ROOM_SETTINGS = {
  roomName: 'AirBridge Room',
  maxParticipants: 0,
  allowUploads: true,
  allowChat: true,
  allowClipboard: true,
};

const MOCK_UI_PREFS = {
  accentColor: 'blue',
  confettiEnabled: false,
  soundEnabled: false,
  compactStage: false,
  language: 'en',
  desktopNotificationsEnabled: false,
  autoClearCompletedTransfers: false,
};

const MOCK_TRANSFER_JOBS = [
  {
    id: 'job-multi-1',
    kind: 'upload',
    label: 'Design Handoff (2 files)',
    status: 'active',
    percent: 45,
    loadedBytes: 450000,
    totalBytes: 1000000,
    speedMBs: 12.4,
    elapsedSecs: 2,
    totalFiles: 2,
    fileIndex: 1,
    canPause: true,
    canCancel: true,
    canRetry: false,
    startedAt: Date.now() - 2000,
    files: [
      {
        fileKey: 'f-1',
        name: 'wireframes.fig',
        relativePath: 'handoff/wireframes.fig',
        size: 500000,
        status: 'completed',
        percent: 100,
      },
      {
        fileKey: 'f-2',
        name: 'specs.pdf',
        relativePath: 'handoff/specs.pdf',
        size: 500000,
        status: 'uploading',
        percent: 45,
      },
    ],
  },
];

const MOCK_TRANSFER_CONTEXT = {
  jobs: MOCK_TRANSFER_JOBS,
  inFlightCount: 1,
  activeUpload: MOCK_TRANSFER_JOBS[0],
  activeUploadPercent: 45,
  activeUploadFileName: 'Design Handoff (2 files)',
  activeUploadSpeedMBs: 12.4,
  activeUploadElapsedSecs: 2,
  enqueueUpload: () => 'job-multi-1',
  enqueueDownload: () => 'dl-1',
  enqueueBatchZipDownload: () => 'zip-1',
  recordCompletedDownload: () => {},
  pauseTransfer: () => {},
  resumeTransfer: () => {},
  cancelTransfer: () => {},
  retryTransfer: () => {},
  retryTransferFile: () => {},
  skipTransferFile: () => {},
  redownloadTransfer: () => {},
  dismissTransfer: () => {},
  clearCompleted: () => {},
  setCallbacks: () => {},
  getActiveDownloadForKey: () => undefined,
};

const now = Date.now();
const MOCK_SHARE_LINKS = [
  {
    id: 'link-pending-1',
    token: 'tok-pending-1',
    sharePath: '/s/tok-pending-1',
    mode: 'send',
    path: 'quarterly-report.pdf',
    name: 'quarterly-report.pdf',
    isDirectory: false,
    size: 245760,
    fileCount: null,
    createdAt: now - 30_000,
    expiresAt: now + 3_600_000,
    expiresIn: '1h',
    requirePin: false,
    pin: null,
    singleUse: false,
    autoAccept: false,
    downloadCount: 0,
    revoked: false,
    pendingRequests: [
      {
        id: 'req-1',
        linkId: 'link-pending-1',
        requesterName: 'Pixel 9 Pro',
        requesterIp: '192.168.1.99',
        action: 'download',
        status: 'pending',
        createdAt: now - 5_000,
        expiresAt: now + 60_000,
      },
    ],
  },
];

function Harness() {
  const params = new URLSearchParams(window.location.search);
  const view = params.get('view') || 'header';

  if (view === 'header') {
    return React.createElement(
      'div',
      { className: 'min-h-screen pt-24 px-6', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
      React.createElement(Header, {
        isConnected: true,
        connectionState: 'connected',
        devices: MOCK_DEVICES,
        myDeviceId: 'dev-host',
        serverInfo: MOCK_SERVER_INFO,
        deviceName: 'MacBook Pro',
        roomSettings: MOCK_ROOM_SETTINGS,
        uiPrefs: MOCK_UI_PREFS,
        officeSecurityEnabled: true,
        officePin: '1234',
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
      }),
      React.createElement('main', { className: 'max-w-xl mx-auto' }, React.createElement('h1', null, 'Header View'))
    );
  }

  if (view === 'first-run') {
    return React.createElement(
      'main',
      { className: 'min-h-screen p-6 max-w-4xl mx-auto', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
      React.createElement(FirstRunPairingStage, {
        serverInfo: MOCK_SERVER_INFO,
        officeSecurityEnabled: true,
        officePin: '1234',
        onSkipToDropzone: () => {},
        onOpenDiagnostics: () => {},
        onOpenOnTheGo: () => {},
        showToast: () => {},
      })
    );
  }

  if (view === 'transfer-tray') {
    return React.createElement(
      TransferManagerContext.Provider,
      { value: MOCK_TRANSFER_CONTEXT },
      React.createElement(
        'main',
        { className: 'min-h-screen p-6', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
        React.createElement('h1', null, 'Transfer Tray View'),
        React.createElement(TransferTray, { autoClearCompleted: false })
      )
    );
  }

  if (view === 'troubleshooter') {
    return React.createElement(
      'main',
      { className: 'min-h-screen p-6', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
      React.createElement('h1', null, 'Troubleshooter View'),
      React.createElement(NetworkTroubleshooterModal, {
        isOpen: true,
        onClose: () => {},
        isConnected: true,
        connectionState: 'connected',
        lastCloseEvent: null,
        serverInfo: MOCK_SERVER_INFO,
        onReconnect: () => {},
        onOpenOnTheGo: () => {},
        showToast: () => {},
      })
    );
  }

  if (view === 'active-links') {
    return React.createElement(
      'main',
      { className: 'min-h-screen p-6', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
      React.createElement('h1', null, 'Active Links View'),
      React.createElement(ActiveLinksDrawer, {
        isOpen: true,
        onClose: () => {},
        links: MOCK_SHARE_LINKS,
        serverInfo: MOCK_SERVER_INFO,
        onEditLink: () => {},
        onRevokeLink: async () => true,
        onDecideRequest: async () => true,
        showToast: () => {},
      })
    );
  }

  return null;
}

createRoot(document.getElementById('root')).render(
  React.createElement(
    LazyMotion,
    { features: domAnimation, strict: true },
    React.createElement(I18nProvider, null, React.createElement(Harness))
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
  for (const candidate of ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']) {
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

async function inspectControlledPanel(buttonLocator) {
  return buttonLocator.evaluate((btn) => {
    const controlsId = btn.getAttribute('aria-controls');
    const expanded = btn.getAttribute('aria-expanded');
    const panel = controlsId ? document.getElementById(controlsId) : null;
    if (!panel) {
      return { controlsId, expanded, exists: false };
    }
    const focusableSelector =
      'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
    const focusableCount = panel.querySelectorAll(focusableSelector).length;
    const display = window.getComputedStyle(panel).display;
    return {
      controlsId,
      expanded,
      exists: true,
      hidden: panel.hidden,
      hasHiddenAttr: panel.hasAttribute('hidden'),
      display,
      focusableCount,
    };
  });
}

async function testHeaderDisclosures(browser, baseUrl) {
  console.log('Testing Header Dynamic Island and Quick QR aria-controls & hidden state...');
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();
    let ticketRequests = 0;
    await page.route('**/api/office/join-ticket', async (route) => {
      ticketRequests += 1;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ success: true, ticket: 'tkt_header_1', expiresInMs: 300000 }),
      });
    });

    await page.goto(`${baseUrl}/disclosure-panels-a11y.html?view=header`, { waitUntil: 'domcontentloaded' });
    const islandToggles = page.locator('header button[aria-expanded]');
    await islandToggles.first().waitFor({ state: 'visible', timeout: 5000 });
    assert.equal(await islandToggles.count(), 2, 'Expected 2 Dynamic Island toggle buttons');

    // Collapsed state: both island toggles resolve to the same hidden panel, 0 focusables, 0 ticket requests
    for (let i = 0; i < 2; i += 1) {
      const state = await inspectControlledPanel(islandToggles.nth(i));
      assert.equal(state.exists, true, `Header toggle ${i} aria-controls must resolve while collapsed`);
      assert.equal(state.expanded, 'false');
      assert.equal(state.hidden, true, 'Collapsed Dynamic Island panel must have hidden=true');
      assert.equal(state.display, 'none', 'Collapsed Dynamic Island panel must have display: none');
      assert.equal(state.focusableCount, 0, 'Collapsed Dynamic Island panel must contain no focusable controls');
    }
    assert.equal(ticketRequests, 0, 'Collapsed Dynamic Island must not fetch join ticket');

    // Expand Dynamic Island: panel is visible; Quick QR toggle resolves to hidden panel; still 0 ticket requests
    await islandToggles.first().click();
    const expandedIsland = await inspectControlledPanel(islandToggles.first());
    assert.equal(expandedIsland.exists, true);
    assert.equal(expandedIsland.expanded, 'true');
    assert.equal(expandedIsland.hidden, false);

    const qrToggle = page.getByRole('button', { name: /Quick QR|Hide QR/i });
    await qrToggle.waitFor({ state: 'visible' });
    const collapsedQr = await inspectControlledPanel(qrToggle);
    assert.equal(collapsedQr.exists, true, 'Quick QR aria-controls must resolve while collapsed');
    assert.equal(collapsedQr.expanded, 'false');
    assert.equal(collapsedQr.hidden, true, 'Collapsed Quick QR panel must have hidden=true');
    assert.equal(collapsedQr.display, 'none', 'Collapsed Quick QR panel must have display: none');
    assert.equal(collapsedQr.focusableCount, 0, 'Collapsed Quick QR panel must contain no focusable controls');
    assert.equal(ticketRequests, 0, 'Expanding Dynamic Island without Quick QR must not fetch join ticket');

    // Expand Quick QR: panel becomes visible and fetches ticket
    await qrToggle.click();
    const expandedQr = await inspectControlledPanel(qrToggle);
    assert.equal(expandedQr.exists, true);
    assert.equal(expandedQr.expanded, 'true');
    assert.equal(expandedQr.hidden, false);
    await page.waitForFunction(() => Boolean(document.querySelector('svg[aria-label*="QR"]')), { timeout: 5000 });
    assert.ok(ticketRequests >= 1, 'Expanding Quick QR should fetch join ticket');

    await maybeScreenshot(page, 'disclosure-header-quick-qr-open.png');

    // Collapse Quick QR and collapse Dynamic Island
    await qrToggle.click();
    const recollapsedQr = await inspectControlledPanel(qrToggle);
    assert.equal(recollapsedQr.exists, true);
    assert.equal(recollapsedQr.hidden, true);
    assert.equal(recollapsedQr.focusableCount, 0);

    const requestsBeforeCollapse = ticketRequests;
    await islandToggles.nth(1).click();
    const recollapsedIsland = await inspectControlledPanel(islandToggles.nth(1));
    assert.equal(recollapsedIsland.exists, true);
    assert.equal(recollapsedIsland.hidden, true);
    assert.equal(recollapsedIsland.focusableCount, 0);
    assert.equal(ticketRequests, requestsBeforeCollapse, 'Collapsing Dynamic Island must not fetch extra tickets');

    console.log('  [PASS] Header Dynamic Island & Quick QR disclosures');
  } finally {
    await context.close();
  }
}

async function testFirstRunRecoveryDisclosure(browser, baseUrl) {
  console.log('Testing FirstRunPairingStage recovery drawer aria-controls & hidden state...');
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();
    await page.route('**/api/office/join-ticket', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ success: true, ticket: 'tkt_firstrun_1', expiresInMs: 300000 }),
      });
    });
    await page.route('**/api/office/pairing-code', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ success: true, code: '482917', expiresInMs: 272000, expiresAt: Date.now() + 272000 }),
      });
    });

    await page.goto(`${baseUrl}/disclosure-panels-a11y.html?view=first-run`, { waitUntil: 'domcontentloaded' });
    const toggle = page.getByTestId('first-run-recovery-toggle');
    await toggle.waitFor({ state: 'visible', timeout: 5000 });

    // Initially expanded (FirstRunPairingStage defaults isRecoveryOpen=true)
    const initial = await inspectControlledPanel(toggle);
    assert.equal(initial.exists, true);
    assert.equal(initial.expanded, 'true');
    assert.equal(initial.hidden, false);
    assert.ok(initial.focusableCount > 0, 'Expanded recovery panel should contain focusable controls');

    // Collapse -> still exists in DOM with hidden=true and 0 focusable controls
    await toggle.click();
    const collapsed = await inspectControlledPanel(toggle);
    assert.equal(collapsed.exists, true, 'Recovery toggle aria-controls must resolve while collapsed');
    assert.equal(collapsed.expanded, 'false');
    assert.equal(collapsed.hidden, true);
    assert.equal(collapsed.display, 'none');
    assert.equal(collapsed.focusableCount, 0);

    // Re-expand -> hidden=false
    await toggle.click();
    const expanded = await inspectControlledPanel(toggle);
    assert.equal(expanded.exists, true);
    assert.equal(expanded.expanded, 'true');
    assert.equal(expanded.hidden, false);

    console.log('  [PASS] FirstRunPairingStage recovery disclosure');
  } finally {
    await context.close();
  }
}

async function testTransferTrayDisclosures(browser, baseUrl) {
  console.log('Testing TransferTray list and per-job file drawer aria-controls & hidden state...');
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();
    await page.goto(`${baseUrl}/disclosure-panels-a11y.html?view=transfer-tray`, { waitUntil: 'domcontentloaded' });

    const trayToggle = page.locator('button[aria-controls="transfer-tray-list"]');
    await trayToggle.waitFor({ state: 'visible', timeout: 5000 });

    // Tray starts expanded; per-job file drawer starts collapsed for an active job
    const expandedTray = await inspectControlledPanel(trayToggle);
    assert.equal(expandedTray.exists, true);
    assert.equal(expandedTray.expanded, 'true');
    assert.equal(expandedTray.hidden, false);

    const jobToggle = page.getByTestId('transfer-job-toggle');
    await jobToggle.waitFor({ state: 'visible' });
    const collapsedDrawer = await inspectControlledPanel(jobToggle);
    assert.equal(collapsedDrawer.exists, true, 'Per-job toggle aria-controls must resolve while collapsed');
    assert.equal(collapsedDrawer.expanded, 'false');
    assert.equal(collapsedDrawer.hidden, true);
    assert.equal(collapsedDrawer.display, 'none');
    assert.equal(collapsedDrawer.focusableCount, 0);

    // Expand per-job drawer
    await jobToggle.click();
    const expandedDrawer = await inspectControlledPanel(jobToggle);
    assert.equal(expandedDrawer.exists, true);
    assert.equal(expandedDrawer.expanded, 'true');
    assert.equal(expandedDrawer.hidden, false);
    assert.equal(await page.getByTestId('transfer-file-drawer').count(), 1);

    await maybeScreenshot(page, 'disclosure-transfer-tray-open.png');

    // Collapse per-job drawer
    await jobToggle.click();
    const recollapsedDrawer = await inspectControlledPanel(jobToggle);
    assert.equal(recollapsedDrawer.exists, true);
    assert.equal(recollapsedDrawer.hidden, true);
    assert.equal(recollapsedDrawer.focusableCount, 0);

    // Collapse entire tray -> #transfer-tray-list remains mounted with hidden=true and 0 focusables
    await trayToggle.click();
    const collapsedTray = await inspectControlledPanel(trayToggle);
    assert.equal(collapsedTray.exists, true, 'Tray toggle aria-controls must resolve while collapsed');
    assert.equal(collapsedTray.expanded, 'false');
    assert.equal(collapsedTray.hidden, true);
    assert.equal(collapsedTray.display, 'none');
    assert.equal(collapsedTray.focusableCount, 0);

    console.log('  [PASS] TransferTray disclosures');
  } finally {
    await context.close();
  }
}

async function testNetworkTroubleshooterLogsDisclosure(browser, baseUrl) {
  console.log('Testing NetworkTroubleshooterModal logs drawer aria-controls & hidden state...');
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();
    await page.route('**/api/diagnostics', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: true,
          timestamp: Date.now(),
          hostname: 'host-mac',
          platform: 'darwin',
          os: 'macOS',
          isHost: true,
          ports: { http: 5050, https: 5443 },
          primaryIp: '192.168.1.42',
          interfaces: [
            {
              interface: 'en0',
              address: '192.168.1.42',
              isWifi: true,
              isEthernet: false,
              isHotspot: false,
              isVirtual: false,
              isVpn: false,
              isPrimary: true,
            },
          ],
          websocket: { activeClients: 1, uniqueDevices: 1, maxClients: 20 },
        }),
      });
    });
    await page.route('**/api/info', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ primaryIp: '192.168.1.42', port: 5050, isHost: true, allIps: [] }),
      });
    });
    await page.route('**/api/office/security-audit**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ events: [] }),
      });
    });

    await page.goto(`${baseUrl}/disclosure-panels-a11y.html?view=troubleshooter`, { waitUntil: 'domcontentloaded' });
    const logsToggle = page.getByRole('button', { name: /Recent Connection Logs/i });
    await logsToggle.waitFor({ state: 'visible', timeout: 5000 });

    // Initially expanded -> #logsPanelId exists with hidden=false
    const initial = await inspectControlledPanel(logsToggle);
    assert.equal(initial.exists, true, 'Logs toggle aria-controls must resolve while expanded');
    assert.equal(initial.expanded, 'true');
    assert.equal(initial.hidden, false);

    // Collapse -> #logsPanelId remains mounted with hidden=true, display: none, and 0 focusable controls
    await logsToggle.click();
    const collapsed = await inspectControlledPanel(logsToggle);
    assert.equal(collapsed.exists, true, 'Logs toggle aria-controls must resolve while collapsed');
    assert.equal(collapsed.expanded, 'false');
    assert.equal(collapsed.hidden, true);
    assert.equal(collapsed.display, 'none');
    assert.equal(collapsed.focusableCount, 0);

    // Re-expand -> hidden=false
    await logsToggle.click();
    const reexpanded = await inspectControlledPanel(logsToggle);
    assert.equal(reexpanded.exists, true);
    assert.equal(reexpanded.expanded, 'true');
    assert.equal(reexpanded.hidden, false);

    console.log('  [PASS] NetworkTroubleshooterModal logs disclosure');
  } finally {
    await context.close();
  }
}

async function testActiveLinksPendingRequestsGroupRole(browser, baseUrl) {
  console.log('Testing ActiveLinksDrawer pending requests role="group" and axe compliance...');
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();
    await page.goto(`${baseUrl}/disclosure-panels-a11y.html?view=active-links`, { waitUntil: 'domcontentloaded' });

    const group = page.getByRole('group', { name: /Pending requests for quarterly-report\.pdf/i });
    await group.waitFor({ state: 'visible', timeout: 5000 });
    assert.equal(await group.getAttribute('role'), 'group');

    await maybeScreenshot(page, 'disclosure-active-links-pending-group.png');

    const axeResult = await new AxeBuilder({ page })
      .withRules(['aria-prohibited-attr', 'aria-roles', 'aria-valid-attr', 'aria-valid-attr-value'])
      .analyze();
    assert.equal(
      axeResult.violations.length,
      0,
      `Expected 0 axe violations on ActiveLinksDrawer pending requests group, got: ${JSON.stringify(axeResult.violations, null, 2)}`
    );

    console.log('  [PASS] ActiveLinksDrawer pending requests role="group"');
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
      hmr: false,
    },
    plugins: [
      {
        name: 'airbridge-disclosure-panels-a11y-harness',
        configureServer(devServer) {
          devServer.middlewares.use(async (req, res, next) => {
            if (req.url && req.url.split('?')[0] === '/disclosure-panels-a11y.html') {
              const transformed = await devServer.transformIndexHtml(req.url, HARNESS_HTML);
              res.setHeader('Content-Type', 'text/html');
              res.end(transformed);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/@disclosure-panels-a11y-harness') return '\0disclosure-panels-a11y-harness';
          return null;
        },
        load(id) {
          if (id === '\0disclosure-panels-a11y-harness') return HARNESS_ENTRY;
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
    ...(executablePath ? { executablePath } : {}),
    args: ['--no-sandbox', '--disable-gpu'],
  });

  try {
    await testHeaderDisclosures(browser, baseUrl);
    await testFirstRunRecoveryDisclosure(browser, baseUrl);
    await testTransferTrayDisclosures(browser, baseUrl);
    await testNetworkTroubleshooterLogsDisclosure(browser, baseUrl);
    await testActiveLinksPendingRequestsGroupRole(browser, baseUrl);
  } finally {
    await browser.close();
    await server.close();
  }

  console.log('\nAll disclosure panel and ActiveLinksDrawer accessibility tests passed.');
}

main().catch((err) => {
  console.error('Disclosure panels accessibility test failed:', err);
  process.exit(1);
});
