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
    <title>AirBridge ARIA Primitives &amp; Axe Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@aria-primitives-axe-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React, { useState, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { I18nProvider } from '/src/i18n/index.ts';
import { LiveAnnouncerProvider } from '/src/components/LiveAnnouncer.tsx';
import { FileTransfer } from '/src/components/FileTransfer.tsx';
import { FolderBrowser } from '/src/components/FolderBrowser.tsx';
import { VaultItemActionBar } from '/src/components/VaultItemActionBar.tsx';
import { Header } from '/src/components/Header.tsx';
import { RoomDirectoryCard } from '/src/components/RoomDirectoryCard.tsx';
import { OfficeSecuritySettingsModal } from '/src/components/OfficeSecuritySettingsModal.tsx';
import { TransferManagerContext } from '/src/hooks/useTransferManager.ts';

const MOCK_TRANSFER_MANAGER = {
  jobs: [],
  activeCount: 0,
  queuedCount: 0,
  pausedCount: 0,
  completedCount: 0,
  failedCount: 0,
  enqueueUpload: () => 'job-1',
  enqueueDownload: () => 'job-1',
  enqueueBatchZipDownload: () => 'job-1',
  recordCompletedDownload: () => 'job-1',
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

const POPULATED_VAULT_FILES = [
  { name: 'Design_Assets', size: 4820000, isDirectory: true, fileCount: 12 },
  { name: 'quarterly-report.pdf', size: 1245184, isDirectory: false },
  { name: 'architecture-notes.txt', size: 18432, isDirectory: false },
  { name: 'secrets-backup.zip.airbridge.enc', size: 524288, isDirectory: false },
  { name: 'firmware-image.bin', size: 2097152, isDirectory: false },
];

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
  downloadsDir: '/tmp/airbridge-vault',
  tlsFingerprint: 'AA:BB:CC:DD:EE:FF:11:22:33:44:55:66',
  allIps: [{ address: '192.168.1.42', interface: 'en0', isWifi: true }],
};

function useThemeClass(theme) {
  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
  }, [theme]);
}

function PopulatedVaultHarness({ theme, viewMode }) {
  useThemeClass(theme);
  return React.createElement(
    TransferManagerContext,
    { value: MOCK_TRANSFER_MANAGER },
    React.createElement(
      'main',
      {
        className: 'min-h-screen p-6 max-w-4xl mx-auto',
        style: { background: 'var(--surface)', color: 'var(--text-primary)' },
      },
      React.createElement('h1', { className: 'sr-only' }, 'Populated Shared Vault'),
      React.createElement(FileTransfer, {
        isMac: true,
        serverInfo: MOCK_SERVER_INFO,
        files: POPULATED_VAULT_FILES,
        defaultFileView: viewMode === 'grid' ? 'grid' : 'table',
        onOptimisticRemove: () => {},
        onRefreshFiles: () => {},
        autoReceiveDrops: false,
        onToggleAutoReceiveDrops: () => {},
        mobileTurboParallel: false,
        onToggleMobileTurboParallel: () => {},
        showToast: () => {},
      })
    )
  );
}

function FolderBrowserHarness({ theme }) {
  useThemeClass(theme);
  return React.createElement(
    TransferManagerContext,
    { value: MOCK_TRANSFER_MANAGER },
    React.createElement(
      'main',
      {
        className: 'min-h-screen p-6 max-w-2xl mx-auto',
        style: { background: 'var(--surface)', color: 'var(--text-primary)' },
      },
      React.createElement('h1', { className: 'sr-only' }, 'Folder Browser'),
      React.createElement(FolderBrowser, {
        folder: {
          name: 'ProjectDocs',
          archivePath: '/api/download-folder/ProjectDocs',
          totalBytes: 512000,
          files: [
            { name: 'report.pdf', size: 200000, path: '/uploads/ProjectDocs/report.pdf', isDirectory: false },
            { name: 'notes.txt', size: 162000, path: '/uploads/ProjectDocs/notes.txt', isDirectory: false },
            { name: 'archive.bin', size: 150000, path: '/uploads/ProjectDocs/archive.bin', isDirectory: false },
          ],
        },
        getActiveDownload: () => undefined,
        localDownloadTimings: {},
        onBack: () => {},
        onUpdateFolder: () => {},
        onDownload: () => {},
        onPreviewFile: () => {},
        onDecryptFile: () => {},
      })
    )
  );
}

