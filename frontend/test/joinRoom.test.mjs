import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from 'playwright';
import AxeBuilder from '@axe-core/playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '..');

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

function parseRgb(colorStr) {
  const match = String(colorStr || '').match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/);
  if (!match) return null;
  return {
    r: Number(match[1]),
    g: Number(match[2]),
    b: Number(match[3]),
    a: match[4] === undefined ? 1 : Number(match[4]),
  };
}

function relativeLuminance(rgb) {
  const channel = (c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * channel(rgb.r) + 0.7152 * channel(rgb.g) + 0.0722 * channel(rgb.b);
}

function contrastRatio(fgStr, bgStr) {
  const fg = parseRgb(fgStr);
  const bg = parseRgb(bgStr);
  assert.ok(fg && bg, `Unable to parse colors: fg="${fgStr}", bg="${bgStr}"`);
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

async function createJoinContext(browser, theme, viewport = { width: 320, height: 568 }) {
  const context = await browser.newContext({
    viewport,
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
  });
  await context.addInitScript((selectedTheme) => {
    localStorage.setItem('airbridge_theme', selectedTheme);
    document.documentElement.classList.toggle('dark', selectedTheme === 'dark');
    document.documentElement.classList.toggle('light', selectedTheme === 'light');
  }, theme);
  return context;
}

async function auditJoinTheme(browser, baseUrl, theme, screenshotDir) {
  const context = await createJoinContext(browser, theme, { width: 320, height: 568 });
  try {
    const page = await context.newPage();

    let redeemCalls = 0;
    let mode = 'error';
    await page.route('**/api/office/redeem-code', async (route) => {
      redeemCalls += 1;
      if (mode === 'error') {
        await route.fulfill({
          status: 401,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Invalid or expired pairing code.' }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          pendingApproval: true,
          deviceId: 'dev_join_audit_1',
          token: 'sess_join_audit_1',
          deviceToken: 'dtok_join_audit_1',
          message: 'Code verified. Waiting for host approval...',
        }),
      });
    });

    await page.route('**/api/office/approval-status', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ approved: false }),
      });
    });

    await page.goto(`${baseUrl}/join`, { waitUntil: 'networkidle' });
    await page.waitForSelector('h1:has-text("Enter 6-digit pairing code")', { timeout: 10000 });

    // 1. WCAG 2.2 SC 1.4.10 Reflow at 320x568 CSS px
    const layoutMetrics = await page.evaluate(() => {
      const inputs = Array.from(document.querySelectorAll('.digit-input'));
      const card = document.querySelector('main');
      const cardStyle = card ? window.getComputedStyle(card) : null;
      const backLink = document.querySelector('a[href="/"]');
      const backLinkRect = backLink ? backLink.getBoundingClientRect() : null;
      const submitBtn = document.querySelector('#join-submit');
      const submitRect = submitBtn ? submitBtn.getBoundingClientRect() : null;
      return {
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
        cardBg: cardStyle?.backgroundColor || '',
        inputCount: inputs.length,
        inputs: inputs.map((el) => {
          const rect = el.getBoundingClientRect();
          const style = window.getComputedStyle(el);
          return {
            left: rect.left,
            right: rect.right,
            width: rect.width,
            height: rect.height,
            borderColor: style.borderTopColor,
            backgroundColor: style.backgroundColor,
          };
        }),
        backLinkRect: backLinkRect
          ? { width: backLinkRect.width, height: backLinkRect.height }
          : null,
        submitRect: submitRect
          ? { width: submitRect.width, height: submitRect.height }
          : null,
      };
    });

    assert.equal(layoutMetrics.inputCount, 6, `${theme}: expected 6 .digit-input fields`);
    assert.ok(
      layoutMetrics.scrollWidth <= 320,
      `${theme}: expected scrollWidth <= 320 at 320px viewport, got ${layoutMetrics.scrollWidth}`
    );
    for (let i = 0; i < layoutMetrics.inputs.length; i += 1) {
      const box = layoutMetrics.inputs[i];
      assert.ok(
        box.left >= 0 && box.right <= 320.5,
        `${theme}: digit input ${i} overflows 320px viewport (left=${box.left}, right=${box.right})`
      );
      assert.ok(
        box.width >= 24 && box.height >= 24,
        `${theme}: digit input ${i} smaller than 24x24px (${box.width}x${box.height})`
      );

      // 2. WCAG 2.2 SC 1.4.11 Non-text contrast (>= 3:1 border vs card background)
      const borderContrast = contrastRatio(box.borderColor, layoutMetrics.cardBg);
      assert.ok(
        borderContrast >= 3.0,
        `${theme}: digit input ${i} border contrast ${borderContrast.toFixed(2)}:1 (< 3:1) (${box.borderColor} on ${layoutMetrics.cardBg})`
      );
    }

    // 3. WCAG 2.2 SC 2.5.8 Target Size (>= 24x24px for back link and submit button)
    assert.ok(layoutMetrics.backLinkRect, `${theme}: expected back link a[href="/"]`);
    assert.ok(
      layoutMetrics.backLinkRect.width >= 24 && layoutMetrics.backLinkRect.height >= 24,
      `${theme}: Open AirBridge directly link measures ${layoutMetrics.backLinkRect.width.toFixed(1)}x${layoutMetrics.backLinkRect.height.toFixed(1)}px (< 24x24px)`
    );
    assert.ok(
      layoutMetrics.submitRect && layoutMetrics.submitRect.width >= 24 && layoutMetrics.submitRect.height >= 24,
      `${theme}: Join Room submit button must be >= 24x24px`
    );

    // 4. WCAG 2.2 SC 1.4.11 Keyboard :focus-visible outline check
    await page.locator('h1').click();
    await page.keyboard.press('Tab');
    const focusStyle = await page.evaluate(() => {
      const el = document.activeElement;
      if (!el) return null;
      const style = window.getComputedStyle(el);
      const card = document.querySelector('main');
      const cardBg = card ? window.getComputedStyle(card).backgroundColor : '';
      return {
        isDigitInput: el.classList.contains('digit-input'),
        outlineStyle: style.outlineStyle,
        outlineWidth: parseFloat(style.outlineWidth),
        outlineColor: style.outlineColor,
        cardBg,
      };
    });
    assert.ok(focusStyle && focusStyle.isDigitInput, `${theme}: expected Tab to focus first .digit-input`);
    assert.notEqual(focusStyle.outlineStyle, 'none', `${theme}: .digit-input must not suppress :focus-visible outline`);
    assert.ok(
      focusStyle.outlineWidth >= 2,
      `${theme}: expected :focus-visible outlineWidth >= 2px, got ${focusStyle.outlineWidth}px`
    );
    const focusContrast = contrastRatio(focusStyle.outlineColor, focusStyle.cardBg);
    assert.ok(
      focusContrast >= 3.0,
      `${theme}: :focus-visible outline contrast ${focusContrast.toFixed(2)}:1 (< 3:1)`
    );

    if (screenshotDir) {
      fs.mkdirSync(screenshotDir, { recursive: true });
      await page.screenshot({
        path: path.join(screenshotDir, `join-320-${theme}-focus.png`),
        fullPage: true,
      });
    }

    // Baseline axe-core color-contrast check
    const baseAxe = await new AxeBuilder({ page }).withRules(['color-contrast']).analyze();
    assert.deepEqual(
      baseAxe.violations,
      [],
      `${theme}: axe color-contrast violations on /join default state: ${JSON.stringify(baseAxe.violations)}`
    );

    // 5. WCAG 2.2 SC 3.2.2 On Input: typing 6 digits must NOT auto-submit
    await page.keyboard.type('123456');
    await page.waitForTimeout(200);
    assert.equal(redeemCalls, 0, `${theme}: typing 6 digits must not auto-submit /api/office/redeem-code`);
    assert.equal(await page.locator('#join-submit').isDisabled(), false, `${theme}: Join Room button should be enabled after 6 digits`);

    // Explicit click submits -> error state -> verify SC 1.4.3 (>= 4.5:1)
    await page.locator('#join-submit').click();
    await page.waitForSelector('[data-testid="join-status"]:has-text("Invalid or expired pairing code.")', { timeout: 5000 });
    assert.equal(redeemCalls, 1, `${theme}: clicking Join Room should submit once`);

    const errorContrast = await page.evaluate(() => {
      const status = document.querySelector('[data-testid="join-status"]');
      const card = document.querySelector('main');
      return {
        fg: status ? window.getComputedStyle(status).color : '',
        bg: card ? window.getComputedStyle(card).backgroundColor : '',
        role: status?.getAttribute('role'),
        live: status?.getAttribute('aria-live'),
      };
    });
    assert.equal(errorContrast.role, 'alert');
    assert.equal(errorContrast.live, 'assertive');
    const errorRatio = contrastRatio(errorContrast.fg, errorContrast.bg);
    assert.ok(
      errorRatio >= 4.5,
      `${theme}: error status contrast ${errorRatio.toFixed(2)}:1 (< 4.5:1) (${errorContrast.fg} on ${errorContrast.bg})`
    );

    const errorAxe = await new AxeBuilder({ page }).withRules(['color-contrast']).analyze();
    assert.deepEqual(errorAxe.violations, [], `${theme}: axe color-contrast violations on error state`);

    // 6. Paste 6 digits must NOT auto-submit; explicit Enter submits -> pendingApproval success state
    mode = 'pending';
    await page.locator('.digit-input').first().focus();
    await page.evaluate(() => {
      const first = document.querySelector('.digit-input');
      const dt = new DataTransfer();
      dt.setData('text/plain', '654-321');
      first.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    });
    await page.waitForTimeout(200);
    assert.equal(redeemCalls, 1, `${theme}: pasting 6 digits must not auto-submit /api/office/redeem-code`);

    const pastedValues = await page.locator('.digit-input').evaluateAll((els) => els.map((el) => el.value));
    assert.deepEqual(pastedValues, ['6', '5', '4', '3', '2', '1']);
    assert.equal(await page.locator('#join-submit').isDisabled(), false);

    // Submit via Enter key
    await page.keyboard.press('Enter');
    await page.waitForSelector('[data-testid="join-status"]:has-text("Code verified. Waiting for host approval...")', {
      timeout: 5000,
    });
    assert.equal(redeemCalls, 2, `${theme}: pressing Enter should submit once`);

    const successContrast = await page.evaluate(() => {
      const status = document.querySelector('[data-testid="join-status"]');
      const card = document.querySelector('main');
      return {
        fg: status ? window.getComputedStyle(status).color : '',
        bg: card ? window.getComputedStyle(card).backgroundColor : '',
        role: status?.getAttribute('role'),
        live: status?.getAttribute('aria-live'),
        deviceId: localStorage.getItem('airbridge_device_id'),
        sessionToken: sessionStorage.getItem('airbridge_session_token'),
        deviceToken: sessionStorage.getItem('airbridge_device_token'),
      };
    });
    assert.equal(successContrast.role, 'status');
    assert.equal(successContrast.live, 'polite');
    assert.equal(successContrast.deviceId, 'dev_join_audit_1');
    assert.equal(successContrast.sessionToken, 'sess_join_audit_1');
    assert.equal(successContrast.deviceToken, 'dtok_join_audit_1');

    const successRatio = contrastRatio(successContrast.fg, successContrast.bg);
    assert.ok(
      successRatio >= 4.5,
      `${theme}: success status contrast ${successRatio.toFixed(2)}:1 (< 4.5:1) (${successContrast.fg} on ${successContrast.bg})`
    );

    const successAxe = await new AxeBuilder({ page }).withRules(['color-contrast']).analyze();
    assert.deepEqual(successAxe.violations, [], `${theme}: axe color-contrast violations on success state`);

    if (screenshotDir) {
      await page.screenshot({
        path: path.join(screenshotDir, `join-320-${theme}-success.png`),
        fullPage: true,
      });
    }

    console.log(
      `  [PASS] /join (${theme} @ 320x568): scrollWidth=${layoutMetrics.scrollWidth}px, ` +
        `focus=${focusContrast.toFixed(2)}:1, error=${errorRatio.toFixed(2)}:1, success=${successRatio.toFixed(2)}:1, ` +
        `backLink=${layoutMetrics.backLinkRect.width.toFixed(1)}x${layoutMetrics.backLinkRect.height.toFixed(1)}px`
    );
  } finally {
    await context.close();
  }
}

