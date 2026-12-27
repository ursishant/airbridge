import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createServer } from 'vite';
import { chromium } from 'playwright';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '..');

const HARNESS_HTML = `<!doctype html>
<html lang="en" class="dark">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Direct Drop Gating & Timeout Harness</title>
  </head>
  <body class="bg-[#0B0B0C] text-white">
    <div id="root"></div>
    <script type="module" src="/@direct-drop-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React, { useState, useCallback } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { RoomDirectoryCard } from '/src/components/RoomDirectoryCard.tsx';
import { DirectDropManager } from '/src/components/DirectDropManager.tsx';
import { setAutoAcceptPeer } from '/src/utils/directPrefs.ts';

function HarnessApp() {
  const params = new URLSearchParams(window.location.search);
  const directDropSupported = params.get('directDropSupported') === 'true';
  const inviteTimeoutMs = Number(params.get('inviteTimeoutMs') || '180');
  const [mountedManager, setMountedManager] = useState(true);
  window.__unmountManager = () => setMountedManager(false);
  const [pendingSend, setPendingSend] = useState(null);
  const [signals, setSignals] = useState([]);
  const [directClicks, setDirectClicks] = useState([]);
  const [toasts, setToasts] = useState([]);

  const sendDirectSignal = useCallback((targetId, signal) => {
    setSignals((prev) => [...prev, { targetId, signal }]);
    window.__sentSignals = [...(window.__sentSignals || []), { targetId, signal }];
    return true;
  }, []);

  const showToast = useCallback((msg, type) => {
    setToasts((prev) => [...prev, { msg, type }]);
  }, []);

  const handleDirectDrop = useCallback((deviceId, displayName) => {
    setDirectClicks((prev) => [...prev, { deviceId, displayName }]);
  }, []);

  const entries = [
    {
      deviceId: 'peer-pixel',
      roomAlias: null,
      isPinned: false,
      lastKnownName: 'Pixel 9 Pro',
      os: 'Android',
      lastSeenAt: Date.now(),
      isOnline: true,
      battery: { level: 88, charging: false },
    },
  ];

  const triggerSend = () => {
    const file = new File(['hello direct drop'], 'report.pdf', { type: 'application/pdf' });
    setPendingSend({
      peerId: 'peer-pixel',
      peerName: 'Pixel 9 Pro',
      files: [file],
      nonce: Date.now() + Math.random(),
    });
  };

  return React.createElement(
    LazyMotion,
    { features: domAnimation },
    React.createElement(
      'main',
      { className: 'min-h-screen p-8 max-w-2xl mx-auto space-y-6' },
      React.createElement(
        'div',
        { className: 'flex items-center gap-3' },
        React.createElement(
          'button',
          { type: 'button', 'data-testid': 'trigger-send', onClick: triggerSend, className: 'px-3 py-1.5 rounded-lg bg-blue-600 text-xs font-semibold' },
          'Trigger Direct Drop Send'
        ),
        React.createElement(
          'button',
          { type: 'button', 'data-testid': 'unmount-manager', onClick: () => setMountedManager(false), className: 'px-3 py-1.5 rounded-lg bg-zinc-700 text-xs font-semibold' },
          'Unmount Manager'
        ),
        React.createElement('span', { 'data-testid': 'signal-count' }, String(signals.length)),
        React.createElement('span', { 'data-testid': 'direct-click-count' }, String(directClicks.length)),
        React.createElement('span', { 'data-testid': 'toast-count' }, String(toasts.length))
      ),
      React.createElement(RoomDirectoryCard, {
        entries,
        isHost: false,
        myDeviceId: 'my-laptop',
        isConnected: true,
        onToggleTargetDevice: () => {},
        onMessagePeer: () => {},
        onSetPeerNickname: () => null,
        onDirectDrop: directDropSupported ? handleDirectDrop : undefined,
        showToast,
      }),
      mountedManager
        ? React.createElement(DirectDropManager, {
            myDeviceName: 'MacBook Pro',
            httpPort: 5050,
            inviteTimeoutMs,
            sendDirectSignal,
            pendingSend,
            onClearPendingSend: () => setPendingSend(null),
            showToast,
          })
        : null
    )
  );
}

const initialParams = new URLSearchParams(window.location.search);
if (initialParams.get('preTrust') === 'true') {
  setAutoAcceptPeer('peer-pixel', 'Pixel 9 Pro', true);
}

const root = createRoot(document.getElementById('root'));
root.render(React.createElement(HarnessApp));
`;

