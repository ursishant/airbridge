import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from 'playwright';
import AxeBuilder from '@axe-core/playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '..');
const SCREENSHOT_DIR = process.env.VIDEO_A11Y_SCREENSHOT_DIR || '';

const HARNESS_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>AirBridge VideoPreviewPlayer A11y Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@video-preview-a11y-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { loadLocaleCatalog } from '/src/i18n/locale.ts';
import { LiveAnnouncerProvider } from '/src/components/LiveAnnouncer.tsx';
import { FilePreviewModal } from '/src/components/FilePreviewModal.tsx';

const SAMPLE_FILES = [
  {
    name: 'demo-clip.mp4',
    path: '/api/files/demo-clip.mp4',
    size: 2457600,
    uploadedAt: Date.now(),
  },
  {
    name: 'still-frame.png',
    path: '/api/files/still-frame.png',
    size: 51200,
    uploadedAt: Date.now(),
  },
];

function VideoPreviewA11yHarness() {
  const [selected, setSelected] = React.useState(SAMPLE_FILES[0]);

  return React.createElement(
    React.StrictMode,
    null,
    React.createElement(
      LazyMotion,
      { features: domAnimation, strict: true },
      React.createElement(
        LiveAnnouncerProvider,
        null,
        React.createElement(
          'main',
          {
            className: 'min-h-screen p-6',
            style: { background: 'var(--surface)', color: 'var(--text-primary)' },
          },
          React.createElement('h1', { className: 'sr-only' }, 'Video Preview Player Accessibility Harness'),
          React.createElement(FilePreviewModal, {
            file: selected,
            files: SAMPLE_FILES,
            onSelectFile: (nextFile) => setSelected(nextFile),
            onDownload: () => {},
            onClose: () => {},
            showToast: () => {},
          })
        )
      )
    )
  );
}

