import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from 'playwright';
import AxeBuilder from '@axe-core/playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '..');
const SCREENSHOT_DIR = process.env.REMOTE_INPUT_A11Y_SCREENSHOT_DIR || '';

const HARNESS_HTML = `<!doctype html>
<html lang="en" class="dark">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>AirBridge Remote Input A11y Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@remote-input-a11y-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { I18nProvider } from '/src/i18n/index.ts';
import { loadLocaleCatalog } from '/src/i18n/locale.ts';
import { RemoteInputCard } from '/src/components/RemoteInputCard.tsx';
import { RemoteInputHostBanner } from '/src/components/RemoteInputHostBanner.tsx';

function RemoteInputA11yHarness() {
  const [allowRemoteInput, setAllowRemoteInput] = React.useState(true);
  const [activity, setActivity] = React.useState(null);
  const pendingResolversRef = React.useRef([]);

  React.useEffect(() => {
    window.__sentInputs = [];
    window.__settingsUpdates = [];
    window.__setActivity = (nextActivity) => setActivity(nextActivity);
    window.__setAllowRemoteInput = (nextAllow) => setAllowRemoteInput(Boolean(nextAllow));
    window.__setTheme = (theme) => {
      document.documentElement.classList.toggle('dark', theme === 'dark');
    };
    window.__resolvePendingSettings = () => {
      const resolvers = pendingResolversRef.current.splice(0);
      for (const resolve of resolvers) resolve(true);
    };
  }, []);

  const handleUpdateRoomSettings = (updates) => {
    window.__settingsUpdates.push(updates);
    if (window.__deferSettingsUpdate) {
      return new Promise((resolve) => {
        pendingResolversRef.current.push((ok) => {
          if (typeof updates.allowRemoteInput === 'boolean') {
            setAllowRemoteInput(updates.allowRemoteInput);
          }
          resolve(ok);
        });
      });
    }
    if (typeof updates.allowRemoteInput === 'boolean') {
      setAllowRemoteInput(updates.allowRemoteInput);
    }
    return Promise.resolve(true);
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
          className: 'min-h-screen p-6 max-w-2xl mx-auto',
          style: { background: 'var(--surface)', color: 'var(--text-primary)' },
        },
        React.createElement('h1', { className: 'sr-only' }, 'Remote Input Accessibility Harness'),
        React.createElement(
          'div',
          { className: 'ab-card' },
          React.createElement(RemoteInputCard, {
            isConnected: true,
            isHost: true,
            hostLabel: 'MacBook Pro',
            allowRemoteInput,
            canUpdateRoomSettings: true,
            capabilities: {
              pointer: true,
              keyboard: true,
              presenter: true,
              permissionRequired: false,
              platform: 'darwin',
              backend: 'quartz',
            },
            onSendRemoteInput: (payload) => {
              window.__sentInputs.push(payload);
              return true;
            },
            onUpdateRoomSettings: handleUpdateRoomSettings,
          })
        ),
        React.createElement(RemoteInputHostBanner, {
          activity,
          onUpdateRoomSettings: handleUpdateRoomSettings,
        })
      )
    )
  );
}

loadLocaleCatalog('en').then(() => {
  const rootEl = document.getElementById('root');
  if (!rootEl) throw new Error('Missing #root element');
  createRoot(rootEl).render(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(RemoteInputA11yHarness)
    )
  );
  window.__harnessReady = true;
});
`;

async function runAxe(page, contextName) {
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  if (results.violations.length > 0) {
    const summary = results.violations
      .map((v) => `${v.id} (${v.impact}): ${v.nodes.map((n) => n.html).join(' | ')}`)
      .join('\n');
    assert.fail(`axe violations in ${contextName}:\n${summary}`);
  }
}

