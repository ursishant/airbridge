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
    <title>AirBridge ShareLinkModal Ephemeral Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@share-link-modal-ephemeral-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { ShareLinkModal } from '/src/components/ShareLinkModal.tsx';

const SEND_SINGLE_CONFIG = {
  mode: 'send',
  items: [
    {
      relPath: 'secret-notes.pdf',
      name: 'secret-notes.pdf',
      size: 131072,
      isDirectory: false,
    },
  ],
};

const SEND_BUNDLE_CONFIG = {
  mode: 'send',
  items: [
    {
      relPath: 'secret-notes.pdf',
      name: 'secret-notes.pdf',
      size: 131072,
      isDirectory: false,
    },
    {
      relPath: 'budget.xlsx',
      name: 'budget.xlsx',
      size: 65536,
      isDirectory: false,
    },
  ],
};

const RECEIVE_CONFIG = {
  mode: 'receive',
};

function ShareLinkModalEphemeralHarness() {
  const params = new URLSearchParams(window.location.search);
  const scenario = params.get('scenario') || 'send-single';
  const [open, setOpen] = useState(true);

  const config =
    scenario === 'send-bundle'
      ? SEND_BUNDLE_CONFIG
      : scenario === 'receive'
        ? RECEIVE_CONFIG
        : SEND_SINGLE_CONFIG;

  return React.createElement(
    'main',
    {
      className: 'min-h-screen p-6 max-w-5xl mx-auto',
      style: { background: 'var(--bg)', color: 'var(--text-primary)' },
    },
    React.createElement('h1', { className: 'sr-only' }, 'Share Link Modal Ephemeral Harness'),
    open
      ? React.createElement(ShareLinkModal, {
          config,
          onClose: () => setOpen(false),
          serverInfo: {
            primaryIp: '192.168.1.42',
            port: 5050,
            httpsPort: null,
            isHost: true,
          },
          showToast: () => {},
        })
      : null
  );
}

createRoot(document.getElementById('root')).render(
  React.createElement(
    LazyMotion,
    { features: domAnimation, strict: true },
    React.createElement(ShareLinkModalEphemeralHarness)
  )
);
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

async function maybeScreenshot(page, filename) {
  const dir = process.env.A11Y_SCREENSHOT_DIR;
  if (!dir) return;
  fs.mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: path.join(dir, filename) });
}

function buildCreatedLinkRecord(payload) {
  const now = Date.now();
  const isReceive = payload.mode === 'receive';
  const paths = Array.isArray(payload.paths)
    ? payload.paths
    : payload.path
      ? [payload.path]
      : [];
  const items = paths.map((relPath, index) => ({
    index,
    relPath,
    name: relPath,
    isDirectory: false,
    size: 131072,
    fileCount: null,
  }));
  return {
    id: 'link-created-1',
    token: 'tok-created-1',
    sharePath: '/s/tok-created-1',
    mode: isReceive ? 'receive' : 'send',
    path: isReceive ? '' : paths[0] || '',
    items,
    isBundle: items.length > 1,
    dropFolder: isReceive ? 'guest-drop' : null,
    name: isReceive ? 'Guest Drop' : items.length > 1 ? `${items.length} files` : paths[0] || 'file',
    isDirectory: false,
    size: 131072 * Math.max(1, items.length),
    fileCount: null,
    createdAt: now,
    expiresAt: now + 3_600_000,
    expiresIn: payload.expiresIn || '1h',
    requirePin: Boolean(payload.requirePin),
    pin: payload.requirePin ? '4281' : null,
    maxDownloads: payload.maxDownloads ?? null,
    singleUse: Boolean(payload.singleUse),
    ephemeral: isReceive ? false : Boolean(payload.ephemeral),
    autoAccept: Boolean(payload.autoAccept),
    downloadCount: 0,
    uploadCount: 0,
    pendingRequests: [],
    revoked: false,
  };
}

