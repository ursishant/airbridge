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
    <title>AirBridge Directory Breadcrumb & Focus Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@directory-breadcrumb-focus-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { I18nProvider, useTranslation } from '/src/i18n/index.ts';
import { TransferManagerProvider } from '/src/contexts/TransferManagerContext.tsx';
import { FileTransfer } from '/src/components/FileTransfer.tsx';
import { VaultMoveModal } from '/src/components/VaultMoveModal.tsx';
import { ShareFolderBrowser } from '/src/components/ShareFolderBrowser.tsx';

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
  allIps: [{ address: '192.168.1.42', interface: 'en0', isWifi: true }],
  capabilities: { folderPicker: false, hostClipboardPolicy: false, roomSettings: false, vaultDestination: false },
};

const ROOT_FILES = [
  {
    name: 'Projects',
    relPath: 'Projects',
    path: '/api/files/Projects',
    size: 0,
    isDirectory: true,
    fileCount: 2,
    modifiedAt: Date.now() - 10000,
  },
  {
    name: 'EmptyFolder',
    relPath: 'EmptyFolder',
    path: '/api/files/EmptyFolder',
    size: 0,
    isDirectory: true,
    fileCount: 0,
    modifiedAt: Date.now() - 9000,
  },
  {
    name: 'notes.txt',
    relPath: 'notes.txt',
    path: '/api/files/notes.txt',
    size: 1024,
    isDirectory: false,
    modifiedAt: Date.now() - 8000,
  },
];

function VaultHarness() {
  const [files, setFiles] = useState(ROOT_FILES);
  return React.createElement(
    'main',
    {
      id: 'main-content',
      className: 'min-h-screen p-6 max-w-4xl mx-auto space-y-4',
      style: { background: 'var(--surface)', color: 'var(--text-primary)' },
    },
    React.createElement('h1', { className: 'text-base font-bold' }, 'Vault Directory Harness'),
    React.createElement(FileTransfer, {
      files,
      vaultStatus: 'ready',
      vaultError: null,
      isRefreshingVault: false,
      onRefreshFiles: () => {},
      onOptimisticRemove: (name) => setFiles((prev) => prev.filter((f) => f.name !== name)),
      showToast: () => {},
      serverInfo: MOCK_SERVER_INFO,
      roomSettings: {
        roomName: 'AirBridge Room',
        maxParticipants: 0,
        allowUploads: true,
        allowChat: true,
        allowClipboard: true,
      },
      autoReceiveDrops: false,
      onToggleAutoReceiveDrops: () => {},
      mobileTurboParallel: false,
      onToggleMobileTurboParallel: () => {},
      defaultFileView: 'table',
    })
  );
}

function MoveModalHarness() {
  const [open, setOpen] = useState(true);
  return React.createElement(
    'main',
    {
      className: 'min-h-screen p-6',
      style: { background: 'var(--surface)', color: 'var(--text-primary)' },
    },
    React.createElement('h1', { className: 'text-base font-bold' }, 'Move Modal Harness'),
    open
      ? React.createElement(VaultMoveModal, {
          items: [{ relPath: 'ForbiddenSelf', name: 'ForbiddenSelf', isDirectory: true }],
          currentDir: '',
          onMoved: () => setOpen(false),
          onClose: () => setOpen(false),
        })
      : null
  );
}

