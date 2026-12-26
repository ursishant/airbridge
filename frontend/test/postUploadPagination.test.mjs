import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from 'playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '..');
const screenshotDir = process.env.PAGINATION_SCREENSHOT_DIR || '';

const HARNESS_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>AirBridge Post-Upload Pagination Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@pagination-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { I18nProvider } from '/src/i18n/index.ts';
import { TransferManagerContext } from '/src/hooks/useTransferManager.ts';
import { FileTransfer } from '/src/components/FileTransfer.tsx';
import { FolderBrowser } from '/src/components/FolderBrowser.tsx';
import { TransferTray } from '/src/components/TransferTray.tsx';

const MOCK_SERVER_INFO = {
  primaryIp: '192.168.1.42',
  port: 5050,
  httpsPort: 5443,
  os: 'macOS',
  isMac: true,
  isWindows: false,
  isLinux: false,
  isHost: true,
  downloadsDir: '/Users/tester/Downloads/AirBridge',
  allIps: [{ address: '192.168.1.42', interface: 'en0', isWifi: true }],
};

const MOCK_TRANSFER_MANAGER = {
  jobs: [],
  activeCount: 0,
  queuedCount: 0,
  pausedCount: 0,
  failedCount: 0,
  enqueueUpload: () => 'u1',
  enqueueFolderUpload: () => 'f1',
  enqueueDownload: () => 'd1',
  recordCompletedDownload: () => 'd2',
  pauseTransfer: () => {},
  resumeTransfer: () => {},
  cancelTransfer: () => {},
  retryTransfer: () => {},
  retryTransferFile: () => {},
  skipTransferFile: () => {},
  redownloadTransfer: () => {},
  dismissTransfer: () => {},
  clearCompleted: () => {},
  getActiveDownload: () => undefined,
  getActiveDownloadForKey: () => undefined,
};

function makeVaultFiles(count) {
  const files = new Array(count);
  for (let i = 0; i < count; i += 1) {
    const padded = String(i + 1).padStart(4, '0');
    const isDoc = i % 2 === 0;
    const name = isDoc ? 'doc-' + padded + '.pdf' : 'clip-' + padded + '.mp4';
    files[i] = {
      name,
      size: 1024 * ((i % 250) + 1),
      path: '/api/download/' + name,
      isDirectory: false,
      modifiedAt: 1735000000000 - i * 1000,
    };
  }
  return files;
}

function makeFolder(count) {
  const files = new Array(count);
  for (let i = 0; i < count; i += 1) {
    const padded = String(i + 1).padStart(4, '0');
    const name = 'batch-' + String(Math.floor(i / 100) + 1).padStart(2, '0') + '/photo-' + padded + '.txt';
    files[i] = {
      name,
      size: 2048 + (i % 512),
      path: '/api/download/BigArchive/' + name,
      isDirectory: false,
    };
  }
  return {
    name: 'BigArchive',
    archivePath: '/api/download/BigArchive.zip',
    totalBytes: count * 2300,
    files,
  };
}

