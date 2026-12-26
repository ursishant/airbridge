import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from 'playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '..');

const HARNESS_HTML = `<!doctype html>
<html lang="en" class="dark">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>OfficeLockModal Recovery Harness</title>
  </head>
  <body class="bg-[#0B0D12] text-white">
    <div id="root"></div>
    <script type="module" src="/@office-lock-recovery-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React, { useState, useCallback } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { loadLocaleCatalog } from '/src/i18n/locale.ts';
import { LiveAnnouncerProvider } from '/src/components/LiveAnnouncer.tsx';
import { OfficeLockModal } from '/src/components/OfficeLockModal.tsx';

function OfficeLockHarness() {
  const params = new URLSearchParams(window.location.search);
  const initialPending = params.get('pending') === '1';
  const initialConnected = params.get('connected') !== '0';

  const [isConnected] = useState(initialConnected);
  const [approvalResolution, setApprovalResolution] = useState(null);
  const [serverInfo, setServerInfo] = useState(() => ({
    officeSecurity: {
      enabled: true,
      requireApproval: true,
      isPendingApproval: initialPending,
    },
  }));
  const [submittedPins, setSubmittedPins] = useState([]);

  const handleVerifyPin = useCallback(async (pin) => {
    setSubmittedPins((prev) => [...prev, pin]);
    setServerInfo((prev) => ({
      ...prev,
      officeSecurity: {
        ...prev.officeSecurity,
        isPendingApproval: true,
      },
    }));
    return { success: true, pendingApproval: true };
  }, []);

  window.__officeLockHarness = {
    triggerDenied: () => {
      setServerInfo((prev) => ({
        ...prev,
        officeSecurity: {
          ...prev.officeSecurity,
          isPendingApproval: false,
        },
      }));
      setApprovalResolution('denied');
    },
    triggerExpired: () => {
      setServerInfo((prev) => ({
        ...prev,
        officeSecurity: {
          ...prev.officeSecurity,
          isPendingApproval: false,
        },
      }));
      setApprovalResolution('expired');
    },
  };

  return React.createElement(
    LazyMotion,
    { features: domAnimation, strict: true },
    React.createElement(
      LiveAnnouncerProvider,
      null,
      React.createElement(
        'main',
        { className: 'min-h-screen p-8' },
        React.createElement('div', { 'data-testid': 'submitted-pins', className: 'sr-only' }, submittedPins.join(',')),
        React.createElement(OfficeLockModal, {
          isOpen: true,
          isConnected,
          onVerifyPin: handleVerifyPin,
          showToast: () => {},
          serverInfo,
          approvalResolution,
          onClearApprovalResolution: () => setApprovalResolution(null),
        })
      )
    )
  );
}

loadLocaleCatalog('en').then(() => {
  createRoot(document.getElementById('root')).render(React.createElement(OfficeLockHarness));
});
`;

