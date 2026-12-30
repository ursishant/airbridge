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

const HARNESS_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>AirBridge URL Handoff Flows Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@url-handoff-flows-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React, { useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, MotionConfig, domAnimation } from 'framer-motion';
import '/src/index.css';
import { I18nProvider } from '/src/i18n/index.ts';
import { DeviceRemoteTools } from '/src/components/DeviceRemoteTools.tsx';
import { SendUrlToDeviceButton } from '/src/components/SendUrlToDeviceButton.tsx';
import { DockedToastPill } from '/src/components/DockedToastPill.tsx';

const DEVICES = [
  { id: 'me', name: 'My Laptop', os: 'macOS', ip: '192.168.1.10', connectedAt: 1700000000000 },
  { id: 'peer-nick', name: 'Pixel 9 Raw', os: 'Android', ip: '192.168.1.11', connectedAt: 1700000000001 },
  { id: 'peer-alias', name: 'iPad Raw', os: 'iOS', ip: '192.168.1.12', connectedAt: 1700000000002 },
];

const ROOM_DIRECTORY = [
  {
    deviceId: 'peer-nick',
    roomAlias: 'Pixel Room Alias',
    isPinned: false,
    lastKnownName: 'Pixel 9 Raw',
    os: 'Android',
    lastSeenAt: 1700000000001,
    isOnline: true,
  },
  {
    deviceId: 'peer-alias',
    roomAlias: 'Living Room iPad',
    isPinned: false,
    lastKnownName: 'iPad Raw',
    os: 'iOS',
    lastSeenAt: 1700000000002,
    isOnline: true,
  },
];

const PEER_PREFERENCES = {
  'peer-nick': {
    deviceId: 'peer-nick',
    isFavorite: true,
    nickname: 'Work Pixel 9 Pro Max Ultra',
    lastKnownName: 'Pixel 9 Raw',
    lastKnownOs: 'Android',
    pinnedAt: 1,
    lastSeenAt: 1700000000001,
  },
};

function HarnessApp() {
  const [toast, setToast] = useState(null);
  const [singlePeerMode, setSinglePeerMode] = useState(true);
  const toastPillRef = useRef(null);
  const sendCallsRef = useRef([]);
  const pendingResolversRef = useRef([]);

  const showToast = (message, type = 'info', options = {}) => {
    setToast({
      id: Date.now(),
      message,
      type,
      detail: options.detail,
      detailTitle: options.detailTitle,
      actions: options.actions,
      onDismiss: () => setToast(null),
    });
  };

  const onSendUrlToDevice = (targetDeviceId, url, targetLabel) => {
    sendCallsRef.current.push({ targetDeviceId, url, targetLabel });
    window.__sendCalls = [...sendCallsRef.current];
    return new Promise((resolve) => {
      pendingResolversRef.current.push(resolve);
      window.__pendingCount = pendingResolversRef.current.length;
    });
  };

  window.__resolveNextSend = (ok) => {
    const fn = pendingResolversRef.current.shift();
    window.__pendingCount = pendingResolversRef.current.length;
    if (fn) fn(ok);
  };
  window.__setSinglePeerMode = (flag) => setSinglePeerMode(Boolean(flag));
  window.__setToast = (nextToast) => setToast(nextToast);
  window.__sendCalls = sendCallsRef.current;
  window.__pendingCount = 0;

  const activeDevicesForButton = singlePeerMode ? DEVICES.slice(0, 2) : DEVICES;

  return React.createElement(
    LazyMotion,
    { features: domAnimation },
    React.createElement(
      MotionConfig,
      { reducedMotion: 'user' },
      React.createElement(
        I18nProvider,
        null,
        React.createElement(
          'div',
          { className: 'min-h-screen p-4 space-y-6', style: { background: 'var(--bg-primary)', color: 'var(--text-primary)' } },
          React.createElement(
            'div',
            { className: 'max-w-md mx-auto' },
            React.createElement(DockedToastPill, {
              toast,
              islandText: 'text-white',
              islandSurfaceStyle: { background: 'var(--surface)', border: '1px solid var(--border)' },
              islandCompactShadow: '0 8px 24px rgba(0,0,0,0.2)',
              toastPillRef,
              onDismissToast: () => setToast(null),
            })
          ),
          React.createElement(
            'div',
            {
              'data-testid': 'single-peer-button-container',
              className: 'max-w-xs mx-auto p-2 rounded-lg flex items-center justify-between gap-2',
              style: { background: 'var(--surface)', border: '1px solid var(--border)' },
            },
            React.createElement('span', { className: 'text-xs font-mono truncate' }, 'example.com/article'),
            React.createElement(SendUrlToDeviceButton, {
              url: 'https://example.com/article',
              devices: activeDevicesForButton,
              myDeviceId: 'me',
              isConnected: true,
              onSendUrlToDevice,
              peerPreferences: PEER_PREFERENCES,
              roomDirectory: ROOM_DIRECTORY,
              compact: true,
            })
          ),
          React.createElement(DeviceRemoteTools, {
            isConnected: true,
            devices: DEVICES,
            roomDirectory: ROOM_DIRECTORY,
            myDeviceId: 'me',
            serverInfo: { isHost: false },
            onRingDevice: () => {},
            onPingMac: () => {},
            onSendUrlToDevice,
            peerPreferences: PEER_PREFERENCES,
            showToast,
          })
        )
      )
    )
  );
}

