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
    <title>AirBridge Vault Explorer Accessibility Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@vault-explorer-a11y-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { I18nProvider } from '/src/i18n/index.ts';
import { TransferManagerStoreContext } from '/src/hooks/useTransferManager.ts';
import { FileTransfer } from '/src/components/FileTransfer.tsx';

const MOCK_TRANSFER_STORE = {
  subscribe: () => () => {},
  getSnapshot: () => ({ jobs: [], activeCount: 0 }),
  getActiveDownloadForKey: () => undefined,
  enqueueUpload: () => '',
  enqueueDownload: () => '',
  enqueueBatchZipDownload: () => '',
  recordCompletedDownload: () => '',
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
};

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
  downloadsDir: '/Users/demo/Downloads/AirBridge',
  allIps: [{ address: '192.168.1.42', interface: 'en0', isWifi: true }],
  capabilities: { folderPicker: false, hostClipboardPolicy: false },
};

const INITIAL_ROOT_FILES = [
  {
    name: 'Projects',
    relPath: 'Projects',
    size: 0,
    modifiedAt: '2027-01-01T00:00:00.000Z',
    path: '/api/download/Projects',
    isDirectory: true,
    fileCount: 2,
  },
  {
    name: 'Quarterly_Report.pdf',
    relPath: 'Quarterly_Report.pdf',
    size: 1480000,
    modifiedAt: '2027-01-01T00:00:00.000Z',
    path: '/api/download/Quarterly_Report.pdf',
    isDirectory: false,
  },
];

function VaultExplorerHarness() {
  const [files, setFiles] = useState(INITIAL_ROOT_FILES);

  return React.createElement(
    I18nProvider,
    null,
    React.createElement(
      LazyMotion,
      { features: domAnimation },
      React.createElement(
        TransferManagerStoreContext.Provider,
        { value: MOCK_TRANSFER_STORE },
        React.createElement(
          'main',
          {
            id: 'main-content',
            className: 'min-h-screen p-6 max-w-4xl mx-auto',
            style: { background: 'var(--surface)', color: 'var(--text-primary)' },
          },
          React.createElement('h1', { className: 'sr-only' }, 'Vault Explorer A11y Harness'),
          React.createElement(FileTransfer, {
            isMac: true,
            isWindows: false,
            serverInfo: MOCK_SERVER_INFO,
            files,
            vaultStatus: 'ready',
            vaultError: null,
            isRefreshingVault: false,
            onOptimisticRemove: (removed) => {
              const set = new Set(Array.isArray(removed) ? removed : [removed]);
              setFiles((prev) => prev.filter((item) => !set.has(item.name)));
            },
            onRefreshFiles: () => {},
            autoReceiveDrops: false,
            onToggleAutoReceiveDrops: () => {},
            mobileTurboParallel: false,
            onToggleMobileTurboParallel: () => {},
            showToast: () => {},
            roomSettings: {
              roomName: 'AirBridge Room',
              maxParticipants: 0,
              allowUploads: true,
              allowChat: true,
              allowClipboard: true,
              collisionPolicy: 'auto_suffix',
            },
          })
        )
      )
    )
  );
}

createRoot(document.getElementById('root')).render(React.createElement(VaultExplorerHarness));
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

function parseRgba(colorStr) {
  const match = colorStr.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/);
  if (!match) throw new Error(`Unable to parse color: ${colorStr}`);
  return {
    r: Number(match[1]),
    g: Number(match[2]),
    b: Number(match[3]),
    a: match[4] !== undefined ? Number(match[4]) : 1,
  };
}

function compositeOver(fg, bg) {
  const alpha = fg.a;
  return {
    r: fg.r * alpha + bg.r * (1 - alpha),
    g: fg.g * alpha + bg.g * (1 - alpha),
    b: fg.b * alpha + bg.b * (1 - alpha),
    a: 1,
  };
}

