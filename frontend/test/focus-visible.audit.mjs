import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from 'playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '..');

const EXPECTED_FOCUS_RING_RGB = {
  light: 'rgb(37, 99, 235)',
  dark: 'rgb(96, 165, 250)',
};

const VIEWPORTS = [
  { name: 'desktop', width: 1280, height: 900 },
  { name: 'mobile', width: 390, height: 844 },
];

const HARNESS_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>AirBridge Focus-Visible Audit Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@focus-visible-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { TransferManagerProvider } from '/src/contexts/TransferManagerContext.tsx';
import { ShareLinkModal } from '/src/components/ShareLinkModal.tsx';
import { FileTransfer } from '/src/components/FileTransfer.tsx';
import { OnTheGoModal } from '/src/components/OnTheGoModal.tsx';

const MOCK_SERVER_INFO = {
  primaryIp: '192.168.1.42',
  port: 5050,
  httpsPort: 5443,
  os: 'macOS',
  isMac: true,
  isWindows: false,
  isLinux: false,
  isHost: true,
  tlsFingerprint: 'AA:BB:CC:DD:EE:FF:11:22:33:44:55:66',
  allIps: [{ address: '192.168.1.42', interface: 'en0', isWifi: true }],
  officeSecurity: {
    enabled: false,
    pin: '',
    authenticated: true,
    requiresAuth: false,
    isPendingApproval: false,
  },
  approvedDevices: [],
  pendingApprovalRequests: [],
};

const MOCK_FILE = {
  name: 'quarterly-report.pdf',
  size: 245760,
  path: '/uploads/quarterly-report.pdf',
  mtimeMs: Date.now() - 60_000,
  isDirectory: false,
};

