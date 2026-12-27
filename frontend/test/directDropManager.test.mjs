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
    <title>DirectDropManager Harness</title>
  </head>
  <body class="bg-[#0B0B0C] text-white">
    <div id="root"></div>
    <script type="module" src="/@direct-drop-manager-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React, { useCallback, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { loadLocaleCatalog } from '/src/i18n/locale.ts';
import { DirectDropManager } from '/src/components/DirectDropManager.tsx';

window.__ddSignals = [];
window.__ddToasts = [];
window.__ddClearedCount = 0;

function HarnessApp() {
  const [pendingSend, setPendingSend] = useState(null);

  const sendDirectSignal = useCallback((targetId, signal) => {
    window.__ddSignals.push({ targetId, signal });
    return true;
  }, []);

  const showToast = useCallback((msg, type = 'info') => {
    window.__ddToasts.push({ msg, type });
  }, []);

  const onClearPendingSend = useCallback(() => {
    window.__ddClearedCount += 1;
    setPendingSend(null);
  }, []);

  window.__triggerPendingSend = (peerId, peerName, fileSpecs) => {
    const files = fileSpecs.map(
      (spec) => new File([spec.content || 'hello'], spec.name, { type: spec.type || 'text/plain' })
    );
    setPendingSend({ peerId, peerName, files, nonce: Date.now() + Math.random() });
  };

  return React.createElement(
    'main',
    { className: 'min-h-screen p-8' },
    React.createElement('h1', { className: 'text-base font-semibold mb-4' }, 'DirectDropManager Harness'),
    React.createElement(DirectDropManager, {
      myDeviceName: 'Test Mac',
      sendDirectSignal,
      pendingSend,
      onClearPendingSend,
      showToast,
    })
  );
}

