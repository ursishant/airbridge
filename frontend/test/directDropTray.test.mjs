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
    <title>DirectDropManager Tray Harness</title>
  </head>
  <body class="bg-[#0B0B0C] text-white">
    <div id="root"></div>
    <script type="module" src="/@direct-drop-tray-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React, { useCallback, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import '/src/index.css';
import { loadLocaleCatalog } from '/src/i18n/locale.ts';
import { LiveAnnouncerProvider } from '/src/components/LiveAnnouncer.tsx';
import { DirectDropManager } from '/src/components/DirectDropManager.tsx';

function DirectDropTrayHarness() {
  const [mounted, setMounted] = useState(true);
  const [pendingSend, setPendingSend] = useState(null);
  const [signals, setSignals] = useState([]);
  const [toasts, setToasts] = useState([]);
  const [declines, setDeclines] = useState([]);
  const [revokedUrls, setRevokedUrls] = useState([]);

  useEffect(() => {
    const origFetch = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
      if (url.includes('/api/direct-pipe/') && url.endsWith('/decline')) {
        setDeclines((prev) => [...prev, url]);
        return new Response(JSON.stringify({ success: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/api/direct-pipe/offer')) {
        const body = init && init.body ? JSON.parse(String(init.body)) : {};
        const pipeId = 'dp_mock_' + Math.random().toString(36).slice(2, 8);
        return new Response(
          JSON.stringify({
            success: true,
            offer: {
              pipeId,
              senderId: 'me',
              senderName: body.senderName || 'Test Device',
              targetId: body.targetId,
              filename: body.filename,
              size: body.size,
              contentType: body.contentType,
              expiresAt: Date.now() + 300000,
              batchId: body.batchId,
              batchIndex: body.batchIndex,
              batchTotal: body.batchTotal,
            },
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return origFetch(input, init);
    };

    const origRevoke = URL.revokeObjectURL.bind(URL);
    URL.revokeObjectURL = (url) => {
      setRevokedUrls((prev) => [...prev, String(url)]);
      return origRevoke(url);
    };

    window.__directDropHarness = {
      dispatchEvent: (detail) => {
        window.dispatchEvent(new CustomEvent('airbridge_direct_event', { detail }));
      },
      queueSend: (peerId, peerName, fileSpecs) => {
        const files = fileSpecs.map((spec) => {
          const content = new Uint8Array(Math.min(spec.size, 64));
          const file = new File([content], spec.name, { type: spec.type || 'application/octet-stream' });
          if (spec.size !== content.byteLength) {
            Object.defineProperty(file, 'size', { value: spec.size });
          }
          return file;
        });
        setPendingSend({ peerId, peerName, files, nonce: Date.now() + Math.random() });
      },
      unmount: () => setMounted(false),
      setTheme: (theme) => {
        document.documentElement.classList.toggle('dark', theme === 'dark');
        document.body.className = theme === 'dark' ? 'bg-[#0B0B0C] text-white' : 'bg-[#F8FAFC] text-[#111827]';
      },
    };

    return () => {
      window.fetch = origFetch;
      URL.revokeObjectURL = origRevoke;
    };
  }, []);

  const sendDirectSignal = useCallback((targetId, signal) => {
    setSignals((prev) => [...prev, { targetId, signal }]);
    return true;
  }, []);

  const handleClearPendingSend = useCallback(() => {
    setPendingSend(null);
  }, []);

  const showToast = useCallback((msg, type) => {
    setToasts((prev) => [...prev, { msg, type }]);
  }, []);

  return React.createElement(
    LiveAnnouncerProvider,
    null,
    React.createElement(
      'main',
      { className: 'min-h-screen p-8 space-y-4' },
      React.createElement('h1', { className: 'text-xl font-bold' }, 'AirBridge Room Dashboard'),
      React.createElement(
        'button',
        {
          type: 'button',
          'data-testid': 'background-dashboard-btn',
          className: 'px-3 py-1.5 rounded-lg border text-sm',
        },
        'Background Dashboard Action'
      ),
      React.createElement('pre', { 'data-testid': 'signals-json', className: 'hidden' }, JSON.stringify(signals)),
      React.createElement('pre', { 'data-testid': 'declines-json', className: 'hidden' }, JSON.stringify(declines)),
      React.createElement('pre', { 'data-testid': 'revoked-json', className: 'hidden' }, JSON.stringify(revokedUrls)),
      React.createElement('pre', { 'data-testid': 'toasts-json', className: 'hidden' }, JSON.stringify(toasts)),
      mounted
        ? React.createElement(DirectDropManager, {
            myDeviceName: 'Studio Mac',
            sendDirectSignal,
            pendingSend,
            onClearPendingSend: handleClearPendingSend,
            showToast,
          })
        : null
    )
  );
}

loadLocaleCatalog('en').then(() => {
  createRoot(document.getElementById('root')).render(React.createElement(DirectDropTrayHarness));
});
`;

function createHarnessPlugin() {
  return {
    name: 'direct-drop-tray-harness',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        if (req.url && req.url.startsWith('/__direct_drop_harness')) {
          const transformed = await server.transformIndexHtml(req.url, HARNESS_HTML);
          res.statusCode = 200;
          res.setHeader('Content-Type', 'text/html');
          res.end(transformed);
          return;
        }
        next();
      });
    },
    resolveId(id) {
      if (id === '/@direct-drop-tray-harness') return id;
      return null;
    },
    load(id) {
      if (id === '/@direct-drop-tray-harness') return HARNESS_ENTRY;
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
    ...(executablePath ? { executablePath, args: ['--no-sandbox', '--disable-gpu'] } : {}),
  });
  const captureScreenshots = process.env.CAPTURE_SCREENSHOTS === '1';

  try {
    // 1. Concurrent incoming invites from two peers + isolated decline + non-blocking dashboard
    {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      await page.goto(`${baseUrl}/__direct_drop_harness`, { waitUntil: 'networkidle' });

      await page.evaluate(() => {
        window.__directDropHarness.dispatchEvent({
          type: 'direct_signal',
          fromId: 'peer-a',
          fromName: 'Alice MacBook',
          signal: {
            kind: 'invite',
            sessionId: 'sess-alice-1',
            name: 'design-spec.pdf',
            size: 2048576,
            mime: 'application/pdf',
          },
        });
        window.__directDropHarness.dispatchEvent({
          type: 'direct_pipe_offer',
          downloadToken: 'tok-bob-1',
          offer: {
            pipeId: 'dp_bob_1',
            senderId: 'peer-b',
            senderName: 'Bob iPhone',
            targetId: 'me',
            filename: 'vacation-video.mp4',
            size: 52428800,
            contentType: 'video/mp4',
            expiresAt: Date.now() + 300000,
          },
        });
      });

      const tray = page.getByTestId('direct-drop-tray');
      await tray.waitFor({ state: 'visible' });
      assert.equal(
        await tray.getAttribute('aria-label'),
        'Direct Drop',
        'Direct Drop tray must have a distinct ARIA label from the Vault Transfer Queue tray'
      );

      // Verify non-overlapping positioning on mobile (< md: anchored near top, clear of bottom TransferTray)
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(50);
      const mobileBox = await tray.boundingBox();
      assert.ok(mobileBox, 'Direct Drop tray should have a bounding box on mobile');
      assert.ok(
        mobileBox.y >= 60 && mobileBox.y + mobileBox.height < 844 - 140,
        `Expected mobile Direct Drop tray to stay in upper viewport clear of bottom TransferTray, got ${JSON.stringify(mobileBox)}`
      );

      // Verify non-overlapping positioning on tablet (md 768px: stays within start half, clear of end-docked 25.5rem TransferTray)
      await page.setViewportSize({ width: 768, height: 800 });
      await page.waitForTimeout(50);
      const tabletBox = await tray.boundingBox();
      assert.ok(tabletBox, 'Direct Drop tray should have a bounding box on tablet');
      assert.ok(
        tabletBox.x + tabletBox.width <= 768 - 16 - 408,
        `Expected tablet Direct Drop tray to stay clear of end-docked 25.5rem TransferTray, got ${JSON.stringify(tabletBox)}`
      );

      await page.setViewportSize({ width: 1280, height: 800 });
      await page.waitForTimeout(50);

      const aliceCard = page.getByTestId('direct-drop-card-session:sess-alice-1');
      const bobCard = page.getByTestId('direct-drop-card-session:dp_bob_1');
      await aliceCard.waitFor({ state: 'visible' });
      await bobCard.waitFor({ state: 'visible' });

      // Main dashboard button remains clickable (non-blocking tray)
      await page.getByTestId('background-dashboard-btn').click();

      // Persistent Save anchor exists on Bob's Live Relay card
      const bobSave = page.getByTestId('direct-drop-save-dp_bob_1');
      const bobHref = await bobSave.getAttribute('href');
      assert.ok(
        bobHref && bobHref.endsWith('/api/direct-pipe/dp_bob_1/download?tok=tok-bob-1'),
        `Expected Live Relay download URL, got ${bobHref}`
      );
      assert.equal(await bobSave.getAttribute('download'), 'vacation-video.mp4');

      // Decline Bob's card -> only Bob is declined and removed; Alice stays intact
      await bobCard.getByRole('button', { name: 'Decline', exact: true }).click();
      await bobCard.waitFor({ state: 'detached' });
      await aliceCard.waitFor({ state: 'visible' });

      const declines = JSON.parse(await page.getByTestId('declines-json').textContent());
      assert.equal(declines.length, 1);
      assert.match(declines[0], /\/api\/direct-pipe\/dp_bob_1\/decline$/);

      await page.close();
      console.log('PASS: simultaneous incoming sessions are isolated and non-blocking');
    }

    // 2. Auto-accepted Live Relay 2s stall prompt -> Click Save highlight -> cleared by direct_pipe_progress
    {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      await page.goto(`${baseUrl}/__direct_drop_harness`, { waitUntil: 'networkidle' });

      // Prevent actual navigation on programmatic <a>.click() in headless test
      await page.route('**/api/direct-pipe/*/download*', (route) => route.abort());

      // Trust peer-c in localStorage so the offer auto-accepts
      await page.evaluate(() => {
        window.localStorage.setItem(
          'airbridge_direct_auto_accept_v1',
          JSON.stringify([{ id: 'peer-c', label: 'Carol iPad', addedAt: Date.now() }])
        );
        window.__directDropHarness.dispatchEvent({
          type: 'direct_pipe_offer',
          downloadToken: 'tok-carol-1',
          offer: {
            pipeId: 'dp_carol_1',
            senderId: 'peer-c',
            senderName: 'Carol iPad',
            targetId: 'me',
            filename: 'batch-photo-2.jpg',
            size: 4194304,
            contentType: 'image/jpeg',
            expiresAt: Date.now() + 300000,
            batchId: 'batch-carol',
            batchIndex: 2,
            batchTotal: 5,
          },
        });
      });

      const saveLink = page.getByTestId('direct-drop-save-dp_carol_1');
      await saveLink.waitFor({ state: 'visible' });
      assert.equal((await saveLink.textContent()).trim(), 'Save');

      // Wait for 2s stall timer to fire with 0 progress
      await page.getByTestId('direct-drop-stall-hint-dp_carol_1').waitFor({ state: 'visible', timeout: 4000 });
      assert.equal((await saveLink.textContent()).trim(), 'Click Save');

      if (captureScreenshots) {
        await page.screenshot({ path: '/tmp/direct-drop-tray-click-save.png' });
      }

      // Once direct_pipe_progress arrives, the stall prompt clears and progress updates
      await page.evaluate(() => {
        window.__directDropHarness.dispatchEvent({
          type: 'direct_pipe_progress',
          pipeId: 'dp_carol_1',
          transferred: 2097152,
          total: 4194304,
          speedBps: 10485760,
          etaSecs: 0.2,
        });
      });
      await page.getByTestId('direct-drop-stall-hint-dp_carol_1').waitFor({ state: 'detached' });
      assert.equal((await saveLink.textContent()).trim(), 'Save');

      await page.close();
      console.log('PASS: auto-accepted Live Relay highlights Click Save after 2s stall and clears on progress');
    }

    // 3. Concurrent outbound pendingSend batches + concurrency cap (2 active, 3rd queued) + screenshots
    {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      await page.goto(`${baseUrl}/__direct_drop_harness`, { waitUntil: 'networkidle' });

      await page.evaluate(() => {
        window.__directDropHarness.queueSend('peer-1', 'Dev Laptop', [
          { name: 'report-1.pdf', size: 1500000, type: 'application/pdf' },
          { name: 'report-2.pdf', size: 2500000, type: 'application/pdf' },
        ]);
      });
      await page.waitForTimeout(50);
      await page.evaluate(() => {
        window.__directDropHarness.queueSend('peer-2', 'Pixel 9 Pro', [
          { name: 'demo.mov', size: 42000000, type: 'video/quicktime' },
        ]);
      });
      await page.waitForTimeout(50);
      await page.evaluate(() => {
        window.__directDropHarness.queueSend('peer-3', 'iPad Air', [
          { name: 'slides.key', size: 8000000, type: 'application/octet-stream' },
        ]);
      });
      await page.waitForTimeout(100);

      const outboundCards = page.locator('[data-card-kind="outbound"]');
      assert.equal(await outboundCards.count(), 3, 'All 3 outbound batches should be listed without overwriting');
      assert.equal(
        await page.locator('[data-card-kind="outbound"][data-card-status="active"]').count(),
        2,
        'At most 2 outbound batches should be active concurrently'
      );
      assert.equal(
        await page.locator('[data-card-kind="outbound"][data-card-status="queued"]').count(),
        1,
        '3rd outbound batch should remain queued'
      );

      // Verify multi-file batch shows 0/2 files and Cancel (not Dismiss)
      const firstBatch = outboundCards.nth(0);
      const firstBatchText = await firstBatch.textContent();
      assert.match(firstBatchText, /0\/2 files/);
      assert.match(firstBatchText, /Cancel/);
      assert.doesNotMatch(firstBatchText, /Dismiss/);

      // Also add an incoming stalled Live Relay card for rich screenshot verification
      if (captureScreenshots) {
        await page.route('**/api/direct-pipe/*/download*', (route) => route.abort());
        await page.evaluate(() => {
          window.localStorage.setItem(
            'airbridge_direct_auto_accept_v1',
            JSON.stringify([{ id: 'peer-c', label: 'Carol iPad', addedAt: Date.now() }])
          );
          window.__directDropHarness.dispatchEvent({
            type: 'direct_pipe_offer',
            downloadToken: 'tok-ss-1',
            offer: {
              pipeId: 'dp_ss_1',
              senderId: 'peer-c',
              senderName: 'Carol iPad',
              targetId: 'me',
              filename: 'keynote-assets.zip',
              size: 18874368,
              contentType: 'application/zip',
              expiresAt: Date.now() + 300000,
              batchId: 'batch-ss',
              batchIndex: 1,
              batchTotal: 3,
            },
          });
        });
        await page.getByTestId('direct-drop-stall-hint-dp_ss_1').waitFor({ state: 'visible', timeout: 4000 });
        await page.screenshot({ path: '/tmp/direct-drop-tray-dark.png' });

        await page.evaluate(() => window.__directDropHarness.setTheme('light'));
        await page.waitForTimeout(100);
        await page.screenshot({ path: '/tmp/direct-drop-tray-light.png' });

        await page.setViewportSize({ width: 390, height: 844 });
        await page.waitForTimeout(100);
        await page.screenshot({ path: '/tmp/direct-drop-tray-mobile.png' });
      }

      // Cancel the first active batch -> queued 3rd batch automatically starts
      await firstBatch.getByRole('button', { name: 'Cancel', exact: true }).click();
      await page.waitForTimeout(100);
      assert.equal(
        await page.locator('[data-card-kind="outbound"][data-card-status="active"]').count(),
        2,
        'Queued batch should start automatically when an active slot frees up'
      );

      await page.close();
      console.log('PASS: concurrent outbound pendingSend batches queue and respect concurrency cap');
    }

    // 4. Completed P2P Blob URL retained on Save anchor until dismissal, then revoked
    {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      await page.addInitScript(() => {
        // Lightweight in-page Mock RTCPeerConnection for deterministic P2P EOF testing
        class MockDataChannel extends EventTarget {
          constructor() {
            super();
            this.binaryType = 'arraybuffer';
            this.readyState = 'open';
          }
          close() {
            this.readyState = 'closed';
          }
        }
        class MockRTCPeerConnection {
          constructor() {
            window.__lastMockReceiverPc = this;
          }
          async setRemoteDescription() {}
          async createAnswer() {
            return { type: 'answer', sdp: 'mock-answer' };
          }
          async setLocalDescription() {}
          async addIceCandidate() {}
          close() {}
        }
        window.__MockDataChannel = MockDataChannel;
        window.RTCPeerConnection = MockRTCPeerConnection;
      });

      await page.goto(`${baseUrl}/__direct_drop_harness`, { waitUntil: 'networkidle' });

      await page.evaluate(() => {
        window.localStorage.setItem(
          'airbridge_direct_auto_accept_v1',
          JSON.stringify([{ id: 'peer-p2p', label: 'Sam Linux', addedAt: Date.now() }])
        );
        window.__directDropHarness.dispatchEvent({
          type: 'direct_signal',
          fromId: 'peer-p2p',
          fromName: 'Sam Linux',
          signal: {
            kind: 'invite',
            sessionId: 'sess-p2p-1',
            name: 'notes.txt',
            size: 11,
            mime: 'text/plain',
          },
        });
        window.__directDropHarness.dispatchEvent({
          type: 'direct_signal',
          fromId: 'peer-p2p',
          fromName: 'Sam Linux',
          signal: {
            kind: 'rtc_offer',
            sessionId: 'sess-p2p-1',
            sdp: { type: 'offer', sdp: 'mock-offer' },
          },
        });
      });

      await page.waitForTimeout(100);
      await page.evaluate(() => {
        const pc = window.__lastMockReceiverPc;
        const dc = new window.__MockDataChannel();
        pc.ondatachannel({ channel: dc });
        dc.onopen();
        dc.onmessage({
          data: JSON.stringify({ kind: 'meta', name: 'notes.txt', size: 11, mime: 'text/plain' }),
        });
        const bytes = new TextEncoder().encode('hello world').buffer;
        dc.onmessage({ data: bytes });
        dc.onmessage({ data: JSON.stringify({ kind: 'eof' }) });
      });

      const p2pSave = page.getByTestId('direct-drop-save-sess-p2p-1');
      await p2pSave.waitFor({ state: 'visible' });
      const blobHref = await p2pSave.getAttribute('href');
      assert.ok(blobHref && blobHref.startsWith('blob:'), `Expected blob: href, got ${blobHref}`);
      assert.equal(await p2pSave.getAttribute('download'), 'notes.txt');

      // Blob URL must NOT be revoked before dismissal
      let revoked = JSON.parse(await page.getByTestId('revoked-json').textContent());
      assert.equal(revoked.includes(blobHref), false, 'Blob URL must stay valid until card dismissal');

      // Dismiss card -> Blob URL is revoked
      const card = page.getByTestId('direct-drop-card-session:sess-p2p-1');
      await card.getByRole('button', { name: 'Dismiss', exact: true }).click();
      await card.waitFor({ state: 'detached' });

      revoked = JSON.parse(await page.getByTestId('revoked-json').textContent());
      assert.equal(revoked.includes(blobHref), true, 'Blob URL must be revoked when card is dismissed');

      await page.close();
      console.log('PASS: completed P2P Blob URL persists on Save button and revokes on dismissal');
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
