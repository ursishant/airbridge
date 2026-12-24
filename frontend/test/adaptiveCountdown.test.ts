import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer, type ViteDevServer } from 'vite';
import {
  MAX_ADAPTIVE_TIMEOUT_MS,
  computeNextAdaptiveDelayMs,
  getNextCountdownChangeDelayMs,
  type CountdownTarget,
} from '../src/hooks/useAdaptiveCountdown.ts';
import { formatShareCountdown } from '../src/hooks/useShareLinks.ts';
import {
  SUPPORTED_LOCALES,
  clearDurationFormatterCache,
  formatDurationLocalized,
  loadLocaleCatalog,
} from '../src/i18n/locale.ts';
import {
  filterPendingShareRequests,
  type PendingShareRequest,
  type ShareLinkRecord,
} from '../src/utils/shareApprovalQueue.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '..');

function formatShareDownloadExpiry(expiresAt: number, nowMs: number): string {
  const diffMs = expiresAt - nowMs;
  if (diffMs <= 0) return 'Expired';
  return formatDurationLocalized('en', Math.ceil(diffMs / 1000));
}

function makeLink(overrides: Partial<ShareLinkRecord> = {}): ShareLinkRecord {
  const now = 1_700_000_000_000;
  return {
    id: 'link-1',
    token: 'tok-1',
    sharePath: '/s/tok-1',
    mode: 'send',
    path: '/uploads/report.pdf',
    items: [],
    isBundle: false,
    dropFolder: null,
    name: 'report.pdf',
    isDirectory: false,
    size: 4096,
    fileCount: null,
    createdAt: now - 60_000,
    expiresAt: now + 86_400_000,
    expiresIn: '24h',
    requirePin: false,
    pin: null,
    maxDownloads: null,
    singleUse: false,
    autoAccept: true,
    downloadCount: 0,
    uploadCount: 0,
    pendingRequests: [],
    revoked: false,
    ...overrides,
  };
}

function makePendingRequest(overrides: Partial<PendingShareRequest> = {}): PendingShareRequest {
  const now = 1_700_000_000_000;
  return {
    id: 'req-1',
    deviceLabel: 'Guest iPhone',
    action: 'download',
    itemIndex: null,
    summary: 'report.pdf',
    status: 'pending',
    createdAt: now - 5_000,
    expiresAt: now + 90_000,
    ...overrides,
  };
}