async function testApprovalPollingAndRedirect(browser, baseUrl) {
  const context = await createJoinContext(browser, 'light', { width: 390, height: 844 });
  try {
    const page = await context.newPage();
    let pollCount = 0;

    await page.route('**/api/office/redeem-code', async (route) => {
      const payload = route.request().postDataJSON();
      assert.equal(payload.code, '987654');
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          pendingApproval: true,
          deviceId: 'dev_poll_1',
          token: 'sess_poll_1',
          deviceToken: 'dtok_poll_1',
        }),
      });
    });

    await page.route('**/api/office/approval-status', async (route) => {
      pollCount += 1;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ approved: pollCount >= 1 }),
      });
    });

    // Stub root navigation so redirect completes cleanly without needing backend WS
    await page.route(`${baseUrl}/`, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: '<!doctype html><html><body><div id="redirected-home">Home</div></body></html>',
      });
    });

    await page.goto(`${baseUrl}/join`, { waitUntil: 'networkidle' });
    await page.waitForSelector('h1:has-text("Enter 6-digit pairing code")', { timeout: 10000 });
    await page.locator('.digit-input').first().focus();
    await page.keyboard.type('987654');
    await page.locator('#join-submit').click();

    await page.waitForSelector('#redirected-home', { timeout: 6000 });
    assert.ok(pollCount >= 1, 'Expected approval-status polling before redirect');
    console.log('  [PASS] /join pendingApproval polls /api/office/approval-status and redirects to /');
  } finally {
    await context.close();
  }
}

