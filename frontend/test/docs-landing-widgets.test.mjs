import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const docsRoot = path.resolve(__dirname, '..', '..', 'docs');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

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

function startDocsServer() {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = decodeURIComponent(reqUrl.pathname === '/' ? '/index.html' : reqUrl.pathname);
      const relativePath = pathname.replace(/^\/+/, '');
      const filePath = path.resolve(docsRoot, relativePath);
      if (
        (filePath !== docsRoot && !filePath.startsWith(`${docsRoot}${path.sep}`)) ||
        !fs.existsSync(filePath) ||
        fs.statSync(filePath).isDirectory()
      ) {
        res.writeHead(404);
        res.end('Not Found');
        return;
      }
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
      fs.createReadStream(filePath).pipe(res);
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to bind local docs server'));
        return;
      }
      resolve({ server, url: `http://127.0.0.1:${addr.port}/index.html` });
    });
  });
}

async function setupRoutes(page) {
  await page.route('https://api.github.com/**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ stargazers_count: 128 }) }),
  );
}

async function verifyMultiFileAndSampleQueue(browser, url, screenshotDir) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
  });
  try {
    const page = await context.newPage();
    await setupRoutes(page);
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#real-file-input', { state: 'attached' });

    // 1. Select three files via #real-file-input -> all three must transfer into #demo-vault in order
    await page.setInputFiles('#real-file-input', [
      { name: 'alpha.txt', mimeType: 'text/plain', buffer: Buffer.from('Alpha content') },
      { name: 'beta.txt', mimeType: 'text/plain', buffer: Buffer.from('Beta content') },
      { name: 'gamma.txt', mimeType: 'text/plain', buffer: Buffer.from('Gamma content') },
    ]);

    // Immediately verify queue count is displayed in #demo-xfer-sub
    const subWhileQueued = await page.locator('#demo-xfer-sub').textContent();
    assert.match(subWhileQueued || '', /2 queued/, `Expected "2 queued" in #demo-xfer-sub, got "${subWhileQueued}"`);

    if (screenshotDir) {
      fs.mkdirSync(screenshotDir, { recursive: true });
      await page.locator('#demo').screenshot({ path: path.join(screenshotDir, 'docs-transfer-queue.png') });
    }

    // Wait for all three files to appear in #demo-vault
    await page.waitForFunction(
      () => {
        const names = Array.from(document.querySelectorAll('#demo-vault .demo-vmeta strong')).map((el) =>
          (el.textContent || '').trim(),
        );
        return names.includes('alpha.txt') && names.includes('beta.txt') && names.includes('gamma.txt');
      },
      { timeout: 10000 },
    );

    const vaultNames = await page.evaluate(() =>
      Array.from(document.querySelectorAll('#demo-vault .demo-vmeta strong')).map((el) =>
        (el.textContent || '').trim(),
      ),
    );
    // FIFO transfers alpha -> beta -> gamma; vault unshifts newest first => [gamma, beta, alpha, ...]
    assert.deepEqual(
      vaultNames.slice(0, 3),
      ['gamma.txt', 'beta.txt', 'alpha.txt'],
      `Expected FIFO transfer order into vault, got ${JSON.stringify(vaultNames.slice(0, 3))}`,
    );

    // Wait for transfer slot to hide
    await page.waitForFunction(() => Boolean(document.getElementById('demo-xfer-slot')?.hidden), { timeout: 3000 });

    // 2. Rapidly click two sample buttons in under 1 second -> both queue and #demo-xfer-sub shows queue count
    const sampleBtns = page.locator('[data-sample]');
    await sampleBtns.nth(0).click();
    await sampleBtns.nth(1).click();

    const sampleSub = await page.locator('#demo-xfer-sub').textContent();
    assert.match(sampleSub || '', /1 queued/, `Expected "1 queued" after rapid sample clicks, got "${sampleSub}"`);

    await page.waitForFunction(
      () => {
        const names = Array.from(document.querySelectorAll('#demo-vault .demo-vmeta strong')).map((el) =>
          (el.textContent || '').trim(),
        );
        return names.includes('Design-Assets') && names.includes('Studio-Cut.mp4');
      },
      { timeout: 10000 },
    );

    console.log('  [PASS] Multi-file FIFO queue and rapid sample click queueing');
  } finally {
    await context.close();
  }
}

