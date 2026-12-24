import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from 'playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '..');

const HARNESS_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>AirBridge ShareLink Custom Cap & Receive Exhaustion Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@share-link-custom-cap-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { I18nProvider } from '/src/i18n/index.ts';
import { ShareLinkModal } from '/src/components/ShareLinkModal.tsx';
import { ShareDownloadPage } from '/src/components/ShareDownloadPage.tsx';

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
  tlsFingerprint: 'AA:BB:CC:DD:EE:FF:11:22:33:44:55:66',
  allIps: [{ address: '192.168.1.42', interface: 'en0', isWifi: true }],
};

function HarnessApp() {
  const params = new URLSearchParams(window.location.search);
  const mode = params.get('mode') || 'share-link';
  const token = params.get('token') || 'tok-receive-1';

  if (mode === 'share-download') {
    return React.createElement(ShareDownloadPage, { token });
  }

  return React.createElement(
    'main',
    { className: 'min-h-screen p-6', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
    React.createElement('h1', { className: 'sr-only' }, 'ShareLinkModal Custom Cap Harness'),
    React.createElement(ShareLinkModal, {
      target: {
        relPath: 'Quarterly_Report.pdf',
        name: 'Quarterly_Report.pdf',
        size: 2516582,
      },
      onClose: () => {},
      serverInfo: MOCK_SERVER_INFO,
    })
  );
}

createRoot(document.getElementById('root')).render(
  React.createElement(
    I18nProvider,
    null,
    React.createElement(
      LazyMotion,
      { features: domAnimation, strict: true },
      React.createElement(HarnessApp)
    )
  )
);
`;

function resolveChromiumExecutable() {
  const candidates = [
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  for (const candidate of candidates) {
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

async function testAutoCommitOnCreateAndUnsavedUi(browser, baseUrl) {
  console.log('Testing ShareLinkModal auto-commit of custom cap on Create Share Link...');
  const context = await browser.newContext({
    viewport: { width: 1280, height: 860 },
    reducedMotion: 'reduce',
    locale: 'en-US',
  });
  try {
    const page = await context.newPage();
    let createdPayload = null;

    await page.route('**/api/share-links**', async (route) => {
      const req = route.request();
      if (req.method() === 'POST') {
        createdPayload = req.postDataJSON();
        await route.fulfill({
          status: 201,
          contentType: 'application/json',
          body: JSON.stringify({
            id: 'link-custom-15',
            mode: 'send',
            token: 'tok-custom-15',
            sharePath: '/s/tok-custom-15',
            relPath: 'Quarterly_Report.pdf',
            fileName: 'Quarterly_Report.pdf',
            fileSize: 2516582,
            createdAt: Date.now(),
            expiresAt: Date.now() + 3600_000,
            expiresIn: createdPayload.expiresIn || '1h',
            autoAccept: Boolean(createdPayload.autoAccept),
            requirePin: Boolean(createdPayload.requirePin),
            pin: null,
            maxDownloads: createdPayload.maxDownloads,
            singleUse: Boolean(createdPayload.singleUse),
            downloadCount: 0,
            uploadCount: 0,
            pendingRequests: [],
          }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ links: [] }),
      });
    });

    await page.goto(`${baseUrl}/share-link-custom-cap.html?mode=share-link`);
    await page.getByRole('button', { name: 'Create Share Link' }).waitFor({ state: 'visible', timeout: 5000 });

    await page.getByRole('button', { name: 'Custom' }).click();
    const input = page.getByTestId('share-link-custom-limit-input');
    await input.waitFor({ state: 'visible', timeout: 5000 });
    await input.fill('15');

    await page.getByTestId('share-link-custom-limit-unsaved').waitFor({ state: 'visible', timeout: 5000 });
    await page.getByTestId('share-link-custom-limit-reset').waitFor({ state: 'visible', timeout: 5000 });
    await page.getByTestId('share-link-custom-limit-hint').waitFor({ state: 'visible', timeout: 5000 });

    await maybeScreenshot(page, 'share-link-custom-unsaved.png');

    await page.getByRole('button', { name: 'Create Share Link' }).click();
    await page.getByTestId('share-qr-zoom-btn').waitFor({ state: 'visible', timeout: 5000 });

    assert.ok(createdPayload, 'Expected POST /api/share-links to be sent');
    assert.equal(createdPayload.maxDownloads, 15, 'Expected uncommitted custom cap 15 to be committed on Create');
    assert.equal(createdPayload.singleUse, false);
    assert.equal(
      await page.getByTestId('share-link-custom-limit-unsaved').count(),
      0,
      'Unsaved indicator should clear once custom cap is committed'
    );

    console.log('  [PASS] Auto-commit custom cap on Create Share Link');
  } finally {
    await context.close();
  }
}

async function testInvalidCapBlockingFocusAndRetryGating(browser, baseUrl) {
  console.log('Testing invalid custom cap blocking, focus restoration, and Retry button gating...');
  const context = await browser.newContext({
    viewport: { width: 1280, height: 860 },
    reducedMotion: 'reduce',
    locale: 'en-US',
  });
  try {
    const page = await context.newPage();
    let getCount = 0;
    let postCount = 0;
    let failNextPost = false;

    await page.route('**/api/share-links**', async (route) => {
      const req = route.request();
      if (req.method() === 'GET') {
        getCount += 1;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ links: [] }),
        });
        return;
      }
      if (req.method() === 'POST') {
        postCount += 1;
        if (failNextPost) {
          await route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'Server failed to create link' }),
          });
          return;
        }
        await route.fulfill({
          status: 201,
          contentType: 'application/json',
          body: JSON.stringify({
            id: 'link-retry-ok',
            mode: 'send',
            token: 'tok-retry-ok',
            sharePath: '/s/tok-retry-ok',
            relPath: 'Quarterly_Report.pdf',
            fileName: 'Quarterly_Report.pdf',
            fileSize: 2516582,
            createdAt: Date.now(),
            expiresAt: Date.now() + 3600_000,
            expiresIn: '1h',
            autoAccept: false,
            requirePin: false,
            pin: null,
            maxDownloads: 15,
            singleUse: false,
            downloadCount: 0,
            uploadCount: 0,
            pendingRequests: [],
          }),
        });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    });

    await page.goto(`${baseUrl}/share-link-custom-cap.html?mode=share-link`);
    await page.getByRole('button', { name: 'Create Share Link' }).waitFor({ state: 'visible', timeout: 5000 });
    const initialGetCount = getCount;

    await page.getByRole('button', { name: 'Custom' }).click();
    const input = page.getByTestId('share-link-custom-limit-input');
    await input.fill('0');

    // Clicking Apply on invalid value must block, focus input, show Dismiss and NO Retry
    await page.getByTestId('share-link-custom-limit-apply').click();
    const errorBanner = page.getByTestId('share-link-error');
    await errorBanner.waitFor({ state: 'visible', timeout: 5000 });
    assert.equal(postCount, 0, 'Invalid cap on Apply must not send POST');
    assert.equal(
      await page.evaluate(() => document.activeElement?.getAttribute('data-testid')),
      'share-link-custom-limit-input',
      'Invalid cap must focus the custom limit input'
    );
    assert.equal(await page.getByTestId('share-link-error-retry').count(), 0, 'Validation error must not show Retry');
    assert.equal(await page.getByTestId('share-link-error-dismiss').count(), 1, 'Validation error must show Dismiss');

    await maybeScreenshot(page, 'share-link-invalid-cap-error.png');

    // Dismissing error must NOT trigger a modal reload GET
    await page.getByTestId('share-link-error-dismiss').click();
    assert.equal(getCount, initialGetCount, 'Dismissing validation error must not reload /api/share-links');

    // Clicking Create Share Link with 1001 must also block and focus input
    await input.fill('1001');
    await page.getByRole('button', { name: 'Create Share Link' }).click();
    await errorBanner.waitFor({ state: 'visible', timeout: 5000 });
    assert.equal(postCount, 0, 'Invalid cap 1001 on Create must not send POST');
    assert.equal(
      await page.evaluate(() => document.activeElement?.getAttribute('data-testid')),
      'share-link-custom-limit-input',
      'Invalid cap on Create must focus the custom limit input'
    );
    assert.equal(await page.getByTestId('share-link-error-retry').count(), 0, 'Create validation error must not show Retry');

    // Now test a real network failure (500) -> MUST render Retry button
    failNextPost = true;
    await input.fill('15');
    await page.getByRole('button', { name: 'Create Share Link' }).click();
    await page.getByTestId('share-link-error-retry').waitFor({ state: 'visible', timeout: 5000 });
    assert.equal(postCount, 1);
    assert.equal(await page.getByTestId('share-link-error-dismiss').count(), 0);
    assert.equal(getCount, initialGetCount, 'Create error must not reload /api/share-links');

    console.log('  [PASS] Invalid cap blocking, focus return, and Retry button gating');
  } finally {
    await context.close();
  }
}

async function testSiblingControlsCommitAndResetRestores(browser, baseUrl) {
  console.log('Testing sibling controls commit custom cap and Reset restores committed cap...');
  const context = await browser.newContext({
    viewport: { width: 1280, height: 860 },
    reducedMotion: 'reduce',
    locale: 'en-US',
  });
  try {
    const page = await context.newPage();
    const patchPayloads = [];
    let currentLink = {
      id: 'link-active-1',
      mode: 'send',
      token: 'tok-active-1',
      sharePath: '/s/tok-active-1',
      relPath: 'Quarterly_Report.pdf',
      fileName: 'Quarterly_Report.pdf',
      fileSize: 2516582,
      createdAt: Date.now(),
      expiresAt: Date.now() + 3600_000,
      expiresIn: '1h',
      autoAccept: false,
      requirePin: false,
      pin: null,
      maxDownloads: null,
      singleUse: false,
      downloadCount: 0,
      uploadCount: 0,
      pendingRequests: [],
    };

    await page.route('**/api/share-links**', async (route) => {
      const req = route.request();
      if (req.method() === 'PATCH') {
        const body = req.postDataJSON();
        patchPayloads.push(body);
        currentLink = {
          ...currentLink,
          expiresIn: body.expiresIn,
          requirePin: body.requirePin,
          maxDownloads: body.maxDownloads,
          singleUse: body.singleUse,
          autoAccept: body.autoAccept,
          pin: body.requirePin ? '4821' : null,
        };
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(currentLink),
        });
        return;
      }
      if (req.url().includes('/api/share-links/link-active-1')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(currentLink),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ links: [currentLink] }),
      });
    });

    await page.goto(`${baseUrl}/share-link-custom-cap.html?mode=share-link`);
    await page.getByTestId('share-qr-zoom-btn').waitFor({ state: 'visible', timeout: 5000 });

    // Select Custom, enter 15, then click Expiry 24h without clicking Apply
    await page.getByRole('button', { name: 'Custom' }).click();
    const input = page.getByTestId('share-link-custom-limit-input');
    await input.fill('15');
    await page.getByRole('button', { name: '24h' }).click();

    await page.waitForFunction(() => !document.querySelector('[data-testid="share-link-custom-limit-unsaved"]'), {
      timeout: 5000,
    });
    assert.equal(patchPayloads.length, 1);
    assert.equal(patchPayloads[0].expiresIn, '24h');
    assert.equal(patchPayloads[0].maxDownloads, 15, 'Expiry change must commit valid custom cap 15');

    // Edit to 25 (unsaved), then toggle Require 4-digit PIN -> must commit 25
    await input.fill('25');
    await page.getByTestId('share-link-custom-limit-unsaved').waitFor({ state: 'visible', timeout: 5000 });
    await page.getByRole('switch', { name: 'Require 4-digit PIN' }).click();
    await page.waitForFunction(() => !document.querySelector('[data-testid="share-link-custom-limit-unsaved"]'), {
      timeout: 5000,
    });
    assert.equal(patchPayloads.length, 2);
    assert.equal(patchPayloads[1].requirePin, true);
    assert.equal(patchPayloads[1].maxDownloads, 25, 'Require PIN toggle must commit valid custom cap 25');

    // Edit to 40 (unsaved), then click Reset -> must restore 25 and clear Unsaved
    await input.fill('40');
    await page.getByTestId('share-link-custom-limit-unsaved').waitFor({ state: 'visible', timeout: 5000 });
    await page.getByTestId('share-link-custom-limit-reset').click();

    assert.equal(await input.inputValue(), '25', 'Reset must restore previously committed custom cap 25');
    assert.equal(
      await page.getByTestId('share-link-custom-limit-unsaved').count(),
      0,
      'Reset must clear the Unsaved badge'
    );

    console.log('  [PASS] Sibling controls commit custom cap and Reset restores committed cap');
  } finally {
    await context.close();
  }
}

async function testReceiveLinkSseExhaustionCopy(browser, baseUrl) {
  console.log('Testing ShareDownloadPage receive-link live SSE exhaustion copy...');
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    reducedMotion: 'reduce',
    locale: 'en-US',
  });
  try {
    const page = await context.newPage();

    await page.addInitScript(() => {
      const listenersByType = new Map();
      class MockEventSource {
        constructor(url) {
          this.url = url;
          this.readyState = 1;
          window.__mockEventSource = this;
        }
        addEventListener(type, fn) {
          if (!listenersByType.has(type)) listenersByType.set(type, new Set());
          listenersByType.get(type).add(fn);
        }
        removeEventListener(type, fn) {
          listenersByType.get(type)?.delete(fn);
        }
        close() {
          this.readyState = 2;
        }
        emit(type, data) {
          const set = listenersByType.get(type);
          if (!set) return;
          const ev = new MessageEvent(type, { data: JSON.stringify(data) });
          for (const fn of set) fn(ev);
        }
      }
      window.EventSource = MockEventSource;
    });

    await page.route('**/api/share/tok-receive-multi/meta', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          mode: 'receive',
          name: 'Guest Dropbox',
          isDirectory: false,
          isBundle: false,
          size: 0,
          fileCount: null,
          items: [],
          expiresAt: Date.now() + 3600_000,
          requirePin: false,
          maxDownloads: 3,
          singleUse: false,
          autoAccept: true,
          downloadCount: 0,
          uploadCount: 2,
          verified: true,
        }),
      });
    });

    await page.goto(`${baseUrl}/share-link-custom-cap.html?mode=share-download&token=tok-receive-multi`);
    await page.waitForFunction(() => Boolean(window.__mockEventSource), { timeout: 5000 });

    // Emit live SSE exhausted event WITHOUT mode in payload (must infer from meta.mode === 'receive')
    await page.evaluate(() => {
      window.__mockEventSource.emit('status', {
        status: 'exhausted',
        uploadCount: 3,
        maxDownloads: 3,
      });
    });

    const heading = page.locator('h1');
    await heading.waitFor({ state: 'visible', timeout: 5000 });
    assert.equal(await heading.textContent(), 'Upload Limit Reached');
    const bodyText = await page.locator('main').textContent();
    assert.ok(
      bodyText.includes('This receive link has reached its upload limit'),
      `Expected upload limit copy, got: ${bodyText}`
    );

    await maybeScreenshot(page, 'share-download-receive-exhausted.png');

    // Now test single-use receive link (maxDownloads: 1)
    await page.route('**/api/share/tok-receive-single/meta', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          mode: 'receive',
          name: 'Guest Dropbox',
          isDirectory: false,
          isBundle: false,
          size: 0,
          fileCount: null,
          items: [],
          expiresAt: Date.now() + 3600_000,
          requirePin: false,
          maxDownloads: 1,
          singleUse: true,
          autoAccept: true,
          downloadCount: 0,
          uploadCount: 0,
          verified: true,
        }),
      });
    });

    await page.goto(`${baseUrl}/share-link-custom-cap.html?mode=share-download&token=tok-receive-single`);
    await page.waitForFunction(() => Boolean(window.__mockEventSource), { timeout: 5000 });

    await page.evaluate(() => {
      window.__mockEventSource.emit('status', {
        status: 'exhausted',
        uploadCount: 1,
        maxDownloads: 1,
      });
    });

    await heading.waitFor({ state: 'visible', timeout: 5000 });
    assert.equal(await heading.textContent(), 'Upload Limit Reached');
    const singleBodyText = await page.locator('main').textContent();
    assert.ok(
      singleBodyText.includes('This single-use receive link has already been used'),
      `Expected single-use receive copy, got: ${singleBodyText}`
    );

    console.log('  [PASS] Receive-link live SSE exhaustion copy');
  } finally {
    await context.close();
  }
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
        name: 'airbridge-share-link-custom-cap-harness',
        configureServer(devServer) {
          devServer.middlewares.use(async (req, res, next) => {
            if (req.url && req.url.split('?')[0] === '/share-link-custom-cap.html') {
              const transformed = await devServer.transformIndexHtml(req.url, HARNESS_HTML);
              res.setHeader('Content-Type', 'text/html');
              res.end(transformed);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/@share-link-custom-cap-harness') return '\0share-link-custom-cap-harness';
          return null;
        },
        load(id) {
          if (id === '\0share-link-custom-cap-harness') return HARNESS_ENTRY;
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

  try {
    await testAutoCommitOnCreateAndUnsavedUi(browser, baseUrl);
    await testInvalidCapBlockingFocusAndRetryGating(browser, baseUrl);
    await testSiblingControlsCommitAndResetRestores(browser, baseUrl);
    await testReceiveLinkSseExhaustionCopy(browser, baseUrl);
  } finally {
    await browser.close();
    await server.close();
  }

  console.log('\nAll ShareLinkModal custom cap and ShareDownloadPage receive exhaustion tests passed.');
}

main().catch((err) => {
  console.error('ShareLinkModal custom cap test failed:', err);
  process.exit(1);
});
