import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from 'playwright';
import AxeBuilder from '@axe-core/playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '..');
const SCREENSHOT_DIR = process.env.DIRECT_DROP_BATCH_SCREENSHOT_DIR || '';

const HARNESS_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>AirBridge Direct Drop Batch Session Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@direct-drop-batch-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { loadLocaleCatalog } from '/src/i18n/locale.ts';
import { DirectDropManager } from '/src/components/DirectDropManager.tsx';

window.__sentSignals = [];
window.__vaultFallbacks = [];
window.__toasts = [];
window.__dispatchDirectEvent = (detail) => {
  window.dispatchEvent(new CustomEvent('airbridge_direct_event', { detail }));
};

function BatchHarness() {
  const [pendingSend, setPendingSend] = useState(null);
  const [composerRequest, setComposerRequest] = useState(null);

  useEffect(() => {
    window.__harnessReady = true;
    return () => {
      window.__harnessReady = false;
    };
  }, []);

  window.__startPendingSend = (peerId, peerName, specs) => {
    const files = specs.map((s) => new File([new Uint8Array(s.size)], s.name, { type: s.mime || 'application/octet-stream' }));
    setPendingSend({ peerId, peerName, files, nonce: Date.now() + Math.random() });
  };
  window.__openComposer = (peerId, peerName, specs) => {
    const items = specs.map((s) => ({
      file: new File([new Uint8Array(s.size)], s.name, { type: s.mime || 'application/octet-stream' }),
      relativePath: s.relativePath || s.name,
    }));
    setComposerRequest({ peerId, peerName, items, nonce: Date.now() + Math.random() });
  };

  return React.createElement(
    React.StrictMode,
    null,
    React.createElement(
      LazyMotion,
      { features: domAnimation, strict: true },
      React.createElement(
        'main',
        {
          className: 'min-h-screen p-6',
          style: { background: 'var(--surface)', color: 'var(--text-primary)' },
        },
        React.createElement('h1', { className: 'sr-only' }, 'Direct Drop Batch Session Harness'),
        React.createElement(DirectDropManager, {
          myDeviceName: 'Studio Mac',
          sendDirectSignal: (targetId, signal) => {
            window.__sentSignals.push({ targetId, signal });
            return true;
          },
          pendingSend,
          onClearPendingSend: () => setPendingSend(null),
          composerRequest,
          onClearComposerRequest: () => setComposerRequest(null),
          onFallbackToVault: (items, targetPeerId) => {
            window.__vaultFallbacks.push({
              targetPeerId,
              names: items.map((i) => i.relativePath),
            });
          },
          showToast: (msg, type) => {
            window.__toasts.push({ msg, type });
          },
        })
      )
    )
  );
}

