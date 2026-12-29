import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from 'playwright';
import AxeBuilder from '@axe-core/playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '..');
const SCREENSHOT_DIR = process.env.DIRECT_DROP_QUEUE_SCREENSHOT_DIR || '';

const HARNESS_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>AirBridge Direct Drop Recipient Queue Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@direct-drop-queue-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React, { useState, useCallback } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { loadLocaleCatalog } from '/src/i18n/locale.ts';
import { AirDropRadar } from '/src/components/AirDropRadar.tsx';
import { DirectDropManager } from '/src/components/DirectDropManager.tsx';

window.__sentSignals = [];
window.__vaultUploads = [];
window.__toasts = [];
window.__dispatchDirectEvent = (detail) => {
  window.dispatchEvent(new CustomEvent('airbridge_direct_event', { detail }));
};

const DEVICES = [
  { id: 'self-host', name: 'Studio Mac', os: 'macOS', ip: '192.168.1.10', connectedAt: Date.now() },
  { id: 'peer-mac', name: 'MacBook Pro', os: 'macOS', ip: '192.168.1.11', connectedAt: Date.now() },
  { id: 'peer-ipad', name: 'iPad Air', os: 'iPadOS', ip: '192.168.1.12', connectedAt: Date.now() },
  { id: 'peer-pixel', name: 'Pixel 9', os: 'Android', ip: '192.168.1.13', connectedAt: Date.now() },
];

function QueueHarness() {
  const [selectedTargetIds, setSelectedTargetIds] = useState([]);
  const [directDropMode, setDirectDropMode] = useState(false);
  const [composerRequest, setComposerRequest] = useState(null);

  window.__openMultiComposer = (recipients, specs) => {
    const items = specs.map((s) => ({
      file: new File([new Uint8Array(s.size)], s.name, { type: s.mime || 'application/octet-stream' }),
      relativePath: s.relativePath || s.name,
    }));
    setComposerRequest({
      peerId: recipients[0].peerId,
      peerName: recipients[0].peerName,
      recipients,
      items,
      nonce: Date.now() + Math.random(),
    });
  };

  const handleDropFiles = useCallback(
    (files, _isFromInput, explicitTargetIds) => {
      const normalized = Array.from(files).map((entry) =>
        'relativePath' in entry ? entry : { file: entry, relativePath: entry.name }
      );
      const targetIds = explicitTargetIds && explicitTargetIds.length > 0 ? explicitTargetIds : selectedTargetIds;
      if (directDropMode) {
        const recipients = targetIds
          .map((id) => DEVICES.find((d) => d.id === id))
          .filter(Boolean)
          .map((d) => ({ peerId: d.id, peerName: d.name }));
        if (recipients.length > 0) {
          setComposerRequest({
            peerId: recipients[0].peerId,
            peerName: recipients[0].peerName,
            recipients,
            items: normalized,
            nonce: Date.now() + Math.random(),
          });
          return;
        }
      }
      window.__vaultUploads.push({ targetIds, names: normalized.map((i) => i.relativePath) });
    },
    [directDropMode, selectedTargetIds]
  );

  return React.createElement(
    React.StrictMode,
    null,
    React.createElement(
      LazyMotion,
      { features: domAnimation, strict: true },
      React.createElement(
        'main',
        {
          className: 'min-h-screen p-6 max-w-3xl mx-auto',
          style: { background: 'var(--surface)', color: 'var(--text-primary)' },
        },
        React.createElement(AirDropRadar, {
          isConnected: true,
          devices: DEVICES,
          myDeviceId: 'self-host',
          serverInfo: {
            hostname: 'Studio Mac',
            isHost: true,
            directDropSupported: true,
          },
          selectedTargetIds,
          onToggleTargetDevice: (id) =>
            setSelectedTargetIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id])),
          onClearTargetDevices: () => setSelectedTargetIds([]),
          onDirectDrop: (peerId, peerName) =>
            setComposerRequest({ peerId, peerName, items: [], nonce: Date.now() + Math.random() }),
          onOpenQR: () => {},
          onDropFiles: handleDropFiles,
          directDropMode,
          onToggleDirectDropMode: () => setDirectDropMode((prev) => !prev),
          showToast: (msg, type) => window.__toasts.push({ msg, type }),
        }),
        React.createElement(DirectDropManager, {
          myDeviceName: 'Studio Mac',
          sendDirectSignal: (targetId, signal) => {
            window.__sentSignals.push({ targetId, signal });
            return true;
          },
          pendingSend: null,
          onClearPendingSend: () => {},
          composerRequest,
          onClearComposerRequest: () => setComposerRequest(null),
          onFallbackToVault: (items, targetPeerId, targetPeerIds) => {
            window.__vaultUploads.push({
              targetIds: targetPeerIds || [targetPeerId],
              names: items.map((i) => i.relativePath),
            });
          },
          showToast: (msg, type) => window.__toasts.push({ msg, type }),
        })
      )
    )
  );
}

