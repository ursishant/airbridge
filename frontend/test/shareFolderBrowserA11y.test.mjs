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
    <title>AirBridge Shared Folder Navigation &amp; A11y Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@share-folder-browser-a11y-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { I18nProvider } from '/src/i18n/index.ts';
import { ShareDownloadPage } from '/src/components/ShareDownloadPage.tsx';
import { VaultExplorerChrome } from '/src/components/VaultExplorerChrome.tsx';
import { VaultMoveModal } from '/src/components/VaultMoveModal.tsx';

function VaultChromeHarness() {
  const [currentDir, setCurrentDir] = useState('Projects/2026');
  const [dragTargetDir, setDragTargetDir] = useState(null);
  const [lastDrop, setLastDrop] = useState('');

  return React.createElement(
    'main',
    {
      className: 'min-h-screen p-6 max-w-2xl mx-auto space-y-4',
      style: { background: 'var(--surface)', color: 'var(--text-primary)' },
    },
    React.createElement('h1', { className: 'text-base font-semibold' }, 'Vault Explorer Chrome Harness'),
    React.createElement(
      'button',
      {
        type: 'button',
        'data-testid': 'initial-focus-sentinel',
        className: 'ab-btn ab-btn-ghost h-8 px-3 text-xs',
      },
      'Sentinel'
    ),
    React.createElement(VaultExplorerChrome, {
      currentDir,
      canMutateVault: true,
      dragTargetDir,
      showNewFolderForm: false,
      newFolderName: '',
      isCreatingFolder: false,
      onNavigateDir: setCurrentDir,
      onDragTargetChange: setDragTargetDir,
      onDropMove: (sourceRel, targetDir) => setLastDrop(sourceRel + '->' + targetDir),
      onNewFolderNameChange: () => {},
      onCreateFolderSubmit: (e) => e.preventDefault(),
      onCancelNewFolder: () => {},
    }),
    React.createElement(
      'div',
      { 'data-testid': 'vault-drop-result', className: 'text-xs' },
      lastDrop
    )
  );
}

function VaultMoveModalHarness() {
  const [open, setOpen] = useState(true);
  return React.createElement(
    'main',
    {
      className: 'min-h-screen p-6 max-w-2xl mx-auto space-y-4',
      style: { background: 'var(--surface)', color: 'var(--text-primary)' },
    },
    React.createElement('h1', { className: 'text-base font-semibold' }, 'Vault Move Modal Harness'),
    open
      ? React.createElement(VaultMoveModal, {
          items: [{ relPath: 'report.pdf', name: 'report.pdf', isDirectory: false }],
          currentDir: '',
          onMoved: () => setOpen(false),
          onClose: () => setOpen(false),
        })
      : null
  );
}

function HarnessApp() {
  const params = new URLSearchParams(window.location.search);
  const scenario = params.get('scenario') || 'share-bundle';
  const lang = params.get('lang') || 'en';

  const body =
    scenario === 'vault-chrome'
      ? React.createElement(VaultChromeHarness)
      : scenario === 'vault-move'
        ? React.createElement(VaultMoveModalHarness)
        : React.createElement(ShareDownloadPage, { token: 'tok-bundle' });

  return React.createElement(
    LazyMotion,
    { features: domAnimation },
    React.createElement(
      I18nProvider,
      { languagePreference: lang },
      body
    )
  );
}

