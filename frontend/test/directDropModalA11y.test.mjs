import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from 'playwright';
import AxeBuilder from '@axe-core/playwright';
import { waitForActiveLiveRegion } from './liveRegionHelpers.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '..');
const SCREENSHOT_DIR = process.env.DIRECT_DROP_A11Y_SCREENSHOT_DIR || '';

const HARNESS_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>AirBridge DirectDropManager A11y Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@direct-drop-a11y-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { loadLocaleCatalog } from '/src/i18n/locale.ts';
import { DirectDropManager } from '/src/components/DirectDropManager.tsx';
import { setAutoAcceptPeer } from '/src/utils/directPrefs.ts';

window.__setAutoAcceptPeer = setAutoAcceptPeer;
window.__dispatchDirectEvent = (detail) => {
  window.dispatchEvent(new CustomEvent('airbridge_direct_event', { detail }));
};

function DirectDropA11yHarness() {
  const [pendingSend, setPendingSend] = React.useState(null);
  window.__sentSignals = window.__sentSignals || [];
  window.__startPendingSend = (payload) => {
    setPendingSend(payload);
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
        React.createElement('h1', { className: 'sr-only' }, 'Direct Drop Accessibility Harness'),
        React.createElement(DirectDropManager, {
          myDeviceName: 'Test MacBook',
          sendDirectSignal: (targetId, signal) => {
            window.__sentSignals.push({ targetId, signal });
            return true;
          },
          pendingSend,
          onClearPendingSend: () => setPendingSend(null),
          showToast: () => {},
        })
      )
    )
  );
}

