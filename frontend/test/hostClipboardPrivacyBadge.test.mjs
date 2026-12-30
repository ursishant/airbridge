import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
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
    <title>Host Clipboard Privacy Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@host-clipboard-privacy-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { OfficeSecuritySettingsModal } from '/src/components/OfficeSecuritySettingsModal.tsx';

function ModalReopenHarness() {
  const [isOpen, setIsOpen] = useState(false);
  const [initialTab, setInitialTab] = useState('security');

  return React.createElement(
    'main',
    { className: 'min-h-screen p-6 space-y-4 bg-white text-zinc-900' },
    React.createElement(
      'div',
      { className: 'flex items-center gap-3' },
      React.createElement(
        'button',
        {
          type: 'button',
          'data-testid': 'open-modal-default',
          className: 'px-3 py-1.5 rounded border text-sm',
          onClick: () => {
            setInitialTab('security');
            setIsOpen(true);
          },
        },
        'Open Host Settings',
      ),
      React.createElement(
        'button',
        {
          type: 'button',
          'data-testid': 'open-modal-security-pill',
          className: 'px-3 py-1.5 rounded border text-sm',
          onClick: () => {
            setInitialTab('security');
            setIsOpen(true);
          },
        },
        'Privacy Pill',
      ),
    ),
    React.createElement(OfficeSecuritySettingsModal, {
      isOpen,
      onClose: () => setIsOpen(false),
      initialTab,
      officeSecurityEnabled: false,
      officePin: '4821',
      serverUrl: 'http://127.0.0.1:5050',
      serverInfo: {
        isHost: true,
        downloadsDir: '~/Downloads/AirBridge',
        port: 5050,
        allIps: [{ ip: '127.0.0.1', name: 'lo0' }],
        capabilities: {
          vaultDestination: true,
          roomSettings: true,
          folderPicker: false,
          networkSettings: true,
          autostart: false,
        },
      },
      roomSettings: {
        roomName: 'Studio',
        maxParticipants: 0,
        allowUploads: true,
        allowChat: true,
        allowClipboard: true,
        requireReceiveReview: false,
        collisionPolicy: 'auto_suffix',
      },
      hostClipboardPolicy: { paused: true, excludePasswords: true },
      onConfigureSecurity: async () => true,
      showToast: () => {},
    }),
  );
}