createRoot(document.getElementById('root')).render(React.createElement(HarnessApp));
`;

function createHarnessPlugin() {
  const virtualId = '/@share-folder-browser-a11y-harness';
  const resolvedId = '\0share-folder-browser-a11y-harness';
  return {
    name: 'share-folder-browser-a11y-harness',
    resolveId(id) {
      if (id === virtualId) return resolvedId;
      return null;
    },
    load(id) {
      if (id === resolvedId) return HARNESS_ENTRY;
      return null;
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const url = req.url || '';
        if (url === '/harness' || url.startsWith('/harness?')) {
          server
            .transformIndexHtml(url, HARNESS_HTML)
            .then((html) => {
              res.statusCode = 200;
              res.setHeader('Content-Type', 'text/html; charset=utf-8');
              res.end(html);
            })
            .catch(next);
          return;
        }
        next();
      });
    },
  };
}

function resolveChromiumExecutable() {
  if (
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH &&
    fs.existsSync(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH)
  ) {
    return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  }
  const systemChrome = '/usr/bin/google-chrome';
  if (fs.existsSync(systemChrome)) {
    return systemChrome;
  }
  return undefined;
}

async function runAxeAudit(page, label) {
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  assert.deepEqual(
    results.violations.map((v) => ({
      id: v.id,
      impact: v.impact,
      nodes: v.nodes.map((n) => n.target),
    })),
    [],
    `Unexpected axe-core violations in ${label}`
  );
}

async function testShareBundleFolderA11y(browser, baseUrl, captureScreenshots) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    serviceWorkers: 'block',
  });
  try {
    const page = await context.newPage();

    await page.route('**/api/share/tok-bundle**', async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname.endsWith('/entries')) {
        await route.fallback();
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          id: 'share-bundle-1',
          token: 'tok-bundle',
          mode: 'send',
          name: 'Vacation Bundle',
          isBundle: true,
          isDirectory: false,
          size: 409600,
          itemCount: 2,
          items: [
            {
              index: 0,
              name: 'Photos',
              isDirectory: true,
              size: 204800,
              fileCount: 3,
            },
            {
              index: 1,
              name: 'notes.txt',
              isDirectory: false,
              size: 1024,
              fileCount: null,
            },
          ],
          requiresPin: false,
          autoAccept: true,
          singleUse: false,
          maxDownloads: null,
          downloadCount: 0,
          verified: true,
          accessToken: 'acc-1',
          hostName: 'MacBook Pro',
          expiresAt: null,
        }),
      });
    });

    await page.route('**/api/share/tok-bundle/entries**', async (route) => {
      const url = new URL(route.request().url());
      const subPath = url.searchParams.get('path') || '';
      if (subPath === 'Trips') {
        await new Promise((resolve) => setTimeout(resolve, 120));
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            itemIndex: 0,
            rootName: 'Photos',
            path: 'Trips',
            entries: [
              {
                name: 'beach.jpg',
                path: 'Trips/beach.jpg',
                isDirectory: false,
                size: 204800,
                fileCount: null,
              },
            ],
          }),
        });
        return;
      }
      if (subPath === 'EmptySub') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            itemIndex: 0,
            rootName: 'Photos',
            path: 'EmptySub',
            entries: [],
          }),
        });
        return;
      }
      if (subPath === 'ErrorSub') {
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Internal error' }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          itemIndex: 0,
          rootName: 'Photos',
          path: '',
          entries: [
            {
              name: 'Trips',
              path: 'Trips',
              isDirectory: true,
              size: 204800,
              fileCount: 1,
            },
            {
              name: 'EmptySub',
              path: 'EmptySub',
              isDirectory: true,
              size: 0,
              fileCount: 0,
            },
            {
              name: 'ErrorSub',
              path: 'ErrorSub',
              isDirectory: true,
              size: 0,
              fileCount: 0,
            },
          ],
        }),
      });
    });

    await page.goto(`${baseUrl}/harness?scenario=share-bundle&lang=en`, {
      waitUntil: 'domcontentloaded',
    });

    // 1. Verify Browse button and Download ZIP button satisfy WCAG SC 2.5.3 & 4.1.2
    const browseBtn = page.getByTestId('share-bundle-browse-0');
    await browseBtn.waitFor({ state: 'visible' });
    assert.equal((await browseBtn.innerText()).trim(), 'Browse');
    assert.equal(await browseBtn.getAttribute('aria-label'), 'Browse folder Photos');
    assert.equal(await browseBtn.getAttribute('aria-expanded'), 'false');

    const downloadZipBtn = page.getByRole('button', { name: 'Download ZIP: Photos' });
    await downloadZipBtn.waitFor({ state: 'visible' });
    assert.equal((await downloadZipBtn.innerText()).trim(), 'Download ZIP');

    // Expand bundle folder and verify Hide button accessible name updates
    await browseBtn.click();
    assert.equal((await browseBtn.innerText()).trim(), 'Hide');
    assert.equal(await browseBtn.getAttribute('aria-label'), 'Hide folder Photos');
    assert.equal(await browseBtn.getAttribute('aria-expanded'), 'true');

    // 2. Verify persistent LiveStatusRegion containers exist in ShareFolderBrowser
    const loadingRegion = page.getByTestId('share-folder-loading-item-0');
    const errorRegion = page.getByTestId('share-folder-error-item-0');
    const emptyRegion = page.getByTestId('share-folder-empty-item-0');

    assert.equal(await loadingRegion.count(), 1);
    assert.equal(await loadingRegion.getAttribute('role'), 'status');
    assert.equal(await loadingRegion.getAttribute('aria-live'), 'polite');

    assert.equal(await errorRegion.count(), 1);
    assert.equal(await errorRegion.getAttribute('role'), 'alert');
    assert.equal(await errorRegion.getAttribute('aria-live'), 'assertive');

    assert.equal(await emptyRegion.count(), 1);
    assert.equal(await emptyRegion.getAttribute('role'), 'status');
    assert.equal(await emptyRegion.getAttribute('aria-live'), 'polite');

    // Verify subfolder button aria-label has no literal braces
    const tripsBtn = page.getByTestId('share-folder-dir-Trips');
    await tripsBtn.waitFor({ state: 'visible' });
    assert.equal(await tripsBtn.getAttribute('aria-label'), 'Open folder Trips');

    // 3. Click Trips subfolder -> loading announces via role="status", focus moves to active crumb
    await tripsBtn.click();
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="share-folder-loading-item-0"]')
          ?.textContent?.includes('Loading'),
      undefined,
      { timeout: 3000 }
    );
    await page.getByTestId('share-folder-file-Trips/beach.jpg').waitFor({ state: 'visible' });

    await page.waitForFunction(
      () =>
        document.activeElement?.getAttribute('data-testid') === 'share-folder-crumb-0' &&
        document.activeElement?.getAttribute('aria-current') === 'location',
      undefined,
      { timeout: 3000 }
    );

    if (captureScreenshots) {
      await page.screenshot({ path: '/tmp/share-folder-browser-expanded.png' });
    }

    await runAxeAudit(page, 'ShareDownloadPage with expanded ShareFolderBrowser');

    // 4. Navigate back to root and open EmptySub -> polite status announces empty folder
    await page.getByTestId('share-folder-crumb-root-item-0').click();
    await page.waitForFunction(
      () =>
        document.activeElement?.getAttribute('data-testid') === 'share-folder-crumb-root-item-0' &&
        document.activeElement?.getAttribute('aria-current') === 'location',
      undefined,
      { timeout: 3000 }
    );
    await page.getByTestId('share-folder-dir-EmptySub').click();
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="share-folder-empty-item-0"]')
          ?.textContent?.includes('This folder is empty.'),
      undefined,
      { timeout: 3000 }
    );
    await page.waitForFunction(
      () =>
        document.activeElement?.getAttribute('data-testid') === 'share-folder-crumb-0' &&
        document.activeElement?.getAttribute('aria-current') === 'location',
      undefined,
      { timeout: 3000 }
    );

    // 5. Navigate back to root and open ErrorSub -> assertive alert announces load error
    await page.getByTestId('share-folder-crumb-root-item-0').click();
    await page.getByTestId('share-folder-dir-ErrorSub').click();
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="share-folder-error-item-0"]')
          ?.textContent?.includes('Could not load folder contents.'),
      undefined,
      { timeout: 3000 }
    );
    await page.waitForFunction(
      () =>
        document.activeElement?.getAttribute('data-testid') === 'share-folder-crumb-0' &&
        document.activeElement?.getAttribute('aria-current') === 'location',
      undefined,
      { timeout: 3000 }
    );

    console.log('  [PASS] ShareDownloadPage & ShareFolderBrowser Label in Name, live regions, and focus handoff');
  } finally {
    await context.close();
  }
}

async function testVaultExplorerChromeFocusAndDnd(browser, baseUrl) {
  const context = await browser.newContext({
    viewport: { width: 1024, height: 700 },
    serviceWorkers: 'block',
  });
  try {
    const page = await context.newPage();
    await page.goto(`${baseUrl}/harness?scenario=vault-chrome`, {
      waitUntil: 'domcontentloaded',
    });

    const nav = page.getByTestId('vault-breadcrumbs');
    await nav.waitFor({ state: 'visible' });

    // Initial mount must not steal focus onto the active crumb
    const activeCrumbInitial = nav.locator('[aria-current="location"]');
    assert.equal(await activeCrumbInitial.count(), 1);
    assert.equal((await activeCrumbInitial.innerText()).trim(), '2026');
    const activeTagOnMount = await page.evaluate(() => document.activeElement?.tagName || '');
    assert.notEqual(activeTagOnMount, 'SPAN');

    // Click ancestor crumb "Projects" -> focus transfers to new active crumb "Projects"
    await nav.getByRole('button', { name: 'Projects' }).click();
    await page.waitForFunction(
      () =>
        document.activeElement?.getAttribute('aria-current') === 'location' &&
        document.activeElement?.textContent?.trim() === 'Projects',
      undefined,
      { timeout: 3000 }
    );

    // Verify drag-and-drop onto ancestor crumb ("Shared Vault") still works
    await page.evaluate(() => {
      const rootBtn = Array.from(
        document.querySelectorAll('[data-testid="vault-breadcrumbs"] button')
      ).find((btn) => btn.textContent?.trim() === 'Shared Vault');
      const dt = new DataTransfer();
      dt.setData('application/x-airbridge-vault-move', 'Projects/plan.md');
      rootBtn.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
      rootBtn.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
    });
    assert.equal(await page.getByTestId('vault-drop-result').innerText(), 'Projects/plan.md->');

    await runAxeAudit(page, 'VaultExplorerChrome breadcrumbs');
    console.log('  [PASS] VaultExplorerChrome aria-current="location", focus handoff, and drag-and-drop');
  } finally {
    await context.close();
  }
}

async function testVaultMoveModalFocusHandoff(browser, baseUrl, captureScreenshots) {
  const context = await browser.newContext({
    viewport: { width: 1024, height: 760 },
    serviceWorkers: 'block',
  });
  try {
    const page = await context.newPage();

    await page.route('**/api/files**', async (route) => {
      const url = new URL(route.request().url());
      const dir = url.searchParams.get('dir') || '';
      if (dir === 'Archive') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            files: [{ name: '2026', relPath: 'Archive/2026', isDirectory: true, size: 0 }],
          }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          files: [{ name: 'Archive', relPath: 'Archive', isDirectory: true, size: 0 }],
        }),
      });
    });

    await page.goto(`${baseUrl}/harness?scenario=vault-move`, {
      waitUntil: 'domcontentloaded',
    });

    const archiveBtn = page.getByRole('button', { name: 'Archive' });
    await archiveBtn.waitFor({ state: 'visible' });

    // Clicking subfolder moves focus to active breadcrumb "Archive" with aria-current="location"
    await archiveBtn.click();
    await page.waitForFunction(
      () =>
        document.activeElement?.getAttribute('aria-current') === 'location' &&
        document.activeElement?.textContent?.trim() === 'Archive',
      undefined,
      { timeout: 3000 }
    );

    if (captureScreenshots) {
      await page.screenshot({ path: '/tmp/vault-move-modal-breadcrumbs.png' });
    }

    // Clicking Up button moves focus to active breadcrumb "Shared Vault"
    await page.getByRole('button', { name: 'Up one folder' }).click();
    await page.waitForFunction(
      () =>
        document.activeElement?.getAttribute('aria-current') === 'location' &&
        document.activeElement?.textContent?.trim() === 'Shared Vault',
      undefined,
      { timeout: 3000 }
    );

    await runAxeAudit(page, 'VaultMoveModal breadcrumbs');
    console.log('  [PASS] VaultMoveModal aria-current="location" and focus handoff');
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
    await testShareBundleFolderA11y(browser, baseUrl, captureScreenshots);
    await testVaultExplorerChromeFocusAndDnd(browser, baseUrl);
    await testVaultMoveModalFocusHandoff(browser, baseUrl, captureScreenshots);
    console.log('\nAll shared folder browser & Vault navigation accessibility tests passed.');
  } finally {
    await browser.close();
    await viteServer.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