loadLocaleCatalog('en').then(() => {
  createRoot(document.getElementById('root')).render(
    React.createElement(LazyMotion, { features: domAnimation, strict: true }, React.createElement(HarnessApp))
  );
});
`;

function createHarnessPlugin() {
  return {
    name: 'direct-drop-manager-harness',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const reqPath = (req.url || '').split('?')[0];
        if (reqPath === '/__direct_drop_harness') {
          const transformed = await server.transformIndexHtml(req.url, HARNESS_HTML);
          res.statusCode = 200;
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
          res.end(transformed);
          return;
        }
        next();
      });
    },
    resolveId(id) {
      if (id === '/@direct-drop-manager-harness') {
        return '\0direct-drop-manager-harness';
      }
      return null;
    },
    load(id) {
      if (id === '\0direct-drop-manager-harness') {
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
    // 1. Concurrent invite & direct_pipe_offer busy guards + synchronous roleRef guard
    {
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await context.newPage();
      const declinedPipes = [];
      await page.route('**/api/direct-pipe/*/decline', async (route) => {
        const postData = route.request().postData() || '';
        declinedPipes.push({ url: route.request().url(), body: postData });
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ success: true }),
        });
      });

      await page.goto(`${baseUrl}/__direct_drop_harness`, { waitUntil: 'networkidle' });

      // Dispatch two invites synchronously in the exact same tick to test synchronous roleRef.current
      await page.evaluate(() => {
        window.dispatchEvent(
          new CustomEvent('airbridge_direct_event', {
            detail: {
              type: 'direct_signal',
              fromId: 'peer-a',
              fromName: 'Peer A',
              signal: { kind: 'invite', sessionId: 'sess-a', name: 'first.pdf', size: 2048 },
            },
          })
        );
        window.dispatchEvent(
          new CustomEvent('airbridge_direct_event', {
            detail: {
              type: 'direct_signal',
              fromId: 'peer-b',
              fromName: 'Peer B',
              signal: { kind: 'invite', sessionId: 'sess-b', name: 'second.pdf', size: 4096 },
            },
          })
        );
      });

      await page.getByRole('dialog').waitFor();
      assert.match(await page.getByRole('dialog').textContent(), /Peer A wants to send/);
      assert.match(await page.getByRole('dialog').textContent(), /first\.pdf/);

      const signalsAfterRace = await page.evaluate(() => window.__ddSignals);
      assert.equal(signalsAfterRace.length, 1);
      assert.equal(signalsAfterRace[0].targetId, 'peer-b');
      assert.equal(signalsAfterRace[0].signal.kind, 'decline');
      assert.equal(signalsAfterRace[0].signal.sessionId, 'sess-b');
      assert.equal(signalsAfterRace[0].signal.reason, 'busy');

      // Accept Peer A, then send an unrelated direct_pipe_offer from Peer B
      await page.getByRole('button', { name: 'Accept' }).click();
      assert.match(await page.getByRole('dialog').textContent(), /Receiving from Peer A/);

      await page.evaluate(() => {
        window.dispatchEvent(
          new CustomEvent('airbridge_direct_event', {
            detail: {
              type: 'direct_pipe_offer',
              offer: {
                pipeId: 'dp_peer_b',
                senderId: 'peer-b',
                senderName: 'Peer B',
                targetId: 'me',
                filename: 'intruder.zip',
                size: 99999,
                contentType: 'application/zip',
                expiresAt: Date.now() + 60000,
              },
              downloadToken: 'tok_b',
            },
          })
        );
      });

      await page.waitForTimeout(100);
      assert.equal(declinedPipes.length, 1, 'Expected POST /api/direct-pipe/dp_peer_b/decline');
      assert.match(declinedPipes[0].url, /\/api\/direct-pipe\/dp_peer_b\/decline$/);
      assert.deepEqual(JSON.parse(declinedPipes[0].body), { reason: 'busy' });

      // Peer A's transfer modal must remain untouched
      assert.match(await page.getByRole('dialog').textContent(), /Receiving from Peer A/);
      assert.match(await page.getByRole('dialog').textContent(), /first\.pdf/);

      const toasts = await page.evaluate(() => window.__ddToasts);
      assert.ok(
        toasts.some((t) => t.type === 'warning' && t.msg.includes('Peer B') && t.msg.includes('second.pdf')),
        'Expected busy warning toast for Peer B invite'
      );
      assert.ok(
        toasts.some((t) => t.type === 'warning' && t.msg.includes('Peer B') && t.msg.includes('intruder.zip')),
        'Expected busy warning toast for Peer B pipe offer'
      );

      await context.close();
    }

    // 2. pendingSend busy guard + scoped direct_pipe_declined with busy reason
    {
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await context.newPage();
      await page.route('**/api/direct-pipe/offer', async (route) => {
        await route.fulfill({
          status: 201,
          contentType: 'application/json',
          body: JSON.stringify({
            success: true,
            offer: {
              pipeId: 'dp_active_1',
              senderId: 'me',
              senderName: 'Test Mac',
              targetId: 'peer-a',
              filename: 'active.txt',
              size: 5,
              contentType: 'text/plain',
              expiresAt: Date.now() + 60000,
            },
          }),
        });
      });
      await page.route('**/api/direct-pipe/dp_active_1/upload', async () => {
        // Intentionally hold open while testing busy decline scoping
      });

      await page.goto(`${baseUrl}/__direct_drop_harness`, { waitUntil: 'networkidle' });

      // Trigger first local send
      await page.evaluate(() => {
        window.__triggerPendingSend('peer-a', 'Peer A', [{ name: 'active.txt', content: 'hello' }]);
      });
      await page.getByRole('dialog').waitFor();
      assert.match(await page.getByRole('dialog').textContent(), /Direct Drop to Peer A/);

      // Trigger second local send while first is active
      await page.evaluate(() => {
        window.__triggerPendingSend('peer-b', 'Peer B', [{ name: 'blocked.txt', content: 'world' }]);
      });
      await page.waitForTimeout(100);

      const signals = await page.evaluate(() => window.__ddSignals);
      assert.equal(signals.length, 1, 'Second pendingSend must not dispatch a new invite');
      assert.equal(signals[0].targetId, 'peer-a');
      const toasts = await page.evaluate(() => window.__ddToasts);
      assert.ok(
        toasts.some((t) => t.type === 'warning' && t.msg.includes('already in progress')),
        'Expected warning toast for concurrent pendingSend'
      );

      // Accept with mobile: true so sender enters Live Relay with activePipeId = dp_active_1
      const sessionId = signals[0].signal.sessionId;
      await page.evaluate((sid) => {
        window.dispatchEvent(
          new CustomEvent('airbridge_direct_event', {
            detail: {
              type: 'direct_signal',
              fromId: 'peer-a',
              fromName: 'Peer A',
              signal: { kind: 'accept', sessionId: sid, mobile: true },
            },
          })
        );
      }, sessionId);

      await page.waitForTimeout(150);
      assert.match(await page.getByRole('dialog').textContent(), /Live Relay/);

      // Unrelated direct_pipe_declined must be ignored
      await page.evaluate(() => {
        window.dispatchEvent(
          new CustomEvent('airbridge_direct_event', {
            detail: {
              type: 'direct_pipe_declined',
              pipeId: 'dp_unrelated_999',
              reason: 'busy',
            },
          })
        );
      });
      await page.waitForTimeout(50);
      assert.doesNotMatch(await page.getByRole('dialog').textContent(), /Failed/);

      // Matching direct_pipe_declined with reason: 'busy' must show distinct busy message
      await page.evaluate(() => {
        window.dispatchEvent(
          new CustomEvent('airbridge_direct_event', {
            detail: {
              type: 'direct_pipe_declined',
              pipeId: 'dp_active_1',
              reason: 'busy',
            },
          })
        );
      });
      await page.waitForTimeout(50);
      assert.match(await page.getByRole('dialog').textContent(), /Peer A is busy with another transfer/);

      await context.close();
    }

    // 3. Manual Live Relay download anchor + 2s prompt + auto-hide on direct_pipe_progress
    {
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await context.newPage();
      await page.goto(`${baseUrl}/__direct_drop_harness`, { waitUntil: 'networkidle' });

      // Simulate browser blocking programmatic a.click() by intercepting anchor clicks
      await page.evaluate(() => {
        HTMLAnchorElement.prototype.click = function () {};
        localStorage.setItem(
          'airbridge_direct_auto_accept_v1',
          JSON.stringify([{ id: 'peer-trusted', label: 'Trusted Mac', addedAt: Date.now() }])
        );
        window.dispatchEvent(
          new CustomEvent('airbridge_direct_event', {
            detail: {
              type: 'direct_pipe_offer',
              offer: {
                pipeId: 'dp_manual_1',
                senderId: 'peer-trusted',
                senderName: 'Trusted Mac',
                targetId: 'me',
                filename: 'archive.zip',
                size: 10485760,
                contentType: 'application/zip',
                expiresAt: Date.now() + 60000,
              },
              downloadToken: 'tok_secret_123',
            },
          })
        );
      });

      const downloadLink = page.getByRole('link', { name: 'Download file' });
      await downloadLink.waitFor({ state: 'visible' });
      const href = await downloadLink.getAttribute('href');
      const dlAttr = await downloadLink.getAttribute('download');
      assert.match(href || '', /\/api\/direct-pipe\/dp_manual_1\/download\?tok=tok_secret_123$/);
      assert.equal(dlAttr, 'archive.zip');

      // Wait >2s without direct_pipe_progress -> prompt appears
      await page.getByText(/Download did not start automatically/).waitFor({ timeout: 3500 });
      if (captureScreenshots) {
        await page.screenshot({ path: '/tmp/direct-drop-manual-download.png' });
      }

      // Emit direct_pipe_progress -> manual download link & prompt hide so user cannot hit HTTP 409
      await page.evaluate(() => {
        window.dispatchEvent(
          new CustomEvent('airbridge_direct_event', {
            detail: {
              type: 'direct_pipe_progress',
              pipeId: 'dp_manual_1',
              transferred: 2097152,
              total: 10485760,
              speedBps: 5242880,
              etaSecs: 1.6,
            },
          })
        );
      });

      await downloadLink.waitFor({ state: 'hidden' });
      assert.match(await page.getByRole('dialog').textContent(), /20%/);

      await context.close();
    }

    // 4. Retained P2P Blob URL + Save again link + revocation on close
    {
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await context.newPage();
      await page.goto(`${baseUrl}/__direct_drop_harness`, { waitUntil: 'networkidle' });

      await page.evaluate(() => {
        HTMLAnchorElement.prototype.click = function () {};
        window.__revokedUrls = [];
        const origRevoke = URL.revokeObjectURL.bind(URL);
        URL.revokeObjectURL = (url) => {
          window.__revokedUrls.push(url);
          origRevoke(url);
        };

        class FakeRTCPeerConnection {
          constructor() {
            window.__lastPC = this;
          }
          setRemoteDescription() {
            return Promise.resolve();
          }
          createAnswer() {
            return Promise.resolve({ type: 'answer', sdp: 'fake-answer' });
          }
          setLocalDescription() {
            return Promise.resolve();
          }
          close() {}
        }
        window.RTCPeerConnection = FakeRTCPeerConnection;

        window.dispatchEvent(
          new CustomEvent('airbridge_direct_event', {
            detail: {
              type: 'direct_signal',
              fromId: 'peer-p2p',
              fromName: 'MacBook Pro',
              signal: { kind: 'invite', sessionId: 'sess-p2p-1', name: 'notes.txt', size: 11, mime: 'text/plain' },
            },
          })
        );
      });

      await page.getByRole('button', { name: 'Accept' }).click();

      await page.evaluate(async () => {
        window.dispatchEvent(
          new CustomEvent('airbridge_direct_event', {
            detail: {
              type: 'direct_signal',
              fromId: 'peer-p2p',
              fromName: 'MacBook Pro',
              signal: { kind: 'rtc_offer', sessionId: 'sess-p2p-1', sdp: { type: 'offer', sdp: 'fake-offer' } },
            },
          })
        );
        await new Promise((r) => setTimeout(r, 20));
        const fakeDC = {
          binaryType: 'arraybuffer',
          close() {},
        };
        window.__lastPC.ondatachannel({ channel: fakeDC });
        fakeDC.onopen();
        fakeDC.onmessage({
          data: JSON.stringify({ kind: 'meta', name: 'notes.txt', size: 11, mime: 'text/plain' }),
        });
        fakeDC.onmessage({ data: new TextEncoder().encode('hello world').buffer });
        fakeDC.onmessage({ data: JSON.stringify({ kind: 'eof' }) });
      });

      const saveAgainLink = page.getByRole('link', { name: 'Save again' });
      await saveAgainLink.waitFor({ state: 'visible' });
      const blobHref = await saveAgainLink.getAttribute('href');
      assert.match(blobHref || '', /^blob:/);
      assert.equal(await saveAgainLink.getAttribute('download'), 'notes.txt');

      if (captureScreenshots) {
        await page.screenshot({ path: '/tmp/direct-drop-p2p-save-again.png' });
      }

      // Closing modal via Done must revoke the retained Blob URL
      await page.getByRole('button', { name: 'Done' }).click();
      const revoked = await page.evaluate(() => window.__revokedUrls);
      assert.ok(revoked.includes(blobHref), `Expected ${blobHref} to be revoked on modal close`);

      await context.close();
    }

    // 5. 3-file batch over Live Relay never shows Complete/Done until file 3 finishes
    {
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await context.newPage();
      let offerSeq = 0;
      await page.route('**/api/direct-pipe/offer', async (route) => {
        offerSeq += 1;
        const reqBody = JSON.parse(route.request().postData() || '{}');
        await route.fulfill({
          status: 201,
          contentType: 'application/json',
          body: JSON.stringify({
            success: true,
            offer: {
              pipeId: `dp_batch_${offerSeq}`,
              senderId: 'me',
              senderName: 'Test Mac',
              targetId: reqBody.targetId,
              filename: reqBody.filename,
              size: reqBody.size,
              contentType: reqBody.contentType,
              expiresAt: Date.now() + 60000,
              batchId: reqBody.batchId,
              batchIndex: reqBody.batchIndex,
              batchTotal: reqBody.batchTotal,
            },
          }),
        });
      });
      await page.route('**/api/direct-pipe/*/upload', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ success: true, bytes: 5 }),
        });
      });

      await page.goto(`${baseUrl}/__direct_drop_harness`, { waitUntil: 'networkidle' });

      await page.evaluate(() => {
        window.__triggerPendingSend('peer-batch', 'iPhone 16', [
          { name: 'one.txt', content: '11111' },
          { name: 'two.txt', content: '22222' },
          { name: 'three.txt', content: '33333' },
        ]);
      });

      const acceptLatestInvite = async (expectedIndex) => {
        await page.waitForFunction(
          (idx) => window.__ddSignals.filter((s) => s.signal.kind === 'invite').length >= idx,
          expectedIndex
        );
        const invite = await page.evaluate((idx) => {
          const invites = window.__ddSignals.filter((s) => s.signal.kind === 'invite');
          return invites[idx - 1];
        }, expectedIndex);
        await page.evaluate((sid) => {
          window.dispatchEvent(
            new CustomEvent('airbridge_direct_event', {
              detail: {
                type: 'direct_signal',
                fromId: 'peer-batch',
                fromName: 'iPhone 16',
                signal: { kind: 'accept', sessionId: sid, mobile: true },
              },
            })
          );
        }, invite.signal.sessionId);
      };

      // File 1 of 3
      await acceptLatestInvite(1);
      await page.getByText(/Preparing next file/).first().waitFor({ timeout: 2000 });
      // Also fire direct_pipe_done for file 1 to verify it does NOT flash Complete/Done
      await page.evaluate(() => {
        window.dispatchEvent(
          new CustomEvent('airbridge_direct_event', {
            detail: { type: 'direct_pipe_done', pipeId: 'dp_batch_1', transferred: 5, total: 5, speedBps: 5000 },
          })
        );
      });
      const dialogText1 = await page.getByRole('dialog').textContent();
      assert.doesNotMatch(dialogText1, /Complete/, 'Must not show Complete after file 1 of 3');
      assert.equal(await page.getByRole('button', { name: 'Cancel' }).isVisible(), true);
      assert.equal(await page.getByRole('button', { name: 'Done' }).count(), 0);
      if (captureScreenshots) {
        await page.screenshot({ path: '/tmp/direct-drop-batch-advancing.png' });
      }

      // File 2 of 3
      await acceptLatestInvite(2);
      await page.getByText(/Preparing next file/).first().waitFor({ timeout: 2000 });
      const dialogText2 = await page.getByRole('dialog').textContent();
      assert.doesNotMatch(dialogText2, /Complete/, 'Must not show Complete after file 2 of 3');
      assert.equal(await page.getByRole('button', { name: 'Cancel' }).isVisible(), true);
      assert.equal(await page.getByRole('button', { name: 'Done' }).count(), 0);

      // File 3 of 3
      await acceptLatestInvite(3);
      await page.getByRole('button', { name: 'Done' }).waitFor({ timeout: 2000 });
      const dialogText3 = await page.getByRole('dialog').textContent();
      assert.match(dialogText3, /Complete · 3\/3/);

      await context.close();
    }

    // 6. 3-file batch over P2P never shows Complete/Done until file 3 finishes
    {
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await context.newPage();
      await page.goto(`${baseUrl}/__direct_drop_harness`, { waitUntil: 'networkidle' });

      await page.evaluate(() => {
        class FakeSenderPC {
          constructor() {
            this.sctp = { maxMessageSize: 65536 };
            this._dc = null;
          }
          createDataChannel() {
            const dc = {
              readyState: 'open',
              binaryType: 'arraybuffer',
              bufferedAmount: 0,
              bufferedAmountLowThreshold: 0,
              send() {},
              close() {
                this.readyState = 'closed';
              },
              addEventListener() {},
              removeEventListener() {},
            };
            this._dc = dc;
            return dc;
          }
          createOffer() {
            return Promise.resolve({ type: 'offer', sdp: 'fake-offer' });
          }
          setLocalDescription() {
            setTimeout(() => {
              if (this._dc && this._dc.onopen) {
                this._dc.onopen();
              }
            }, 15);
            return Promise.resolve();
          }
          setRemoteDescription() {
            return Promise.resolve();
          }
          close() {}
        }
        window.RTCPeerConnection = FakeSenderPC;

        window.__triggerPendingSend('peer-p2p-batch', 'Mac Studio', [
          { name: 'a.txt', content: 'aaaaa' },
          { name: 'b.txt', content: 'bbbbb' },
          { name: 'c.txt', content: 'ccccc' },
        ]);
      });

      const acceptP2PInvite = async (expectedIndex) => {
        await page.waitForFunction(
          (idx) => window.__ddSignals.filter((s) => s.signal.kind === 'invite').length >= idx,
          expectedIndex
        );
        const invite = await page.evaluate((idx) => {
          const invites = window.__ddSignals.filter((s) => s.signal.kind === 'invite');
          return invites[idx - 1];
        }, expectedIndex);
        await page.evaluate((sid) => {
          window.dispatchEvent(
            new CustomEvent('airbridge_direct_event', {
              detail: {
                type: 'direct_signal',
                fromId: 'peer-p2p-batch',
                fromName: 'Mac Studio',
                signal: { kind: 'accept', sessionId: sid, mobile: false },
              },
            })
          );
        }, invite.signal.sessionId);
      };

      await acceptP2PInvite(1);
      await page.getByText(/Preparing next file/).first().waitFor({ timeout: 2000 });
      assert.doesNotMatch(await page.getByRole('dialog').textContent(), /Complete/);
      assert.equal(await page.getByRole('button', { name: 'Cancel' }).isVisible(), true);
      assert.equal(await page.getByRole('button', { name: 'Done' }).count(), 0);

      await acceptP2PInvite(2);
      await page.getByText(/Preparing next file/).first().waitFor({ timeout: 2000 });
      assert.doesNotMatch(await page.getByRole('dialog').textContent(), /Complete/);
      assert.equal(await page.getByRole('button', { name: 'Cancel' }).isVisible(), true);
      assert.equal(await page.getByRole('button', { name: 'Done' }).count(), 0);

      await acceptP2PInvite(3);
      await page.getByRole('button', { name: 'Done' }).waitFor({ timeout: 2000 });
      assert.match(await page.getByRole('dialog').textContent(), /Complete · 3\/3/);

      await context.close();
    }

    console.log('directDropManager.test.mjs: all 6 scenarios passed');
  } finally {
    await browser.close();
    await viteServer.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