loadLocaleCatalog('en').then(() => {
  createRoot(document.getElementById('root')).render(React.createElement(QueueHarness));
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

async function maybeScreenshot(page, filename) {
  if (!SCREENSHOT_DIR) return;
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, filename) });
}

async function assertZeroAxeViolations(page, label) {
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  assert.deepEqual(
    results.violations,
    [],
    `Expected 0 axe violations for ${label}, found:\n${JSON.stringify(results.violations, null, 2)}`
  );
}

async function startServer() {
  const server = await createServer({
    root: frontendRoot,
    logLevel: 'error',
    server: { port: 0, host: '127.0.0.1', hmr: false },
    plugins: [
      {
        name: 'direct-drop-queue-harness',
        resolveId(id) {
          if (id === '/@direct-drop-queue-harness') return '\0direct-drop-queue-harness';
          return null;
        },
        load(id) {
          if (id === '\0direct-drop-queue-harness') return HARNESS_ENTRY;
          return null;
        },
        configureServer(viteServer) {
          viteServer.middlewares.use(async (req, res, next) => {
            if (req.url?.startsWith('/direct-drop-queue.html')) {
              const html = await viteServer.transformIndexHtml(req.url, HARNESS_HTML);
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
  await server.listen();
  const addr = server.httpServer.address();
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

async function testRadarMultiSelectLaunchesDirectDropComposer(browser, baseUrl) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 860 },
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
  });
  try {
    const page = await context.newPage();
    await page.goto(`${baseUrl}/direct-drop-queue.html`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-testid="radar-direct-drop-toggle"]');

    // Toggle Direct Drop mode ON in AirDropRadar
    const toggle = page.locator('[data-testid="radar-direct-drop-toggle"]');
    assert.equal(await toggle.getAttribute('aria-pressed'), 'false');
    await toggle.click();
    assert.equal(await toggle.getAttribute('aria-pressed'), 'true');

    // Select two peers in the RoomDirectoryCard
    await page.getByRole('button', { name: /MacBook Pro/i }).first().click();
    await page.getByRole('button', { name: /iPad Air/i }).first().click();

    await maybeScreenshot(page, 'radar-direct-drop-mode-selected.png');

    // Pick a file via the hidden file input in AirDropRadar
    const fileInput = page.locator('input[type="file"]:not([webkitdirectory])').first();
    await fileInput.setInputFiles([
      { name: 'deck.pdf', mimeType: 'application/pdf', buffer: Buffer.from('PDF-CONTENT') },
    ]);

    // Verify Direct Drop composer opened with both selected recipients queued and zero Vault uploads
    const dialog = page.locator('[role="dialog"]');
    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    const recipientsStrip = dialog.locator('[data-testid="direct-composer-recipients"]');
    await recipientsStrip.waitFor({ state: 'visible', timeout: 5000 });
    const recipientsText = await recipientsStrip.textContent();
    assert.ok(recipientsText?.includes('MacBook Pro'), `Expected MacBook Pro in composer, got: ${recipientsText}`);
    assert.ok(recipientsText?.includes('iPad Air'), `Expected iPad Air in composer, got: ${recipientsText}`);

    const vaultUploads = await page.evaluate(() => window.__vaultUploads);
    assert.equal(vaultUploads.length, 0, 'Expected zero host-disk Vault uploads when Direct Drop mode is active');

    await assertZeroAxeViolations(page, 'multi-recipient-composer-light');
    await maybeScreenshot(page, 'direct-drop-queue-composer-light.png');
  } finally {
    await context.close();
  }
}

async function testSequentialProgressionDeclineSkipAndRetry(browser, baseUrl, theme) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 860 },
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
  });
  try {
    const page = await context.newPage();
    const uploadedTargets = [];

    await page.route('**/api/direct-pipe/offer', async (route) => {
      const body = route.request().postDataJSON();
      const pipeId = `pipe_${body.targetId}_${body.fileId}_${uploadedTargets.length + 1}`;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          offer: {
            pipeId,
            senderId: 'self-host',
            senderName: 'Studio Mac',
            targetId: body.targetId,
            filename: body.filename,
            size: body.size,
            contentType: body.contentType,
            batchId: body.batchId,
            fileId: body.fileId,
          },
        }),
      });
    });

    await page.route('**/api/direct-pipe/*/upload', async (route) => {
      const url = route.request().url();
      uploadedTargets.push(url);
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ transferred: 1024, total: 1024, speedBps: 5_000_000 }),
      });
    });

    await page.goto(`${baseUrl}/direct-drop-queue.html`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => typeof window.__openMultiComposer === 'function');
    await page.evaluate((isDark) => {
      document.documentElement.classList.toggle('dark', isDark);
      window.__sentSignals = [];
    }, theme === 'dark');

    await page.evaluate(() => {
      window.__openMultiComposer(
        [
          { peerId: 'peer-mac', peerName: 'MacBook Pro' },
          { peerId: 'peer-ipad', peerName: 'iPad Air' },
          { peerId: 'peer-pixel', peerName: 'Pixel 9' },
        ],
        [
          { name: 'hero.png', relativePath: 'launch/hero.png', size: 1024, mime: 'image/png' },
          { name: 'notes.md', relativePath: 'launch/notes.md', size: 512, mime: 'text/markdown' },
        ]
      );
    });

    const dialog = page.locator('[role="dialog"]');
    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    await dialog.locator('[data-testid="direct-composer-submit"]').click();

    // 1. Only Peer 1 (MacBook Pro) receives batch_offer initially
    await page.waitForFunction(
      () => window.__sentSignals.filter((s) => s.signal.kind === 'batch_offer').length === 1
    );
    const offer1 = await page.evaluate(() =>
      window.__sentSignals.find((s) => s.signal.kind === 'batch_offer')
    );
    assert.equal(offer1.targetId, 'peer-mac');

    // Verify compact queue summary strip is visible above the file table
    const queueSummary = dialog.locator('[data-testid="recipient-queue-summary"]');
    await queueSummary.waitFor({ state: 'visible', timeout: 5000 });
    const countsText = await dialog.locator('[data-testid="recipient-queue-counts"]').textContent();
    assert.ok(countsText?.includes('0/3 done'), `Expected 0/3 done, got: ${countsText}`);

    await assertZeroAxeViolations(page, `active-recipient-queue-${theme}`);
    await maybeScreenshot(page, `direct-drop-queue-active-${theme}.png`);

    // Peer 1 accepts all files (mobile: true routes straight to live relay pipe so uploads finish deterministically)
    await page.evaluate((batchId) => {
      window.__dispatchDirectEvent({
        type: 'direct_signal',
        fromId: 'peer-mac',
        fromName: 'MacBook Pro',
        signal: {
          kind: 'batch_accept',
          batchId,
          acceptedFileIds: ['f_1', 'f_2'],
          mobile: true,
        },
      });
    }, offer1.signal.batchId);

    // 2. After Peer 1 finishes both files, Peer 2 (iPad Air) automatically gets batch_offer
    await page.waitForFunction(
      () => window.__sentSignals.filter((s) => s.signal.kind === 'batch_offer').length === 2,
      { timeout: 6000 }
    );
    const offer2 = await page.evaluate(() =>
      window.__sentSignals.filter((s) => s.signal.kind === 'batch_offer')[1]
    );
    assert.equal(offer2.targetId, 'peer-ipad');

    const chip1Text = await dialog.locator('[data-testid="recipient-queue-chip-peer-mac"]').textContent();
    assert.ok(chip1Text?.includes('Done'), `Expected MacBook Pro Done, got: ${chip1Text}`);

    // Peer 2 declines the batch -> automatically advances to Peer 3 (Pixel 9)
    await page.evaluate((batchId) => {
      window.__dispatchDirectEvent({
        type: 'direct_signal',
        fromId: 'peer-ipad',
        fromName: 'iPad Air',
        signal: {
          kind: 'batch_decline',
          batchId,
        },
      });
    }, offer2.signal.batchId);

    await page.waitForFunction(
      () => window.__sentSignals.filter((s) => s.signal.kind === 'batch_offer').length === 3,
      { timeout: 6000 }
    );
    const offer3 = await page.evaluate(() =>
      window.__sentSignals.filter((s) => s.signal.kind === 'batch_offer')[2]
    );
    assert.equal(offer3.targetId, 'peer-pixel');

    // 3. User clicks Skip on Peer 3 -> advances to Queue Complete Summary modal
    await dialog.locator('[data-testid="recipient-queue-skip-btn"]').click();

    const resultsList = dialog.locator('[data-testid="recipient-queue-results"]');
    await resultsList.waitFor({ state: 'visible', timeout: 5000 });

    assert.ok((await dialog.locator('[data-testid="recipient-queue-result-peer-mac"]').textContent())?.includes('Done'));
    assert.ok((await dialog.locator('[data-testid="recipient-queue-result-peer-ipad"]').textContent())?.includes('Declined'));
    assert.ok((await dialog.locator('[data-testid="recipient-queue-result-peer-pixel"]').textContent())?.includes('Skipped'));

    await assertZeroAxeViolations(page, `recipient-queue-summary-${theme}`);
    await maybeScreenshot(page, `direct-drop-queue-summary-${theme}.png`);

    // 4. One-click Retry failed (1) re-sends ONLY to Peer 2 without re-picking files
    const retryAllBtn = dialog.locator('[data-testid="recipient-queue-retry-btn"]');
    await retryAllBtn.waitFor({ state: 'visible', timeout: 5000 });
    await retryAllBtn.click();

    await page.waitForFunction(
      () => window.__sentSignals.filter((s) => s.signal.kind === 'batch_offer').length === 4,
      { timeout: 6000 }
    );
    const retryOffer = await page.evaluate(() =>
      window.__sentSignals.filter((s) => s.signal.kind === 'batch_offer')[3]
    );
    assert.equal(retryOffer.targetId, 'peer-ipad');
    assert.equal(retryOffer.signal.files.length, 2, 'Expected held batch files to be reused on retry');

    // Peer 2 accepts on retry and completes -> summary shows 2 done, 1 skipped, 0 retryable
    await page.evaluate((batchId) => {
      window.__dispatchDirectEvent({
        type: 'direct_signal',
        fromId: 'peer-ipad',
        fromName: 'iPad Air',
        signal: {
          kind: 'batch_accept',
          batchId,
          acceptedFileIds: ['f_1', 'f_2'],
          mobile: true,
        },
      });
    }, retryOffer.signal.batchId);

    await resultsList.waitFor({ state: 'visible', timeout: 6000 });
    assert.ok((await dialog.locator('[data-testid="recipient-queue-result-peer-ipad"]').textContent())?.includes('Done'));
    assert.equal(await dialog.locator('[data-testid="recipient-queue-retry-btn"]').count(), 0);
  } finally {
    await context.close();
  }
}