function relativeLuminance({ r, g, b }) {
  const toLinear = (c) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

function contrastRatio(c1, c2) {
  const l1 = relativeLuminance(c1);
  const l2 = relativeLuminance(c2);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

async function measureErrorBannerContrast(page) {
  const colors = await page.evaluate(() => {
    const errorEl = document.querySelector('[data-testid="vault-move-error"]');
    const modalEl = errorEl?.closest('[role="dialog"]');
    if (!errorEl || !modalEl) return null;
    const errStyle = getComputedStyle(errorEl);
    const modalStyle = getComputedStyle(modalEl);
    return {
      fg: errStyle.color,
      bg: errStyle.backgroundColor,
      surface: modalStyle.backgroundColor,
    };
  });
  assert.ok(colors, 'vault-move-error and parent dialog must exist');
  const surface = parseRgba(colors.surface);
  const bannerBg = compositeOver(parseRgba(colors.bg), surface);
  const fg = parseRgba(colors.fg);
  return contrastRatio(fg, bannerBg);
}

async function main() {
  const viteServer = await createServer({
    root: frontendRoot,
    configFile: path.join(frontendRoot, 'vite.config.ts'),
    logLevel: 'silent',
    server: {
      host: '127.0.0.1',
      port: 0,
      strictPort: false,
    },
    plugins: [
      {
        name: 'vault-explorer-a11y-harness',
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (req.url === '/__vault-a11y') {
              const html = await server.transformIndexHtml(req.url, HARNESS_HTML);
              res.statusCode = 200;
              res.setHeader('Content-Type', 'text/html');
              res.end(html);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/@vault-explorer-a11y-harness') return '\0vault-explorer-a11y-harness';
          return null;
        },
        load(id) {
          if (id === '\0vault-explorer-a11y-harness') return HARNESS_ENTRY;
          return null;
        },
      },
    ],
  });

  let browser;
  try {
    await viteServer.listen();
    const address = viteServer.httpServer.address();
    const baseUrl = `http://127.0.0.1:${address.port}`;

    const executablePath = resolveChromiumExecutable();
    browser = await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
      args: ['--no-sandbox', '--disable-gpu'],
    });

    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      reducedMotion: 'reduce',
      serviceWorkers: 'block',
    });
    const page = await context.newPage();

    let holdMkdirResolve = null;
    let holdMoveFetch = false;
    let releaseMoveFetch = null;

    await page.route('**/api/share-links**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ links: [] }),
      });
    });

    await page.route('**/api/files**', async (route) => {
      const url = new URL(route.request().url());
      const dir = url.searchParams.get('dir') || '';
      if (holdMoveFetch) {
        await new Promise((resolve) => {
          releaseMoveFetch = resolve;
        });
      }
      if (dir === 'Projects') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            files: [
              {
                name: 'Archive',
                relPath: 'Projects/Archive',
                size: 0,
                modifiedAt: '2027-01-01T00:00:00.000Z',
                path: '/api/download/Projects/Archive',
                isDirectory: true,
                fileCount: 0,
              },
              {
                name: 'Broken',
                relPath: 'Projects/Broken',
                size: 0,
                modifiedAt: '2027-01-01T00:00:00.000Z',
                path: '/api/download/Projects/Broken',
                isDirectory: true,
                fileCount: 0,
              },
              {
                name: 'Specs.md',
                relPath: 'Projects/Specs.md',
                size: 2048,
                modifiedAt: '2027-01-01T00:00:00.000Z',
                path: '/api/download/Projects/Specs.md',
                isDirectory: false,
              },
            ],
          }),
        });
        return;
      }
      if (dir === 'Projects/Archive') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ files: [] }),
        });
        return;
      }
      if (dir === 'Projects/Broken') {
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({}),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          files: [
            {
              name: 'Projects',
              relPath: 'Projects',
              size: 0,
              modifiedAt: '2027-01-01T00:00:00.000Z',
              path: '/api/download/Projects',
              isDirectory: true,
              fileCount: 2,
            },
            {
              name: 'Quarterly_Report.pdf',
              relPath: 'Quarterly_Report.pdf',
              size: 1480000,
              modifiedAt: '2027-01-01T00:00:00.000Z',
              path: '/api/download/Quarterly_Report.pdf',
              isDirectory: false,
            },
          ],
        }),
      });
    });

    await page.route('**/api/files/mkdir', async (route) => {
      if (holdMkdirResolve) {
        await new Promise((resolve) => {
          holdMkdirResolve = resolve;
        });
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, path: 'Design', name: 'Design' }),
      });
    });

    await page.route('**/api/files/move', async (route) => {
      await route.fulfill({
        status: 409,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Destination already exists' }),
      });
    });

    await page.goto(`${baseUrl}/__vault-a11y`, { waitUntil: 'domcontentloaded' });
    await page.getByTestId('vault-new-folder-btn').waitFor({ state: 'visible' });

    // Preload VaultExplorerChrome via hover so lazy chunk is warm before subfolder navigation
    await page.getByTestId('vault-new-folder-btn').hover();

    // Persistent polite live region exists on initial mount and is empty
    const vaultStatus = page.getByTestId('vault-explorer-status');
    assert.equal(await vaultStatus.getAttribute('role'), 'status');
    assert.equal(await vaultStatus.getAttribute('aria-live'), 'polite');
    assert.equal(((await vaultStatus.textContent()) || '').trim(), '');

    // 1. Open subfolder -> focus moves to vault-breadcrumb-up, live status announces "Projects"
    const openProjectsBtn = page.getByRole('button', { name: 'Open folder Projects' });
    await openProjectsBtn.focus();
    await page.keyboard.press('Enter');
    await page.getByTestId('vault-breadcrumb-up').waitFor({ state: 'visible' });

    await page.waitForFunction(
      () => document.activeElement?.getAttribute('data-testid') === 'vault-breadcrumb-up'
    );
    const activeAfterEnter = await page.evaluate(() => ({
      tag: document.activeElement?.tagName,
      testId: document.activeElement?.getAttribute('data-testid'),
    }));
    assert.notEqual(activeAfterEnter.tag, 'BODY', 'Focus must never drop to document.body on folder enter');
    assert.equal(activeAfterEnter.testId, 'vault-breadcrumb-up', 'Focus should move to vault-breadcrumb-up when entering a subfolder');
    assert.equal(((await vaultStatus.textContent()) || '').trim(), 'Projects');

    // 2. Return to root via vault-breadcrumb-up -> focus moves to vault h2, live status announces "Shared Vault"
    await page.keyboard.press('Enter');
    await page.getByTestId('vault-breadcrumbs').waitFor({ state: 'detached' });
    await page.waitForFunction(() => document.activeElement?.tagName === 'H2');
    const activeAfterRoot = await page.evaluate(() => ({
      tag: document.activeElement?.tagName,
      tabIndex: document.activeElement?.getAttribute('tabindex'),
    }));
    assert.equal(activeAfterRoot.tag, 'H2', 'Focus must move to vault h2 when returning to root');
    assert.equal(activeAfterRoot.tabIndex, '-1');
    assert.equal(((await vaultStatus.textContent()) || '').trim(), 'Shared Vault');

    // 3. New folder disclosure state, busy accessible name, cancel & submit focus restoration
    const newFolderBtn = page.getByTestId('vault-new-folder-btn');
    assert.equal(await newFolderBtn.getAttribute('aria-expanded'), 'false');
    assert.equal(await newFolderBtn.getAttribute('aria-controls'), 'vault-new-folder-form');

    await newFolderBtn.click();
    const newFolderForm = page.getByTestId('vault-new-folder-form');
    await newFolderForm.waitFor({ state: 'visible' });
    assert.equal(await newFolderBtn.getAttribute('aria-expanded'), 'true');
    assert.equal(await newFolderForm.getAttribute('id'), 'vault-new-folder-form');

    // Cancel returns focus to vault-new-folder-btn
    await newFolderForm.getByRole('button', { name: 'Cancel' }).click();
    await newFolderForm.waitFor({ state: 'detached' });
    assert.equal(await newFolderBtn.getAttribute('aria-expanded'), 'false');
    await page.waitForFunction(
      () => document.activeElement?.getAttribute('data-testid') === 'vault-new-folder-btn'
    );

    // Submit keeps accessible name & aria-busy while creating, then restores focus to vault-new-folder-btn
    await newFolderBtn.click();
    await newFolderForm.waitFor({ state: 'visible' });
    await newFolderForm.getByLabel('New folder name').fill('Design');
    holdMkdirResolve = () => {};
    const submitBtn = page.getByTestId('vault-create-folder-submit');
    await submitBtn.click();
    await page.waitForFunction(
      () => document.querySelector('[data-testid="vault-create-folder-submit"]')?.getAttribute('aria-busy') === 'true'
    );
    const busyInfo = await submitBtn.evaluate((btn) => {
      const svg = btn.querySelector('svg');
      return {
        ariaBusy: btn.getAttribute('aria-busy'),
        svgAriaHidden: svg?.getAttribute('aria-hidden'),
        text: (btn.textContent || '').trim(),
      };
    });
    assert.equal(busyInfo.ariaBusy, 'true');
    assert.equal(busyInfo.svgAriaHidden, 'true');
    assert.equal(busyInfo.text, 'Create', 'Submit button must retain non-empty accessible name while creating');

    // Release mkdir request
    const releaseMkdir = holdMkdirResolve;
    holdMkdirResolve = null;
    releaseMkdir();
    await newFolderForm.waitFor({ state: 'detached' });
    await page.waitForFunction(
      () => document.activeElement?.getAttribute('data-testid') === 'vault-new-folder-btn'
    );

    // 4. Bulk selection live announcements, aria-hidden icons, and Clear focus restoration
    const selectCheckboxes = page.getByRole('button', { name: 'Select' });
    await selectCheckboxes.nth(0).focus();
    await selectCheckboxes.nth(0).click();
    const bulkBar = page.getByTestId('vault-bulk-action-bar');
    await bulkBar.waitFor({ state: 'visible' });
    assert.equal(((await vaultStatus.textContent()) || '').trim(), '1 selected');

    await selectCheckboxes.nth(0).click();
    assert.equal(((await vaultStatus.textContent()) || '').trim(), '2 selected');

    // All icons in VaultBulkActionBar must have aria-hidden="true"
    const unhiddenBulkIcons = await bulkBar.evaluate((el) =>
      Array.from(el.querySelectorAll('svg')).filter((svg) => svg.getAttribute('aria-hidden') !== 'true').length
    );
    assert.equal(unhiddenBulkIcons, 0, 'All decorative icons in VaultBulkActionBar must have aria-hidden="true"');

    // Clicking Clear unmounts bar, moves focus to h2, announces "0 selected"
    await bulkBar.getByRole('button', { name: 'Clear' }).click();
    await bulkBar.waitFor({ state: 'detached' });
    await page.waitForFunction(() => document.activeElement?.tagName === 'H2');
    assert.equal(((await vaultStatus.textContent()) || '').trim(), '0 selected');

    // Run axe-core on vault explorer
    const vaultAxe = await new AxeBuilder({ page }).analyze();
    assert.deepEqual(
      vaultAxe.violations,
      [],
      `Expected 0 axe violations on vault explorer, got: ${JSON.stringify(vaultAxe.violations)}`
    );

    // 5. Open VaultMoveModal for Quarterly_Report.pdf
    await page.getByRole('button', { name: 'Select' }).nth(1).click();
    await bulkBar.waitFor({ state: 'visible' });
    await page.getByTestId('vault-bulk-move-btn').click();

    const moveDialog = page.getByRole('dialog');
    await moveDialog.waitFor({ state: 'visible' });
    const folderList = page.getByTestId('vault-move-folder-list');
    await folderList.getByRole('button', { name: 'Projects' }).waitFor({ state: 'visible' });

    // Semantic breadcrumbs: <nav><ol><li> with <span aria-current="page">
    const breadcrumbInfo = await moveDialog.evaluate((dialog) => {
      const nav = dialog.querySelector('nav');
      const ol = nav?.querySelector('ol');
      const items = ol ? Array.from(ol.querySelectorAll('li')) : [];
      const current = ol?.querySelector('[aria-current="page"]');
      const disabledButtons = nav ? Array.from(nav.querySelectorAll('button[disabled]')) : [];
      return {
        hasNav: Boolean(nav),
        hasOl: Boolean(ol),
        itemCount: items.length,
        currentTag: current?.tagName,
        currentText: (current?.textContent || '').trim(),
        disabledButtonCount: disabledButtons.length,
      };
    });
    assert.equal(breadcrumbInfo.hasNav, true);
    assert.equal(breadcrumbInfo.hasOl, true);
    assert.equal(breadcrumbInfo.itemCount, 1);
    assert.equal(breadcrumbInfo.currentTag, 'SPAN');
    assert.equal(breadcrumbInfo.currentText, 'Shared Vault');
    assert.equal(breadcrumbInfo.disabledButtonCount, 0);

    // All icons inside VaultMoveModal must have aria-hidden="true"
    const unhiddenMoveIcons = await moveDialog.evaluate((el) =>
      Array.from(el.querySelectorAll('svg')).filter((svg) => svg.getAttribute('aria-hidden') !== 'true').length
    );
    assert.equal(unhiddenMoveIcons, 0, 'All decorative icons in VaultMoveModal must have aria-hidden="true"');

    // Persistent polite status region exists in VaultMoveModal
    const moveFolderStatus = page.getByTestId('vault-move-folder-status');
    assert.equal(await moveFolderStatus.getAttribute('role'), 'status');
    assert.equal(await moveFolderStatus.getAttribute('aria-live'), 'polite');

    // Navigate into "Projects" with a deterministic fetch barrier to observe polite loading status and focus restoration to first enabled subfolder ("Archive")
    holdMoveFetch = true;
    await folderList.getByRole('button', { name: 'Projects' }).click();
    await page.waitForFunction(
      () => (document.querySelector('[data-testid="vault-move-folder-status"]')?.textContent || '').includes('Loading')
    );
    const activeDuringLoad = await page.evaluate(() => document.activeElement?.tagName);
    assert.notEqual(activeDuringLoad, 'BODY', 'Focus must not drop to body while move modal loads');

    holdMoveFetch = false;
    releaseMoveFetch?.();
    releaseMoveFetch = null;

    await folderList.getByRole('button', { name: 'Archive' }).waitFor({ state: 'visible' });
    await page.waitForFunction(
      () => (document.activeElement?.textContent || '').trim() === 'Archive'
    );

    // Navigate into empty subfolder "Archive" -> polite empty status + focus falls back to #vault-move-modal-title
    await folderList.getByRole('button', { name: 'Archive' }).click();
    await page.waitForFunction(
      () =>
        (document.querySelector('[data-testid="vault-move-folder-status"]')?.textContent || '').trim() ===
        'No subfolders in this location'
    );
    await page.waitForFunction(() => document.activeElement?.id === 'vault-move-modal-title');

    // Navigate back to "Projects" via breadcrumb -> focus restores to first enabled subfolder ("Archive")
    await moveDialog.locator('nav ol button', { hasText: 'Projects' }).click();
    await folderList.getByRole('button', { name: 'Broken' }).waitFor({ state: 'visible' });
    await page.waitForFunction(
      () => (document.activeElement?.textContent || '').trim() === 'Archive'
    );

    // Navigate into "Broken" (HTTP 500) -> assertive load error announces failure, polite empty state stays inactive, focus moves to retry button
    await folderList.getByRole('button', { name: 'Broken' }).click();
    const moveLoadError = page.getByTestId('vault-move-load-error');
    await page.waitForFunction(
      () => (document.querySelector('[data-testid="vault-move-load-error"]')?.textContent || '').trim().length > 0
    );
    assert.equal(await moveLoadError.getAttribute('role'), 'alert');
    assert.equal(await moveLoadError.getAttribute('aria-live'), 'assertive');
    assert.ok(((await moveLoadError.textContent()) || '').includes('Unable to load shared files'));
    assert.equal(((await moveFolderStatus.textContent()) || '').trim(), '');
    await page.waitForFunction(
      () => document.activeElement?.getAttribute('data-testid') === 'vault-move-retry-btn'
    );

    // Navigate back to "Projects" and trigger a move failure -> assertive vault-move-error announces failure
    await moveDialog.locator('nav ol button', { hasText: 'Projects' }).click();
    await folderList.getByRole('button', { name: 'Archive' }).waitFor({ state: 'visible' });
    await page.getByTestId('vault-move-confirm-btn').click();
    const moveError = page.getByTestId('vault-move-error');
    await page.waitForFunction(
      () => (document.querySelector('[data-testid="vault-move-error"]')?.textContent || '').trim().length > 0
    );
    assert.equal(await moveError.getAttribute('role'), 'alert');
    assert.equal(await moveError.getAttribute('aria-live'), 'assertive');
    assert.equal(((await moveError.textContent()) || '').trim(), 'Destination already exists');

    // 6. Verify error banner contrast >= 4.5:1 across default light, soft light, and dark themes
    const defaultLightRatio = await measureErrorBannerContrast(page);
    assert.ok(
      defaultLightRatio >= 4.5,
      `Default light error banner contrast must be >= 4.5:1, got ${defaultLightRatio.toFixed(2)}:1`
    );
    await maybeScreenshot(page, 'vault-move-modal-error-light.png');

    // Axe-core on open VaultMoveModal in default light
    const modalLightAxe = await new AxeBuilder({ page }).analyze();
    assert.deepEqual(
      modalLightAxe.violations,
      [],
      `Expected 0 axe violations on VaultMoveModal (light), got: ${JSON.stringify(modalLightAxe.violations)}`
    );

    // Soft light theme
    await page.evaluate(async () => {
      document.documentElement.setAttribute('data-surface-style', 'soft');
      void document.documentElement.offsetHeight;
      await Promise.all(
        document.getAnimations({ subtree: true }).map((anim) => anim.finished.catch(() => {}))
      );
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    const softLightRatio = await measureErrorBannerContrast(page);
    assert.ok(
      softLightRatio >= 4.5,
      `Soft light error banner contrast must be >= 4.5:1, got ${softLightRatio.toFixed(2)}:1`
    );

    // Dark theme
    await page.evaluate(async () => {
      document.documentElement.removeAttribute('data-surface-style');
      document.documentElement.classList.add('dark');
      void document.documentElement.offsetHeight;
      await Promise.all(
        document.getAnimations({ subtree: true }).map((anim) => anim.finished.catch(() => {}))
      );
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    const darkRatio = await measureErrorBannerContrast(page);
    assert.ok(
      darkRatio >= 4.5,
      `Dark mode error banner contrast must be >= 4.5:1, got ${darkRatio.toFixed(2)}:1`
    );
    await maybeScreenshot(page, 'vault-move-modal-error-dark.png');

    // Axe-core on open VaultMoveModal in dark mode
    const modalDarkAxe = await new AxeBuilder({ page }).analyze();
    assert.deepEqual(
      modalDarkAxe.violations,
      [],
      `Expected 0 axe violations on VaultMoveModal (dark), got: ${JSON.stringify(modalDarkAxe.violations)}`
    );

    console.log(
      `PASS vaultExplorerA11y (contrast defaultLight=${defaultLightRatio.toFixed(2)}:1, softLight=${softLightRatio.toFixed(2)}:1, dark=${darkRatio.toFixed(2)}:1)`
    );
  } finally {
    if (browser) await browser.close();
    await viteServer.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
