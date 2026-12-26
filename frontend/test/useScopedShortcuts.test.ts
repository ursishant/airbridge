import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  isEditableElement,
  shouldTriggerScopedShortcut,
} from '../src/hooks/useScopedShortcuts.ts';
import {
  SUPPORTED_LOCALES,
  loadLocaleCatalog,
  translate,
} from '../src/i18n/locale.ts';

function mockTarget(props: {
  tagName?: string;
  type?: string;
  isContentEditable?: boolean;
  getAttribute?: (name: string) => string | null;
}): EventTarget {
  return props as unknown as EventTarget;
}

describe('useScopedShortcuts pure helpers (WCAG 2.2 SC 2.1.4)', () => {
  it('identifies editable text controls while allowing range sliders and buttons', () => {
    assert.equal(isEditableElement(mockTarget({ tagName: 'INPUT', type: 'text' })), true);
    assert.equal(isEditableElement(mockTarget({ tagName: 'INPUT', type: 'search' })), true);
    assert.equal(isEditableElement(mockTarget({ tagName: 'INPUT', type: 'email' })), true);
    assert.equal(isEditableElement(mockTarget({ tagName: 'INPUT', type: 'password' })), true);
    assert.equal(isEditableElement(mockTarget({ tagName: 'INPUT', type: 'number' })), true);
    assert.equal(isEditableElement(mockTarget({ tagName: 'TEXTAREA' })), true);
    assert.equal(isEditableElement(mockTarget({ tagName: 'SELECT' })), true);
    assert.equal(isEditableElement(mockTarget({ tagName: 'DIV', isContentEditable: true })), true);
    assert.equal(
      isEditableElement(
        mockTarget({
          tagName: 'DIV',
          getAttribute: (name: string) => (name === 'role' ? 'textbox' : null),
        })
      ),
      true
    );
    assert.equal(
      isEditableElement(
        mockTarget({
          tagName: 'DIV',
          getAttribute: (name: string) => (name === 'role' ? 'combobox' : null),
        })
      ),
      true
    );

    assert.equal(isEditableElement(mockTarget({ tagName: 'INPUT', type: 'range' })), false);
    assert.equal(isEditableElement(mockTarget({ tagName: 'INPUT', type: 'checkbox' })), false);
    assert.equal(isEditableElement(mockTarget({ tagName: 'BUTTON' })), false);
    assert.equal(isEditableElement(mockTarget({ tagName: 'DIV' })), false);
    assert.equal(isEditableElement(null), false);
  });

  it('triggers only when enabled, focus is inside container, no modifier keys are set, and focus is non-editable', () => {
    const base = {
      enabled: true,
      containerContainsActive: true,
      shiftKey: false,
      ctrlKey: false,
      altKey: false,
      metaKey: false,
      target: { tagName: 'DIV' } as unknown as EventTarget,
      activeElement: { tagName: 'DIV' } as unknown as EventTarget,
    };

    assert.equal(shouldTriggerScopedShortcut(base), true);
    assert.equal(
      shouldTriggerScopedShortcut({
        ...base,
        target: { tagName: 'INPUT', type: 'range' } as unknown as EventTarget,
        activeElement: { tagName: 'INPUT', type: 'range' } as unknown as EventTarget,
      }),
      true
    );

    // Disabled flag turns off character shortcuts
    assert.equal(shouldTriggerScopedShortcut({ ...base, enabled: false }), false);

    // Focus outside container blocks shortcuts
    assert.equal(
      shouldTriggerScopedShortcut({ ...base, containerContainsActive: false }),
      false
    );

    // Modifier keys block single-character shortcuts
    assert.equal(shouldTriggerScopedShortcut({ ...base, shiftKey: true }), false);
    assert.equal(shouldTriggerScopedShortcut({ ...base, ctrlKey: true }), false);
    assert.equal(shouldTriggerScopedShortcut({ ...base, altKey: true }), false);
    assert.equal(shouldTriggerScopedShortcut({ ...base, metaKey: true }), false);

    // Editable target or active element blocks shortcuts
    assert.equal(
      shouldTriggerScopedShortcut({
        ...base,
        target: { tagName: 'INPUT', type: 'text' } as unknown as EventTarget,
      }),
      false
    );
    assert.equal(
      shouldTriggerScopedShortcut({
        ...base,
        activeElement: { tagName: 'TEXTAREA' } as unknown as EventTarget,
      }),
      false
    );
  });
});

describe('VideoPreviewPlayer speed label in accessible name (WCAG 2.2 SC 2.5.3)', () => {
  it('includes visible playback rate text in speedAriaLabel across all 8 locales and all 5 rates', async () => {
    await Promise.all(SUPPORTED_LOCALES.map((locale) => loadLocaleCatalog(locale)));
    const rates = ['0.75x', '1x', '1.25x', '1.5x', '2x'] as const;

    for (const locale of SUPPORTED_LOCALES) {
      for (const rate of rates) {
        const label = translate(locale, 'filePreview.speedAriaLabel', { rate });
        assert.ok(
          label.includes(rate),
          `${locale}: filePreview.speedAriaLabel "${label}" must contain visible rate "${rate}"`
        );
      }
    }
  });
});
