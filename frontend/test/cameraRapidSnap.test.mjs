import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from 'playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '..');
const captureScreenshots = process.env.CAPTURE_SCREENSHOTS === '1';

function resolveChromiumExecutable() {
  const candidates = [
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

// Minimal 1x1 PNG bytes for deterministic test captures
const SAMPLE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

const HARNESS_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>AirBridge CameraRapidSnap Shared Upload Pipeline Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@camera-rapid-snap-harness.tsx"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React, { useState, useEffect, useCallback } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, MotionConfig, domAnimation } from 'framer-motion';
import '/src/index.css';
import { I18nProvider, useTranslation } from '/src/i18n/index.ts';
import { LiveAnnouncerProvider } from '/src/components/LiveAnnouncer.tsx';
import { TransferManagerProvider } from '/src/contexts/TransferManagerContext.tsx';
import { useTransferManager } from '/src/hooks/useTransferManager.ts';
import { CameraRapidSnap } from '/src/components/CameraRapidSnap.tsx';
import { TransferTray } from '/src/components/TransferTray.tsx';

function HarnessInner() {
  const { t } = useTranslation();
  const [isCameraOpen, setIsCameraOpen] = useState(true);
  const [rejectSnaps, setRejectSnaps] = useState(false);
  const [willStage, setWillStage] = useState(false);
  const [toasts, setToasts] = useState([]);
  const { jobs, enqueueUpload, setCallbacks } = useTransferManager();

  const showToast = useCallback((message, type = 'info') => {
    setToasts((prev) => [...prev, { message, type }]);
  }, []);

  useEffect(() => {
    setCallbacks({ onToast: showToast });
  }, [setCallbacks, showToast]);

  const handleSendSnap = useCallback(
    (files) => {
      if (!files.length) return false;
      if (rejectSnaps) {
        showToast(t('app.roomLockedStage'), 'error');
        return false;
      }
      enqueueUpload({
        items: files,
        sender: 'Pixel 9 Pro',
        label: files[0].file.name,
        targetIds: [],
      });
      return true;
    },
    [enqueueUpload, rejectSnaps, showToast, t]
  );

  return (
    <div className="min-h-screen bg-[#F8FAFC] dark:bg-[#0B0D12] text-[#0F1115] dark:text-[#F3F4F6] p-4 pb-44">
      <header className="flex items-center justify-between pb-3 mb-4 border-b border-black/[0.08] dark:border-white/[0.08]">
        <div className="flex items-center gap-2">
          <span className="font-display font-bold text-base">AirBridge</span>
          <span className="text-[11px] px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 font-medium">
            Host Vault
          </span>
        </div>
        <button
          type="button"
          data-testid="open-camera-btn"
          onClick={() => setIsCameraOpen(true)}
          className="ab-btn ab-btn-ghost h-8 px-3 text-xs"
        >
          {t('camera.title')}
        </button>
      </header>

      <main className="space-y-3">
        <p className="text-xs font-semibold uppercase tracking-wider text-[#64748B] dark:text-[#94A3B8]">
          Shared Files (2)
        </p>
        <div className="rounded-xl border border-black/[0.08] dark:border-white/[0.08] bg-white dark:bg-[#131722] divide-y divide-black/[0.06] dark:divide-white/[0.06]">
          <div className="px-4 py-3 text-sm font-medium">Q3_Product_Roadmap.pdf</div>
          <div className="px-4 py-3 text-sm font-medium">Whiteboard_Architecture.png</div>
        </div>

        <div data-testid="toast-log" className="space-y-1.5 pt-2">
          {toasts.map((toast, idx) => (
            <div
              key={idx}
              data-testid="toast-item"
              data-toast-type={toast.type}
              className="text-xs px-3 py-2 rounded-lg border"
              style={{
                borderColor:
                  toast.type === 'error'
                    ? 'rgba(244, 63, 94, 0.35)'
                    : toast.type === 'success'
                      ? 'rgba(16, 185, 129, 0.35)'
                      : 'var(--border)',
                background:
                  toast.type === 'error'
                    ? 'rgba(244, 63, 94, 0.08)'
                    : toast.type === 'success'
                      ? 'rgba(16, 185, 129, 0.08)'
                      : 'var(--surface)',
              }}
            >
              {toast.message}
            </div>
          ))}
        </div>
      </main>

      {jobs.length > 0 && <TransferTray showToast={showToast} />}

      {isCameraOpen && (
        <CameraRapidSnap
          isOpen={isCameraOpen}
          onClose={() => setIsCameraOpen(false)}
          onSendSnap={handleSendSnap}
          willStage={willStage}
        />
      )}

      <div className="sr-only">
        <button type="button" data-testid="toggle-reject-snaps" onClick={() => setRejectSnaps((v) => !v)}>
          Toggle Reject
        </button>
        <button type="button" data-testid="toggle-will-stage" onClick={() => setWillStage((v) => !v)}>
          Toggle Stage
        </button>
      </div>
    </div>
  );
}

createRoot(document.getElementById('root')).render(
  <LazyMotion features={domAnimation}>
    <MotionConfig reducedMotion="user">
      <I18nProvider>
        <LiveAnnouncerProvider>
          <TransferManagerProvider>
            <HarnessInner />
          </TransferManagerProvider>
        </LiveAnnouncerProvider>
      </I18nProvider>
    </MotionConfig>
  </LazyMotion>
);
`;

const DASHBOARD_HARNESS_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>AirBridge RoomDashboardApp CameraRapidSnap Integration Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@camera-rapid-snap-dashboard-harness.tsx"></script>
  </body>
</html>`;

const DASHBOARD_HARNESS_ENTRY = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import '/src/index.css';
import App from '/src/App.tsx';
import { LiveAnnouncerProvider } from '/src/components/LiveAnnouncer.tsx';
import { I18nProvider } from '/src/i18n/I18nProvider.tsx';
import { loadLocaleCatalog } from '/src/i18n/locale.ts';

const activeSockets = [];
window.__emitWsEvent = (payload) => {
  const serialized = JSON.stringify(payload);
  for (const ws of activeSockets) {
    if (ws.readyState === 1 && typeof ws.onmessage === 'function') {
      ws.onmessage(new MessageEvent('message', { data: serialized }));
    }
  }
};

class MockWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  constructor(url) {
    this.url = url;
    this.readyState = MockWebSocket.CONNECTING;
    this.onopen = null;
    this.onmessage = null;
    this.onclose = null;
    this.onerror = null;
    activeSockets.push(this);

    setTimeout(() => {
      if (this.readyState !== MockWebSocket.CONNECTING) return;
      this.readyState = MockWebSocket.OPEN;
      if (typeof this.onopen === 'function') this.onopen(new Event('open'));
      if (typeof this.onmessage === 'function') {
        const initState = window.__TEST_INIT_STATE || {};
        const isHost = initState.isHost ?? true;
        const allowUploads = initState.allowUploads ?? true;
        const officeLocked = initState.officeLocked ?? false;
        this.onmessage(
          new MessageEvent('message', {
            data: JSON.stringify({
              type: 'init',
              clientId: isHost ? 'dev_host_1' : 'dev_guest_1',
              isHost,
              hostToken: isHost ? 'test-host-token' : '',
              deviceInfo: {
                id: isHost ? 'dev_host_1' : 'dev_guest_1',
                name: isHost ? 'Studio Mac' : 'Pixel 9 Pro',
                os: isHost ? 'macOS' : 'Android',
                ip: '127.0.0.1',
                lastSeen: Date.now(),
              },
              devices: [
                {
                  id: 'dev_host_1',
                  name: 'Studio Mac',
                  os: 'macOS',
                  ip: '127.0.0.1',
                  lastSeen: Date.now(),
                },
                {
                  id: 'dev_peer_1',
                  name: 'iPhone 16 Pro',
                  os: 'iOS',
                  ip: '192.168.1.55',
                  lastSeen: Date.now(),
                },
                {
                  id: 'dev_peer_2',
                  name: 'ThinkPad X1',
                  os: 'Linux',
                  ip: '192.168.1.60',
                  lastSeen: Date.now(),
                },
              ],
              roomDirectory: [],
              chatHistory: [],
              clipboardHistory: [],
              roomSettings: {
                roomName: 'Studio Room',
                maxParticipants: 0,
                allowUploads,
                allowChat: true,
                allowClipboard: true,
                requireReceiveReview: false,
                collisionPolicy: 'auto_suffix',
              },
              officeSecurity: {
                enabled: officeLocked,
                requiresAuth: officeLocked,
                requireApproval: false,
                isPendingApproval: false,
              },
              serverInfo: {
                url: 'http://192.168.1.42:5050',
                primaryIp: '192.168.1.42',
                allIps: ['192.168.1.42'],
                port: 5050,
                hostname: 'Studio-Mac',
                downloadsDir: '~/Downloads/AirBridge',
                availableUploadBytes: 10 * 1024 * 1024 * 1024,
                isHost,
                hostToken: isHost ? 'test-host-token' : '',
                capabilities: {
                  chunkedUpload: true,
                  receiveReview: true,
                  officeSecurity: true,
                },
              },
            }),
          }),
        );
      }
    }, 10);
  }

  send() {}
  close() {
    this.readyState = MockWebSocket.CLOSED;
  }
}

window.WebSocket = MockWebSocket;

loadLocaleCatalog('en').then(() => {
  createRoot(document.getElementById('root')).render(
    <I18nProvider>
      <LiveAnnouncerProvider>
        <App />
      </LiveAnnouncerProvider>
    </I18nProvider>,
  );
});
`;

function createHarnessPlugin() {
  return {
    name: 'camera-rapid-snap-harness',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        if (req.url === '/camera-rapid-snap-harness.html') {
          const html = await server.transformIndexHtml(req.url, HARNESS_HTML);
          res.statusCode = 200;
          res.setHeader('Content-Type', 'text/html');
          res.end(html);
          return;
        }
        if (req.url === '/camera-rapid-snap-dashboard-harness.html') {
          const html = await server.transformIndexHtml(req.url, DASHBOARD_HARNESS_HTML);
          res.statusCode = 200;
          res.setHeader('Content-Type', 'text/html');
          res.end(html);
          return;
        }
        next();
      });
    },
    resolveId(id) {
      if (id === '/@camera-rapid-snap-harness.tsx') return id;
      if (id === '/@camera-rapid-snap-dashboard-harness.tsx') return id;
      return null;
    },
    load(id) {
      if (id === '/@camera-rapid-snap-harness.tsx') return HARNESS_ENTRY;
      if (id === '/@camera-rapid-snap-dashboard-harness.tsx') return DASHBOARD_HARNESS_ENTRY;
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
    optimizeDeps: { force: false },
  });

  await viteServer.listen();
  const address = viteServer.httpServer.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const executablePath = resolveChromiumExecutable();
  const browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });

  const samplePath = path.join('/tmp', `airbridge-camera-snap-test-${Date.now()}.png`);
  fs.writeFileSync(samplePath, Buffer.from(SAMPLE_PNG_BASE64, 'base64'));

  try {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    page.on('pageerror', (err) => console.error('PAGEERROR:', err));

    let preflightDecision = 'hold';
    let sessionSeq = 0;
    const uploadHeadersSeen = [];
    const uploadSnapHits = [];

    await page.route('**/api/upload-snap', async (route) => {
      uploadSnapHits.push(route.request().url());
      await route.fulfill({ status: 500, body: 'Should not call /api/upload-snap' });
    });

    await page.route('**/api/upload-preflight', async (route) => {
      sessionSeq += 1;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ status: 'pending', sessionId: `snap_sess_${sessionSeq}` }),
      });
    });

    await page.route('**/api/upload-preflight/*/status*', async (route) => {
      if (preflightDecision === 'hold') {
        await new Promise((r) => setTimeout(r, 120));
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ status: 'pending' }),
        });
        return;
      }
      if (preflightDecision === 'approve') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            status: 'approved',
            transferToken: `tok_snap_${sessionSeq}`,
          }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          status: 'declined',
          errorCode: 'PREFLIGHT_TRANSFER_DECLINED',
          error: 'Transfer declined by host',
        }),
      });
    });

    await page.route('**/api/upload', async (route) => {
      uploadHeadersSeen.push(route.request().headers());
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          files: [{ name: 'Receipt - Team Lunch.png', size: 68 }],
        }),
      });
    });

    await page.goto(`${baseUrl}/camera-rapid-snap-harness.html`, { waitUntil: 'networkidle' });

    // 1. Verify localized initial modal state
    const dialog = page.getByRole('dialog');
    await dialog.waitFor({ state: 'visible' });
    assert.ok(await dialog.getByText('Capture & Beam').isVisible(), 'Expected camera.capture on initial shutter');
    assert.ok(
      await dialog.getByText('Tap to open camera and take picture').isVisible(),
      'Expected localized camera.tapHint'
    );

    // 2. Select photo, verify post-capture uses camera.send ("Send to Vault") and camera.retake
    const fileInput = dialog.locator('input[type="file"]');
    await fileInput.setInputFiles(samplePath);
    await dialog.getByRole('button', { name: 'Send to Vault' }).waitFor({ state: 'visible' });
    assert.equal(
      await dialog.getByRole('button', { name: 'Capture & Beam' }).count(),
      0,
      'Post-capture CTA must use camera.send instead of camera.capture'
    );
    assert.ok(
      await dialog.getByRole('button', { name: 'Retake' }).isVisible(),
      'Expected localized Retake button'
    );

    // 3. Click Retake -> verify file input value is reset so re-selecting the same file succeeds
    await page.evaluate(() => {
      const input = document.querySelector('input[type="file"]');
      if (input) {
        input.addEventListener(
          'click',
          (e) => {
            e.preventDefault();
          },
          { once: true }
        );
      }
    });
    await dialog.getByRole('button', { name: 'Retake' }).click();
    const inputValueAfterRetake = await fileInput.evaluate((el) => el.value);
    assert.equal(inputValueAfterRetake, '', 'Expected fileInputRef.current.value to reset on Retake');
    await fileInput.setInputFiles(samplePath);

    // 4. Add label note and click Send to Vault -> modal closes immediately, TransferTray shows Waiting for host approval
    await dialog.getByLabel('Optional photo label').fill('Receipt - Team Lunch');
    await dialog.getByRole('button', { name: 'Send to Vault' }).click();

    await dialog.waitFor({ state: 'hidden' });

    const tray = page.getByTestId('transfer-tray');
    await tray.waitFor({ state: 'visible' });
    await tray.getByText('Waiting for host approval...').waitFor({ state: 'visible' });
    assert.ok(await tray.getByText('Pending').isVisible(), 'Expected Pending badge while awaiting Receive Review');
    assert.ok(
      await tray.getByText(/Receipt - Team Lunch_\d+\.png/).isVisible(),
      'Expected sanitized label prefix in TransferTray card'
    );
    assert.ok(
      await tray.getByRole('button', { name: /Cancel/i }).isVisible(),
      'Expected Cancel button while awaiting approval'
    );

    if (captureScreenshots) {
      await page.screenshot({ path: '/tmp/camera-snap-waiting-approval.png' });
    }

    // 5. Approve preflight -> verify X-Airbridge-Preflight-Token attached, upload completes, success toast emitted
    preflightDecision = 'approve';
    await page.locator('[data-testid="transfer-tray-item"][data-transfer-status="completed"]').waitFor({
      state: 'visible',
      timeout: 5000,
    });
    assert.equal(uploadSnapHits.length, 0, 'Must never call isolated /api/upload-snap');
    assert.equal(uploadHeadersSeen.length, 1, 'Expected one shared /api/upload request');
    assert.equal(
      uploadHeadersSeen[0]['x-airbridge-preflight-token'],
      'tok_snap_1',
      'Expected X-Airbridge-Preflight-Token header on shared upload'
    );
    await page.locator('[data-testid="toast-item"][data-toast-type="success"]').waitFor({
      state: 'visible',
    });

    // 6. Second snap: host declines -> localized error in TransferTray, error toast, Retry succeeds
    preflightDecision = 'decline';
    await page.getByTestId('open-camera-btn').click();
    await dialog.waitFor({ state: 'visible' });
    await dialog.locator('input[type="file"]').setInputFiles(samplePath);
    await dialog.getByLabel('Optional photo label').fill('Passport');
    await dialog.getByRole('button', { name: 'Send to Vault' }).click();
    await dialog.waitFor({ state: 'hidden' });

    const failedItem = page.locator('[data-testid="transfer-tray-item"][data-transfer-status="failed"]');
    await failedItem.waitFor({ state: 'visible', timeout: 5000 });
    assert.ok(
      await failedItem.getByText('Transfer was declined by the host.').isVisible(),
      'Expected localized decline error in TransferTray'
    );
    assert.ok(
      await failedItem.getByRole('button', { name: /Retry/i }).isVisible(),
      'Expected Retry button on declined transfer'
    );
    await page.locator('[data-testid="toast-item"][data-toast-type="error"]').waitFor({
      state: 'visible',
    });

    if (captureScreenshots) {
      await page.screenshot({ path: '/tmp/camera-snap-declined-retry.png' });
    }

    // Retry and approve
    preflightDecision = 'approve';
    await failedItem.getByRole('button', { name: /Retry/i }).click();
    await page.waitForFunction(
      () => document.querySelectorAll('[data-testid="transfer-tray-item"][data-transfer-status="completed"]').length === 2,
      { timeout: 5000 }
    );
    assert.equal(uploadHeadersSeen.length, 2, 'Expected retry to execute shared /api/upload');
    assert.ok(
      uploadHeadersSeen[1]['x-airbridge-preflight-token']?.startsWith('tok_snap_'),
      'Expected fresh preflight token on retry'
    );

    // 7. Rejected onSendSnap (returns false) keeps modal open with preview & note preserved, and willStage switches CTA label
    await page.getByTestId('open-camera-btn').click();
    await dialog.waitFor({ state: 'visible' });
    await dialog.locator('input[type="file"]').setInputFiles(samplePath);
    await dialog.getByLabel('Optional photo label').fill('Locked Room Receipt');

    // Toggle willStage -> primary CTA switches to "Stage Photo"
    await page.getByTestId('toggle-will-stage').evaluate((el) => el.click());
    await dialog.getByRole('button', { name: 'Stage Photo' }).waitFor({ state: 'visible' });
    assert.equal(
      await dialog.getByRole('button', { name: 'Send to Vault' }).count(),
      0,
      'Expected camera.stage label when willStage is true'
    );

    // Enable rejection -> click Stage Photo -> modal stays open, preview + note retained, no upload triggered
    await page.getByTestId('toggle-reject-snaps').evaluate((el) => el.click());
    await dialog.getByRole('button', { name: 'Stage Photo' }).click();
    assert.equal(await dialog.isVisible(), true, 'Modal must stay open when onSendSnap returns false');
    assert.equal(
      await dialog.getByLabel('Optional photo label').inputValue(),
      'Locked Room Receipt',
      'Captured note must be preserved on rejected send'
    );
    assert.equal(
      await dialog.locator('img[alt="Captured photo preview"]').isVisible(),
      true,
      'Captured photo preview must remain visible on rejected send'
    );
    assert.equal(uploadHeadersSeen.length, 2, 'Rejected send must not start an upload');

    // Disable rejection -> retry succeeds and closes modal
    await page.getByTestId('toggle-reject-snaps').evaluate((el) => el.click());
    await dialog.getByRole('button', { name: 'Stage Photo' }).click();
    await dialog.waitFor({ state: 'hidden' });
    await page.waitForFunction(
      () => document.querySelectorAll('[data-testid="transfer-tray-item"][data-transfer-status="completed"]').length === 3,
      { timeout: 5000 }
    );

    console.log('CameraRapidSnap isolated modal harness passed.');
    await context.close();

    // 8. Full RoomDashboardApp Transfer Stage integration test (E2EE, target device, Vault subfolder, Stage First, Instant Send, and locked room)
    const dashContext = await browser.newContext({
      viewport: { width: 1280, height: 900 },
      serviceWorkers: 'block',
    });
    const dashPage = await dashContext.newPage();
    dashPage.on('pageerror', (err) => console.error('DASHBOARD PAGEERROR:', err));

    const uploadedPayloads = [];
    let currentRoomSettings = {
      roomName: 'Studio Room',
      maxParticipants: 0,
      allowUploads: true,
      allowChat: true,
      allowClipboard: true,
      requireReceiveReview: false,
      collisionPolicy: 'auto_suffix',
    };

    await dashPage.route('**/api/**', async (route) => {
      const url = route.request().url();
      if (url.includes('/api/info')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            url: 'http://192.168.1.42:5050',
            primaryIp: '192.168.1.42',
            allIps: ['192.168.1.42'],
            port: 5050,
            hostname: 'Studio-Mac',
            downloadsDir: '~/Downloads/AirBridge',
            availableUploadBytes: 10 * 1024 * 1024 * 1024,
            isHost: true,
            hostToken: 'test-host-token',
            roomSettings: currentRoomSettings,
            officeSecurity: {
              enabled: false,
              requiresAuth: false,
              requireApproval: false,
              isPendingApproval: false,
            },
          }),
        });
        return;
      }
      if (url.includes('/api/files')) {
        const isReceiptsDir = url.includes('dir=Receipts');
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            files: isReceiptsDir
              ? [
                  {
                    name: 'existing.txt',
                    relPath: 'Receipts/existing.txt',
                    path: '/api/files/Receipts/existing.txt',
                    size: 12,
                    mtime: Date.now(),
                    sender: 'Studio Mac',
                  },
                ]
              : [
                  {
                    name: 'Receipts',
                    relPath: 'Receipts',
                    path: '/api/files/Receipts',
                    isDirectory: true,
                    fileCount: 1,
                    size: 12,
                    mtime: Date.now(),
                    sender: 'Studio Mac',
                  },
                ],
          }),
        });
        return;
      }
      if (url.includes('/api/upload-preflight')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ status: 'approved' }),
        });
        return;
      }
      if (url.includes('/api/upload')) {
        const postData = route.request().postData() || '';
        uploadedPayloads.push({
          url,
          headers: route.request().headers(),
          body: postData,
        });
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ success: true, files: [{ name: 'Receipts/Snap.png', size: 68 }] }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({}),
      });
    });

    await dashPage.goto(`${baseUrl}/camera-rapid-snap-dashboard-harness.html`, {
      waitUntil: 'domcontentloaded',
    });

    // Wait for Transfer Stage action bar and Vault folder list
    await dashPage.getByRole('button', { name: 'Camera', exact: true }).waitFor({ state: 'visible', timeout: 10000 });

    // Navigate into Vault subfolder "Receipts"
    await dashPage.getByRole('button', { name: /Receipts/ }).first().click();

    // Select specific target device "iPhone 16 Pro"
    await dashPage.getByRole('button', { name: /iPhone 16 Pro/ }).first().click();

    // Enable E2EE encryption toggle on Transfer Stage
    const e2eeBtn = dashPage.getByRole('button', { name: /Encrypt/i }).first();
    await e2eeBtn.click();

    // Open Camera Rapid Snap -> capture photo -> verify CTA reads "Stage Photo" (not "Send to Vault")
    await dashPage.getByRole('button', { name: 'Camera', exact: true }).click();
    const dashDialog = dashPage.getByRole('dialog');
    await dashDialog.waitFor({ state: 'visible' });
    await dashDialog.locator('input[type="file"]').setInputFiles(samplePath);
    await dashDialog.getByLabel('Optional photo label').fill('Encrypted Receipt');
    await dashDialog.getByRole('button', { name: 'Stage Photo' }).waitFor({ state: 'visible' });

    if (captureScreenshots) {
      await dashPage.screenshot({ path: '/tmp/camera-snap-stage-photo-modal.png' });
    }

    // Submit -> should stage in Staging Queue with Receipts/ prefix and NOT fire /api/upload unencrypted
    await dashDialog.getByRole('button', { name: 'Stage Photo' }).click();
    await dashDialog.waitFor({ state: 'hidden' });

    assert.equal(
      uploadedPayloads.length,
      0,
      'E2EE camera snap must stage in Staging Queue instead of sending unencrypted immediately'
    );
    await dashPage.getByText(/Encrypted Receipt_\d+\.png/).waitFor({ state: 'visible', timeout: 5000 });
    await dashPage.getByText('Receipts', { exact: true }).first().waitFor({ state: 'visible' });

    if (captureScreenshots) {
      await dashPage.screenshot({ path: '/tmp/camera-snap-staged-e2ee-queue.png' });
    }

    // Clear staged items and turn off E2EE -> verify Instant Send dispatches immediately with targetIds and Receipts/ subfolder
    await dashPage.getByRole('button', { name: /Clear/i }).first().click();
    await dashPage.getByRole('button', { name: /Encryption on/i }).first().click();

    await dashPage.getByRole('button', { name: 'Camera', exact: true }).click();
    await dashDialog.waitFor({ state: 'visible' });
    await dashDialog.locator('input[type="file"]').setInputFiles(samplePath);
    await dashDialog.getByLabel('Optional photo label').fill('Instant Receipt');
    await dashDialog.getByRole('button', { name: 'Send to Vault' }).waitFor({ state: 'visible' });
    await dashDialog.getByRole('button', { name: 'Send to Vault' }).click();
    await dashDialog.waitFor({ state: 'hidden' });

    await dashPage.waitForFunction(() => true);
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(uploadedPayloads.length, 1, 'Instant Send camera snap should dispatch immediately');
    assert.ok(
      uploadedPayloads[0].body.includes('Receipts/Instant Receipt_'),
      `Expected active Vault subfolder prefix Receipts/ in upload payload, got: ${uploadedPayloads[0].body.slice(0, 400)}`
    );
    assert.ok(
      uploadedPayloads[0].body.includes('dev_peer_1'),
      `Expected selected target device dev_peer_1 in upload payload, got: ${uploadedPayloads[0].body.slice(0, 400)}`
    );

    // Verify Stage First (instantSend off) switches modal CTA to "Stage Photo" and stages the snap
    await dashPage.getByRole('button', { name: 'Instant send ON' }).click();
    await dashPage.getByRole('button', { name: 'Camera', exact: true }).click();
    await dashDialog.waitFor({ state: 'visible' });
    await dashDialog.locator('input[type="file"]').setInputFiles(samplePath);
    await dashDialog.getByLabel('Optional photo label').fill('Staged First Snap');
    await dashDialog.getByRole('button', { name: 'Stage Photo' }).waitFor({ state: 'visible' });
    await dashDialog.getByRole('button', { name: 'Stage Photo' }).click();
    await dashDialog.waitFor({ state: 'hidden' });
    assert.equal(uploadedPayloads.length, 1, 'Stage First mode must stage instead of uploading immediately');
    await dashPage.getByText(/Staged First Snap_\d+\.png/).waitFor({ state: 'visible', timeout: 5000 });
    await dashContext.close();

    // 9. Non-host RoomDashboardApp: host disables uploads while Camera Rapid Snap modal is open -> error toast, modal stays open with photo & note preserved, retry succeeds after re-enable
    const guestContext = await browser.newContext({
      viewport: { width: 1280, height: 900 },
      serviceWorkers: 'block',
    });
    const guestPage = await guestContext.newPage();
    guestPage.on('pageerror', (err) => console.error('GUEST DASHBOARD PAGEERROR:', err));

    await guestPage.addInitScript(() => {
      window.__TEST_INIT_STATE = { isHost: false, allowUploads: true, officeLocked: false };
    });

    const guestUploads = [];
    await guestPage.route('**/api/**', async (route) => {
      const url = route.request().url();
      if (url.includes('/api/info')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            url: 'http://192.168.1.42:5050',
            primaryIp: '192.168.1.42',
            allIps: ['192.168.1.42'],
            port: 5050,
            hostname: 'Studio-Mac',
            downloadsDir: '~/Downloads/AirBridge',
            availableUploadBytes: 10 * 1024 * 1024 * 1024,
            isHost: false,
            roomSettings: currentRoomSettings,
            officeSecurity: {
              enabled: false,
              requiresAuth: false,
              requireApproval: false,
              isPendingApproval: false,
            },
          }),
        });
        return;
      }
      if (url.includes('/api/files')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ files: [] }),
        });
        return;
      }
      if (url.includes('/api/upload-preflight')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ status: 'approved' }),
        });
        return;
      }
      if (url.includes('/api/upload')) {
        guestUploads.push(route.request().postData() || '');
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ success: true, files: [{ name: 'Preserved.png', size: 68 }] }),
        });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({}) });
    });

    await guestPage.goto(`${baseUrl}/camera-rapid-snap-dashboard-harness.html`, {
      waitUntil: 'domcontentloaded',
    });

    await guestPage.getByRole('button', { name: 'Camera', exact: true }).waitFor({ state: 'visible', timeout: 10000 });
    await guestPage.getByRole('button', { name: 'Camera', exact: true }).click();
    const guestDialog = guestPage.getByRole('dialog');
    await guestDialog.waitFor({ state: 'visible' });
    await guestDialog.locator('input[type="file"]').setInputFiles(samplePath);
    await guestDialog.getByLabel('Optional photo label').fill('Preserved When Disabled');

    // Host disables uploads before user taps Send
    await guestPage.evaluate(() => {
      window.__emitWsEvent({
        type: 'room_settings_updated',
        roomSettings: {
          roomName: 'Studio Room',
          maxParticipants: 0,
          allowUploads: false,
          allowChat: true,
          allowClipboard: true,
          requireReceiveReview: false,
          collisionPolicy: 'auto_suffix',
        },
      });
    });

    await guestDialog.getByRole('button', { name: 'Send to Vault' }).click();
    await guestPage.getByText('File uploads are disabled by the room host').first().waitFor({
      state: 'visible',
      timeout: 5000,
    });
    assert.equal(await guestDialog.isVisible(), true, 'Modal must stay open when host disables uploads');
    assert.equal(
      await guestDialog.getByLabel('Optional photo label').inputValue(),
      'Preserved When Disabled',
      'Label must be preserved when host disables uploads'
    );
    assert.equal(
      await guestDialog.locator('img[alt="Captured photo preview"]').isVisible(),
      true,
      'Photo preview must be preserved when host disables uploads'
    );
    assert.equal(guestUploads.length, 0, 'Blocked upload must not dispatch /api/upload');

    if (captureScreenshots) {
      await guestPage.screenshot({ path: '/tmp/camera-snap-locked-preserved.png' });
    }

    // Host re-enables uploads -> retry succeeds and closes modal
    await guestPage.evaluate(() => {
      window.__emitWsEvent({
        type: 'room_settings_updated',
        roomSettings: {
          roomName: 'Studio Room',
          maxParticipants: 0,
          allowUploads: true,
          allowChat: true,
          allowClipboard: true,
          requireReceiveReview: false,
          collisionPolicy: 'auto_suffix',
        },
      });
    });
    await guestDialog.getByRole('button', { name: 'Send to Vault' }).click();
    await guestDialog.waitFor({ state: 'hidden' });
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(guestUploads.length, 1, 'Retry after re-enabling uploads should dispatch cleanly');

    console.log('CameraRapidSnap RoomDashboardApp Transfer Stage integration suite passed.');
    await guestContext.close();
  } finally {
    fs.rmSync(samplePath, { force: true });
    await browser.close();
    await viteServer.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