createRoot(document.getElementById('root')).render(
  React.createElement(
    LazyMotion,
    { features: domAnimation },
    React.createElement(ModalReopenHarness),
  ),
);
`;

async function main() {
  const viteCacheDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'airbridge-host-clip-vite-'),
  );
  const vite = await createServer({
    root: frontendRoot,
    cacheDir: viteCacheDir,
    server: { port: 0, strictPort: false, host: '127.0.0.1' },
    logLevel: 'silent',
    plugins: [
      {
        name: 'host-clipboard-privacy-harness',
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (req.url === '/harness-modal') {
              const html = await server.transformIndexHtml(
                '/harness-modal',
                HARNESS_HTML,
              );
              res.statusCode = 200;
              res.setHeader('Content-Type', 'text/html');
              res.end(html);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/@host-clipboard-privacy-harness') return id;
          return null;
        },
        load(id) {
          if (id === '/@host-clipboard-privacy-harness') return HARNESS_ENTRY;
          return null;
        },
      },
    ],
  });

  await vite.listen();
  const address = vite.httpServer.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const executablePath =
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ||
    (fs.existsSync('/usr/bin/google-chrome') ? '/usr/bin/google-chrome' : undefined);

  const browser = await chromium.launch({
    headless: true,
    executablePath,
    args: ['--no-sandbox', '--disable-gpu'],
  });

  try {
    // 1. Verify OfficeSecuritySettingsModal resets activeHostTab to initialTab ('security') on reopen
    const modalContext = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      serviceWorkers: 'block',
    });
    const modalPage = await modalContext.newPage();
    await modalPage.route('**/api/**', async (route) => {
      const url = route.request().url();
      if (url.includes('/api/network-settings')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            httpPort: 5050,
            httpsPort: 5443,
            httpsEnabled: false,
            interfaceFilterMode: 'none',
            interfaceFilterPatterns: [],
            transferSpeedLimitMBs: 0,
            adapters: [{ name: 'en0', ip: '192.168.1.42' }],
          }),
        });
        return;
      }
      if (url.includes('/api/office/audit')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ events: [] }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true }),
      });
    });

    await modalPage.goto(`${baseUrl}/harness-modal`, {
      waitUntil: 'domcontentloaded',
    });
    await modalPage.getByTestId('open-modal-default').click();
    const networkTab = modalPage.getByRole('tab', { name: /Network/i });
    const securityTab = modalPage.getByRole('tab', { name: /Security/i });
    await securityTab.waitFor({ state: 'visible', timeout: 10000 });
    assert.equal(await securityTab.getAttribute('aria-selected'), 'true');

    // Switch to Network tab, close modal, then reopen via privacy pill
    await networkTab.click();
    assert.equal(await networkTab.getAttribute('aria-selected'), 'true');
    await modalPage.keyboard.press('Escape');
    await securityTab.waitFor({ state: 'hidden', timeout: 5000 });

    await modalPage.getByTestId('open-modal-security-pill').click();
    await securityTab.waitFor({ state: 'visible', timeout: 5000 });
    assert.equal(
      await securityTab.getAttribute('aria-selected'),
      'true',
      'expected Security tab to be active after reopening via privacy pill',
    );
    if (process.env.CAPTURE_HOST_CLIP_SCREENSHOTS === '1') {
      await modalPage.screenshot({
        path: '/tmp/host-clipboard-security-tab.png',
      });
    }
    await modalContext.close();

    // 2. Verify RoomDashboardApp top-bar privacy badge reflects live host_clipboard_policy_updated WS events
    const appContext = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      serviceWorkers: 'block',
    });
    const appPage = await appContext.newPage();
    appPage.on('pageerror', (err) => console.error('[appPage pageerror]', err));

    await appPage.addInitScript(() => {
      try {
        localStorage.setItem('airbridge_onboarding_dismissed', '1');
      } catch {}
      const NativeWebSocket = window.WebSocket;
      window.__airbridgeWsInstances = [];
      class MockWebSocket {
        static OPEN = 1;
        static CLOSED = 3;
        constructor(url, protocols) {
          if (typeof url === 'string' && url.includes('token=')) {
            return new NativeWebSocket(url, protocols);
          }
          this.url = url;
          this.readyState = 1;
          this.listeners = new Map();
          window.__airbridgeWsInstances.push(this);
          setTimeout(() => {
            this.dispatch('open', {});
            this.dispatch('message', {
              data: JSON.stringify({
                type: 'init',
                deviceId: 'host-dev-1',
                files: [],
                clipboard: [],
                chat: [],
                devices: [
                  {
                    id: 'host-dev-1',
                    name: 'Studio Mac',
                    os: 'macOS',
                    ip: '192.168.1.42',
                    connectedAt: Date.now() - 60000,
                  },
                  {
                    id: 'peer-dev-1',
                    name: 'Pixel 9',
                    os: 'Android',
                    ip: '192.168.1.88',
                    connectedAt: Date.now() - 30000,
                  },
                ],
                roomDirectory: [],
                serverInfo: {
                  isHost: true,
                  hostname: 'Studio Mac',
                  primaryIp: '192.168.1.42',
                  url: 'http://192.168.1.42:5050',
                  port: 5050,
                  downloadsDir: '~/Downloads/AirBridge',
                  officeSecurity: { enabled: false, requireApproval: false },
                  roomSettings: {
                    roomName: 'Studio',
                    maxParticipants: 0,
                    allowUploads: true,
                    allowChat: true,
                    allowClipboard: true,
                    requireReceiveReview: false,
                    collisionPolicy: 'auto_suffix',
                  },
                  hostClipboardSync: {
                    paused: false,
                    excludePasswords: true,
                  },
                  capabilities: {
                    vaultDestination: true,
                    roomSettings: true,
                    networkSettings: true,
                  },
                },
              }),
            });
          }, 20);
        }
        addEventListener(type, cb) {
          if (!this.listeners.has(type)) this.listeners.set(type, new Set());
          this.listeners.get(type).add(cb);
        }
        removeEventListener(type, cb) {
          this.listeners.get(type)?.delete(cb);
        }
        dispatch(type, evt) {
          const handler = this[`on${type}`];
          if (typeof handler === 'function') handler(evt);
          for (const cb of this.listeners.get(type) || []) cb(evt);
        }
        send() {}
        close() {
          this.readyState = 3;
        }
      }
      window.WebSocket = MockWebSocket;
    });

    const mockPolicy = { paused: false, excludePasswords: true };
    await appPage.route('**/api/**', async (route) => {
      const url = route.request().url();
      if (url.includes('/api/clipboard/host-sync')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            paused: mockPolicy.paused,
            excludePasswords: mockPolicy.excludePasswords,
            hostClipboardSync: { ...mockPolicy },
          }),
        });
        return;
      }
      if (url.includes('/api/info')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            isHost: true,
            hostname: 'Studio Mac',
            primaryIp: '192.168.1.42',
            url: 'http://192.168.1.42:5050',
            port: 5050,
            officeSecurity: { enabled: false, requireApproval: false },
            roomSettings: { allowClipboard: true, allowChat: true, allowUploads: true },
            hostClipboardSync: { ...mockPolicy },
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
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true }),
      });
    });

    await appPage.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    const badge = appPage.getByTestId('host-clipboard-privacy-indicator');
    await badge.waitFor({ state: 'visible', timeout: 15000 });
    await appPage.waitForFunction(
      () => Array.isArray(window.__airbridgeWsInstances) && window.__airbridgeWsInstances.length > 0,
      { timeout: 10000 },
    );
    assert.equal(await badge.getAttribute('data-privacy-state'), 'protected');
    assert.match(await badge.innerText(), /Passwords filtered/);

    // Push live host_clipboard_policy_updated WS event pausing sync -> badge immediately switches to Sync paused
    mockPolicy.paused = true;
    mockPolicy.excludePasswords = true;
    await appPage.evaluate(() => {
      for (const ws of window.__airbridgeWsInstances || []) {
        ws.dispatch('message', {
          data: JSON.stringify({
            type: 'host_clipboard_policy_updated',
            paused: true,
            excludePasswords: true,
          }),
        });
      }
    });

    await appPage.waitForFunction(() => {
      const el = document.querySelector('[data-testid="host-clipboard-privacy-indicator"]');
      return el && el.getAttribute('data-privacy-state') === 'paused';
    }, { timeout: 10000 });
    assert.match(await badge.innerText(), /Sync paused/);
    assert.match(
      (await badge.getAttribute('aria-label')) || '',
      /Sync paused/,
    );
    if (process.env.CAPTURE_HOST_CLIP_SCREENSHOTS === '1') {
      await appPage.screenshot({
        path: '/tmp/host-clipboard-paused-badge.png',
      });
    }

    // Push live WS event unpausing with excludePasswords: false -> Password filter off
    mockPolicy.paused = false;
    mockPolicy.excludePasswords = false;
    await appPage.evaluate(() => {
      for (const ws of window.__airbridgeWsInstances || []) {
        ws.dispatch('message', {
          data: JSON.stringify({
            type: 'host_clipboard_policy_updated',
            paused: false,
            excludePasswords: false,
          }),
        });
      }
    });
    await appPage.waitForFunction(() => {
      const el = document.querySelector('[data-testid="host-clipboard-privacy-indicator"]');
      return el && el.getAttribute('data-privacy-state') === 'open';
    }, { timeout: 10000 });
    assert.match(await badge.innerText(), /Password filter off/);

    await appContext.close();
    console.log('hostClipboardPrivacyBadge Playwright suite passed.');
  } finally {
    await browser.close();
    await vite.close();
    fs.rmSync(viteCacheDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
