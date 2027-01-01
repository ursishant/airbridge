import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import AxeBuilder from '@axe-core/playwright';
import { chromium } from 'playwright';
import { createServer } from 'vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND_DIR = path.resolve(__dirname, '..');
const SCREENSHOT_DIR = process.env.HTTPS_SWITCH_SCREENSHOT_DIR || '';

const HARNESS_HTML = `<!doctype html>
<html lang="en" class="dark">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>HTTPS Switch & Security TLS Trust Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/https-switch-harness.js"></script>
  </body>
</html>`;

const HARNESS_JS = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { I18nProvider } from '/src/i18n/index.ts';
import { TransferManagerProvider } from '/src/contexts/TransferManagerContext.tsx';
import { HttpsSwitchModal } from '/src/components/HttpsSwitchModal.tsx';
import { SecurityTabPanel } from '/src/components/SecurityTabPanel.tsx';
import { FileTransfer } from '/src/components/FileTransfer.tsx';

const params = new URLSearchParams(window.location.search);
const mode = params.get('mode') || 'modal';
const theme = params.get('theme') || 'dark';
const activeTransfers = params.get('activeTransfers') === '1';
const blockConfirm = params.get('blockConfirm') === '1';
const isHost = params.get('host') !== '0';

if (theme === 'light') {
  document.documentElement.classList.remove('dark');
} else {
  document.documentElement.classList.add('dark');
}

window.__httpsSwitchEvents = [];

const serverInfo = {
  primaryIp: '192.168.1.42',
  port: 5050,
  httpsPort: 5443,
  localHostname: 'airbridge.local',
  mdnsUrl: 'http://airbridge.local:5050',
  mdnsHttpsUrl: 'https://airbridge.local:5443',
  mdnsActive: true,
  tlsFingerprint: 'AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99',
  isHost,
  allIps: [{ interface: 'en0', address: '192.168.1.42', isWifi: true }],
};

function Harness() {
  const [modalOpen, setModalOpen] = React.useState(true);
  const [copiedFp, setCopiedFp] = React.useState(false);

  if (mode === 'security') {
    return React.createElement(
      LazyMotion,
      { features: domAnimation },
      React.createElement(
        I18nProvider,
        null,
        React.createElement(
          'main',
          {
            className: 'min-h-screen p-5 max-w-2xl mx-auto',
            style: { background: 'var(--bg-canvas)', color: 'var(--text-primary)' },
          },
          React.createElement(SecurityTabPanel, {
            shouldReduceMotion: true,
            isHost,
            serverInfo,
            officePin: '1234',
            customPin: '',
            localEnabled: true,
            localRequireApproval: false,
            localRequireReceiveReview: false,
            defaultFolderInput: '',
            isSavingDefaultFolder: false,
            defaultFolderError: '',
            customLimit: '0',
            approvingId: null,
            isGeneratingPin: false,
            copiedPin: false,
            copiedLink: false,
            copiedFingerprint: copiedFp,
            auditState: { loading: false, error: null, events: [] },
            auditViewState: 'empty',
            isSavingSettings: false,
            isChangingPin: false,
            isSavingLimit: false,
            isRotatingSessions: false,
            isUpdatingHostClipboardPolicy: false,
            showHostClipboardPolicyDetails: false,
            hostClipboardStatus: null,
            hostClipboardPolicy: 'allow',
            hostClipboardSync: null,
            hostClipboardFeedback: null,
            roomSettings: {
              roomName: 'Studio Room',
              maxDevices: 0,
              allowUploads: true,
              allowClipboard: true,
              allowChat: true,
              requireApproval: false,
              requireReceiveReview: false,
              collisionPolicy: 'rename',
            },
            devices: [],
            onToggleOfficeMode: () => {},
            onToggleApproval: () => {},
            onToggleReceiveReview: () => {},
            onDefaultFolderInputChange: () => {},
            onApplyDefaultFolder: () => {},
            onResetDefaultFolder: () => {},
            onCustomLimitChange: () => {},
            onSaveCustomLimit: () => {},
            onApproveDevice: () => {},
            onRejectDevice: () => {},
            onCustomPinChange: () => {},
            onSaveCustomPin: () => {},
            onGenerateRandomPin: () => {},
            onCopyPin: () => {},
            onCopyLink: () => {},
            onCopyFingerprint: () => setCopiedFp(true),
            onRotateSessions: () => {},
            onRefreshAuditEvents: () => {},
            onToggleHostClipboardPolicyDetails: () => {},
            onUpdateHostClipboardPolicy: () => {},
            onToggleHostClipboardSync: () => {},
          })
        )
      )
    );
  }

  if (mode === 'filetransfer') {
    return React.createElement(
      LazyMotion,
      { features: domAnimation },
      React.createElement(
        I18nProvider,
        null,
        React.createElement(
          TransferManagerProvider,
          { showToast: () => {} },
          React.createElement(
            'main',
            {
              className: 'min-h-screen p-4 max-w-4xl mx-auto',
              style: { background: 'var(--bg-canvas)', color: 'var(--text-primary)' },
            },
            React.createElement(FileTransfer, {
              isMac: false,
              isWindows: false,
              files: [],
              onOptimisticRemove: () => {},
              onRefreshFiles: () => {},
              autoReceiveDrops: false,
              onToggleAutoReceiveDrops: () => {},
              mobileTurboParallel: false,
              onToggleMobileTurboParallel: () => {},
              serverInfo,
              roomSettings: {
                roomName: 'Studio Room',
                maxDevices: 0,
                allowUploads: true,
                allowClipboard: true,
                allowChat: true,
                requireApproval: false,
                requireReceiveReview: false,
                collisionPolicy: 'rename',
              },
              showToast: () => {},
            })
          )
        )
      )
    );
  }

  return React.createElement(
    LazyMotion,
    { features: domAnimation },
    React.createElement(
      I18nProvider,
      null,
      React.createElement(
        'main',
        {
          className: 'min-h-screen p-4',
          style: { background: 'var(--bg-canvas)', color: 'var(--text-primary)' },
        },
        React.createElement(
          'button',
          {
            type: 'button',
            'data-testid': 'reopen-https-modal-btn',
            onClick: () => setModalOpen(true),
            className: 'ab-btn ab-btn-primary px-3 py-2 text-xs',
          },
          'Open Switch Modal'
        ),
        React.createElement(HttpsSwitchModal, {
          isOpen: modalOpen,
          hasActiveTransfers: activeTransfers,
          certDownloadHref: '/api/office/tls-cert',
          profileDownloadHref: '/api/office/tls-cert?format=mobileconfig',
          onConfirm: () => {
            if (blockConfirm) {
              window.__httpsSwitchEvents.push('blocked');
              return false;
            }
            window.__httpsSwitchEvents.push('confirmed');
            return true;
          },
          onClose: () => {
            window.__httpsSwitchEvents.push('closed');
            setModalOpen(false);
          },
        })
      )
    )
  );
}