function ShareFolderHarness() {
  const { t } = useTranslation();
  const [currentPath, setCurrentPath] = React.useState('');
  const [expandedEncryptPath, setExpandedEncryptPath] = React.useState(null);
  return React.createElement(
    'main',
    {
      className: 'min-h-screen p-6 max-w-2xl mx-auto space-y-4',
      style: { background: 'var(--surface)', color: 'var(--text-primary)' },
    },
    React.createElement('h1', { className: 'text-base font-bold' }, 'Share Folder Browser Harness'),
    React.createElement(ShareFolderBrowser, {
      token: 'tok-dir-test',
      itemIndex: null,
      rootName: 'SharedBundle',
      mode: 'send',
      verified: true,
      accessToken: 'acc-1',
      currentPath,
      onNavigatePath: (nextPath) => {
        setCurrentPath(nextPath);
        setExpandedEncryptPath(null);
      },
      expandedEncryptPath,
      onExpandEncryptPath: (entryPath) => setExpandedEncryptPath(entryPath),
      onDismissEncrypt: () => setExpandedEncryptPath(null),
      autoAccept: true,
      singleUse: false,
      maxDownloads: null,
      isRequestingAccess: false,
      isPreflighting: false,
      isSingleUseCompleted: false,
      webCryptoReady: true,
      httpsSwitchUrl: null,
      httpsManualGuidance: '',
      passphrase: '',
      onPassphraseChange: () => {},
      decryptStage: 'idle',
      decryptProgress: null,
      decryptError: '',
      onClearDecryptError: () => {},
      decryptingItemIndex: null,
      decryptingSubPath: null,
      unlockedEntries: {},
      onCancelDecrypt: () => {},
      onPreviewEntry: () => {},
      onDownloadEntry: () => {},
      onDecryptEntry: () => {},
      onUnauthorized: () => {},
      onLinkInactive: () => {},
      t,
    })
  );
}

function App() {
  const params = new URLSearchParams(window.location.search);
  const flow = params.get('flow') || 'vault';
  const body =
    flow === 'move'
      ? React.createElement(MoveModalHarness)
      : flow === 'share'
        ? React.createElement(ShareFolderHarness)
        : React.createElement(VaultHarness);
  return React.createElement(
    I18nProvider,
    null,
    React.createElement(TransferManagerProvider, null, body)
  );
}