async function verifyPlaygroundSyncAndReset(browser, url, screenshotDir) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
  });
  try {
    const page = await context.newPage();
    await setupRoutes(page);
    await page.addInitScript(() => {
      window.__copiedTexts = [];
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async (text) => {
            window.__copiedTexts.push(text);
          },
        },
      });
    });

    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#qs-ip');

    // 1. Changing #qs-ip and #qs-port updates #bento-qr-svg aria-label and URL copied by #bento-qr-copy
    await page.fill('#qs-ip', '10.0.42.9');
    await page.fill('#qs-port', '6060');

    const qrAria = await page.locator('#bento-qr-svg').getAttribute('aria-label');
    assert.equal(
      qrAria,
      'QR code to join AirBridge room at http://10.0.42.9:6060',
      `Expected updated #bento-qr-svg aria-label, got "${qrAria}"`,
    );

    await page.click('#bento-qr-copy');
    await page.waitForFunction(() => window.__copiedTexts.length > 0, { timeout: 2000 });
    const copiedUrl = await page.evaluate(() => window.__copiedTexts.at(-1));
    assert.equal(copiedUrl, 'http://10.0.42.9:6060', `Expected #bento-qr-copy to copy live URL, got "${copiedUrl}"`);

    // 2. Pressing Enter in #bento-pin-input submits verification
    await page.fill('#bento-pin-input', '4829');
    await page.press('#bento-pin-input', 'Enter');
    const pinVerifiedText = await page.locator('#bento-pin-status').textContent();
    assert.match(pinVerifiedText || '', /Unlocked · Matches 4829/, `Expected Enter to verify PIN, got "${pinVerifiedText}"`);

    // 3. Toggling off Room PIN updates #bento-pin-status to unlocked/disabled state
    await page.click('.demo-tab[data-demo="tools"]');
    await page.click('[data-demo-toggle="pin"]');
    const pinDisabledText = await page.locator('#bento-pin-status').textContent();
    assert.match(pinDisabledText || '', /Unlocked · Room PIN disabled/, `Expected unlocked status when PIN disabled, got "${pinDisabledText}"`);

    // 4. Quick-reply chip adds message to #bento-chat-feed
    await page.locator('[data-quick-say]').first().click();
    const feedCountBeforeReset = await page.locator('#bento-chat-feed .mini-msg').count();
    assert.equal(feedCountBeforeReset, 2, 'Expected 2 messages in #bento-chat-feed before reset');

    if (screenshotDir) {
      fs.mkdirSync(screenshotDir, { recursive: true });
      await page.locator('#features').screenshot({ path: path.join(screenshotDir, 'docs-playground-sync.png') });
    }

    // 5. Clicking #reset-demo-btn clears #bento-pin-input, resets #bento-pin-status, and restores #bento-chat-feed
    await page.click('#island-expand');
    await page.click('#reset-demo-btn');

    const afterReset = await page.evaluate(() => ({
      pinInput: document.getElementById('bento-pin-input')?.value,
      pinStatus: document.getElementById('bento-pin-status')?.textContent,
      chatCount: document.querySelectorAll('#bento-chat-feed .mini-msg').length,
      chatFirst: document.querySelector('#bento-chat-feed .mini-msg')?.textContent,
      qrAria: document.getElementById('bento-qr-svg')?.getAttribute('aria-label'),
    }));
    assert.equal(afterReset.pinInput, '', 'Expected #bento-pin-input cleared on reset');
    assert.match(afterReset.pinStatus || '', /Locked · Enter PIN/, `Expected default PIN status on reset, got "${afterReset.pinStatus}"`);
    assert.equal(afterReset.chatCount, 1, 'Expected #bento-chat-feed restored to 1 initial message');
    assert.match(afterReset.chatFirst || '', /Waiting on the export/, 'Expected initial message in #bento-chat-feed');
    assert.equal(afterReset.qrAria, 'QR code to join AirBridge room at http://192.168.1.10:5050');

    console.log('  [PASS] Playground QR sync, Enter PIN submit, PIN toggle sync, and Demo Reset');
  } finally {
    await context.close();
  }
}