loadLocaleCatalog('en').then(() => {
  createRoot(document.getElementById('root')).render(React.createElement(BatchHarness));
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
        name: 'direct-drop-batch-harness',
        resolveId(id) {
          if (id === '/@direct-drop-batch-harness') return '\0direct-drop-batch-harness';
          return null;
        },
        load(id) {
          if (id === '\0direct-drop-batch-harness') return HARNESS_ENTRY;
          return null;
        },
        configureServer(viteServer) {
          viteServer.middlewares.use(async (req, res, next) => {
            if (req.url?.startsWith('/direct-drop-batch.html')) {
              const html = await viteServer.transformIndexHtml(req.url, HARNESS_HTML);
              res.setHeader('Content-Type', 'text/html');
              res.end(html);
              return;
            }
            if (req.url?.startsWith('/api/direct-pipe/pipe_flat_1/download')) {
              res.statusCode = 200;
              res.setHeader('Content-Type', 'text/plain');
              res.setHeader('Content-Disposition', 'attachment; filename="solo-note.txt"');
              res.end('plain single file content');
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

async function testIncomingSelectiveAccept(browser, baseUrl, theme) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
  });
  try {
    const page = await context.newPage();
    await page.goto(`${baseUrl}/direct-drop-batch.html`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__harnessReady === true);
    await page.evaluate((isDark) => {
      document.documentElement.classList.toggle('dark', isDark);
      localStorage.clear();
      window.__sentSignals = [];
    }, theme === 'dark');

    await page.evaluate(() => {
      window.__dispatchDirectEvent({
        type: 'direct_signal',
        fromId: 'peer-macbook',
        fromName: 'MacBook Pro',
        signal: {
          kind: 'batch_offer',
          batchId: 'batch_kit_1',
          sessionId: 'sess_kit_1',
          folderName: 'design-kit',
          totalSize: 29_779_558,
          files: [
            { fileId: 'f1', name: 'hero-banner.png', relativePath: 'design-kit/hero-banner.png', size: 4_404_019, mime: 'image/png' },
            { fileId: 'f2', name: 'slides-q4.pdf', relativePath: 'design-kit/slides-q4.pdf', size: 13_421_772, mime: 'application/pdf' },
            { fileId: 'f3', name: 'demo-clip.mp4', relativePath: 'design-kit/demo-clip.mp4', size: 11_429_478, mime: 'video/mp4' },
            { fileId: 'f4', name: 'notes.md', relativePath: 'design-kit/notes.md', size: 524_288, mime: 'text/markdown' },
          ],
        },
      });
    });

    const dialog = page.locator('[role="dialog"]');
    await dialog.waitFor({ state: 'visible', timeout: 5000 });

    // Immediate batch_ack sent back to sender
    const ackSignals = await page.evaluate(() => window.__sentSignals);
    assert.equal(ackSignals.length, 1);
    assert.equal(ackSignals[0].signal.kind, 'batch_ack');

    // Uncheck demo-clip.mp4 (f3)
    const f3Checkbox = dialog.locator('[data-testid="batch-row-f3"] input[type="checkbox"]');
    await f3Checkbox.uncheck();

    const statusText = await dialog.locator('[data-testid="direct-drop-status"]').textContent();
    assert.ok(statusText?.includes('3 of 4 selected'), `Expected 3 of 4 selected, got: ${statusText}`);
    const f3RowText = await dialog.locator('[data-testid="batch-row-f3"]').textContent();
    assert.ok(f3RowText?.includes('Skipped'), `Expected Skipped on unchecked row, got: ${f3RowText}`);

    const acceptBtn = dialog.locator('[data-testid="batch-accept-btn"]');
    const acceptLabel = await acceptBtn.textContent();
    assert.ok(acceptLabel?.includes('Accept selected (3'), `Expected Accept selected (3 ...), got: ${acceptLabel}`);

    await assertZeroAxeViolations(page, `batch-incoming-${theme}`);
    await maybeScreenshot(page, `direct-drop-batch-incoming-${theme}.png`);

    // Accept selected -> emits batch_accept with only f1, f2, f4
    await acceptBtn.click();
    const signalsAfterAccept = await page.evaluate(() => window.__sentSignals);
    const acceptSig = signalsAfterAccept.find((s) => s.signal.kind === 'batch_accept');
    assert.ok(acceptSig, 'Expected batch_accept signal');
    assert.deepEqual(acceptSig.signal.acceptedFileIds, ['f1', 'f2', 'f4']);
  } finally {
    await context.close();
  }
}

async function testPartialFailureAndPerFileRetry(browser, baseUrl) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
  });
  try {
    const page = await context.newPage();
    const uploadedFiles = [];
    let failSecondOnce = true;

    await page.route('**/api/direct-pipe/offer', async (route) => {
      const body = route.request().postDataJSON();
      const pipeId = `pipe_${body.fileId}_${uploadedFiles.length + 1}`;
      await route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          offer: {
            pipeId,
            senderId: 'dev-host',
            senderName: 'Studio Mac',
            targetId: body.targetId,
            filename: body.filename,
            size: body.size,
            contentType: body.contentType,
            batchId: body.batchId,
            fileId: body.fileId,
            expiresAt: Date.now() + 60000,
          },
        }),
      });
    });

    await page.route('**/api/direct-pipe/*/upload', async (route) => {
      const url = route.request().url();
      const match = url.match(/\/api\/direct-pipe\/([^/]+)\/upload/);
      const pipeId = match ? match[1] : 'unknown';
      uploadedFiles.push(pipeId);
      if (pipeId.includes('f_2') && failSecondOnce) {
        failSecondOnce = false;
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Transient network blip' }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ success: true, bytes: 1024 }),
      });
    });

    await page.goto(`${baseUrl}/direct-drop-batch.html`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__harnessReady === true && typeof window.__openComposer === 'function');

    await page.evaluate(() => {
      window.__sentSignals = [];
      window.__openComposer('peer-pixel', 'Pixel 9 Pro', [
        { name: 'logo.svg', size: 2048, mime: 'image/svg+xml' },
        { name: 'deck.pdf', size: 4096, mime: 'application/pdf' },
        { name: 'readme.md', size: 1024, mime: 'text/markdown' },
      ]);
    });

    const dialog = page.locator('[role="dialog"]');
    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    await dialog.locator('[data-testid="direct-composer-submit"]').click();

    // Grab the batchId from the emitted batch_offer and reply with batch_accept (mobile: true -> live relay)
    const offerSig = await page.evaluate(() => window.__sentSignals.find((s) => s.signal.kind === 'batch_offer'));
    assert.ok(offerSig, 'Expected sender to emit batch_offer');

    await page.evaluate((batchId) => {
      window.__dispatchDirectEvent({
        type: 'direct_signal',
        fromId: 'peer-pixel',
        fromName: 'Pixel 9 Pro',
        signal: {
          kind: 'batch_accept',
          batchId,
          acceptedFileIds: ['f_1', 'f_2', 'f_3'],
          mobile: true,
        },
      });
    }, offerSig.signal.batchId);

    // Wait for Retry button on f_2 and Retry failed (1) in footer
    const retryRowBtn = dialog.locator('[data-testid="batch-retry-f_2"]');
    const retryFailedBtn = dialog.locator('[data-testid="batch-retry-failed-btn"]');
    await retryRowBtn.waitFor({ state: 'visible', timeout: 5000 });
    await retryFailedBtn.waitFor({ state: 'visible', timeout: 5000 });

    assert.ok((await dialog.locator('[data-testid="batch-row-f_1"]').textContent())?.includes('Done'));
    assert.ok((await dialog.locator('[data-testid="batch-row-f_3"]').textContent())?.includes('Done'));
    assert.equal(uploadedFiles.length, 3);

    await assertZeroAxeViolations(page, 'batch-partial-failure-light');
    await maybeScreenshot(page, 'direct-drop-batch-retry-light.png');

    // Click inline Retry on f_2 -> only f_2 is re-sent
    await retryRowBtn.click();
    await page.waitForFunction(
      () => document.querySelector('[data-testid="direct-drop-status"]')?.textContent?.includes('Complete'),
      undefined,
      { timeout: 5000 }
    );
    assert.equal(uploadedFiles.length, 4, 'Expected exactly 1 additional upload for retried file f_2');
    assert.ok(uploadedFiles[3].includes('f_2'), `Expected retried upload to be f_2, got ${uploadedFiles[3]}`);
    assert.equal(await retryFailedBtn.count(), 0);
  } finally {
    await context.close();
  }
}