describe('useAdaptiveCountdown boundary scheduling', () => {
  it('computes exact text-change delays for localized format across second, minute, hour, and day boundaries', () => {
    const base = 1_700_000_000_000;
    const sampleDiffs = [
      250,
      1_000,
      59_000,
      59_400,
      60_000,
      125_500,
      3_599_000,
      3_599_001,
      3_600_000,
      3_659_001,
      3_719_000,
      86_399_000,
      86_399_001,
      86_400_000,
      90_000_000,
      7 * 86_400_000,
    ];

    for (const diffMs of sampleDiffs) {
      const expiresAt = base + diffMs;
      const delay = getNextCountdownChangeDelayMs(expiresAt, base, 'localized');
      assert.ok(delay !== null && delay >= 1, `Expected positive delay for diffMs=${diffMs}`);

      const beforeText = formatShareDownloadExpiry(expiresAt, base);
      const justBeforeText = formatShareDownloadExpiry(expiresAt, base + delay - 1);
      const atBoundaryText = formatShareDownloadExpiry(expiresAt, base + delay);

      assert.equal(
        justBeforeText,
        beforeText,
        `Localized text changed early for diffMs=${diffMs} (delay=${delay})`
      );
      assert.notEqual(
        atBoundaryText,
        beforeText,
        `Localized text did not change at boundary for diffMs=${diffMs} (delay=${delay})`
      );
    }
  });

  it('computes exact text-change delays for compact format across second, minute, hour, and day boundaries', () => {
    const base = 1_700_000_000_000;
    const sampleDiffs = [
      250,
      1_000,
      59_000,
      59_001,
      60_000,
      60_001,
      120_000,
      3_540_000,
      3_540_001,
      3_600_000,
      86_340_000,
      86_340_001,
      86_400_000,
      90_000_000,
      7 * 86_400_000,
    ];

    for (const diffMs of sampleDiffs) {
      const expiresAt = base + diffMs;
      const delay = getNextCountdownChangeDelayMs(expiresAt, base, 'compact');
      assert.ok(delay !== null && delay >= 1, `Expected positive delay for diffMs=${diffMs}`);

      const beforeText = formatShareCountdown(expiresAt, base);
      const justBeforeText = formatShareCountdown(expiresAt, base + delay - 1);
      const atBoundaryText = formatShareCountdown(expiresAt, base + delay);

      assert.equal(
        justBeforeText,
        beforeText,
        `Compact text changed early for diffMs=${diffMs} (delay=${delay})`
      );
      assert.notEqual(
        atBoundaryText,
        beforeText,
        `Compact text did not change at boundary for diffMs=${diffMs} (delay=${delay})`
      );
    }
  });

  it('returns null for expired or non-finite timestamps and handles exact expiry format', () => {
    const now = 1_700_000_000_000;
    assert.equal(getNextCountdownChangeDelayMs(now, now, 'localized'), null);
    assert.equal(getNextCountdownChangeDelayMs(now - 500, now, 'compact'), null);
    assert.equal(getNextCountdownChangeDelayMs(now - 1, now, 'expiry'), null);
    assert.equal(getNextCountdownChangeDelayMs(Number.NaN, now, 'localized'), null);
    assert.equal(getNextCountdownChangeDelayMs(now + 4_321, now, 'expiry'), 4_321);
  });

  it('picks the earliest wakeup across active links and pending share requests and clamps to 32-bit max', () => {
    const now = 1_700_000_000_000;
    const targets: CountdownTarget[] = [
      { expiresAt: now + 2 * 86_400_000, format: 'compact' }, // 2d -> 1h next change
      { expiresAt: now + 12_500, format: 'expiry' }, // pending request expires in 12.5s
      { expiresAt: now - 1_000, format: 'expiry' }, // already expired (ignored)
    ];

    assert.equal(computeNextAdaptiveDelayMs(targets, now), 12_500);

    // Multi-week single expiry target must clamp to 32-bit signed setTimeout max
    const sixtyDaysMs = 60 * 86_400_000;
    const clamped = computeNextAdaptiveDelayMs(
      [{ expiresAt: now + sixtyDaysMs, format: 'expiry' }],
      now
    );
    assert.equal(clamped, MAX_ADAPTIVE_TIMEOUT_MS);
  });

  it('reduces timer wakes by >= 94% over 24h and >= 99% over 7d with zero redundant wakes', () => {
    const simulate = (durationMs: number, format: 'localized' | 'compact') => {
      const start = 1_700_000_000_000;
      const expiresAt = start + durationMs;
      let cursor = start;
      let wakes = 0;

      while (cursor < expiresAt) {
        const delay = computeNextAdaptiveDelayMs([{ expiresAt, format }], cursor);
        assert.ok(delay !== null && delay >= 1);
        const prevText =
          format === 'localized'
            ? formatShareDownloadExpiry(expiresAt, cursor)
            : formatShareCountdown(expiresAt, cursor);
        cursor += delay;
        wakes += 1;
        const nextText =
          format === 'localized'
            ? formatShareDownloadExpiry(expiresAt, cursor)
            : formatShareCountdown(expiresAt, cursor);
        assert.notEqual(nextText, prevText, `Redundant wake detected at cursor=${cursor}`);
      }
      return wakes;
    };

    const localized24h = simulate(24 * 3_600_000, 'localized');
    const localized7d = simulate(7 * 24 * 3_600_000, 'localized');
    const compact24h = simulate(24 * 3_600_000, 'compact');
    const compact7d = simulate(7 * 24 * 3_600_000, 'compact');

    const reductionLocalized24h = 1 - localized24h / 86_400;
    const reductionLocalized7d = 1 - localized7d / 604_800;
    const reductionCompact24h = 1 - compact24h / 86_400;
    const reductionCompact7d = 1 - compact7d / 604_800;

    assert.ok(
      reductionLocalized24h >= 0.94,
      `Expected >= 94% 24h localized reduction, got ${(reductionLocalized24h * 100).toFixed(2)}%`
    );
    assert.ok(
      reductionLocalized7d >= 0.99,
      `Expected >= 99% 7d localized reduction, got ${(reductionLocalized7d * 100).toFixed(2)}%`
    );
    assert.ok(
      reductionCompact24h >= 0.98,
      `Expected >= 98% 24h compact reduction, got ${(reductionCompact24h * 100).toFixed(2)}%`
    );
    assert.ok(
      reductionCompact7d >= 0.995,
      `Expected >= 99.5% 7d compact reduction, got ${(reductionCompact7d * 100).toFixed(2)}%`
    );
  });
});

