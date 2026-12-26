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
    <title>AirBridge Dynamic Island Keyboard Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@dynamic-island-keyboard-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React, { useState, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { I18nProvider, useTranslation } from '/src/i18n/index.ts';
import { Header } from '/src/components/Header.tsx';
import { AccessibleModal } from '/src/components/AccessibleModal.tsx';

const MOCK_SERVER_INFO = {
  primaryIp: '192.168.1.42',
  port: 5050,
  httpsPort: 5443,
  mdnsActive: true,
  localHostname: 'airbridge.local',
  os: 'macOS',
  isMac: true,
  isWindows: false,
  isLinux: false,
  isHost: true,
  tlsFingerprint: 'AA:BB:CC:DD:EE:FF:11:22:33:44:55:66',
  allIps: [{ address: '192.168.1.42', interface: 'en0', isWifi: true }],
};

const MOCK_DEVICES = [
  {
    id: 'dev-host',
    name: 'MacBook Pro',
    os: 'macOS',
    connectedAt: Date.now() - 60000,
    battery: { level: 92, charging: true },
  },
];

const MOCK_ROOM_SETTINGS = {
  roomName: 'AirBridge Room',
  maxParticipants: 0,
  allowUploads: true,
  allowChat: true,
  allowClipboard: true,
};

function DynamicIslandHarness() {
  const params = new URLSearchParams(window.location.search);
  const initialTheme = params.get('theme') === 'dark' ? 'dark' : 'light';
  const [theme, setTheme] = useState(initialTheme);
  const [deviceName, setDeviceName] = useState('MacBook Pro');
  const [nestedModalOpen, setNestedModalOpen] = useState(false);
  const { setLanguagePreference } = useTranslation();
  const [uiPrefs, setUiPrefs] = useState({
    accentColor: 'blue',
    confettiEnabled: false,
    soundEnabled: false,
    compactStage: false,
    language: 'auto',
    desktopNotificationsEnabled: false,
    autoClearCompletedTransfers: false,
  });

  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
  }, [theme]);

  const handleUpdateUiPrefs = (patch) => {
    setUiPrefs((prev) => {
      const next = { ...prev, ...patch };
      if (patch.language !== undefined) {
        setLanguagePreference(patch.language);
      }
      window.__selectedLanguage = next.language;
      return next;
    });
  };

  window.__selectedLanguage = uiPrefs.language;

  return React.createElement(
    'div',
    {
      className: 'min-h-screen pt-24 px-6',
      style: { background: 'var(--surface)', color: 'var(--text-primary)' },
    },
    React.createElement(Header, {
      isConnected: true,
      connectionState: 'connected',
      devices: MOCK_DEVICES,
      myDeviceId: 'dev-host',
      serverInfo: MOCK_SERVER_INFO,
      deviceName,
      roomSettings: MOCK_ROOM_SETTINGS,
      uiPrefs,
      onUpdateUiPrefs: handleUpdateUiPrefs,
      onUpdateRoomSettings: async () => true,
      theme,
      activeTab: 'files',
      onTabChange: () => {},
      onToggleTheme: () => setTheme((t) => (t === 'dark' ? 'light' : 'dark')),
      onOpenQR: () => setNestedModalOpen(true),
      onOpenOnTheGo: () => {},
      onUpdateName: (nextName) => setDeviceName(nextName),
      onRingPhone: () => {},
      onPingMac: () => {},
    }),
    React.createElement(
      AccessibleModal,
      {
        isOpen: nestedModalOpen,
        onClose: () => setNestedModalOpen(false),
        ariaLabel: 'Nested Test Modal',
        backdropClassName: 'fixed inset-0 z-[100] flex items-center justify-center bg-black/50',
        contentClassName: 'ab-card p-6',
      },
      React.createElement('h2', { className: 'text-sm font-semibold mb-3' }, 'Nested Test Modal'),
      React.createElement(
        'button',
        {
          type: 'button',
          className: 'ab-btn ab-btn-primary px-3 py-1.5 text-xs',
          onClick: () => setNestedModalOpen(false),
        },
        'Close Nested Modal'
      )
    ),
    React.createElement(
      'main',
      { className: 'max-w-xl mx-auto space-y-4' },
      React.createElement('h1', { className: 'text-lg font-semibold' }, 'Dynamic Island Keyboard Harness'),
      React.createElement('input', {
        type: 'text',
        'aria-label': 'Prevent-default Escape input',
        className: 'border px-2 py-1 rounded',
        onKeyDown: (e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            window.__childEscapeCount = (window.__childEscapeCount || 0) + 1;
          }
        },
      })
    )
  );
}