async function testPeerCardDropOpensComposer(browser, baseUrl) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 860 },
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
  });
  try {
    const page = await context.newPage();
    await page.addInitScript(() => {
      localStorage.setItem(
        'airbridge_ui_prefs',
        JSON.stringify({
          accentColor: 'blue',
          confettiEnabled: false,
          soundEnabled: false,
          compactStage: false,
          language: 'en',
          desktopNotificationsEnabled: false,
          autoClearCompletedTransfers: false,
        })
      );
      localStorage.setItem('airbridge_active_tab', 'files');
      localStorage.setItem('airbridge_theme', 'light');
      localStorage.setItem('airbridge_device_id', 'dev-host');
      localStorage.setItem('airbridge_device_name', 'Studio Mac');
    });

    await page.route('**/api/**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({}) });
    });
    await page.route('**/api/info', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          primaryIp: '192.168.1.42',
          port: 5050,
          httpsPort: null,
          mdnsActive: true,
          directDropSupported: true,
          localHostname: 'airbridge.local',
          hostname: 'Studio Mac',
          os: 'macOS',
          isMac: true,
          isHost: true,
          allIps: [{ address: '192.168.1.42', interface: 'en0', isWifi: true }],
        }),
      });
    });
    await page.route('**/api/files', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ files: [] }) });
    });
    await page.route('**/api/share-links', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ links: [] }) });
    });
    await page.route('**/api/update/status', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ updateAvailable: false, currentVersion: '2.0.0' }),
      });
    });
    await page.routeWebSocket('**/ws**', (ws) => {
      const now = Date.now();
      const devices = [
        { id: 'dev-host', name: 'Studio Mac', os: 'macOS', ip: '192.168.1.10', connectedAt: now - 60000, isHost: true },
        { id: 'peer-macbook', name: 'MacBook Pro', os: 'macOS', ip: '192.168.1.18', connectedAt: now - 30000 },
        { id: 'peer-pixel', name: 'Pixel 9 Pro', os: 'Android', ip: '192.168.1.24', connectedAt: now - 20000 },
      ];
      setTimeout(() => {
        try {
          ws.send(
            JSON.stringify({
              type: 'init',
              deviceId: 'dev-host',
              devices,
              roomDirectory: devices.map((d) => ({
                deviceId: d.id,
                roomAlias: null,
                isPinned: false,
                lastKnownName: d.name,
                os: d.os,
                lastSeenAt: d.connectedAt,
                isOnline: true,
                battery: null,
                ip: d.ip,
              })),
              clipboard: [],
              chat: [],
              roomSettings: {
                roomName: 'Studio LAN',
                maxParticipants: 0,
                allowUploads: true,
                allowChat: true,
                allowClipboard: true,
              },
              officeSecurityEnabled: false,
              isAuthenticated: true,
              isHost: true,
              serverInfo: {
                primaryIp: '192.168.1.42',
                port: 5050,
                httpsPort: null,
                mdnsActive: true,
                directDropSupported: true,
                localHostname: 'airbridge.local',
                hostname: 'Studio Mac',
                os: 'macOS',
                isMac: true,
                isHost: true,
                allIps: [{ address: '192.168.1.42', interface: 'en0', isWifi: true }],
              },
            })
          );
        } catch {
          // ignore
        }
      }, 40);
    });

    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    const macbookRow = page.locator('[data-peer-drop-target="peer-macbook"]');
    await macbookRow.waitFor({ state: 'visible', timeout: 15000 });

    // Drop two files directly onto MacBook Pro peer card
    await page.evaluate(() => {
      const row = document.querySelector('[data-peer-drop-target="peer-macbook"]');
      const dt = new DataTransfer();
      dt.items.add(new File([new Uint8Array(4096)], 'hero-banner.png', { type: 'image/png' }));
      dt.items.add(new File([new Uint8Array(8192)], 'slides-q4.pdf', { type: 'application/pdf' }));
      row.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
    });

    const dialog = page.locator('[role="dialog"]');
    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    assert.ok((await dialog.textContent())?.includes('Send to MacBook Pro'));
    assert.ok((await dialog.locator('[data-testid="direct-composer-summary"]').textContent())?.includes('2 files'));

    const modeSwitch = dialog.getByTestId('direct-composer-mode-switch');
    const directBtn = modeSwitch.getByRole('button', { name: /Direct Drop \(no disk\)/i });
    const vaultBtn = modeSwitch.getByRole('button', { name: /Room Vault/i });
    assert.equal(await directBtn.getAttribute('aria-pressed'), 'true');
    assert.equal(await vaultBtn.getAttribute('aria-pressed'), 'false');

    await assertZeroAxeViolations(page, 'peer-drop-composer-light');
    await maybeScreenshot(page, 'direct-drop-peer-composer-light.png');

    // Switching to Room Vault updates submit CTA
    await vaultBtn.click();
    assert.equal(await vaultBtn.getAttribute('aria-pressed'), 'true');
    assert.ok((await dialog.locator('[data-testid="direct-composer-submit"]').textContent())?.includes('Upload to Room Vault'));
  } finally {
    await context.close();
  }
}