function DecryptProgressHarness({ theme }) {
  useThemeClass(theme);
  const [stage, setStage] = useState('downloading');
  return React.createElement(
    'main',
    {
      className: 'min-h-screen p-6 max-w-md mx-auto space-y-4',
      style: { background: 'var(--surface)', color: 'var(--text-primary)' },
    },
    React.createElement('h1', { className: 'sr-only' }, 'Decrypt Progress Harness'),
    React.createElement(
      'button',
      {
        type: 'button',
        onClick: () => setStage((prev) => (prev === 'downloading' ? 'decrypting' : 'downloading')),
      },
      'Toggle Decrypt Stage'
    ),
    React.createElement(
      'div',
      { className: 'rounded-2xl p-4 border', style: { borderColor: 'var(--border)' } },
      React.createElement(VaultItemActionBar, {
        layout: 'grid',
        itemName: 'secrets-backup.zip.airbridge.enc',
        shareRelPath: 'secrets-backup.zip.airbridge.enc',
        isDirectory: false,
        isEncrypted: true,
        canPreview: false,
        isDecrypting: true,
        decryptStage: stage,
        decryptProgress: { loaded: 325058, total: 524288, percent: 62 },
        onDecrypt: () => {},
        onDownloadEncrypted: () => {},
        onDelete: () => {},
      })
    )
  );
}

function HeaderHarness({ theme }) {
  useThemeClass(theme);
  const [roomSettings, setRoomSettings] = useState({
    roomName: 'AirBridge Room',
    maxParticipants: 0,
    allowUploads: true,
    allowChat: true,
    allowClipboard: true,
  });
  const [uiPrefs, setUiPrefs] = useState({
    accentColor: 'blue',
    confettiEnabled: false,
    soundEnabled: false,
    compactStage: false,
    language: 'auto',
    desktopNotificationsEnabled: false,
    autoClearCompletedTransfers: false,
  });

  return React.createElement(
    'main',
    {
      className: 'min-h-screen pt-24 px-6',
      style: { background: 'var(--surface)', color: 'var(--text-primary)' },
    },
    React.createElement('h1', { className: 'sr-only' }, 'Header Controls'),
    React.createElement(Header, {
      isConnected: true,
      connectionState: 'connected',
      devices: [
        {
          id: 'dev-host',
          name: 'MacBook Pro',
          os: 'macOS',
          connectedAt: Date.now() - 60000,
          battery: { level: 92, charging: true },
        },
      ],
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
      onOpenSecurity: () => {},
      onOpenCommandPalette: () => {},
      onOpenTextModal: () => {},
      onKickDevice: () => {},
      clipboard: [],
      fileCount: 0,
      chatUnreadCount: 0,
      toast: null,
      onDismissToast: () => {},
    })
  );
}

function RoomDirectoryHarness({ theme }) {
  useThemeClass(theme);
  const entries = [
    {
      deviceId: 'dev-pinned-1',
      lastKnownName: 'Studio iPad',
      roomAlias: '',
      os: 'iOS',
      deviceType: 'tablet',
      isOnline: true,
      isPinned: true,
      lastSeenAt: Date.now(),
    },
  ];
  return React.createElement(
    'main',
    {
      className: 'min-h-screen p-6 max-w-3xl mx-auto',
      style: { background: 'var(--surface)', color: 'var(--text-primary)' },
    },
    React.createElement('h1', { className: 'sr-only' }, 'Room Directory'),
    React.createElement(RoomDirectoryCard, {
      entries,
      isHost: true,
      myDeviceId: 'dev-host',
      isConnected: true,
      onUpdateEntry: async () => false,
    })
  );
}

function SettingsModalHarness({ theme }) {
  useThemeClass(theme);
  return React.createElement(
    'main',
    {
      className: 'min-h-screen p-6',
      style: { background: 'var(--surface)', color: 'var(--text-primary)' },
    },
    React.createElement('h1', { className: 'sr-only' }, 'Office Security Settings'),
    React.createElement(OfficeSecuritySettingsModal, {
      isOpen: true,
      onClose: () => {},
      officeSecurityEnabled: false,
      officePin: '1234',
      serverUrl: 'http://192.168.1.42:5050',
      serverInfo: MOCK_SERVER_INFO,
      roomSettings: { maxParticipants: 0, requireReceiveReview: false },
      onUpdateVaultDestination: async (destination) => {
        if (destination.includes('invalid')) {
          return { ok: false, error: 'Directory does not exist or is not writable' };
        }
        return { ok: true, downloadsDir: destination };
      },
      onConfigureSecurity: async () => true,
      showToast: () => {},
    })
  );
}

