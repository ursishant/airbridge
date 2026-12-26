import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createServer } from 'vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND_DIR = path.resolve(__dirname, '..');
const SCREENSHOT_DIR = process.env.SLIDING_INDICATOR_SCREENSHOT_DIR || '';

const HARNESS_HTML = `<!doctype html>
<html lang="en" class="dark">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>SlidingIndicator Reduced Motion Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/sliding-indicator-harness.js"></script>
  </body>
</html>`;

const HARNESS_JS = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, MotionConfig, domAnimation } from 'framer-motion';
import '/src/index.css';
import { SlidingIndicator } from '/src/components/SlidingIndicator.tsx';

const params = new URLSearchParams(window.location.search);
const initialReducedMotion = params.get('reducedMotion') === 'always' ? 'always' : 'user';

const TABS = [
  { id: 'files', label: 'Files' },
  { id: 'clipboard', label: 'Clipboard' },
  { id: 'chat', label: 'Peer Chat' },
];

function Harness() {
  const [activeTab, setActiveTab] = useState('files');
  const [reducedMotion, setReducedMotion] = useState(initialReducedMotion);

  return React.createElement(
    MotionConfig,
    { reducedMotion },
    React.createElement(
      LazyMotion,
      { features: domAnimation, strict: true },
      React.createElement(
        'main',
        {
          className: 'min-h-screen p-8 flex flex-col gap-6 items-start',
          style: { background: 'var(--bg-canvas, #0b0f19)', color: 'var(--text-primary, #f8fafc)' },
        },
        React.createElement(
          'div',
          { className: 'flex items-center gap-4' },
          React.createElement(
            'button',
            {
              type: 'button',
              'data-testid': 'toggle-reduced-motion',
              className: 'px-3 py-1.5 rounded-lg border border-slate-600 text-sm',
              onClick: () => setReducedMotion((prev) => (prev === 'always' ? 'user' : 'always')),
            },
            'MotionConfig: ' + reducedMotion
          ),
          React.createElement(
            'span',
            { 'data-testid': 'motion-mode', className: 'text-xs text-slate-400' },
            reducedMotion
          )
        ),
        React.createElement(
          'div',
          {
            role: 'tablist',
            'aria-label': 'Workspace tabs',
            'data-testid': 'sliding-tablist',
            className: 'relative inline-flex items-center gap-4 p-2 rounded-xl border border-slate-700 bg-slate-900',
          },
          React.createElement(SlidingIndicator, {
            activeKey: activeTab,
            className: 'rounded-lg',
            style: { background: '#2563eb', borderRadius: '8px' },
          }),
          ...TABS.map((tab) =>
            React.createElement(
              'button',
              {
                key: tab.id,
                type: 'button',
                role: 'tab',
                'aria-selected': activeTab === tab.id,
                'data-testid': 'tab-' + tab.id,
                'data-sliding-active': activeTab === tab.id ? 'true' : undefined,
                className: 'relative z-10 w-36 py-2.5 text-sm font-medium text-center rounded-lg text-white',
                onClick: () => setActiveTab(tab.id),
              },
              tab.label
            )
          )
        )
      )
    )
  );
}

createRoot(document.getElementById('root')).render(React.createElement(Harness));
`;

function resolveChromiumExecutable() {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
    return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  }
  const bundled = chromium.executablePath();
  if (bundled && fs.existsSync(bundled)) {
    return undefined;
  }
  for (const candidate of ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

async function waitForInitialSnap(page) {
  await page.waitForFunction(() => {
    const tablist = document.querySelector('[data-testid="sliding-tablist"]');
    const activeTab = document.querySelector('[data-testid="tab-files"]');
    const indicator = tablist?.querySelector('[aria-hidden="true"]');
    if (!activeTab || !indicator) return false;
    const tabRect = activeTab.getBoundingClientRect();
    const indRect = indicator.getBoundingClientRect();
    return indRect.width > 0 && Math.abs(indRect.left - tabRect.left) <= 1;
  });
}

async function measureTabTransition(page, targetTabId) {
  return page.evaluate(async (tabId) => {
    const tablist = document.querySelector('[data-testid="sliding-tablist"]');
    const indicator = tablist?.querySelector('[aria-hidden="true"]');
    const targetTab = document.querySelector(`[data-testid="tab-${tabId}"]`);
    if (!indicator || !targetTab) {
      throw new Error(`Missing indicator or target tab: ${tabId}`);
    }

    const startLeft = indicator.getBoundingClientRect().left;
    const targetLeft = targetTab.getBoundingClientRect().left;
    const minX = Math.min(startLeft, targetLeft);
    const maxX = Math.max(startLeft, targetLeft);

    const samples = [];
    targetTab.click();

    await new Promise((resolve) => {
      const startTime = performance.now();
      let settledFrames = 0;

      const tick = () => {
        const left = indicator.getBoundingClientRect().left;
        const elapsed = performance.now() - startTime;
        samples.push(Number(left.toFixed(2)));

        if (Math.abs(left - targetLeft) <= 0.75) {
          settledFrames += 1;
        } else {
          settledFrames = 0;
        }

        if ((settledFrames >= 3 && elapsed >= 120) || elapsed >= 1500) {
          resolve();
          return;
        }
        requestAnimationFrame(tick);
      };

      requestAnimationFrame(tick);
    });

    const intermediateSamples = samples.filter((x) => x > minX + 1 && x < maxX - 1);
    const finalLeft = samples[samples.length - 1];

    return {
      startLeft: Number(startLeft.toFixed(2)),
      targetLeft: Number(targetLeft.toFixed(2)),
      finalLeft,
      sampleCount: samples.length,
      intermediateSamples,
    };
  }, targetTabId);
}

const vite = await createServer({
  root: FRONTEND_DIR,
  server: { port: 0, strictPort: false, hmr: false },
  logLevel: 'error',
  plugins: [
    {
      name: 'sliding-indicator-harness',
      resolveId(id) {
        if (id === '/sliding-indicator-harness.js') return '\0sliding-indicator-harness.js';
      },
      load(id) {
        if (id === '\0sliding-indicator-harness.js') return HARNESS_JS;
      },
      configureServer(server) {
        server.middlewares.use(async (req, res, next) => {
          const url = (req.url || '').split('?')[0];
          if (url === '/sliding-indicator-harness.html') {
            const html = await server.transformIndexHtml(req.url, HARNESS_HTML);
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
const addr = vite.httpServer.address();
const baseUrl = `http://127.0.0.1:${addr.port}`;

