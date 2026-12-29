import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from 'playwright';
import AxeBuilder from '@axe-core/playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '..');
const SCREENSHOT_DIR = process.env.DIRECT_DROP_FANOUT_SCREENSHOT_DIR || '';

const HARNESS_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>AirBridge Multi-Recipient Direct Drop Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@direct-drop-fanout-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { loadLocaleCatalog } from '/src/i18n/locale.ts';
import { AirDropRadar } from '/src/components/AirDropRadar.tsx';
import { DirectDropManager } from '/src/components/DirectDropManager.tsx';

window.__sentSignals = [];
window.__vaultFallbacks = [];
window.__pipeRequests = [];
window.__dispatchDirectEvent = (detail) => {
  window.dispatchEvent(new CustomEvent('airbridge_direct_event', { detail }));
};

const DEVICES = [
  { id: 'me-1', name: 'Studio Mac', deviceType: 'desktop', os: 'macOS', ip: '192.168.1.10', connectedAt: Date.now() },
  { id: 'peer-1', name: 'iPad Pro', deviceType: 'tablet', os: 'iPadOS', ip: '192.168.1.11', connectedAt: Date.now() },
  { id: 'peer-2', name: 'Pixel 9', deviceType: 'mobile', os: 'Android', ip: '192.168.1.12', connectedAt: Date.now() },
  { id: 'peer-3', name: 'ThinkPad X1', deviceType: 'desktop', os: 'Linux', ip: '192.168.1.13', connectedAt: Date.now() },
];

function FanoutHarness() {
  const [selectedTargetIds, setSelectedTargetIds] = useState([]);
  const [deliveryMode, setDeliveryMode] = useState('vault');
  const [composerRequest, setComposerRequest] = useState(null);

  window.__openMultiComposer = (recipients, specs) => {
    const items = specs.map((s) => ({
      file: new File([new Uint8Array(s.size)], s.name, { type: s.mime || 'application/octet-stream' }),
      relativePath: s.relativePath || s.name,
    }));
    setComposerRequest({
      peerId: recipients[0]?.peerId,
      peerName: recipients[0]?.peerName,
      recipients,
      items,
      nonce: Date.now() + Math.random(),
    });
  };

  const handleUploadFiles = (files) => {
    const list = Array.from(files).map((f) => ({ file: f, relativePath: f.name }));
    if (deliveryMode === 'direct' && selectedTargetIds.length > 0) {
      const recipients = selectedTargetIds
        .map((id) => DEVICES.find((d) => d.id === id))
        .filter(Boolean)
        .map((d) => ({ peerId: d.id, peerName: d.name }));
      if (recipients.length > 0) {
        setComposerRequest({
          peerId: recipients[0].peerId,
          peerName: recipients[0].peerName,
          recipients,
          items: list,
          nonce: Date.now() + Math.random(),
        });
        return;
      }
    }
    window.__vaultFallbacks.push({
      targetPeerIds: [...selectedTargetIds],
      names: list.map((i) => i.relativePath),
    });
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
        React.createElement('h1', { className: 'sr-only' }, 'Multi-Recipient Direct Drop Harness'),
        React.createElement(AirDropRadar, {
          devices: DEVICES,
          roomDirectory: [],
          myDeviceId: 'me-1',
          serverInfo: {
            host: '192.168.1.10',
            port: 3000,
            ips: ['192.168.1.10'],
            url: 'http://192.168.1.10:3000',
            roomId: 'main',
            directDropSupported: true,
          },
          selectedTargetIds,
          onToggleTarget: (id) =>
            setSelectedTargetIds((prev) =>
              prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
            ),
          onClearTargets: () => setSelectedTargetIds([]),
          onSelectAllTargets: () => setSelectedTargetIds(['peer-1', 'peer-2', 'peer-3']),
          onUploadFiles: handleUploadFiles,
          deliveryMode,
          onToggleDeliveryMode: () =>
            setDeliveryMode((prev) => (prev === 'direct' ? 'vault' : 'direct')),
          onDirectDropPick: (peerId, peerName) =>
            setComposerRequest({
              peerId,
              peerName,
              recipients: [{ peerId, peerName }],
              items: [],
              nonce: Date.now() + Math.random(),
            }),
        }),
        React.createElement(DirectDropManager, {
          myDeviceName: 'Studio Mac',
          sendDirectSignal: (targetId, signal) => {
            window.__sentSignals.push({ targetId, signal });
            return true;
          },
          composerRequest,
          onClearComposerRequest: () => setComposerRequest(null),
          onFallbackToVault: (items, targetPeerIds) => {
            window.__vaultFallbacks.push({
              targetPeerIds,
              names: items.map((i) => i.relativePath),
            });
          },
          showToast: () => {},
        })
      )
    )
  );
}

