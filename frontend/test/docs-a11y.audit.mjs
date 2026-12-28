import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import AxeBuilder from '@axe-core/playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const docsRoot = path.resolve(__dirname, '..', '..', 'docs');

const MIN_TARGET_PX = 24;
const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

const VIEWPORTS = [
  { name: 'desktop', width: 1280, height: 800, hasTouch: false },
  { name: 'mobile-320', width: 320, height: 800, hasTouch: true },
];

const THEMES = [
  { name: 'dark-default', theme: 'dark', surface: 'default' },
  { name: 'dark-soft', theme: 'dark', surface: 'soft' },
  { name: 'light-default', theme: 'light', surface: 'default' },
  { name: 'light-soft', theme: 'light', surface: 'soft' },
];

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
};

function startDocsServer() {
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const relPath = decodeURIComponent(reqUrl.pathname === '/' ? '/index.html' : reqUrl.pathname);
    const fullPath = path.resolve(docsRoot, `.${relPath}`);
    if (!fullPath.startsWith(docsRoot) || !fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    const ext = path.extname(fullPath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
    fs.createReadStream(fullPath).pipe(res);
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to bind local docs server'));
        return;
      }
      resolve({ server, url: `http://127.0.0.1:${addr.port}/` });
    });
  });
}

async function collectUndersizedTargets(page) {
  return page.evaluate((minPx) => {
    const selector = 'a[href], button, input, select, textarea, [role="button"], [role="tab"], [role="radio"]';
    const elements = Array.from(document.querySelectorAll(selector));
    const violations = [];
    for (const el of elements) {
      if (el.closest('[inert], [hidden], [aria-hidden="true"]')) continue;
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || Number.parseFloat(style.opacity) === 0) {
        continue;
      }
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) continue;
      if (rect.width < minPx - 0.5 || rect.height < minPx - 0.5) {
        violations.push({
          tag: el.tagName.toLowerCase(),
          id: el.id || null,
          cls: typeof el.className === 'string' ? el.className : '',
          text: (el.getAttribute('aria-label') || el.textContent || '').trim().slice(0, 60),
          width: Number(rect.width.toFixed(1)),
          height: Number(rect.height.toFixed(1)),
        });
      }
    }
    return violations;
  }, MIN_TARGET_PX);
}

async function runAxe(page, label, failures) {
  const results = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze();
  for (const v of results.violations) {
    const nodes = v.nodes.map((n) => `${n.target.join(' ')}: ${n.failureSummary}`).join('\n    ');
    failures.push(`[axe][${label}] ${v.id} (${v.impact}): ${v.help}\n    ${nodes}`);
  }
}