async function testSseDeniedAndRetryFlow(browser, baseUrl, screenshotDir) {
  for (const theme of ['dark', 'light']) {
    const context = await createJoinContext(browser, theme, { width: 320, height: 568 });
    try {
      const page = await context.newPage();

      // Deterministic controllable EventSource mock to verify live SSE subscription and teardown
      await page.addInitScript(() => {
        localStorage.setItem('airbridge_device_name', 'MacBook');
        const instances = [];
        window.__sseInstances = instances;

        class MockEventSource {
          constructor(url) {
            this.url = url;
            this.closed = false;
            this.onerror = null;
            this._listeners = new Map();
            instances.push(this);
          }
          addEventListener(type, fn) {
            if (!this._listeners.has(type)) this._listeners.set(type, new Set());
            this._listeners.get(type).add(fn);
          }
          removeEventListener(type, fn) {
            this._listeners.get(type)?.delete(fn);
          }
          close() {
            this.closed = true;
          }
          emit(type, payload) {
            const event = { data: JSON.stringify(payload) };
            for (const fn of Array.from(this._listeners.get(type) || [])) {
              fn(event);
            }
          }
        }
        window.EventSource = MockEventSource;
      });

      await page.route('**/api/office/redeem-code', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            success: true,
            pendingApproval: true,
            deviceId: 'dev_sse_denied_1',
            token: 'sess_secret_token_should_not_render',
            deviceToken: 'dtok_secret_token_should_not_render',
            message: 'Code verified. Waiting for host approval...',
          }),
        });
      });

      await page.goto(`${baseUrl}/join`, { waitUntil: 'networkidle' });
      await page.waitForSelector('h1:has-text("Enter 6-digit pairing code")', { timeout: 10000 });
      await page.locator('.digit-input').first().focus();
      await page.keyboard.type('112233');
      await page.locator('#join-submit').click();

      // Verify transition to waiting view and SSE subscription
      await page.waitForSelector('[data-testid="join-waiting-view"]', { timeout: 5000 });
      const waitingState = await page.evaluate(() => {
        const instances = window.__sseInstances || [];
        const bodyText = document.body.innerText || '';
        return {
          sseCount: instances.length,
          sseUrl: instances[0]?.url || '',
          sseClosed: Boolean(instances[0]?.closed),
          deviceRowText: document.querySelector('[data-testid="join-device-row"]')?.textContent || '',
          leaksTokens:
            bodyText.includes('sess_secret_token_should_not_render') ||
            bodyText.includes('dtok_secret_token_should_not_render'),
          scrollWidth: document.documentElement.scrollWidth,
        };
      });
      assert.equal(waitingState.sseCount, 1, `${theme}: expected EventSource to open on waiting view`);
      assert.ok(
        waitingState.sseUrl.endsWith('/api/office/pairing-events'),
        `${theme}: expected EventSource URL /api/office/pairing-events, got ${waitingState.sseUrl}`
      );
      assert.equal(waitingState.sseClosed, false);
      assert.ok(waitingState.deviceRowText.includes('MacBook'));
      assert.equal(waitingState.leaksTokens, false, `${theme}: waiting view must not render session/device tokens`);
      assert.ok(waitingState.scrollWidth <= 320, `${theme}: waiting view overflows 320px (${waitingState.scrollWidth})`);

      if (screenshotDir && theme === 'dark') {
        fs.mkdirSync(screenshotDir, { recursive: true });
        await page.screenshot({
          path: path.join(screenshotDir, 'join-320-dark-waiting.png'),
          fullPage: true,
        });
      }

      // Emit SSE approval_resolved with approved: false -> immediate denial recovery view
      await page.evaluate(() => {
        window.__sseInstances[0].emit('approval_resolved', { approved: false });
      });

      await page.waitForSelector('[data-testid="join-recovery-view"][data-reason="denied"]', {
        timeout: 3000,
      });

      const deniedState = await page.evaluate(() => {
        const heading = document.querySelector('h1')?.textContent || '';
        const retryBtn = document.querySelector('[data-testid="join-retry"]');
        const retryRect = retryBtn ? retryBtn.getBoundingClientRect() : null;
        const bodyText = document.body.innerText || '';
        return {
          heading,
          retryFocused: document.activeElement === retryBtn,
          retryRect: retryRect ? { width: retryRect.width, height: retryRect.height } : null,
          sseClosed: Boolean(window.__sseInstances[0]?.closed),
          deviceRowText: document.querySelector('[data-testid="join-device-row"]')?.textContent || '',
          leaksTokens:
            bodyText.includes('sess_secret_token_should_not_render') ||
            bodyText.includes('dtok_secret_token_should_not_render'),
          scrollWidth: document.documentElement.scrollWidth,
        };
      });

      assert.equal(deniedState.heading, 'Access denied by host');
      assert.equal(deniedState.retryFocused, true, `${theme}: expected retry button to receive focus on denial`);
      assert.equal(deniedState.sseClosed, true, `${theme}: expected SSE stream to close on denial`);
      assert.ok(deniedState.deviceRowText.includes('MacBook'));
      assert.equal(deniedState.leaksTokens, false, `${theme}: denied view must not render session/device tokens`);
      assert.ok(deniedState.scrollWidth <= 320, `${theme}: denied view overflows 320px (${deniedState.scrollWidth})`);
      assert.ok(
        deniedState.retryRect && deniedState.retryRect.width >= 24 && deniedState.retryRect.height >= 24,
        `${theme}: retry button must be >= 24x24px`
      );

      const deniedAxe = await new AxeBuilder({ page }).withRules(['color-contrast']).analyze();
      assert.deepEqual(
        deniedAxe.violations,
        [],
        `${theme}: axe color-contrast violations on denied recovery view: ${JSON.stringify(deniedAxe.violations)}`
      );

      if (screenshotDir) {
        fs.mkdirSync(screenshotDir, { recursive: true });
        await page.screenshot({
          path: path.join(screenshotDir, `join-320-${theme}-denied.png`),
          fullPage: true,
        });
      }

      // Clicking "Enter a new code" resets to code entry, clears digits, and focuses digit 1
      await page.locator('[data-testid="join-retry"]').click();
      await page.waitForSelector('[data-testid="join-entry-view"]', { timeout: 3000 });
      await page.waitForTimeout(50);

      const resetState = await page.evaluate(() => {
        const inputs = Array.from(document.querySelectorAll('.digit-input'));
        return {
          values: inputs.map((el) => el.value),
          firstFocused: document.activeElement === inputs[0],
        };
      });
      assert.deepEqual(resetState.values, ['', '', '', '', '', '']);
      assert.equal(resetState.firstFocused, true, `${theme}: expected digit 1 to be focused after retry`);

      console.log(`  [PASS] /join (${theme} @ 320x568) SSE approval_resolved denial recovery and retry flow`);
    } finally {
      await context.close();
    }
  }
}

