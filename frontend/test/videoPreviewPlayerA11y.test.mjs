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
import { I18nProvider } from '/src/i18n/index.ts';
import { LiveAnnouncerProvider } from '/src/components/LiveAnnouncer.tsx';
import { MediaPreviewSurface } from '/src/components/MediaPreviewSurface.tsx';

function VideoPlayerHarness({ withProvider }) {
  const surface = React.createElement(
    'main',
    {
      className: 'min-h-screen p-6 flex flex-col items-center justify-center gap-4',
      style: { background: 'var(--surface)', color: 'var(--text-primary)' },
    },
    React.createElement('h1', { className: 'sr-only' }, 'Video Preview Player A11y Harness'),
    React.createElement(
      'div',
      { className: 'flex items-center gap-3' },
      React.createElement(
        'button',
        {
          type: 'button',
          'data-testid': 'outside-chrome-btn',
          className: 'px-3 py-1.5 rounded-lg border border-white/20 text-sm',
        },
        'Outside modal chrome'
      )
    ),
    React.createElement(
      'div',
      {
        'data-testid': 'modal-overflow-wrapper',
        className: 'w-full max-w-4xl h-[540px] rounded-3xl overflow-hidden bg-[#0C0C0E] border border-white/10 shadow-2xl flex items-center justify-center',
      },
      React.createElement(MediaPreviewSurface, {
        kind: 'video',
        fileName: 'demo-clip.mp4',
        mediaUrl: '/mock/demo-clip.mp4',
        zoomed: false,
        onToggleZoom: () => {},
        onDownload: () => {},
      })
    )
  );

  return React.createElement(
    I18nProvider,
    null,
    React.createElement(
      LazyMotion,
      { features: domAnimation, strict: true },
      withProvider
        ? React.createElement(LiveAnnouncerProvider, null, surface)
        : surface
    )
  );
}

const params = new URLSearchParams(window.location.search);
const withProvider = params.get('provider') !== '0';

loadLocaleCatalog('en').then(() => {
  createRoot(document.getElementById('root')).render(
    React.createElement(VideoPlayerHarness, { withProvider })
  );
});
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

async function waitForPoliteText(page, expectedSubstring, timeout = 3000) {
  const handle = await page.waitForFunction(
    (substr) => {
      const el = document.querySelector('[data-testid="live-announcer-polite"]');
      const text = (el?.textContent || '').trim();
      return text.includes(substr) ? text : null;
    },
    expectedSubstring,
    { timeout }
  );
  return handle.jsonValue();
}