createRoot(document.getElementById('root')).render(React.createElement(Harness));
`;

const vite = await createServer({
  root: FRONTEND_DIR,
  configFile: path.join(FRONTEND_DIR, 'vite.config.ts'),
  logLevel: 'silent',
  server: { port: 0, strictPort: false, hmr: false },
  plugins: [
    {
      name: 'https-switch-harness',
      resolveId(id) {
        if (id === '/https-switch-harness.js') return '\0https-switch-harness.js';
      },
      load(id) {
        if (id === '\0https-switch-harness.js') return HARNESS_JS;
      },
      configureServer(server) {
        server.middlewares.use(async (req, res, next) => {
          const urlPath = (req.url || '').split('?')[0];
          if (urlPath === '/https-switch-harness.html') {
            const html = await server.transformIndexHtml(req.url || '/https-switch-harness.html', HARNESS_HTML);
            res.statusCode = 200;
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            res.end(html);
            return;
          }
          next();
        });
      },
    },
  ],
});

await vite.listen();
const address = vite.httpServer?.address();
const baseUrl =
  typeof address === 'object' && address
    ? `http://127.0.0.1:${address.port}`
    : 'http://127.0.0.1:5173';

const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined;
const browser = await chromium.launch({
  headless: true,
  executablePath,
  args: ['--no-sandbox', '--disable-gpu'],
});

