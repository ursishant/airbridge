import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  INCOMING_MODAL_BUTTON_TARGET_SELECTOR,
  INCOMING_MODAL_EDITABLE_TARGET_SELECTOR,
  INCOMING_MODAL_LINK_TARGET_SELECTOR,
  handleIncomingModalKeyDown,
  isIncomingModalEditableTarget,
  type IncomingModalKeyDownEventLike,
} from '../src/hooks/useIncomingModalShortcuts.ts';

interface MockElementOptions {
  isContentEditable?: boolean;
  matches?: Record<string, HTMLElement | null>;
}

function createMockElement(options: MockElementOptions = {}): HTMLElement {
  const self = {
    isContentEditable: Boolean(options.isContentEditable),
    closest(selector: string): HTMLElement | null {
      if (options.matches && selector in options.matches) {
        return options.matches[selector] ?? null;
      }
      return null;
    },
  };
  return self as unknown as HTMLElement;
}

function createKeyEvent(
  overrides: Partial<IncomingModalKeyDownEventLike> = {}
): IncomingModalKeyDownEventLike & { prevented: boolean } {
  const event = {
    key: 'Enter',
    defaultPrevented: false,
    isComposing: false,
    repeat: false,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    target: createMockElement(),
    prevented: false,
    preventDefault() {
      event.prevented = true;
    },
    ...overrides,
  };
  return event;
}