function makeTransferJob(fileCount) {
  const files = new Array(fileCount);
  for (let i = 0; i < fileCount; i += 1) {
    const padded = String(i + 1).padStart(4, '0');
    files[i] = {
      fileKey: 'file-' + padded,
      name: 'asset-' + padded + '.bin',
      relativePath: 'Dataset/asset-' + padded + '.bin',
      size: 4096 + (i % 1024),
      status: i === 0 ? 'uploading' : i < 10 ? 'completed' : 'queued',
      percent: i === 0 ? 42 : i < 10 ? 100 : 0,
      canRetry: false,
    };
  }
  return {
    id: 'job-multi-500',
    kind: 'upload',
    label: 'Dataset (' + fileCount + ' files)',
    status: 'active',
    percent: 18,
    loadedBytes: 18 * 1024 * 1024,
    totalBytes: 100 * 1024 * 1024,
    totalFiles: fileCount,
    fileIndex: 10,
    speedMBs: 24.5,
    etaSecs: 14,
    canPause: true,
    canRetry: true,
    files,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

function VaultHarness({ count }) {
  const files = React.useMemo(() => makeVaultFiles(count), [count]);
  return React.createElement(
    TransferManagerContext,
    { value: MOCK_TRANSFER_MANAGER },
    React.createElement(
      'main',
      { className: 'min-h-screen p-6 max-w-5xl mx-auto', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
      React.createElement(FileTransfer, {
        isMac: true,
        serverInfo: MOCK_SERVER_INFO,
        files,
        vaultStatus: 'ready',
        onOptimisticRemove: () => {},
        onRefreshFiles: () => {},
        showToast: () => {},
      })
    )
  );
}

function FolderHarness({ count }) {
  const [folder, setFolder] = React.useState(() => makeFolder(count));
  return React.createElement(
    TransferManagerContext,
    { value: MOCK_TRANSFER_MANAGER },
    React.createElement(
      'main',
      { className: 'min-h-screen p-6 max-w-5xl mx-auto', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
      React.createElement(FolderBrowser, {
        folder,
        localDownloadTimings: {},
        onBack: () => {},
        onUpdateFolder: setFolder,
        onDownload: () => {},
        onPreviewFile: () => {},
        onDecryptFile: () => {},
        showToast: () => {},
      })
    )
  );
}

function TransferTrayHarness({ count }) {
  const job = React.useMemo(() => makeTransferJob(count), [count]);
  const managerValue = React.useMemo(
    () => ({
      ...MOCK_TRANSFER_MANAGER,
      jobs: [job],
      activeCount: 1,
    }),
    [job]
  );

  return React.createElement(
    TransferManagerContext,
    { value: managerValue },
    React.createElement(
      'main',
      { className: 'min-h-screen p-6', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
      React.createElement(TransferTray, { showToast: () => {} })
    )
  );
}

function AppHarness() {
  const params = new URLSearchParams(window.location.search);
  const view = params.get('view') || 'vault';
  const count = Number(params.get('count') || '2000');

  return React.createElement(
    I18nProvider,
    null,
    React.createElement(
      LazyMotion,
      { features: domAnimation, strict: true },
      view === 'folder'
        ? React.createElement(FolderHarness, { count })
        : view === 'tray'
          ? React.createElement(TransferTrayHarness, { count })
          : React.createElement(VaultHarness, { count })
    )
  );
}

createRoot(document.getElementById('root')).render(React.createElement(AppHarness));
`;

function resolveChromiumExecutable() {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
    return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  }
  const bundled = chromium.executablePath();
  if (bundled && fs.existsSync(bundled)) {
    return undefined;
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
    name: 'airbridge-pagination-harness',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        if (req.url?.startsWith('/pagination-harness.html')) {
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
      if (id === '/@pagination-harness') return id;
      return null;
    },
    load(id) {
      if (id === '/@pagination-harness') return HARNESS_ENTRY;
      return null;
    },
  };
}

async function setupMockRoutes(page) {
  page.on('pageerror', (err) => {
    console.error('  [pageerror]', err);
  });
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      console.error('  [console.error]', msg.text());
    }
  });
  await page.route('**/api/share-links*', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ links: [] }),
    })
  );
  await page.route('**/api/folder-manifest/*', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ folderName: 'BigArchive', totalBytes: 0, files: [] }),
    })
  );
  await page.route('**/api/download/*', (route) =>
    route.fulfill({
      status: 204,
      body: '',
    })
  );
}

async function countDomNodes(page) {
  return page.evaluate(() => document.querySelectorAll('*').length);
}

async function testVaultPagination(browser, baseUrl) {
  console.log('Testing FileTransfer (Vault table & grid) 50-item pagination at N=2,000...');
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  await setupMockRoutes(page);
  await page.goto(`${baseUrl}/pagination-harness.html?view=vault&count=2000`, {
    waitUntil: 'networkidle',
  });

  const showMoreBtn = page.getByTestId('vault-show-more-btn');
  await showMoreBtn.waitFor({ state: 'visible' });

  const initialTableRows = await page.locator('[role="tabpanel"] > div.rounded-2xl > div').count();
  const initialDomNodes = await countDomNodes(page);
  const initialBtnText = (await showMoreBtn.textContent())?.trim() || '';

  console.log(
    `  Vault table initial: rows=${initialTableRows}, domNodes=${initialDomNodes}, button="${initialBtnText}"`
  );
  assert.equal(initialTableRows, 50, 'Expected 50 initial Vault table rows');
  assert.ok(
    initialBtnText.includes('50') && initialBtnText.includes('1,950'),
    `Expected Show more text with 50 and 1,950 remaining, got "${initialBtnText}"`
  );
  assert.ok(
    initialDomNodes < 3500,
    `Expected initial Vault DOM nodes < 3,500, got ${initialDomNodes}`
  );

  // Scroll down to Show more and verify clicking appends 50 rows without resetting scroll
  await showMoreBtn.scrollIntoViewIfNeeded();
  const scrollBefore = await page.evaluate(() => window.scrollY);
  assert.ok(scrollBefore > 100, `Expected non-zero scrollY before clicking Show more, got ${scrollBefore}`);

  if (screenshotDir) {
    await page.screenshot({ path: path.join(screenshotDir, 'pagination-vault-table.png') });
  }

  await showMoreBtn.click();
  await page.waitForFunction(
    () => document.querySelectorAll('[role="tabpanel"] > div.rounded-2xl > div').length === 100
  );
  const scrollAfter = await page.evaluate(() => window.scrollY);
  const afterBtnText = (await showMoreBtn.textContent())?.trim() || '';
  assert.ok(
    afterBtnText.includes('50') && afterBtnText.includes('1,900'),
    `Expected 1,900 remaining after Show more, got "${afterBtnText}"`
  );
  assert.ok(
    Math.abs(scrollAfter - scrollBefore) < 50,
    `Expected scroll position to remain stable (before=${scrollBefore}, after=${scrollAfter})`
  );

  // Verify Select all selects all 2,000 filteredFiles, not just visible 100
  const firstSelectBtn = page.locator('[role="tabpanel"] button[aria-pressed="false"]').first();
  await firstSelectBtn.click();
  const toggleSelectAllBtn = page.getByRole('button', { name: /1 selected/i });
  await toggleSelectAllBtn.click();
  const deleteBulkBtn = page.getByRole('button', { name: /Delete \(2000\)/i });
  await deleteBulkBtn.waitFor({ state: 'visible' });
  await page.getByRole('button', { name: /^Clear$/i }).click();

  // Search and clear search, measuring search-clear remount duration
  const searchInput = page.locator('input[placeholder*="Search"], input[aria-label*="Search"]').first();
  await searchInput.fill('doc-0001');
  await page.waitForFunction(
    () => document.querySelectorAll('[role="tabpanel"] > div.rounded-2xl > div').length === 1
  );

  const searchClearDurationMs = await page.evaluate(async () => {
    const input = document.querySelector('input[placeholder*="Search"], input[aria-label*="Search"]');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    const t0 = performance.now();
    setter.call(input, '');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return performance.now() - t0;
  });

  const rowsAfterClear = await page.locator('[role="tabpanel"] > div.rounded-2xl > div').count();
  const clearBtnText = (await showMoreBtn.textContent())?.trim() || '';
  console.log(
    `  Vault search-clear: rows=${rowsAfterClear}, duration=${searchClearDurationMs.toFixed(1)}ms`
  );
  assert.equal(rowsAfterClear, 50, 'Expected search clear to reset Vault table to 50 rows');
  assert.ok(clearBtnText.includes('1,950'), `Expected 1,950 remaining after clear, got "${clearBtnText}"`);
  assert.ok(
    (await countDomNodes(page)) < 3500,
    'Expected Vault DOM nodes after search clear to stay under 3,500'
  );

  // Expand to 100 then switch to Grid view -> resets to 50 cards
  await showMoreBtn.click();
  await page.waitForFunction(
    () => document.querySelectorAll('[role="tabpanel"] > div.rounded-2xl > div').length === 100
  );
  const gridToggle = page.getByRole('button', { name: /Grid view/i });
  await gridToggle.click();
  await page.waitForFunction(
    () => document.querySelectorAll('[role="tabpanel"] > div.grid > div').length === 50
  );
  const gridCardsInitial = await page.locator('[role="tabpanel"] > div.grid > div').count();
  assert.equal(gridCardsInitial, 50, 'Expected 50 initial Vault grid cards');

  await showMoreBtn.click();
  await page.waitForFunction(
    () => document.querySelectorAll('[role="tabpanel"] > div.grid > div').length === 100
  );

  // Switch filter tab -> resets to 50 cards
  const docsTab = page.getByRole('tab', { name: /Docs/i });
  await docsTab.click();
  await page.waitForFunction(
    () => document.querySelectorAll('[role="tabpanel"] > div.grid > div').length === 50
  );

  await page.close();
  console.log('  [PASS] FileTransfer (Vault table & grid)');
}

async function testFolderBrowserPagination(browser, baseUrl) {
  console.log('Testing FolderBrowser 50-item pagination at N=2,000...');
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  await setupMockRoutes(page);
  await page.goto(`${baseUrl}/pagination-harness.html?view=folder&count=2000`, {
    waitUntil: 'networkidle',
  });

  const showMoreBtn = page.getByTestId('folder-show-more-btn');
  await showMoreBtn.waitFor({ state: 'visible' });

  const initialRows = await page.locator('[data-testid="folder-browser"] > div.rounded-2xl > div').count();
  const initialDomNodes = await countDomNodes(page);
  const initialBtnText = (await showMoreBtn.textContent())?.trim() || '';

  console.log(
    `  FolderBrowser initial: rows=${initialRows}, domNodes=${initialDomNodes}, button="${initialBtnText}"`
  );
  assert.equal(initialRows, 50, 'Expected 50 initial FolderBrowser rows');
  assert.ok(
    initialBtnText.includes('50') && initialBtnText.includes('1,950'),
    `Expected Show more text with 50 and 1,950 remaining, got "${initialBtnText}"`
  );
  assert.ok(
    initialDomNodes < 3500,
    `Expected initial FolderBrowser DOM nodes < 3,500, got ${initialDomNodes}`
  );

  if (screenshotDir) {
    await showMoreBtn.scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(screenshotDir, 'pagination-folder-browser.png') });
  }

  await showMoreBtn.click();
  await page.waitForFunction(
    () => document.querySelectorAll('[data-testid="folder-browser"] > div.rounded-2xl > div').length === 100
  );

  // Search and clear search, measuring search-clear remount duration
  const searchInput = page.locator('[data-testid="folder-browser"] input[type="text"]');
  await searchInput.fill('photo-0001');
  await page.waitForFunction(
    () => document.querySelectorAll('[data-testid="folder-browser"] > div.rounded-2xl > div').length === 1
  );

  const searchClearDurationMs = await page.evaluate(async () => {
    const input = document.querySelector('[data-testid="folder-browser"] input[type="text"]');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    const t0 = performance.now();
    setter.call(input, '');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return performance.now() - t0;
  });

  const rowsAfterClear = await page.locator('[data-testid="folder-browser"] > div.rounded-2xl > div').count();
  console.log(
    `  FolderBrowser search-clear: rows=${rowsAfterClear}, duration=${searchClearDurationMs.toFixed(1)}ms`
  );
  assert.equal(rowsAfterClear, 50, 'Expected FolderBrowser search clear to reset to 50 rows');
  assert.ok(
    (await countDomNodes(page)) < 3500,
    'Expected FolderBrowser DOM nodes after search clear to stay under 3,500'
  );

  await page.close();
  console.log('  [PASS] FolderBrowser');
}

async function testTransferTrayPagination(browser, baseUrl) {
  console.log('Testing TransferTray 50-item pagination at N=500...');
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  await setupMockRoutes(page);
  await page.goto(`${baseUrl}/pagination-harness.html?view=tray&count=500`, {
    waitUntil: 'networkidle',
  });

  const toggleBtn = page.getByTestId('transfer-job-toggle');
  await toggleBtn.waitFor({ state: 'visible' });
  await toggleBtn.click();

  const drawer = page.getByTestId('transfer-file-drawer');
  await drawer.waitFor({ state: 'visible' });

  const initialRows = await drawer.locator('[data-testid="transfer-file-row"]').count();
  const showMoreBtn = drawer.getByTestId('transfer-job-show-more-btn');
  await showMoreBtn.waitFor({ state: 'visible' });
  const initialBtnText = (await showMoreBtn.textContent())?.trim() || '';

  console.log(
    `  TransferTray initial expanded: rows=${initialRows}, button="${initialBtnText}"`
  );
  assert.equal(initialRows, 50, 'Expected 50 initial transfer-file-row items');
  assert.ok(
    initialBtnText.includes('50') && initialBtnText.includes('450'),
    `Expected Show more text with 50 and 450 remaining, got "${initialBtnText}"`
  );

  await showMoreBtn.scrollIntoViewIfNeeded();
  if (screenshotDir) {
    await page.screenshot({ path: path.join(screenshotDir, 'pagination-transfer-tray.png') });
  }

  await showMoreBtn.click();
  await page.waitForFunction(
    () => document.querySelectorAll('[data-testid="transfer-file-row"]').length === 100
  );
  const afterBtnText = (await showMoreBtn.textContent())?.trim() || '';
  assert.ok(
    afterBtnText.includes('50') && afterBtnText.includes('400'),
    `Expected 400 remaining after Show more, got "${afterBtnText}"`
  );

  // Collapse and re-expand -> resets back to 50 rows
  await toggleBtn.click();
  await drawer.waitFor({ state: 'hidden' });
  await toggleBtn.click();
  await drawer.waitFor({ state: 'visible' });

  const rowsAfterReopen = await drawer.locator('[data-testid="transfer-file-row"]').count();
  const reopenBtnText = (await showMoreBtn.textContent())?.trim() || '';
  assert.equal(rowsAfterReopen, 50, 'Expected collapsing and re-expanding drawer to reset to 50 rows');
  assert.ok(
    reopenBtnText.includes('450'),
    `Expected 450 remaining after re-expanding drawer, got "${reopenBtnText}"`
  );

  await page.close();
  console.log('  [PASS] TransferTray');
}

async function main() {
  const viteServer = await createServer({
    root: frontendRoot,
    configFile: path.join(frontendRoot, 'vite.config.ts'),
    server: { port: 0, host: '127.0.0.1' },
    plugins: [createHarnessPlugin()],
    logLevel: 'error',
  });
  await viteServer.listen();
  const address = viteServer.httpServer.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const executablePath = resolveChromiumExecutable();
  const browser = await chromium.launch({
    headless: true,
    executablePath,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });

  try {
    await testVaultPagination(browser, baseUrl);
    await testFolderBrowserPagination(browser, baseUrl);
    await testTransferTrayPagination(browser, baseUrl);
    console.log('\nAll post-upload pagination regression tests passed.');
  } finally {
    await browser.close();
    await viteServer.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