function HarnessApp() {
  const params = new URLSearchParams(window.location.search);
  const view = params.get('view') || 'populated-vault';
  const theme = params.get('theme') === 'light' ? 'light' : 'dark';
  const viewMode = params.get('viewMode') === 'grid' ? 'grid' : 'list';

  if (view === 'populated-vault') {
    return React.createElement(PopulatedVaultHarness, { theme, viewMode });
  }
  if (view === 'folder-browser') {
    return React.createElement(FolderBrowserHarness, { theme });
  }
  if (view === 'decrypt-progress') {
    return React.createElement(DecryptProgressHarness, { theme });
  }
  if (view === 'header') {
    return React.createElement(HeaderHarness, { theme });
  }
  if (view === 'room-directory') {
    return React.createElement(RoomDirectoryHarness, { theme });
  }
  return React.createElement(SettingsModalHarness, { theme });
}

createRoot(document.getElementById('root')).render(
  React.createElement(
    I18nProvider,
    null,
    React.createElement(
      LiveAnnouncerProvider,
      null,
      React.createElement(
        LazyMotion,
        { features: domAnimation, strict: true },
        React.createElement(HarnessApp)
      )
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

async function maybeScreenshot(page, filename) {
  const dir = process.env.A11Y_SCREENSHOT_DIR;
  if (!dir) return;
  fs.mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: path.join(dir, filename), fullPage: true });
}

async function runAxeLabelInNameAudit(page, label) {
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();

  const labelMismatch = results.violations.filter((v) => v.id === 'label-content-name-mismatch');
  assert.equal(
    labelMismatch.length,
    0,
    `${label}: expected 0 label-content-name-mismatch violations, found ${labelMismatch.length}: ${JSON.stringify(
      labelMismatch.map((v) => v.nodes.map((n) => ({ html: n.html, summary: n.failureSummary })))
    )}`
  );
  return results;
}

async function testPopulatedVaultViews(browser, baseUrl) {
  for (const theme of ['dark', 'light']) {
    const viewName = `new-${theme}-populated-vault`;
    console.log(`Testing ${viewName} (list & grid views + axe label-content-name-mismatch)...`);
    const context = await browser.newContext({
      viewport: { width: 1280, height: 900 },
      reducedMotion: 'reduce',
    });

    try {
      const page = await context.newPage();
      await page.route('**/api/share-links*', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ links: [] }),
        });
      });
      await page.goto(`${baseUrl}/aria-primitives-axe.html?view=populated-vault&theme=${theme}&viewMode=list`);
      await page.getByText('quarterly-report.pdf').waitFor({ state: 'visible', timeout: 5000 });

      await runAxeLabelInNameAudit(page, `${viewName}-list`);
      await maybeScreenshot(page, `${viewName}.png`);

      // Verify InteractiveSurface list row button uses visible filename without overriding aria-label
      const pdfButton = page.locator('button', { hasText: 'quarterly-report.pdf' }).first();
      assert.equal(
        await pdfButton.getAttribute('aria-label'),
        null,
        `${viewName}: list InteractiveSurface should not override visible filename with aria-label`
      );
      const describedBy = await pdfButton.getAttribute('aria-describedby');
      assert.ok(describedBy, `${viewName}: list InteractiveSurface should expose metadata via aria-describedby`);
      const metaEl = page.locator(`[id="${describedBy}"]`);
      assert.equal(await metaEl.getAttribute('aria-hidden'), 'true');
      assert.match((await metaEl.textContent()) || '', /PDF/i);

      // Verify table selection toggle button exposes type="button", aria-pressed, and aria-hidden icon
      const selectBtn = page.getByRole('button', { name: 'Select', exact: true }).first();
      assert.equal(await selectBtn.getAttribute('type'), 'button');
      assert.equal(await selectBtn.getAttribute('aria-pressed'), 'false');
      assert.equal(await selectBtn.locator('svg').getAttribute('aria-hidden'), 'true');
      await selectBtn.click();
      const deselectBtn = page.getByRole('button', { name: 'Deselect', exact: true }).first();
      assert.equal(await deselectBtn.getAttribute('aria-pressed'), 'true');
      assert.equal(await deselectBtn.locator('svg').getAttribute('aria-hidden'), 'true');

      // Switch to grid view and verify axe + grid selection toggle + decorative badge aria-hidden
      await page.goto(`${baseUrl}/aria-primitives-axe.html?view=populated-vault&theme=${theme}&viewMode=grid`);
      await page.getByText('quarterly-report.pdf').waitFor({ state: 'visible', timeout: 5000 });

      await runAxeLabelInNameAudit(page, `${viewName}-grid`);

      const gridSelectBtn = page.getByRole('button', { name: 'Select', exact: true }).first();
      assert.equal(await gridSelectBtn.getAttribute('type'), 'button');
      assert.equal(await gridSelectBtn.getAttribute('aria-pressed'), 'false');
      assert.equal(await gridSelectBtn.locator('svg').getAttribute('aria-hidden'), 'true');
      await gridSelectBtn.click();
      const gridDeselectBtn = page.getByRole('button', { name: 'Deselect', exact: true }).first();
      assert.equal(await gridDeselectBtn.getAttribute('aria-pressed'), 'true');

      // Verify fallback emblem badge inside grid InteractiveSurface has aria-hidden="true"
      const folderPreviewBtn = page.getByRole('button', { name: 'Open folder Design_Assets' });
      const badgeSpans = folderPreviewBtn.locator('span[aria-hidden="true"]');
      assert.ok((await badgeSpans.count()) >= 2, `${viewName}: decorative emblem icon and badge should be aria-hidden`);
    } finally {
      await context.close();
    }
  }
}