async function testSendSingleEphemeralAndPostCreationLock(browser, baseUrl) {
  console.log('Testing ShareLinkModal send single-item ephemeral creation and post-creation lock...');
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();
    const postPayloads = [];
    const patchPayloads = [];
    let activeRecord = null;

    await page.route('**/api/share-links**', async (route) => {
      const req = route.request();
      const method = req.method();
      if (method === 'GET') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(activeRecord ? { links: [activeRecord] } : { links: [] }),
        });
        return;
      }
      if (method === 'POST') {
        const body = JSON.parse(req.postData() || '{}');
        postPayloads.push(body);
        activeRecord = buildCreatedLinkRecord(body);
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(activeRecord),
        });
        return;
      }
      if (method === 'PATCH') {
        const body = JSON.parse(req.postData() || '{}');
        patchPayloads.push(body);
        activeRecord = {
          ...activeRecord,
          expiresIn: body.expiresIn ?? activeRecord.expiresIn,
          requirePin: body.requirePin ?? activeRecord.requirePin,
          maxDownloads: body.maxDownloads === undefined ? activeRecord.maxDownloads : body.maxDownloads,
          singleUse: body.singleUse ?? activeRecord.singleUse,
          autoAccept: body.autoAccept ?? activeRecord.autoAccept,
        };
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(activeRecord),
        });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
    });

    await page.goto(`${baseUrl}/share-link-modal-ephemeral.html?scenario=send-single`, {
      waitUntil: 'domcontentloaded',
    });

    const dialog = page.getByRole('dialog', { name: 'Create Share Link' });
    await dialog.waitFor({ state: 'visible' });

    const ephemeralSwitch = dialog.getByRole('switch', { name: 'Burn after read' });
    await ephemeralSwitch.waitFor({ state: 'visible' });
    assert.equal(await ephemeralSwitch.getAttribute('aria-checked'), 'false');
    assert.equal(await ephemeralSwitch.isDisabled(), false);

    // Pre-creation helper hint is visible while off
    await dialog.getByTestId('share-link-ephemeral-hint').waitFor({ state: 'visible' });
    assert.equal(await dialog.getByTestId('share-link-ephemeral-locked-hint').count(), 0);

    // Toggle Burn after read ON -> warning banner appears
    await ephemeralSwitch.click();
    assert.equal(await ephemeralSwitch.getAttribute('aria-checked'), 'true');
    const warning = dialog.getByTestId('share-link-ephemeral-warning');
    await warning.waitFor({ state: 'visible' });
    assert.ok(
      (await warning.textContent())?.includes('Permanently deletes the shared Vault files'),
      'Expected warning note explaining Vault deletion'
    );

    await maybeScreenshot(page, 'share-link-modal-ephemeral-pre-create.png');

    // Run axe accessibility check before creation
    const preAxe = await new AxeBuilder({ page })
      .withRules(['button-name', 'aria-valid-attr', 'aria-valid-attr-value', 'aria-roles', 'aria-dialog-name'])
      .analyze();
    assert.equal(
      preAxe.violations.length,
      0,
      `Expected 0 axe violations on ShareLinkModal before create, got: ${JSON.stringify(preAxe.violations, null, 2)}`
    );

    // Create the link and verify POST payload includes ephemeral: true
    await dialog.getByRole('button', { name: 'Create Share Link' }).click();
    await dialog.getByTestId('share-link-ephemeral-locked-hint').waitFor({ state: 'visible' });

    assert.equal(postPayloads.length, 1);
    assert.equal(postPayloads[0].mode, 'send');
    assert.equal(postPayloads[0].path, 'secret-notes.pdf');
    assert.equal(postPayloads[0].ephemeral, true);

    // Post-creation: switch must be disabled and locked hint shown
    assert.equal(await ephemeralSwitch.getAttribute('aria-checked'), 'true');
    assert.equal(await ephemeralSwitch.isDisabled(), true);
    assert.ok(
      (await dialog.getByTestId('share-link-ephemeral-locked-hint').textContent())?.includes(
        'Cannot be changed after the share link is created'
      )
    );

    await maybeScreenshot(page, 'share-link-modal-ephemeral-locked.png');

    // Updating another setting sends PATCH without ephemeral and keeps ephemeral locked ON
    const autoAcceptSwitch = dialog.getByRole('switch', { name: 'Auto-accept access' });
    await autoAcceptSwitch.click();
    await page.waitForFunction(() => true);
    assert.equal(patchPayloads.length, 1);
    assert.equal('ephemeral' in patchPayloads[0], false, 'PATCH payload must not include ephemeral');
    assert.equal(await ephemeralSwitch.getAttribute('aria-checked'), 'true');
    assert.equal(await ephemeralSwitch.isDisabled(), true);

    console.log('  [PASS] ShareLinkModal send single-item ephemeral + post-creation lock');
  } finally {
    await context.close();
  }
}