async function testBatchAckWaitingAndTimeout(browser, baseUrl) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
  });
  try {
    const page = await context.newPage();
    await page.clock.install();
    await page.goto(`${baseUrl}/direct-drop-batch.html`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__harnessReady === true && typeof window.__openComposer === 'function');

    await page.evaluate(() => {
      window.__sentSignals = [];
      window.__openComposer('peer-pixel', 'Pixel 9 Pro', [
        { name: 'logo.svg', size: 2048, mime: 'image/svg+xml' },
        { name: 'deck.pdf', size: 4096, mime: 'application/pdf' },
      ]);
    });

    const dialog = page.locator('[role="dialog"]');
    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    await dialog.locator('[data-testid="direct-composer-submit"]').click();

    const offerSig = await page.evaluate(() =>
      window.__sentSignals.find((s) => s.signal.kind === 'batch_offer')
    );
    assert.ok(offerSig, 'Expected initial batch_offer signal');
    const firstBatchId = offerSig.signal.batchId;

    // Waiting subtitle before batch_ack
    const statusBeforeAck = await dialog.locator('[data-testid="direct-drop-status"]').textContent();
    assert.ok(
      statusBeforeAck?.includes('Waiting for Pixel 9 Pro to accept'),
      `Expected waiting subtitle before ack, got: ${statusBeforeAck}`
    );

    // Receive batch_ack -> must keep waiting subtitle (NOT switch to Connecting...)
    await page.evaluate((batchId) => {
      window.__dispatchDirectEvent({
        type: 'direct_signal',
        fromId: 'peer-pixel',
        fromName: 'Pixel 9 Pro',
        signal: { kind: 'batch_ack', batchId },
      });
    }, firstBatchId);

    // Advance past 2.5s legacy fallback timeout -> still waiting, zero legacy invites
    await page.clock.runFor(5000);
    const statusAfterAck = await dialog.locator('[data-testid="direct-drop-status"]').textContent();
    assert.ok(
      statusAfterAck?.includes('Waiting for Pixel 9 Pro to accept'),
      `Expected waiting subtitle to remain after batch_ack, got: ${statusAfterAck}`
    );
    assert.equal(
      await page.evaluate(() => window.__sentSignals.filter((s) => s.signal.kind === 'invite').length),
      0,
      'Expected zero legacy invite signals after batch_ack'
    );

    // Advance past 30s acceptance timeout -> transitions cleanly to timed_out
    await page.clock.runFor(26000);
    const errorText = await dialog.locator('[data-testid="direct-drop-error"]').textContent();
    assert.ok(
      errorText?.includes('Pixel 9 Pro did not respond in time'),
      `Expected timeout error message, got: ${errorText}`
    );
    assert.equal(await dialog.locator('[data-testid^="batch-retry-"]').count(), 0);
    assert.equal(await dialog.locator('[data-testid="batch-retry-failed-btn"]').count(), 0);

    const resendBtn = dialog.locator('[data-testid="batch-resend-btn"]');
    await resendBtn.waitFor({ state: 'visible', timeout: 5000 });
    await assertZeroAxeViolations(page, 'batch-timed-out-light');
    await maybeScreenshot(page, 'direct-drop-batch-timed-out-light.png');

    // Click Resend batch -> emits new batch_offer with fresh batchId and zero invite signals
    await resendBtn.click();
    const signalsAfterResend = await page.evaluate(() => window.__sentSignals);
    const offers = signalsAfterResend.filter((s) => s.signal.kind === 'batch_offer');
    const invites = signalsAfterResend.filter((s) => s.signal.kind === 'invite');
    assert.equal(offers.length, 2, 'Expected second batch_offer on resend');
    assert.notEqual(offers[1].signal.batchId, firstBatchId, 'Expected a fresh batchId on resend');
    assert.equal(invites.length, 0, 'Expected zero legacy invite signals on resend');
    const statusAfterResend = await dialog.locator('[data-testid="direct-drop-status"]').textContent();
    assert.ok(
      statusAfterResend?.includes('Waiting for Pixel 9 Pro to accept'),
      `Expected waiting subtitle after resend, got: ${statusAfterResend}`
    );
  } finally {
    await context.close();
  }
}

async function testDeclineHidesPerRowRetryAndReoffers(browser, baseUrl, theme) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
  });
  try {
    const page = await context.newPage();
    await page.goto(`${baseUrl}/direct-drop-batch.html`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__harnessReady === true && typeof window.__openComposer === 'function');
    await page.evaluate((isDark) => {
      document.documentElement.classList.toggle('dark', isDark);
      window.__sentSignals = [];
      window.__openComposer('peer-pixel', 'Pixel 9 Pro', [
        { name: 'logo.svg', size: 2048, mime: 'image/svg+xml' },
        { name: 'deck.pdf', size: 4096, mime: 'application/pdf' },
      ]);
    }, theme === 'dark');

    const dialog = page.locator('[role="dialog"]');
    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    await dialog.locator('[data-testid="direct-composer-submit"]').click();

    const firstOffer = await page.evaluate(() =>
      window.__sentSignals.find((s) => s.signal.kind === 'batch_offer')
    );
    assert.ok(firstOffer, 'Expected batch_offer signal');
    const firstBatchId = firstOffer.signal.batchId;

    await page.evaluate((batchId) => {
      window.__dispatchDirectEvent({
        type: 'direct_signal',
        fromId: 'peer-pixel',
        fromName: 'Pixel 9 Pro',
        signal: { kind: 'batch_ack', batchId },
      });
      window.__dispatchDirectEvent({
        type: 'direct_signal',
        fromId: 'peer-pixel',
        fromName: 'Pixel 9 Pro',
        signal: { kind: 'batch_decline', batchId },
      });
    }, firstBatchId);

    const resendBtn = dialog.locator('[data-testid="batch-resend-btn"]');
    await resendBtn.waitFor({ state: 'visible', timeout: 5000 });

    const errorText = await dialog.locator('[data-testid="direct-drop-error"]').textContent();
    assert.ok(
      errorText?.includes('Pixel 9 Pro declined'),
      `Expected declined error message, got: ${errorText}`
    );
    assert.equal(await dialog.locator('[data-testid^="batch-retry-"]').count(), 0);
    assert.equal(await dialog.locator('[data-testid="batch-retry-failed-btn"]').count(), 0);

    await assertZeroAxeViolations(page, `batch-declined-${theme}`);
    await maybeScreenshot(page, `direct-drop-batch-declined-${theme}.png`);

    await resendBtn.click();
    const signalsAfterResend = await page.evaluate(() => window.__sentSignals);
    const offers = signalsAfterResend.filter((s) => s.signal.kind === 'batch_offer');
    const invites = signalsAfterResend.filter((s) => s.signal.kind === 'invite');
    assert.equal(offers.length, 2, 'Expected a new batch_offer after decline resend');
    assert.notEqual(offers[1].signal.batchId, firstBatchId, 'Expected new batchId after decline resend');
    assert.equal(invites.length, 0, 'Expected zero legacy invite signals after decline resend');
  } finally {
    await context.close();
  }
}