function createHarnessPlugin() {
  return {
    name: 'office-lock-recovery-harness',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url && req.url.startsWith('/__office_lock_harness')) {
          server
            .transformIndexHtml(req.url, HARNESS_HTML)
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
    resolveId(id) {
      if (id === '/@office-lock-recovery-harness') {
        return '\0office-lock-recovery-harness';
      }
      return null;
    },
    load(id) {
      if (id === '\0office-lock-recovery-harness') {
        return HARNESS_ENTRY;
      }
      return null;
    },
  };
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

  const defaultExec = chromium.executablePath();
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
    ? process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
    : fs.existsSync(defaultExec)
      ? undefined
      : fs.existsSync('/usr/bin/google-chrome')
        ? '/usr/bin/google-chrome'
        : undefined;
  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-gpu'],
    ...(executablePath ? { executablePath } : {}),
  });
  const captureScreenshots = process.env.CAPTURE_SCREENSHOTS === '1';

  try {
    // 1. Live WebSocket denial + cached PIN retry + live expiry + Enter PIN focus restoration
    {
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await context.newPage();
      await page.goto(`${baseUrl}/__office_lock_harness?connected=1`, { waitUntil: 'networkidle' });

      const pinInput = page.getByLabel('4-digit Office Room PIN');
      await pinInput.fill('4321');
      await page.getByRole('button', { name: 'Unlock Workspace' }).click();

      // Waiting state is displayed
      await page.getByRole('heading', { name: 'Waiting for Host Approval' }).waitFor({ state: 'visible' });

      // Simulate host denial arriving over active WebSocket
      await page.evaluate(() => window.__officeLockHarness.triggerDenied());

      await page.getByTestId('office-lock-recovery-denied').waitFor({ state: 'visible' });
      await page.getByRole('heading', { name: 'Access Denied by Host' }).waitFor({ state: 'visible' });

      // Screen reader assertive announcement fires
      await page.waitForFunction(
        () =>
          Array.from(document.querySelectorAll('[aria-live="assertive"]')).some((el) =>
            /Access denied by host/i.test(el.textContent || '')
          ),
        { timeout: 3000 }
      );

      if (captureScreenshots) {
        await page.screenshot({ path: '/tmp/office-lock-denied-dark.png' });
      }

      // Clicking "Request Approval Again" resubmits the cached PIN directly
      await page.getByRole('button', { name: 'Request Approval Again' }).click();
      await page.getByRole('heading', { name: 'Waiting for Host Approval' }).waitFor({ state: 'visible' });
      assert.equal(await page.getByTestId('submitted-pins').textContent(), '4321,4321');

      // Simulate 15-minute expiry arriving over active WebSocket
      await page.evaluate(() => window.__officeLockHarness.triggerExpired());

      await page.getByTestId('office-lock-recovery-expired').waitFor({ state: 'visible' });
      await page.getByRole('heading', { name: 'Approval Request Expired' }).waitFor({ state: 'visible' });

      await page.waitForFunction(
        () =>
          Array.from(document.querySelectorAll('[aria-live="assertive"]')).some((el) =>
            /Approval request expired/i.test(el.textContent || '')
          ),
        { timeout: 3000 }
      );

      if (captureScreenshots) {
        await page.screenshot({ path: '/tmp/office-lock-expired-dark.png' });
      }

      // Clicking "Enter PIN" resets recovery state, clears error, and focuses PIN input
      await page.getByRole('button', { name: 'Enter PIN' }).click();
      await pinInput.waitFor({ state: 'visible' });
      const isFocused = await pinInput.evaluate((el) => document.activeElement === el);
      assert.equal(isFocused, true, 'Enter PIN must focus the 4-digit PIN input');
      assert.equal(await page.locator('#office-pin-error').count(), 0);

      await context.close();
      console.log('PASS: OfficeLockModal live WS denial/expiry recovery, cached PIN retry, announcements, and Enter PIN focus');
    }

    // 2. Reloaded page (pending without cached PIN) -> Request Approval Again returns focus to PIN input with inline message
    {
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await context.newPage();
      await page.goto(`${baseUrl}/__office_lock_harness?connected=1&pending=1`, { waitUntil: 'networkidle' });

      await page.getByRole('heading', { name: 'Waiting for Host Approval' }).waitFor({ state: 'visible' });
      await page.evaluate(() => window.__officeLockHarness.triggerDenied());
      await page.getByTestId('office-lock-recovery-denied').waitFor({ state: 'visible' });

      await page.getByRole('button', { name: 'Request Approval Again' }).click();
      const pinInput = page.getByLabel('4-digit Office Room PIN');
      await pinInput.waitFor({ state: 'visible' });
      const isFocused = await pinInput.evaluate((el) => document.activeElement === el);
      assert.equal(isFocused, true, 'Request Approval Again without cached PIN must focus PIN input');
      const errText = await page.locator('#office-pin-error').textContent();
      assert.match(String(errText || ''), /Access denied by host/i);

      await context.close();
      console.log('PASS: OfficeLockModal reload fallback focuses PIN input with inline message');
    }

    // 3. Disconnected fallback polling exits waiting state and displays assertive expiry error with PIN input
    {
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await context.newPage();
      await page.route('**/api/office/approval-status', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            status: 'expired',
            approved: false,
            pending: false,
            denied: false,
            expired: true,
          }),
        });
      });

      await page.goto(`${baseUrl}/__office_lock_harness?connected=0&pending=1`, { waitUntil: 'networkidle' });
      await page.locator('#office-pin-error').waitFor({ state: 'visible', timeout: 5000 });
      const errText = await page.locator('#office-pin-error').textContent();
      assert.match(String(errText || ''), /Approval request expired/i);
      await page.getByLabel('4-digit Office Room PIN').waitFor({ state: 'visible' });

      await context.close();
      console.log('PASS: OfficeLockModal fallback polling exits waiting state with assertive expiry alert');
    }
  } finally {
    await browser.close();
    await viteServer.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