async function verifyFaqTopicsAndFallback(browser, url, screenshotDir) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
  });
  try {
    const page = await context.newPage();
    await setupRoutes(page);
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#chat-input');

    async function askFaq(question) {
      const prevCount = await page.locator('#chat-messages .bubble.in').count();
      await page.fill('#chat-input', question);
      await page.press('#chat-input', 'Enter');
      await page.waitForFunction(
        (expected) => document.querySelectorAll('#chat-messages .bubble.in:not(:has(.typing-dots))').length >= expected,
        prevCount + 1,
        { timeout: 3000 },
      );
      return (await page.locator('#chat-messages .bubble.in').last().textContent()) || '';
    }

    const dockerReply = await askFaq('Does AirBridge support Docker?');
    assert.match(dockerReply, /--network host/i, `Expected Docker answer, got "${dockerReply}"`);
    assert.match(dockerReply, /airbridge:latest/i, `Expected Docker image tag in answer, got "${dockerReply}"`);
    assert.doesNotMatch(dockerReply, /LocalSend/i, 'Docker question must not return LocalSend comparison');

    const gatekeeperReply = await askFaq('How do I fix macOS Gatekeeper warning?');
    assert.match(gatekeeperReply, /quarantine|Open Anyway/i, `Expected Gatekeeper answer, got "${gatekeeperReply}"`);

    const cliReply = await askFaq('What CLI commands are available?');
    assert.match(cliReply, /airbridge send/i, `Expected CLI answer, got "${cliReply}"`);

    const portReply = await askFaq('Which port does AirBridge listen on?');
    assert.match(portReply, /5050/, `Expected ports answer, got "${portReply}"`);

    const osReply = await askFaq('Which operating systems work with AirBridge?');
    assert.match(osReply, /Windows|Linux|macOS/i, `Expected OS answer, got "${osReply}"`);

    const unknownReply = await askFaq('Can AirBridge brew espresso?');
    assert.match(unknownReply, /Quickstart/i, `Expected honest fallback mentioning Quickstart, got "${unknownReply}"`);
    assert.match(unknownReply, /Downloads/i, `Expected honest fallback mentioning Downloads, got "${unknownReply}"`);
    assert.doesNotMatch(unknownReply, /LocalSend/i, 'Unknown query fallback must not mention LocalSend or return FAQS.compare');

    if (screenshotDir) {
      fs.mkdirSync(screenshotDir, { recursive: true });
      await page.locator('#faq').screenshot({ path: path.join(screenshotDir, 'docs-faq-answers.png') });
    }

    console.log('  [PASS] Expanded FAQ topics and honest fallback');
  } finally {
    await context.close();
  }
}