async function testFolderBrowserViews(browser, baseUrl) {
  for (const theme of ['dark', 'light']) {
    const viewName = `new-${theme}-folder-browser`;
    console.log(`Testing ${viewName} (axe label-content-name-mismatch + visible-label naming)...`);
    const context = await browser.newContext({
      viewport: { width: 1280, height: 900 },
      reducedMotion: 'reduce',
    });

    try {
      const page = await context.newPage();
      await page.goto(`${baseUrl}/aria-primitives-axe.html?view=folder-browser&theme=${theme}`);
      await page.getByText('report.pdf').waitFor({ state: 'visible', timeout: 5000 });

      await runAxeLabelInNameAudit(page, viewName);
      await maybeScreenshot(page, `${viewName}.png`);

      const previewBtn = page.locator('button', { hasText: 'report.pdf' }).first();
      assert.equal(
        await previewBtn.getAttribute('aria-label'),
        null,
        `${viewName}: FolderBrowser InteractiveSurface should not override visible filename with aria-label`
      );
      const describedBy = await previewBtn.getAttribute('aria-describedby');
      assert.ok(describedBy, `${viewName}: FolderBrowser InteractiveSurface should expose metadata via aria-describedby`);
      const metaEl = page.locator(`[id="${describedBy}"]`);
      assert.equal(await metaEl.getAttribute('aria-hidden'), 'true');
    } finally {
      await context.close();
    }
  }
}

async function testDecryptProgressBar(browser, baseUrl) {
  console.log('Testing decrypt ProgressBar ARIA attributes...');
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    reducedMotion: 'reduce',
  });

  try {
    const page = await context.newPage();
    await page.goto(`${baseUrl}/aria-primitives-axe.html?view=decrypt-progress&theme=dark`);
    const progressbar = page.getByRole('progressbar');
    await progressbar.waitFor({ state: 'visible', timeout: 5000 });

    assert.equal(await progressbar.getAttribute('aria-valuemin'), '0');
    assert.equal(await progressbar.getAttribute('aria-valuemax'), '100');
    assert.equal(await progressbar.getAttribute('aria-valuenow'), '62');
    assert.match((await progressbar.getAttribute('aria-valuetext')) || '', /62%/);

    await page.getByRole('button', { name: 'Toggle Decrypt Stage' }).click();
    assert.equal(await progressbar.getAttribute('aria-valuenow'), '100');
    assert.match((await progressbar.getAttribute('aria-valuetext')) || '', /Decrypting/i);
  } finally {
    await context.close();
  }
}

