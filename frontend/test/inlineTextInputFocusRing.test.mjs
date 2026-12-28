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
    <title>AirBridge InlineTextInput Focus Ring Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@inline-text-input-focus-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { InlineTextInput } from '/src/components/InlineTextInput.tsx';
import { IncomingTransferModal } from '/src/components/IncomingTransferModal.tsx';
import { VaultInlineRenameForm } from '/src/components/VaultInlineRenameForm.tsx';

const MOCK_SESSION = {
  sessionId: 'sess-focus-ring-test',
  sender: 'MacBook Pro',
  defaultDestinationDisplay: '~/Downloads/AirBridge',
  totalBytes: 307200,
  collisionCount: 1,
  files: [
    {
      relativePath: 'proposal.pdf',
      size: 204800,
      hasCollision: false,
    },
    {
      relativePath: 'design-mockup.png',
      size: 102400,
      hasCollision: true,
    },
  ],
};

function IncomingModalView() {
  const handlePreview = async (_sessionId, payload) => ({
    ok: true,
    destinationDisplay: payload?.destinationOverride || MOCK_SESSION.defaultDestinationDisplay,
    collisionCount: MOCK_SESSION.collisionCount,
    files: MOCK_SESSION.files,
  });

  const handleRespond = async () => ({ ok: true });

  return React.createElement(
    'main',
    { className: 'min-h-screen p-6', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
    React.createElement(IncomingTransferModal, {
      session: MOCK_SESSION,
      onPreview: handlePreview,
      onRespond: handleRespond,
    })
  );
}

function VaultFormsView() {
  return React.createElement(
    'main',
    { className: 'min-h-screen p-8 space-y-6', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
    React.createElement('h1', { className: 'text-base font-semibold' }, 'Vault Inline Rename Focus Ring Harness'),
    React.createElement(
      'section',
      {
        'data-testid': 'grid-card-container',
        className: 'w-72 overflow-hidden rounded-2xl p-3 border',
        style: { background: 'var(--surface-alt)', borderColor: 'var(--border)' },
      },
      React.createElement('p', { className: 'text-xs mb-2', style: { color: 'var(--text-secondary)' } }, 'Grid card (overflow-hidden, compact + inset)'),
      React.createElement(VaultInlineRenameForm, {
        targetPath: 'report.pdf',
        initialName: 'report.pdf',
        variant: 'grid',
        testIdPrefix: 'grid-rename',
        fallbackError: 'Rename failed',
        onRenamed: () => {},
        onError: () => {},
        onCancel: () => {},
      })
    ),
    React.createElement(
      'section',
      {
        'data-testid': 'list-row-container',
        className: 'max-w-xl rounded-xl p-4 border',
        style: { background: 'var(--surface)', borderColor: 'var(--border)' },
      },
      React.createElement('p', { className: 'text-xs mb-2', style: { color: 'var(--text-secondary)' } }, 'List row (default + outset)'),
      React.createElement(VaultInlineRenameForm, {
        targetPath: 'docs/quarterly-notes.md',
        initialName: 'quarterly-notes.md',
        parentPrefix: 'docs/',
        variant: 'list',
        testIdPrefix: 'list-rename',
        fallbackError: 'Rename failed',
        onRenamed: () => {},
        onError: () => {},
        onCancel: () => {},
      })
    ),
    React.createElement(
      'section',
      { className: 'max-w-xl rounded-xl p-4 border', style: { background: 'var(--surface)', borderColor: 'var(--border)' } },
      React.createElement('p', { className: 'text-xs mb-2', style: { color: 'var(--text-secondary)' } }, 'Defensive outline-none stripping check'),
      React.createElement(InlineTextInput, {
        'aria-label': 'Sanitized inline input',
        'data-testid': 'sanitized-input',
        defaultValue: 'sanitized.txt',
        className: 'outline-none focus:outline-none focus-visible:outline-none max-w-xs',
      })
    )
  );
}

function App() {
  const params = new URLSearchParams(window.location.search);
  const theme = params.get('theme') || 'light';
  const view = params.get('view') || 'modal';

  document.documentElement.classList.toggle('dark', theme === 'dark');

  if (view === 'vault') {
    return React.createElement(VaultFormsView);
  }
  return React.createElement(IncomingModalView);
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

async function getInputFocusMetrics(locator) {
  return locator.evaluate((el) => {
    const style = window.getComputedStyle(el);
    const rootStyle = window.getComputedStyle(document.documentElement);
    // Resolve --focus-ring via temporary probe so color formats match computed style
    const probe = document.createElement('span');
    probe.style.color = rootStyle.getPropertyValue('--focus-ring').trim();
    document.body.appendChild(probe);
    const expectedFocusRingColor = window.getComputedStyle(probe).color;
    probe.remove();

    return {
      matchesFocusVisible: el.matches(':focus-visible'),
      outlineStyle: style.outlineStyle,
      outlineWidth: style.outlineWidth,
      outlineColor: style.outlineColor,
      outlineOffset: style.outlineOffset,
      borderColor: style.borderColor,
      boxShadow: style.boxShadow,
      fontFamily: style.fontFamily,
      expectedFocusRingColor,
    };
  });
}

function assertVisibleFocusRing(metrics, { expectedOffset, label }) {
  assert.equal(metrics.matchesFocusVisible, true, `${label}: must match :focus-visible`);
  assert.equal(metrics.outlineStyle, 'solid', `${label}: outlineStyle must be solid`);
  assert.equal(metrics.outlineWidth, '2px', `${label}: outlineWidth must be 2px`);
  assert.equal(metrics.outlineColor, metrics.expectedFocusRingColor, `${label}: outlineColor must match --focus-ring`);
  assert.equal(metrics.outlineOffset, expectedOffset, `${label}: outlineOffset must be ${expectedOffset}`);
  assert.notEqual(metrics.boxShadow, 'none', `${label}: boxShadow offset halo must be present`);
}

function assertClearedFocusRing(metrics, label) {
  assert.equal(metrics.matchesFocusVisible, false, `${label}: must not match :focus-visible after blur`);
  assert.equal(metrics.outlineStyle, 'none', `${label}: outlineStyle must clear after focus moves away`);
  assert.equal(metrics.boxShadow, 'none', `${label}: boxShadow must clear after focus moves away`);
}

async function verifyIncomingModalInputs(browser, baseUrl, theme) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();
    await page.goto(`${baseUrl}/inline-text-input-focus.html?view=modal&theme=${theme}`);
    await page.waitForSelector('[role="dialog"]', { timeout: 5000 });

    // 1. Folder override monospace input
    await page.getByRole('button', { name: 'Override folder' }).click();
    const folderInput = page.getByLabel('Session destination folder override');
    await folderInput.waitFor({ state: 'visible' });
    await folderInput.focus();
    const folderFocused = await getInputFocusMetrics(folderInput);
    assertVisibleFocusRing(folderFocused, {
      expectedOffset: '-2px',
      label: `IncomingTransferModal folder input (${theme})`,
    });
    assert.match(folderFocused.fontFamily.toLowerCase(), /mono|consolas|menlo|courier/, `Folder input (${theme}) must use monospace font`);

    // Tab away to Apply button -> input ring clears immediately
    await page.keyboard.press('Tab');
    const folderBlurred = await getInputFocusMetrics(folderInput);
    assertClearedFocusRing(folderBlurred, `IncomingTransferModal folder input (${theme})`);

    // 2. Inline file rename input
    await page.getByRole('button', { name: 'Rename proposal.pdf' }).click();
    const renameInput = page.getByLabel('Edit filename for proposal.pdf');
    await renameInput.waitFor({ state: 'visible' });
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Edit filename for proposal.pdf');

    const renameFocused = await getInputFocusMetrics(renameInput);
    assertVisibleFocusRing(renameFocused, {
      expectedOffset: '-2px',
      label: `IncomingTransferModal file rename input (${theme})`,
    });

    await maybeScreenshot(page, `incoming-modal-focus-${theme}.png`);
    console.log(`  [PASS] IncomingTransferModal InlineTextInput focus ring (${theme})`);
  } finally {
    await context.close();
  }
}

async function verifyVaultInlineRenameInputs(browser, baseUrl, theme) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();
    await page.goto(`${baseUrl}/inline-text-input-focus.html?view=vault&theme=${theme}`);
    await page.waitForSelector('[data-testid="grid-rename-input"]', { timeout: 5000 });

    // 1. Grid variant (compact + inset inside overflow-hidden card)
    const gridInput = page.getByTestId('grid-rename-input');
    await gridInput.focus();
    const gridFocused = await getInputFocusMetrics(gridInput);
    assertVisibleFocusRing(gridFocused, {
      expectedOffset: '-2px',
      label: `VaultInlineRenameForm grid input (${theme})`,
    });

    // Verify grid input is completely inside overflow-hidden card bounds
    const [cardBox, gridInputBox] = await Promise.all([
      page.getByTestId('grid-card-container').boundingBox(),
      gridInput.boundingBox(),
    ]);
    assert.ok(cardBox && gridInputBox, 'Card and grid input bounding boxes must exist');
    assert.ok(
      gridInputBox.x >= cardBox.x &&
        gridInputBox.y >= cardBox.y &&
        gridInputBox.x + gridInputBox.width <= cardBox.x + cardBox.width &&
        gridInputBox.y + gridInputBox.height <= cardBox.y + cardBox.height,
      `Grid input (${theme}) must stay within overflow-hidden card bounds so inset focus ring never clips`
    );

    await maybeScreenshot(page, `vault-inline-rename-grid-focus-${theme}.png`);

    // Tab to Save button -> input focus ring clears immediately
    await page.keyboard.press('Tab');
    const gridBlurred = await getInputFocusMetrics(gridInput);
    assertClearedFocusRing(gridBlurred, `VaultInlineRenameForm grid input (${theme})`);

    // 2. List variant (default + outset)
    const listInput = page.getByTestId('list-rename-input');
    await listInput.focus();
    const listFocused = await getInputFocusMetrics(listInput);
    assertVisibleFocusRing(listFocused, {
      expectedOffset: '2px',
      label: `VaultInlineRenameForm list input (${theme})`,
    });

    await maybeScreenshot(page, `vault-inline-rename-list-focus-${theme}.png`);

    // 3. Defensive outline-none stripping check
    const sanitizedInput = page.getByTestId('sanitized-input');
    await sanitizedInput.focus();
    const sanitizedFocused = await getInputFocusMetrics(sanitizedInput);
    assertVisibleFocusRing(sanitizedFocused, {
      expectedOffset: '2px',
      label: `InlineTextInput outline-none sanitizer (${theme})`,
    });

    console.log(`  [PASS] VaultInlineRenameForm & InlineTextInput focus ring (${theme})`);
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
        name: 'airbridge-inline-text-input-focus-harness',
        configureServer(devServer) {
          devServer.middlewares.use(async (req, res, next) => {
            if (req.url && req.url.split('?')[0] === '/inline-text-input-focus.html') {
              const transformed = await devServer.transformIndexHtml(req.url, HARNESS_HTML);
              res.setHeader('Content-Type', 'text/html');
              res.end(transformed);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/@inline-text-input-focus-harness') return '\0inline-text-input-focus-harness';
          return null;
        },
        load(id) {
          if (id === '\0inline-text-input-focus-harness') return HARNESS_ENTRY;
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
    for (const theme of ['light', 'dark']) {
      await verifyIncomingModalInputs(browser, baseUrl, theme);
      await verifyVaultInlineRenameInputs(browser, baseUrl, theme);
    }
  } finally {
    await browser.close();
    await server.close();
  }

  console.log('\nAll InlineTextInput focus ring tests passed.');
}

main().catch((err) => {
  console.error('InlineTextInput focus ring test failed:', err);
  process.exit(1);
});