async function main() {
  const server = await createServer({
    root: frontendRoot,
    logLevel: 'silent',
    server: { port: 0, host: '127.0.0.1' },
    plugins: [
      {
        name: 'video-preview-a11y-harness',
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
        resolveId(id) {
          if (id === '/@video-preview-a11y-harness') {
            return '\0video-preview-a11y-harness';
          }
        },
        load(id) {
          if (id === '\0video-preview-a11y-harness') {
            return HARNESS_ENTRY;
          }
        },
      },
    ],
  });

  await server.listen();
  const address = server.httpServer.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const executablePath = resolveChromiumExecutable();
  const browser = await chromium.launch({
    executablePath,
    args: ['--no-sandbox', '--disable-gpu'],
  });

  try {
    // 1. Standalone mount without LiveAnnouncerProvider: verify persistent LiveStatusRegion fallback
    {
      const context = await browser.newContext({
        viewport: { width: 1280, height: 800 },
        reducedMotion: 'reduce',
      });
      const page = await context.newPage();
      await page.route('**/mock/demo-clip.mp4**', async (route) => {
        await new Promise((r) => setTimeout(r, 3000));
        await route.abort();
      });
      await page.goto(`${baseUrl}/video-preview-a11y.html?provider=0`);
      const overlay = page.locator('[data-testid="preview-loading-overlay"]');
      await overlay.waitFor({ state: 'visible', timeout: 5000 });
      assert.equal(await overlay.getAttribute('role'), null, 'Visual overlay must not have conditional role="status"');
      const fallbackStatus = page.locator('[data-testid="preview-loading-status"]');
      assert.equal(await fallbackStatus.getAttribute('role'), 'status');
      assert.equal((await fallbackStatus.textContent())?.trim(), 'Loading preview...');
      await context.close();
    }

    // 2. Full interactive VideoPreviewPlayer a11y verification with LiveAnnouncerProvider
    {
      const context = await browser.newContext({
        viewport: { width: 1280, height: 800 },
        reducedMotion: 'reduce',
      });
      const page = await context.newPage();

      // Stub PiP, Fullscreen, and HTMLMediaElement controls so we can deterministically test all states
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
          if (prev) {
            prev.dispatchEvent(new Event('leavepictureinpicture'));
          }
        };
        Object.defineProperty(document, 'fullscreenElement', {
          configurable: true,
          get: () => fsEl,
        });
        document.exitFullscreen = async () => {
          fsEl = null;
          document.dispatchEvent(new Event('fullscreenchange'));
        };
        HTMLElement.prototype.requestFullscreen = async function () {
          fsEl = this;
          document.dispatchEvent(new Event('fullscreenchange'));
        };
        HTMLVideoElement.prototype.requestPictureInPicture = async function () {
          pipEl = this;
          this.dispatchEvent(new Event('enterpictureinpicture'));
          return {};
        };
      });

      await page.route('**/mock/demo-clip.mp4**', async (route) => {
        // Keep the stream pending so Chromium does not emit a decode error on an empty buffer
        await new Promise((r) => setTimeout(r, 15000));
        await route.abort();
      });

      await page.goto(`${baseUrl}/video-preview-a11y.html?provider=1`);

      // Verify loading announcement deduplication when LiveAnnouncerProvider is present
      const loadingAnnouncement = await waitForPoliteText(page, 'Loading preview...');
      assert.equal(loadingAnnouncement, 'Loading preview...');
      const standaloneStatusText = await page.locator('[data-testid="preview-loading-status"]').textContent();
      assert.equal(
        (standaloneStatusText || '').trim(),
        '',
        'Fallback LiveStatusRegion must stay inactive when LiveAnnouncerProvider is present'
      );

      // Simulate loaded video metadata & playback methods on the <video> element
      await page.evaluate(() => {
        const vid = document.querySelector('video');
        if (!vid) throw new Error('Missing video element');
        let paused = true;
        let currentTime = 20;
        let volume = 1;
        let muted = false;
        let playbackRate = 1;
        let loop = false;

        Object.defineProperties(vid, {
          duration: { configurable: true, get: () => 125 },
          paused: { configurable: true, get: () => paused },
          ended: { configurable: true, get: () => false },
          currentTime: {
            configurable: true,
            get: () => currentTime,
            set: (v) => {
              currentTime = v;
            },
          },
          volume: {
            configurable: true,
            get: () => volume,
            set: (v) => {
              volume = v;
            },
          },
          muted: {
            configurable: true,
            get: () => muted,
            set: (v) => {
              muted = v;
            },
          },
          playbackRate: {
            configurable: true,
            get: () => playbackRate,
            set: (v) => {
              playbackRate = v;
            },
          },
          loop: {
            configurable: true,
            get: () => loop,
            set: (v) => {
              loop = v;
            },
          },
        });
        vid.play = async () => {
          paused = false;
          vid.dispatchEvent(new Event('play'));
        };
        vid.pause = () => {
          paused = true;
          vid.dispatchEvent(new Event('pause'));
        };
        vid.dispatchEvent(new Event('loadedmetadata'));
      });

      const playerRegion = page.getByRole('region', { name: 'File preview: demo-clip.mp4' });
      await playerRegion.waitFor({ state: 'visible', timeout: 5000 });
      assert.equal(await playerRegion.getAttribute('tabindex'), '0', 'Player region must have tabIndex=0');

      const scrubber = page.getByRole('slider', { name: 'Seek video' });
      const volumeSlider = page.getByRole('slider', { name: 'Volume' });
      const speedBtn = page.getByRole('button', { name: /1x, Playback speed/i });
      const loopBtn = page.getByRole('button', { name: 'Toggle loop' });
      const pipBtn = page.getByRole('button', { name: 'Picture in picture' });
      const outsideBtn = page.getByTestId('outside-chrome-btn');

      // Req 2 & 3: Initial aria-valuetext formatting
      assert.equal(await scrubber.getAttribute('aria-valuetext'), '0:20 of 2:05');
      assert.equal(await volumeSlider.getAttribute('aria-valuetext'), '100%');

      // Req 3: Volume slider aria-valuetext updates as percentage
      await volumeSlider.fill('0.7');
      assert.equal(await volumeSlider.getAttribute('aria-valuetext'), '70%');

      // Req 1: Single-key shortcuts MUST NOT trigger when focus is outside containerRef
      await outsideBtn.focus();
      await page.keyboard.press('k');
      await page.keyboard.press('m');
      await page.keyboard.press('l');
      await page.keyboard.press('j');
      await page.keyboard.press('f');
      const stateAfterOutsideKeys = await page.evaluate(() => {
        const vid = document.querySelector('video');
        return {
          paused: vid.paused,
          muted: vid.muted,
          currentTime: vid.currentTime,
          fullscreen: Boolean(document.fullscreenElement),
        };
      });
      assert.deepEqual(stateAfterOutsideKeys, {
        paused: true,
        muted: false,
        currentTime: 20,
        fullscreen: false,
      });

      // Req 1: Single-key shortcuts MUST NOT trigger when modifiers (Shift/Ctrl/Alt/Meta) are pressed inside containerRef
      await playerRegion.focus();
      await page.keyboard.press('Shift+K');
      await page.keyboard.press('Control+m');
      await page.keyboard.press('Alt+l');
      await page.keyboard.press('Meta+j');
      const stateAfterModifierKeys = await page.evaluate(() => {
        const vid = document.querySelector('video');
        return {
          paused: vid.paused,
          muted: vid.muted,
          currentTime: vid.currentTime,
          fullscreen: Boolean(document.fullscreenElement),
        };
      });
      assert.deepEqual(stateAfterModifierKeys, {
        paused: true,
        muted: false,
        currentTime: 20,
        fullscreen: false,
      });

      // Req 1 & 6: Shortcuts active inside containerRef + polite live announcements without moving focus
      await page.keyboard.press('k');
      assert.equal(await waitForPoliteText(page, 'Playing'), 'Playing');
      assert.equal(
        await page.evaluate(() => document.activeElement?.getAttribute('role')),
        'region',
        'Focus must remain on player region after play announcement'
      );

      await page.keyboard.press('k');
      assert.equal(await waitForPoliteText(page, 'Paused'), 'Paused');

      await page.keyboard.press('m');
      assert.equal(await waitForPoliteText(page, 'Muted'), 'Muted');
      assert.equal(await volumeSlider.getAttribute('aria-valuetext'), '0%');

      await page.keyboard.press('m');
      assert.equal(await waitForPoliteText(page, 'Unmuted'), 'Unmuted');

      await page.keyboard.press('l');
      assert.equal(await waitForPoliteText(page, 'Seeked to 0:30'), 'Seeked to 0:30');
      assert.equal(await scrubber.getAttribute('aria-valuetext'), '0:30 of 2:05');

      await page.keyboard.press('j');
      assert.equal(await waitForPoliteText(page, 'Seeked to 0:20'), 'Seeked to 0:20');

      await page.keyboard.press('f');
      assert.equal(await waitForPoliteText(page, 'Entered fullscreen'), 'Entered fullscreen');
      await page.keyboard.press('f');
      assert.equal(await waitForPoliteText(page, 'Exited fullscreen'), 'Exited fullscreen');

      // Req 4 & 6: Speed button Label in Name & announcement
      assert.equal((await speedBtn.textContent())?.trim(), '1x');
      assert.equal(await speedBtn.getAttribute('aria-label'), '1x, Playback speed');
      await speedBtn.click();
      assert.equal(await waitForPoliteText(page, 'Playback speed 1.25x'), 'Playback speed 1.25x');
      const updatedSpeedBtn = page.getByRole('button', { name: /1\.25x, Playback speed/i });
      assert.equal((await updatedSpeedBtn.textContent())?.trim(), '1.25x');

      // Req 6: Loop button announcement without moving focus
      await loopBtn.focus();
      await loopBtn.click();
      assert.equal(await waitForPoliteText(page, 'Loop enabled'), 'Loop enabled');
      assert.equal(await loopBtn.getAttribute('aria-pressed'), 'true');
      assert.equal(
        await page.evaluate(() => document.activeElement?.getAttribute('aria-label')),
        'Toggle loop'
      );

      // Req 5 & 6: PiP aria-pressed synced to enter/leave events + announcements
      assert.equal(await pipBtn.getAttribute('aria-pressed'), 'false');
      await pipBtn.click();
      assert.equal(await pipBtn.getAttribute('aria-pressed'), 'true');
      assert.equal(await waitForPoliteText(page, 'Entered picture in picture'), 'Entered picture in picture');
      await pipBtn.click();
      assert.equal(await pipBtn.getAttribute('aria-pressed'), 'false');
      assert.equal(await waitForPoliteText(page, 'Exited picture in picture'), 'Exited picture in picture');

      // Req 2 & 3: Keyboard focus visibility & no clipping on scrubber and volume slider
      await playerRegion.focus();
      await page.keyboard.press('Tab'); // focuses timeline scrubber
      const scrubberFocusCheck = await page.evaluate(() => {
        const active = document.activeElement;
        const wrapper = active?.parentElement;
        const modal = document.querySelector('[data-testid="modal-overflow-wrapper"]');
        const wrapperStyle = wrapper ? getComputedStyle(wrapper) : null;
        const wrapperRect = wrapper?.getBoundingClientRect();
        const modalRect = modal?.getBoundingClientRect();
        return {
          isScrubber: active?.getAttribute('aria-label') === 'Seek video',
          boxShadow: wrapperStyle?.boxShadow || '',
          height: wrapperRect?.height || 0,
          withinModal:
            Boolean(wrapperRect && modalRect) &&
            wrapperRect.left >= modalRect.left + 4 &&
            wrapperRect.right <= modalRect.right - 4 &&
            wrapperRect.top >= modalRect.top + 4 &&
            wrapperRect.bottom <= modalRect.bottom - 4,
        };
      });
      assert.equal(scrubberFocusCheck.isScrubber, true, 'First Tab inside player region must focus scrubber');
      assert.notEqual(scrubberFocusCheck.boxShadow, 'none', 'Scrubber wrapper must render visible focus ring');
      assert.ok(scrubberFocusCheck.height >= 24, `Scrubber height (${scrubberFocusCheck.height}px) must be >= 24px`);
      assert.equal(scrubberFocusCheck.withinModal, true, 'Scrubber focus ring must not clip inside overflow-hidden modal');
      await maybeScreenshot(page, 'video-player-scrubber-focus.png');

      // Tab through dock buttons to reach the volume slider via keyboard (:focus-visible)
      for (let i = 0; i < 6; i++) {
        await page.keyboard.press('Tab');
        const label = await page.evaluate(() => document.activeElement?.getAttribute('aria-label'));
        if (label === 'Volume') break;
      }
      const volumeFocusCheck = await page.evaluate(() => {
        const active = document.activeElement;
        const modal = document.querySelector('[data-testid="modal-overflow-wrapper"]');
        const style = active ? getComputedStyle(active) : null;
        const rect = active?.getBoundingClientRect();
        const modalRect = modal?.getBoundingClientRect();
        return {
          isVolume: active?.getAttribute('aria-label') === 'Volume',
          boxShadow: style?.boxShadow || '',
          height: rect?.height || 0,
          width: rect?.width || 0,
          withinModal:
            Boolean(rect && modalRect) &&
            rect.left >= modalRect.left + 4 &&
            rect.right <= modalRect.right - 4 &&
            rect.top >= modalRect.top + 4 &&
            rect.bottom <= modalRect.bottom - 4,
        };
      });
      assert.equal(volumeFocusCheck.isVolume, true, 'Keyboard Tab must reach volume slider');
      assert.notEqual(volumeFocusCheck.boxShadow, 'none', 'Volume slider must render visible focus-visible ring');
      assert.ok(volumeFocusCheck.height >= 24, `Volume slider height (${volumeFocusCheck.height}px) must be >= 24px`);
      assert.ok(volumeFocusCheck.width >= 24, `Volume slider width (${volumeFocusCheck.width}px) must be >= 24px`);
      assert.equal(volumeFocusCheck.withinModal, true, 'Volume slider focus ring must not clip inside overflow-hidden modal');
      await maybeScreenshot(page, 'video-player-volume-focus.png');

      // Req 2, 3, 4: All interactive controls in dock >= 24x24 CSS px
      const targetSizes = await page.evaluate(() => {
        const region = document.querySelector('[role="region"]');
        const controls = [...region.querySelectorAll('button, input[type="range"]')];
        return controls.map((el) => {
          const rect = el.getBoundingClientRect();
          return {
            tag: el.tagName,
            label: el.getAttribute('aria-label') || el.textContent?.trim() || '',
            width: Math.round(rect.width * 10) / 10,
            height: Math.round(rect.height * 10) / 10,
          };
        });
      });
      for (const ctrl of targetSizes) {
        assert.ok(
          ctrl.width >= 24 && ctrl.height >= 24,
          `Control "${ctrl.label}" (${ctrl.tag}) target size ${ctrl.width}x${ctrl.height}px is below 24x24 CSS px`
        );
      }

      // Axe WCAG 2.2 AA audit on the player
      const axeResults = await new AxeBuilder({ page }).analyze();
      assert.deepEqual(
        axeResults.violations,
        [],
        `Expected zero axe-core violations, got: ${JSON.stringify(axeResults.violations, null, 2)}`
      );

      await context.close();
    }

    console.log('VideoPreviewPlayer a11y checks passed!');
  } finally {
    await browser.close();
    await server.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