async function run() {
  const viteServer = await createServer({
    root: frontendRoot,
    logLevel: 'silent',
    server: { port: 0, host: '127.0.0.1' },
    plugins: [
      {
        name: 'remote-input-a11y-harness',
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (req.url === '/__remote-input-a11y') {
              try {
                const html = await server.transformIndexHtml(req.url, HARNESS_HTML);
                res.statusCode = 200;
                res.setHeader('Content-Type', 'text/html');
                res.end(html);
              } catch (err) {
                next(err);
              }
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/@remote-input-a11y-harness') return id;
          return null;
        },
        load(id) {
          if (id === '/@remote-input-a11y-harness') return HARNESS_ENTRY;
          return null;
        },
      },
    ],
  });

  let browser;
  try {
    await viteServer.listen();
    const addr = viteServer.httpServer.address();
    const baseUrl = `http://127.0.0.1:${addr.port}/__remote-input-a11y`;

    browser = await chromium.launch({
      headless: true,
      ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
        ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH }
        : {}),
    });
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    page.on('pageerror', (err) => console.error('[pageerror]', err));
    page.on('console', (msg) => {
      if (msg.type() === 'error') console.error('[console.error]', msg.text());
    });
    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    await page.waitForFunction(() => window.__harnessReady === true);

    // 1. LiveStatusRegion is persistently mounted in DOM even when inactive
    const statusRegion = page.getByTestId('remote-input-host-status');
    assert.equal(await statusRegion.count(), 1, 'LiveStatusRegion must be mounted when inactive');
    assert.equal(await statusRegion.getAttribute('role'), 'status');
    assert.equal(await statusRegion.getAttribute('aria-live'), 'polite');
    assert.equal((await statusRegion.textContent())?.trim(), '');
    assert.equal(await page.getByTestId('remote-input-host-banner').count(), 0);

    // 2. Mode tabs use roving tabIndex, arrow/Home/End keys, and valid aria-controls/tabpanel
    const touchpadTab = page.getByTestId('remote-input-tab-touchpad');
    const keyboardTab = page.getByTestId('remote-input-tab-keyboard');
    const presenterTab = page.getByTestId('remote-input-tab-presenter');

    assert.equal(await touchpadTab.getAttribute('tabindex'), '0');
    assert.equal(await keyboardTab.getAttribute('tabindex'), '-1');
    assert.equal(await presenterTab.getAttribute('tabindex'), '-1');
    const touchpadPanelId = await touchpadTab.getAttribute('aria-controls');
    assert.ok(touchpadPanelId, 'touchpad tab must expose aria-controls');
    assert.equal(await page.locator(`[id="${touchpadPanelId}"][role="tabpanel"]`).count(), 1);

    await touchpadTab.focus();
    await page.keyboard.press('ArrowRight');
    assert.equal(await keyboardTab.getAttribute('aria-selected'), 'true');
    assert.equal(await keyboardTab.getAttribute('tabindex'), '0');
    assert.equal(await touchpadTab.getAttribute('tabindex'), '-1');
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-testid')), 'remote-input-tab-keyboard');

    // Toggle Ctrl modifier active and check dark-mode axe contrast (WCAG AA >= 4.5:1)
    const ctrlBtn = page.getByRole('button', { name: 'Ctrl' });
    await ctrlBtn.click();
    assert.equal(await ctrlBtn.getAttribute('aria-pressed'), 'true');
    await runAxe(page, 'dark-mode keyboard panel with active Ctrl modifier');

    await keyboardTab.focus();
    await page.keyboard.press('End');
    assert.equal(await presenterTab.getAttribute('aria-selected'), 'true');
    assert.equal(await page.getByTestId('remote-input-presenter-pad').count(), 1);
    assert.equal(await page.getByTestId('remote-input-step-bar').count(), 1);
    assert.equal(await page.getByTestId('remote-input-left-click').count(), 1);
    assert.equal(await page.getByTestId('remote-input-right-click').count(), 1);

    // Test presenter step controls and keyboard interaction
    await page.evaluate(() => { window.__sentInputs = []; });
    await page.getByTestId('remote-input-step-right').click();
    await page.getByTestId('remote-input-scroll-down').click();
    await page.getByTestId('remote-input-left-click').click();
    const presenterInputs = await page.evaluate(() => window.__sentInputs);
    assert.deepEqual(presenterInputs[0], { type: 'input_pointer_delta', dx: 12, dy: 0 });
    assert.deepEqual(presenterInputs[1], { type: 'input_pointer_delta', dx: 0, dy: 0, scrollY: 6 });
    assert.deepEqual(presenterInputs[2], { type: 'input_mouse_action', action: 'click', button: 'left' });

    // Switch back to Touchpad via Home key
    await presenterTab.focus();
    await page.keyboard.press('Home');
    assert.equal(await touchpadTab.getAttribute('aria-selected'), 'true');

    // 3. Keyboard cursor, Shift+Arrow coarse, PageUp/PageDown scroll, Enter/Space click on touchpad
    const touchpad = page.getByTestId('remote-input-touchpad');
    assert.equal(await touchpad.getAttribute('role'), 'group');
    assert.equal(await touchpad.getAttribute('tabindex'), '0');
    await page.evaluate(() => { window.__sentInputs = []; });
    await touchpad.focus();
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('Shift+ArrowRight');
    await page.keyboard.press('PageUp');
    await page.keyboard.press('PageDown');
    await page.keyboard.press('Enter');
    await page.keyboard.press('Space');
    const kbInputs = await page.evaluate(() => window.__sentInputs);
    assert.deepEqual(kbInputs, [
      { type: 'input_pointer_delta', dx: 0, dy: -12 },
      { type: 'input_pointer_delta', dx: 48, dy: 0 },
      { type: 'input_pointer_delta', dx: 0, dy: 0, scrollY: -6 },
      { type: 'input_pointer_delta', dx: 0, dy: 0, scrollY: 6 },
      { type: 'input_mouse_action', action: 'click', button: 'left' },
      { type: 'input_mouse_action', action: 'click', button: 'left' },
    ]);

    // Toggle Fine -> Coarse step button and click D-pad Up
    const stepToggle = page.getByTestId('remote-input-step-size-toggle');
    assert.equal(await stepToggle.getAttribute('aria-pressed'), 'false');
    await stepToggle.click();
    assert.equal(await stepToggle.getAttribute('aria-pressed'), 'true');
    await page.evaluate(() => { window.__sentInputs = []; });
    await page.getByTestId('remote-input-step-up').click();
    const coarseInputs = await page.evaluate(() => window.__sentInputs);
    assert.deepEqual(coarseInputs, [{ type: 'input_pointer_delta', dx: 0, dy: -48 }]);
    await stepToggle.click(); // reset to Fine

    // 4. Expanded modal uses AccessibleModal, traps focus, dismisses on Escape, restores focus
    const expandBtn = page.getByTestId('remote-input-expand-btn');
    await expandBtn.focus();
    await expandBtn.click();

    const dialog = page.locator('[role="dialog"][aria-modal="true"]');
    await dialog.waitFor({ state: 'visible' });
    assert.ok(await dialog.getAttribute('aria-labelledby'), 'AccessibleModal must set aria-labelledby');
    await page.waitForFunction(
      () => document.activeElement?.getAttribute('data-testid') === 'remote-input-expanded-close'
    );

    // Trigger active host session banner while expanded modal is open (matches Stitch mockup!)
    await page.evaluate(() => {
      window.__setActivity({
        active: true,
        deviceId: 'dev-iphone',
        deviceName: 'iPhone 15',
        kind: 'input_pointer_delta',
        timestamp: Date.now(),
      });
    });
    const hostBanner = page.getByTestId('remote-input-host-banner');
    await hostBanner.waitFor({ state: 'visible' });
    assert.match((await statusRegion.textContent()) || '', /iPhone 15 is controlling this computer/);

    // Focus the touchpad inside the expanded modal for dark-mode screenshot & axe check
    const expandedTouchpad = dialog.getByTestId('remote-input-touchpad');
    await expandedTouchpad.focus();
    await runAxe(page, 'dark-mode expanded Remote Input modal + host banner');

    if (SCREENSHOT_DIR) {
      fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'remote-input-modal-dark.png') });
    }

    // Also verify light-mode contrast via axe and capture screenshot
    await page.evaluate(() => window.__setTheme('light'));
    await page.waitForTimeout(300);
    await runAxe(page, 'light-mode expanded Remote Input modal + host banner');
    if (SCREENSHOT_DIR) {
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'remote-input-modal-light.png') });
    }
    await page.evaluate(() => window.__setTheme('dark'));

    // Verify Shift+Tab wraps inside modal (focus trap)
    await dialog.getByTestId('remote-input-expanded-close').focus();
    await page.keyboard.press('Shift+Tab');
    const focusedInsideDialog = await page.evaluate(() => {
      const dlg = document.querySelector('[role="dialog"][aria-modal="true"]');
      return Boolean(dlg && dlg.contains(document.activeElement));
    });
    assert.equal(focusedInsideDialog, true, 'Shift+Tab must remain trapped inside AccessibleModal');

    // Escape closes modal and restores focus to remote-input-expand-btn
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    await page.waitForFunction(
      () => document.activeElement?.getAttribute('data-testid') === 'remote-input-expand-btn'
    );

    // 5. Async focus preservation on remote-input-emergency-disable and remote-input-host-toggle
    await page.evaluate(() => { window.__deferSettingsUpdate = true; });
    const disableBtn = page.getByTestId('remote-input-emergency-disable');
    await disableBtn.focus();
    await disableBtn.click();
    assert.equal(await disableBtn.getAttribute('aria-disabled'), 'true');
    assert.equal(await disableBtn.getAttribute('aria-busy'), 'true');
    assert.equal(
      await disableBtn.evaluate((el) => el.hasAttribute('disabled')),
      false,
      'emergency disable must not use native disabled while busy'
    );
    assert.equal(
      await page.evaluate(() => document.activeElement?.getAttribute('data-testid')),
      'remote-input-emergency-disable',
      'focus must remain on emergency disable while async revoke is pending'
    );
    await page.evaluate(() => {
      window.__resolvePendingSettings();
      window.__setActivity(null);
      window.__setAllowRemoteInput(true);
    });

    const hostToggle = page.getByTestId('remote-input-host-toggle');
    await hostToggle.focus();
    await hostToggle.click();
    assert.equal(await hostToggle.getAttribute('aria-disabled'), 'true');
    assert.equal(await hostToggle.getAttribute('aria-busy'), 'true');
    assert.equal(
      await hostToggle.evaluate((el) => el.hasAttribute('disabled')),
      false,
      'host toggle must not use native disabled while busy'
    );
    assert.equal(
      await page.evaluate(() => document.activeElement?.getAttribute('data-testid')),
      'remote-input-host-toggle',
      'focus must remain on host toggle while async update is pending'
    );
    await page.evaluate(() => { window.__resolvePendingSettings(); });

    console.log('PASS: remoteInputA11y.test.mjs');
  } finally {
    if (browser) await browser.close();
    await viteServer.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