async function testSseErrorFallbackExpiredAndCancelFlow(browser, baseUrl, screenshotDir) {
  const context = await createJoinContext(browser, 'dark', { width: 320, height: 568 });
  try {
    const page = await context.newPage();

    await page.addInitScript(() => {
      localStorage.setItem('airbridge_device_name', 'MacBook');
      const instances = [];
      window.__sseInstances = instances;

      class MockEventSource {
        constructor(url) {
          this.url = url;
          this.closed = false;
          this.onerror = null;
          this._listeners = new Map();
          instances.push(this);
        }
        addEventListener(type, fn) {
          if (!this._listeners.has(type)) this._listeners.set(type, new Set());
          this._listeners.get(type).add(fn);
        }
        removeEventListener(type, fn) {
          this._listeners.get(type)?.delete(fn);
        }
        close() {
          this.closed = true;
        }
        triggerError() {
          this.onerror?.(new Event('error'));
        }
      }
      window.EventSource = MockEventSource;
    });

    await page.route('**/api/office/redeem-code', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          pendingApproval: true,
          deviceId: 'dev_expired_fallback_1',
          token: 'sess_expired_1',
          deviceToken: 'dtok_expired_1',
        }),
      });
    });

    const seenPollHeaders = [];
    await page.route('**/api/office/approval-status', async (route) => {
      seenPollHeaders.push(route.request().headers()['x-airbridge-device-id'] || '');
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          status: 'expired',
          approved: false,
          pending: false,
          denied: false,
          expired: true,
        }),
      });
    });

    await page.goto(`${baseUrl}/join`, { waitUntil: 'networkidle' });
    await page.locator('.digit-input').first().focus();
    await page.keyboard.type('445566');
    await page.locator('#join-submit').click();
    await page.waitForSelector('[data-testid="join-waiting-view"]', { timeout: 5000 });

    // 1. Test Cancel button in waiting view stops SSE, clears digits, focuses digit 1
    await page.locator('[data-testid="join-cancel"]').click();
    await page.waitForSelector('[data-testid="join-entry-view"]', { timeout: 3000 });
    await page.waitForTimeout(50);

    const afterCancel = await page.evaluate(() => {
      const inputs = Array.from(document.querySelectorAll('.digit-input'));
      return {
        sseClosed: Boolean(window.__sseInstances[0]?.closed),
        values: inputs.map((el) => el.value),
        firstFocused: document.activeElement === inputs[0],
      };
    });
    assert.equal(afterCancel.sseClosed, true, 'Cancel button must close active EventSource');
    assert.deepEqual(afterCancel.values, ['', '', '', '', '', '']);
    assert.equal(afterCancel.firstFocused, true, 'Cancel button must move focus to digit 1');

    // 2. Submit again, trigger SSE error -> fallback poll sends x-airbridge-device-id -> expired view
    await page.keyboard.type('778899');
    await page.locator('#join-submit').click();
    await page.waitForSelector('[data-testid="join-waiting-view"]', { timeout: 5000 });

    await page.evaluate(() => {
      window.__sseInstances[1].triggerError();
    });

    await page.waitForSelector('[data-testid="join-recovery-view"][data-reason="expired"]', {
      timeout: 5000,
    });

    assert.ok(seenPollHeaders.length >= 1, 'Expected fallback poll to /api/office/approval-status');
    assert.equal(
      seenPollHeaders[0],
      'dev_expired_fallback_1',
      'Fallback poll must send x-airbridge-device-id header'
    );

    const expiredState = await page.evaluate(() => {
      const heading = document.querySelector('h1')?.textContent || '';
      const retryBtn = document.querySelector('[data-testid="join-retry"]');
      return {
        heading,
        retryFocused: document.activeElement === retryBtn,
        scrollWidth: document.documentElement.scrollWidth,
      };
    });
    assert.equal(expiredState.heading, 'Approval request expired');
    assert.equal(expiredState.retryFocused, true);
    assert.ok(expiredState.scrollWidth <= 320);

    const expiredAxe = await new AxeBuilder({ page }).withRules(['color-contrast']).analyze();
    assert.deepEqual(expiredAxe.violations, [], 'axe color-contrast violations on expired recovery view');

    if (screenshotDir) {
      fs.mkdirSync(screenshotDir, { recursive: true });
      await page.screenshot({
        path: path.join(screenshotDir, 'join-320-dark-expired.png'),
        fullPage: true,
      });
    }

    console.log('  [PASS] /join cancel waiting flow and SSE error -> fallback poll -> expired recovery view');
  } finally {
    await context.close();
  }
}