loadLocaleCatalog('en').then(() => {
  createRoot(document.getElementById('root')).render(React.createElement(FanoutHarness));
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
        name: 'direct-drop-fanout-harness',
        resolveId(id) {
          if (id === '/@direct-drop-fanout-harness') return '\0direct-drop-fanout-harness';
          return null;
        },
        load(id) {
          if (id === '\0direct-drop-fanout-harness') return HARNESS_ENTRY;
          return null;
        },
        configureServer(viteServer) {
          viteServer.middlewares.use(async (req, res, next) => {
            if (req.url?.startsWith('/direct-drop-fanout.html')) {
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

async function run() {
  const { server, baseUrl } = await startServer();
  const executablePath = resolveChromiumExecutable();
  const browser = await chromium.launch({
    headless: true,
    executablePath,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });

  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    const page = await context.newPage();

    let pipeCounter = 0;
    await page.route(/\/api\/direct-pipe/, async (route) => {
      const url = route.request().url();
      const method = route.request().method();
      if (url.includes('/decline')) {
        await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
        return;
      }
      if (url.includes('/offer') && method === 'POST') {
        pipeCounter += 1;
        const pipeId = `pipe-${pipeCounter}`;
        await page.evaluate(
          ({ pipeId }) => {
            window.__pipeRequests.push({ pipeId, stage: 'offer' });
          },
          { pipeId }
        );
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ offer: { pipeId }, uploadToken: `tok-${pipeId}`, ok: true }),
        });
        return;
      }
      if (url.includes('/upload')) {
        const match = url.match(/\/api\/direct-pipe\/([^/?]+)/);
        const pipeId = match ? match[1] : `pipe-${pipeCounter}`;
        setTimeout(() => {
          void page.evaluate(
            ({ pipeId }) => {
              window.__dispatchDirectEvent({
                type: 'direct_pipe_done',
                pipeId,
                transferred: 2048,
                total: 2048,
                speedBps: 524288,
              });
            },
            { pipeId }
          );
        }, 40);
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, pipeId }),
        });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
    });

    await page.goto(`${baseUrl}/direct-drop-fanout.html`, { waitUntil: 'networkidle' });

    // 1. Toggle Direct Drop mode in AirDropRadar and verify button state
    const modeToggle = page.getByTestId('radar-delivery-mode-toggle');
    await modeToggle.waitFor({ state: 'visible' });
    assert.equal(await modeToggle.getAttribute('aria-pressed'), 'false');
    await modeToggle.click();
    assert.equal(await modeToggle.getAttribute('aria-pressed'), 'true');
    await maybeScreenshot(page, 'multi-recipient-radar-toggle.png');

    // 2. Open multi-recipient composer for 3 peers, remove 1, then test Vault fallback passes remaining 2
    await page.evaluate(() => {
      window.__openMultiComposer(
        [
          { peerId: 'peer-1', peerName: 'iPad Pro' },
          { peerId: 'peer-2', peerName: 'Pixel 9' },
          { peerId: 'peer-3', peerName: 'ThinkPad X1' },
        ],
        [
          { name: 'deck.pdf', size: 2048, mime: 'application/pdf' },
          { name: 'hero.png', size: 1024, mime: 'image/png' },
        ]
      );
    });

    await page.getByTestId('direct-composer-recipients').waitFor({ state: 'visible' });
    await assertZeroAxeViolations(page, 'multi-recipient composer (light)');
    await maybeScreenshot(page, 'multi-recipient-composer.png');

    // Remove peer-3 from recipient chips
    await page.getByTestId('direct-composer-remove-peer-3').click();
    await page.getByTestId('direct-composer-remove-peer-3').waitFor({ state: 'detached' });

    // Switch to Room Vault in composer and submit -> verify fallback receives ['peer-1', 'peer-2']
    await page.getByTestId('direct-composer-mode-switch').getByRole('button').nth(1).click();
    await page.getByTestId('direct-composer-submit').click();

    const fallbacks = await page.evaluate(() => window.__vaultFallbacks);
    assert.equal(fallbacks.length, 1);
    assert.deepEqual(fallbacks[0].targetPeerIds, ['peer-1', 'peer-2']);
    assert.deepEqual(fallbacks[0].names, ['deck.pdf', 'hero.png']);

    // 3. Re-open multi-recipient composer for 3 peers and fan out Direct Drop!
    await page.evaluate(() => {
      window.__sentSignals = [];
      window.__openMultiComposer(
        [
          { peerId: 'peer-1', peerName: 'iPad Pro' },
          { peerId: 'peer-2', peerName: 'Pixel 9' },
          { peerId: 'peer-3', peerName: 'ThinkPad X1' },
        ],
        [{ name: 'deck.pdf', size: 2048, mime: 'application/pdf' }]
      );
    });

    await page.getByTestId('direct-composer-submit').click();
    await page.getByTestId('direct-fanout-list').waitFor({ state: 'visible' });

    // Verify 3 independent batch_offer signals with unique batchIds were sent
    const offers = await page.evaluate(() =>
      window.__sentSignals.filter((s) => s.signal.kind === 'batch_offer')
    );
    assert.equal(offers.length, 3, 'Expected 3 independent batch_offer signals');
    const batchIds = new Set(offers.map((o) => o.signal.batchId));
    assert.equal(batchIds.size, 3, 'Each recipient must have an independent batchId');

    const offerByPeer = Object.fromEntries(offers.map((o) => [o.targetId, o.signal]));

    // Peer 2 declines while Peer 1 accepts (mobile -> Live Relay) and completes, Peer 3 stays waiting
    await page.evaluate(
      ({ p1, p2 }) => {
        window.__dispatchDirectEvent({
          type: 'direct_signal',
          fromId: 'peer-2',
          signal: { kind: 'batch_decline', batchId: p2.batchId, sessionId: p2.sessionId },
        });
        window.__dispatchDirectEvent({
          type: 'direct_signal',
          fromId: 'peer-1',
          signal: {
            kind: 'batch_accept',
            batchId: p1.batchId,
            sessionId: p1.sessionId,
            acceptedFileIds: ['f_1'],
            mobile: true,
          },
        });
      },
      { p1: offerByPeer['peer-1'], p2: offerByPeer['peer-2'] }
    );

    // Wait for peer-1 to complete and peer-2 to show Declined
    await page.waitForFunction(() => {
      const s1 = document.querySelector('[data-testid="fanout-status-peer-1"]')?.textContent || '';
      const s2 = document.querySelector('[data-testid="fanout-status-peer-2"]')?.textContent || '';
      return s1.includes('Complete') && s2.includes('Declined');
    });

    await assertZeroAxeViolations(page, 'multi-recipient progress modal (light)');
    await maybeScreenshot(page, 'multi-recipient-progress.png');

    // Verify per-recipient cancel on peer-3 leaves peer-1 done and peer-2 declined
    await page.getByTestId('fanout-cancel-peer-3').click();
    await page.waitForFunction(() => {
      const s3 = document.querySelector('[data-testid="fanout-status-peer-3"]')?.textContent || '';
      return s3.includes('Canceled');
    });

    // Verify per-recipient retry on peer-2 sends a new batch_offer ONLY to peer-2
    const offerCountBeforeRetry = await page.evaluate(
      () => window.__sentSignals.filter((s) => s.signal.kind === 'batch_offer').length
    );
    await page.getByTestId('fanout-retry-peer-2').click();
    await page.waitForFunction(
      (prev) =>
        window.__sentSignals.filter((s) => s.signal.kind === 'batch_offer').length === prev + 1,
      offerCountBeforeRetry
    );
    const lastOffer = await page.evaluate(() => {
      const list = window.__sentSignals.filter((s) => s.signal.kind === 'batch_offer');
      return list[list.length - 1];
    });
    assert.equal(lastOffer.targetId, 'peer-2');

    // Verify dark theme axe accessibility on multi-recipient progress modal
    await page.evaluate(() => document.documentElement.classList.add('dark'));
    await assertZeroAxeViolations(page, 'multi-recipient progress modal (dark)');

    // Verify opening a new composer does NOT tear down active outgoing sessions
    await page.evaluate(() => {
      window.__openMultiComposer(
        [{ peerId: 'peer-4', peerName: 'Galaxy Tab' }],
        [{ name: 'notes.txt', size: 128, mime: 'text/plain' }]
      );
    });
    await page.getByTestId('direct-composer-submit').waitFor({ state: 'visible' });
    // Close composer without submitting -> multi-recipient progress modal is still intact!
    await page.getByRole('button', { name: 'Cancel' }).click();
    await page.getByTestId('direct-fanout-list').waitFor({ state: 'visible' });
    const statusPeer1AfterComposer = await page.getByTestId('fanout-status-peer-1').textContent();
    assert.ok(statusPeer1AfterComposer?.includes('Complete'), 'Active outgoing sessions must survive opening/closing composer');

    console.log('directDropMultiRecipient.test.mjs: all assertions passed!');
  } finally {
    await browser.close();
    await server.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
