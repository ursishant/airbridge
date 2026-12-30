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
    <title>AirBridge URL Handoff Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@url-handoff-harness.tsx"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React, { useState, useCallback, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, MotionConfig, domAnimation } from 'framer-motion';
import '/src/index.css';
import { I18nProvider } from '/src/i18n/index.ts';
import { DeviceRemoteTools } from '/src/components/DeviceRemoteTools.tsx';
import { SendUrlToDeviceButton } from '/src/components/SendUrlToDeviceButton.tsx';
import { DockedToastPill } from '/src/components/DockedToastPill.tsx';
import { handleIncomingOpenUrlRequest } from '/src/utils/urlHandoff.ts';

const ME = { id: 'dev-host', name: 'Linux Host', os: 'Linux', ip: '192.168.1.2', connectedAt: 1, battery: null };
const PEER_ONE = { id: 'dev-phone', name: 'iPhone 15', os: 'iOS', ip: '192.168.1.3', connectedAt: 2, battery: 82 };
const PEER_TWO = { id: 'dev-tablet', name: 'Galaxy Tab', os: 'Android', ip: '192.168.1.4', connectedAt: 3, battery: 70 };

const ROOM_DIRECTORY = [
  { deviceId: 'dev-phone', roomAlias: 'Pocket Phone', isPinned: false, lastKnownName: 'iPhone 15', os: 'iOS', lastSeenAt: 2, isOnline: true, battery: 82, ip: '192.168.1.3' },
  { deviceId: 'dev-tablet', roomAlias: 'Studio Tablet', isPinned: false, lastKnownName: 'Galaxy Tab', os: 'Android', lastSeenAt: 3, isOnline: true, battery: 70, ip: '192.168.1.4' },
];

const PEER_PREFERENCES = {
  'dev-phone': {
    deviceId: 'dev-phone',
    isFavorite: true,
    nickname: 'Desk iPhone',
    lastKnownName: 'iPhone 15',
    lastKnownOs: 'iOS',
    pinnedAt: 100,
    lastSeenAt: 200,
  },
};

function HarnessApp() {
  const [activeToast, setActiveToast] = useState(null);
  const [sendResult, setSendResult] = useState(true);
  const [singlePeerMode, setSinglePeerMode] = useState(false);

  useEffect(() => {
    document.documentElement.classList.add('dark');
  }, []);

  const showToast = useCallback((message, type = 'info', options = {}) => {
    setActiveToast({
      id: Date.now() + Math.random(),
      message,
      type,
      detail: options?.detail,
      detailTitle: options?.detailTitle,
      actions: options?.actions,
    });
  }, []);

  const handleSendUrl = useCallback(async (targetDeviceId, url, targetLabel) => {
    window.__SENT_CALLS = window.__SENT_CALLS || [];
    window.__SENT_CALLS.push({ targetDeviceId, url, targetLabel });
    await new Promise((r) => setTimeout(r, 15));
    return sendResult;
  }, [sendResult]);

  useEffect(() => {
    window.__HARNESS = {
      setSendResult: (val) => setSendResult(Boolean(val)),
      setSinglePeerMode: (val) => setSinglePeerMode(Boolean(val)),
      triggerIncomingUrl: () => {
        handleIncomingOpenUrlRequest({
          data: {
            fromId: 'dev-phone',
            fromName: 'iPhone 15',
            targetDeviceId: 'dev-host',
            url: 'https://example.com/handoff',
          },
          myDeviceId: 'dev-host',
          devices: [ME, PEER_ONE, PEER_TWO],
          peerPreferences: PEER_PREFERENCES,
          roomDirectory: ROOM_DIRECTORY,
          getActiveLocale: () => 'en',
          getServerInfo: () => ({ isHost: true, capabilities: { openUrl: true } }),
          showToast,
        });
      },
    };
  }, [showToast]);

  const activeDevices = singlePeerMode ? [ME, PEER_ONE] : [ME, PEER_ONE, PEER_TWO];

  return React.createElement(
    'div',
    {
      className: 'min-h-screen p-4 space-y-6',
      style: { background: 'var(--bg)', color: 'var(--text-primary)' },
    },
    React.createElement(
      'div',
      { className: 'max-w-3xl mx-auto space-y-4' },
      React.createElement(
        'div',
        {
          className: 'ab-card-flush p-3 flex items-center justify-between gap-2',
          'data-testid': 'chat-url-bar-demo',
        },
        React.createElement('span', { className: 'text-xs font-mono truncate' }, 'example.com/article'),
        React.createElement(
          'div',
          { className: 'flex items-center gap-1.5 shrink-0' },
          React.createElement(SendUrlToDeviceButton, {
            url: 'https://example.com/article',
            devices: activeDevices,
            roomDirectory: ROOM_DIRECTORY,
            peerPreferences: PEER_PREFERENCES,
            myDeviceId: ME.id,
            isConnected: true,
            onSendUrlToDevice: handleSendUrl,
            compact: true,
          })
        )
      ),
      React.createElement(DeviceRemoteTools, {
        isConnected: true,
        devices: activeDevices,
        roomDirectory: ROOM_DIRECTORY,
        myDeviceId: ME.id,
        serverInfo: { isHost: true, os: 'Linux', capabilities: { openUrl: true } },
        onRingDevice: () => {},
        onPingMac: () => {},
        onSendUrlToDevice: handleSendUrl,
        peerPreferences: PEER_PREFERENCES,
        showToast,
      })
    ),
    activeToast
      ? React.createElement(
          'div',
          { className: 'fixed bottom-4 left-1/2 -translate-x-1/2 z-50 w-full max-w-md px-3' },
          React.createElement(DockedToastPill, {
            toast: activeToast,
            onDismiss: () => setActiveToast(null),
          })
        )
      : null
  );
}