const OFFICE_LOCK_HARNESS_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>OfficeLockModal Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@office-lock-harness"></script>
  </body>
</html>`;

const OFFICE_LOCK_HARNESS_ENTRY = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { I18nProvider, loadLocaleCatalog } from '/src/i18n/index.ts';
import { LiveAnnouncerProvider } from '/src/components/LiveAnnouncer.tsx';
import { OfficeLockModal } from '/src/components/OfficeLockModal.tsx';

async function boot() {
  await loadLocaleCatalog('en');
  const rootEl = document.getElementById('root');
  if (!rootEl) return;
  createRoot(rootEl).render(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(
        LazyMotion,
        { features: domAnimation },
        React.createElement(
          LiveAnnouncerProvider,
          null,
          React.createElement(OfficeLockModal, {
            isOpen: true,
            isConnected: false,
            onVerifyPin: async () => ({ success: false }),
            showToast: () => {},
            serverInfo: {
              isHost: false,
              officeSecurity: {
                enabled: true,
                requireApproval: true,
                requiresAuth: true,
                isPendingApproval: true,
              },
            },
          })
        )
      )
    )
  );
}
void boot();
`;

function officeLockHarnessPlugin() {
  return {
    name: 'office-lock-harness-plugin',
    configureServer(devServer) {
      devServer.middlewares.use(async (req, res, next) => {
        if (req.url && req.url.split('?')[0] === '/office-lock-harness.html') {
          const transformed = await devServer.transformIndexHtml(req.url, OFFICE_LOCK_HARNESS_HTML);
          res.statusCode = 200;
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
          res.end(transformed);
          return;
        }
        next();
      });
    },
    resolveId(id) {
      if (id === '/@office-lock-harness') return '\0office-lock-harness';
      return null;
    },
    load(id) {
      if (id === '\0office-lock-harness') return OFFICE_LOCK_HARNESS_ENTRY;
      return null;
    },
  };
}