async function startHarnessServer() {
  const server = await createServer({
    root: frontendRoot,
    configFile: path.join(frontendRoot, 'vite.config.ts'),
    logLevel: 'silent',
    server: { host: '127.0.0.1', port: 0, strictPort: false },
    plugins: [
      {
        name: 'direct-drop-harness-plugin',
        configureServer(viteServer) {
          viteServer.middlewares.use(async (req, res, next) => {
            const reqPath = (req.url || '').split('?')[0];
            if (reqPath === '/direct-drop-harness') {
              const transformed = await viteServer.transformIndexHtml(req.url, HARNESS_HTML);
              res.statusCode = 200;
              res.setHeader('Content-Type', 'text/html; charset=utf-8');
              res.end(transformed);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/@direct-drop-harness') return '\0direct-drop-harness';
          return null;
        },
        load(id) {
          if (id === '\0direct-drop-harness') return HARNESS_ENTRY;
          return null;
        },
      },
    ],
  });
  await server.listen();
  const addr = server.httpServer.address();
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

async function launchBrowser() {
  try {
    return await chromium.launch({ headless: true });
  } catch (err) {
    const systemChrome = '/usr/bin/google-chrome';
    if (fs.existsSync(systemChrome)) {
      return await chromium.launch({
        headless: true,
        executablePath: systemChrome,
        args: ['--no-sandbox'],
      });
    }
    throw err;
  }
}

async function run() {
  const captureScreenshots = process.env.CAPTURE_SCREENSHOTS === '1';
  const { server, baseUrl } = await startHarnessServer();
  const browser = await launchBrowser();

  try {
    // 1. Node.js server (directDropSupported=false) with pre-existing trusted peer in localStorage:
    // Both Zap Direct Drop button and Auto-accept Direct Drops menu item must stay hidden.
    {
      const context = await browser.newContext({ viewport: { width: 960, height: 640 } });
      const page = await context.newPage();
      const pageErrors = [];
      page.on('pageerror', (err) => pageErrors.push(err));

      await page.goto(`${baseUrl}/direct-drop-harness?directDropSupported=false&preTrust=true`, {
        waitUntil: 'networkidle',
      });
      await page.getByText('Pixel 9 Pro').waitFor({ state: 'visible' });

      const directDropBtn = page.getByRole('button', { name: /Send directly to Pixel 9 Pro/i });
      assert.equal(await directDropBtn.count(), 0, 'Zap Direct Drop button must be hidden when directDropSupported is false');
      assert.equal(
        await page.locator('[title="Direct Drops from this device are auto-accepted"]').count(),
        0,
        'Auto-accept badge must be hidden when directDropSupported is false'
      );

      await page.getByRole('button', { name: /More options for Pixel 9 Pro/i }).click();
      await page.getByRole('menuitem', { name: /Edit personal nickname/i }).waitFor({ state: 'visible' });
      const autoAcceptItem = page.getByRole('menuitemcheckbox', { name: /Auto-accept Direct Drops/i });
      assert.equal(
        await autoAcceptItem.count(),
        0,
        'Auto-accept Direct Drops menu item must be hidden when directDropSupported is false even if peer is trusted'
      );

      if (captureScreenshots) {
        await page.screenshot({ path: '/tmp/direct-drop-gated-hidden.png', fullPage: false });
      }
      assert.deepEqual(pageErrors, []);
      await context.close();
    }

    // 2. Go server (directDropSupported=true):
    // Both Zap Direct Drop button and Auto-accept Direct Drops menu item must be visible and interactive.
    {
      const context = await browser.newContext({ viewport: { width: 960, height: 640 } });
      const page = await context.newPage();
      const pageErrors = [];
      page.on('pageerror', (err) => pageErrors.push(err));

      await page.goto(`${baseUrl}/direct-drop-harness?directDropSupported=true&preTrust=true`, {
        waitUntil: 'networkidle',
      });
      await page.getByText('Pixel 9 Pro').waitFor({ state: 'visible' });

      const directDropBtn = page.getByRole('button', { name: /Send directly to Pixel 9 Pro/i });
      assert.equal(await directDropBtn.count(), 1, 'Zap Direct Drop button must be visible when directDropSupported is true');
      await directDropBtn.click();
      assert.equal(await page.getByTestId('direct-click-count').textContent(), '1');

      await page.getByRole('button', { name: /More options for Pixel 9 Pro/i }).click();
      const autoAcceptItem = page.getByRole('menuitemcheckbox', { name: /Auto-accept Direct Drops/i });
      await autoAcceptItem.waitFor({ state: 'visible' });
      assert.equal(await autoAcceptItem.getAttribute('aria-checked'), 'true');

      if (captureScreenshots) {
        await page.screenshot({ path: '/tmp/direct-drop-supported-visible.png', fullPage: false });
      }
      assert.deepEqual(pageErrors, []);
      await context.close();
    }

    // 3. DirectDropManager invite timeout, Retry, and direct_signal_error unsupported handling.
    {
      const context = await browser.newContext({ viewport: { width: 960, height: 640 } });
      const page = await context.newPage();
      const pageErrors = [];
      page.on('pageerror', (err) => pageErrors.push(err));

      await page.goto(`${baseUrl}/direct-drop-harness?directDropSupported=true&inviteTimeoutMs=400`, {
        waitUntil: 'networkidle',
      });

      await page.getByTestId('trigger-send').click();
      const dialog = page.getByRole('dialog');
      await dialog.waitFor({ state: 'visible' });
      await page.getByText('Connecting...').waitFor({ state: 'visible' });

      // Wait for invite timeout to transition modal to error state with Close and Retry.
      await page.getByText(/Pixel 9 Pro did not respond in time/i).waitFor({ state: 'visible', timeout: 2000 });
      await page.getByRole('button', { name: 'Retry' }).waitFor({ state: 'visible' });
      await dialog.locator('button', { hasText: 'Close' }).waitFor({ state: 'visible' });

      if (captureScreenshots) {
        await page.screenshot({ path: '/tmp/direct-drop-invite-timeout.png', fullPage: false });
      }

      // Click Retry -> dispatches a second invite and returns to Connecting...
      await page.getByRole('button', { name: 'Retry' }).click();
      await page.getByText('Connecting...').waitFor({ state: 'visible' });
      assert.equal(await page.getByTestId('signal-count').textContent(), '2');

      // Simulate server returning direct_signal_error with reason: 'unsupported'
      await page.evaluate(() => {
        window.dispatchEvent(
          new CustomEvent('airbridge_direct_event', {
            detail: { type: 'direct_signal_error', targetId: 'peer-pixel', reason: 'unsupported' },
          })
        );
      });
      await page.getByText(/Direct Drop is not supported by this server/i).waitFor({ state: 'visible' });
      assert.equal(await page.getByRole('button', { name: 'Retry' }).count(), 0, 'Retry should not be shown for unsupported server error');
      await page.getByRole('button', { name: 'Done' }).waitFor({ state: 'visible' });

      if (captureScreenshots) {
        await page.screenshot({ path: '/tmp/direct-drop-unsupported-error.png', fullPage: false });
      }

      // Close modal
      await page.getByRole('button', { name: 'Done' }).click();
      await dialog.waitFor({ state: 'hidden' });

      // Verify decline clears invite timer (does not overwrite declined message after timeout)
      await page.getByTestId('trigger-send').click();
      await page.getByText('Connecting...').waitFor({ state: 'visible' });
      const lastSessionId = await page.evaluate(() => {
        const list = window.__sentSignals || [];
        return list[list.length - 1]?.signal?.sessionId || '';
      });
      await page.evaluate((sessionId) => {
        window.dispatchEvent(
          new CustomEvent('airbridge_direct_event', {
            detail: {
              type: 'direct_signal',
              fromId: 'peer-pixel',
              fromName: 'Pixel 9 Pro',
              signal: { kind: 'decline', sessionId },
            },
          })
        );
      }, lastSessionId);
      await page.getByText('Pixel 9 Pro declined').waitFor({ state: 'visible' });
      await page.waitForTimeout(500);
      await page.getByText('Pixel 9 Pro declined').waitFor({ state: 'visible' });
      await page.getByRole('button', { name: 'Done' }).click();
      await dialog.waitFor({ state: 'hidden' });

      // Verify Cancel clears invite timer
      await page.getByTestId('trigger-send').click();
      await page.getByText('Connecting...').waitFor({ state: 'visible' });
      await page.getByRole('button', { name: 'Cancel' }).click();
      await dialog.waitFor({ state: 'hidden' });
      await page.waitForTimeout(500);
      assert.equal(await dialog.count(), 0);

      // Verify unmount clears invite timer cleanly without page errors
      await page.getByTestId('trigger-send').click();
      await page.getByText('Connecting...').waitFor({ state: 'visible' });
      await page.evaluate(() => window.__unmountManager());
      await dialog.waitFor({ state: 'hidden' });
      await page.waitForTimeout(500);

      assert.deepEqual(pageErrors, []);
      await context.close();
    }

    console.log('PASS: Direct Drop capability gating, invite timeout, and unsupported error tests passed.');
  } finally {
    await browser.close();
    await server.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
