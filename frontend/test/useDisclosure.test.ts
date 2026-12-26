import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { MouseEvent } from 'react';
import {
  createDisclosureEscapeHandler,
  getDisclosurePanelProps,
  getDisclosureTriggerProps,
} from '../src/hooks/useDisclosure.ts';

function createMockClickEvent(defaultPrevented = false): MouseEvent<HTMLButtonElement> {
  return {
    defaultPrevented,
  } as MouseEvent<HTMLButtonElement>;
}

describe('useDisclosure prop getters', () => {
  it('omits aria-controls when collapsed and binds panelId when expanded', () => {
    let toggled = 0;
    const closedProps = getDisclosureTriggerProps({
      isOpen: false,
      panelId: 'test-panel',
      onToggle: () => {
        toggled += 1;
      },
    });

    assert.equal(closedProps.type, 'button');
    assert.equal(closedProps['aria-expanded'], false);
    assert.equal(closedProps['aria-controls'], undefined);

    const openProps = getDisclosureTriggerProps({
      isOpen: true,
      panelId: 'test-panel',
      onToggle: () => {
        toggled += 1;
      },
    });

    assert.equal(openProps.type, 'button');
    assert.equal(openProps['aria-expanded'], true);
    assert.equal(openProps['aria-controls'], 'test-panel');
    assert.equal(toggled, 0);
  });

  it('invokes caller onClick before toggling and respects defaultPrevented', () => {
    const order: string[] = [];
    const triggerProps = getDisclosureTriggerProps({
      isOpen: false,
      panelId: 'shared-panel',
      onClick: () => {
        order.push('caller');
      },
      onToggle: () => {
        order.push('toggle');
      },
    });

    triggerProps.onClick(createMockClickEvent(false));
    assert.deepEqual(order, ['caller', 'toggle']);

    order.length = 0;
    triggerProps.onClick(createMockClickEvent(true));
    assert.deepEqual(order, ['caller']);
  });

  it('returns matching panel props for multiple triggers targeting the same panelId', () => {
    const panelProps = getDisclosurePanelProps('dynamic-island-panel');
    assert.deepEqual(panelProps, { id: 'dynamic-island-panel' });

    const leftTrigger = getDisclosureTriggerProps({
      isOpen: true,
      panelId: panelProps.id,
      onToggle: () => {},
    });
    const rightTrigger = getDisclosureTriggerProps({
      isOpen: true,
      panelId: panelProps.id,
      onToggle: () => {},
    });

    assert.equal(leftTrigger['aria-controls'], panelProps.id);
    assert.equal(rightTrigger['aria-controls'], panelProps.id);
  });

  it('closes and restores focus to trigger on Escape while ignoring other keys or defaultPrevented', () => {
    const triggerEl = { id: 'vault-options-btn' } as unknown as HTMLElement;
    const events: string[] = [];
    let scheduledTarget: HTMLElement | null | undefined = null;

    const handler = createDisclosureEscapeHandler({
      onClose: () => {
        events.push('close');
      },
      getTriggerElement: () => triggerEl,
      scheduleFocus: (resolveTarget) => {
        events.push('scheduleFocus');
        scheduledTarget = typeof resolveTarget === 'function' ? resolveTarget() : resolveTarget;
      },
    });

    let prevented = false;
    handler({
      key: 'Enter',
      defaultPrevented: false,
      preventDefault: () => {
        prevented = true;
      },
    });
    assert.equal(prevented, false);
    assert.deepEqual(events, []);

    handler({
      key: 'Escape',
      defaultPrevented: true,
      preventDefault: () => {
        prevented = true;
      },
    });
    assert.equal(prevented, false);
    assert.deepEqual(events, []);

    handler({
      key: 'Escape',
      defaultPrevented: false,
      preventDefault: () => {
        prevented = true;
      },
    });
    assert.equal(prevented, true);
    assert.deepEqual(events, ['close', 'scheduleFocus']);
    assert.equal(scheduledTarget, triggerEl);
  });
});