document.documentElement.classList.add('dark');
createRoot(document.getElementById('root')).render(React.createElement(HarnessApp));
`;

function harnessPlugin() {
  return {
    name: 'url-handoff-flows-harness',
    resolveId(id) {
      if (id === '/@url-handoff-flows-harness') return id;
      return null;
    },
    load(id) {
      if (id === '/@url-handoff-flows-harness') return HARNESS_ENTRY;
      return null;
    },
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        if (req.url === '/' || req.url?.startsWith('/?')) {
          const html = await server.transformIndexHtml(req.url, HARNESS_HTML);
          res.statusCode = 200;
          res.setHeader('Content-Type', 'text/html');
          res.end(html);
          return;
        }
        next();
      });
    },
  };
}

async function run() {
  const viteServer = await createServer({
    root: frontendRoot,
    configFile: path.join(frontendRoot, 'vite.config.ts'),
    plugins: [harnessPlugin()],
    server: { host: '127.0.0.1', port: 0, strictPort: false },
    logLevel: 'silent',
  });

  await viteServer.listen();
  const address = viteServer.httpServer.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const executablePath = resolveChromiumExecutable();
  const browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
    args: ['--no-sandbox', '--disable-gpu'],
  });

  try {
    const context = await browser.newContext({
      viewport: { width: 375, height: 812 },
      serviceWorkers: 'block',
    });
    const page = await context.newPage();
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-testid="remote-url-target-select"]');

    // 1. Verify Send URL select uses local nickname > roomAlias > raw name
    const optionTexts = await page
      .locator('[data-testid="remote-url-target-select"] option')
      .allTextContents();
    assert.deepEqual(optionTexts, [
      'Work Pixel 9 Pro Max Ultra (Android)',
      'Living Room iPad (iOS)',
    ]);

    // 2. Verify single-peer SendUrlToDeviceButton displays nicknamed target visibly on mobile without overflow
    const singleBtn = page.locator('[data-testid="send-url-to-device-btn"]');
    await singleBtn.waitFor({ state: 'visible' });
    const singleBtnText = (await singleBtn.textContent())?.trim();
    assert.equal(singleBtnText, 'Send to Work Pixel 9 Pro Max Ultra');
    const overflowCheck = await page.evaluate(() => {
      const container = document.querySelector('[data-testid="single-peer-button-container"]');
      const btn = document.querySelector('[data-testid="send-url-to-device-btn"]');
      if (!container || !btn) return null;
      const cRect = container.getBoundingClientRect();
      const bRect = btn.getBoundingClientRect();
      return {
        fitsWithinContainer: bRect.right <= cRect.right + 1,
        noPageOverflow: document.documentElement.scrollWidth <= window.innerWidth + 1,
      };
    });
    assert.deepEqual(overflowCheck, { fitsWithinContainer: true, noPageOverflow: true });

    // 3. Verify DeviceRemoteTools keeps URL on invalid input & open_url_error, blocks duplicate submit while pending, clears only on true ack
    const input = page.locator('[data-testid="remote-url-input"]');
    const submitBtn = page.locator('[data-testid="remote-url-submit"]');

    await input.fill('javascript:alert(1)');
    await submitBtn.click();
    assert.equal(await input.inputValue(), 'javascript:alert(1)', 'Invalid URL must stay in input');

    await input.fill('https://example.com/retry-test');
    await submitBtn.click();
    await page.waitForFunction(() => window.__pendingCount === 1);
    assert.equal(await submitBtn.isDisabled(), true, 'Submit button must be disabled while awaiting ack');
    assert.equal(await input.inputValue(), 'https://example.com/retry-test', 'Input must remain while pending');

    // Simulate open_url_error (promise resolves false) -> input stays populated
    await page.evaluate(() => window.__resolveNextSend(false));
    await page.waitForFunction(() => window.__pendingCount === 0);
    assert.equal(await submitBtn.isDisabled(), false);
    assert.equal(await input.inputValue(), 'https://example.com/retry-test', 'Input must stay after error ack');

    // Retry and simulate open_url_sent (promise resolves true) -> input clears
    await submitBtn.click();
    await page.waitForFunction(() => window.__pendingCount === 1);
    await page.evaluate(() => window.__resolveNextSend(true));
    await page.waitForFunction(() => window.__pendingCount === 0);
    assert.equal(await input.inputValue(), '', 'Input must clear after open_url_sent ack');

    // Verify submit passed resolved nickname as targetLabel
    const sendCalls = await page.evaluate(() => window.__sendCalls);
    assert.equal(sendCalls[0].targetLabel, 'Work Pixel 9 Pro Max Ultra');

    // 4. Verify DockedToastPill renders safe native anchor for valid href and blocks javascript:/file: hrefs
    await page.evaluate(() => {
      window.__setToast({
        id: 99,
        message: 'Could not open link',
        type: 'error',
        detail: 'example.com/fallback',
        detailTitle: 'https://example.com/fallback',
        actions: [
          {
            label: 'Open Link',
            href: 'https://example.com/fallback',
            variant: 'primary',
            testId: 'url-handoff-fallback-open-link',
          },
          {
            label: 'Blocked JS',
            href: 'javascript:alert(1)',
            variant: 'secondary',
            testId: 'blocked-js-link',
          },
          {
            label: 'Blocked File',
            href: 'file:///etc/passwd',
            variant: 'secondary',
            testId: 'blocked-file-link',
          },
          {
            label: 'Copy',
            variant: 'secondary',
            testId: 'url-handoff-fallback-copy-btn',
            onClick: () => {},
          },
        ],
      });
    });

    const fallbackLink = page.locator('[data-testid="url-handoff-fallback-open-link"]');
    await fallbackLink.waitFor({ state: 'visible' });
    assert.equal(await fallbackLink.evaluate((el) => el.tagName), 'A');
    assert.equal(await fallbackLink.getAttribute('href'), 'https://example.com/fallback');
    assert.equal(await fallbackLink.getAttribute('target'), '_blank');
    assert.equal(await fallbackLink.getAttribute('rel'), 'noopener noreferrer');
    assert.equal(await page.locator('[data-testid="blocked-js-link"]').count(), 0);
    assert.equal(await page.locator('[data-testid="blocked-file-link"]').count(), 0);
    assert.equal(await page.locator('[data-testid="url-handoff-fallback-copy-btn"]').count(), 1);

    if (captureScreenshots) {
      await page.screenshot({ path: '/tmp/url-handoff-mobile.png', fullPage: true });
    }

    // 5. Verify multi-peer menu uses local nickname and room alias on desktop viewport
    await page.setViewportSize({ width: 1024, height: 768 });
    await page.evaluate(() => window.__setSinglePeerMode(false));
    await singleBtn.click();
    const menu = page.locator('[data-testid="send-url-device-menu"]');
    await menu.waitFor({ state: 'visible' });
    const nickItemText = await page.locator('[data-testid="send-url-target-peer-nick"]').textContent();
    const aliasItemText = await page.locator('[data-testid="send-url-target-peer-alias"]').textContent();
    assert.ok(nickItemText?.includes('Work Pixel 9 Pro Max Ultra'));
    assert.ok(aliasItemText?.includes('Living Room iPad'));

    if (captureScreenshots) {
      await page.screenshot({ path: '/tmp/url-handoff-desktop.png', fullPage: true });
    }

    await context.close();
    console.log('PASS urlHandoffFlows.test.mjs');
  } finally {
    await browser.close();
    await viteServer.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