loadLocaleCatalog('en').then(() => {
  createRoot(document.getElementById('root')).render(
    React.createElement(DirectDropA11yHarness)
  );
});
`;

async function startHarnessServer() {
  const server = await createServer({
    root: frontendRoot,
    logLevel: 'error',
    server: { port: 0, host: '127.0.0.1' },
    plugins: [
      {
        name: 'direct-drop-a11y-harness',
        resolveId(id) {
          if (id === '/@direct-drop-a11y-harness') return '\0direct-drop-a11y-harness';
          return null;
        },
        load(id) {
          if (id === '\0direct-drop-a11y-harness') return HARNESS_ENTRY;
          return null;
        },
        configureServer(viteServer) {
          viteServer.middlewares.use(async (req, res, next) => {
            if (req.url?.startsWith('/direct-drop-a11y.html')) {
              const html = await viteServer.transformIndexHtml(req.url, HARNESS_HTML);
              res.setHeader('Content-Type', 'text/html');
              res.end(html);
              return;
            }
            if (req.url?.startsWith('/api/direct-pipe/')) {
              res.statusCode = 200;
              res.setHeader('Content-Type', 'application/octet-stream');
              res.end('');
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
  if (!SCREENSHOT_DIR) return;
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, filename) });
}

async function assertZeroAxeViolations(page, label) {
  await page
    .waitForFunction(() => {
      const modal = document.querySelector('.ab-modal');
      if (!modal) return true;
      return Number.parseFloat(getComputedStyle(modal).opacity) >= 0.99;
    }, { timeout: 2000 })
    .catch(() => {});
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  assert.deepEqual(
    results.violations,
    [],
    `Expected 0 axe violations for ${label}, found:\n${JSON.stringify(results.violations, null, 2)}`
  );
}

async function runThemeSuite(browser, baseUrl, theme) {
  console.log(`Testing DirectDropManager accessibility in ${theme} theme...`);
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
    acceptDownloads: false,
  });

  try {
    const page = await context.newPage();

    // Prevent native anchor downloads from navigating or failing in headless harness
    await page.route('**/api/direct-pipe/**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/octet-stream', body: '' });
    });

    await page.goto(`${baseUrl}/direct-drop-a11y.html`);
    await page.waitForFunction(() => typeof window.__dispatchDirectEvent === 'function');

    await page.evaluate((isDark) => {
      document.documentElement.classList.toggle('dark', isDark);
      localStorage.clear();
    }, theme === 'dark');

    // 1. Incoming state
    await page.evaluate(() => {
      window.__dispatchDirectEvent({
        type: 'direct_pipe_offer',
        offer: {
          pipeId: 'pipe-incoming-1',
          senderId: 'peer-alice',
          senderName: 'Alice MacBook',
          targetId: 'peer-local',
          filename: 'quarterly-report.pdf',
          size: 10 * 1024 * 1024,
          contentType: 'application/pdf',
          expiresAt: Date.now() + 60000,
        },
      });
    });

    const dialog = page.locator('[role="dialog"]');
    await dialog.waitFor({ state: 'visible', timeout: 5000 });

    const statusRegion = dialog.locator('[data-testid="direct-drop-status"]');
    const errorRegion = dialog.locator('[data-testid="direct-drop-error"]');

    // Colocated status live region is mounted with role="status" aria-live="polite"
    await waitForActiveLiveRegion(statusRegion, { expectedText: 'Live Relay (no disk)' });
    assert.equal(await statusRegion.getAttribute('role'), 'status');
    assert.equal(await statusRegion.getAttribute('aria-live'), 'polite');
    assert.equal(await statusRegion.getAttribute('aria-atomic'), 'true');

    // Error alert region is persistently mounted BEFORE any error appears, hidden via sr-only
    assert.equal(await errorRegion.count(), 1, 'Assertive error region must be pre-mounted');
    assert.equal(await errorRegion.getAttribute('role'), 'alert');
    assert.equal(await errorRegion.getAttribute('aria-live'), 'assertive');
    assert.equal(await errorRegion.getAttribute('aria-atomic'), 'true');
    assert.equal(
      await errorRegion.evaluate((el) => el.classList.contains('sr-only') && (el.textContent || '').trim() === ''),
      true,
      'Idle error region must be sr-only and empty'
    );

    await assertZeroAxeViolations(page, `${theme}/incoming`);
    await maybeScreenshot(page, `direct-drop-${theme}-incoming.png`);

    // 2. Accept with "Always accept" checked -> transitions to transferring + autoAccepted
    const alwaysAcceptCheckbox = dialog.locator('input[type="checkbox"]');
    await alwaysAcceptCheckbox.check();
    await dialog.getByRole('button', { name: 'Accept' }).click();

    await waitForActiveLiveRegion(statusRegion, { expectedText: 'Live Relay (native speed)' });

    // Send progress tick (42%)
    await page.evaluate(() => {
      window.__dispatchDirectEvent({
        type: 'direct_pipe_progress',
        pipeId: 'pipe-incoming-1',
        transferred: 4_404_019,
        total: 10 * 1024 * 1024,
        speedBps: 12 * 1024 * 1024,
        etaSecs: 5,
      });
    });

    const progressbar = dialog.locator('[role="progressbar"]');
    await progressbar.waitFor({ state: 'visible' });
    await page.waitForFunction(
      () => document.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow') === '42',
      undefined,
      { timeout: 5000 }
    );
    assert.equal(await progressbar.getAttribute('aria-valuemin'), '0');
    assert.equal(await progressbar.getAttribute('aria-valuemax'), '100');
    assert.equal(await progressbar.getAttribute('aria-valuenow'), '42');
    assert.equal(await progressbar.getAttribute('aria-valuetext'), '42%');
    const pbLabel = await progressbar.getAttribute('aria-label');
    assert.ok(pbLabel && pbLabel.includes('quarterly-report.pdf'), `Progressbar label "${pbLabel}" must include filename`);

    // Verify high-frequency byte/speed/ETA counters are NOT inside any live region
    const countersInLiveRegion = await dialog.evaluate((root) => {
      const paragraphs = Array.from(root.querySelectorAll('p'));
      const counterParagraphs = paragraphs.filter((p) => /MB\/s|42%/.test(p.textContent || ''));
      return counterParagraphs.some((p) => Boolean(p.closest('[aria-live], [role="status"], [role="alert"]')));
    });
    assert.equal(countersInLiveRegion, false, 'High-frequency byte/speed/ETA counters must stay outside live regions');

    // Verify Stop auto-accepting button meets WCAG 2.2 SC 2.5.8 (>= 24x24 CSS px)
    const stopAutoAcceptBtn = dialog.getByRole('button', { name: /Stop auto-accepting from Alice MacBook/i });
    await stopAutoAcceptBtn.waitFor({ state: 'visible' });
    const btnBox = await stopAutoAcceptBtn.boundingBox();
    assert.ok(btnBox, 'Stop auto-accepting button must have a bounding box');
    assert.ok(
      btnBox.height >= 24 && btnBox.width >= 24,
      `Stop auto-accepting button must be at least 24x24 CSS px, got ${btnBox.width}x${btnBox.height}`
    );

    await assertZeroAxeViolations(page, `${theme}/transferring-auto-accepted`);
    await maybeScreenshot(page, `direct-drop-${theme}-transferring.png`);

    // 3. Done state
    await page.evaluate(() => {
      window.__dispatchDirectEvent({
        type: 'direct_pipe_done',
        pipeId: 'pipe-incoming-1',
        transferred: 10 * 1024 * 1024,
        total: 10 * 1024 * 1024,
        speedBps: 15 * 1024 * 1024,
      });
    });

    await waitForActiveLiveRegion(statusRegion, { expectedText: 'Complete' });
    assert.equal(await progressbar.getAttribute('aria-valuenow'), '100');
    assert.equal(await progressbar.getAttribute('aria-valuetext'), 'Complete, 100%');

    await assertZeroAxeViolations(page, `${theme}/done`);
    await maybeScreenshot(page, `direct-drop-${theme}-done.png`);

    // 4. Error state (assertive live region announces error with var(--danger) contrast)
    // Start a fresh active transfer (peer-alice is trusted, so it auto-accepts into transferring_pipe)
    // because completed is a terminal state and ignores late direct_pipe_error events.
    await page.evaluate(() => {
      window.__dispatchDirectEvent({
        type: 'direct_pipe_offer',
        offer: {
          pipeId: 'pipe-error-1',
          senderId: 'peer-alice',
          senderName: 'Alice MacBook',
          targetId: 'peer-local',
          filename: 'quarterly-report.pdf',
          size: 10 * 1024 * 1024,
          contentType: 'application/pdf',
          expiresAt: Date.now() + 60000,
        },
      });
    });
    await waitForActiveLiveRegion(statusRegion, { expectedText: 'Live Relay (native speed)' });

    await page.evaluate(() => {
      window.__dispatchDirectEvent({
        type: 'direct_pipe_error',
        pipeId: 'pipe-error-1',
        error: 'Connection interrupted by peer',
      });
    });

    await waitForActiveLiveRegion(statusRegion, { expectedText: 'Failed' });
    await waitForActiveLiveRegion(errorRegion, { expectedText: 'Connection interrupted by peer' });
    assert.equal(await errorRegion.evaluate((el) => el.classList.contains('sr-only')), false);

    await assertZeroAxeViolations(page, `${theme}/error`);
    await maybeScreenshot(page, `direct-drop-${theme}-error.png`);

    // 5. Edge case: closing resets error, and zero-byte transfer clamps progressbar value safely to 0
    await dialog.getByRole('button', { name: 'Done' }).click();
    await dialog.waitFor({ state: 'detached' });

    await page.evaluate(() => {
      window.__dispatchDirectEvent({
        type: 'direct_pipe_offer',
        offer: {
          pipeId: 'pipe-zero-1',
          senderId: 'peer-alice',
          senderName: 'Alice MacBook',
          targetId: 'peer-local',
          filename: 'empty.txt',
          size: 0,
          contentType: 'text/plain',
          expiresAt: Date.now() + 60000,
        },
      });
    });

    await dialog.waitFor({ state: 'visible' });
    // Because peer-alice was trusted earlier, it auto-accepts into receiving/pipe mode
    const zeroPb = dialog.locator('[role="progressbar"]');
    await zeroPb.waitFor({ state: 'visible' });
    assert.equal(await zeroPb.getAttribute('aria-valuenow'), '0');
    assert.equal(await zeroPb.getAttribute('aria-valuetext'), '0%');
    assert.equal(
      await dialog.locator('[data-testid="direct-drop-error"]').evaluate((el) => el.classList.contains('sr-only') && (el.textContent || '').trim() === ''),
      true,
      'Error live region must collapse back to empty sr-only after reset'
    );
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await dialog.waitFor({ state: 'detached' });

    // 6. Incoming multi-file batch preview modal (modern invite with batchTotalBytes + batchItems)
    await page.evaluate(() => {
      localStorage.clear();
      window.__dispatchDirectEvent({
        type: 'direct_signal',
        fromId: 'peer-macbook',
        fromName: 'MacBook Pro',
        signal: {
          kind: 'invite',
          sessionId: 'dd-batch-1',
          name: 'hero-banner.png',
          size: 4_404_019,
          mime: 'image/png',
          batchId: 'batch-preview-1',
          batchIndex: 1,
          batchTotal: 4,
          batchTotalBytes: 29_779_558,
          batchItems: [
            { name: 'hero-banner.png', relativePath: 'design-kit/hero-banner.png', size: 4_404_019 },
            { name: 'slides-q4.pdf', relativePath: 'design-kit/slides-q4.pdf', size: 13_421_772 },
            { name: 'demo-clip.mp4', relativePath: 'design-kit/demo-clip.mp4', size: 11_429_478 },
            { name: 'notes.md', relativePath: 'design-kit/notes.md', size: 524_289 },
          ],
        },
      });
    });

    await dialog.waitFor({ state: 'visible' });
    await dialog.locator('[data-testid="direct-drop-batch-preview"]').waitFor({ state: 'visible' });
    const summaryText = await dialog.locator('[data-testid="direct-drop-batch-summary"]').textContent();
    assert.ok(summaryText?.includes('4 files'), `Expected 4 files in batch summary, got: ${summaryText}`);
    assert.ok(summaryText?.includes('28.4 MB total'), `Expected total size in batch summary, got: ${summaryText}`);
    await dialog.getByText('design-kit/hero-banner.png').waitFor({ state: 'visible' });
    await dialog.getByText('design-kit/notes.md').waitFor({ state: 'visible' });
    await dialog.getByRole('button', { name: 'Accept all' }).waitFor({ state: 'visible' });

    await assertZeroAxeViolations(page, `${theme}/incoming-batch-preview`);
    await maybeScreenshot(page, `direct-drop-${theme}-batch-preview.png`);

    await dialog.getByRole('button', { name: 'Decline' }).click();
    await dialog.waitFor({ state: 'detached' });

    // 7. Legacy multi-file invite without batchItems falls back cleanly to single-file display
    await page.evaluate(() => {
      window.__dispatchDirectEvent({
        type: 'direct_signal',
        fromId: 'peer-legacy',
        fromName: 'Legacy Client',
        signal: {
          kind: 'invite',
          sessionId: 'dd-legacy-1',
          name: 'archive.zip',
          size: 2_097_152,
          mime: 'application/zip',
          batchId: 'batch-legacy-1',
          batchIndex: 1,
          batchTotal: 3,
        },
      });
    });
    await dialog.waitFor({ state: 'visible' });
    assert.equal(await dialog.locator('[data-testid="direct-drop-batch-preview"]').count(), 0);
    await dialog.getByText('archive.zip').waitFor({ state: 'visible' });
    await dialog.getByRole('button', { name: 'Decline' }).click();
    await dialog.waitFor({ state: 'detached' });

    // 8. Sender retry flow: decline & signal error preserve queue, Retry re-sends from failed item, Done clears
    await page.evaluate(() => {
      window.__sentSignals = [];
      const f1 = new File([new Uint8Array(1024)], 'alpha.txt', { type: 'text/plain' });
      const f2 = new File([new Uint8Array(2048)], 'beta.txt', { type: 'text/plain' });
      window.__startPendingSend({
        peerId: 'peer-bob',
        peerName: 'Bob Pixel',
        files: [f1, f2],
        relativePaths: ['project/alpha.txt', 'project/beta.txt'],
        nonce: Date.now(),
      });
    });

    await dialog.waitFor({ state: 'visible' });
    await page.waitForFunction(() => window.__sentSignals.length === 1);
    const firstSignal = await page.evaluate(() => window.__sentSignals[0]);
    assert.equal(firstSignal.signal.kind, 'invite');
    assert.equal(firstSignal.signal.batchTotal, 2);
    assert.equal(firstSignal.signal.batchTotalBytes, 3072);
    assert.equal(firstSignal.signal.batchItems.length, 2);
    assert.equal(firstSignal.signal.batchItems[0].relativePath, 'project/alpha.txt');

    // Peer declines -> modal stays open with Retry + Done
    await page.evaluate((sid) => {
      window.__dispatchDirectEvent({
        type: 'direct_signal',
        fromId: 'peer-bob',
        fromName: 'Bob Pixel',
        signal: { kind: 'decline', sessionId: sid },
      });
    }, firstSignal.signal.sessionId);

    await waitForActiveLiveRegion(errorRegion, { expectedText: 'Bob Pixel declined' });
    const retryBtn = dialog.getByRole('button', { name: 'Retry' });
    await retryBtn.waitFor({ state: 'visible' });
    await dialog.getByRole('button', { name: 'Done' }).waitFor({ state: 'visible' });

    await assertZeroAxeViolations(page, `${theme}/sender-error-retry`);
    await maybeScreenshot(page, `direct-drop-${theme}-retry.png`);

    // Click Retry -> re-sends invite with fresh sessionId without re-picking files
    await retryBtn.click();
    await page.waitForFunction(() => window.__sentSignals.length === 2);
    const retrySignal = await page.evaluate(() => window.__sentSignals[1]);
    assert.equal(retrySignal.signal.kind, 'invite');
    assert.equal(retrySignal.signal.name, 'alpha.txt');
    assert.equal(retrySignal.signal.batchIndex, 1);
    assert.notEqual(retrySignal.signal.sessionId, firstSignal.signal.sessionId);

    // Offline signal error -> still retains queue and offers Retry
    await page.evaluate(() => {
      window.__dispatchDirectEvent({
        type: 'direct_signal_error',
        targetId: 'peer-bob',
        reason: 'peer_offline',
      });
    });
    await waitForActiveLiveRegion(errorRegion, { expectedText: 'Peer is offline' });
    await retryBtn.waitFor({ state: 'visible' });

    // Done clears queue and closes modal
    await dialog.getByRole('button', { name: 'Done' }).click();
    await dialog.waitFor({ state: 'detached' });
  } finally {
    await context.close();
  }
}

async function run() {
  const { server, baseUrl } = await startHarnessServer();
  const executablePath = resolveChromiumExecutable();
  const browser = await chromium.launch({
    headless: true,
    executablePath,
    args: ['--no-sandbox', '--disable-gpu'],
  });

  try {
    await runThemeSuite(browser, baseUrl, 'light');
    await runThemeSuite(browser, baseUrl, 'dark');
    console.log('All DirectDropManager WCAG 2.2 accessibility checks passed!');
  } finally {
    await browser.close();
    await server.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
