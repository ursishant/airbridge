import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  computeDirectoryStatusAnnouncement,
  resolveDirectoryFocusTarget,
} from '../src/hooks/useDirectoryFocusManager.ts';

function createMockElement(
  id: string,
  opts: { isConnected?: boolean; disabled?: boolean; inert?: boolean } = {}
): HTMLElement {
  return {
    id,
    isConnected: opts.isConnected ?? true,
    hasAttribute: (name: string) => name === 'disabled' && Boolean(opts.disabled),
    getAttribute: () => null,
    setAttribute: () => {},
    matches: (sel: string) => sel === ':disabled' && Boolean(opts.disabled),
    closest: (sel: string) => (sel === '[inert]' && opts.inert ? ({} as Element) : null),
    getClientRects: () => ({ length: 1 }) as DOMRectList,
    focus: () => {},
  } as unknown as HTMLElement;
}

describe('resolveDirectoryFocusTarget', () => {
  it('prefers the first enabled item, then breadcrumb up button, then heading fallback', () => {
    const firstItem = createMockElement('first-item');
    const upButton = createMockElement('up-button');
    const heading = createMockElement('heading');

    const first = resolveDirectoryFocusTarget({
      resolveFirstItem: () => firstItem,
      resolveUpButton: () => upButton,
      resolveHeadingFallback: () => heading,
    });
    assert.equal(first.element, firstItem);
    assert.equal(first.isHeadingFallback, false);

    const up = resolveDirectoryFocusTarget({
      resolveFirstItem: () => createMockElement('disabled-item', { disabled: true }),
      resolveUpButton: () => upButton,
      resolveHeadingFallback: () => heading,
    });
    assert.equal(up.element, upButton);
    assert.equal(up.isHeadingFallback, false);

    const fallback = resolveDirectoryFocusTarget({
      resolveFirstItem: () => null,
      resolveUpButton: () => createMockElement('detached-up', { isConnected: false }),
      resolveHeadingFallback: () => heading,
    });
    assert.equal(fallback.element, heading);
    assert.equal(fallback.isHeadingFallback, true);
  });

  it('returns null when no candidate is interactable', () => {
    const result = resolveDirectoryFocusTarget({
      resolveFirstItem: () => createMockElement('inert-item', { inert: true }),
      resolveUpButton: () => null,
      resolveHeadingFallback: () => createMockElement('detached-heading', { isConnected: false }),
    });
    assert.equal(result.element, null);
    assert.equal(result.isHeadingFallback, false);
  });
});

describe('computeDirectoryStatusAnnouncement', () => {
  const base = {
    enabled: true,
    hasNavigated: false,
    announceInitialLoad: false,
    isLoading: false,
    itemCount: 3,
    errorMessage: null as string | null,
    loadingMessage: 'Loading folder...',
    emptyMessage: 'This folder is empty',
    loadedMessage: 'Docs: 3 items',
  };

  it('stays silent on initial mount when announceInitialLoad is false', () => {
    assert.equal(computeDirectoryStatusAnnouncement(base), '');
    assert.equal(computeDirectoryStatusAnnouncement({ ...base, isLoading: true }), '');
    assert.equal(computeDirectoryStatusAnnouncement({ ...base, itemCount: 0 }), '');
  });

  it('announces loading, error, and empty states on initial load when announceInitialLoad is true', () => {
    assert.equal(
      computeDirectoryStatusAnnouncement({ ...base, announceInitialLoad: true, isLoading: true }),
      'Loading folder...'
    );
    assert.equal(
      computeDirectoryStatusAnnouncement({
        ...base,
        announceInitialLoad: true,
        errorMessage: 'Could not load folder',
      }),
      'Could not load folder'
    );
    assert.equal(
      computeDirectoryStatusAnnouncement({ ...base, announceInitialLoad: true, itemCount: 0 }),
      'This folder is empty'
    );
    assert.equal(
      computeDirectoryStatusAnnouncement({ ...base, announceInitialLoad: true, itemCount: 3 }),
      ''
    );
  });

  it('announces loading, error, empty, and loaded states after user navigation', () => {
    assert.equal(
      computeDirectoryStatusAnnouncement({ ...base, hasNavigated: true, isLoading: true }),
      'Loading folder...'
    );
    assert.equal(
      computeDirectoryStatusAnnouncement({
        ...base,
        hasNavigated: true,
        errorMessage: 'Load failed',
      }),
      'Load failed'
    );
    assert.equal(
      computeDirectoryStatusAnnouncement({ ...base, hasNavigated: true, itemCount: 0 }),
      'This folder is empty'
    );
    assert.equal(
      computeDirectoryStatusAnnouncement({ ...base, hasNavigated: true, itemCount: 3 }),
      'Docs: 3 items'
    );
  });

  it('returns empty string when disabled', () => {
    assert.equal(
      computeDirectoryStatusAnnouncement({ ...base, enabled: false, hasNavigated: true }),
      ''
    );
  });
});
