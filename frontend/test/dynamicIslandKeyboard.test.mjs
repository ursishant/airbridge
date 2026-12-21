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
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import '/src/index.css';
import { I18nProvider, useTranslation } from '/src/i18n/index.ts';
import { Header } from '/src/components/Header.tsx';
import { AccessibleModal } from '/src/components/AccessibleModal.tsx';

function HarnessContent() {
  const { languagePreference, setLanguagePreference } = useTranslation();
  const [theme, setTheme] = useState('light');
  const [modalOpen, setModalOpen] = useState(false);
  const [uiPrefs, setUiPrefs] = useState({
    accentColor: 'blue',
    confettiEnabled: true,
    soundEnabled: true,
    compactStage: false,
    language: languagePreference,
    desktopNotificationsEnabled: false,
    autoClearCompletedTransfers: false,
  });

  const handleUpdateUiPrefs = (patch) => {
    setUiPrefs((prev) => ({ ...prev, ...patch }));
    if (patch.language !== undefined) {
      setLanguagePreference(patch.language);
    }
  };

  return React.createElement(
    'div',
    {
      className: 'min-h-screen pt-24 px-6',
      style: { background: 'var(--surface)', color: 'var(--text-primary)' },
    },
    React.createElement(Header, {
      isConnected: true,
      connectionState: 'connected',
      devices: [
        { id: 'dev-self', name: 'Test Mac', os: 'macos', isHost: true },
        { id: 'dev-peer', name: 'iPhone 15', os: 'ios', isHost: false },
      ],
      myDeviceId: 'dev-self',
      serverInfo: {
        ip: '192.168.1.42',
        port: 3000,
        isHost: true,
        hostOs: 'macos',
      },
      deviceName: 'Test Mac',
      roomSettings: {
        roomName: 'Design Studio',
        maxParticipants: 0,
      },
      uiPrefs: { ...uiPrefs, language: languagePreference },
      onUpdateUiPrefs: handleUpdateUiPrefs,
      onUpdateRoomSettings: async () => true,
      theme,
      activeTab: 'files',
      onTabChange: () => {},
      onToggleTheme: () => setTheme((prev) => (prev === 'dark' ? 'light' : 'dark')),
      onOpenQR: () => setModalOpen(true),
      onOpenOnTheGo: () => {},
      onUpdateName: () => {},
      onRingPhone: () => {},
      onPingMac: () => {},
    }),
    React.createElement(
      'main',
      { className: 'max-w-xl mx-auto space-y-4' },
      React.createElement('h1', { className: 'text-lg font-semibold' }, 'Dynamic Island Keyboard Harness')
    ),
    React.createElement(
      AccessibleModal,
      {
        isOpen: modalOpen,
        onClose: () => setModalOpen(false),
        ariaLabel: 'Quick pair test modal',
      },
      React.createElement(
        'div',
        { className: 'p-4 space-y-3' },
        React.createElement('p', null, 'Modal content'),
        React.createElement('button', { type: 'button', onClick: () => setModalOpen(false) }, 'Close modal')
      )
    )
  );
}

function App() {
  return React.createElement(I18nProvider, null, React.createElement(HarnessContent));
}

createRoot(document.getElementById('root')).render(React.createElement(App));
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
  await page.waitForTimeout(220);
  await page.screenshot({ path: path.join(dir, filename) });
}

async function getRadioState(page) {
  return page.evaluate(() => {
    const radios = Array.from(document.querySelectorAll('[role="radiogroup"] [role="radio"]'));
    return radios.map((el) => ({
      lang: el.getAttribute('lang') || 'auto',
      ariaChecked: el.getAttribute('aria-checked'),
      tabIndex: el.tabIndex,
      focused: document.activeElement === el,
      text: el.textContent?.trim() || '',
    }));
  });
}