try {
  // 1. SecurityTabPanel exposes cert download + Trust Setup drawer for both host and paired remote client
  for (const role of [
    { label: 'host', hostParam: '1', theme: 'dark' },
    { label: 'remote', hostParam: '0', theme: 'light' },
  ]) {
    const ctx = await browser.newContext({
      viewport: { width: 1280, height: 860 },
      serviceWorkers: 'block',
      reducedMotion: 'reduce',
    });
    const page = await ctx.newPage();
    await page.goto(
      `${baseUrl}/https-switch-harness.html?mode=security&host=${role.hostParam}&theme=${role.theme}`,
      { waitUntil: 'domcontentloaded' },
    );

    const installLink = page.getByTestId('tls-cert-install-link');
    await installLink.waitFor({ state: 'visible' });
    const href = await installLink.getAttribute('href');
    assert.ok(
      href && href.endsWith('/api/office/tls-cert'),
      `Expected SecurityTabPanel (${role.label}) cert download href ending with /api/office/tls-cert, got ${href}`,
    );
    assert.equal(await installLink.getAttribute('download'), null);

    const trustToggle = page.getByTestId('tls-trust-drawer-toggle');
    await trustToggle.waitFor({ state: 'visible' });
    await trustToggle.click();
    await page.getByTestId('tls-trust-drawer').waitFor({ state: 'visible' });
    await page.getByTestId('tls-trust-os-ios').click();
    const iosHref = await page.getByTestId('tls-trust-drawer-install-link').getAttribute('href');
    assert.ok(
      iosHref && iosHref.endsWith('/api/office/tls-cert?format=mobileconfig'),
      `Expected SecurityTabPanel (${role.label}) iOS href ending with /api/office/tls-cert?format=mobileconfig, got ${iosHref}`,
    );

    if (SCREENSHOT_DIR && role.label === 'host') {
      fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
      await page.getByTestId('tls-fingerprint-card').screenshot({
        path: path.join(SCREENSHOT_DIR, 'security-tab-tls-trust-dark.png'),
      });
    }
    await ctx.close();
  }

  // 2. HttpsSwitchModal compact mobile layout (375x667), OS switching, cancel/confirm, active-transfer guard, and axe checks
  for (const theme of ['dark', 'light']) {
    const mobileCtx = await browser.newContext({
      viewport: { width: 375, height: 667 },
      userAgent:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
      serviceWorkers: 'block',
      reducedMotion: 'reduce',
    });
    const page = await mobileCtx.newPage();
    await page.goto(`${baseUrl}/https-switch-harness.html?mode=modal&theme=${theme}`, {
      waitUntil: 'domcontentloaded',
    });

    const confirmBtn = page.getByTestId('https-switch-confirm-btn');
    await confirmBtn.waitFor({ state: 'visible' });

    // Trust setup starts collapsed and primary Switch to HTTPS CTA stays visible without scrolling on 375x667
    assert.equal(await page.getByTestId('https-switch-trust-drawer').count(), 0);
    const confirmBox = await confirmBtn.boundingBox();
    assert.ok(confirmBox, 'Expected confirm button bounding box');
    assert.ok(
      confirmBox.y + confirmBox.height <= 667,
      `Expected primary Switch to HTTPS button to stay visible without scrolling on 375x667 (${theme}), bottom=${confirmBox.y + confirmBox.height}`,
    );

    // Default iOS download link uses .mobileconfig without forced download attribute
    const certLink = page.getByTestId('https-switch-cert-download-link');
    assert.equal(await certLink.getAttribute('href'), '/api/office/tls-cert?format=mobileconfig');
    assert.equal(await certLink.getAttribute('download'), null);

    if (SCREENSHOT_DIR && theme === 'dark') {
      fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
      await page.screenshot({
        path: path.join(SCREENSHOT_DIR, 'https-switch-modal-mobile-compact-dark.png'),
      });
    }

    // Expand Trust Setup and switch between iOS, Android, and Desktop tabs
    const trustToggle = page.getByTestId('https-switch-trust-toggle');
    assert.equal(await trustToggle.getAttribute('aria-expanded'), 'false');
    await trustToggle.click();
    const drawer = page.getByTestId('https-switch-trust-drawer');
    await drawer.waitFor({ state: 'visible' });
    assert.equal(await trustToggle.getAttribute('aria-expanded'), 'true');
    assert.equal(await page.getByTestId('https-switch-trust-os-ios').getAttribute('aria-pressed'), 'true');
    assert.ok(((await page.getByTestId('https-switch-trust-steps').textContent()) || '').includes('Certificate Trust Settings'));

    if (SCREENSHOT_DIR) {
      fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
      await page.screenshot({
        path: path.join(SCREENSHOT_DIR, `https-switch-modal-mobile-expanded-${theme}.png`),
      });
    }

    // Switch to Android -> href becomes /api/office/tls-cert and steps update
    await page.getByTestId('https-switch-trust-os-android').click();
    assert.equal(await page.getByTestId('https-switch-trust-os-android').getAttribute('aria-pressed'), 'true');
    assert.equal(await certLink.getAttribute('href'), '/api/office/tls-cert');
    assert.ok(((await page.getByTestId('https-switch-trust-steps').textContent()) || '').includes('Encryption & credentials'));

    // Switch to Desktop -> href stays /api/office/tls-cert and steps update
    await page.getByTestId('https-switch-trust-os-desktop').click();
    assert.equal(await page.getByTestId('https-switch-trust-os-desktop').getAttribute('aria-pressed'), 'true');
    assert.equal(await certLink.getAttribute('href'), '/api/office/tls-cert');
    assert.ok(((await page.getByTestId('https-switch-trust-steps').textContent()) || '').includes('Keychain Access'));

    // Switch back to iOS -> href updates back to .mobileconfig
    await page.getByTestId('https-switch-trust-os-ios').click();
    assert.equal(await certLink.getAttribute('href'), '/api/office/tls-cert?format=mobileconfig');

    const axeResults = await new AxeBuilder({ page })
      .include('[role="dialog"]')
      .withRules(['aria-allowed-attr', 'color-contrast'])
      .analyze();
    assert.deepEqual(
      axeResults.violations,
      [],
      `Expected zero axe violations in HttpsSwitchModal (${theme}), got: ${JSON.stringify(axeResults.violations, null, 2)}`,
    );

    // Cancel closes without confirming
    await page.getByTestId('https-switch-cancel-btn').click();
    await page.waitForFunction(() => !document.querySelector('[data-testid="https-switch-confirm-btn"]'));
    assert.deepEqual(await page.evaluate(() => window.__httpsSwitchEvents), ['closed']);

    // Reopen and confirm immediately without expanding Trust Setup
    await page.getByTestId('reopen-https-modal-btn').click();
    await page.getByTestId('https-switch-confirm-btn').waitFor({ state: 'visible' });
    assert.equal(await page.getByTestId('https-switch-trust-drawer').count(), 0);
    await page.getByTestId('https-switch-confirm-btn').click();
    assert.deepEqual(await page.evaluate(() => window.__httpsSwitchEvents), ['closed', 'confirmed', 'closed']);

    await mobileCtx.close();
  }

  // 3. Active-transfer guard blocks confirmation both when disabled and when onConfirm returns false
  {
    const guardCtx = await browser.newContext({
      viewport: { width: 1280, height: 860 },
      serviceWorkers: 'block',
      reducedMotion: 'reduce',
    });
    const page = await guardCtx.newPage();

    await page.goto(`${baseUrl}/https-switch-harness.html?mode=modal&activeTransfers=1`, {
      waitUntil: 'domcontentloaded',
    });
    await page.getByTestId('https-switch-error').waitFor({ state: 'visible' });
    assert.equal(await page.getByTestId('https-switch-confirm-btn').isDisabled(), true);

    await page.goto(`${baseUrl}/https-switch-harness.html?mode=modal&blockConfirm=1`, {
      waitUntil: 'domcontentloaded',
    });
    await page.getByTestId('https-switch-confirm-btn').click();
    await page.getByTestId('https-switch-error').waitFor({ state: 'visible' });
    assert.deepEqual(await page.evaluate(() => window.__httpsSwitchEvents), ['blocked']);

    await guardCtx.close();
  }

  // 4. FileTransfer idle HTTP upgrade banner and vault options menu both open HttpsSwitchModal
  {
    const ftCtx = await browser.newContext({
      viewport: { width: 1280, height: 860 },
      serviceWorkers: 'block',
      reducedMotion: 'reduce',
    });
    const page = await ftCtx.newPage();
    page.on('pageerror', (err) => {
      console.error('[filetransfer pageerror]', err);
    });
    await page.route('**/api/**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) });
    });

    await page.goto(`${baseUrl}/https-switch-harness.html?mode=filetransfer&theme=dark`, {
      waitUntil: 'domcontentloaded',
    });

    // Trigger 1: Idle HTTP upgrade banner
    await page.getByTestId('http-upgrade-https-banner').waitFor({ state: 'visible' });
    await page.getByTestId('banner-switch-to-https-btn').click();
    await page.getByTestId('https-switch-trust-card').waitFor({ state: 'visible' });
    await page.getByTestId('https-switch-cancel-btn').click();
    await page.waitForFunction(() => !document.querySelector('[data-testid="https-switch-trust-card"]'));

    // Trigger 2: Vault options menu
    await page.getByRole('button', { name: /More vault options/i }).click();
    await page.getByTestId('vault-switch-to-https-btn').waitFor({ state: 'visible' });
    await page.getByTestId('vault-switch-to-https-btn').click();
    await page.getByTestId('https-switch-trust-card').waitFor({ state: 'visible' });
    await page.getByTestId('https-switch-cancel-btn').click();

    await ftCtx.close();
  }

  console.log('[PASS] SecurityTabPanel TLS trust setup and FileTransfer HttpsSwitchModal tests');
} finally {
  await browser.close();
  await vite.close();
}