loadLocaleCatalog('en').then(() => {
  createRoot(document.getElementById('root')).render(
    React.createElement(VideoPreviewA11yHarness)
  );
});
`;

async function startHarnessServer() {
  const server = await createServer({
    root: frontendRoot,
    logLevel: 'error',
    server: { port: 0, host: '127.0.0.1' },
    plugins: [
      {
        name: 'video-preview-a11y-harness',
        resolveId(id) {
          if (id === '/@video-preview-a11y-harness') return '\0video-preview-a11y-harness';
          return null;
        },
        load(id) {
          if (id === '\0video-preview-a11y-harness') return HARNESS_ENTRY;
          return null;
        },
        configureServer(viteServer) {
          viteServer.middlewares.use(async (req, res, next) => {
            if (req.url?.startsWith('/video-preview-a11y.html')) {
              const html = await viteServer.transformIndexHtml(req.url, HARNESS_HTML);
              res.setHeader('Content-Type', 'text/html');
              res.end(html);
              return;
            }
            next();
          });
        },
      },
    ],
  });
  await server.listen();
  const addr = server.httpServer.address();
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

async function waitForPoliteText(page, expectedSubstring, timeout = 3000) {
  const politeSel = '[data-testid="live-announcer-polite"]';
  await page.waitForFunction(
    ({ sel, expected }) => {
      const el = document.querySelector(sel);
      return Boolean(el && el.textContent && el.textContent.includes(expected));
    },
    { sel: politeSel, expected: expectedSubstring },
    { timeout }
  );
  return (await page.locator(politeSel).textContent())?.trim() || '';
}

function resolveChromiumExecutable() {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
    return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  }
  const bundled = chromium.executablePath();
  if (bundled && fs.existsSync(bundled)) {
    return undefined;
  }
  for (const candidate of ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

async function run() {
  const { server, baseUrl } = await startHarnessServer();
  const executablePath = resolveChromiumExecutable();
  const browser = await chromium.launch({
    headless: true,
    executablePath,
    args: ['--no-sandbox', '--disable-gpu'],
  });

  try {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      serviceWorkers: 'block',
    });
    const page = await context.newPage();

    // Stub video media APIs deterministically for headless Chromium
    await page.addInitScript(() => {
      let pipEl = null;
      let fsEl = null;

      Object.defineProperty(document, 'pictureInPictureEnabled', {
        configurable: true,
        get: () => true,
      });
      Object.defineProperty(document, 'pictureInPictureElement', {
        configurable: true,
        get: () => pipEl,
      });
      document.exitPictureInPicture = async () => {
        const prev = pipEl;
        pipEl = null;
        if (prev) prev.dispatchEvent(new Event('leavepictureinpicture'));
      };

      Object.defineProperty(document, 'fullscreenElement', {
        configurable: true,
        get: () => fsEl,
      });
      document.exitFullscreen = async () => {
        fsEl = null;
        document.dispatchEvent(new Event('fullscreenchange'));
      };

      const origRequestFullscreen = HTMLElement.prototype.requestFullscreen;
      HTMLElement.prototype.requestFullscreen = async function () {
        fsEl = this;
        document.dispatchEvent(new Event('fullscreenchange'));
        return undefined;
      };
      void origRequestFullscreen;

      const proto = HTMLVideoElement.prototype;
      const stateMap = new WeakMap();
      const getState = (el) => {
        let s = stateMap.get(el);
        if (!s) {
          s = { paused: true, currentTime: 75, duration: 270, muted: false, volume: 1, playbackRate: 1, loop: false };
          stateMap.set(el, s);
        }
        return s;
      };

      Object.defineProperty(proto, 'paused', {
        configurable: true,
        get() { return getState(this).paused; },
      });
      Object.defineProperty(proto, 'ended', {
        configurable: true,
        get() { return false; },
      });
      Object.defineProperty(proto, 'duration', {
        configurable: true,
        get() { return getState(this).duration; },
      });
      Object.defineProperty(proto, 'currentTime', {
        configurable: true,
        get() { return getState(this).currentTime; },
        set(val) { getState(this).currentTime = Number(val); },
      });
      Object.defineProperty(proto, 'muted', {
        configurable: true,
        get() { return getState(this).muted; },
        set(val) {
          getState(this).muted = Boolean(val);
          this.dispatchEvent(new Event('volumechange'));
        },
      });
      Object.defineProperty(proto, 'volume', {
        configurable: true,
        get() { return getState(this).volume; },
        set(val) {
          getState(this).volume = Number(val);
          this.dispatchEvent(new Event('volumechange'));
        },
      });
      Object.defineProperty(proto, 'playbackRate', {
        configurable: true,
        get() { return getState(this).playbackRate; },
        set(val) { getState(this).playbackRate = Number(val); },
      });
      Object.defineProperty(proto, 'loop', {
        configurable: true,
        get() { return getState(this).loop; },
        set(val) { getState(this).loop = Boolean(val); },
      });
      proto.play = async function () {
        getState(this).paused = false;
        this.dispatchEvent(new Event('play'));
        return undefined;
      };
      proto.pause = function () {
        getState(this).paused = true;
        this.dispatchEvent(new Event('pause'));
      };
      proto.requestPictureInPicture = async function () {
        pipEl = this;
        this.dispatchEvent(new Event('enterpictureinpicture'));
        return {};
      };
    });

    // Return a 1x1 PNG for the second file so switching files works cleanly
    const tinyPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64'
    );
    await page.route('**/api/files-raw/still-frame.png**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'image/png', body: tinyPng });
    });
    await page.route('**/api/files-raw/demo-clip.mp4**', async (route) => {
      // Keep the response pending so invalid bytes do not trigger an HTMLVideoElement error event;
      // the test dispatches loadedmetadata against the stubbed HTMLVideoElement prototype.
      await new Promise(() => {});
      await route.abort();
    });

    await page.goto(`${baseUrl}/video-preview-a11y.html`, { waitUntil: 'domcontentloaded' });

    const player = page.locator('[data-testid="video-preview-player"]');
    await player.waitFor({ state: 'visible' });

    // Trigger loadedmetadata on the stubbed video so duration (4:30) and currentTime (1:15) sync
    await page.evaluate(() => {
      const vid = document.querySelector('video');
      if (vid) {
        vid.dispatchEvent(new Event('loadedmetadata'));
      }
    });

    // Wait for loading overlay to disappear after loadedmetadata and modal entry animation (160ms) to settle
    await page.locator('[data-testid="preview-loading-overlay"]').waitFor({ state: 'hidden' });
    await page.waitForTimeout(250);

    // 1. SC 4.1.2: Verify formatted aria-valuetext on timeline and volume sliders
    const timelineSlider = page.locator('[data-testid="video-timeline-slider"]');
    const volumeSlider = page.locator('[data-testid="video-volume-slider"]');
    assert.equal(
      await timelineSlider.getAttribute('aria-valuetext'),
      '1:15 of 4:30',
      'Timeline slider must expose human-readable aria-valuetext'
    );
    assert.equal(
      await volumeSlider.getAttribute('aria-valuetext'),
      '100%',
      'Volume slider must expose rounded percentage aria-valuetext'
    );

    // Change volume to 0.7 and verify aria-valuetext updates to 70%
    await volumeSlider.fill('0.7');
    assert.equal(
      await volumeSlider.getAttribute('aria-valuetext'),
      '70%',
      'Volume slider must format 0.7 as 70% rather than raw float'
    );

    // 2. SC 2.5.8: Verify >= 24x24 CSS px bounding boxes for sliders and all dock buttons
    const timelineBox = await timelineSlider.boundingBox();
    assert.ok(timelineBox && timelineBox.width >= 24 && timelineBox.height >= 24, `Timeline slider too small: ${JSON.stringify(timelineBox)}`);

    const volumeBox = await volumeSlider.boundingBox();
    assert.ok(volumeBox && volumeBox.width >= 24 && volumeBox.height >= 24, `Volume slider too small: ${JSON.stringify(volumeBox)}`);

    const dockButtons = player.locator('button');
    const buttonCount = await dockButtons.count();
    assert.equal(buttonCount, 8, `Expected 8 transport/dock buttons, found ${buttonCount}`);
    for (let i = 0; i < buttonCount; i++) {
      const btn = dockButtons.nth(i);
      const box = await btn.boundingBox();
      const label = await btn.getAttribute('aria-label');
      assert.ok(
        box && box.width >= 24 && box.height >= 24,
        `Dock button "${label}" bounding box must be >= 24x24 CSS px, got ${JSON.stringify(box)}`
      );
    }

    // 3. SC 2.4.7: Verify visible two-color inset focus ring on timeline and volume sliders via keyboard Tab
    await page.locator('button[aria-label="Close"]').focus();
    // Tab until timelineSlider has focus
    for (let i = 0; i < 10; i++) {
      const isFocused = await timelineSlider.evaluate((el) => document.activeElement === el);
      if (isFocused) break;
      await page.keyboard.press('Tab');
    }
    assert.equal(
      await timelineSlider.evaluate((el) => document.activeElement === el),
      true,
      'Timeline slider must be reachable via Tab'
    );

    const timelineFocusStyles = await timelineSlider.evaluate((el) => {
      const wrapper = el.parentElement;
      const styles = window.getComputedStyle(wrapper);
      const rect = wrapper.getBoundingClientRect();
      const modalFrame = wrapper.closest('.overflow-hidden');
      const frameRect = modalFrame ? modalFrame.getBoundingClientRect() : null;
      return {
        outlineStyle: styles.outlineStyle,
        outlineWidth: styles.outlineWidth,
        boxShadow: styles.boxShadow,
        clipped: frameRect
          ? rect.left < frameRect.left ||
            rect.right > frameRect.right ||
            rect.top < frameRect.top ||
            rect.bottom > frameRect.bottom
          : false,
      };
    });
    assert.notEqual(timelineFocusStyles.outlineStyle, 'none', 'Timeline slider wrapper must show visible outline on keyboard focus');
    assert.notEqual(timelineFocusStyles.boxShadow, 'none', 'Timeline slider wrapper must show two-color inset box-shadow on keyboard focus');
    assert.equal(timelineFocusStyles.clipped, false, 'Timeline slider focus ring must not be clipped by overflow-hidden');

    if (SCREENSHOT_DIR) {
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'video-preview-timeline-focus.png') });
    }

    // Tab to volume slider and verify its focus ring
    for (let i = 0; i < 10; i++) {
      const isFocused = await volumeSlider.evaluate((el) => document.activeElement === el);
      if (isFocused) break;
      await page.keyboard.press('Tab');
    }
    assert.equal(
      await volumeSlider.evaluate((el) => document.activeElement === el),
      true,
      'Volume slider must be reachable via Tab'
    );
    const volumeFocusStyles = await volumeSlider.evaluate((el) => {
      const wrapper = el.parentElement;
      const styles = window.getComputedStyle(wrapper);
      return {
        outlineStyle: styles.outlineStyle,
        boxShadow: styles.boxShadow,
      };
    });
    assert.notEqual(volumeFocusStyles.outlineStyle, 'none', 'Volume slider wrapper must show visible outline on keyboard focus');
    assert.notEqual(volumeFocusStyles.boxShadow, 'none', 'Volume slider wrapper must show two-color inset box-shadow on keyboard focus');

    if (SCREENSHOT_DIR) {
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'video-preview-volume-focus.png') });
    }

    // 4. SC 2.1.4: Verify shortcuts are INACTIVE when focus is outside player (modal header / close / next)
    const closeBtn = page.locator('button[aria-label="Close"]');
    await closeBtn.focus();
    // Clear polite announcer text before pressing keys outside player
    await page.evaluate(() => {
      const el = document.querySelector('[data-testid="live-announcer-polite"]');
      if (el) el.textContent = '';
    });
    for (const key of ['k', 'm', 'f', 'j', 'l']) {
      await page.keyboard.press(key);
    }
    await page.waitForTimeout(300);
    const outsidePolite = (await page.locator('[data-testid="live-announcer-polite"]').textContent())?.trim() || '';
    assert.equal(outsidePolite, '', `Shortcuts must not fire when focus is on modal Close button, got "${outsidePolite}"`);

    // Verify modal-level ArrowRight still navigates to next file when focus is outside player
    await page.keyboard.press('ArrowRight');
    await page.locator('img[alt="still-frame.png"]').waitFor({ state: 'visible' });
    // Navigate back to video file
    await page.keyboard.press('ArrowLeft');
    await player.waitFor({ state: 'visible' });
    await page.evaluate(() => {
      const vid = document.querySelector('video');
      if (vid) vid.dispatchEvent(new Event('loadedmetadata'));
    });
    await page.locator('[data-testid="preview-loading-overlay"]').waitFor({ state: 'hidden' });

    // Wait for loading announcement timer (50ms) to settle before testing modifier keys
    await waitForPoliteText(page, 'Loading preview...');
    await player.focus();
    await page.evaluate(() => {
      const el = document.querySelector('[data-testid="live-announcer-polite"]');
      if (el) el.textContent = '';
    });
    await page.keyboard.press('Shift+K');
    await page.keyboard.press('Control+m');
    await page.keyboard.press('Alt+j');
    await page.keyboard.press('Meta+l');
    await page.waitForTimeout(300);
    const modPolite = (await page.locator('[data-testid="live-announcer-polite"]').textContent())?.trim() || '';
    assert.equal(modPolite, '', `Modified keys must not fire scoped shortcuts, got "${modPolite}"`);

    // 5. SC 2.1.4 + SC 4.1.3: Verify bare keys inside player trigger actions and polite announcements without moving focus
    await player.focus();
    await page.keyboard.press('k');
    assert.equal(await waitForPoliteText(page, 'Playing'), 'Playing');
    assert.equal(await player.evaluate((el) => document.activeElement === el), true, 'Focus must not move on Play announcement');

    await page.keyboard.press('k');
    assert.equal(await waitForPoliteText(page, 'Paused'), 'Paused');

    await page.keyboard.press('m');
    assert.equal(await waitForPoliteText(page, 'Muted'), 'Muted');

    await page.keyboard.press('m');
    assert.equal(await waitForPoliteText(page, 'Unmuted'), 'Unmuted');

    await page.keyboard.press('l');
    assert.equal(await waitForPoliteText(page, 'Seeked to 1:25'), 'Seeked to 1:25');

    await page.keyboard.press('j');
    assert.equal(await waitForPoliteText(page, 'Seeked to 1:15'), 'Seeked to 1:15');

    await page.keyboard.press('f');
    assert.equal(await waitForPoliteText(page, 'Entered fullscreen'), 'Entered fullscreen');

    await page.keyboard.press('f');
    assert.equal(await waitForPoliteText(page, 'Exited fullscreen'), 'Exited fullscreen');

    // 6. SC 2.5.3: Speed button accessible name contains visible {playbackRate}x across all 5 rates
    const expectedRates = ['1x', '1.25x', '1.5x', '2x', '0.75x'];
    for (let i = 0; i < expectedRates.length; i++) {
      const rate = expectedRates[i];
      const speedBtn = player.locator('button', { hasText: rate });
      const visibleText = (await speedBtn.textContent())?.trim();
      const ariaLabel = await speedBtn.getAttribute('aria-label');
      assert.equal(visibleText, rate);
      assert.ok(
        ariaLabel && ariaLabel.includes(rate),
        `Speed button aria-label "${ariaLabel}" must contain visible text "${rate}"`
      );
      await speedBtn.click();
      const nextRate = expectedRates[(i + 1) % expectedRates.length];
      assert.equal(await waitForPoliteText(page, `Playback speed ${nextRate}`), `Playback speed ${nextRate}`);
    }

    // 7. SC 4.1.2 + SC 4.1.3: Loop and Picture-in-Picture aria-pressed and polite announcements
    const loopBtn = player.locator('button[aria-label="Toggle loop"]');
    assert.equal(await loopBtn.getAttribute('aria-pressed'), 'false');
    await loopBtn.click();
    assert.equal(await loopBtn.getAttribute('aria-pressed'), 'true');
    assert.equal(await waitForPoliteText(page, 'Loop enabled'), 'Loop enabled');
    await loopBtn.click();
    assert.equal(await loopBtn.getAttribute('aria-pressed'), 'false');
    assert.equal(await waitForPoliteText(page, 'Loop disabled'), 'Loop disabled');

    const pipBtn = player.locator('button[aria-label="Picture in picture"]');
    assert.equal(await pipBtn.getAttribute('aria-pressed'), 'false');
    await pipBtn.click();
    assert.equal(await pipBtn.getAttribute('aria-pressed'), 'true');
    assert.equal(await waitForPoliteText(page, 'Picture in picture enabled'), 'Picture in picture enabled');
    await pipBtn.click();
    assert.equal(await pipBtn.getAttribute('aria-pressed'), 'false');
    assert.equal(await waitForPoliteText(page, 'Picture in picture disabled'), 'Picture in picture disabled');

    // 8. Axe-core WCAG 2.2 A/AA audit
    const axeResults = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
      .analyze();
    assert.deepEqual(
      axeResults.violations,
      [],
      `Expected 0 axe violations, found:\n${JSON.stringify(axeResults.violations, null, 2)}`
    );

    console.log('All VideoPreviewPlayer WCAG 2.2 accessibility checks passed!');
  } finally {
    await browser.close();
    await server.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