async function testTimeoutAutoAdvance(browser, baseUrl) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 860 },
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
  });
  try {
    const page = await context.newPage();
    await page.clock.install();
    await page.goto(`${baseUrl}/direct-drop-queue.html`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => typeof window.__openMultiComposer === 'function');

    await page.evaluate(() => {
      window.__sentSignals = [];
      window.__openMultiComposer(
        [
          { peerId: 'peer-ipad', peerName: 'iPad Air' },
          { peerId: 'peer-pixel', peerName: 'Pixel 9' },
        ],
        [{ name: 'report.pdf', relativePath: 'report.pdf', size: 2048, mime: 'application/pdf' }]
      );
    });

    const dialog = page.locator('[role="dialog"]');
    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    await dialog.locator('[data-testid="direct-composer-submit"]').click();

    await page.waitForFunction(
      () => window.__sentSignals.filter((s) => s.signal.kind === 'batch_offer').length === 1
    );
    const offer1 = await page.evaluate(() =>
      window.__sentSignals.find((s) => s.signal.kind === 'batch_offer')
    );
    assert.equal(offer1.targetId, 'peer-ipad');

    // Peer 1 sends batch_ack (so legacy fallback does not trigger), then never responds
    await page.evaluate((batchId) => {
      window.__dispatchDirectEvent({
        type: 'direct_signal',
        fromId: 'peer-ipad',
        fromName: 'iPad Air',
        signal: { kind: 'batch_ack', batchId },
      });
    }, offer1.signal.batchId);

    // Advance virtual clock past INVITE_ACCEPT_TIMEOUT_MS (30000ms) + QUEUE_ADVANCE_DELAY_MS (200ms)
    await page.clock.fastForward(31000);

    await page.waitForFunction(
      () => window.__sentSignals.filter((s) => s.signal.kind === 'batch_offer').length === 2,
      { timeout: 5000 }
    );
    const offers = await page.evaluate(() =>
      window.__sentSignals.filter((s) => s.signal.kind === 'batch_offer')
    );
    assert.equal(offers[1].targetId, 'peer-pixel');

    const failedChipText = await dialog.locator('[data-testid="recipient-queue-chip-peer-ipad"]').textContent();
    assert.ok(failedChipText?.includes('Failed'), `Expected timed-out peer to be marked Failed, got: ${failedChipText}`);
  } finally {
    await context.close();
  }
}

async function main() {
  const { server, baseUrl } = await startServer();
  const executablePath = resolveChromiumExecutable();
  const browser = await chromium.launch({
    headless: true,
    executablePath,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });
  try {
    await testRadarMultiSelectLaunchesDirectDropComposer(browser, baseUrl);
    await testSequentialProgressionDeclineSkipAndRetry(browser, baseUrl, 'light');
    await testSequentialProgressionDeclineSkipAndRetry(browser, baseUrl, 'dark');
    await testTimeoutAutoAdvance(browser, baseUrl);
    console.log('All Direct Drop recipient queue Playwright checks passed (light + dark + timeout + 0 axe violations).');
  } finally {
    await browser.close();
    await server.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
