import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from 'playwright';
import AxeBuilder from '@axe-core/playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '..');
const SCREENSHOT_DIR = process.env.FOLDER_EXCLUSION_SCREENSHOT_DIR || '';

const HARNESS_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>AirBridge Folder Exclusion Preview Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@folder-exclusion-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, MotionConfig, domAnimation } from 'framer-motion';
import '/src/index.css';
import { loadLocaleCatalog } from '/src/i18n/locale.ts';
import { StagingQueueCard } from '/src/components/StagingQueueCard.tsx';
import { DirectDropManager } from '/src/components/DirectDropManager.tsx';
import { mergeStagedItems } from '/src/utils/stagingQueue.ts';

window.__sentStagingPaths = [];
window.__sentDirectSignals = [];

function makeSizedFile(name, size, type = 'application/octet-stream') {
  const f = new File(['x'], name, { type });
  Object.defineProperty(f, 'size', { value: size, configurable: true });
  return f;
}

const SAMPLE_PROJECT_SPECS = [
  { relativePath: 'airbridge-demo/README.md', name: 'README.md', size: 12 * 1024, type: 'text/markdown' },
  { relativePath: 'airbridge-demo/src/index.ts', name: 'index.ts', size: 24 * 1024, type: 'text/typescript' },
  { relativePath: 'airbridge-demo/src/App.tsx', name: 'App.tsx', size: 36 * 1024, type: 'text/typescript' },
  { relativePath: 'airbridge-demo/dist/bundle.js', name: 'bundle.js', size: 4 * 1024 * 1024, type: 'application/javascript' },
  { relativePath: 'airbridge-demo/dist/styles.css', name: 'styles.css', size: 1 * 1024 * 1024, type: 'text/css' },
  { relativePath: 'airbridge-demo/node_modules/react/index.js', name: 'index.js', size: 12 * 1024 * 1024, type: 'application/javascript' },
  { relativePath: 'airbridge-demo/node_modules/vite/index.js', name: 'index.js', size: 8 * 1024 * 1024, type: 'application/javascript' },
];

function buildSampleTraversed() {
  return SAMPLE_PROJECT_SPECS.map((s) => ({
    file: makeSizedFile(s.name, s.size, s.type),
    relativePath: s.relativePath,
  }));
}

function HarnessApp() {
  const [stagedItems, setStagedItems] = useState(() => mergeStagedItems([], buildSampleTraversed()).items);
  const [composerRequest, setComposerRequest] = useState(null);

  useEffect(() => {
    window.__openDirectComposer = () => {
      setComposerRequest({
        peerId: 'peer-1',
        peerName: 'Pixel 9 Pro',
        items: buildSampleTraversed(),
        nonce: Date.now() + Math.random(),
      });
    };
    window.__setTheme = (theme) => {
      document.documentElement.classList.toggle('dark', theme === 'dark');
    };
    return () => {
      delete window.__openDirectComposer;
      delete window.__setTheme;
    };
  }, []);

  return React.createElement(
    React.StrictMode,
    null,
    React.createElement(
      LazyMotion,
      { features: domAnimation, strict: true },
      React.createElement(
        MotionConfig,
        { reducedMotion: 'user' },
        React.createElement(
          'main',
          {
            className: 'min-h-screen p-6 max-w-3xl mx-auto',
            style: { background: 'var(--bg)', color: 'var(--text-primary)' },
          },
          React.createElement(
            'div',
            {
              className: 'rounded-2xl',
              style: { background: 'var(--surface)', border: '1px solid var(--border)' },
            },
            React.createElement(StagingQueueCard, {
              items: stagedItems,
              recipientSummary: 'Everyone in room',
              hostName: 'Studio Mac',
              availableUploadBytes: 8 * 1024 * 1024,
              isDraggingStage: false,
              onPickFiles: () => {},
              onPickFolder: () => {},
              onPickPhotos: () => {},
              onRemoveItem: (id) => setStagedItems((prev) => prev.filter((item) => item.id !== id)),
              onRemoveItems: (ids) => setStagedItems((prev) => prev.filter((item) => !ids.has(item.id))),
              onClearAll: () => setStagedItems([]),
              onSend: (itemsToSend) => {
                window.__sentStagingPaths = (itemsToSend || []).map((i) => i.relativePath);
              },
            })
          ),
          React.createElement(DirectDropManager, {
            myDeviceName: 'Studio Mac',
            sendDirectSignal: (targetId, signal) => {
              window.__sentDirectSignals.push({ targetId, signal });
              return true;
            },
            pendingSend: null,
            onClearPendingSend: () => {},
            composerRequest,
            onClearComposerRequest: () => setComposerRequest(null),
            showToast: () => {},
          })
        )
      )
    )
  );
}

