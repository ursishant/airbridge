import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_SKELETON_DELAY_MS,
  getSkeletonStatusProps,
  scheduleDelayedReveal,
  type DelayedRevealTimerApi,
} from '../src/utils/delayedFallback.ts';
import { translate } from '../src/i18n/locale.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND_SRC_DIR = path.resolve(__dirname, '../src');

interface FakeTimerState {
  api: DelayedRevealTimerApi;
  pendingCount: () => number;
  clearedIds: number[];
  advanceBy: (ms: number) => void;
}

function createFakeTimers(): FakeTimerState {
  let now = 0;
  let nextId = 1;
  const scheduled = new Map<number, { fireAt: number; callback: () => void }>();
  const clearedIds: number[] = [];

  const api: DelayedRevealTimerApi = {
    setTimeout: (callback, ms) => {
      const id = nextId++;
      scheduled.set(id, { fireAt: now + ms, callback });
      return id as unknown as ReturnType<typeof globalThis.setTimeout>;
    },
    clearTimeout: (handle) => {
      const id = handle as unknown as number;
      if (scheduled.delete(id)) {
        clearedIds.push(id);
      }
    },
  };

  return {
    api,
    pendingCount: () => scheduled.size,
    clearedIds,
    advanceBy: (ms: number) => {
      now += ms;
      for (const [id, entry] of [...scheduled.entries()]) {
        if (entry.fireAt <= now) {
          scheduled.delete(id);
          entry.callback();
        }
      }
    },
  };
}

function collectSourceFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectSourceFiles(fullPath));
    } else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name)) {
      results.push(fullPath);
    }
  }
  return results;
}

describe('delayed skeleton fallback controller', () => {
  it('defaults to 150ms and stays hidden until the full delay elapses', () => {
    assert.equal(DEFAULT_SKELETON_DELAY_MS, 150);

    const timers = createFakeTimers();
    let revealed = false;

    const cleanup = scheduleDelayedReveal(
      DEFAULT_SKELETON_DELAY_MS,
      () => {
        revealed = true;
      },
      timers.api,
    );

    timers.advanceBy(149);
    assert.equal(revealed, false, 'skeleton should not reveal before 150ms');
    assert.equal(timers.pendingCount(), 1);

    timers.advanceBy(1);
    assert.equal(revealed, true, 'skeleton should reveal at 150ms');
    assert.equal(timers.pendingCount(), 0);

    cleanup();
  });

  it('clears the pending timer on unmount before 150ms so fast loads never update state', () => {
    const timers = createFakeTimers();
    let revealCount = 0;

    const cleanup = scheduleDelayedReveal(
      DEFAULT_SKELETON_DELAY_MS,
      () => {
        revealCount += 1;
      },
      timers.api,
    );

    timers.advanceBy(50);
    cleanup();
    // Second cleanup call must be a safe no-op
    cleanup();

    assert.equal(timers.pendingCount(), 0);
    assert.equal(timers.clearedIds.length, 1);

    timers.advanceBy(500);
    assert.equal(revealCount, 0, 'cancelled fallback must never invoke reveal callback');
  });

  it('reveals immediately when delayMs is zero or negative', () => {
    const timers = createFakeTimers();
    let revealCount = 0;

    const cleanupZero = scheduleDelayedReveal(
      0,
      () => {
        revealCount += 1;
      },
      timers.api,
    );
    const cleanupNegative = scheduleDelayedReveal(
      -25,
      () => {
        revealCount += 1;
      },
      timers.api,
    );

    assert.equal(revealCount, 2);
    assert.equal(timers.pendingCount(), 0);
    cleanupZero();
    cleanupNegative();
  });

  it('produces accessible status attributes using the common.loading i18n key', () => {
    const label = translate('en', 'common.loading');
    assert.equal(label, 'Loading...');

    const attrs = getSkeletonStatusProps(label);
    assert.deepEqual(attrs, {
      role: 'status',
      'aria-live': 'polite',
      'aria-busy': true,
      'aria-label': 'Loading...',
    });
  });

  it('leaves zero <Suspense fallback={null}> boundaries in frontend/src', () => {
    const sourceFiles = collectSourceFiles(FRONTEND_SRC_DIR);
    const offenders: string[] = [];

    for (const filePath of sourceFiles) {
      const content = fs.readFileSync(filePath, 'utf8');
      if (/<Suspense\s+fallback=\{\s*null\s*\}/.test(content)) {
        offenders.push(path.relative(FRONTEND_SRC_DIR, filePath));
      }
    }

    assert.deepEqual(
      offenders,
      [],
      `Found null Suspense fallbacks in: ${offenders.join(', ')}`,
    );
  });
});