async function testCancelEmitsBatchCancelAndClosesReceiver(browser, baseUrl) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
  });
  try {
    const page = await context.newPage();

    // 1. Sender cancels during awaiting_accept -> emits batch_cancel
    await page.goto(`${baseUrl}/direct-drop-batch.html`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__harnessReady === true && typeof window.__openComposer === 'function');

    await page.evaluate(() => {
      window.__sentSignals = [];
      window.__openComposer('peer-pixel', 'Pixel 9 Pro', [
        { name: 'a.txt', size: 512, mime: 'text/plain' },
        { name: 'b.txt', size: 512, mime: 'text/plain' },
      ]);
    });

    const dialog = page.locator('[role="dialog"]');
    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    await dialog.locator('[data-testid="direct-composer-submit"]').click();

    const firstOffer = await page.evaluate(() =>
      window.__sentSignals.find((s) => s.signal.kind === 'batch_offer')
    );
    assert.ok(firstOffer);
    await page.evaluate((batchId) => {
      window.__dispatchDirectEvent({
        type: 'direct_signal',
        fromId: 'peer-pixel',
        fromName: 'Pixel 9 Pro',
        signal: { kind: 'batch_ack', batchId },
      });
    }, firstOffer.signal.batchId);

    await dialog.locator('[data-testid="batch-cancel-or-done-btn"]').click();
    await dialog.waitFor({ state: 'hidden', timeout: 5000 });

    const cancelSigAwait = await page.evaluate(() =>
      window.__sentSignals.find((s) => s.signal.kind === 'batch_cancel')
    );
    assert.ok(cancelSigAwait, 'Expected batch_cancel when canceling during awaiting_accept');
    assert.equal(cancelSigAwait.signal.batchId, firstOffer.signal.batchId);

    // 2. Sender cancels during inter-file gap -> emits batch_cancel
    const gapPage = await context.newPage();
    await gapPage.clock.install();
    await gapPage.route('**/api/direct-pipe/offer', async (route) => {
      const body = route.request().postDataJSON();
      await route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          offer: {
            pipeId: `pipe_${body.fileId}`,
            senderId: 'dev-host',
            senderName: 'Studio Mac',
            targetId: body.targetId,
            filename: body.filename,
            size: body.size,
            contentType: body.contentType,
            batchId: body.batchId,
            fileId: body.fileId,
            expiresAt: Date.now() + 60000,
          },
        }),
      });
    });
    await gapPage.route('**/api/direct-pipe/*/upload', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ success: true, bytes: 512 }),
      });
    });

    await gapPage.goto(`${baseUrl}/direct-drop-batch.html`, { waitUntil: 'domcontentloaded' });
    await gapPage.waitForFunction(() => window.__harnessReady === true && typeof window.__openComposer === 'function');
    await gapPage.evaluate(() => {
      window.__sentSignals = [];
      window.__openComposer('peer-pixel', 'Pixel 9 Pro', [
        { name: 'first.txt', size: 512, mime: 'text/plain' },
        { name: 'second.txt', size: 512, mime: 'text/plain' },
      ]);
    });
    const gapDialog = gapPage.locator('[role="dialog"]');
    await gapDialog.waitFor({ state: 'visible', timeout: 5000 });
    await gapDialog.locator('[data-testid="direct-composer-submit"]').click();

    const gapOffer = await gapPage.evaluate(() =>
      window.__sentSignals.find((s) => s.signal.kind === 'batch_offer')
    );
    assert.ok(gapOffer);

    await gapPage.clock.pauseAt(Date.now());
    await gapPage.evaluate((batchId) => {
      window.__dispatchDirectEvent({
        type: 'direct_signal',
        fromId: 'peer-pixel',
        fromName: 'Pixel 9 Pro',
        signal: {
          kind: 'batch_accept',
          batchId,
          acceptedFileIds: ['f_1', 'f_2'],
          mobile: true,
        },
      });
    }, gapOffer.signal.batchId);

    // Wait until f_1 is Done while f_2 is still Queued (clock freezes the 200ms inter-file gap)
    await gapDialog
      .locator('[data-testid="batch-row-f_1"]')
      .filter({ hasText: 'Done' })
      .waitFor({ state: 'visible', timeout: 5000 });
    const f2Text = await gapDialog.locator('[data-testid="batch-row-f_2"]').textContent();
    assert.ok(f2Text?.includes('Queued'), `Expected f_2 to still be Queued in gap, got: ${f2Text}`);

    await gapDialog.locator('[data-testid="batch-cancel-or-done-btn"]').click();
    await gapDialog.waitFor({ state: 'hidden', timeout: 5000 });

    const gapSignals = await gapPage.evaluate(() => window.__sentSignals);
    const cancelSigGap = gapSignals.find((s) => s.signal.kind === 'batch_cancel');
    assert.ok(
      cancelSigGap,
      `Expected batch_cancel when canceling during inter-file gap, got: ${JSON.stringify(gapSignals)}`
    );
    assert.equal(cancelSigGap.signal.batchId, gapOffer.signal.batchId);
    await gapPage.close();

    // 3. Receiver receives batch_cancel -> closes incoming modal and shows interruption toast
    await page.evaluate(() => {
      window.__sentSignals = [];
      window.__toasts = [];
      window.__dispatchDirectEvent({
        type: 'direct_signal',
        fromId: 'peer-macbook',
        fromName: 'MacBook Pro',
        signal: {
          kind: 'batch_offer',
          batchId: 'batch_cancel_rx',
          sessionId: 'sess_cancel_rx',
          totalSize: 1024,
          files: [
            { fileId: 'f1', name: 'a.png', relativePath: 'a.png', size: 512, mime: 'image/png' },
            { fileId: 'f2', name: 'b.png', relativePath: 'b.png', size: 512, mime: 'image/png' },
          ],
        },
      });
    });

    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    await page.evaluate(() => {
      window.__dispatchDirectEvent({
        type: 'direct_signal',
        fromId: 'peer-macbook',
        fromName: 'MacBook Pro',
        signal: {
          kind: 'batch_cancel',
          batchId: 'batch_cancel_rx',
          sessionId: 'sess_cancel_rx',
        },
      });
    });
    await dialog.waitFor({ state: 'hidden', timeout: 5000 });
    const toasts = await page.evaluate(() => window.__toasts);
    assert.ok(
      toasts.some((item) => item.msg.includes('Transfer interrupted')),
      `Expected Transfer interrupted toast on receiver, got: ${JSON.stringify(toasts)}`
    );
  } finally {
    await context.close();
  }
}