describe('useIncomingModalShortcuts target guards and key handling', () => {
  it('identifies editable targets via isContentEditable and selector matching', () => {
    assert.equal(isIncomingModalEditableTarget(null), false);
    assert.equal(isIncomingModalEditableTarget({} as EventTarget), false);
    assert.equal(isIncomingModalEditableTarget(createMockElement()), false);
    assert.equal(
      isIncomingModalEditableTarget(createMockElement({ isContentEditable: true })),
      true
    );

    const editableNode = createMockElement();
    assert.equal(
      isIncomingModalEditableTarget(
        createMockElement({
          matches: { [INCOMING_MODAL_EDITABLE_TARGET_SELECTOR]: editableNode },
        })
      ),
      true
    );
  });

  it('ignores events when defaultPrevented, isComposing, repeat, or any modifier is active', () => {
    const blockedCases: Array<Partial<IncomingModalKeyDownEventLike>> = [
      { defaultPrevented: true },
      { isComposing: true },
      { repeat: true },
      { ctrlKey: true },
      { metaKey: true },
      { altKey: true },
      { shiftKey: true },
    ];

    for (const key of ['Enter', 'Escape'] as const) {
      for (const overrides of blockedCases) {
        let acceptCount = 0;
        let escapeCount = 0;
        const event = createKeyEvent({ key, ...overrides });

        const result = handleIncomingModalKeyDown(event, {
          canAccept: true,
          acceptButton: null,
          onAccept: () => {
            acceptCount += 1;
          },
          onEscape: () => {
            escapeCount += 1;
          },
        });

        assert.equal(result, null);
        assert.equal(event.prevented, false);
        assert.equal(acceptCount, 0);
        assert.equal(escapeCount, 0);
      }
    }
  });

  it('ignores both Enter and Escape when the event target is editable', () => {
    const editableMatch = createMockElement();
    const editableTargets = [
      createMockElement({ isContentEditable: true }),
      createMockElement({
        matches: { [INCOMING_MODAL_EDITABLE_TARGET_SELECTOR]: editableMatch },
      }),
    ];

    for (const target of editableTargets) {
      for (const key of ['Enter', 'Escape'] as const) {
        let acceptCount = 0;
        let escapeCount = 0;
        const event = createKeyEvent({ key, target });

        const result = handleIncomingModalKeyDown(event, {
          canAccept: true,
          acceptButton: null,
          onAccept: () => {
            acceptCount += 1;
          },
          onEscape: () => {
            escapeCount += 1;
          },
        });

        assert.equal(result, null);
        assert.equal(event.prevented, false);
        assert.equal(acceptCount, 0);
        assert.equal(escapeCount, 0);
      }
    }
  });

  it('ignores Enter on links and non-accept buttons while allowing Escape', () => {
    const acceptButton = createMockElement();
    const otherButton = createMockElement();
    const linkNode = createMockElement();

    const blockedEnterTargets = [
      createMockElement({ matches: { [INCOMING_MODAL_LINK_TARGET_SELECTOR]: linkNode } }),
      createMockElement({ matches: { [INCOMING_MODAL_BUTTON_TARGET_SELECTOR]: otherButton } }),
    ];

    for (const target of blockedEnterTargets) {
      let acceptCount = 0;
      const enterEvent = createKeyEvent({ key: 'Enter', target });
      const enterResult = handleIncomingModalKeyDown(enterEvent, {
        canAccept: true,
        acceptButton,
        onAccept: () => {
          acceptCount += 1;
        },
      });
      assert.equal(enterResult, null);
      assert.equal(enterEvent.prevented, false);
      assert.equal(acceptCount, 0);

      let escapeCount = 0;
      const escapeEvent = createKeyEvent({ key: 'Escape', target });
      const escapeResult = handleIncomingModalKeyDown(escapeEvent, {
        canAccept: true,
        acceptButton,
        onAccept: () => {
          acceptCount += 1;
        },
        onEscape: () => {
          escapeCount += 1;
        },
      });
      assert.equal(escapeResult, 'escape');
      assert.equal(escapeEvent.prevented, true);
      assert.equal(escapeCount, 1);
    }
  });

  it('triggers onAccept when Enter targets the accept button or a neutral non-editable element', () => {
    const acceptButton = createMockElement();
    const acceptButtonChild = createMockElement({
      matches: { [INCOMING_MODAL_BUTTON_TARGET_SELECTOR]: acceptButton },
    });
    const neutralElement = createMockElement();

    for (const target of [acceptButtonChild, neutralElement, null]) {
      let acceptCount = 0;
      const event = createKeyEvent({ key: 'Enter', target });
      const result = handleIncomingModalKeyDown(event, {
        canAccept: true,
        acceptButton,
        onAccept: () => {
          acceptCount += 1;
        },
      });

      assert.equal(result, 'accept');
      assert.equal(event.prevented, true);
      assert.equal(acceptCount, 1);
    }
  });

  it('ignores Enter when canAccept is false while still allowing Escape', () => {
    let acceptCount = 0;
    const enterEvent = createKeyEvent({ key: 'Enter' });
    const enterResult = handleIncomingModalKeyDown(enterEvent, {
      canAccept: false,
      acceptButton: null,
      onAccept: () => {
        acceptCount += 1;
      },
    });
    assert.equal(enterResult, null);
    assert.equal(enterEvent.prevented, false);
    assert.equal(acceptCount, 0);

    let escapeCount = 0;
    const escapeEvent = createKeyEvent({ key: 'Escape' });
    const escapeResult = handleIncomingModalKeyDown(escapeEvent, {
      canAccept: false,
      acceptButton: null,
      onAccept: () => {
        acceptCount += 1;
      },
      onEscape: () => {
        escapeCount += 1;
      },
    });
    assert.equal(escapeResult, 'escape');
    assert.equal(escapeEvent.prevented, true);
    assert.equal(escapeCount, 1);
  });

  it('does not call preventDefault on Escape when onEscape is omitted', () => {
    let acceptCount = 0;
    const escapeEvent = createKeyEvent({ key: 'Escape' });
    const result = handleIncomingModalKeyDown(escapeEvent, {
      canAccept: true,
      acceptButton: null,
      onAccept: () => {
        acceptCount += 1;
      },
    });

    assert.equal(result, null);
    assert.equal(escapeEvent.prevented, false);
    assert.equal(acceptCount, 0);
  });
});