function App() {
  return React.createElement(I18nProvider, null, React.createElement(DynamicIslandHarness));
}

createRoot(document.getElementById('root')).render(
  React.createElement(LazyMotion, { features: domAnimation, strict: true }, React.createElement(App))
);
`;

function resolveChromiumExecutable() {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
    return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  }
  try {
    const bundled = chromium.executablePath();
    if (bundled && fs.existsSync(bundled)) {
      return bundled;
    }
  } catch {
    // Fall through to system browsers
  }
  const fallbacks = ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
  for (const candidate of fallbacks) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

async function maybeScreenshot(page, filename) {
  const dir = process.env.A11Y_SCREENSHOT_DIR;
  if (!dir) return;
  fs.mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: path.join(dir, filename) });
}

async function testLanguagePickerAndEscapeFocus(browser, baseUrl) {
  console.log('Testing Dynamic Island language picker native radios and Escape focus restoration...');
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    reducedMotion: 'reduce',
    locale: 'en-US',
  });
  try {
    const page = await context.newPage();
    await page.addInitScript(() => {
      localStorage.removeItem('airbridge_ui_prefs');
    });
    await page.goto(`${baseUrl}/dynamic-island-keyboard.html`);
    await page.waitForSelector('header button[aria-expanded]', { timeout: 5000 });

    const toggleButtons = page.locator('header button[aria-expanded]');
    assert.equal(await toggleButtons.count(), 2, 'Expected left and right Dynamic Island toggle buttons');
    const leftToggle = toggleButtons.nth(0);
    const rightToggle = toggleButtons.nth(1);

    // 0. Collapsed Dynamic Island triggers must omit aria-controls until the panel mounts
    assert.equal(await leftToggle.getAttribute('aria-expanded'), 'false');
    assert.equal(await leftToggle.getAttribute('aria-controls'), null, 'Collapsed left toggle must omit aria-controls');
    assert.equal(await rightToggle.getAttribute('aria-expanded'), 'false');
    assert.equal(await rightToggle.getAttribute('aria-controls'), null, 'Collapsed right toggle must omit aria-controls');

    // 1. Open Dynamic Island via the left toggle button and verify aria-controls resolves to mounted panel
    await leftToggle.click();
    assert.equal(await leftToggle.getAttribute('aria-expanded'), 'true', 'Dynamic Island must expand');
    const leftControlsId = await leftToggle.getAttribute('aria-controls');
    const rightControlsId = await rightToggle.getAttribute('aria-controls');
    assert.ok(leftControlsId, 'Expanded left toggle must expose aria-controls');
    assert.equal(rightControlsId, leftControlsId, 'Both Dynamic Island toggles must reference the same mounted panel ID');
    const islandPanelExists = await page.evaluate((id) => Boolean(document.getElementById(id)), leftControlsId);
    assert.equal(islandPanelExists, true, 'Expanded Dynamic Island aria-controls must resolve to a mounted DOM element');

    // Quick QR disclosure on Overview tab must omit aria-controls when closed and resolve when open
    const quickQrToggle = page.getByRole('button', { name: 'Quick QR' });
    assert.equal(await quickQrToggle.getAttribute('aria-expanded'), 'false');
    assert.equal(await quickQrToggle.getAttribute('aria-controls'), null, 'Collapsed Quick QR toggle must omit aria-controls');
    await quickQrToggle.click();
    const hideQrToggle = page.getByRole('button', { name: 'Hide QR' });
    assert.equal(await hideQrToggle.getAttribute('aria-expanded'), 'true');
    const qrControlsId = await hideQrToggle.getAttribute('aria-controls');
    assert.ok(qrControlsId, 'Expanded Quick QR toggle must expose aria-controls');
    const qrPanelExists = await page.evaluate((id) => Boolean(document.getElementById(id)), qrControlsId);
    assert.equal(qrPanelExists, true, 'Expanded Quick QR aria-controls must resolve to a mounted DOM element');
    await hideQrToggle.click();
    assert.equal(await quickQrToggle.getAttribute('aria-expanded'), 'false');
    assert.equal(await quickQrToggle.getAttribute('aria-controls'), null, 'Re-collapsed Quick QR toggle must omit aria-controls');

    await page.getByRole('tab', { name: 'Customize' }).click();

    const languageFieldset = page.locator('fieldset', { has: page.locator('legend', { hasText: 'Language' }) });
    await languageFieldset.waitFor({ state: 'visible', timeout: 5000 });

    const radios = languageFieldset.locator('input[type="radio"]');
    assert.equal(await radios.count(), 9, 'Expected 9 native radio inputs (Auto + 8 locales)');

    // All radio inputs must share the same name attribute
    const radioNames = await radios.evaluateAll((els) => Array.from(new Set(els.map((el) => el.getAttribute('name')))));
    assert.equal(radioNames.length, 1, 'All language radio inputs must share a single name attribute');
    assert.ok(radioNames[0] && radioNames[0].endsWith('-language'), 'Radio group name should be scoped with idPrefix');

    // Verify zero legacy button[role="radio"] elements remain
    assert.equal(await page.locator('button[role="radio"]').count(), 0, 'Legacy button[role="radio"] elements must be removed');

    // 2. Single Tab-stop entry onto the checked radio and single Tab exit to the next control
    // Focus the last accent color button right before the language fieldset
    const accentButtons = page.locator('button[aria-pressed]');
    const lastAccentCount = await accentButtons.count();
    assert.ok(lastAccentCount > 0, 'Expected accent preset buttons before language picker');
    await accentButtons.nth(lastAccentCount - 1).focus();

    await page.keyboard.press('Tab');
    const activeAfterTabIn = await page.evaluate(() => {
      const el = document.activeElement;
      return {
        tag: el?.tagName,
        type: el?.getAttribute('type'),
        value: el?.getAttribute('value'),
        checked: el instanceof HTMLInputElement ? el.checked : false,
      };
    });
    assert.deepEqual(
      activeAfterTabIn,
      { tag: 'INPUT', type: 'radio', value: 'auto', checked: true },
      'First Tab into fieldset must land on the checked radio input'
    );

    // 3. Verify visible :focus-visible outline on the wrapping <label> pill
    const labelFocusStyle = await page.evaluate(() => {
      const input = document.activeElement;
      const label = input?.closest('label');
      if (!label) return null;
      const style = window.getComputedStyle(label);
      return {
        outlineStyle: style.outlineStyle,
        outlineWidth: style.outlineWidth,
        outlineOffset: style.outlineOffset,
        position: style.position,
      };
    });
    assert.ok(labelFocusStyle, 'Focused radio input must be wrapped in a <label>');
    assert.equal(labelFocusStyle.outlineStyle, 'solid', 'Wrapping <label> must show solid focus outline');
    assert.equal(labelFocusStyle.outlineWidth, '2px', 'Wrapping <label> must show 2px focus outline');
    assert.equal(labelFocusStyle.outlineOffset, '2px', 'Wrapping <label> must show 2px outline offset');
    assert.equal(labelFocusStyle.position, 'relative', 'Wrapping <label> must be position: relative');

    await maybeScreenshot(page, 'dynamic-island-language-focus-ltr-light.png');

    // Pressing Tab once more must exit the radio group directly (single Tab stop)
    await page.keyboard.press('Tab');
    const exitedGroup = await page.evaluate(() => {
      const el = document.activeElement;
      return {
        tag: el?.tagName,
        inFieldset: Boolean(el?.closest('fieldset')),
      };
    });
    assert.equal(exitedGroup.inFieldset, false, 'Second Tab must leave the radio group (single Tab stop)');

    // Shift+Tab must re-enter on the checked radio input
    await page.keyboard.press('Shift+Tab');
    assert.equal(
      await page.evaluate(() => document.activeElement?.getAttribute('value')),
      'auto',
      'Shift+Tab must re-enter the radio group on the checked radio'
    );

    // 4. Native LTR arrow-key navigation and wrap-around
    await page.keyboard.press('ArrowRight');
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('value')), 'en', 'ArrowRight must select English');
    assert.equal(await page.evaluate(() => window.__selectedLanguage), 'en');

    await page.keyboard.press('ArrowDown');
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('value')), 'es', 'ArrowDown must select Spanish');
    assert.equal(await page.evaluate(() => window.__selectedLanguage), 'es');

    await page.keyboard.press('ArrowLeft');
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('value')), 'en', 'ArrowLeft must move back to English');

    await page.keyboard.press('ArrowUp');
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('value')), 'auto', 'ArrowUp must move back to Auto');

    // Wrap-around from first item ('auto') backwards to last item ('ar', RTL)
    await page.keyboard.press('ArrowLeft');
    await page.waitForFunction(() => document.documentElement.dir === 'rtl', { timeout: 3000 });
    assert.equal(
      await page.evaluate(() => document.activeElement?.getAttribute('value')),
      'ar',
      'ArrowLeft from first item must wrap to Arabic and retain focus across dir="rtl" switch'
    );
    assert.equal(await page.evaluate(() => window.__selectedLanguage), 'ar');
    assert.equal(await page.evaluate(() => document.documentElement.dir), 'rtl', 'Selecting Arabic must set document dir="rtl"');

    await maybeScreenshot(page, 'dynamic-island-language-focus-rtl-ar.png');

    // 5. RTL arrow-key navigation (in RTL, ArrowLeft advances/wraps forward; ArrowRight moves backward)
    await page.keyboard.press('ArrowRight');
    await page.waitForFunction(() => document.documentElement.dir === 'ltr', { timeout: 3000 });
    assert.equal(
      await page.evaluate(() => document.activeElement?.getAttribute('value')),
      'hi',
      'In RTL, ArrowRight from Arabic must move to Hindi'
    );

    // Move back to Arabic via ArrowRight (now in LTR) then test ArrowLeft wrap-around in RTL
    await page.keyboard.press('ArrowRight');
    await page.waitForFunction(() => document.documentElement.dir === 'rtl', { timeout: 3000 });
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('value')), 'ar');

    await page.keyboard.press('ArrowLeft');
    await page.waitForFunction(() => document.documentElement.dir === 'ltr', { timeout: 3000 });
    assert.equal(
      await page.evaluate(() => document.activeElement?.getAttribute('value')),
      'auto',
      'In RTL, ArrowLeft from last item (Arabic) must wrap to Auto'
    );

    // 6. Escape restores focus to the left toggle button (which opened Dynamic Island)
    await page.keyboard.press('Escape');
    assert.equal(await leftToggle.getAttribute('aria-expanded'), 'false', 'Escape must collapse Dynamic Island');
    assert.equal(await leftToggle.getAttribute('aria-controls'), null, 'Collapsed left toggle must omit aria-controls after Escape');
    assert.equal(await rightToggle.getAttribute('aria-controls'), null, 'Collapsed right toggle must omit aria-controls after Escape');
    const focusedLeftToggle = await leftToggle.evaluate((el) => document.activeElement === el);
    assert.equal(focusedLeftToggle, true, 'Escape must restore focus to the activating left toggle button');

    // 7. Opening via the right toggle button and pressing Escape restores focus to the right toggle button
    await rightToggle.click();
    assert.equal(await rightToggle.getAttribute('aria-expanded'), 'true', 'Right toggle must expand Dynamic Island');
    assert.equal(await rightToggle.getAttribute('aria-controls'), leftControlsId, 'Expanded right toggle must bind aria-controls');
    await page.keyboard.press('Escape');
    assert.equal(await rightToggle.getAttribute('aria-expanded'), 'false', 'Escape must collapse Dynamic Island');
    assert.equal(await rightToggle.getAttribute('aria-controls'), null, 'Collapsed right toggle must omit aria-controls');
    const focusedRightToggle = await rightToggle.evaluate((el) => document.activeElement === el);
    assert.equal(focusedRightToggle, true, 'Escape must restore focus to the activating right toggle button');

    // 8. Expanded Dynamic Island traps focus, marks background <main> inert, and respects Escape defaultPrevented
    await rightToggle.click();
    assert.equal(await rightToggle.getAttribute('aria-expanded'), 'true');

    const inertStateOpen = await page.evaluate(() => {
      const main = document.querySelector('main');
      const root = document.getElementById('root');
      const header = document.querySelector('header');
      return {
        mainInert: Boolean(main?.hasAttribute('inert')),
        mainAriaHidden: main?.getAttribute('aria-hidden'),
        rootInert: Boolean(root?.hasAttribute('inert')),
        headerInert: Boolean(header?.hasAttribute('inert')),
      };
    });
    assert.equal(inertStateOpen.mainInert, true, 'Background <main> must be marked inert while Dynamic Island is expanded');
    assert.equal(inertStateOpen.mainAriaHidden, 'true', 'Background <main> must be aria-hidden while Dynamic Island is expanded');
    assert.equal(inertStateOpen.rootInert, false, '#root ancestor must not be marked inert for inline overlay');
    assert.equal(inertStateOpen.headerInert, false, '<header> must remain interactive while Dynamic Island is expanded');

    // Verify Shift+Tab from first focusable wraps to last focusable inside <header>
    await leftToggle.focus();
    await page.keyboard.press('Shift+Tab');
    const wrappedInsideHeader = await page.evaluate(() => {
      const header = document.querySelector('header');
      return Boolean(header && document.activeElement && header.contains(document.activeElement));
    });
    assert.equal(wrappedInsideHeader, true, 'Shift+Tab must wrap inside expanded Dynamic Island header');

    // Device-name inline edit: Escape (defaultPrevented) closes edit only and restores focus to edit button
    await page.getByRole('tab', { name: 'Overview' }).click();
    const editNameBtn = page.getByRole('button', { name: 'Edit device name' });
    await editNameBtn.click();
    const editInput = page.locator('header form input[type="text"]');
    await editInput.waitFor({ state: 'visible', timeout: 3000 });
    await page.keyboard.press('Escape');
    assert.equal(
      await rightToggle.getAttribute('aria-expanded'),
      'true',
      'Dynamic Island must remain open when inline device-name Escape is defaultPrevented'
    );
    await page.waitForFunction(
      () => document.activeElement?.getAttribute('aria-label') === 'Edit device name',
      { timeout: 3000 }
    );

    // Device-name inline edit Save restores focus to edit button
    await editNameBtn.click();
    await editInput.fill('Studio Mac');
    await editInput.press('Enter');
    await page.waitForFunction(
      () => document.activeElement?.getAttribute('aria-label') === 'Edit device name',
      { timeout: 3000 }
    );

    // 9. HeaderCustomizeTab Clear Search buttons restore focus to search input
    await page.getByRole('tab', { name: 'Customize' }).click();
    const searchInput = page.locator('header input[type="text"]').first();
    await searchInput.waitFor({ state: 'visible', timeout: 3000 });
    await searchInput.fill('zzzz-no-match');
    const inlineClearBtn = page.getByRole('button', { name: 'Clear search' }).first();
    await inlineClearBtn.click();
    await page.waitForFunction(
      () => document.activeElement?.tagName === 'INPUT',
      { timeout: 3000 }
    );

    await searchInput.fill('zzzz-no-match');
    const emptyClearBtn = page.getByRole('button', { name: 'Clear search' }).last();
    await emptyClearBtn.click();
    await page.waitForFunction(
      () => document.activeElement?.tagName === 'INPUT',
      { timeout: 3000 }
    );

    // 10. useTabList RTL arrow navigation in Dynamic Island tabs
    await page.locator('label', { has: page.locator('input[type="radio"][value="ar"]') }).click();
    await page.waitForFunction(() => document.documentElement.dir === 'rtl', { timeout: 3000 });
    const islandTabs = page.locator('header [role="tablist"] [role="tab"]');
    const overviewTab = islandTabs.nth(0);
    const secondTab = islandTabs.nth(1);
    const customizeTab = islandTabs.last();
    await overviewTab.click();
    await overviewTab.focus();
    await page.keyboard.press('ArrowLeft');
    assert.equal(
      await secondTab.getAttribute('aria-selected'),
      'true',
      'In RTL, ArrowLeft from Overview tab must advance to the second tab'
    );
    await page.keyboard.press('ArrowRight');
    assert.equal(
      await overviewTab.getAttribute('aria-selected'),
      'true',
      'In RTL, ArrowRight from the second tab must move back to Overview tab'
    );
    await maybeScreenshot(page, 'dynamic-island-rtl-tablist.png');
    await customizeTab.click();
    await page.locator('label', { has: page.locator('input[type="radio"][value="auto"]') }).click();
    await page.waitForFunction(() => document.documentElement.dir === 'ltr', { timeout: 3000 });

    // 11. Nested modal stacking on top of expanded Dynamic Island
    await overviewTab.click();
    const pairDeviceBtn = page.getByRole('button', { name: /QR|Pair|Add Device/i }).first();
    await pairDeviceBtn.click();
    const nestedModal = page.getByRole('dialog', { name: 'Nested Test Modal' });
    await nestedModal.waitFor({ state: 'visible', timeout: 3000 });

    const inertWhileNested = await page.evaluate(() => ({
      rootInert: Boolean(document.getElementById('root')?.hasAttribute('inert')),
    }));
    assert.equal(inertWhileNested.rootInert, true, '#root must be marked inert while portaled nested modal is open');

    await page.keyboard.press('Escape');
    await nestedModal.waitFor({ state: 'hidden', timeout: 3000 });
    const inertAfterNestedClose = await page.evaluate(() => ({
      rootInert: Boolean(document.getElementById('root')?.hasAttribute('inert')),
      mainInert: Boolean(document.querySelector('main')?.hasAttribute('inert')),
    }));
    assert.equal(inertAfterNestedClose.rootInert, false, '#root must be restored when nested modal closes');
    assert.equal(inertAfterNestedClose.mainInert, true, '<main> must remain inert while Dynamic Island is still expanded');

    // Final Escape collapses Dynamic Island and restores <main>
    await page.keyboard.press('Escape');
    assert.equal(await rightToggle.getAttribute('aria-expanded'), 'false');
    const mainInertAfterClose = await page.evaluate(() => Boolean(document.querySelector('main')?.hasAttribute('inert')));
    assert.equal(mainInertAfterClose, false, '<main> inert must be cleared after Dynamic Island collapses');

    console.log('  [PASS] Dynamic Island language picker, focus trap, inline edit, clear search, RTL tabs, and nested modal stacking');
  } finally {
    await context.close();
  }
}

async function main() {
  const server = await createServer({
    root: frontendRoot,
    logLevel: 'error',
    server: {
      host: '127.0.0.1',
      port: 0,
      strictPort: false,
    },
    plugins: [
      {
        name: 'airbridge-dynamic-island-keyboard-harness',
        configureServer(devServer) {
          devServer.middlewares.use(async (req, res, next) => {
            if (req.url && req.url.split('?')[0] === '/dynamic-island-keyboard.html') {
              const transformed = await devServer.transformIndexHtml(req.url, HARNESS_HTML);
              res.setHeader('Content-Type', 'text/html');
              res.end(transformed);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/@dynamic-island-keyboard-harness') return '\0dynamic-island-keyboard-harness';
          return null;
        },
        load(id) {
          if (id === '\0dynamic-island-keyboard-harness') return HARNESS_ENTRY;
          return null;
        },
      },
    ],
  });

  await server.listen();
  const address = server.httpServer?.address();
  const port = typeof address === 'object' && address ? address.port : 5173;
  const baseUrl = `http://127.0.0.1:${port}`;

  const executablePath = resolveChromiumExecutable();
  const browser = await chromium.launch({
    headless: true,
    executablePath,
    args: ['--no-sandbox', '--disable-gpu'],
  });

  try {
    await testLanguagePickerAndEscapeFocus(browser, baseUrl);
  } finally {
    await browser.close();
    await server.close();
  }

  console.log('\nAll Dynamic Island keyboard accessibility tests passed.');
}

main().catch((err) => {
  console.error('Dynamic Island keyboard accessibility test failed:', err);
  process.exit(1);
});