function FocusVisibleHarness() {
  const params = new URLSearchParams(window.location.search);
  const view = params.get('view') || 'share-link';
  const savedTheme = localStorage.getItem('airbridge_theme');
  document.documentElement.classList.toggle('dark', savedTheme === 'dark');

  if (view === 'share-link') {
    return React.createElement(
      'main',
      { className: 'min-h-screen p-6', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
      React.createElement(ShareLinkModal, {
        target: { relPath: 'quarterly-report.pdf', name: 'quarterly-report.pdf', size: 245760 },
        onClose: () => {},
        serverInfo: MOCK_SERVER_INFO,
        showToast: () => {},
      })
    );
  }

  if (view === 'file-transfer') {
    return React.createElement(
      TransferManagerProvider,
      null,
      React.createElement(
        'main',
        { className: 'min-h-screen max-w-4xl mx-auto p-6', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
        React.createElement(FileTransfer, {
          isMac: true,
          serverInfo: MOCK_SERVER_INFO,
          files: [MOCK_FILE],
          onOptimisticRemove: () => {},
          onRefreshFiles: () => {},
          autoReceiveDrops: false,
          onToggleAutoReceiveDrops: () => {},
          mobileTurboParallel: false,
          onToggleMobileTurboParallel: () => {},
          showToast: () => {},
          roomSettings: {
            roomName: 'AirBridge Room',
            maxParticipants: 0,
            allowUploads: true,
            allowChat: true,
            allowClipboard: true,
            collisionPolicy: 'auto_suffix',
          },
          onUpdateRoomSettings: async () => true,
        })
      )
    );
  }

  return React.createElement(
    'main',
    { className: 'min-h-screen p-6', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
    React.createElement(OnTheGoModal, {
      isOpen: true,
      onClose: () => {},
      deferredPrompt: null,
      onInstallPwa: () => {},
    })
  );
}

createRoot(document.getElementById('root')).render(
  React.createElement(LazyMotion, { features: domAnimation, strict: true }, React.createElement(FocusVisibleHarness))
);
`;

function resolveChromiumExecutable() {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
    return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  }
  const bundled = chromium.executablePath();
  if (bundled && fs.existsSync(bundled)) {
    return undefined;
  }
  const fallbacks = ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
  for (const candidate of fallbacks) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

async function setupMockRoutes(page) {
  const mockShareLink = {
    id: 'share-audit-1',
    mode: 'send',
    sharePath: '/s/audit-token-123',
    path: 'quarterly-report.pdf',
    relPath: 'quarterly-report.pdf',
    name: 'quarterly-report.pdf',
    size: 245760,
    expiresIn: '1h',
    expiresAt: Date.now() + 3600_000,
    requirePin: false,
    singleUse: false,
    maxDownloads: null,
    downloadCount: 0,
    autoAccept: false,
    pendingRequests: [],
  };

  await page.route('**/api/share-links*', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ links: [mockShareLink] }),
    })
  );

  await page.route('**/api/files*', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        files: [
          {
            name: 'quarterly-report.pdf',
            size: 245760,
            path: '/api/files/quarterly-report.pdf',
            modified: Date.now(),
            isDirectory: false,
          },
        ],
      }),
    })
  );

  await page.route('**/api/info*', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        primaryIp: '192.168.1.42',
        port: 5050,
        httpsPort: 5443,
        os: 'macOS',
        isMac: true,
        isHost: true,
      }),
    })
  );

  await page.route('**/api/update/status*', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ available: false }),
    })
  );
}

async function waitTwoFrames(page) {
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  );
}

async function inspectActiveFocus(page, expectedOutlineRgb) {
  await waitTwoFrames(page);
  return page.evaluate((expectedRgb) => {
    const el = document.activeElement;
    if (!el || el === document.body || el === document.documentElement) {
      return { ok: false, reason: 'No active element focused' };
    }

    const describeEl = (node) => {
      const tag = node.tagName.toLowerCase();
      const testId = node.getAttribute('data-testid');
      const aria = node.getAttribute('aria-label');
      const text = (node.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 40);
      return [tag, testId ? `[data-testid="${testId}"]` : '', aria ? `[aria-label="${aria}"]` : '', text ? `"${text}"` : '']
        .filter(Boolean)
        .join(' ');
    };

    const readIndicator = (node) => {
      const style = window.getComputedStyle(node);
      const outlineWidth = parseFloat(style.outlineWidth) || 0;
      const outlineOffset = parseFloat(style.outlineOffset) || 0;
      const hasOutline =
        style.outlineStyle !== 'none' &&
        outlineWidth >= 1.5 &&
        style.outlineColor !== 'rgba(0, 0, 0, 0)' &&
        style.outlineColor !== 'transparent';
      const hasShadow = Boolean(style.boxShadow && style.boxShadow !== 'none');
      return {
        node,
        style,
        outlineStyle: style.outlineStyle,
        outlineWidth: style.outlineWidth,
        outlineWidthPx: outlineWidth,
        outlineOffset: style.outlineOffset,
        outlineOffsetPx: outlineOffset,
        outlineColor: style.outlineColor,
        boxShadow: style.boxShadow,
        hasOutline,
        hasShadow,
        colorMatches: style.outlineColor === expectedRgb,
      };
    };

    const selfIndicator = readIndicator(el);
    const focusWithinWrapper = el.closest('.ab-focus-within');
    const wrapperIndicator = focusWithinWrapper ? readIndicator(focusWithinWrapper) : null;

    const usesWrapper = !selfIndicator.hasOutline && Boolean(wrapperIndicator?.hasOutline);
    const activeIndicator = usesWrapper ? wrapperIndicator : selfIndicator;
    const indicatorEl = activeIndicator.node;

    const rect = indicatorEl.getBoundingClientRect();
    const outward = Math.max(0, activeIndicator.outlineOffsetPx + activeIndicator.outlineWidthPx);
    const ringRect = {
      left: rect.left - outward,
      top: rect.top - outward,
      right: rect.right + outward,
      bottom: rect.bottom + outward,
    };

    const clippings = [];
    const tolerance = 0.75;
    let ancestor = indicatorEl.parentElement;
    while (ancestor && ancestor !== document.documentElement) {
      const aStyle = window.getComputedStyle(ancestor);
      const clipsX = aStyle.overflowX === 'hidden' || aStyle.overflowX === 'clip';
      const clipsY = aStyle.overflowY === 'hidden' || aStyle.overflowY === 'clip';
      if (clipsX || clipsY) {
        const aRect = ancestor.getBoundingClientRect();
        if (clipsX && (ringRect.left < aRect.left - tolerance || ringRect.right > aRect.right + tolerance)) {
          clippings.push({
            axis: 'x',
            ancestor: describeEl(ancestor),
            ancestorClasses: ancestor.className?.toString?.().slice(0, 120) || '',
            ring: { left: Math.round(ringRect.left * 10) / 10, right: Math.round(ringRect.right * 10) / 10 },
            bounds: { left: Math.round(aRect.left * 10) / 10, right: Math.round(aRect.right * 10) / 10 },
          });
        }
        if (clipsY && (ringRect.top < aRect.top - tolerance || ringRect.bottom > aRect.bottom + tolerance)) {
          clippings.push({
            axis: 'y',
            ancestor: describeEl(ancestor),
            ancestorClasses: ancestor.className?.toString?.().slice(0, 120) || '',
            ring: { top: Math.round(ringRect.top * 10) / 10, bottom: Math.round(ringRect.bottom * 10) / 10 },
            bounds: { top: Math.round(aRect.top * 10) / 10, bottom: Math.round(aRect.bottom * 10) / 10 },
          });
        }
      }
      ancestor = ancestor.parentElement;
    }

    return {
      ok: true,
      element: describeEl(el),
      indicatorElement: describeEl(indicatorEl),
      usesWrapper,
      matchesFocusVisible: el.matches(':focus-visible'),
      outlineStyle: activeIndicator.outlineStyle,
      outlineWidth: activeIndicator.outlineWidth,
      outlineOffset: activeIndicator.outlineOffset,
      outlineColor: activeIndicator.outlineColor,
      boxShadow: activeIndicator.boxShadow,
      hasOutline: activeIndicator.hasOutline,
      hasShadow: activeIndicator.hasShadow,
      colorMatches: activeIndicator.colorMatches,
      clippings,
    };
  }, expectedOutlineRgb);
}

async function maybeScreenshot(page, filename) {
  if (!process.env.FOCUS_VISIBLE_SCREENSHOT_DIR) return;
  fs.mkdirSync(process.env.FOCUS_VISIBLE_SCREENSHOT_DIR, { recursive: true });
  await page.screenshot({
    path: path.join(process.env.FOCUS_VISIBLE_SCREENSHOT_DIR, filename),
  });
}

async function tabUntilPredicate(page, predicateFn, arg = null, maxTabs = 40) {
  for (let i = 0; i < maxTabs; i += 1) {
    await page.keyboard.press('Tab');
    const matched = await page.evaluate(predicateFn, arg);
    if (matched) return true;
  }
  return false;
}

async function auditShareLinkModal(page, baseUrl, theme, viewport, failures) {
  const label = `${theme}/${viewport.name}: ShareLinkModal`;
  const expectedRgb = EXPECTED_FOCUS_RING_RGB[theme];

  await page.goto(`${baseUrl}/focus-visible-harness.html?view=share-link`, { waitUntil: 'networkidle' });
  await page.waitForSelector('input[readonly][value*="/s/audit-token-123"]', { timeout: 10000 });
  await page.waitForTimeout(200);

  // 1. Tab to main modal read-only share URL input
  const reachedMainInput = await tabUntilPredicate(
    page,
    () => {
      const el = document.activeElement;
      return Boolean(el && el.tagName === 'INPUT' && el.hasAttribute('readonly'));
    }
  );

  if (!reachedMainInput) {
    failures.push({ label, reason: 'Could not reach main read-only share URL input via Tab' });
    console.error(`  [FAIL] ${label}: main URL input unreachable`);
    return;
  }

  const mainInputFocus = await inspectActiveFocus(page, expectedRgb);
  if (
    !mainInputFocus.ok ||
    !mainInputFocus.matchesFocusVisible ||
    !mainInputFocus.hasOutline ||
    !mainInputFocus.colorMatches ||
    mainInputFocus.outlineOffset !== '-2px' ||
    !String(mainInputFocus.boxShadow).includes('inset') ||
    mainInputFocus.clippings.length > 0
  ) {
    failures.push({
      label: `${label} (main URL input)`,
      reason: `Expected unclipped inset two-color focus indicator, got ${JSON.stringify(mainInputFocus)}`,
    });
    console.error(`  [FAIL] ${label}: main URL input focus check failed`);
    return;
  }

  await maybeScreenshot(page, `share-link-url-${viewport.name}-${theme}.png`);

  // 2. Press Tab to move from URL input to Copy button
  await page.keyboard.press('Tab');
  const copyBtnFocus = await inspectActiveFocus(page, expectedRgb);
  if (
    !copyBtnFocus.ok ||
    !copyBtnFocus.matchesFocusVisible ||
    !copyBtnFocus.hasOutline ||
    !copyBtnFocus.colorMatches ||
    !copyBtnFocus.hasShadow ||
    copyBtnFocus.clippings.length > 0
  ) {
    failures.push({
      label: `${label} (Copy button)`,
      reason: `Expected unclipped two-color focus indicator on Copy button, got ${JSON.stringify(copyBtnFocus)}`,
    });
    console.error(`  [FAIL] ${label}: Copy button focus check failed`);
    return;
  }

  // 3. Open QR Zoom modal and verify the second read-only share URL input
  await page.locator('[data-testid="share-qr-zoom-btn"]').click();
  await page.waitForFunction(() => document.querySelectorAll('input[readonly]').length >= 2, null, {
    timeout: 5000,
  });
  await page.waitForTimeout(200);

  const reachedZoomInput = await tabUntilPredicate(
    page,
    () => {
      const inputs = Array.from(document.querySelectorAll('input[readonly]'));
      const zoomInput = inputs[inputs.length - 1];
      return Boolean(zoomInput && document.activeElement === zoomInput);
    }
  );

  if (!reachedZoomInput) {
    failures.push({ label: `${label} (QR zoom URL input)`, reason: 'Could not reach QR zoom URL input via Tab' });
    console.error(`  [FAIL] ${label}: QR zoom URL input unreachable`);
    return;
  }

  const zoomInputFocus = await inspectActiveFocus(page, expectedRgb);
  if (
    !zoomInputFocus.ok ||
    !zoomInputFocus.matchesFocusVisible ||
    !zoomInputFocus.hasOutline ||
    !zoomInputFocus.colorMatches ||
    zoomInputFocus.outlineOffset !== '-2px' ||
    !String(zoomInputFocus.boxShadow).includes('inset') ||
    zoomInputFocus.clippings.length > 0
  ) {
    failures.push({
      label: `${label} (QR zoom URL input)`,
      reason: `Expected unclipped inset two-color focus indicator on QR zoom URL input, got ${JSON.stringify(zoomInputFocus)}`,
    });
    console.error(`  [FAIL] ${label}: QR zoom URL input focus check failed`);
    return;
  }

  await maybeScreenshot(page, `share-link-zoom-url-${viewport.name}-${theme}.png`);
  console.log(`  [PASS] ${label}`);
}

async function auditFileTransferCollisionPolicy(page, baseUrl, theme, viewport, failures) {
  const label = `${theme}/${viewport.name}: FileTransfer collision policy`;
  const expectedRgb = EXPECTED_FOCUS_RING_RGB[theme];

  await page.goto(`${baseUrl}/focus-visible-harness.html?view=file-transfer`, { waitUntil: 'networkidle' });
  await page.waitForSelector('[data-testid="collision-policy-select"]', { timeout: 10000 });
  await page.waitForTimeout(200);

  // 1. Tab to the collision policy select
  const reachedSelect = await tabUntilPredicate(
    page,
    () => {
      const select = document.querySelector('[data-testid="collision-policy-select"]');
      return Boolean(select && document.activeElement === select);
    },
    null,
    50
  );

  if (!reachedSelect) {
    failures.push({ label, reason: 'Could not reach collision-policy-select via Tab' });
    console.error(`  [FAIL] ${label}: select unreachable via Tab`);
    return;
  }

  const focusInfo = await inspectActiveFocus(page, expectedRgb);
  if (
    !focusInfo.ok ||
    !focusInfo.matchesFocusVisible ||
    !focusInfo.usesWrapper ||
    !focusInfo.hasOutline ||
    !focusInfo.colorMatches ||
    !focusInfo.hasShadow ||
    focusInfo.outlineOffset !== '2px' ||
    focusInfo.clippings.length > 0
  ) {
    failures.push({
      label,
      reason: `Expected unclipped two-color .ab-focus-within ring on collision-policy-control, got ${JSON.stringify(focusInfo)}`,
    });
    console.error(`  [FAIL] ${label}: wrapper focus-within check failed`);
    return;
  }

  await maybeScreenshot(page, `file-transfer-collision-${viewport.name}-${theme}.png`);

  // 2. Verify mouse focus does not leave a persistent :has(:focus-visible) ring on Chromium
  await page.locator('main').click({ position: { x: 8, y: 8 } });
  await waitTwoFrames(page);
  const afterBlurOutline = await page.evaluate(() => {
    const wrapper = document.querySelector('[data-testid="collision-policy-control"]');
    if (!wrapper) return null;
    const style = window.getComputedStyle(wrapper);
    return {
      outlineStyle: style.outlineStyle,
      outlineWidth: style.outlineWidth,
    };
  });

  if (afterBlurOutline?.outlineStyle !== 'none' && afterBlurOutline?.outlineWidth !== '0px') {
    failures.push({
      label,
      reason: `Expected wrapper focus ring to clear after blur, got ${JSON.stringify(afterBlurOutline)}`,
    });
    console.error(`  [FAIL] ${label}: focus ring stuck after blur`);
    return;
  }

  console.log(`  [PASS] ${label}`);
}

async function auditOnTheGoStep(page, label, expectedRgb, minControls, screenshotName, failures) {
  const visited = [];
  const seenKeys = new Set();

  for (let i = 0; i < 35; i += 1) {
    await page.keyboard.press('Tab');
    const info = await inspectActiveFocus(page, expectedRgb);
    if (!info.ok) {
      failures.push({ label, reason: `Lost focus on Tab #${i + 1}: ${info.reason}` });
      console.error(`  [FAIL] ${label}: lost focus`);
      return false;
    }

    const activeKey = await page.evaluate(() => {
      const el = document.activeElement;
      if (!el) return '';
      const dialog = document.querySelector('[role="dialog"]');
      const focusables = dialog ? Array.from(dialog.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')) : [];
      const idx = focusables.indexOf(el);
      return `${idx}:${el.tagName}:${(el.textContent || '').trim().slice(0, 30)}`;
    });

    if (seenKeys.has(activeKey)) {
      break;
    }
    seenKeys.add(activeKey);
    visited.push({ key: activeKey, info });

    if (
      !info.matchesFocusVisible ||
      !info.hasOutline ||
      !info.colorMatches ||
      !info.hasShadow ||
      info.clippings.length > 0
    ) {
      failures.push({
        label: `${label} -> ${info.element}`,
        reason: `Missing or clipped focus indicator: ${JSON.stringify(info)}`,
      });
      console.error(`  [FAIL] ${label}: ${info.element} failed focus/clipping check`);
      return false;
    }

    // Capture screenshot on the last visited control (typically a footer edge button) or mid-step
    if (screenshotName && visited.length === minControls) {
      await maybeScreenshot(page, screenshotName);
    }
  }

  if (visited.length < minControls) {
    failures.push({
      label,
      reason: `Expected at least ${minControls} focusable controls, visited ${visited.length}`,
    });
    console.error(`  [FAIL] ${label}: visited only ${visited.length} controls`);
    return false;
  }

  return true;
}

async function auditOnTheGoModal(page, baseUrl, theme, viewport, failures) {
  const baseLabel = `${theme}/${viewport.name}: OnTheGoModal`;
  const expectedRgb = EXPECTED_FOCUS_RING_RGB[theme];

  await page.goto(`${baseUrl}/focus-visible-harness.html?view=on-the-go`, { waitUntil: 'networkidle' });
  await page.waitForSelector('[role="dialog"]', { timeout: 10000 });
  await page.waitForTimeout(240);

  const step1Ok = await auditOnTheGoStep(
    page,
    `${baseLabel} (Step 1)`,
    expectedRgb,
    10,
    `on-the-go-step1-${viewport.name}-${theme}.png`,
    failures
  );
  if (!step1Ok) return;

  // Advance to Step 2
  const continueBtn = page.locator('[role="dialog"] button.ab-btn-primary');
  await continueBtn.click();
  await page.waitForSelector('[role="progressbar"]', { timeout: 5000 });
  await page.waitForTimeout(260);

  const step2Ok = await auditOnTheGoStep(
    page,
    `${baseLabel} (Step 2)`,
    expectedRgb,
    7,
    `on-the-go-step2-${viewport.name}-${theme}.png`,
    failures
  );
  if (!step2Ok) return;

  console.log(`  [PASS] ${baseLabel} (Step 1 & Step 2)`);
}

async function auditTheme(browser, baseUrl, theme, failures) {
  console.log(`\nAuditing focus visibility (${theme} theme):`);

  for (const viewport of VIEWPORTS) {
    const context = await browser.newContext({
      viewport: { width: viewport.width, height: viewport.height },
      serviceWorkers: 'block',
      reducedMotion: 'reduce',
    });
    await context.addInitScript((selectedTheme) => {
      localStorage.setItem('airbridge_theme', selectedTheme);
      document.documentElement?.classList.toggle('dark', selectedTheme === 'dark');
    }, theme);

    try {
      const page = await context.newPage();
      page.on('pageerror', (err) => {
        console.error(`  [PAGEERROR ${theme}/${viewport.name}]`, err.stack || err.message);
      });
      await setupMockRoutes(page);
      await auditShareLinkModal(page, baseUrl, theme, viewport, failures);
      await auditFileTransferCollisionPolicy(page, baseUrl, theme, viewport, failures);
      await auditOnTheGoModal(page, baseUrl, theme, viewport, failures);
    } finally {
      await context.close();
    }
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
        name: 'airbridge-focus-visible-harness',
        configureServer(devServer) {
          devServer.middlewares.use(async (req, res, next) => {
            if (req.url && req.url.split('?')[0] === '/focus-visible-harness.html') {
              const transformed = await devServer.transformIndexHtml(req.url, HARNESS_HTML);
              res.setHeader('Content-Type', 'text/html');
              res.end(transformed);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/@focus-visible-harness') return '\0focus-visible-harness';
          return null;
        },
        load(id) {
          if (id === '\0focus-visible-harness') return HARNESS_ENTRY;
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

  const failures = [];
  try {
    await auditTheme(browser, baseUrl, 'light', failures);
    await auditTheme(browser, baseUrl, 'dark', failures);
  } finally {
    await browser.close();
    await server.close();
  }

  if (failures.length > 0) {
    console.error(`\nFocus-visible audit failed with ${failures.length} issue(s):`);
    for (const f of failures) {
      console.error(`\n- [${f.label}] ${f.reason}`);
    }
    process.exit(1);
  }

  console.log('\nAll light and dark focus-visibility and zero-clipping checks passed.');
}

main().catch((err) => {
  console.error('Focus-visible audit encountered an unexpected error:', err);
  process.exit(1);
});
