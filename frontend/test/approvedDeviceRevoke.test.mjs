import assert from 'node:assert/strict';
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
    <title>Approved Device Revoke Harness</title>
  </head>
  <body class="bg-[#F5F5F7] dark:bg-[#0B0B0C] text-[#0F1115] dark:text-white">
    <div id="root"></div>
    <script type="module" src="/@approved-device-revoke-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { I18nProvider } from '/src/i18n/index.ts';
import { OfficeSecuritySettingsModal } from '/src/components/OfficeSecuritySettingsModal.tsx';

function Harness({ isHost, initialApproved, failNextDeviceId, delayMs, theme }) {
  const [approvedDevices, setApprovedDevices] = useState(initialApproved);
  const [kickCalls, setKickCalls] = useState([]);
  const [toasts, setToasts] = useState([]);
  const [failOnceId, setFailOnceId] = useState(failNextDeviceId || '');

  React.useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
  }, [theme]);

  const handleKickDevice = async (deviceId) => {
    setKickCalls((prev) => [...prev, deviceId]);
    if (delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    if (failOnceId && failOnceId === deviceId) {
      setFailOnceId('');
      setToasts((prev) => [...prev, 'Failed to remove participant']);
      return false;
    }
    setApprovedDevices((prev) => prev.filter((id) => id !== deviceId));
    setToasts((prev) => [...prev, 'Participant removed from room']);
    return true;
  };

  return React.createElement(
    I18nProvider,
    null,
    React.createElement(
      LazyMotion,
      { features: domAnimation },
      React.createElement(
        'main',
        { className: 'min-h-screen p-6' },
        React.createElement(
          'div',
          { 'data-testid': 'kick-calls-json', className: 'sr-only' },
          JSON.stringify(kickCalls)
        ),
        React.createElement(
          'div',
          { 'data-testid': 'toasts-json', className: 'sr-only' },
          JSON.stringify(toasts)
        ),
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
              requiresAuth: false,
              requireApproval: true,
              pin: '4821',
            },
            approvedDevices,
            pendingApprovalRequests: [],
            capabilities: {
              vaultDestination: false,
              roomSettings: false,
              networkSettings: false,
              autostart: false,
            },
          },
          devices: [
            { id: 'dev_online_pixel', name: 'Pixel 9 Pro' },
          ],
          onConfigureSecurity: async () => true,
          onApproveDevice: async () => true,
          onKickDevice: handleKickDevice,
          showToast: (msg) => setToasts((prev) => [...prev, msg]),
        })
      )
    )
  );
}

const params = new URLSearchParams(window.location.search);
const isHost = params.get('host') !== '0';
const mode = params.get('mode') || 'default';
const theme = params.get('theme') || 'light';
const delayMs = Number(params.get('delay') || '0');
const failNextDeviceId = params.get('fail') || '';

const initialApproved =
  mode === 'empty'
    ? []
    : mode === 'many'
      ? [
          'dev_online_pixel',
          '550e8400-e29b-41d4-a716-446655440000',
          'dev_offline_ipad_01',
          'dev_offline_macbook_02',
          'dev_offline_linux_03',
          'dev_offline_windows_04',
        ]
      : [
          'dev_online_pixel',
          '550e8400-e29b-41d4-a716-446655440000',
          'dev_offline_ipad_01',
        ];