async function testResetAllClearsAcceptedBatchIdRef(browser, baseUrl) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
  });
  try {
    const page = await context.newPage();
    await page.goto(`${baseUrl}/direct-drop-batch.html`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__harnessReady === true);

    // Session 1: accept batch_stale_1, then cancel/close (triggers resetAll)
    await page.evaluate(() => {
      localStorage.clear();
      window.__sentSignals = [];
      window.__dispatchDirectEvent({
        type: 'direct_signal',
        fromId: 'peer-macbook',
        fromName: 'MacBook Pro',
        signal: {
          kind: 'batch_offer',
          batchId: 'batch_stale_1',
          sessionId: 'sess_stale_1',
          totalSize: 1024,
          files: [
            { fileId: 'f1', name: 'a.png', relativePath: 'a.png', size: 1024, mime: 'image/png' },
          ],
        },
      });
    });

    const dialog = page.locator('[role="dialog"]');
    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    await dialog.locator('[data-testid="batch-accept-btn"]').click();
    await dialog.locator('[data-testid="batch-cancel-or-done-btn"]').click();
    await dialog.waitFor({ state: 'hidden', timeout: 5000 });

    // Session 2: a subsequent invite referencing the old batchId must NOT auto-accept
    await page.evaluate(() => {
      window.__sentSignals = [];
      window.__dispatchDirectEvent({
        type: 'direct_signal',
        fromId: 'peer-macbook',
        fromName: 'MacBook Pro',
        signal: {
          kind: 'invite',
          sessionId: 'sess_stale_2',
          batchId: 'batch_stale_1',
          fileId: 'f1',
          name: 'stale-check.png',
          size: 1024,
          mime: 'image/png',
        },
      });
    });

    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    const acceptButton = dialog.getByRole('button', { name: 'Accept' });
    await acceptButton.waitFor({ state: 'visible', timeout: 5000 });
    const autoAcceptedSignals = await page.evaluate(() =>
      window.__sentSignals.filter((s) => s.signal.kind === 'accept')
    );
    assert.equal(
      autoAcceptedSignals.length,
      0,
      'Expected consecutive session after resetAll NOT to auto-accept using stale acceptedBatchIdRef'
    );
  } finally {
    await context.close();
  }
}

async function parseZipEntries(buf) {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const eocdOffset = buf.byteLength - 22;
  assert.equal(view.getUint32(eocdOffset, true), 0x06054b50, 'Expected valid ZIP EOCD signature');
  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);
  const decoder = new TextDecoder('utf-8');
  const out = new Map();
  let cursor = cdOffset;
  for (let i = 0; i < totalEntries; i += 1) {
    assert.equal(view.getUint32(cursor, true), 0x02014b50);
    const method = view.getUint16(cursor + 10, true);
    assert.equal(method, 0, 'ZIP entries must use store mode (method 0)');
    const size = view.getUint32(cursor + 24, true);
    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const localOffset = view.getUint32(cursor + 42, true);
    const name = decoder.decode(buf.subarray(cursor + 46, cursor + 46 + nameLen));
    cursor += 46 + nameLen + extraLen + commentLen;
    const lfhNameLen = view.getUint16(localOffset + 26, true);
    const lfhExtraLen = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + lfhNameLen + lfhExtraLen;
    out.set(name, decoder.decode(buf.subarray(dataStart, dataStart + size)));
  }
  return out;
}

