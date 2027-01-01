import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from 'playwright';
import AxeBuilder from '@axe-core/playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '..');

const HARNESS_HTML = `<!doctype html>
<html lang="en" class="dark">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Remote Input A11y Harness</title>
  </head>
  <body class="bg-[#111113] text-[#FAFAFA]">
    <div id="root"></div>
    <script type="module" src="/@remote-input-a11y-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { loadLocaleCatalog } from '/src/i18n/locale.ts';
import { I18nProvider } from '/src/i18n/I18nProvider.tsx';
import { RemoteInputCard } from '/src/components/RemoteInputCard.tsx';
import { RemoteInputHostBanner } from '/src/components/RemoteInputHostBanner.tsx';

function HarnessApp() {
  const [allowRemoteInput, setAllowRemoteInput] = useState(true);
  const [events, setEvents] = useState([]);
  const [activity, setActivity] = useState(null);
  const [pendingUpdateResolver, setPendingUpdateResolver] = useState(null);

  const handleSendRemoteInput = (payload) => {
    setEvents((prev) => [...prev, payload]);
    window.__remoteInputEvents = [...(window.__remoteInputEvents || []), payload];
    return true;
  };

  const handleUpdateRoomSettings = (updates) => {
    return new Promise((resolve) => {
      window.__resolveRoomUpdate = () => {
        if (typeof updates.allowRemoteInput === 'boolean') {
          setAllowRemoteInput(updates.allowRemoteInput);
        }
        resolve(true);
      };
      setPendingUpdateResolver(() => resolve);
    });
  };

  window.__setHostActivity = (next) => setActivity(next);
  window.__clearRemoteInputEvents = () => {
    window.__remoteInputEvents = [];
    setEvents([]);
  };

  return React.createElement(
    I18nProvider,
    null,
    React.createElement(
      LazyMotion,
      { features: domAnimation },
      React.createElement(
        'main',
        { className: 'min-h-screen p-6 max-w-2xl mx-auto space-y-4' },
        React.createElement('h1', { className: 'text-lg font-bold' }, 'Remote Input Test Harness'),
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
            onSendRemoteInput: handleSendRemoteInput,
            onUpdateRoomSettings: handleUpdateRoomSettings,
          })
        ),
        React.createElement(RemoteInputHostBanner, {
          activity,
          onUpdateRoomSettings: handleUpdateRoomSettings,
        }),
        React.createElement(
          'pre',
          { 'data-testid': 'event-count', className: 'sr-only' },
          String(events.length)
        ),
        React.createElement(
          'span',
          { 'data-testid': 'has-pending-update', className: 'sr-only' },
          pendingUpdateResolver ? 'yes' : 'no'
        )
      )
    )
  );
}

loadLocaleCatalog('en').then(() => {
  window.__remoteInputEvents = [];
  createRoot(document.getElementById('root')).render(React.createElement(HarnessApp));
});
`;

