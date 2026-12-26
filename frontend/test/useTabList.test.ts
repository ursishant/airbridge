import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { getNextTabIndex, resolveTabListDirection } from '../src/hooks/useTabList.ts';

describe('resolveTabListDirection', () => {
  it('returns rtl when i18n context or document.dir is rtl', () => {
    assert.equal(resolveTabListDirection('rtl', 'ltr'), 'rtl');
    assert.equal(resolveTabListDirection('ltr', 'rtl'), 'rtl');
    assert.equal(resolveTabListDirection(undefined, 'rtl'), 'rtl');
    assert.equal(resolveTabListDirection('ltr', 'ltr'), 'ltr');
    assert.equal(resolveTabListDirection(undefined, ''), 'ltr');
  });
});

describe('getNextTabIndex', () => {
  it('advances on ArrowRight and retreats on ArrowLeft in LTR with wraparound', () => {
    assert.equal(getNextTabIndex(0, 4, 'ArrowRight', 'ltr'), 1);
    assert.equal(getNextTabIndex(3, 4, 'ArrowRight', 'ltr'), 0);
    assert.equal(getNextTabIndex(2, 4, 'ArrowLeft', 'ltr'), 1);
    assert.equal(getNextTabIndex(0, 4, 'ArrowLeft', 'ltr'), 3);
    assert.equal(getNextTabIndex(2, 4, 'Home', 'ltr'), 0);
    assert.equal(getNextTabIndex(1, 4, 'End', 'ltr'), 3);
  });

  it('inverts ArrowRight and ArrowLeft in RTL while keeping Home and End consistent', () => {
    assert.equal(getNextTabIndex(0, 4, 'ArrowLeft', 'rtl'), 1);
    assert.equal(getNextTabIndex(3, 4, 'ArrowLeft', 'rtl'), 0);
    assert.equal(getNextTabIndex(2, 4, 'ArrowRight', 'rtl'), 1);
    assert.equal(getNextTabIndex(0, 4, 'ArrowRight', 'rtl'), 3);
    assert.equal(getNextTabIndex(2, 4, 'Home', 'rtl'), 0);
    assert.equal(getNextTabIndex(1, 4, 'End', 'rtl'), 3);
  });

  it('returns null for unsupported keys or invalid tab indices', () => {
    assert.equal(getNextTabIndex(1, 4, 'Enter', 'ltr'), null);
    assert.equal(getNextTabIndex(1, 4, 'ArrowDown', 'rtl'), null);
    assert.equal(getNextTabIndex(0, 0, 'ArrowRight', 'ltr'), null);
    assert.equal(getNextTabIndex(-1, 4, 'ArrowRight', 'ltr'), null);
    assert.equal(getNextTabIndex(4, 4, 'ArrowRight', 'ltr'), null);
  });
});