async function testHeaderAndCustomizeSemantics(browser, baseUrl) {
  console.log('Testing Header Room Limit group, Accent Color swatches, and live settings search status...');
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    reducedMotion: 'reduce',
  });

  try {
    const page = await context.newPage();
    await page.goto(`${baseUrl}/aria-primitives-axe.html?view=header&theme=dark`);

    // Expand Dynamic Island
    const expandBtn = page.locator('button[aria-expanded]').first();
    await expandBtn.waitFor({ state: 'visible', timeout: 5000 });
    await expandBtn.click();

    // Switch to Room & Limit tab
    const roomTab = page.getByRole('tab', { name: /Room/i });
    await roomTab.click();

    const limitGroup = page.locator('[role="group"][aria-labelledby]').first();
    await limitGroup.waitFor({ state: 'visible', timeout: 5000 });
    const limitLabelId = await limitGroup.getAttribute('aria-labelledby');
    assert.ok(limitLabelId, 'Room Limit group should have aria-labelledby');
    const limitLabelText = await page.locator(`[id="${limitLabelId}"]`).textContent();
    assert.ok(limitLabelText && limitLabelText.trim().length > 0, 'Room Limit label should have text');

    const unlimitedPreset = limitGroup.getByRole('button', { name: 'Unlimited' });
    const fivePreset = limitGroup.getByRole('button', { name: '5', exact: true });
    assert.equal(await unlimitedPreset.getAttribute('aria-pressed'), 'true');
    assert.equal(await fivePreset.getAttribute('aria-pressed'), 'false');

    await fivePreset.click();
    assert.equal(await fivePreset.getAttribute('aria-pressed'), 'true');
    assert.equal(await unlimitedPreset.getAttribute('aria-pressed'), 'false');

    // Switch to Customize tab
    const customizeTab = page.getByRole('tab', { name: /Customize/i });
    await customizeTab.click();

    const accentGroup = page.locator('[role="group"][aria-labelledby]').first();
    await accentGroup.waitFor({ state: 'visible', timeout: 5000 });
    const accentLabelId = await accentGroup.getAttribute('aria-labelledby');
    assert.ok(accentLabelId, 'Accent Color swatch group should have aria-labelledby');
    assert.match((await page.locator(`[id="${accentLabelId}"]`).textContent()) || '', /Accent/i);

    const activeSwatch = accentGroup.locator('button[aria-pressed="true"]');
    assert.equal(await activeSwatch.count(), 1, 'Exactly one Accent Color swatch should be pressed');
    assert.equal(
      await activeSwatch.locator('svg').getAttribute('aria-hidden'),
      'true',
      'Active Accent Color Check icon should have aria-hidden="true"'
    );

    // Live settings search status region
    const statusRegion = page.getByTestId('customize-search-status');
    assert.equal(await statusRegion.getAttribute('role'), 'status');
    assert.equal(await statusRegion.getAttribute('aria-live'), 'polite');

    const searchInput = page.getByRole('textbox', { name: /Find a setting/i });
    await searchInput.fill('chat');
    await page.waitForFunction(
      () => {
        const el = document.querySelector('[data-testid="customize-search-status"]');
        return Boolean(el && /matching setting/i.test(el.textContent || ''));
      },
      { timeout: 3000 }
    );

    await searchInput.fill('zzzz-no-match');
    await page.waitForFunction(
      () => {
        const el = document.querySelector('[data-testid="customize-search-status"]');
        return Boolean(el && /No matching settings/i.test(el.textContent || ''));
      },
      { timeout: 3000 }
    );

    await maybeScreenshot(page, 'header-customize-search.png');
  } finally {
    await context.close();
  }
}

