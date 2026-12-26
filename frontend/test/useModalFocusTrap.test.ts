import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { collectInertTargets } from '../src/hooks/useModalFocusTrap.ts';

interface MockElement {
  id: string;
  tagName: string;
  parentElement: MockElement | null;
  children: MockElement[];
  setAttribute: (name: string, value: string) => void;
}

function createMockElement(id: string, tagName = 'DIV'): MockElement {
  return {
    id,
    tagName,
    parentElement: null,
    children: [],
    setAttribute: () => {},
  };
}

function appendChild(parent: MockElement, child: MockElement): MockElement {
  child.parentElement = parent;
  parent.children.push(child);
  return child;
}

describe('collectInertTargets', () => {
  it('marks sibling body children for portaled modals while leaving the portal active', () => {
    const body = createMockElement('body', 'BODY');
    const root = appendChild(body, createMockElement('root'));
    const portal = appendChild(body, createMockElement('modal-portal'));
    const toastRegion = appendChild(body, createMockElement('toast-region'));
    appendChild(body, createMockElement('app-script', 'SCRIPT'));
    appendChild(body, createMockElement('app-style', 'STYLE'));

    const targets = collectInertTargets(
      portal as unknown as HTMLElement,
      body as unknown as HTMLElement
    );

    assert.equal(targets.has(root as unknown as HTMLElement), true);
    assert.equal(targets.has(toastRegion as unknown as HTMLElement), true);
    assert.equal(targets.has(portal as unknown as HTMLElement), false);
    assert.equal(targets.size, 2);
  });

  it('walks ancestor siblings up to body for inline non-portal overlays without marking ancestors inert', () => {
    const body = createMockElement('body', 'BODY');
    const root = appendChild(body, createMockElement('root'));
    const shell = appendChild(root, createMockElement('app-shell'));
    const overlayWrapper = appendChild(shell, createMockElement('dynamic-island-overlay'));
    const main = appendChild(shell, createMockElement('main-content', 'MAIN'));
    const footer = appendChild(shell, createMockElement('footer', 'FOOTER'));
    const bodySibling = appendChild(body, createMockElement('announcer'));
    appendChild(body, createMockElement('boot-script', 'SCRIPT'));
    appendChild(shell, createMockElement('inline-template', 'TEMPLATE'));

    const targets = collectInertTargets(
      overlayWrapper as unknown as HTMLElement,
      body as unknown as HTMLElement
    );

    assert.equal(targets.has(main as unknown as HTMLElement), true);
    assert.equal(targets.has(footer as unknown as HTMLElement), true);
    assert.equal(targets.has(bodySibling as unknown as HTMLElement), true);
    assert.equal(targets.has(overlayWrapper as unknown as HTMLElement), false);
    assert.equal(targets.has(shell as unknown as HTMLElement), false);
    assert.equal(targets.has(root as unknown as HTMLElement), false);
    assert.equal(targets.has(body as unknown as HTMLElement), false);
    assert.equal(targets.size, 3);
  });

  it('returns an empty set for detached elements or null/body roots', () => {
    const body = createMockElement('body', 'BODY');
    const detachedParent = createMockElement('detached-parent');
    const detachedChild = appendChild(detachedParent, createMockElement('detached-child'));

    assert.equal(
      collectInertTargets(detachedChild as unknown as HTMLElement, body as unknown as HTMLElement).size,
      0
    );
    assert.equal(
      collectInertTargets(body as unknown as HTMLElement, body as unknown as HTMLElement).size,
      0
    );
    assert.equal(collectInertTargets(null, body as unknown as HTMLElement).size, 0);
    assert.equal(collectInertTargets(detachedChild as unknown as HTMLElement, null).size, 0);
  });
});