describe('formatDurationLocalized Intl.NumberFormat caching', () => {
  it('constructs Intl.NumberFormat at most once per (locale, unit) pair and preserves exact output', () => {
    clearDurationFormatterCache();
    const OriginalNumberFormat = Intl.NumberFormat;
    let constructions = 0;

    const CountingNumberFormat = new Proxy(OriginalNumberFormat, {
      construct(target, args, newTarget) {
        constructions += 1;
        return Reflect.construct(target, args, newTarget);
      },
    });

    (Intl as { NumberFormat: typeof Intl.NumberFormat }).NumberFormat = CountingNumberFormat;
    try {
      const sampleSeconds = [0, 5, 59, 60, 125, 3599, 3600, 3660, 86_340, 86_400, 90_000];
      for (const locale of SUPPORTED_LOCALES) {
        for (const secs of sampleSeconds) {
          const out1 = formatDurationLocalized(locale, secs);
          const out2 = formatDurationLocalized(locale, secs);
          assert.equal(out1, out2);
          assert.ok(out1.length > 0);
        }
      }

      // 8 locales * 4 units ('second', 'minute', 'hour', 'day') = 32 max constructions
      assert.equal(constructions, SUPPORTED_LOCALES.length * 4);

      // Repeated calls across all locales must not construct any new formatters
      const beforeRepeat = constructions;
      for (let i = 0; i < 200; i += 1) {
        formatDurationLocalized('en', 125);
        formatDurationLocalized('ja', 90_000);
      }
      assert.equal(constructions, beforeRepeat);
    } finally {
      (Intl as { NumberFormat: typeof Intl.NumberFormat }).NumberFormat = OriginalNumberFormat;
      clearDurationFormatterCache();
    }
  });

  it('caches fallback behavior when Intl.NumberFormat throws', () => {
    clearDurationFormatterCache();
    const OriginalNumberFormat = Intl.NumberFormat;
    let attempts = 0;

    const ThrowingNumberFormat = new Proxy(OriginalNumberFormat, {
      construct() {
        attempts += 1;
        throw new RangeError('unit style unsupported');
      },
    });

    (Intl as { NumberFormat: typeof Intl.NumberFormat }).NumberFormat = ThrowingNumberFormat;
    try {
      assert.equal(formatDurationLocalized('en', 45), '45s');
      assert.equal(formatDurationLocalized('en', 125), '2m 5s');
      assert.equal(formatDurationLocalized('en', 3660), '1h 1m');
      assert.equal(formatDurationLocalized('en', 90_000), '1d 1h');
      // 4 units attempted once each
      assert.equal(attempts, 4);

      // Subsequent calls must reuse cached null fallback without retrying constructor
      assert.equal(formatDurationLocalized('en', 12), '12s');
      assert.equal(formatDurationLocalized('en', 90_000), '1d 1h');
      assert.equal(attempts, 4);
    } finally {
      (Intl as { NumberFormat: typeof Intl.NumberFormat }).NumberFormat = OriginalNumberFormat;
      clearDurationFormatterCache();
    }
  });

  it('formats cached durations in under 5 microseconds per call on average', () => {
    clearDurationFormatterCache();
    // Warm up cache
    formatDurationLocalized('en', 45);
    formatDurationLocalized('en', 125);
    formatDurationLocalized('en', 3660);
    formatDurationLocalized('en', 90_000);

    const iterations = 10_000;
    const startNs = process.hrtime.bigint();
    for (let i = 0; i < iterations; i += 1) {
      formatDurationLocalized('en', (i % 4) === 0 ? 45 : (i % 4) === 1 ? 125 : (i % 4) === 2 ? 3660 : 90_000);
    }
    const elapsedUs = Number(process.hrtime.bigint() - startNs) / 1000;
    const avgUs = elapsedUs / iterations;
    assert.ok(
      avgUs < 5,
      `Expected average cached formatDurationLocalized latency < 5 us, got ${avgUs.toFixed(2)} us`
    );
  });
});