async function verifyHonestCopyFailureFeedback(browser, url) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
  });
  try {
    const page = await context.newPage();
    await setupRoutes(page);
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async () => {
            throw new DOMException('Clipboard blocked', 'NotAllowedError');
          },
        },
      });
      document.execCommand = () => false;
    });

    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#copy-term');

    async function assertCopyFailure(triggerFn, labelLocator, expectedUnchangedLabel, name) {
      await page.evaluate(() => {
        const toast = document.getElementById('toast');
        const toastText = document.getElementById('toast-text');
        if (toast) toast.classList.remove('is-visible');
        if (toastText) toastText.textContent = '';
      });
      await triggerFn();
      await page.waitForFunction(
        () => Boolean(document.getElementById('toast-text')?.textContent),
        { timeout: 2000 },
      );
      const toastMsg = (await page.locator('#toast-text').textContent()) || '';
      const btnText = ((await labelLocator.textContent()) || '').trim();
      assert.match(toastMsg, /Copy failed/i, `[${name}] Expected error toast, got "${toastMsg}"`);
      assert.doesNotMatch(toastMsg, /Copied/i, `[${name}] Error toast must not say Copied, got "${toastMsg}"`);
      assert.equal(btnText, expectedUnchangedLabel, `[${name}] Button label must not change to Copied, got "${btnText}"`);
    }

    // 1. Clipboard snippet Copy button
    await page.click('.demo-tab[data-demo="clipboard"]');
    const clipCopyBtn = page.locator('#demo-clip-list .demo-vact', { hasText: 'Copy' }).first();
    await assertCopyFailure(() => clipCopyBtn.click(), clipCopyBtn, 'Copy', 'clipboard-snippet');

    // 2. Pair modal #pair-copy-btn
    await page.click('#open-pair-modal');
    const pairCopyBtn = page.locator('#pair-copy-btn');
    await assertCopyFailure(() => pairCopyBtn.click(), pairCopyBtn, 'Copy join link', 'pair-modal');
    const pairStatus = (await page.locator('#pair-copy-status').textContent()) || '';
    assert.match(pairStatus, /Copy failed/i, `Expected #pair-copy-status to report error, got "${pairStatus}"`);
    await page.click('#close-pair-modal');

    // 3. Playground QR #bento-qr-copy
    const bentoQrCopy = page.locator('#bento-qr-copy');
    await assertCopyFailure(() => bentoQrCopy.click(), bentoQrCopy, 'Copy URL', 'bento-qr-copy');

    // 4. Quickstart #copy-term
    const copyTermBtn = page.locator('#copy-term');
    const copyTermLabel = page.locator('#copy-label');
    await assertCopyFailure(() => copyTermBtn.click(), copyTermLabel, 'Copy', 'copy-term');
    const hasCopiedClass = await copyTermBtn.evaluate((el) => el.classList.contains('is-copied'));
    assert.equal(hasCopiedClass, false, '#copy-term must not get .is-copied on failure');

    // 5. SHA-256 hash [data-copy-hash]
    await page.click('#toggle-checksums');
    const hashBtn = page.locator('[data-copy-hash]').first();
    await assertCopyFailure(() => hashBtn.click(), hashBtn, 'Copy', 'data-copy-hash');

    // 6. Gatekeeper command [data-copy-cmd]
    const cmdBtn = page.locator('[data-copy-cmd]').first();
    await assertCopyFailure(() => cmdBtn.click(), cmdBtn, 'Copy', 'data-copy-cmd');

    console.log('  [PASS] Honest clipboard error feedback across all 6 copy buttons');
  } finally {
    await context.close();
  }
}

async function main() {
  const { server, url } = await startDocsServer();
  const executablePath = resolveChromiumExecutable();
  const browser = await chromium.launch({
    headless: true,
    executablePath,
    args: ['--no-sandbox', '--disable-gpu'],
  });
  const screenshotDir = process.env.DOCS_WIDGETS_SCREENSHOT_DIR || '';

  try {
    console.log('Running docs/ landing widget reliability verification:');
    await verifyMultiFileAndSampleQueue(browser, url, screenshotDir);
    await verifyPlaygroundSyncAndReset(browser, url, screenshotDir);
    await verifyFaqTopicsAndFallback(browser, url, screenshotDir);
    await verifyHonestCopyFailureFeedback(browser, url);
    console.log('All docs/ landing widget reliability checks passed.');
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