const executablePath = resolveChromiumExecutable();
const browser = await chromium.launch({
  ...(executablePath ? { executablePath } : {}),
  args: ['--no-sandbox', '--disable-gpu'],
});

try {
  // 1. MotionConfig reducedMotion="always" with OS prefers-reduced-motion: no-preference -> must snap immediately
  {
    const context = await browser.newContext({
      viewport: { width: 960, height: 480 },
      serviceWorkers: 'block',
      reducedMotion: 'no-preference',
    });
    const page = await context.newPage();
    await page.goto(`${baseUrl}/sliding-indicator-harness.html?reducedMotion=always`, { waitUntil: 'networkidle' });
    await waitForInitialSnap(page);

    const result = await measureTabTransition(page, 'chat');
    assert.ok(
      Math.abs(result.finalLeft - result.targetLeft) <= 1,
      `Expected indicator to reach target tab (${result.targetLeft}), got ${result.finalLeft}`
    );
    assert.equal(
      result.intermediateSamples.length,
      0,
      `Expected immediate snap under MotionConfig reducedMotion="always" with OS no-preference, but observed intermediate frames: ${JSON.stringify(result.intermediateSamples)}`
    );

    if (SCREENSHOT_DIR) {
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'sliding-indicator-reduced-motion-always.png') });
    }
    await context.close();
  }

  // 2. MotionConfig reducedMotion="user" with OS prefers-reduced-motion: no-preference -> must animate via spring
  //    and toggling reducedMotion="always" mid-session must switch to immediate snapping
  {
    const context = await browser.newContext({
      viewport: { width: 960, height: 480 },
      serviceWorkers: 'block',
      reducedMotion: 'no-preference',
    });
    const page = await context.newPage();
    await page.goto(`${baseUrl}/sliding-indicator-harness.html?reducedMotion=user`, { waitUntil: 'networkidle' });
    await waitForInitialSnap(page);

    const animatedResult = await measureTabTransition(page, 'chat');
    assert.ok(
      Math.abs(animatedResult.finalLeft - animatedResult.targetLeft) <= 1,
      `Expected indicator to settle on target tab (${animatedResult.targetLeft}), got ${animatedResult.finalLeft}`
    );
    assert.ok(
      animatedResult.intermediateSamples.length > 0,
      `Expected spring animation frames under MotionConfig reducedMotion="user" with OS no-preference, got none (start=${animatedResult.startLeft}, target=${animatedResult.targetLeft})`
    );

    // Toggle MotionConfig to reducedMotion="always" mid-session
    await page.getByTestId('toggle-reduced-motion').click();
    await page.waitForFunction(
      () => document.querySelector('[data-testid="motion-mode"]')?.textContent === 'always'
    );

    const midSessionSnapResult = await measureTabTransition(page, 'files');
    assert.ok(
      Math.abs(midSessionSnapResult.finalLeft - midSessionSnapResult.targetLeft) <= 1,
      `Expected indicator to reach target tab (${midSessionSnapResult.targetLeft}), got ${midSessionSnapResult.finalLeft}`
    );
    assert.equal(
      midSessionSnapResult.intermediateSamples.length,
      0,
      `Expected immediate snap after toggling MotionConfig to "always", but observed intermediate frames: ${JSON.stringify(midSessionSnapResult.intermediateSamples)}`
    );

    await context.close();
  }

  // 3. MotionConfig reducedMotion="user" with OS prefers-reduced-motion: reduce -> must snap immediately
  {
    const context = await browser.newContext({
      viewport: { width: 960, height: 480 },
      serviceWorkers: 'block',
      reducedMotion: 'reduce',
    });
    const page = await context.newPage();
    await page.goto(`${baseUrl}/sliding-indicator-harness.html?reducedMotion=user`, { waitUntil: 'networkidle' });
    await waitForInitialSnap(page);

    const osReducedResult = await measureTabTransition(page, 'chat');
    assert.ok(
      Math.abs(osReducedResult.finalLeft - osReducedResult.targetLeft) <= 1,
      `Expected indicator to reach target tab (${osReducedResult.targetLeft}), got ${osReducedResult.finalLeft}`
    );
    assert.equal(
      osReducedResult.intermediateSamples.length,
      0,
      `Expected immediate snap under MotionConfig reducedMotion="user" with OS reduce, but observed intermediate frames: ${JSON.stringify(osReducedResult.intermediateSamples)}`
    );

    await context.close();
  }

  console.log('[PASS] SlidingIndicator reduced-motion tests (MotionConfig always, user+OS no-preference, mid-session toggle, OS reduce)');
} finally {
  await browser.close();
  await vite.close();
}