async function testSendBundleEphemeralPayload(browser, baseUrl) {
  console.log('Testing ShareLinkModal send bundle ephemeral creation payload...');
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();
    const postPayloads = [];

    await page.route('**/api/share-links**', async (route) => {
      const req = route.request();
      if (req.method() === 'GET') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ links: [] }),
        });
        return;
      }
      if (req.method() === 'POST') {
        const body = JSON.parse(req.postData() || '{}');
        postPayloads.push(body);
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(buildCreatedLinkRecord(body)),
        });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
    });

    await page.goto(`${baseUrl}/share-link-modal-ephemeral.html?scenario=send-bundle`, {
      waitUntil: 'domcontentloaded',
    });

    const dialog = page.getByRole('dialog', { name: 'Create Share Link' });
    await dialog.waitFor({ state: 'visible' });

    const ephemeralSwitch = dialog.getByRole('switch', { name: 'Burn after read' });
    await ephemeralSwitch.click();
    await dialog.getByRole('button', { name: 'Create Share Link' }).click();
    await dialog.getByTestId('share-link-ephemeral-locked-hint').waitFor({ state: 'visible' });

    assert.equal(postPayloads.length, 1);
    assert.equal(postPayloads[0].mode, 'send');
    assert.deepEqual(postPayloads[0].paths, ['secret-notes.pdf', 'budget.xlsx']);
    assert.equal(postPayloads[0].ephemeral, true);

    console.log('  [PASS] ShareLinkModal send bundle ephemeral payload');
  } finally {
    await context.close();
  }
}

async function testReceiveModeOmitsEphemeral(browser, baseUrl) {
  console.log('Testing ShareLinkModal receive mode hides ephemeral toggle and omits ephemeral from POST...');
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();
    const postPayloads = [];

    await page.route('**/api/share-links**', async (route) => {
      const req = route.request();
      if (req.method() === 'GET') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ links: [] }),
        });
        return;
      }
      if (req.method() === 'POST') {
        const body = JSON.parse(req.postData() || '{}');
        postPayloads.push(body);
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(buildCreatedLinkRecord(body)),
        });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
    });

    await page.goto(`${baseUrl}/share-link-modal-ephemeral.html?scenario=receive`, {
      waitUntil: 'domcontentloaded',
    });

    const dialog = page.getByRole('dialog', { name: 'Create Receive Link' });
    await dialog.waitFor({ state: 'visible' });

    // Ephemeral switch must not be rendered in receive mode
    assert.equal(await dialog.getByRole('switch', { name: 'Burn after read' }).count(), 0);
    assert.equal(await dialog.getByTestId('share-link-ephemeral-hint').count(), 0);
    assert.equal(await dialog.getByTestId('share-link-ephemeral-warning').count(), 0);

    // Creating a receive link must omit ephemeral from the payload
    await dialog.getByRole('button', { name: 'Create Share Link' }).click();
    await dialog.getByRole('button', { name: 'Revoke' }).waitFor({ state: 'visible' });

    assert.equal(postPayloads.length, 1);
    assert.equal(postPayloads[0].mode, 'receive');
    assert.equal('ephemeral' in postPayloads[0], false, 'Receive POST payload must omit ephemeral');

    console.log('  [PASS] ShareLinkModal receive mode hides toggle and omits ephemeral');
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
        name: 'airbridge-share-link-modal-ephemeral-harness',
        configureServer(devServer) {
          devServer.middlewares.use(async (req, res, next) => {
            if (req.url && req.url.split('?')[0] === '/share-link-modal-ephemeral.html') {
              const transformed = await devServer.transformIndexHtml(req.url, HARNESS_HTML);
              res.setHeader('Content-Type', 'text/html');
              res.end(transformed);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/@share-link-modal-ephemeral-harness') {
            return '\0share-link-modal-ephemeral-harness';
          }
          return null;
        },
        load(id) {
          if (id === '\0share-link-modal-ephemeral-harness') {
            return HARNESS_ENTRY;
          }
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
    await testSendSingleEphemeralAndPostCreationLock(browser, baseUrl);
    await testSendBundleEphemeralPayload(browser, baseUrl);
    await testReceiveModeOmitsEphemeral(browser, baseUrl);
  } finally {
    await browser.close();
    await server.close();
  }

  console.log('\nAll ShareLinkModal ephemeral tests passed.');
}

main().catch((err) => {
  console.error('ShareLinkModal ephemeral test failed:', err);
  process.exit(1);
});