async function testDynamicIslandLanguageRadiogroupAndEscape(browser, baseUrl) {
  console.log('Testing Dynamic Island roving radiogroup and Escape focus restoration...');
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    reducedMotion: 'reduce',
    serviceWorkers: 'block',
  });
  try {
    const page = await context.newPage();
    await page.addInitScript(() => {
      window.localStorage.removeItem('airbridge_ui_prefs');
    });
    await page.goto(`${baseUrl}/dynamic-island-keyboard.html`);
    await page.waitForSelector('header button[aria-expanded]', { timeout: 5000 });

    const toggleButtons = page.locator('header button[aria-expanded]');
    assert.equal(await toggleButtons.count(), 2, 'Expected two Dynamic Island toggle buttons');
    const brandToggle = toggleButtons.nth(0);
    const chevronToggle = toggleButtons.nth(1);

    // 1. Expand Dynamic Island via chevron toggle button and open Customize tab
    await chevronToggle.click();
    await page.waitForSelector('[role="tablist"]', { timeout: 5000 });
    await page.getByRole('tab', { name: 'Customize' }).click();
    await page.waitForSelector('[role="radiogroup"]', { timeout: 5000 });

    // 2. Verify single Tab stop across all 9 radio buttons
    const initialRadios = await getRadioState(page);
    assert.equal(initialRadios.length, 9, 'Expected 9 language radio options (Auto + 8 locales)');
    const tabbableInitial = initialRadios.filter((r) => r.tabIndex === 0);
    assert.equal(tabbableInitial.length, 1, 'Exactly 1 radio button must have tabIndex === 0');
    assert.equal(tabbableInitial[0].lang, 'auto', 'Auto radio must initially be the single Tab stop');
    assert.equal(
      initialRadios.filter((r) => r.tabIndex === -1).length,
      8,
      'Remaining 8 radio buttons must have tabIndex === -1'
    );

    // 3. Focus Auto radio and test LTR ArrowRight, ArrowDown, ArrowUp, End, Home, and wrap-around
    const autoRadio = page.locator('[role="radiogroup"] [role="radio"]').first();
    await autoRadio.focus();

    await page.keyboard.press('ArrowRight');
    let state = await getRadioState(page);
    assert.equal(state.filter((r) => r.tabIndex === 0).length, 1, 'Single Tab stop after ArrowRight');
    assert.equal(state[1].lang, 'en');
    assert.equal(state[1].ariaChecked, 'true', 'English must be checked after ArrowRight from Auto');
    assert.equal(state[1].tabIndex, 0, 'English must have tabIndex 0');
    assert.equal(state[1].focused, true, 'Focus must move to English radio');
    assert.equal(state[0].ariaChecked, 'false', 'Auto must be unchecked');
    assert.equal(state[0].tabIndex, -1, 'Auto must have tabIndex -1');
    await maybeScreenshot(page, 'dynamic-island-radiogroup-ltr-focus.png');

    await page.keyboard.press('ArrowDown');
    state = await getRadioState(page);
    assert.equal(state[2].lang, 'es');
    assert.equal(state[2].ariaChecked, 'true', 'Spanish must be checked after ArrowDown from English');
    assert.equal(state[2].focused, true, 'Focus must move to Spanish radio');

    await page.keyboard.press('ArrowUp');
    state = await getRadioState(page);
    assert.equal(state[1].lang, 'en');
    assert.equal(state[1].ariaChecked, 'true', 'English must be checked after ArrowUp from Spanish');
    assert.equal(state[1].focused, true, 'Focus must return to English radio');

    await page.keyboard.press('Home');
    state = await getRadioState(page);
    assert.equal(state[0].lang, 'auto');
    assert.equal(state[0].ariaChecked, 'true', 'Auto must be checked after Home');
    assert.equal(state[0].focused, true, 'Focus must move to Auto radio on Home');

    // Wrap-around in LTR: ArrowLeft from Auto (index 0) wraps to Arabic (index 8)
    await page.keyboard.press('ArrowLeft');
    await page.waitForFunction(() => document.documentElement.dir === 'rtl');
    state = await getRadioState(page);
    assert.equal(state[8].lang, 'ar');
    assert.equal(state[8].ariaChecked, 'true', 'Arabic must be checked after ArrowLeft wrap from Auto');
    assert.equal(state[8].tabIndex, 0, 'Arabic must have tabIndex 0');
    assert.equal(state[8].focused, true, 'Focus must remain on Arabic radio across LTR -> RTL re-render');
    await maybeScreenshot(page, 'dynamic-island-radiogroup-rtl-focus.png');

    // 4. Verify RTL reversal: in Arabic (dir="rtl"), ArrowLeft advances (wraps to Auto)
    await page.keyboard.press('ArrowLeft');
    await page.waitForFunction(() => document.documentElement.dir === 'ltr');
    state = await getRadioState(page);
    assert.equal(state[0].lang, 'auto');
    assert.equal(state[0].ariaChecked, 'true', 'ArrowLeft in RTL must advance/wrap from Arabic to Auto');
    assert.equal(state[0].focused, true, 'Focus must move to Auto radio after RTL ArrowLeft');

    // Jump to Arabic via End, then verify ArrowRight in RTL moves back to Hindi (index 7)
    await page.keyboard.press('End');
    await page.waitForFunction(() => document.documentElement.dir === 'rtl');
    state = await getRadioState(page);
    assert.equal(state[8].lang, 'ar');
    assert.equal(state[8].focused, true, 'End must jump to Arabic radio');

    await page.keyboard.press('ArrowRight');
    await page.waitForFunction(() => document.documentElement.dir === 'ltr');
    state = await getRadioState(page);
    assert.equal(state[7].lang, 'hi');
    assert.equal(state[7].ariaChecked, 'true', 'ArrowRight in RTL must move back from Arabic to Hindi');
    assert.equal(state[7].focused, true, 'Focus must move to Hindi radio after RTL ArrowRight');

    // ArrowDown from Hindi -> Arabic -> ArrowDown wraps to Auto
    await page.keyboard.press('ArrowDown');
    await page.waitForFunction(() => document.documentElement.dir === 'rtl');
    await page.keyboard.press('ArrowDown');
    await page.waitForFunction(() => document.documentElement.dir === 'ltr');
    state = await getRadioState(page);
    assert.equal(state[0].lang, 'auto');
    assert.equal(state[0].focused, true, 'ArrowDown must wrap from Arabic to Auto');

    // 5. Escape collapses Dynamic Island and restores focus to chevron toggle button
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => {
      const btn = document.querySelectorAll('header button[aria-expanded]')[1];
      return btn && btn.getAttribute('aria-expanded') === 'false';
    });
    const activeAfterChevronEscape = await page.evaluate(() => {
      const toggles = document.querySelectorAll('header button[aria-expanded]');
      return {
        tagName: document.activeElement?.tagName,
        isChevronToggle: document.activeElement === toggles[1],
        isBrandToggle: document.activeElement === toggles[0],
      };
    });
    assert.equal(
      activeAfterChevronEscape.isChevronToggle,
      true,
      `Escape must restore focus to chevron toggle button, got ${JSON.stringify(activeAfterChevronEscape)}`
    );
    await maybeScreenshot(page, 'dynamic-island-escape-restored-focus.png');

    // 6. Expand via brand toggle button, then Escape restores focus to brand toggle button
    await brandToggle.click();
    await page.waitForSelector('[role="tablist"]', { timeout: 5000 });
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => {
      const btn = document.querySelectorAll('header button[aria-expanded]')[0];
      return btn && btn.getAttribute('aria-expanded') === 'false';
    });
    const activeAfterBrandEscape = await page.evaluate(() => {
      const toggles = document.querySelectorAll('header button[aria-expanded]');
      return {
        tagName: document.activeElement?.tagName,
        isBrandToggle: document.activeElement === toggles[0],
      };
    });
    assert.equal(
      activeAfterBrandEscape.isBrandToggle,
      true,
      `Escape must restore focus to brand toggle button, got ${JSON.stringify(activeAfterBrandEscape)}`
    );

    // 7. When an AccessibleModal is open while Dynamic Island is expanded,
    // Escape closes the modal (e.defaultPrevented) without collapsing Dynamic Island
    await chevronToggle.click();
    await page.waitForSelector('[role="tablist"]', { timeout: 5000 });
    await page.getByRole('button', { name: 'Pair' }).click();
    await page.waitForSelector('[role="dialog"]', { timeout: 5000 });

    await page.keyboard.press('Escape');
    await page.waitForSelector('[role="dialog"]', { state: 'detached', timeout: 5000 });
    assert.equal(
      await chevronToggle.getAttribute('aria-expanded'),
      'true',
      'Dynamic Island must remain expanded when an open modal handles Escape'
    );

    // Next Escape closes Dynamic Island and restores focus to chevron toggle
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => {
      const btn = document.querySelectorAll('header button[aria-expanded]')[1];
      return btn && btn.getAttribute('aria-expanded') === 'false';
    });
    assert.equal(
      await page.evaluate(() => document.activeElement === document.querySelectorAll('header button[aria-expanded]')[1]),
      true,
      'Subsequent Escape must collapse Dynamic Island and restore focus to chevron toggle'
    );

    console.log('  [PASS] Dynamic Island roving radiogroup and Escape focus restoration');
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
    await testDynamicIslandLanguageRadiogroupAndEscape(browser, baseUrl);
  } finally {
    await browser.close();
    await server.close();
  }

  console.log('\nAll Dynamic Island keyboard accessibility tests passed.');
}

main().catch((err) => {
  console.error('Dynamic Island keyboard test failed:', err);
  process.exit(1);
});
