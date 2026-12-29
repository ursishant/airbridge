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
    <title>Paired Device Manager Harness</title>
  </head>
  <body class="bg-[#F5F7FA] dark:bg-[#0B0B0C] text-[#0F1115] dark:text-white">
    <div id="root"></div>
    <script type="module" src="/@paired-device-manager-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { loadLocaleCatalog } from '/src/i18n/locale.ts';
import { OfficeSecuritySettingsModal } from '/src/components/OfficeSecuritySettingsModal.tsx';

function Harness({ isHost, failDeviceId, delayMs, theme }) {
  if (theme === 'dark') {
    document.documentElement.classList.add('dark');
  } else {
    document.documentElement.classList.remove('dark');
  }

  const now = Date.now();
  const [approvedDevices, setApprovedDevices] = useState([
    'dev-online-mac',
    'dev-offline-pixel',
    'dev-orphan-device-1234569999',
  ]);
  const [kickCalls, setKickCalls] = useState([]);
  const [toasts, setToasts] = useState([]);

  const devices = [
    {
      id: 'dev-online-mac',
      name: 'MacBook Pro',
      os: 'macOS',
      ip: '192.168.1.22',
      connectedAt: now - 120000,
      lastSeenAt: now - 5000,
    },
  ];

  const roomDirectory = [
    {
      deviceId: 'dev-online-mac',
      roomAlias: 'Design MacBook',
      isPinned: false,
      lastKnownName: 'MacBook Pro',
      os: 'macOS',
      lastSeenAt: now - 5000,
      isOnline: true,
    },
    {
      deviceId: 'dev-offline-pixel',
      roomAlias: null,
      isPinned: false,
      lastKnownName: 'Pixel 9 Pro',
      os: 'Android',
      lastSeenAt: now - 2 * 60 * 60 * 1000,
      isOnline: false,
    },
  ];

  const handleKickDevice = async (deviceId, options) => {
    setKickCalls((prev) => [...prev, { deviceId, silent: Boolean(options?.silent) }]);
    if (delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    if (failDeviceId && deviceId === failDeviceId) {
      return false;
    }
    setApprovedDevices((prev) => prev.filter((id) => id !== deviceId));
    return true;
  };

  return React.createElement(
    'main',
    { className: 'min-h-screen p-6' },
    React.createElement('div', { 'data-testid': 'kick-calls-json', className: 'sr-only' }, JSON.stringify(kickCalls)),
    React.createElement('div', { 'data-testid': 'approved-json', className: 'sr-only' }, JSON.stringify(approvedDevices)),
    React.createElement('div', { 'data-testid': 'toasts-json', className: 'sr-only' }, JSON.stringify(toasts)),
    React.createElement(OfficeSecuritySettingsModal, {
      isOpen: true,
      onClose: () => {},
      officeSecurityEnabled: true,
      officePin: '4821',
      serverUrl: 'http://127.0.0.1:5050',
      serverInfo: {
        isHost,
        downloadsDir: '~/Downloads/AirBridge',
        port: 5050,
        officeSecurity: {
          enabled: true,
          requiresAuth: true,
          requireApproval: true,
          pin: '4821',
        },
        approvedDevices,
        pendingApprovalRequests: [],
        capabilities: {
          vaultDestination: false,
          roomSettings: false,
          folderPicker: false,
          networkSettings: false,
          autostart: false,
        },
      },
      devices,
      roomDirectory,
      onConfigureSecurity: async () => true,
      onApproveDevice: async () => true,
      onKickDevice: handleKickDevice,
      showToast: (msg) => setToasts((prev) => [...prev, msg]),
    })
  );
}

function App() {
  const params = new URLSearchParams(window.location.search);
  const isHost = params.get('isHost') !== 'false';
  const failDeviceId = params.get('failDeviceId') || '';
  const delayMs = Number(params.get('delayMs') || '0');
  const theme = params.get('theme') || 'dark';
  return React.createElement(Harness, { isHost, failDeviceId, delayMs, theme });
}

await loadLocaleCatalog('en');
createRoot(document.getElementById('root')).render(
  React.createElement(LazyMotion, { features: domAnimation, strict: true }, React.createElement(App))
);
`;

function createHarnessPlugin() {
  return {
    name: 'paired-device-manager-harness',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const reqPath = (req.url || '').split('?')[0];
        if (reqPath === '/__paired_device_manager_harness') {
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
      if (id === '/@paired-device-manager-harness') {
        return '\0paired-device-manager-harness';
      }
      return null;
    },
    load(id) {
      if (id === '\0paired-device-manager-harness') {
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
    ...(executablePath ? { executablePath, args: ['--no-sandbox', '--disable-gpu'] } : {}),
  });
  const captureScreenshots = process.env.CAPTURE_SCREENSHOTS === '1';

  try {
    // 1. Host view: displays online, offline, and fallback-ID approved devices; single unpair + bulk revoke
    {
      const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
      await page.route('**/api/**', (route) =>
        route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ events: [] }) })
      );
      await page.goto(`${baseUrl}/__paired_device_manager_harness?isHost=true&delayMs=120&theme=dark`, {
        waitUntil: 'networkidle',
      });

      const card = page.getByTestId('approved-devices-card');
      await card.waitFor({ state: 'visible' });
      assert.match(await page.getByTestId('approved-devices-count').textContent(), /3 devices/);

      // Check resolved names, statuses, and fallback ID
      const onlineRow = page.getByTestId('approved-device-row-dev-online-mac');
      assert.match(await onlineRow.textContent(), /Design MacBook/);
      assert.match(await onlineRow.textContent(), /Online/);
      assert.match(await onlineRow.textContent(), /macOS/);

      const offlineRow = page.getByTestId('approved-device-row-dev-offline-pixel');
      assert.match(await offlineRow.textContent(), /Pixel 9 Pro/);
      assert.match(await offlineRow.textContent(), /Offline/);
      assert.match(await offlineRow.textContent(), /Android/);
      assert.match(await offlineRow.textContent(), /Last seen 2h ago/);

      const orphanRow = page.getByTestId('approved-device-row-dev-orphan-device-1234569999');
      assert.match(await orphanRow.textContent(), /dev-orph…9999/);
      assert.match(await orphanRow.textContent(), /Offline/);
      assert.match(await orphanRow.textContent(), /Last seen unknown/);

      if (captureScreenshots) {
        await page.screenshot({ path: '/tmp/paired-device-manager-dark.png' });
      }

      // Single offline unpair with duplicate-click prevention
      const pixelUnpairBtn = page.getByTestId('unpair-device-btn-dev-offline-pixel');
      await pixelUnpairBtn.click();
      // Rapid second click should be ignored while disabled
      await pixelUnpairBtn.click({ force: true }).catch(() => {});

      await page.waitForFunction(() => {
        const el = document.querySelector('[data-testid="approved-json"]');
        return el && !JSON.parse(el.textContent || '[]').includes('dev-offline-pixel');
      });

      const callsAfterSingle = JSON.parse(await page.getByTestId('kick-calls-json').textContent());
      assert.equal(callsAfterSingle.filter((c) => c.deviceId === 'dev-offline-pixel').length, 1);

      // Online peer must remain approved
      assert.equal(await onlineRow.isVisible(), true);

      // Bulk revoke remaining offline device via ConfirmModal
      await page.getByTestId('revoke-all-offline-btn').click();
      const alertDialog = page.getByRole('alertdialog');
      await alertDialog.waitFor({ state: 'visible' });
      assert.match(await alertDialog.textContent(), /Revoke all offline devices\?/);

      if (captureScreenshots) {
        await page.screenshot({ path: '/tmp/paired-device-manager-confirm.png' });
      }

      await alertDialog.getByRole('button', { name: 'Revoke all offline' }).click();
      await alertDialog.waitFor({ state: 'hidden' });

      const approvedAfterBulk = JSON.parse(await page.getByTestId('approved-json').textContent());
      assert.deepEqual(approvedAfterBulk, ['dev-online-mac']);
      // Revoke all offline button hides once no offline devices remain
      assert.equal(await page.getByTestId('revoke-all-offline-btn').count(), 0);

      await page.close();
      console.log('  [PASS] Host single offline unpair and confirmed bulk offline revoke');
    }

    // 2. Partial failure reporting during bulk offline revoke + light mode screenshot
    {
      const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
      await page.route('**/api/**', (route) =>
        route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ events: [] }) })
      );
      await page.goto(
        `${baseUrl}/__paired_device_manager_harness?isHost=true&failDeviceId=dev-orphan-device-1234569999&theme=light`,
        { waitUntil: 'networkidle' }
      );

      await page.getByTestId('approved-devices-card').waitFor({ state: 'visible' });
      if (captureScreenshots) {
        await page.screenshot({ path: '/tmp/paired-device-manager-light.png' });
      }

      await page.getByTestId('revoke-all-offline-btn').click();
      const alertDialog = page.getByRole('alertdialog');
      await alertDialog.waitFor({ state: 'visible' });
      await alertDialog.getByRole('button', { name: 'Revoke all offline' }).click();
      await alertDialog.waitFor({ state: 'hidden' });

      const errorRegion = page.getByTestId('approved-devices-revoke-error');
      await errorRegion.waitFor({ state: 'visible' });
      const errText = await errorRegion.textContent();
      assert.match(errText, /dev-orphan-device-1234569999/);
      assert.match(errText, /Revoked 1 device\(s\), but 1 failed/);

      const remaining = JSON.parse(await page.getByTestId('approved-json').textContent());
      assert.deepEqual(remaining, ['dev-online-mac', 'dev-orphan-device-1234569999']);

      await page.close();
      console.log('  [PASS] Bulk offline revoke inline partial-failure reporting');
    }

    // 3. Non-host viewer: read-only approved devices list with zero revoke controls
    {
      const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
      await page.route('**/api/**', (route) =>
        route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ events: [] }) })
      );
      await page.goto(`${baseUrl}/__paired_device_manager_harness?isHost=false&theme=dark`, {
        waitUntil: 'networkidle',
      });

      await page.getByTestId('office-security-host-only-notice').waitFor({ state: 'visible' });
      await page.getByTestId('approved-devices-card').waitFor({ state: 'visible' });
      assert.equal(await page.getByTestId('revoke-all-offline-btn').count(), 0);
      assert.equal(await page.locator('[data-testid^="unpair-device-btn-"]').count(), 0);

      await page.close();
      console.log('  [PASS] Non-host viewer sees read-only approved devices list without revoke controls');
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