async function testRoomDirectoryPinnedBadgeAndAliasError(browser, baseUrl) {
  console.log('Testing RoomDirectoryCard pinned badge role="img" and alias error linkage...');
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    reducedMotion: 'reduce',
  });

  try {
    const page = await context.newPage();
    await page.goto(`${baseUrl}/aria-primitives-axe.html?view=room-directory&theme=dark`);
    await page.getByText('Studio iPad').waitFor({ state: 'visible', timeout: 5000 });

    const pinnedBadge = page.locator('[role="img"][aria-label]').first();
    await pinnedBadge.waitFor({ state: 'visible', timeout: 5000 });
    assert.match((await pinnedBadge.getAttribute('aria-label')) || '', /Pin/i);

    // Open row actions menu and trigger inline alias rename
    const menuTrigger = page.locator('button[aria-haspopup="menu"]').first();
    await menuTrigger.click();
    await page.getByRole('menuitem', { name: /alias|rename/i }).first().click();

    const aliasInput = page.getByRole('textbox').first();
    await aliasInput.waitFor({ state: 'visible', timeout: 5000 });
    await aliasInput.fill('Bad Alias');
    await aliasInput.press('Enter');

    const errorRegion = page.getByTestId('room-directory-alias-error');
    await errorRegion.waitFor({ state: 'visible', timeout: 5000 });
    const errorId = await errorRegion.getAttribute('id');
    assert.ok(errorId, 'aliasError element should have a stable id');
    assert.equal(await aliasInput.getAttribute('aria-invalid'), 'true');
    assert.equal(await aliasInput.getAttribute('aria-describedby'), errorId);
    const assertiveAnnouncer = page.getByTestId('live-announcer-assertive');
    await page.waitForFunction(
      () =>
        /Could not save alias/i.test(
          document.querySelector('[data-testid="live-announcer-assertive"]')?.textContent || ''
        ),
      { timeout: 3000 }
    );
    assert.match((await assertiveAnnouncer.textContent()) || '', /Could not save alias/i);
  } finally {
    await context.close();
  }
}

async function testSecurityAndNetworkValidationErrorLinks(browser, baseUrl) {
  console.log('Testing SecurityTabPanel and NetworkTabPanel aria-invalid and aria-describedby links...');
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    reducedMotion: 'reduce',
  });

  try {
    const page = await context.newPage();
    await page.route('**/api/network-settings', async (route) => {
      if (route.request().method() === 'GET') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            networkSettings: {
              httpPort: 5050,
              httpsEnabled: true,
              httpsPort: 5443,
              interfaceFilterMode: 'none',
              interfacePatterns: [],
              transferRateLimitBytesPerSec: 0,
            },
            activeRuntime: {
              httpPort: 5050,
              httpsPort: 5443,
              httpsEnabled: true,
            },
            restartRequired: false,
            preview: {
              allIps: [{ address: '192.168.1.42', interface: 'en0', isWifi: true }],
            },
          }),
        });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    });
    await page.route('**/api/office/security-audit*', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ events: [] }),
      });
    });
    await page.route('**/api/update/status*', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ status: 'up-to-date' }),
      });
    });
    await page.route('**/api/network-settings/autostart*', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ supported: false, enabled: false }),
      });
    });

    await page.goto(`${baseUrl}/aria-primitives-axe.html?view=settings-modal&theme=dark`);

    // 1. SecurityTabPanel save folder error
    const folderInput = page.getByRole('textbox', { name: /Save Folder/i });
    await folderInput.waitFor({ state: 'visible', timeout: 5000 });
    assert.equal(await folderInput.getAttribute('aria-invalid'), 'false');
    await folderInput.fill('/invalid/path');
    await folderInput.press('Enter');

    const folderErrorRegion = page.getByTestId('default-folder-error');
    await folderErrorRegion.waitFor({ state: 'visible', timeout: 5000 });
    const folderErrorId = await folderErrorRegion.getAttribute('id');
    assert.ok(folderErrorId, 'defaultFolderError LiveStatusRegion should have an id');
    assert.equal(await folderInput.getAttribute('aria-invalid'), 'true');
    assert.equal(await folderInput.getAttribute('aria-describedby'), folderErrorId);

    // 2. NetworkTabPanel field-scoped validation errors
    const networkTab = page.getByRole('tab', { name: /Network/i });
    await networkTab.click();

    const httpInput = page.locator('#airbridge-http-port');
    const httpsInput = page.locator('#airbridge-https-port');
    const speedInput = page.locator('#airbridge-transfer-speed-limit');
    const patternInput = page.getByRole('textbox', { name: /pattern|adapter/i });
    await httpInput.waitFor({ state: 'visible', timeout: 5000 });

    const netErrorRegion = page.getByTestId('network-settings-error');
    const netErrorId = await netErrorRegion.getAttribute('id');
    assert.ok(netErrorId, 'network-settings-error LiveStatusRegion should have an id');

    // Invalid HTTP port
    await httpInput.fill('80');
    const saveNetworkBtn = page.getByRole('button', { name: /Save/i }).last();
    await saveNetworkBtn.click();
    await netErrorRegion.waitFor({ state: 'visible', timeout: 5000 });

    assert.equal(await httpInput.getAttribute('aria-invalid'), 'true');
    assert.equal(await httpInput.getAttribute('aria-describedby'), netErrorId);
    assert.equal(await httpsInput.getAttribute('aria-invalid'), 'false');
    assert.equal(await httpsInput.getAttribute('aria-describedby'), null);
    assert.equal(await speedInput.getAttribute('aria-invalid'), 'false');
    assert.equal(await patternInput.getAttribute('aria-invalid'), 'false');

    // Restore valid HTTP port, enter invalid HTTPS port
    await httpInput.fill('5050');
    await httpsInput.fill('443');
    await saveNetworkBtn.click();
    await netErrorRegion.waitFor({ state: 'visible', timeout: 5000 });

    assert.equal(await httpsInput.getAttribute('aria-invalid'), 'true');
    assert.equal(await httpsInput.getAttribute('aria-describedby'), netErrorId);
    assert.equal(await httpInput.getAttribute('aria-invalid'), 'false');

    // Restore valid HTTPS port, enter invalid adapter pattern
    await httpsInput.fill('5443');
    await patternInput.fill('**');
    await patternInput.press('Enter');
    await netErrorRegion.waitFor({ state: 'visible', timeout: 5000 });

    assert.equal(await patternInput.getAttribute('aria-invalid'), 'true');
    assert.equal(await patternInput.getAttribute('aria-describedby'), netErrorId);
    assert.equal(await httpInput.getAttribute('aria-invalid'), 'false');
    assert.equal(await httpsInput.getAttribute('aria-invalid'), 'false');
    assert.equal(await speedInput.getAttribute('aria-invalid'), 'false');

    // Clear pattern, enter invalid speed limit
    await patternInput.fill('');
    await speedInput.fill('999999');
    await saveNetworkBtn.click();
    await netErrorRegion.waitFor({ state: 'visible', timeout: 5000 });

    assert.equal(await speedInput.getAttribute('aria-invalid'), 'true');
    assert.equal(await speedInput.getAttribute('aria-describedby'), netErrorId);
    assert.equal(await patternInput.getAttribute('aria-invalid'), 'false');
  } finally {
    await context.close();
  }
}