createRoot(document.getElementById('root')).render(
  React.createElement(
    I18nProvider,
    null,
    React.createElement(
      LazyMotion,
      { features: domAnimation },
      React.createElement(MotionConfig, { reducedMotion: 'user' }, React.createElement(HarnessApp))
    )
  )
);
`;

async function run() {
  const vite = await createServer({
    root: frontendRoot,
    configFile: path.join(frontendRoot, 'vite.config.ts'),
    server: { port: 0, host: '127.0.0.1', strictPort: false, hmr: false },
    logLevel: 'silent',
    plugins: [
      {
        name: 'url-handoff-harness',
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            const urlPath = (req.url || '').split('?')[0];
            if (urlPath === '/__harness') {
              const transformed = await server.transformIndexHtml(req.url, HARNESS_HTML);
              res.statusCode = 200;
              res.setHeader('Content-Type', 'text/html');
              res.end(transformed);
              return;
            }
            if (urlPath === '/api/open-url' && req.method === 'POST') {
              res.statusCode = 500;
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify({ error: 'Host browser open failed' }));
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/@url-handoff-harness.tsx') return '\0url-handoff-harness.tsx';
          return null;
        },
        load(id) {
          if (id === '\0url-handoff-harness.tsx') return HARNESS_ENTRY;
          return null;
        },
      },
    ],
  });

  const browser = await chromium.launch({
    headless: true,
    executablePath: resolveChromiumExecutable(),
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });

  try {
    await vite.listen();
    const addr = vite.httpServer.address();
    const url = `http://127.0.0.1:${addr.port}/__harness`;

    const context = await browser.newContext({ viewport: { width: 1024, height: 800 } });
    const page = await context.newPage();
    page.on('pageerror', (err) => console.error('PAGEERROR:', err));

    await page.addInitScript(() => {
      window.__OPENED_URLS = [];
      window.open = (targetUrl, target, features) => {
        window.__OPENED_URLS.push({ targetUrl, target, features });
        return {};
      };
    });

    await page.goto(url, { waitUntil: 'networkidle' });
    await page.waitForSelector('[data-testid="remote-url-target-select"]');

    // 1. Verify Send URL dropdown uses local nickname and room alias
    const options = await page.locator('[data-testid="remote-url-target-select"] option').allTextContents();
    assert.ok(options.some((t) => t.includes('Desk iPhone (iOS)')), `Expected Desk iPhone in options: ${options}`);
    assert.ok(options.some((t) => t.includes('Studio Tablet (Android)')), `Expected Studio Tablet in options: ${options}`);

    // 2. Verify invalid URL keeps remote-url-input intact
    const input = page.locator('[data-testid="remote-url-input"]');
    await input.fill('javascript:alert(1)');
    await page.click('[data-testid="remote-url-submit"]');
    assert.equal(await input.inputValue(), 'javascript:alert(1)');

    // 3. Verify rejected/false async sendUrlToDevice keeps remote-url-input intact
    await page.evaluate(() => window.__HARNESS.setSendResult(false));
    await input.fill('https://example.com/keep-me');
    await page.click('[data-testid="remote-url-submit"]');
    await page.waitForTimeout(50);
    assert.equal(await input.inputValue(), 'https://example.com/keep-me');

    // 4. Verify resolved true clears input and passes nicknamed targetLabel
    await page.evaluate(() => window.__HARNESS.setSendResult(true));
    await page.click('[data-testid="remote-url-submit"]');
    await page.waitForFunction(() => {
      const el = document.querySelector('[data-testid="remote-url-input"]');
      return el && el.value === '';
    });
    const sentCalls = await page.evaluate(() => window.__SENT_CALLS);
    const lastCall = sentCalls[sentCalls.length - 1];
    assert.equal(lastCall.targetLabel, 'Desk iPhone');

    // 5. Verify multi-peer SendUrlToDeviceButton menu shows nicknamed peers
    await page.click('[data-testid="send-url-to-device-btn"]');
    const menuItems = await page.locator('[data-testid="send-url-device-menu"] [role="menuitem"]').allTextContents();
    assert.ok(menuItems.some((t) => t.includes('Desk iPhone')), `Expected Desk iPhone in menu: ${menuItems}`);
    assert.ok(menuItems.some((t) => t.includes('Studio Tablet')), `Expected Studio Tablet in menu: ${menuItems}`);
    await page.keyboard.press('Escape');

    // 6. Verify incoming URL toast displays nicknamed sender and host /api/open-url failure shows retry toast
    await page.evaluate(() => window.__HARNESS.triggerIncomingUrl());
    await page.waitForSelector('[data-testid="url-handoff-open-btn"]');
    const incomingText = await page.locator('[data-testid="url-handoff-open-btn"]').locator('xpath=ancestor::*[3]').innerText();
    assert.ok(incomingText.includes('Desk iPhone'), `Expected Desk iPhone in incoming toast: ${incomingText}`);

    await page.click('[data-testid="url-handoff-open-btn"]');
    await page.waitForSelector('[data-testid="url-handoff-fallback-open-btn"]');

    // window.open must NOT have been called in .then()
    const openedBeforeClick = await page.evaluate(() => window.__OPENED_URLS);
    assert.equal(openedBeforeClick.length, 0);

    if (captureScreenshots) {
      await page.screenshot({ path: '/tmp/url-handoff-desktop.png', fullPage: false });
    }

    // Clicking Open in browser triggers synchronous window.open
    await page.click('[data-testid="url-handoff-fallback-open-btn"]');
    const openedAfterClick = await page.evaluate(() => window.__OPENED_URLS);
    assert.equal(openedAfterClick.length, 1);
    assert.equal(openedAfterClick[0].targetUrl, 'https://example.com/handoff');
    assert.equal(openedAfterClick[0].target, '_blank');
    assert.equal(openedAfterClick[0].features, 'noopener,noreferrer');

    // 7. Verify mobile viewport single-peer button visibly names the nicknamed peer without horizontal overflow
    await page.setViewportSize({ width: 375, height: 667 });
    await page.evaluate(() => window.__HARNESS.setSinglePeerMode(true));
    const singleBtn = page.locator('[data-testid="send-url-to-device-btn"]');
    await singleBtn.waitFor({ state: 'visible' });
    const singleBtnText = (await singleBtn.innerText()).trim();
    assert.ok(
      singleBtnText.includes('Desk iPhone'),
      `Expected single-peer button to visibly name Desk iPhone, got: "${singleBtnText}"`
    );
    const hasHorizontalOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth
    );
    assert.equal(hasHorizontalOverflow, false, 'Expected no horizontal overflow on 375px mobile viewport');

    if (captureScreenshots) {
      await page.screenshot({ path: '/tmp/url-handoff-mobile.png', fullPage: false });
    }

    console.log('urlHandoffFlows Playwright checks passed');
  } finally {
    await browser.close();
    await vite.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
