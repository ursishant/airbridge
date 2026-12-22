import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildModalTransition,
  computeIndicatorGeometry,
  DEFAULT_EASE_OUT,
  getPrefersReducedMotion,
  modalStateToStyle,
} from '../src/utils/motion.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(__dirname, '../src');

const EAGER_DASHBOARD_SHELL_FILES = [
  'RoomDashboardApp.tsx',
  'components/Header.tsx',
  'components/FileTransfer.tsx',
  'components/DragDropPortal.tsx',
  'components/TransferTray.tsx',
  'components/SlidingIndicator.tsx',
  'components/AccessibleModal.tsx',
];

describe('native motion helpers', () => {
  describe('modalStateToStyle', () => {
    it('converts opacity, numeric/string translations, scale, and filter to CSS properties', () => {
      assert.deepEqual(
        modalStateToStyle({ opacity: 0, scale: 0.96, y: 8, filter: 'blur(4px)' }),
        {
          opacity: 0,
          transform: 'translate3d(0px, 8px, 0) scale(0.96)',
          filter: 'blur(4px)',
        }
      );

      assert.deepEqual(modalStateToStyle({ x: '100%' }), {
        transform: 'translate3d(100%, 0px, 0)',
      });

      assert.deepEqual(modalStateToStyle({ opacity: 1 }), {
        opacity: 1,
      });
    });
  });

  describe('buildModalTransition', () => {
    it('builds CSS transitions with defaults and custom options', () => {
      assert.equal(
        buildModalTransition(undefined, 220, false),
        `transform 220ms ${DEFAULT_EASE_OUT}, opacity 220ms ${DEFAULT_EASE_OUT}, filter 220ms ${DEFAULT_EASE_OUT}`
      );

      assert.equal(
        buildModalTransition({ durationMs: 160, easing: 'ease-out' }, 220, false),
        'transform 160ms ease-out, opacity 160ms ease-out, filter 160ms ease-out'
      );
    });

    it('disables transitions when reduced motion is active or duration is 0', () => {
      assert.equal(buildModalTransition({ durationMs: 220 }, 220, true), 'none');
      assert.equal(buildModalTransition({ durationMs: 0 }, 220, false), 'none');
    });
  });

  describe('computeIndicatorGeometry', () => {
    const target = { offsetLeft: 24, offsetTop: 6, offsetWidth: 88, offsetHeight: 32 };

    it('returns full-height rect for pill variant', () => {
      assert.deepEqual(computeIndicatorGeometry(target, 'pill'), {
        x: 24,
        y: 6,
        width: 88,
        height: 32,
      });
    });

    it('returns bottom-aligned 2px rect for underline variant', () => {
      assert.deepEqual(computeIndicatorGeometry(target, 'underline'), {
        x: 24,
        y: 36,
        width: 88,
        height: 2,
      });
    });
  });

  describe('getPrefersReducedMotion', () => {
    it('returns false when window is undefined and reads matchMedia when present', () => {
      const originalWindow = globalThis.window;
      try {
        Object.defineProperty(globalThis, 'window', {
          value: undefined,
          configurable: true,
          writable: true,
        });
        assert.equal(getPrefersReducedMotion(), false);

        Object.defineProperty(globalThis, 'window', {
          value: {
            matchMedia: (query: string) => ({
              matches: query === '(prefers-reduced-motion: reduce)',
            }),
          } as unknown as Window,
          configurable: true,
          writable: true,
        });
        assert.equal(getPrefersReducedMotion(), true);
      } finally {
        if (originalWindow === undefined) {
          Reflect.deleteProperty(globalThis, 'window');
        } else {
          Object.defineProperty(globalThis, 'window', {
            value: originalWindow,
            configurable: true,
            writable: true,
          });
        }
      }
    });
  });

  describe('dashboard shell framer-motion isolation', () => {
    it('keeps all 7 eagerly loaded dashboard shell files free of framer-motion imports', () => {
      for (const relPath of EAGER_DASHBOARD_SHELL_FILES) {
        const fullPath = path.join(SRC_DIR, relPath);
        const source = fs.readFileSync(fullPath, 'utf8');
        assert.ok(
          !/from\s+['"]framer-motion['"]/.test(source),
          `Expected ${relPath} not to import framer-motion`
        );
      }
    });
  });
});