async function testReceiveNestedFolderAsSingleZip(browser, baseUrl) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
    acceptDownloads: true,
  });
  try {
    const page = await context.newPage();
    const pipePayloads = {
      pipe_f1: { body: '<svg>light-theme</svg>', rel: 'design-kit/light/logo.svg' },
      pipe_f2: { body: '<svg>dark-theme</svg>', rel: 'design-kit/dark/logo.svg' },
      pipe_f3: { body: '# Notes\nNested folder test', rel: 'design-kit/notes.md' },
    };

    await page.route('**/api/direct-pipe/*/download**', async (route) => {
      const url = route.request().url();
      const match = url.match(/\/api\/direct-pipe\/([^/?]+)\/download/);
      const pipeId = match ? match[1] : '';
      const entry = pipePayloads[pipeId];
      if (!entry) {
        await route.fulfill({ status: 404, body: 'not found' });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/octet-stream',
        headers: {
          'X-AirBridge-Relative-Path': entry.rel,
        },
        body: entry.body,
      });
    });

    await page.goto(`${baseUrl}/direct-drop-batch.html`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__harnessReady === true);
    await page.evaluate(() => {
      localStorage.clear();
      window.__sentSignals = [];
      window.__toasts = [];
    });

    const downloads = [];
    page.on('download', (dl) => downloads.push(dl));

    await page.evaluate(() => {
      window.__dispatchDirectEvent({
        type: 'direct_signal',
        fromId: 'peer-macbook',
        fromName: 'MacBook Pro',
        signal: {
          kind: 'batch_offer',
          batchId: 'batch_zip_1',
          sessionId: 'sess_zip_1',
          folderName: 'design-kit',
          totalSize: 67,
          files: [
            { fileId: 'f1', name: 'logo.svg', relativePath: 'design-kit/light/logo.svg', size: 22, mime: 'image/svg+xml' },
            { fileId: 'f2', name: 'logo.svg', relativePath: 'design-kit/dark/logo.svg', size: 21, mime: 'image/svg+xml' },
            { fileId: 'f3', name: 'notes.md', relativePath: 'design-kit/notes.md', size: 26, mime: 'text/markdown' },
          ],
        },
      });
    });

    const dialog = page.locator('[role="dialog"]');
    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    await dialog.locator('[data-testid="batch-accept-btn"]').click();

    const downloadPromise = page.waitForEvent('download', { timeout: 5000 });

    // Deliver all 3 files over HTTP Direct Pipe
    await page.evaluate(() => {
      const files = [
        { pipeId: 'pipe_f1', fileId: 'f1', filename: 'logo.svg', relativePath: 'design-kit/light/logo.svg', size: 22, idx: 1 },
        { pipeId: 'pipe_f2', fileId: 'f2', filename: 'logo.svg', relativePath: 'design-kit/dark/logo.svg', size: 21, idx: 2 },
        { pipeId: 'pipe_f3', fileId: 'f3', filename: 'notes.md', relativePath: 'design-kit/notes.md', size: 26, idx: 3 },
      ];
      for (const f of files) {
        window.__dispatchDirectEvent({
          type: 'direct_pipe_offer',
          downloadToken: `tok_${f.fileId}`,
          offer: {
            pipeId: f.pipeId,
            senderId: 'peer-macbook',
            senderName: 'MacBook Pro',
            targetId: 'peer-local',
            filename: f.filename,
            relativePath: f.relativePath,
            size: f.size,
            contentType: 'application/octet-stream',
            expiresAt: Date.now() + 60000,
            batchId: 'batch_zip_1',
            fileId: f.fileId,
            batchIndex: f.idx,
            batchTotal: 3,
          },
        });
      }
    });

    const zipDownload = await downloadPromise;
    assert.equal(zipDownload.suggestedFilename(), 'design-kit.zip');
    const dlPath = await zipDownload.path();
    assert.ok(dlPath, 'Expected downloaded ZIP file path');
    const zipBytes = fs.readFileSync(dlPath);
    const entries = await parseZipEntries(zipBytes);
    assert.equal(entries.size, 3);
    assert.equal(entries.get('design-kit/light/logo.svg'), '<svg>light-theme</svg>');
    assert.equal(entries.get('design-kit/dark/logo.svg'), '<svg>dark-theme</svg>');
    assert.equal(entries.get('design-kit/notes.md'), '# Notes\nNested folder test');

    await page.waitForTimeout(100);
    assert.equal(downloads.length, 1, 'Nested folder batch must trigger exactly 1 ZIP download');

    await maybeScreenshot(page, 'direct-drop-batch-zip-complete-light.png');
  } finally {
    await context.close();
  }
}