async function testOfficeLockModalDisconnectedRecovery(browser, baseUrl) {
  for (const outcome of ['denied', 'expired']) {
    const context = await createJoinContext(browser, 'dark', { width: 390, height: 844 });
    try {
      const page = await context.newPage();

      await page.addInitScript(() => {
        localStorage.setItem('airbridge_device_id', 'dev_modal_peer_1');
        localStorage.setItem('airbridge_device_name', 'MacBook');
        // Force EventSource unavailable to exercise visibility-aware fallback polling
        window.EventSource = undefined;
      });

      const seenHeaders = [];
      await page.route('**/api/office/approval-status', async (route) => {
        seenHeaders.push(route.request().headers()['x-airbridge-device-id'] || '');
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            status: outcome,
            approved: false,
            pending: false,
            denied: outcome === 'denied',
            expired: outcome === 'expired',
          }),
        });
      });

      await page.goto(`${baseUrl}/office-lock-harness.html`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('h3:has-text("Waiting for Host Approval")', { timeout: 10000 });

      const expectedError =
        outcome === 'denied'
          ? 'Access denied by host. Ask the host for a new PIN or try again.'
          : 'Approval request expired. Enter the Room PIN to try again.';

      await page.waitForSelector(`#office-pin-error:has-text("${expectedError}")`, { timeout: 6000 });

      const assertiveText = await page.evaluate(() => {
        const liveRegions = Array.from(document.querySelectorAll('[aria-live="assertive"]'));
        return liveRegions.map((el) => el.textContent || '').join(' ');
      });

      assert.ok(seenHeaders.length >= 1, `OfficeLockModal (${outcome}): expected fallback poll`);
      assert.equal(seenHeaders[0], 'dev_modal_peer_1');
      assert.ok(
        assertiveText.includes(expectedError),
        `OfficeLockModal (${outcome}): expected assertive announcement "${expectedError}", got "${assertiveText}"`
      );

      console.log(`  [PASS] OfficeLockModal disconnected fallback handles ${outcome} with assertive error`);
    } finally {
      await context.close();
    }
  }
}

async function main() {
  const server = await createServer({
    root: frontendRoot,
    logLevel: 'error',
    plugins: [officeLockHarnessPlugin()],
    server: {
      host: '127.0.0.1',
      port: 0,
      strictPort: false,
    },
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

  const screenshotDir = process.env.JOIN_SCREENSHOT_DIR || '';

  try {
    console.log('\nRunning /join WCAG 2.2 accessibility & pairing flow tests:');
    await auditJoinTheme(browser, baseUrl, 'light', screenshotDir);
    await auditJoinTheme(browser, baseUrl, 'dark', screenshotDir);
    await testApprovalPollingAndRedirect(browser, baseUrl);
    await testSseDeniedAndRetryFlow(browser, baseUrl, screenshotDir);
    await testSseErrorFallbackExpiredAndCancelFlow(browser, baseUrl, screenshotDir);
    await testOfficeLockModalDisconnectedRecovery(browser, baseUrl);
    console.log('\nAll /join reflow, contrast, target-size, explicit-submit, and pairing flow tests passed.');
  } finally {
    await browser.close();
    await server.close();
  }
}

main().catch((err) => {
  console.error('joinRoom test failed:', err);
  process.exit(1);
});
