import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from 'playwright';
import AxeBuilder from '@axe-core/playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '..');

function resolveChromiumExecutable() {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
    return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  }
  const bundled = chromium.executablePath();
  if (bundled && fs.existsSync(bundled)) {
    return bundled;
  }
  for (const candidate of ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

const HARNESS_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>AirBridge Virtualized Lists Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@virtualized-lists-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React, { useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { I18nProvider } from '/src/i18n/index.ts';
import { FileTransfer } from '/src/components/FileTransfer.tsx';
import { FolderBrowser } from '/src/components/FolderBrowser.tsx';
import { TransferTray } from '/src/components/TransferTray.tsx';
import { TransferManagerProvider } from '/src/contexts/TransferManagerContext.tsx';
import { TransferManagerContext } from '/src/hooks/useTransferManager.ts';

function buildVaultFiles(count) {
  const files = [];
  for (let i = 0; i < count; i++) {
    const padded = String(i + 1).padStart(4, '0');
    const isEncrypted = i % 5 === 0;
    const ext = isEncrypted ? 'pdf.abenc' : (i % 3 === 0 ? 'txt' : i % 3 === 1 ? 'pdf' : 'zip');
    const name = 'vault-item-' + padded + '.' + ext;
    files.push({
      name,
      size: 1024 * ((i % 256) + 1),
      modifiedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
      path: '/api/files/' + encodeURIComponent(name),
      isDirectory: false,
    });
  }
  return files;
}

function buildFolderState(count) {
  const files = [];
  let totalBytes = 0;
  for (let i = 0; i < count; i++) {
    const padded = String(i + 1).padStart(4, '0');
    const isEncrypted = i % 7 === 0;
    const ext = isEncrypted ? 'doc.abenc' : 'txt';
    const name = 'nested/folder-file-' + padded + '.' + ext;
    const size = 2048 * ((i % 64) + 1);
    totalBytes += size;
    files.push({
      name,
      size,
      modifiedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
      path: '/api/files/BigFolder/' + encodeURIComponent(name),
      isDirectory: false,
    });
  }
  return {
    name: 'BigFolder',
    archivePath: '/api/files/BigFolder.zip',
    totalBytes,
    files,
  };
}

function buildTransferFiles(count) {
  const files = [];
  for (let i = 0; i < count; i++) {
    const padded = String(i + 1).padStart(4, '0');
    let status = 'queued';
    let percent = 0;
    let error;
    let canRetry = false;
    if (i < 2) {
      status = 'completed';
      percent = 100;
    } else if (i === 2 || i === count - 3) {
      status = 'uploading';
      percent = 64;
    } else if (i === 3 || i === count - 2) {
      status = 'failed';
      percent = 30;
      error = 'Network connection reset while uploading chunk 3 of 10';
      canRetry = true;
    } else if (i === 4) {
      status = 'encrypting';
      percent = 45;
    } else if (i === 5) {
      status = 'skipped';
      percent = 0;
    }
    files.push({
      fileKey: 'file-' + padded,
      name: 'batch-file-' + padded + '.bin',
      relativePath: 'sub/batch-file-' + padded + '.bin',
      size: 1024 * 512,
      status,
      percent,
      loadedBytes: Math.round((1024 * 512 * percent) / 100),
      error,
      canRetry,
    });
  }
  return files;
}

const MOCK_SERVER_INFO = {
  primaryIp: '192.168.1.42',
  port: 5050,
  httpsPort: 5443,
  os: 'macOS',
  isMac: true,
  isWindows: false,
  isLinux: false,
  isHost: true,
  tlsFingerprint: 'AA:BB:CC:DD:EE:FF',
  allIps: [{ address: '192.168.1.42', interface: 'en0', isWifi: true }],
  officeSecurity: {
    enabled: false,
    pin: '',
    authenticated: true,
    requiresAuth: false,
    isPendingApproval: false,
  },
  approvedDevices: [],
  pendingApprovalRequests: [],
};

function VaultHarness({ count, initialView }) {
  const [files] = useState(() => buildVaultFiles(count));
  const [downloadedPaths, setDownloadedPaths] = useState([]);
  if (typeof window !== 'undefined') {
    window.__airbridgeTestState = { downloadedPaths };
    localStorage.setItem('airbridge_vault_view', initialView);
  }
  return React.createElement(
    TransferManagerProvider,
    null,
    React.createElement(
      'main',
      { className: 'min-h-screen max-w-6xl mx-auto p-6', style: { background: 'var(--bg)', color: 'var(--text-primary)' } },
      React.createElement('h1', { className: 'sr-only' }, 'Vault Virtualization Harness'),
      React.createElement(FileTransfer, {
        files,
        vaultStatus: 'ready',
        vaultError: null,
        isRefreshingVault: false,
        onRefreshFiles: () => {},
        onOptimisticRemove: () => {},
        onOptimisticRename: () => {},
        serverInfo: MOCK_SERVER_INFO,
        showToast: () => {},
        onFileAction: (action, target) => {
          setDownloadedPaths((prev) => [...prev, action + ':' + target]);
        },
      })
    )
  );
}

function FolderHarness({ count }) {
  const [folder, setFolder] = useState(() => buildFolderState(count));
  return React.createElement(
    TransferManagerProvider,
    null,
    React.createElement(
      'main',
      { className: 'min-h-screen max-w-5xl mx-auto p-6', style: { background: 'var(--bg)', color: 'var(--text-primary)' } },
      React.createElement('h1', { className: 'sr-only' }, 'Folder Virtualization Harness'),
      React.createElement(FolderBrowser, {
        folder,
        localDownloadTimings: {},
        isDecrypting: false,
        decryptTargetPath: null,
        decryptStage: 'idle',
        decryptProgress: null,
        onBack: () => {},
        onUpdateFolder: setFolder,
        onDownload: () => {},
        onPreviewFile: () => {},
        onDecryptFile: () => {},
        onShareFile: () => {},
        activeLinkPaths: new Set(),
        showToast: () => {},
        onRefreshVault: () => {},
      })
    )
  );
}

function TransferTrayHarness({ count }) {
  const [retriedKeys, setRetriedKeys] = useState([]);
  if (typeof window !== 'undefined') {
    window.__airbridgeRetriedKeys = retriedKeys;
  }
  const files = useMemo(() => buildTransferFiles(count), [count]);
  const job = useMemo(
    () => ({
      id: 'job-batch-1',
      kind: 'upload',
      label: 'Large Batch Upload (' + count + ' files)',
      status: 'active',
      percent: 42,
      loadedBytes: 1024 * 512 * 100,
      totalBytes: 1024 * 512 * count,
      speedBytesPerSec: 12 * 1024 * 1024,
      etaSeconds: 18,
      startedAt: Date.now() - 5000,
      totalFiles: count,
      completedFiles: 2,
      failedFiles: 2,
      skippedFiles: 1,
      files,
    }),
    [count, files]
  );

  const mockContext = useMemo(
    () => ({
      jobs: [job],
      activeCount: 1,
      queuedCount: 0,
      pausedCount: 0,
      completedCount: 0,
      failedCount: 0,
      enqueueUpload: () => '',
      enqueueDownload: () => '',
      enqueueBatchZipDownload: () => '',
      recordCompletedDownload: () => '',
      pauseTransfer: () => {},
      resumeTransfer: () => {},
      cancelTransfer: () => {},
      retryTransfer: () => {},
      retryTransferFile: (_jobId, fileKey) => {
        setRetriedKeys((prev) => [...prev, fileKey]);
      },
      skipTransferFile: () => {},
      redownloadTransfer: () => {},
      dismissTransfer: () => {},
      clearCompleted: () => {},
      setCallbacks: () => {},
      getActiveDownloadForKey: () => undefined,
    }),
    [job]
  );

  return React.createElement(
    TransferManagerContext.Provider,
    { value: mockContext },
    React.createElement(
      'main',
      { className: 'min-h-screen p-6', style: { background: 'var(--bg)', color: 'var(--text-primary)' } },
      React.createElement('h1', { className: 'sr-only' }, 'TransferTray Virtualization Harness'),
      React.createElement(TransferTray, { showToast: () => {} })
    )
  );
}

function HarnessApp() {
  const params = new URLSearchParams(window.location.search);
  const mode = params.get('mode') || 'vault';
  const count = Number(params.get('count') || '2000');
  const view = params.get('view') || 'table';

  return React.createElement(
    I18nProvider,
    null,
    React.createElement(
      LazyMotion,
      { features: domAnimation },
      mode === 'folder'
        ? React.createElement(FolderHarness, { count })
        : mode === 'tray'
          ? React.createElement(TransferTrayHarness, { count })
          : React.createElement(VaultHarness, { count, initialView: view })
    )
  );
}

createRoot(document.getElementById('root')).render(React.createElement(HarnessApp));
`;

async function waitTwoFrames(page) {
  await page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve))
      )
  );
}

async function testVaultTable(browser, baseUrl, screenshotDir) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    reducedMotion: 'reduce',
    serviceWorkers: 'block',
  });
  const page = await context.newPage();

  // Mock rename & file endpoints
  await page.route('**/api/**', async (route) => {
    const url = route.request().url();
    if (url.includes('/api/files/rename')) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ success: true, newName: 'renamed.txt' }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({}),
    });
  });

  await page.goto(`${baseUrl}/__virtualized-lists-harness?mode=vault&view=table&count=2000`, {
    waitUntil: 'domcontentloaded',
  });
  await page.locator('[data-testid="vault-table-row"]').first().waitFor({ state: 'visible', timeout: 15000 });
  await waitTwoFrames(page);

  // 1. Bounded mounted rows at top + ARIA attributes
  const topStats = await page.evaluate(() => {
    const rows = Array.from(document.querySelectorAll('[data-testid="vault-table-row"]'));
    return {
      mountedCount: rows.length,
      firstSetsize: rows[0]?.getAttribute('aria-setsize'),
      firstPosinset: rows[0]?.getAttribute('aria-posinset'),
      totalDomNodes: document.querySelectorAll('*').length,
    };
  });
  assert.ok(
    topStats.mountedCount > 0 && topStats.mountedCount <= 40,
    `Expected bounded Vault table rows at top (<=40), got ${topStats.mountedCount}`
  );
  assert.equal(topStats.firstSetsize, '2000', 'Expected aria-setsize="2000" on Vault table rows');
  assert.equal(topStats.firstPosinset, '1', 'Expected aria-posinset="1" on first Vault table row');

  // 2. Encrypted file overflow menu renders above sibling rows and is clickable
  const moreActionsBtn = page.locator('[data-testid="vault-table-row"]').first().locator('button[aria-haspopup="menu"]');
  await moreActionsBtn.click();
  const menuItem = page.locator('[role="menu"] [role="menuitem"]').first();
  await menuItem.waitFor({ state: 'visible', timeout: 5000 });
  const menuHitCheck = await page.evaluate(() => {
    const item = document.querySelector('[role="menu"] [role="menuitem"]');
    if (!item) return { found: false };
    const rect = item.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const topEl = document.elementFromPoint(cx, cy);
    return {
      found: true,
      hitMenu: Boolean(topEl && item.contains(topEl)),
      rect: { top: rect.top, left: rect.left, width: rect.width, height: rect.height },
    };
  });
  assert.equal(menuHitCheck.hitMenu, true, 'Encrypted overflow menu item must paint above sibling virtualized rows');
  if (screenshotDir) {
    await page.screenshot({ path: path.join(screenshotDir, 'virtualized-vault-table-menu.png') });
  }
  await page.keyboard.press('Escape');
  await waitTwoFrames(page);

  // 3. Inline rename resizes dynamically without overlapping next row
  const renameBtn = page.locator('[data-testid="vault-table-row"]').first().locator('button[aria-label^="Rename"]');
  await renameBtn.click();
  await page.locator('[data-testid="inline-rename-input"]').waitFor({ state: 'visible', timeout: 5000 });
  await waitTwoFrames(page);
  const overlapAfterRename = await page.evaluate(() => {
    const rows = Array.from(document.querySelectorAll('[data-testid="vault-table-row"]')).sort(
      (a, b) => Number(a.getAttribute('data-index')) - Number(b.getAttribute('data-index'))
    );
    const firstRect = rows[0].getBoundingClientRect();
    const secondRect = rows[1].getBoundingClientRect();
    return { firstBottom: firstRect.bottom, secondTop: secondRect.top };
  });
  assert.ok(
    overlapAfterRename.firstBottom <= overlapAfterRename.secondTop + 1,
    `Inline rename row overlapped next row: bottom=${overlapAfterRename.firstBottom} > nextTop=${overlapAfterRename.secondTop}`
  );
  await page.keyboard.press('Escape');
  await waitTwoFrames(page);

  // 4. Scroll to bottom and verify bounded rows + last item aria-posinset="2000"
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await waitTwoFrames(page);
  await waitTwoFrames(page);
  const bottomStats = await page.evaluate(() => {
    const rows = Array.from(document.querySelectorAll('[data-testid="vault-table-row"]')).sort(
      (a, b) => Number(a.getAttribute('data-index')) - Number(b.getAttribute('data-index'))
    );
    const last = rows[rows.length - 1];
    return {
      mountedCount: rows.length,
      lastSetsize: last?.getAttribute('aria-setsize'),
      lastPosinset: last?.getAttribute('aria-posinset'),
      lastText: last?.textContent || '',
    };
  });
  assert.ok(
    bottomStats.mountedCount > 0 && bottomStats.mountedCount <= 40,
    `Expected bounded Vault table rows at bottom (<=40), got ${bottomStats.mountedCount}`
  );
  assert.equal(bottomStats.lastSetsize, '2000');
  assert.equal(bottomStats.lastPosinset, '2000');
  assert.ok(bottomStats.lastText.includes('vault-item-2000'), 'Expected last vault item to render at scroll bottom');

  // 5. Scroll back to top and benchmark search-clear remount at 2,000 items (< 200ms)
  await page.evaluate(() => window.scrollTo(0, 0));
  await waitTwoFrames(page);
  const searchInput = page.locator('input[type="search"], input[placeholder*="Search"]').first();
  await searchInput.fill('vault-item-1999');
  await page.waitForFunction(
    () => document.querySelectorAll('[data-testid="vault-table-row"]').length === 1,
    null,
    { timeout: 5000 }
  );
  const clearMs = await page.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const input = document.querySelector('input[type="search"], input[placeholder*="Search"]');
        if (!input) {
          reject(new Error('Search input not found'));
          return;
        }
        const start = performance.now();
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        setter?.call(input, '');
        input.dispatchEvent(new Event('input', { bubbles: true }));
        const check = () => {
          if (document.querySelectorAll('[data-testid="vault-table-row"]').length > 1) {
            requestAnimationFrame(() => resolve(performance.now() - start));
          } else {
            requestAnimationFrame(check);
          }
        };
        requestAnimationFrame(check);
      })
  );
  assert.ok(
    clearMs < 200,
    `Expected Vault table search-clear remount < 200ms at 2,000 items, got ${clearMs.toFixed(1)}ms`
  );

  // 6. Axe ARIA list check
  const axeResults = await new AxeBuilder({ page })
    .withRules(['aria-required-children', 'aria-required-parent', 'aria-valid-attr-value', 'list', 'listitem'])
    .analyze();
  assert.deepEqual(
    axeResults.violations,
    [],
    `Unexpected ARIA list violations in Vault table: ${JSON.stringify(axeResults.violations, null, 2)}`
  );

  console.log(
    `  [PASS] FileTransfer table (N=2000): top=${topStats.mountedCount} rows, bottom=${bottomStats.mountedCount} rows, domNodes=${topStats.totalDomNodes}, searchClear=${clearMs.toFixed(1)}ms`
  );
  await context.close();
}

async function testVaultGrid(browser, baseUrl, screenshotDir) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    reducedMotion: 'reduce',
    serviceWorkers: 'block',
  });
  const page = await context.newPage();

  await page.route('**/api/**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({}),
    });
  });

  await page.goto(`${baseUrl}/__virtualized-lists-harness?mode=vault&view=grid&count=2000`, {
    waitUntil: 'domcontentloaded',
  });
  await page.locator('[data-testid="vault-table-row"]').first().waitFor({ state: 'visible', timeout: 15000 });
  await page.locator('button[aria-label="Grid view"]').click();
  await page.locator('[data-testid="vault-grid-card"]').first().waitFor({ state: 'visible', timeout: 15000 });
  await waitTwoFrames(page);

  // 3 columns at 1280px
  const desktopStats = await page.evaluate(() => {
    const grid = document.querySelector('[data-columns]');
    const cards = Array.from(document.querySelectorAll('[data-testid="vault-grid-card"]'));
    return {
      columns: Number(grid?.getAttribute('data-columns')),
      mountedCount: cards.length,
      firstSetsize: cards[0]?.getAttribute('aria-setsize'),
      firstPosinset: cards[0]?.getAttribute('aria-posinset'),
    };
  });
  assert.equal(desktopStats.columns, 3, 'Expected 3 columns at 1280px viewport');
  assert.ok(desktopStats.mountedCount > 0 && desktopStats.mountedCount <= 60, `Expected bounded grid cards at top (<=60), got ${desktopStats.mountedCount}`);
  assert.equal(desktopStats.firstSetsize, '2000');
  assert.equal(desktopStats.firstPosinset, '1');
  if (screenshotDir) {
    await page.screenshot({ path: path.join(screenshotDir, 'virtualized-vault-grid.png') });
  }

  // Resize to 768px -> 2 columns
  await page.setViewportSize({ width: 768, height: 800 });
  await waitTwoFrames(page);
  const tabletCols = await page.evaluate(() => Number(document.querySelector('[data-columns]')?.getAttribute('data-columns')));
  assert.equal(tabletCols, 2, 'Expected 2 columns at 768px viewport');

  // Resize to 390px -> 1 column
  await page.setViewportSize({ width: 390, height: 800 });
  await waitTwoFrames(page);
  const mobileCols = await page.evaluate(() => Number(document.querySelector('[data-columns]')?.getAttribute('data-columns')));
  assert.equal(mobileCols, 1, 'Expected 1 column at 390px viewport');

  // Back to 1280px, scroll to bottom and check last card
  await page.setViewportSize({ width: 1280, height: 800 });
  await waitTwoFrames(page);
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await waitTwoFrames(page);
  await waitTwoFrames(page);
  const bottomStats = await page.evaluate(() => {
    const cards = Array.from(document.querySelectorAll('[data-testid="vault-grid-card"]'));
    const last = cards[cards.length - 1];
    return {
      mountedCount: cards.length,
      lastSetsize: last?.getAttribute('aria-setsize'),
      lastPosinset: last?.getAttribute('aria-posinset'),
    };
  });
  assert.ok(bottomStats.mountedCount > 0 && bottomStats.mountedCount <= 60, `Expected bounded grid cards at bottom (<=60), got ${bottomStats.mountedCount}`);
  assert.equal(bottomStats.lastSetsize, '2000');
  assert.equal(bottomStats.lastPosinset, '2000');

  const axeResults = await new AxeBuilder({ page })
    .withRules(['aria-required-children', 'aria-required-parent', 'aria-valid-attr-value', 'list', 'listitem'])
    .analyze();
  assert.deepEqual(
    axeResults.violations,
    [],
    `Unexpected ARIA list violations in Vault grid: ${JSON.stringify(axeResults.violations, null, 2)}`
  );

  console.log(
    `  [PASS] FileTransfer grid (N=2000): top=${desktopStats.mountedCount} cards (3/2/1 responsive cols), bottom=${bottomStats.mountedCount} cards`
  );
  await context.close();
}

async function testFolderBrowser(browser, baseUrl, screenshotDir) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    reducedMotion: 'reduce',
    serviceWorkers: 'block',
  });
  const page = await context.newPage();

  await page.goto(`${baseUrl}/__virtualized-lists-harness?mode=folder&count=2000`, {
    waitUntil: 'domcontentloaded',
  });
  await page.locator('[data-testid="folder-browser-row"]').first().waitFor({ state: 'visible', timeout: 15000 });
  await waitTwoFrames(page);

  const topStats = await page.evaluate(() => {
    const rows = Array.from(document.querySelectorAll('[data-testid="folder-browser-row"]'));
    return {
      mountedCount: rows.length,
      firstSetsize: rows[0]?.getAttribute('aria-setsize'),
      firstPosinset: rows[0]?.getAttribute('aria-posinset'),
      totalDomNodes: document.querySelectorAll('*').length,
    };
  });
  assert.ok(topStats.mountedCount > 0 && topStats.mountedCount <= 40, `Expected bounded FolderBrowser rows at top (<=40), got ${topStats.mountedCount}`);
  assert.equal(topStats.firstSetsize, '2000');
  assert.equal(topStats.firstPosinset, '1');
  if (screenshotDir) {
    await page.screenshot({ path: path.join(screenshotDir, 'virtualized-folder-browser.png') });
  }

  // Inline rename inside FolderBrowser resizes cleanly
  const renameBtn = page.locator('[data-testid="folder-browser-row"]').first().locator('button[aria-label^="Rename"]');
  await renameBtn.click();
  await page.locator('[data-testid="folder-inline-rename-input"]').waitFor({ state: 'visible', timeout: 5000 });
  await page.waitForFunction(
    () => {
      const rows = Array.from(document.querySelectorAll('[data-testid="folder-browser-row"]')).sort(
        (a, b) => Number(a.getAttribute('data-index')) - Number(b.getAttribute('data-index'))
      );
      if (rows.length < 2) return false;
      return rows[0].getBoundingClientRect().bottom <= rows[1].getBoundingClientRect().top + 1;
    },
    null,
    { timeout: 2000 }
  );
  const overlap = await page.evaluate(() => {
    const rows = Array.from(document.querySelectorAll('[data-testid="folder-browser-row"]')).sort(
      (a, b) => Number(a.getAttribute('data-index')) - Number(b.getAttribute('data-index'))
    );
    return {
      firstBottom: rows[0].getBoundingClientRect().bottom,
      secondTop: rows[1].getBoundingClientRect().top,
    };
  });
  assert.ok(
    overlap.firstBottom <= overlap.secondTop + 1,
    `FolderBrowser inline rename overlapped next row: firstBottom=${overlap.firstBottom} > secondTop=${overlap.secondTop}`
  );
  await page.keyboard.press('Escape');
  await waitTwoFrames(page);

  // Scroll to bottom
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await waitTwoFrames(page);
  await waitTwoFrames(page);
  const bottomStats = await page.evaluate(() => {
    const rows = Array.from(document.querySelectorAll('[data-testid="folder-browser-row"]')).sort(
      (a, b) => Number(a.getAttribute('data-index')) - Number(b.getAttribute('data-index'))
    );
    const last = rows[rows.length - 1];
    return {
      mountedCount: rows.length,
      lastSetsize: last?.getAttribute('aria-setsize'),
      lastPosinset: last?.getAttribute('aria-posinset'),
    };
  });
  assert.ok(bottomStats.mountedCount > 0 && bottomStats.mountedCount <= 40, `Expected bounded FolderBrowser rows at bottom (<=40), got ${bottomStats.mountedCount}`);
  assert.equal(bottomStats.lastSetsize, '2000');
  assert.equal(bottomStats.lastPosinset, '2000');

  // Search-clear remount benchmark (< 200ms)
  await page.evaluate(() => window.scrollTo(0, 0));
  await waitTwoFrames(page);
  const searchInput = page.locator('input[aria-label*="BigFolder"]').first();
  await searchInput.fill('folder-file-1999');
  await page.waitForFunction(
    () => document.querySelectorAll('[data-testid="folder-browser-row"]').length === 1,
    null,
    { timeout: 5000 }
  );
  const clearMs = await page.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const input = document.querySelector('input[aria-label*="BigFolder"]');
        if (!input) {
          reject(new Error('Folder search input not found'));
          return;
        }
        const start = performance.now();
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        setter?.call(input, '');
        input.dispatchEvent(new Event('input', { bubbles: true }));
        const check = () => {
          if (document.querySelectorAll('[data-testid="folder-browser-row"]').length > 1) {
            requestAnimationFrame(() => resolve(performance.now() - start));
          } else {
            requestAnimationFrame(check);
          }
        };
        requestAnimationFrame(check);
      })
  );
  assert.ok(clearMs < 200, `Expected FolderBrowser search-clear remount < 200ms, got ${clearMs.toFixed(1)}ms`);

  console.log(
    `  [PASS] FolderBrowser (N=2000): top=${topStats.mountedCount} rows, bottom=${bottomStats.mountedCount} rows, domNodes=${topStats.totalDomNodes}, searchClear=${clearMs.toFixed(1)}ms`
  );
  await context.close();
}

async function testTransferTray(browser, baseUrl, screenshotDir) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    reducedMotion: 'reduce',
    serviceWorkers: 'block',
  });
  const page = await context.newPage();

  await page.goto(`${baseUrl}/__virtualized-lists-harness?mode=tray&count=600`, {
    waitUntil: 'domcontentloaded',
  });

  // Expand the multi-file drawer button
  const expandBtn = page.locator('button[aria-expanded="false"]').last();
  await expandBtn.waitFor({ state: 'visible', timeout: 10000 });
  await expandBtn.click();

  const drawer = page.locator('[data-testid="transfer-file-drawer"]');
  await drawer.waitFor({ state: 'visible', timeout: 5000 });
  await waitTwoFrames(page);
  await waitTwoFrames(page);

  const topStats = await page.evaluate(() => {
    const rows = Array.from(document.querySelectorAll('[data-testid="transfer-file-row"]')).sort(
      (a, b) => Number(a.getAttribute('data-index')) - Number(b.getAttribute('data-index'))
    );
    let maxOverlap = 0;
    for (let i = 0; i < rows.length - 1; i++) {
      const a = rows[i].getBoundingClientRect();
      const b = rows[i + 1].getBoundingClientRect();
      const overlap = a.bottom - b.top;
      if (overlap > maxOverlap) maxOverlap = overlap;
    }
    return {
      mountedCount: rows.length,
      firstSetsize: rows[0]?.getAttribute('aria-setsize'),
      firstPosinset: rows[0]?.getAttribute('aria-posinset'),
      maxOverlap,
    };
  });
  assert.ok(
    topStats.mountedCount > 0 && topStats.mountedCount <= 35,
    `Expected bounded TransferTray rows at top (<=35), got ${topStats.mountedCount}`
  );
  assert.equal(topStats.firstSetsize, '600');
  assert.equal(topStats.firstPosinset, '1');
  assert.ok(topStats.maxOverlap <= 1.5, `TransferTray rows overlapped by ${topStats.maxOverlap.toFixed(1)}px`);

  if (screenshotDir) {
    await page.screenshot({ path: path.join(screenshotDir, 'virtualized-transfer-tray.png') });
  }

  // Click Retry on the failed file row
  const retryBtn = page.locator('[data-testid="transfer-file-row"][data-file-status="failed"] button').first();
  await retryBtn.click();
  const retried = await page.evaluate(() => window.__airbridgeRetriedKeys || []);
  assert.equal(retried.length, 1, 'Expected Retry button in virtualized TransferTray row to fire callback');

  // Scroll drawer to bottom and verify bounded rows + last item aria-posinset="600"
  await page.evaluate(() => {
    const el = document.querySelector('[data-testid="transfer-file-drawer"]');
    if (el) el.scrollTop = el.scrollHeight;
  });
  await waitTwoFrames(page);
  await waitTwoFrames(page);

  const bottomStats = await page.evaluate(() => {
    const rows = Array.from(document.querySelectorAll('[data-testid="transfer-file-row"]')).sort(
      (a, b) => Number(a.getAttribute('data-index')) - Number(b.getAttribute('data-index'))
    );
    const last = rows[rows.length - 1];
    let maxOverlap = 0;
    for (let i = 0; i < rows.length - 1; i++) {
      const a = rows[i].getBoundingClientRect();
      const b = rows[i + 1].getBoundingClientRect();
      const overlap = a.bottom - b.top;
      if (overlap > maxOverlap) maxOverlap = overlap;
    }
    return {
      mountedCount: rows.length,
      lastSetsize: last?.getAttribute('aria-setsize'),
      lastPosinset: last?.getAttribute('aria-posinset'),
      maxOverlap,
    };
  });
  assert.ok(
    bottomStats.mountedCount > 0 && bottomStats.mountedCount <= 35,
    `Expected bounded TransferTray rows at bottom (<=35), got ${bottomStats.mountedCount}`
  );
  assert.equal(bottomStats.lastSetsize, '600');
  assert.equal(bottomStats.lastPosinset, '600');
  assert.ok(bottomStats.maxOverlap <= 1.5, `TransferTray bottom rows overlapped by ${bottomStats.maxOverlap.toFixed(1)}px`);

  console.log(
    `  [PASS] TransferTray drawer (N=600): top=${topStats.mountedCount} rows, bottom=${bottomStats.mountedCount} rows, maxOverlap=${Math.max(topStats.maxOverlap, bottomStats.maxOverlap).toFixed(1)}px`
  );
  await context.close();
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
        name: 'virtualized-lists-harness',
        configureServer(viteServer) {
          viteServer.middlewares.use(async (req, res, next) => {
            if (req.url && req.url.split('?')[0] === '/__virtualized-lists-harness') {
              const transformed = await viteServer.transformIndexHtml(req.url, HARNESS_HTML);
              res.statusCode = 200;
              res.setHeader('Content-Type', 'text/html');
              res.end(transformed);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/@virtualized-lists-harness') return '\0virtualized-lists-harness';
          return null;
        },
        load(id) {
          if (id === '\0virtualized-lists-harness') return HARNESS_ENTRY;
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

  const screenshotDir = process.env.VIRTUAL_SCREENSHOT_DIR || '';

  try {
    console.log('\nRunning virtualized post-upload file list regression tests:');
    await testVaultTable(browser, baseUrl, screenshotDir);
    await testVaultGrid(browser, baseUrl, screenshotDir);
    await testFolderBrowser(browser, baseUrl, screenshotDir);
    await testTransferTray(browser, baseUrl, screenshotDir);
    console.log('\nAll virtualized list regression tests passed.');
  } finally {
    await browser.close();
    await server.close();
  }
}

main().catch((err) => {
  console.error('virtualizedLists test failed:', err);
  process.exit(1);
});