async function run() {
  const { server, url } = await startDocsServer();
  const launchOptions = { headless: true };
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
    launchOptions.executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  }
  const browser = await chromium.launch(launchOptions);
  const failures = [];

  try {
    for (const vp of VIEWPORTS) {
      for (const th of THEMES) {
        const label = `${vp.name}/${th.name}`;
        const context = await browser.newContext({
          viewport: { width: vp.width, height: vp.height },
          hasTouch: vp.hasTouch,
          reducedMotion: 'reduce',
        });
        const page = await context.newPage();

        await page.route('https://api.github.com/**', (route) =>
          route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ stargazers_count: 128 }) }),
        );

        await page.addInitScript(
          ({ theme, surface }) => {
            window.localStorage.setItem(
              'airbridge_site_prefs_v1',
              JSON.stringify({ theme, surface, radius: 'default', accent: 'blue' }),
            );
          },
          { theme: th.theme, surface: th.surface },
        );

        await page.goto(url, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('#island-shell');

        // Make all reveal sections visible for full-page contrast/a11y audit
        await page.evaluate(() => {
          document.querySelectorAll('.reveal').forEach((el) => el.classList.add('is-visible'));
        });

        // 1. Axe scan with drawer collapsed
        await runAxe(page, `${label}/collapsed`, failures);

        // 2. Verify drawer starts collapsed with inert + aria-hidden="true"
        const collapsedDrawer = await page.evaluate(() => {
          const d = document.getElementById('island-drawer');
          return { inert: Boolean(d?.inert), ariaHidden: d?.getAttribute('aria-hidden') };
        });
        if (!collapsedDrawer.inert || collapsedDrawer.ariaHidden !== 'true') {
          failures.push(`[drawer][${label}] Expected collapsed drawer to have inert=true and aria-hidden="true", got ${JSON.stringify(collapsedDrawer)}`);
        }

        // 3. Target sizes (collapsed)
        const undersizedCollapsed = await collectUndersizedTargets(page);
        if (undersizedCollapsed.length > 0) {
          failures.push(`[target-size][${label}/collapsed] Undersized controls (<${MIN_TARGET_PX}px): ${JSON.stringify(undersizedCollapsed)}`);
        }

        // 4. Open drawer, run axe + target-size checks
        await page.click('#island-expand');
        await page.waitForTimeout(100);
        await runAxe(page, `${label}/drawer-open`, failures);

        const undersizedDrawer = await collectUndersizedTargets(page);
        if (undersizedDrawer.length > 0) {
          failures.push(`[target-size][${label}/drawer-open] Undersized controls (<${MIN_TARGET_PX}px): ${JSON.stringify(undersizedDrawer)}`);
        }

        // 5. At 320px, verify zero horizontal overflow, drawer nav links, and Pair modal trigger
        if (vp.width === 320) {
          const mobileNavHrefs = await page.evaluate(() =>
            Array.from(document.querySelectorAll('#drawer-nav a[href]'))
              .filter((a) => {
                const r = a.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              })
              .map((a) => a.getAttribute('href')),
          );
          for (const expectedHref of ['#demo', '#features', '#downloads', '#quickstart', '#faq']) {
            if (!mobileNavHrefs.includes(expectedHref)) {
              failures.push(`[reflow][${label}] Missing visible mobile drawer nav link ${expectedHref}; found ${JSON.stringify(mobileNavHrefs)}`);
            }
          }

          await page.keyboard.press('Escape');
          await page.waitForTimeout(80);
          const afterEsc = await page.evaluate(() => {
            const d = document.getElementById('island-drawer');
            return { inert: Boolean(d?.inert), ariaHidden: d?.getAttribute('aria-hidden') };
          });
          if (!afterEsc.inert || afterEsc.ariaHidden !== 'true') {
            failures.push(`[drawer][${label}] Expected Escape to set inert=true and aria-hidden="true", got ${JSON.stringify(afterEsc)}`);
          }

          const overflow = await page.evaluate(() => {
            const shellRect = document.getElementById('island-shell')?.getBoundingClientRect();
            return {
              scrollWidth: document.documentElement.scrollWidth,
              innerWidth: window.innerWidth,
              shellLeft: shellRect ? Number(shellRect.left.toFixed(1)) : 0,
              shellRight: shellRect ? Number(shellRect.right.toFixed(1)) : 0,
            };
          });
          if (overflow.scrollWidth > overflow.innerWidth) {
            failures.push(`[reflow][${label}] Horizontal overflow detected: scrollWidth=${overflow.scrollWidth} > innerWidth=${overflow.innerWidth}`);
          }
          if (overflow.shellLeft < 0 || overflow.shellRight > overflow.innerWidth) {
            failures.push(`[reflow][${label}] #island-shell clips outside 320px viewport: left=${overflow.shellLeft}, right=${overflow.shellRight}, innerWidth=${overflow.innerWidth}`);
          }

          const pairRect = await page.evaluate(() => {
            const btn = document.getElementById('open-pair-modal');
            if (!btn) return null;
            const r = btn.getBoundingClientRect();
            return { width: r.width, height: r.height };
          });
          if (!pairRect || pairRect.width < MIN_TARGET_PX - 0.5 || pairRect.height < MIN_TARGET_PX - 0.5) {
            failures.push(`[reflow][${label}] #open-pair-modal must be visible and >= ${MIN_TARGET_PX}x${MIN_TARGET_PX}px at 320px, got ${JSON.stringify(pairRect)}`);
          } else {
            await page.click('#open-pair-modal');
            const modalVisible = await page.evaluate(() => Boolean(document.getElementById('pair-modal')?.open));
            if (!modalVisible) {
              failures.push(`[reflow][${label}] Clicking #open-pair-modal did not open #pair-modal`);
            }
            await page.click('#close-pair-modal');
          }
        } else {
          await page.click('#island-expand');
        }

        // 6. Check Tools tab target sizes (including .d-switch)
        await page.click('.demo-tab[data-demo="tools"]');
        const undersizedTools = await collectUndersizedTargets(page);
        if (undersizedTools.length > 0) {
          failures.push(`[target-size][${label}/tools-tab] Undersized controls (<${MIN_TARGET_PX}px): ${JSON.stringify(undersizedTools)}`);
        }

        await context.close();
      }
    }

    // 7. Semantic & interactive checks (progressbars, vault filters, release links)
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    await page.route('https://api.github.com/**', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ stargazers_count: 128 }) }),
    );
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#island-shell');

    // Vault filters: role="group" and aria-pressed sync
    const vaultRole = await page.getAttribute('.vault-filters', 'role');
    if (vaultRole !== 'group') {
      failures.push(`[aria] Expected .vault-filters role="group", got "${vaultRole}"`);
    }
    await page.click('.vf-btn[data-vfilter="folder"]');
    const pressedStates = await page.evaluate(() =>
      Array.from(document.querySelectorAll('[data-vfilter]')).map((b) => ({
        filter: b.dataset.vfilter,
        pressed: b.getAttribute('aria-pressed'),
      })),
    );
    const folderPressed = pressedStates.find((s) => s.filter === 'folder')?.pressed;
    const allPressed = pressedStates.find((s) => s.filter === 'all')?.pressed;
    if (folderPressed !== 'true' || allPressed !== 'false') {
      failures.push(`[aria] Vault filter aria-pressed did not synchronize: ${JSON.stringify(pressedStates)}`);
    }

    // Progress bars: role="progressbar" and live aria-valuenow updates
    const liveInitial = await page.getAttribute('#live-xfer-bar', 'aria-valuenow');
    await page.waitForTimeout(450);
    const liveUpdated = await page.getAttribute('#live-xfer-bar', 'aria-valuenow');
    const liveRole = await page.getAttribute('#live-xfer-bar', 'role');
    if (liveRole !== 'progressbar' || liveInitial === liveUpdated) {
      failures.push(`[aria] Expected #live-xfer-bar role="progressbar" with live aria-valuenow updates (role=${liveRole}, initial=${liveInitial}, updated=${liveUpdated})`);
    }

    await page.click('[data-sample="Design-Assets"]');
    await page.waitForTimeout(220);
    const demoXfer = await page.evaluate(() => {
      const el = document.getElementById('demo-xfer-fill');
      return {
        role: el?.getAttribute('role'),
        now: Number(el?.getAttribute('aria-valuenow')),
        label: el?.getAttribute('aria-label'),
      };
    });
    if (demoXfer.role !== 'progressbar' || !(demoXfer.now > 0) || !demoXfer.label) {
      failures.push(`[aria] Expected #demo-xfer-fill progressbar to update aria-valuenow during transfer, got ${JSON.stringify(demoXfer)}`);
    }

    // Ten release links: distinct aria-labels starting with visible text and naming version + platform
    const releaseLinks = await page.evaluate(() =>
      Array.from(document.querySelectorAll('#dl-list a, #dl-beta-list a')).map((a) => ({
        text: (a.textContent || '').trim(),
        ariaLabel: a.getAttribute('aria-label') || '',
      })),
    );
    if (releaseLinks.length !== 10) {
      failures.push(`[links] Expected 10 release links across #dl-list and #dl-beta-list, found ${releaseLinks.length}`);
    }
    const uniqueLabels = new Set(releaseLinks.map((l) => l.ariaLabel));
    if (uniqueLabels.size !== 10) {
      failures.push(`[links] Expected 10 distinct release link aria-labels, got ${uniqueLabels.size}`);
    }
    for (const link of releaseLinks) {
      if (!link.ariaLabel.startsWith(link.text) || link.ariaLabel.length <= link.text.length + 10) {
        failures.push(`[links] Release link aria-label must start with visible text "${link.text}" and include version/platform: "${link.ariaLabel}"`);
      }
    }

    // 8. ARIA radiogroup semantics, roving tabindex, arrow-key navigation, quick-accent subset fallback, and Label in Name
    const bootRadiogroups = await page.evaluate(() =>
      Array.from(document.querySelectorAll('[role="radiogroup"]')).map((g) => {
        const radios = Array.from(g.querySelectorAll('[role="radio"]'));
        return {
          label: (g.getAttribute('aria-label') || '').trim(),
          radioCount: radios.length,
          checkedCount: radios.filter((r) => r.getAttribute('aria-checked') === 'true').length,
          tabbableCount: radios.filter((r) => r.getAttribute('tabindex') === '0').length,
          invalidAttrs: radios.filter(
            (r) =>
              !['true', 'false'].includes(r.getAttribute('aria-checked') || '') ||
              !['0', '-1'].includes(r.getAttribute('tabindex') || '') ||
              (r.getAttribute('aria-checked') === 'true') !== r.classList.contains('is-active'),
          ).length,
        };
      }),
    );
    const totalRadios = bootRadiogroups.reduce((sum, g) => sum + g.radioCount, 0);
    const totalTabbable = bootRadiogroups.reduce((sum, g) => sum + g.tabbableCount, 0);
    if (bootRadiogroups.length !== 7 || totalRadios !== 24 || totalTabbable !== 7) {
      failures.push(
        `[radiogroup] Expected 7 radiogroups, 24 radios, and 7 tab stops at boot; got groups=${bootRadiogroups.length}, radios=${totalRadios}, tabbable=${totalTabbable}`,
      );
    }
    for (const g of bootRadiogroups) {
      if (!g.label || g.checkedCount !== 1 || g.tabbableCount !== 1 || g.invalidAttrs > 0) {
        failures.push(`[radiogroup] Invalid initial state for group "${g.label}": ${JSON.stringify(g)}`);
      }
    }

    // Arrow-key navigation, wrap-around, Home/End, and no page scroll on theme drawer radiogroups
    await page.click('#island-expand');
    await page.waitForTimeout(80);
    const beforeScrollY = await page.evaluate(() => window.scrollY);
    await page.focus('.swatch-group [role="radio"][tabindex="0"]');
    await page.keyboard.press('ArrowRight');
    const afterRight = await page.evaluate(() => ({
      activeAccent: document.activeElement?.getAttribute('data-accent'),
      checked: document.activeElement?.getAttribute('aria-checked'),
      tabindex: document.activeElement?.getAttribute('tabindex'),
      scrollY: window.scrollY,
    }));
    if (afterRight.activeAccent !== 'indigo' || afterRight.checked !== 'true' || afterRight.tabindex !== '0' || afterRight.scrollY !== beforeScrollY) {
      failures.push(`[radiogroup] ArrowRight on accent radiogroup failed: ${JSON.stringify(afterRight)}`);
    }

    await page.keyboard.press('ArrowDown');
    const afterDown = await page.evaluate(() => document.activeElement?.getAttribute('data-accent'));
    if (afterDown !== 'teal') {
      failures.push(`[radiogroup] ArrowDown on accent radiogroup expected "teal", got "${afterDown}"`);
    }

    await page.keyboard.press('End');
    const afterEnd = await page.evaluate(() => document.activeElement?.getAttribute('data-accent'));
    if (afterEnd !== 'slate') {
      failures.push(`[radiogroup] End on accent radiogroup expected "slate", got "${afterEnd}"`);
    }

    await page.keyboard.press('ArrowRight');
    const afterWrapRight = await page.evaluate(() => document.activeElement?.getAttribute('data-accent'));
    if (afterWrapRight !== 'blue') {
      failures.push(`[radiogroup] ArrowRight wrap-around on accent radiogroup expected "blue", got "${afterWrapRight}"`);
    }

    await page.keyboard.press('ArrowLeft');
    const afterWrapLeft = await page.evaluate(() => document.activeElement?.getAttribute('data-accent'));
    if (afterWrapLeft !== 'slate') {
      failures.push(`[radiogroup] ArrowLeft wrap-around on accent radiogroup expected "slate", got "${afterWrapLeft}"`);
    }

    await page.keyboard.press('Home');
    const afterHome = await page.evaluate(() => document.activeElement?.getAttribute('data-accent'));
    if (afterHome !== 'blue') {
      failures.push(`[radiogroup] Home on accent radiogroup expected "blue", got "${afterHome}"`);
    }

    // Surface & Corner radius arrow navigation
    await page.focus('button[data-surface][tabindex="0"]');
    await page.keyboard.press('ArrowRight');
    const surfaceState = await page.evaluate(() => ({
      active: document.activeElement?.getAttribute('data-surface'),
      checked: document.activeElement?.getAttribute('aria-checked'),
      tabbable: document.querySelectorAll('button[data-surface][tabindex="0"]').length,
    }));
    if (surfaceState.active !== 'soft' || surfaceState.checked !== 'true' || surfaceState.tabbable !== 1) {
      failures.push(`[radiogroup] Surface radiogroup arrow navigation failed: ${JSON.stringify(surfaceState)}`);
    }
    await page.keyboard.press('ArrowUp');

    await page.focus('button[data-radius][tabindex="0"]');
    await page.keyboard.press('ArrowRight');
    const radiusState = await page.evaluate(() => ({
      active: document.activeElement?.getAttribute('data-radius'),
      checked: document.activeElement?.getAttribute('aria-checked'),
      tabbable: document.querySelectorAll('button[data-radius][tabindex="0"]').length,
    }));
    if (radiusState.active !== 'rounded' || radiusState.checked !== 'true' || radiusState.tabbable !== 1) {
      failures.push(`[radiogroup] Corner radius radiogroup arrow navigation failed: ${JSON.stringify(radiusState)}`);
    }
    await page.keyboard.press('ArrowLeft');

    // Quick-accent 4-swatch subset fallback when non-subset accent is chosen in drawer
    for (const nonSubset of ['indigo', 'teal', 'amber', 'slate']) {
      await page.click(`.swatch-group [data-accent="${nonSubset}"]`);
      const quickState = await page.evaluate(() =>
        Array.from(document.querySelectorAll('.demo-swatches [role="radio"]')).map((r) => ({
          accent: r.getAttribute('data-accent'),
          checked: r.getAttribute('aria-checked'),
          active: r.classList.contains('is-active'),
          tabindex: r.getAttribute('tabindex'),
        })),
      );
      const anyChecked = quickState.some((r) => r.checked !== 'false' || r.active);
      const firstTabbable = quickState[0]?.tabindex === '0';
      const restUntabbable = quickState.slice(1).every((r) => r.tabindex === '-1');
      if (anyChecked || !firstTabbable || !restUntabbable) {
        failures.push(`[radiogroup] Quick-accent fallback failed for "${nonSubset}": ${JSON.stringify(quickState)}`);
      }
    }

    // Close drawer, open Tools tab, and verify quick-accent arrow navigation from fallback state
    await page.click('#island-expand');
    await page.click('.demo-tab[data-demo="tools"]');
    await page.focus('.demo-swatches [role="radio"][tabindex="0"]');
    await page.keyboard.press('ArrowRight');
    const afterQuickArrow = await page.evaluate(() => ({
      activeAccent: document.activeElement?.getAttribute('data-accent'),
      quickChecked: document.querySelector('.demo-swatches [data-accent="emerald"]')?.getAttribute('aria-checked'),
      drawerChecked: document.querySelector('.swatch-group [data-accent="emerald"]')?.getAttribute('aria-checked'),
    }));
    if (afterQuickArrow.activeAccent !== 'emerald' || afterQuickArrow.quickChecked !== 'true' || afterQuickArrow.drawerChecked !== 'true') {
      failures.push(`[radiogroup] Quick-accent ArrowRight sync failed: ${JSON.stringify(afterQuickArrow)}`);
    }

    // Pair modal radiogroups (mode, protocol, host)
    await page.click('#open-pair-modal');
    await page.focus('[data-pair-mode][tabindex="0"]');
    await page.keyboard.press('ArrowRight');
    await page.focus('[data-pair-proto][tabindex="0"]');
    await page.keyboard.press('ArrowRight');
    await page.focus('[data-pair-host][tabindex="0"]');
    await page.keyboard.press('ArrowRight');
    const pairState = await page.evaluate(() => ({
      codeChecked: document.querySelector('[data-pair-mode="code"]')?.getAttribute('aria-checked'),
      codePaneVisible: !document.getElementById('pair-code-pane')?.hidden,
      httpsChecked: document.querySelector('[data-pair-proto="https"]')?.getAttribute('aria-checked'),
      localChecked: document.querySelector('[data-pair-host="local"]')?.getAttribute('aria-checked'),
      url: document.getElementById('pair-url-display')?.textContent,
      tabbableInModal: document.querySelectorAll('#pair-modal [role="radio"][tabindex="0"]').length,
    }));
    if (
      pairState.codeChecked !== 'true' ||
      !pairState.codePaneVisible ||
      pairState.httpsChecked !== 'true' ||
      pairState.localChecked !== 'true' ||
      !pairState.url?.startsWith('https://airbridge-host.local:') ||
      pairState.tabbableInModal !== 3
    ) {
      failures.push(`[radiogroup] Pair modal radiogroup arrow navigation failed: ${JSON.stringify(pairState)}`);
    }
    await page.click('#close-pair-modal');

    // Label in Name on #mobile-handoff-url (SC 2.5.3)
    const handoffLabelCheck = await page.evaluate(() => {
      const card = document.getElementById('mobile-handoff-card');
      const fallback = document.getElementById('mobile-handoff-fallback');
      const input = document.getElementById('mobile-handoff-url');
      const label = document.querySelector('label[for="mobile-handoff-url"]');
      if (card) card.hidden = false;
      if (fallback) fallback.hidden = false;
      return {
        hasAriaLabel: input?.hasAttribute('aria-label'),
        labelText: (label?.textContent || '').trim(),
        associatedLabelText: (input?.labels?.[0]?.textContent || '').trim(),
      };
    });
    if (
      handoffLabelCheck.hasAriaLabel ||
      !handoffLabelCheck.labelText ||
      handoffLabelCheck.associatedLabelText !== handoffLabelCheck.labelText
    ) {
      failures.push(`[label-in-name] #mobile-handoff-url must use <label for="mobile-handoff-url"> without aria-label override: ${JSON.stringify(handoffLabelCheck)}`);
    }
    const matchedTextboxCount = await page.getByRole('textbox', { name: handoffLabelCheck.labelText }).count();
    if (matchedTextboxCount !== 1) {
      failures.push(`[label-in-name] Expected 1 textbox named "${handoffLabelCheck.labelText}", found ${matchedTextboxCount}`);
    }
    await runAxe(page, 'desktop/mobile-handoff-fallback', failures);

    await context.close();
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }

  if (failures.length > 0) {
    console.error(`docs/ accessibility audit failed with ${failures.length} issue(s):\n`);
    for (const f of failures) {
      console.error(`- ${f}\n`);
    }
    process.exit(1);
  }

  console.log('docs/ accessibility audit passed (0 axe WCAG 2.2 AA violations, 0 undersized targets, 0 320px overflow).');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