function createHarnessPlugin() {
  return {
    name: 'remote-input-a11y-harness',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const reqPath = (req.url || '').split('?')[0];
        if (reqPath === '/__remote_input_a11y_harness') {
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
      if (id === '/@remote-input-a11y-harness') {
        return '\0remote-input-a11y-harness';
      }
      return null;
    },
    load(id) {
      if (id === '\0remote-input-a11y-harness') {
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
    ...(executablePath ? { executablePath, args: ['--no-sandbox'] } : {}),
  });

  try {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 860 },
      colorScheme: 'dark',
    });
    const page = await context.newPage();
    await page.goto(`${baseUrl}/__remote_input_a11y_harness`, { waitUntil: 'networkidle' });
    await page.waitForSelector('[data-testid="remote-input-card"]');

    // 1. Persistent LiveStatusRegion mounted before activity becomes active
    const banner = page.locator('[data-testid="remote-input-host-banner"]');
    assert.equal(await banner.count(), 1, 'LiveStatusRegion must be mounted before activity starts');
    assert.equal(await banner.getAttribute('role'), 'status');
    assert.equal(await banner.getAttribute('aria-live'), 'polite');

    // 2. Role="group" (no role="application") and tabIndex=0 on pointer pad
    assert.equal(await page.locator('[role="application"]').count(), 0, 'Must not render role="application"');
    const inlinePad = page.locator('[data-testid="remote-input-touchpad"]');
    assert.equal(await inlinePad.getAttribute('role'), 'group');
    assert.equal(await inlinePad.getAttribute('tabindex'), '0');

    // 3. Keyboard navigation on AccessiblePointerPad (Fine & Coarse + Scroll + Click)
    await inlinePad.focus();
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('PageUp');
    await page.keyboard.press('PageDown');
    await page.keyboard.press('Enter');
    await page.keyboard.press('Shift+Enter');

    let events = await page.evaluate(() => window.__remoteInputEvents);
    assert.deepEqual(events[0], { type: 'input_pointer_delta', dx: 12, dy: 0 });
    assert.deepEqual(events[1], { type: 'input_pointer_delta', dx: 0, dy: -12 });
    assert.deepEqual(events[2], { type: 'input_pointer_delta', dx: 0, dy: 0, scrollY: -3 });
    assert.deepEqual(events[3], { type: 'input_pointer_delta', dx: 0, dy: 0, scrollY: 3 });
    assert.deepEqual(events[4], { type: 'input_mouse_action', action: 'click', button: 'left' });
    assert.deepEqual(events[5], { type: 'input_mouse_action', action: 'right_click', button: 'right' });

    // 4. Single-pointer D-pad, Coarse step, Scroll, and Click controls
    await page.evaluate(() => window.__clearRemoteInputEvents());
    await page.locator('[data-testid="remote-input-step-coarse"]').click();
    assert.equal(
      await page.locator('[data-testid="remote-input-step-coarse"]').getAttribute('aria-pressed'),
      'true'
    );
    await page.locator('[data-testid="remote-input-dpad-down"]').click();
    await page.locator('[data-testid="remote-input-dpad-left"]').click();
    await page.locator('[data-testid="remote-input-scroll-up"]').click();
    await page.locator('[data-testid="remote-input-scroll-down"]').click();
    await page.locator('[data-testid="remote-input-left-click"]').click();
    await page.locator('[data-testid="remote-input-right-click"]').click();

    events = await page.evaluate(() => window.__remoteInputEvents);
    assert.deepEqual(events[0], { type: 'input_pointer_delta', dx: 0, dy: 48 });
    assert.deepEqual(events[1], { type: 'input_pointer_delta', dx: -48, dy: 0 });
    assert.deepEqual(events[2], { type: 'input_pointer_delta', dx: 0, dy: 0, scrollY: -10 });
    assert.deepEqual(events[3], { type: 'input_pointer_delta', dx: 0, dy: 0, scrollY: 10 });
    assert.deepEqual(events[4], { type: 'input_mouse_action', action: 'click', button: 'left' });
    assert.deepEqual(events[5], { type: 'input_mouse_action', action: 'right_click', button: 'right' });

    // 5. useTabList roving tabIndex, arrow-key navigation, aria-controls & role="tabpanel"
    const touchpadTab = page.locator('[data-testid="remote-input-tab-touchpad"]');
    const keyboardTab = page.locator('[data-testid="remote-input-tab-keyboard"]');
    const presenterTab = page.locator('[data-testid="remote-input-tab-presenter"]');

    assert.equal(await touchpadTab.getAttribute('tabindex'), '0');
    assert.equal(await keyboardTab.getAttribute('tabindex'), '-1');
    assert.equal(await presenterTab.getAttribute('tabindex'), '-1');

    const touchpadPanelId = await touchpadTab.getAttribute('aria-controls');
    assert.ok(touchpadPanelId, 'Touchpad tab must have aria-controls');
    assert.equal(await page.locator(`[id="${touchpadPanelId}"]`).getAttribute('role'), 'tabpanel');

    await touchpadTab.focus();
    await page.keyboard.press('ArrowRight');
    assert.equal(await keyboardTab.getAttribute('aria-selected'), 'true');
    assert.equal(await keyboardTab.evaluate((el) => document.activeElement === el), true);

    await page.keyboard.press('ArrowRight');
    assert.equal(await presenterTab.getAttribute('aria-selected'), 'true');
    assert.equal(await presenterTab.evaluate((el) => document.activeElement === el), true);

    // Presenter mode also renders AccessiblePointerPad with full control deck
    assert.equal(await page.locator('[data-testid="remote-input-presenter-pad"]').getAttribute('role'), 'group');
    assert.equal(await page.locator('[data-testid="remote-input-dpad-up"]').isVisible(), true);
    assert.equal(await page.locator('[data-testid="remote-input-scroll-up"]').isVisible(), true);
    assert.equal(await page.locator('[data-testid="remote-input-left-click"]').isVisible(), true);

    await page.keyboard.press('Home');
    assert.equal(await touchpadTab.getAttribute('aria-selected'), 'true');

    // 6. Expand RemoteInputDialog: focus trap, two-column layout, axe contrast, Esc key button vs physical Escape
    const expandBtn = page.locator('[data-testid="remote-input-expand-btn"]');
    await expandBtn.focus();
    await expandBtn.click();

    const dialog = page.locator('[role="dialog"][aria-modal="true"]');
    await dialog.waitFor({ state: 'visible' });
    const labelledBy = await dialog.getAttribute('aria-labelledby');
    assert.ok(labelledBy, 'RemoteInputDialog must set aria-labelledby');
    assert.equal(
      await page.locator(`[id="${labelledBy}"]`).textContent(),
      'Remote Input'
    );

    // Verify initial focus is inside the dialog
    const focusInsideDialog = await dialog.evaluate((el) => el.contains(document.activeElement));
    assert.equal(focusInsideDialog, true, 'Initial focus must land inside RemoteInputDialog');

    // Verify side-by-side two-column layout on desktop (1280px)
    const dialogPadBox = await dialog.locator('[data-testid="remote-input-touchpad"]').boundingBox();
    const dialogDeckBox = await dialog.locator('[data-testid="remote-input-pointer-controls"]').boundingBox();
    assert.ok(dialogPadBox && dialogDeckBox, 'Dialog pad and control deck must be visible');
    assert.ok(
      dialogDeckBox.x >= dialogPadBox.x + dialogPadBox.width - 2,
      `Expected side-by-side layout on desktop (pad right=${dialogPadBox.x + dialogPadBox.width}, deck x=${dialogDeckBox.x})`
    );

    // Activate host banner so we can audit both modal + banner together and capture desktop screenshot
    await page.evaluate(() => {
      window.__setHostActivity({
        active: true,
        deviceId: 'dev-iphone',
        deviceName: 'iPhone 15',
        kind: 'input_pointer_delta',
        timestamp: Date.now(),
      });
    });
    await page.waitForSelector('[data-testid="remote-input-emergency-disable"]');

    // Focus D-pad Up to inspect focus ring and run axe-core dark-mode contrast audit
    await dialog.locator('[data-testid="remote-input-dpad-up"]').focus();
    if (process.env.CAPTURE_SCREENSHOTS === '1') {
      await page.screenshot({ path: '/tmp/remote-input-dialog-desktop-dark.png' });
    }

    const axeTouchpad = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'])
      .analyze();
    assert.deepEqual(
      axeTouchpad.violations,
      [],
      `Expected 0 axe violations in expanded Touchpad dark mode, found: ${JSON.stringify(axeTouchpad.violations, null, 2)}`
    );

    // Switch to Keyboard tab inside dialog, toggle Ctrl, click on-screen Esc button -> sends key WITHOUT closing modal
    await page.evaluate(() => window.__clearRemoteInputEvents());
    await dialog.locator('[data-testid="remote-input-tab-keyboard"]').click();
    const ctrlBtn = dialog.locator('[data-testid="remote-input-mod-ctrl"]');
    await ctrlBtn.click();
    assert.equal(await ctrlBtn.getAttribute('aria-pressed'), 'true');

    const axeKeyboard = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'])
      .analyze();
    assert.deepEqual(
      axeKeyboard.violations,
      [],
      `Expected 0 axe violations in expanded Keyboard dark mode, found: ${JSON.stringify(axeKeyboard.violations, null, 2)}`
    );

    await dialog.locator('[data-testid="remote-input-key-esc"]').click();
    assert.equal(await dialog.isVisible(), true, 'Clicking on-screen Esc button must NOT close RemoteInputDialog');
    events = await page.evaluate(() => window.__remoteInputEvents);
    assert.deepEqual(events[0], {
      type: 'input_keyboard',
      key: 'escape',
      modifiers: ['ctrl'],
    });

    // Verify narrow viewport stacks pad and control deck vertically without horizontal overflow
    await dialog.locator('[data-testid="remote-input-tab-touchpad"]').click();
    await page.waitForFunction(() => {
      const tab = document.querySelector('[role="dialog"] [data-testid="remote-input-tab-touchpad"]');
      return tab?.getAttribute('aria-selected') === 'true';
    });
    await page.setViewportSize({ width: 390, height: 844 });
    const mobilePadBox = await dialog.locator('[data-testid="remote-input-touchpad"]').boundingBox();
    const mobileDeckBox = await dialog.locator('[data-testid="remote-input-pointer-controls"]').boundingBox();
    assert.ok(mobilePadBox && mobileDeckBox);
    assert.ok(
      mobileDeckBox.y >= mobilePadBox.y + mobilePadBox.height - 2,
      `Expected stacked layout on mobile (pad bottom=${mobilePadBox.y + mobilePadBox.height}, deck y=${mobileDeckBox.y})`
    );
    if (process.env.CAPTURE_SCREENSHOTS === '1') {
      await page.waitForTimeout(150);
      await page.screenshot({ path: '/tmp/remote-input-dialog-mobile-dark.png' });
    }

    // Restore desktop viewport, press physical Escape -> dismisses dialog and restores focus to expand button
    await page.setViewportSize({ width: 1280, height: 860 });
    await page.evaluate(() => window.__clearRemoteInputEvents());
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });

    events = await page.evaluate(() => window.__remoteInputEvents);
    assert.ok(
      events.some((ev) => ev.type === 'input_session_end'),
      'Closing RemoteInputDialog must emit input_session_end'
    );
    assert.equal(
      await expandBtn.evaluate((el) => document.activeElement === el),
      true,
      'Closing RemoteInputDialog via Escape must restore focus to remote-input-expand-btn'
    );

    // 7. RemoteInputHostBanner emergency disable preserves focus with aria-busy during async revoke
    const disableBtn = page.locator('[data-testid="remote-input-emergency-disable"]');
    await disableBtn.focus();
    await disableBtn.click();
    assert.equal(await disableBtn.getAttribute('aria-busy'), 'true');
    assert.equal(await disableBtn.getAttribute('aria-disabled'), 'true');
    assert.equal(
      await disableBtn.evaluate((el) => el.hasAttribute('disabled')),
      false,
      'Emergency disable button must not set native disabled while busy'
    );
    assert.equal(
      await disableBtn.evaluate((el) => document.activeElement === el),
      true,
      'Emergency disable button must preserve keyboard focus while revoking'
    );
    await page.evaluate(() => window.__resolveRoomUpdate());

    // 8. remote-input-host-toggle preserves focus with aria-busy during async toggle
    const hostToggle = page.locator('[data-testid="remote-input-host-toggle"]');
    await hostToggle.focus();
    await hostToggle.click();
    assert.equal(await hostToggle.getAttribute('aria-busy'), 'true');
    assert.equal(await hostToggle.getAttribute('aria-disabled'), 'true');
    assert.equal(
      await hostToggle.evaluate((el) => el.hasAttribute('disabled')),
      false,
      'Host toggle must not set native disabled while busy'
    );
    assert.equal(
      await hostToggle.evaluate((el) => document.activeElement === el),
      true,
      'Host toggle must preserve keyboard focus while updating'
    );
    await page.evaluate(() => window.__resolveRoomUpdate());

    console.log('remoteInputA11y.test.mjs: all assertions passed');
  } finally {
    await browser.close();
    await viteServer.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