describe('Memoized subtrees and countdown integration', () => {
  let vite: ViteDevServer;
  let shareDownloadMod: {
    StagedReceiveFileList: React.MemoExoticComponent<React.ComponentType<Record<string, unknown>>>;
    ShareBundleItemList: React.MemoExoticComponent<React.ComponentType<Record<string, unknown>>>;
  };
  let activeLinksMod: {
    ActiveLinkCard: React.MemoExoticComponent<React.ComponentType<Record<string, unknown>>> & {
      compare: (prev: unknown, next: unknown) => boolean;
    };
  };
  let localeMod: typeof import('../src/i18n/locale.ts');

  before(async () => {
    await loadLocaleCatalog('en');
    vite = await createServer({
      root: frontendRoot,
      server: { middlewareMode: true },
      appType: 'custom',
      logLevel: 'error',
    });
    localeMod = (await vite.ssrLoadModule('/src/i18n/locale.ts')) as typeof import('../src/i18n/locale.ts');
    await localeMod.loadLocaleCatalog('en');
    shareDownloadMod = (await vite.ssrLoadModule(
      '/src/components/ShareDownloadPage.tsx'
    )) as typeof shareDownloadMod;
    activeLinksMod = (await vite.ssrLoadModule(
      '/src/components/ActiveLinksDrawer.tsx'
    )) as typeof activeLinksMod;
  });

  after(async () => {
    await vite.close();
  });

  it('exports React.memo subtrees for StagedReceiveFileList, ShareBundleItemList, and ActiveLinkCard', () => {
    const memoSymbol = Symbol.for('react.memo');
    assert.equal(
      (shareDownloadMod.StagedReceiveFileList as unknown as { $$typeof?: symbol }).$$typeof,
      memoSymbol
    );
    assert.equal(
      (shareDownloadMod.ShareBundleItemList as unknown as { $$typeof?: symbol }).$$typeof,
      memoSymbol
    );
    assert.equal(
      (activeLinksMod.ActiveLinkCard as unknown as { $$typeof?: symbol }).$$typeof,
      memoSymbol
    );
  });

  it('skips ActiveLinkCard re-renders when countdown and pendingRequests elements are unchanged', () => {
    const now = 1_700_000_000_000;
    const req1 = makePendingRequest({ id: 'req-1', expiresAt: now + 60_000 });
    const req2 = makePendingRequest({ id: 'req-2', expiresAt: now + 10_000 });
    const link = makeLink({ pendingRequests: [req1, req2] });
    const onCopyUrl = () => {};
    const onEditLink = () => {};
    const onRevokeLink = () => {};
    const onDecideRequest = () => {};

    const compare = (
      activeLinksMod.ActiveLinkCard as unknown as {
        compare: (prev: unknown, next: unknown) => boolean;
      }
    ).compare;
    assert.equal(typeof compare, 'function');

    const baseProps = {
      item: link,
      countdown: '1d',
      pendingRequests: filterPendingShareRequests(link.pendingRequests, now),
      isCopied: false,
      isRevoking: false,
      decidingRequestId: null,
      onCopyUrl,
      onEditLink,
      onRevokeLink,
      onDecideRequest,
    };

    // Fresh array returned by filterPendingShareRequests with identical request elements
    const sameCardProps = {
      ...baseProps,
      pendingRequests: filterPendingShareRequests(link.pendingRequests, now + 1_000),
    };
    assert.notEqual(baseProps.pendingRequests, sameCardProps.pendingRequests);
    assert.equal(compare(baseProps, sameCardProps), true);

    // Countdown text changes -> must re-render
    assert.equal(compare(baseProps, { ...baseProps, countdown: '23h 59m' }), false);

    // A pending request expires -> must re-render
    const afterReqExpiryProps = {
      ...baseProps,
      pendingRequests: filterPendingShareRequests(link.pendingRequests, now + 15_000),
    };
    assert.equal(afterReqExpiryProps.pendingRequests.length, 1);
    assert.equal(compare(baseProps, afterReqExpiryProps), false);

    // Deciding request on this card -> must re-render
    assert.equal(compare(baseProps, { ...baseProps, decidingRequestId: 'req-1' }), false);
  });

  it('renders StagedReceiveFileList, ShareBundleItemList, and ActiveLinkCard markup cleanly', () => {
    const stagedHtml = renderToStaticMarkup(
      React.createElement(shareDownloadMod.StagedReceiveFileList, {
        selectedFiles: [
          {
            file: { name: 'photo.jpg', size: 2048 } as File,
            relativePath: 'album/photo.jpg',
          },
        ],
        selectionSummary: {
          fileCount: 1,
          folderCount: 1,
          commonRootFolder: 'album',
          totalBytes: 2048,
        },
        uploadItemStatuses: [],
        isUploading: false,
        uploadCanceled: false,
        onRemoveFile: () => {},
      })
    );
    assert.ok(stagedHtml.includes('album/photo.jpg'));
    assert.ok(stagedHtml.includes('share-queue-folder-summary'));

    const bundleHtml = renderToStaticMarkup(
      React.createElement(shareDownloadMod.ShareBundleItemList, {
        items: [
          { index: 0, name: 'notes.txt', isDirectory: false, size: 128, fileCount: null },
          { index: 1, name: 'archive', isDirectory: true, size: 4096, fileCount: 3 },
        ],
        mode: 'send',
        verified: true,
        autoAccept: true,
        singleUse: false,
        actionsDisabled: false,
        onPreviewItem: () => {},
        onDownloadItem: () => {},
      })
    );
    assert.ok(bundleHtml.includes('notes.txt'));
    assert.ok(bundleHtml.includes('archive'));
    assert.ok(bundleHtml.includes('share-bundle-preview-0'));

    const cardHtml = renderToStaticMarkup(
      React.createElement(activeLinksMod.ActiveLinkCard, {
        item: makeLink({ name: 'quarterly.pdf', downloadCount: 2 }),
        countdown: '1d',
        pendingRequests: [],
        isCopied: false,
        isRevoking: false,
        decidingRequestId: null,
        onCopyUrl: () => {},
        onEditLink: () => {},
        onRevokeLink: () => {},
        onDecideRequest: () => {},
      })
    );
    assert.ok(cardHtml.includes('quarterly.pdf'));
    assert.ok(cardHtml.includes('1d'));
    assert.ok(cardHtml.includes('2'));
  });

  it('removes 1 Hz countdown setInterval from ShareDownloadPage and ActiveLinksDrawer', () => {
    const sharePageSource = fs.readFileSync(
      path.join(frontendRoot, 'src/components/ShareDownloadPage.tsx'),
      'utf8'
    );
    const drawerSource = fs.readFileSync(
      path.join(frontendRoot, 'src/components/ActiveLinksDrawer.tsx'),
      'utf8'
    );

    assert.ok(sharePageSource.includes('useAdaptiveCountdown('));
    assert.ok(drawerSource.includes('useAdaptiveCountdown('));
    assert.equal(drawerSource.includes('setInterval'), false);
    assert.ok(
      sharePageSource.includes('useMemo(\n    () => summarizeGuestUploadSelection(selectedFiles)'),
      'summarizeGuestUploadSelection must be memoized with useMemo'
    );
  });
});