async function run() {
  const server = await createServer({
    root: frontendRoot,
    logLevel: 'error',
    server: { port: 0, strictPort: false },
    plugins: [
      {
        name: 'aria-primitives-axe-harness',
        configureServer(viteServer) {
          viteServer.middlewares.use('/aria-primitives-axe.html', async (req, res, next) => {
            try {
              const html = await viteServer.transformIndexHtml(req.url || '/aria-primitives-axe.html', HARNESS_HTML);
              res.statusCode = 200;
              res.setHeader('Content-Type', 'text/html');
              res.end(html);
            } catch (err) {
              next(err);
            }
          });
        },
        resolveId(id) {
          if (id === '/@aria-primitives-axe-harness') return id;
          return null;
        },
        load(id) {
          if (id === '/@aria-primitives-axe-harness') return HARNESS_ENTRY;
          return null;
        },
      },
    ],
  });

  await server.listen();
  const address = server.httpServer.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const executablePath = resolveChromiumExecutable();
  const browser = await chromium.launch({
    headless: true,
    executablePath,
    args: ['--no-sandbox'],
  });

  try {
    await testPopulatedVaultViews(browser, baseUrl);
    await testFolderBrowserViews(browser, baseUrl);
    await testDecryptProgressBar(browser, baseUrl);
    await testHeaderAndCustomizeSemantics(browser, baseUrl);
    await testRoomDirectoryPinnedBadgeAndAliasError(browser, baseUrl);
    await testSecurityAndNetworkValidationErrorLinks(browser, baseUrl);
    console.log('All ARIA primitives and axe-core checks passed!');
  } finally {
    await browser.close();
    await server.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