createRoot(document.getElementById('root')).render(
  React.createElement(Harness, {
    isHost,
    initialApproved,
    failNextDeviceId,
    delayMs,
    theme,
  })
);
`;

async function run() {
  const server = await createServer({
    root: frontendRoot,
    configFile: path.join(frontendRoot, 'vite.config.ts'),
    server: { port: 0, strictPort: false, host: '127.0.0.1' },
    logLevel: 'silent',
    plugins: [
      {
        name: 'approved-device-revoke-harness',
        configureServer(srv) {
          srv.middlewares.use(async (req, res, next) => {
            if (req.url && req.url.startsWith('/__approved-device-revoke')) {
              const transformed = await srv.transformIndexHtml(req.url, HARNESS_HTML);
              res.statusCode = 200;
              res.setHeader('Content-Type', 'text/html; charset=utf-8');
              res.end(transformed);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/@approved-device-revoke-harness') return id;
          return null;
        },
        load(id) {
          if (id === '/@approved-device-revoke-harness') return HARNESS_ENTRY;
          return null;
        },
      },
    ],
  });

  await server.listen();
  const address = server.httpServer.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
      ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH }
      : {}),
  });

  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    page.on('pageerror', (err) => console.error('[pageerror]', err));
    page.on('console', (msg) => {
      if (msg.type() === 'error') console.error('[console.error]', msg.text());
    });

    // Stub host modal API requests so modal opens cleanly without console errors
    await page.route('**/api/**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ events: [], ok: true }),
      })
    );

    // 1. Host sees approved devices (live peer name + truncated offline IDs) and can revoke offline device
    await page.goto(`${baseUrl}/__approved-device-revoke?host=1&delay=250&theme=light`, {
      waitUntil: 'networkidle',
    });

    const card = page.getByTestId('approved-devices-card');
    await card.waitFor({ state: 'visible' });
    assert.ok(await page.getByTestId('approved-device-row-dev_online_pixel').isVisible());
    assert.ok(await page.getByText('Pixel 9 Pro').isVisible());
    assert.ok(
      await page.getByTestId('approved-device-row-550e8400-e29b-41d4-a716-446655440000').isVisible()
    );
    assert.ok(await page.getByText('550e8400-e29…5440000').isVisible());

    if (process.env.CAPTURE_SCREENSHOTS === '1') {
      await page.screenshot({ path: '/tmp/approved-devices-light.png' });
    }

    const offlineRevokeBtn = page.getByRole('button', {
      name: 'Revoke access for 550e8400-e29…5440000',
    });
    const onlineRevokeBtn = page.getByRole('button', {
      name: 'Revoke access for Pixel 9 Pro',
    });

    await offlineRevokeBtn.click();
    // Per-row disabled loading state while in flight; other row stays enabled
    assert.equal(await offlineRevokeBtn.isDisabled(), true);
    assert.equal(await onlineRevokeBtn.isDisabled(), false);

    // After completion, offline device is removed and online peer remains
    await page
      .getByTestId('approved-device-row-550e8400-e29b-41d4-a716-446655440000')
      .waitFor({ state: 'detached' });
    assert.ok(await page.getByTestId('approved-device-row-dev_online_pixel').isVisible());
    const kickCalls = JSON.parse(await page.getByTestId('kick-calls-json').textContent());
    assert.deepEqual(kickCalls, ['550e8400-e29b-41d4-a716-446655440000']);
    console.log('PASS: Host revokes offline approved device inline with per-row loading state');

    // 2. Failed revocation re-enables button and leaves device in list for retry
    await page.goto(
      `${baseUrl}/__approved-device-revoke?host=1&fail=dev_offline_ipad_01&delay=100&theme=dark`,
      { waitUntil: 'networkidle' }
    );
    const ipadRevokeBtn = page.getByRole('button', {
      name: 'Revoke access for dev_offline_ipad_01',
    });
    await ipadRevokeBtn.waitFor({ state: 'visible' });

    if (process.env.CAPTURE_SCREENSHOTS === '1') {
      await page.screenshot({ path: '/tmp/approved-devices-dark.png' });
    }

    await ipadRevokeBtn.click();
    await page.waitForTimeout(200);
    // Still present and re-enabled after failure
    assert.ok(await page.getByTestId('approved-device-row-dev_offline_ipad_01').isVisible());
    assert.equal(await ipadRevokeBtn.isDisabled(), false);

    // Retry succeeds
    await ipadRevokeBtn.click();
    await page.getByTestId('approved-device-row-dev_offline_ipad_01').waitFor({ state: 'detached' });
    console.log('PASS: Failed revocation re-enables Revoke button and allows retry');

    // 3. Empty state label shown when approvedDevices is empty
    await page.goto(`${baseUrl}/__approved-device-revoke?host=1&mode=empty`, {
      waitUntil: 'networkidle',
    });
    await page.getByTestId('approved-devices-empty').waitFor({ state: 'visible' });
    assert.equal(
      (await page.getByTestId('approved-devices-empty').textContent()).trim(),
      'No approved devices yet.'
    );
    console.log('PASS: Empty approved-devices list shows localized empty state');

    // 4. Non-host users cannot see or invoke Revoke controls
    await page.goto(`${baseUrl}/__approved-device-revoke?host=0`, {
      waitUntil: 'networkidle',
    });
    await page.getByTestId('approved-devices-card').waitFor({ state: 'visible' });
    assert.equal(await page.getByRole('button', { name: /Revoke access for/i }).count(), 0);
    console.log('PASS: Non-host users cannot see per-device Revoke controls');

    // 5. Scrollable list caps height so Room PIN section stays visible
    await page.goto(`${baseUrl}/__approved-device-revoke?host=1&mode=many`, {
      waitUntil: 'networkidle',
    });
    const scrollRegion = page.getByRole('region', { name: 'Approved devices list' });
    await scrollRegion.waitFor({ state: 'visible' });
    const metrics = await scrollRegion.evaluate((el) => ({
      clientHeight: el.clientHeight,
      scrollHeight: el.scrollHeight,
    }));
    assert.ok(
      metrics.clientHeight <= 160,
      `Expected capped height <= 160px, got ${metrics.clientHeight}px`
    );
    assert.ok(
      metrics.scrollHeight > metrics.clientHeight,
      `Expected scrollable overflow (scrollHeight=${metrics.scrollHeight} > clientHeight=${metrics.clientHeight})`
    );
    assert.ok(await page.getByText('4821').isVisible());
    console.log('PASS: Inline approved-device list caps height with vertical scrolling');

    await context.close();
  } finally {
    await browser.close();
    await server.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