createRoot(document.getElementById('root')).render(
  React.createElement(LazyMotion, { features: domAnimation, strict: true }, React.createElement(App))
);
`;

function createHarnessPlugin() {
  return {
    name: 'directory-breadcrumb-focus-harness',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const reqPath = (req.url || '').split('?')[0];
        if (reqPath === '/directory-breadcrumb-focus.html') {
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
      if (id === '/@directory-breadcrumb-focus-harness') {
        return '\0directory-breadcrumb-focus-harness';
      }
      return null;
    },
    load(id) {
      if (id === '\0directory-breadcrumb-focus-harness') {
        return HARNESS_ENTRY;
      }
      return null;
    },
  };
}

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

async function runAxeAudit(page, label) {
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  assert.deepEqual(
    results.violations,
    [],
    `Unexpected axe violations in ${label}:\n${JSON.stringify(results.violations, null, 2)}`
  );
}

async function measureContrast(page, selector) {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;

    const parseRgba = (str) => {
      const m = str.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
      if (!m) return [0, 0, 0, 1];
      return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] !== undefined ? Number(m[4]) : 1];
    };

    const blend = (fg, bg) => {
      const a = fg[3];
      return [
        Math.round(fg[0] * a + bg[0] * (1 - a)),
        Math.round(fg[1] * a + bg[1] * (1 - a)),
        Math.round(fg[2] * a + bg[2] * (1 - a)),
        1,
      ];
    };

    const relLum = ([r, g, b]) => {
      const lin = [r, g, b].map((c) => {
        const s = c / 255;
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
      });
      return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
    };

    const chain = [];
    let cur = el;
    while (cur) {
      chain.unshift(parseRgba(getComputedStyle(cur).backgroundColor));
      cur = cur.parentElement;
    }
    let effectiveBg = [255, 255, 255, 1];
    for (const bg of chain) {
      effectiveBg = blend(bg, effectiveBg);
    }
    const fg = parseRgba(getComputedStyle(el).color);
    const effectiveFg = blend(fg, effectiveBg);
    const l1 = relLum(effectiveFg);
    const l2 = relLum(effectiveBg);
    const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    return {
      ratio: Number(ratio.toFixed(2)),
      color: getComputedStyle(el).color,
      backgroundColor: getComputedStyle(el).backgroundColor,
      effectiveBg,
      chain: chain.slice(-4),
    };
  }, selector);
}

async function testVaultExplorerFlow(browser, baseUrl, captureScreenshots) {
  console.log('Testing FileTransfer + VaultExplorerChrome + VaultBulkActionBar...');
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    reducedMotion: 'reduce',
    locale: 'en-US',
    serviceWorkers: 'block',
  });
  try {
    const page = await context.newPage();
    page.on('pageerror', (err) => console.error('PAGEERROR (vault):', err));

    await page.route('**/api/**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({}),
      });
    });

    await page.route('**/api/files?dir=*', async (route) => {
      const url = new URL(route.request().url());
      const dir = url.searchParams.get('dir');
      await new Promise((r) => setTimeout(r, 120));
      if (dir === 'Projects') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            files: [
              {
                name: 'SubEmpty',
                relPath: 'Projects/SubEmpty',
                path: '/api/files/Projects/SubEmpty',
                size: 0,
                isDirectory: true,
                fileCount: 0,
                modifiedAt: Date.now() - 5000,
              },
              {
                name: 'spec.pdf',
                relPath: 'Projects/spec.pdf',
                path: '/api/files/Projects/spec.pdf',
                size: 4096,
                isDirectory: false,
                modifiedAt: Date.now() - 4000,
              },
            ],
          }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ files: [] }),
      });
    });

    await page.route('**/api/files/mkdir', async (route) => {
      await new Promise((r) => setTimeout(r, 350));
      await route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, name: 'Designs' }),
      });
    });

    await page.goto(`${baseUrl}/directory-breadcrumb-focus.html?flow=vault`, { waitUntil: 'domcontentloaded' });
    const newFolderBtn = page.getByTestId('vault-new-folder-btn');
    await newFolderBtn.waitFor({ state: 'visible' });

    // Initial mount must not steal focus, breadcrumbs hidden at root, live regions pre-mounted and empty
    assert.equal(await page.evaluate(() => document.activeElement?.tagName), 'BODY');
    assert.equal(await page.getByTestId('vault-breadcrumbs').count(), 0);
    assert.equal(await page.getByTestId('vault-directory-status').count(), 1);
    assert.equal((await page.getByTestId('vault-directory-status').textContent())?.trim(), '');
    assert.equal(await page.getByTestId('vault-selection-status').count(), 1);
    assert.equal((await page.getByTestId('vault-selection-status').textContent())?.trim(), '');

    // Disclosure attributes on vault-new-folder-btn
    assert.equal(await newFolderBtn.getAttribute('aria-expanded'), 'false');
    assert.equal(await newFolderBtn.getAttribute('aria-controls'), 'vault-new-folder-form');

    await newFolderBtn.click();
    const form = page.locator('#vault-new-folder-form');
    await form.waitFor({ state: 'visible' });
    assert.equal(await newFolderBtn.getAttribute('aria-expanded'), 'true');

    // Submit new folder -> retains accessible name during loading, aria-busy=true, returns focus to vault-new-folder-btn
    await form.locator('input').fill('Designs');
    const submitBtn = page.getByTestId('vault-create-folder-submit');
    await submitBtn.click();
    await page.waitForFunction(
      () => document.querySelector('[data-testid="vault-create-folder-submit"]')?.getAttribute('aria-busy') === 'true',
      undefined,
      { timeout: 2000 }
    );
    const loadingBtnState = await page.evaluate(() => {
      const btn = document.querySelector('[data-testid="vault-create-folder-submit"]');
      const svg = btn?.querySelector('svg');
      return {
        text: btn?.textContent?.trim(),
        ariaBusy: btn?.getAttribute('aria-busy'),
        svgAriaHidden: svg?.getAttribute('aria-hidden'),
      };
    });
    assert.equal(loadingBtnState.text, 'Create');
    assert.equal(loadingBtnState.ariaBusy, 'true');
    assert.equal(loadingBtnState.svgAriaHidden, 'true');

    await form.waitFor({ state: 'hidden' });
    await page.waitForFunction(
      () => document.activeElement === document.querySelector('[data-testid="vault-new-folder-btn"]'),
      undefined,
      { timeout: 2000 }
    );

    // Cancel new folder -> returns focus to vault-new-folder-btn
    await newFolderBtn.click();
    await form.waitFor({ state: 'visible' });
    await form.getByRole('button', { name: 'Cancel' }).click();
    await form.waitFor({ state: 'hidden' });
    await page.waitForFunction(
      () => document.activeElement === document.querySelector('[data-testid="vault-new-folder-btn"]'),
      undefined,
      { timeout: 2000 }
    );

    // Navigate into Projects folder -> semantic <nav><ol><li> breadcrumbs, focus lands inside listing, live status updates
    await page.getByRole('button', { name: 'Open folder Projects' }).click();
    await page.getByTestId('vault-breadcrumbs').waitFor({ state: 'visible' });
    await page.getByText('spec.pdf').waitFor({ state: 'visible' });

    const crumbSemantics = await page.evaluate(() => {
      const nav = document.querySelector('[data-testid="vault-breadcrumbs"]');
      const ol = nav?.querySelector('ol');
      const items = ol ? Array.from(ol.querySelectorAll('li')) : [];
      const current = nav?.querySelector('[aria-current="page"]');
      const upSvg = nav?.querySelector('[data-testid="vault-breadcrumb-up"] svg');
      return {
        hasOl: Boolean(ol),
        liCount: items.length,
        currentText: current?.textContent?.trim(),
        upSvgHidden: upSvg?.getAttribute('aria-hidden'),
      };
    });
    assert.equal(crumbSemantics.hasOl, true);
    assert.equal(crumbSemantics.liCount, 2);
    assert.equal(crumbSemantics.currentText, 'Projects');
    assert.equal(crumbSemantics.upSvgHidden, 'true');

    await page.waitForFunction(
      () => document.activeElement !== document.body && document.activeElement !== null,
      undefined,
      { timeout: 2000 }
    );
    assert.match((await page.getByTestId('vault-directory-status').textContent()) || '', /Projects.*2 items/i);

    if (captureScreenshots) {
      await page.screenshot({ path: '/tmp/vault-explorer-breadcrumbs.png' });
    }

    // Navigate into empty subfolder -> focus moves to vault-breadcrumb-up, not document.body
    await page.getByRole('button', { name: 'Open folder SubEmpty' }).click();
    await page.getByTestId('vault-empty-state').waitFor({ state: 'visible' });
    await page.waitForFunction(
      () => document.activeElement === document.querySelector('[data-testid="vault-breadcrumb-up"]'),
      undefined,
      { timeout: 2000 }
    );
    assert.match((await page.getByTestId('vault-directory-status').textContent()) || '', /empty/i);

    // Navigate up twice back to root -> breadcrumbs unmount, focus does NOT drop to document.body
    await page.getByTestId('vault-breadcrumb-up').click();
    await page.getByText('spec.pdf').waitFor({ state: 'visible' });
    await page.getByTestId('vault-breadcrumb-up').click();
    await page.getByTestId('vault-breadcrumbs').waitFor({ state: 'hidden' });
    await page.waitForFunction(
      () => document.activeElement !== document.body && document.activeElement !== null,
      undefined,
      { timeout: 2000 }
    );

    // Select an item -> VaultBulkActionBar icons have aria-hidden="true", selection live region announces, Clear keeps focus off body
    const selectCheckbox = page.locator('[data-testid="vault-row-notes.txt"] button[aria-pressed]');
    await selectCheckbox.click();
    const bulkBar = page.getByTestId('vault-bulk-action-bar');
    await bulkBar.waitFor({ state: 'visible' });
    assert.match((await page.getByTestId('vault-selection-status').textContent()) || '', /1 selected/i);

    const unhiddenBulkSvgs = await page.evaluate(() => {
      const bar = document.querySelector('[data-testid="vault-bulk-action-bar"]');
      return Array.from(bar?.querySelectorAll('svg') || []).filter(
        (svg) => svg.getAttribute('aria-hidden') !== 'true'
      ).length;
    });
    assert.equal(unhiddenBulkSvgs, 0, 'Expected all decorative icons in VaultBulkActionBar to have aria-hidden="true"');

    await bulkBar.getByRole('button', { name: 'Clear' }).click();
    await bulkBar.waitFor({ state: 'hidden' });
    await page.waitForFunction(
      () => document.activeElement !== document.body && document.activeElement !== null,
      undefined,
      { timeout: 2000 }
    );
    assert.match((await page.getByTestId('vault-selection-status').textContent()) || '', /0 selected/i);

    await runAxeAudit(page, 'FileTransfer + VaultExplorerChrome + VaultBulkActionBar');
    console.log('  [PASS] FileTransfer + VaultExplorerChrome + VaultBulkActionBar');
  } finally {
    await context.close();
  }
}

async function testVaultMoveModalFlow(browser, baseUrl, captureScreenshots) {
  console.log('Testing VaultMoveModal breadcrumbs, focus, fetch error, and AA contrast...');
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    reducedMotion: 'reduce',
    locale: 'en-US',
    serviceWorkers: 'block',
  });
  try {
    const page = await context.newPage();
    page.on('pageerror', (err) => console.error('PAGEERROR (move):', err));

    await page.route('**/api/files*', async (route) => {
      const url = new URL(route.request().url());
      const dir = url.searchParams.get('dir') || '';
      await new Promise((r) => setTimeout(r, 80));
      if (!dir) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            files: [
              { name: 'ForbiddenSelf', relPath: 'ForbiddenSelf', isDirectory: true, size: 0 },
              { name: 'Archive', relPath: 'Archive', isDirectory: true, size: 0 },
              { name: 'BrokenDir', relPath: 'BrokenDir', isDirectory: true, size: 0 },
            ],
          }),
        });
        return;
      }
      if (dir === 'Archive') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ files: [] }),
        });
        return;
      }
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Disk read failed' }),
      });
    });

    await page.goto(`${baseUrl}/directory-breadcrumb-focus.html?flow=move`, { waitUntil: 'domcontentloaded' });
    await page.locator('[role="dialog"]').waitFor({ state: 'visible' });
    await page.getByRole('button', { name: 'Archive' }).waitFor({ state: 'visible' });

    // Breadcrumbs always rendered with <ol><li> and aria-current="page"
    const moveBreadcrumbs = await page.evaluate(() => {
      const nav = document.querySelector('[data-testid="vault-move-breadcrumbs"]');
      const ol = nav?.querySelector('ol');
      const current = nav?.querySelector('[aria-current="page"]');
      const unhiddenSvgs = Array.from(document.querySelectorAll('[role="dialog"] svg')).filter(
        (svg) => svg.getAttribute('aria-hidden') !== 'true'
      );
      return {
        hasOl: Boolean(ol),
        currentText: current?.textContent?.trim(),
        unhiddenSvgCount: unhiddenSvgs.length,
      };
    });
    assert.equal(moveBreadcrumbs.hasOl, true);
    assert.equal(moveBreadcrumbs.currentText, 'Shared Vault');
    assert.equal(moveBreadcrumbs.unhiddenSvgCount, 0);

    // Navigate into empty Archive folder -> focus moves to vault-move-breadcrumb-up, live region announces empty
    await page.getByRole('button', { name: 'Archive' }).click();
    await page.getByTestId('vault-move-folder-list').getByText('No subfolders in this location').waitFor({ state: 'visible' });
    await page.waitForFunction(
      () => document.activeElement === document.querySelector('[data-testid="vault-move-breadcrumb-up"]'),
      undefined,
      { timeout: 2000 }
    );
    assert.match((await page.getByTestId('vault-move-status').textContent()) || '', /No subfolders/i);

    // Go back up to root -> focus skips disabled ForbiddenSelf and lands on enabled Archive button
    await page.getByTestId('vault-move-breadcrumb-up').click();
    await page.getByRole('button', { name: 'Archive' }).waitFor({ state: 'visible' });
    await page.waitForFunction(
      () => document.activeElement?.textContent?.includes('Archive'),
      undefined,
      { timeout: 2000 }
    );

    // Navigate into BrokenDir -> HTTP 500 populates inline load-error alert with retry button
    await page.getByRole('button', { name: 'BrokenDir' }).click();
    const errorAlert = page.getByTestId('vault-move-load-error');
    await page.waitForFunction(
      () => (document.querySelector('[data-testid="vault-move-load-error"]')?.textContent || '').includes('Disk read failed'),
      undefined,
      { timeout: 2000 }
    );
    assert.equal(await errorAlert.getAttribute('role'), 'alert');
    assert.equal(await page.getByTestId('vault-move-retry-btn').isVisible(), true);

    // Verify WCAG 2.2 AA contrast (>= 4.5:1) in default light, soft light, and dark themes
    const lightContrast = await measureContrast(page, '[data-testid="vault-move-load-error"] > div');
    assert.ok(lightContrast && lightContrast.ratio >= 4.5, `Default light contrast too low: ${JSON.stringify(lightContrast)}`);
    if (captureScreenshots) {
      await page.screenshot({ path: '/tmp/vault-move-modal-error-light.png' });
    }
    await runAxeAudit(page, 'VaultMoveModal error (default light)');

    await page.evaluate(() => {
      document.documentElement.setAttribute('data-surface-style', 'soft');
    });
    await page.waitForFunction(
      () => getComputedStyle(document.querySelector('[role="dialog"]')).backgroundColor === 'rgb(247, 247, 248)',
      undefined,
      { timeout: 2000 }
    );
    const softLightContrast = await measureContrast(page, '[data-testid="vault-move-load-error"] > div');
    assert.ok(softLightContrast && softLightContrast.ratio >= 4.5, `Soft light contrast too low: ${JSON.stringify(softLightContrast)}`);

    await page.evaluate(() => {
      document.documentElement.removeAttribute('data-surface-style');
      document.documentElement.classList.add('dark');
    });
    await page.waitForFunction(
      () => getComputedStyle(document.querySelector('[role="dialog"]')).backgroundColor === 'rgb(17, 17, 19)',
      undefined,
      { timeout: 2000 }
    );
    const darkContrast = await measureContrast(page, '[data-testid="vault-move-load-error"] > div');
    assert.ok(darkContrast && darkContrast.ratio >= 4.5, `Dark contrast too low: ${JSON.stringify(darkContrast)}`);
    if (captureScreenshots) {
      await page.screenshot({ path: '/tmp/vault-move-modal-error-dark.png' });
    }
    await runAxeAudit(page, 'VaultMoveModal error (dark)');

    console.log(
      `  [PASS] VaultMoveModal (contrast: light=${lightContrast.ratio}:1, soft=${softLightContrast.ratio}:1, dark=${darkContrast.ratio}:1)`
    );
  } finally {
    await context.close();
  }
}

async function testShareFolderBrowserFlow(browser, baseUrl, captureScreenshots) {
  console.log('Testing ShareFolderBrowser breadcrumbs, focus, and persistent live region...');
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    reducedMotion: 'reduce',
    locale: 'en-US',
    serviceWorkers: 'block',
  });
  try {
    const page = await context.newPage();
    page.on('pageerror', (err) => console.error('PAGEERROR (share):', err));

    await page.route('**/api/share/tok-dir-test/entries*', async (route) => {
      const url = new URL(route.request().url());
      const subPath = url.searchParams.get('path') || '';
      await new Promise((r) => setTimeout(r, 80));
      if (!subPath) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            itemIndex: null,
            rootName: 'SharedBundle',
            path: '',
            entries: [
              { name: 'Docs', path: 'Docs', isDirectory: true, size: 2048, fileCount: 1 },
              { name: 'EmptyDir', path: 'EmptyDir', isDirectory: true, size: 0, fileCount: 0 },
              { name: 'BrokenDir', path: 'BrokenDir', isDirectory: true, size: 0, fileCount: 0 },
            ],
          }),
        });
        return;
      }
      if (subPath === 'Docs') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            itemIndex: null,
            rootName: 'SharedBundle',
            path: 'Docs',
            entries: [
              { name: 'readme.txt', path: 'Docs/readme.txt', isDirectory: false, size: 512, fileCount: null },
            ],
          }),
        });
        return;
      }
      if (subPath === 'EmptyDir') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            itemIndex: null,
            rootName: 'SharedBundle',
            path: 'EmptyDir',
            entries: [],
          }),
        });
        return;
      }
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Server failure' }),
      });
    });

    await page.goto(`${baseUrl}/directory-breadcrumb-focus.html?flow=share`, { waitUntil: 'domcontentloaded' });
    await page.getByTestId('share-folder-dir-Docs').waitFor({ state: 'visible' });

    // Initial mount must not steal focus
    assert.equal(await page.evaluate(() => document.activeElement?.tagName), 'BODY');

    // Breadcrumb nav preserves root testid, icon, <ol><li>, and aria-current="location"
    const rootCrumb = page.getByTestId('share-folder-crumb-root-root');
    assert.equal(await rootCrumb.getAttribute('aria-current'), 'location');
    assert.equal(await page.getByTestId('share-folder-status-root').count(), 1);

    // Drill into Docs -> crumb-0 has aria-current="location", focus moves to entry button, live status updates
    await page.getByTestId('share-folder-dir-Docs').click();
    await page.getByTestId('share-folder-file-Docs/readme.txt').waitFor({ state: 'visible' });
    assert.equal(await page.getByTestId('share-folder-crumb-0').getAttribute('aria-current'), 'location');
    await page.waitForFunction(
      () => document.activeElement !== document.body && document.activeElement !== null,
      undefined,
      { timeout: 2000 }
    );
    assert.match((await page.getByTestId('share-folder-status-root').textContent()) || '', /Docs.*1 items/i);

    if (captureScreenshots) {
      await page.screenshot({ path: '/tmp/share-folder-browser-breadcrumbs.png' });
    }

    // Return to root then enter EmptyDir -> focus moves to active crumb (not document.body), live status announces empty
    await rootCrumb.click();
    await page.getByTestId('share-folder-dir-EmptyDir').waitFor({ state: 'visible' });
    await page.getByTestId('share-folder-dir-EmptyDir').click();
    await page.getByTestId('share-folder-empty-root').waitFor({ state: 'visible' });
    await page.waitForFunction(
      () => document.activeElement === document.querySelector('[data-testid="share-folder-crumb-0"]'),
      undefined,
      { timeout: 2000 }
    );
    assert.match((await page.getByTestId('share-folder-status-root').textContent()) || '', /empty/i);

    // Return to root then enter BrokenDir -> error announces through live status and focus moves to Retry button
    await rootCrumb.click();
    await page.getByTestId('share-folder-dir-BrokenDir').waitFor({ state: 'visible' });
    await page.getByTestId('share-folder-dir-BrokenDir').click();
    await page.getByTestId('share-folder-error-root').waitFor({ state: 'visible' });
    await page.waitForFunction(
      () => document.activeElement?.textContent?.includes('Retry'),
      undefined,
      { timeout: 2000 }
    );
    assert.match((await page.getByTestId('share-folder-status-root').textContent()) || '', /Could not load folder/i);

    await runAxeAudit(page, 'ShareFolderBrowser');
    console.log('  [PASS] ShareFolderBrowser');
  } finally {
    await context.close();
  }
}

async function run() {
  const viteServer = await createServer({
    root: frontendRoot,
    configFile: path.join(frontendRoot, 'vite.config.ts'),
    plugins: [createHarnessPlugin()],
    server: { host: '127.0.0.1', port: 0, strictPort: false },
    logLevel: 'silent',
  });
  await viteServer.listen();
  const address = viteServer.httpServer.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const executablePath = resolveChromiumExecutable();
  const browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath, args: ['--no-sandbox', '--disable-gpu'] } : {}),
  });
  const captureScreenshots = process.env.CAPTURE_SCREENSHOTS === '1';

  try {
    await testVaultExplorerFlow(browser, baseUrl, captureScreenshots);
    await testVaultMoveModalFlow(browser, baseUrl, captureScreenshots);
    await testShareFolderBrowserFlow(browser, baseUrl, captureScreenshots);
    console.log('\nAll directory breadcrumb and focus manager tests passed.');
  } finally {
    await browser.close();
    await viteServer.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