async function testAutoAcceptTrustedPeerDownloadsOneZip(browser, baseUrl) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
    acceptDownloads: true,
  });
  try {
    const page = await context.newPage();
    await page.route('**/api/direct-pipe/*/download**', async (route) => {
      const url = route.request().url();
      const body = url.includes('pipe_t1') ? 'alpha-content' : 'beta-content';
      await route.fulfill({
        status: 200,
        contentType: 'text/plain',
        body,
      });
    });

    await page.goto(`${baseUrl}/direct-drop-batch.html`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__harnessReady === true);
    await page.evaluate(() => {
      localStorage.clear();
      localStorage.setItem(
        'airbridge_direct_auto_accept_v1',
        JSON.stringify([{ id: 'peer-trusted', label: 'Trusted Mac', addedAt: Date.now() }])
      );
      window.__sentSignals = [];
    });

    const downloads = [];
    page.on('download', (dl) => downloads.push(dl));

    await page.evaluate(() => {
      window.__dispatchDirectEvent({
        type: 'direct_signal',
        fromId: 'peer-trusted',
        fromName: 'Trusted Mac',
        signal: {
          kind: 'batch_offer',
          batchId: 'batch_trusted_1',
          sessionId: 'sess_trusted_1',
          folderName: 'trusted-kit',
          totalSize: 25,
          files: [
            { fileId: 't1', name: 'a.txt', relativePath: 'trusted-kit/sub/a.txt', size: 13, mime: 'text/plain' },
            { fileId: 't2', name: 'b.txt', relativePath: 'trusted-kit/b.txt', size: 12, mime: 'text/plain' },
          ],
        },
      });
    });

    await page.waitForFunction(
      () => window.__sentSignals.some((s) => s.signal.kind === 'batch_accept'),
      undefined,
      { timeout: 5000 }
    );

    const downloadPromise = page.waitForEvent('download', { timeout: 10000 });

    await page.evaluate(() => {
      for (const f of [
        { pipeId: 'pipe_t1', fileId: 't1', filename: 'a.txt', relativePath: 'trusted-kit/sub/a.txt', size: 13, idx: 1 },
        { pipeId: 'pipe_t2', fileId: 't2', filename: 'b.txt', relativePath: 'trusted-kit/b.txt', size: 12, idx: 2 },
      ]) {
        window.__dispatchDirectEvent({
          type: 'direct_pipe_offer',
          downloadToken: `tok_${f.fileId}`,
          offer: {
            pipeId: f.pipeId,
            senderId: 'peer-trusted',
            senderName: 'Trusted Mac',
            targetId: 'peer-local',
            filename: f.filename,
            relativePath: f.relativePath,
            size: f.size,
            contentType: 'text/plain',
            expiresAt: Date.now() + 60000,
            batchId: 'batch_trusted_1',
            fileId: f.fileId,
            batchIndex: f.idx,
            batchTotal: 2,
          },
        });
      }
    });

    const zipDownload = await downloadPromise;
    assert.equal(zipDownload.suggestedFilename(), 'trusted-kit.zip');
    const zipBytes = fs.readFileSync(await zipDownload.path());
    const entries = await parseZipEntries(zipBytes);
    assert.equal(entries.get('trusted-kit/sub/a.txt'), 'alpha-content');
    assert.equal(entries.get('trusted-kit/b.txt'), 'beta-content');
    await page.waitForTimeout(100);
    assert.equal(downloads.length, 1);
  } finally {
    await context.close();
  }
}

async function testSingleFlatFileDownloadsDirectlyWithoutZip(browser, baseUrl) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
    acceptDownloads: true,
  });
  try {
    const page = await context.newPage();
    await page.route('**/api/direct-pipe/pipe_flat_1/download**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'text/plain',
        headers: {
          'Content-Disposition': 'attachment; filename="solo-note.txt"',
        },
        body: 'plain single file content',
      });
    });

    await page.goto(`${baseUrl}/direct-drop-batch.html`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__harnessReady === true);
    await page.evaluate(() => {
      localStorage.clear();
    });

    await page.evaluate(() => {
      window.__dispatchDirectEvent({
        type: 'direct_pipe_offer',
        downloadToken: 'tok_flat_1',
        offer: {
          pipeId: 'pipe_flat_1',
          senderId: 'peer-macbook',
          senderName: 'MacBook Pro',
          targetId: 'peer-local',
          filename: 'solo-note.txt',
          size: 25,
          contentType: 'text/plain',
          expiresAt: Date.now() + 60000,
        },
      });
    });

    const dialog = page.locator('[role="dialog"]');
    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    const downloadPromise = page.waitForEvent('download', { timeout: 5000 });
    await dialog.getByRole('button', { name: 'Accept' }).click();
    const dl = await downloadPromise;
    assert.equal(dl.suggestedFilename(), 'solo-note.txt');
    assert.equal(fs.readFileSync(await dl.path(), 'utf8'), 'plain single file content');
  } finally {
    await context.close();
  }
}

async function run() {
  const { server, baseUrl } = await startServer();
  const browser = await chromium.launch({
    headless: true,
    executablePath: resolveChromiumExecutable(),
    args: ['--no-sandbox', '--disable-gpu'],
  });
  try {
    await testIncomingSelectiveAccept(browser, baseUrl, 'light');
    await testIncomingSelectiveAccept(browser, baseUrl, 'dark');
    await testPartialFailureAndPerFileRetry(browser, baseUrl);
    await testPeerCardDropOpensComposer(browser, baseUrl);
    await testBatchAckWaitingAndTimeout(browser, baseUrl);
    await testDeclineHidesPerRowRetryAndReoffers(browser, baseUrl, 'light');
    await testDeclineHidesPerRowRetryAndReoffers(browser, baseUrl, 'dark');
    await testCancelEmitsBatchCancelAndClosesReceiver(browser, baseUrl);
    await testResetAllClearsAcceptedBatchIdRef(browser, baseUrl);
    await testReceiveNestedFolderAsSingleZip(browser, baseUrl);
    await testAutoAcceptTrustedPeerDownloadsOneZip(browser, baseUrl);
    await testSingleFlatFileDownloadsDirectlyWithoutZip(browser, baseUrl);
    console.log('directDropBatchSession.test.mjs: all assertions passed!');
  } finally {
    await browser.close();
    await server.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