loadLocaleCatalog('en').then(() => {
  createRoot(document.getElementById('root')).render(React.createElement(HarnessApp));
});
`;

function resolveChromiumExecutable() {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
    return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  }
  try {
    const bundled = chromium.executablePath();
    if (bundled && fs.existsSync(bundled)) return bundled;
  } catch {
    // ignore
  }
  for (const candidate of ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

async function assertZeroAxeViolations(page, label) {
  await page.evaluate(async () => {
    await Promise.all(
      document.getAnimations({ subtree: true }).map((anim) => anim.finished.catch(() => {}))
    );
  });
  const results = await new AxeBuilder({ page }).analyze();
  assert.deepEqual(
    results.violations,
    [],
    `Expected 0 axe violations for ${label}, got: ${JSON.stringify(results.violations, null, 2)}`
  );
}

async function main() {
  const vite = await createServer({
    root: frontendRoot,
    logLevel: 'error',
    server: { port: 0, host: '127.0.0.1', hmr: false },
    plugins: [
      {
        name: 'folder-exclusion-harness',
        resolveId(id) {
          if (id === '/@folder-exclusion-harness') return '\0folder-exclusion-harness';
          return null;
        },
        load(id) {
          if (id === '\0folder-exclusion-harness') return HARNESS_ENTRY;
          return null;
        },
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (req.url?.startsWith('/folder-exclusion.html')) {
              const html = await server.transformIndexHtml(req.url, HARNESS_HTML);
              res.statusCode = 200;
              res.setHeader('Content-Type', 'text/html');
              res.end(html);
              return;
            }
            next();
          });
        },
      },
    ],
  });

  await vite.listen();
  const address = vite.httpServer.address();
  const baseUrl = `http://127.0.0.1:${address.port}/folder-exclusion.html`;

  const executablePath = resolveChromiumExecutable();
  const browser = await chromium.launch({
    headless: true,
    executablePath,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });

  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    await page.goto(baseUrl, { waitUntil: 'networkidle' });

    // 1. Verify StagingQueueCard renders preset exclusion chips with file count and byte savings
    const stagingPanel = page.getByTestId('staging-queue-card');
    await stagingPanel.getByTestId('folder-exclusion-panel').waitFor({ state: 'visible' });

    const nodeModulesChip = stagingPanel.getByTestId('exclude-preset-node_modules');
    const distChip = stagingPanel.getByTestId('exclude-preset-dist');
    assert.equal(await nodeModulesChip.getAttribute('aria-pressed'), 'true');
    assert.equal(await distChip.getAttribute('aria-pressed'), 'true');

    // Initial summary should reflect only the 3 included files (README.md, src/index.ts, src/App.tsx = 72 KB)
    const initialSummary = await stagingPanel.getByTestId('staging-summary').textContent();
    assert.ok(initialSummary?.includes('3 files'), `Expected 3 files initially, got: ${initialSummary}`);
    assert.equal(
      await stagingPanel.getByTestId('staging-capacity-bar').getAttribute('data-capacity-status'),
      'normal',
      'With heavy directories excluded, staging should be within 8 MB capacity'
    );

    if (SCREENSHOT_DIR) {
      fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
      await stagingPanel.screenshot({ path: path.join(SCREENSHOT_DIR, 'staging-exclusion-preview.png') });
    }

    await assertZeroAxeViolations(page, 'StagingQueueCard light mode');

    // 2. Toggle off `dist` exclusion chip -> count becomes 5, size ~5.07 MB, node_modules remains excluded
    await distChip.click();
    assert.equal(await distChip.getAttribute('aria-pressed'), 'false');
    assert.equal(await nodeModulesChip.getAttribute('aria-pressed'), 'true');
    const afterDistSummary = await stagingPanel.getByTestId('staging-summary').textContent();
    assert.ok(afterDistSummary?.includes('5 files'), `Expected 5 files after including dist, got: ${afterDistSummary}`);

    // 3. Toggle off `node_modules` -> total jumps to ~25 MB -> triggers over-capacity alert & disables Send
    await nodeModulesChip.click();
    assert.equal(await nodeModulesChip.getAttribute('aria-pressed'), 'false');
    assert.equal(
      await stagingPanel.getByTestId('staging-capacity-bar').getAttribute('data-capacity-status'),
      'over',
      'Including node_modules should immediately trigger over-capacity warning'
    );
    assert.equal(await stagingPanel.getByTestId('staging-send-btn').isDisabled(), true);

    // 4. Toggle `node_modules` back ON (excluded) -> capacity warning clears and Send re-enables
    await nodeModulesChip.click();
    assert.equal(await nodeModulesChip.getAttribute('aria-pressed'), 'true');
    assert.equal(
      await stagingPanel.getByTestId('staging-capacity-bar').getAttribute('data-capacity-status'),
      'normal'
    );
    assert.equal(await stagingPanel.getByTestId('staging-send-btn').isDisabled(), false);

    // 5. Uncheck `src/` in the subfolder checklist -> count drops from 5 to 3 (README.md + 2 dist files)
    const srcCheckbox = stagingPanel.getByTestId('subfolder-row-src').locator('input[type="checkbox"]');
    await srcCheckbox.click();
    const afterSrcSummary = await stagingPanel.getByTestId('staging-summary').textContent();
    assert.ok(afterSrcSummary?.includes('3 files'), `Expected 3 files after excluding src/, got: ${afterSrcSummary}`);

    // 6. Click Send -> transfers only the 3 included files and omits node_modules/ and src/
    await stagingPanel.getByTestId('staging-send-btn').click();
    const sentStagingPaths = await page.evaluate(() => window.__sentStagingPaths);
    assert.deepEqual(sentStagingPaths, [
      'airbridge-demo/README.md',
      'airbridge-demo/dist/bundle.js',
      'airbridge-demo/dist/styles.css',
    ]);

    // 7. Verify Direct Drop composer mirrors preset exclusion toggles and omits excluded files on Send
    await page.evaluate(() => window.__openDirectComposer());
    const directModal = page.getByRole('dialog');
    await directModal.waitFor({ state: 'visible' });
    await directModal.getByTestId('folder-exclusion-panel').waitFor({ state: 'visible' });

    const directSummaryInitial = await directModal.getByTestId('direct-composer-summary').textContent();
    assert.ok(
      directSummaryInitial?.includes('3 files'),
      `Expected Direct Drop composer to exclude heavy dirs by default (3 files), got: ${directSummaryInitial}`
    );

    // Toggle off `dist` in Direct Drop composer -> 5 files included, node_modules still excluded
    const directDistChip = directModal.getByTestId('exclude-preset-dist');
    await directDistChip.click();
    assert.equal(await directDistChip.getAttribute('aria-pressed'), 'false');
    const directSummaryAfterDist = await directModal.getByTestId('direct-composer-summary').textContent();
    assert.ok(
      directSummaryAfterDist?.includes('5 files'),
      `Expected Direct Drop composer summary to update to 5 files, got: ${directSummaryAfterDist}`
    );

    if (SCREENSHOT_DIR) {
      await directModal.screenshot({ path: path.join(SCREENSHOT_DIR, 'direct-drop-exclusion-preview.png') });
    }

    await assertZeroAxeViolations(page, 'DirectDropManager composer light mode');

    // Also verify dark mode axe contrast on Direct Drop composer
    await page.evaluate(() => window.__setTheme('dark'));
    await assertZeroAxeViolations(page, 'DirectDropManager composer dark mode');
    await page.evaluate(() => window.__setTheme('light'));

    // Click Send in Direct Drop composer -> batch_offer contains only the 5 included files
    await directModal.getByTestId('direct-composer-submit').click();
    const sentOfferFiles = await page.evaluate(() => {
      const offer = window.__sentDirectSignals.find((s) => s.signal?.kind === 'batch_offer');
      return offer ? offer.signal.files.map((f) => f.relativePath) : [];
    });
    assert.deepEqual(sentOfferFiles, [
      'airbridge-demo/README.md',
      'airbridge-demo/src/index.ts',
      'airbridge-demo/src/App.tsx',
      'airbridge-demo/dist/bundle.js',
      'airbridge-demo/dist/styles.css',
    ]);

    console.log('folderExclusionPreview.test.mjs: all assertions passed');
  } finally {
    await browser.close();
    await vite.close();
  }
}

await main();
