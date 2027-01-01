import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_POINTER_DELTA,
  MAX_SCROLL_DELTA,
  MAX_KEYBOARD_TEXT_BYTES,
  POINTER_COALESCE_INTERVAL_MS,
  PointerDeltaCoalescer,
  clampPointerDelta,
  clampScrollDelta,
  splitKeyboardTextChunks,
  utf8ByteLength,
  normalizeRemoteInputActivity,
  resolveInputErrorTranslationKey,
  getRemoteInputCapabilities,
  getKeyboardShortcutPresets,
  toggleKeyboardModifier,
  buildKeyboardTextPayloads,
  buildSpecialKeyPayload,
  getRemoteInputRevokeShortcutLabel,
  isRemoteInputRevokeShortcut,
} from '../src/utils/remoteInput.ts';
import { isCapabilitySupported } from '../src/utils/serverCapabilities.ts';

describe('remoteInput utilities and 16ms gesture coalescing', () => {
  it('clamps pointer and scroll deltas symmetrically with backend bounds', () => {
    assert.equal(clampPointerDelta(500), MAX_POINTER_DELTA);
    assert.equal(clampPointerDelta(-500), -MAX_POINTER_DELTA);
    assert.equal(clampPointerDelta(Number.NaN), 0);
    assert.equal(clampScrollDelta(99), MAX_SCROLL_DELTA);
    assert.equal(clampScrollDelta(-99), -MAX_SCROLL_DELTA);
  });

  it('coalesces rapid pointermove and scroll frames within a 16ms window', () => {
    const flushed: Array<{ dx: number; dy: number; scrollX?: number; scrollY?: number }> = [];
    const pending: Array<{ id: number; cb: () => void; ms: number }> = [];
    let nextId = 1;

    const coalescer = new PointerDeltaCoalescer(
      (payload) => flushed.push(payload),
      POINTER_COALESCE_INTERVAL_MS,
      {
        setTimeoutFn: (cb, ms) => {
          const id = nextId++;
          pending.push({ id, cb, ms });
          return id as unknown as ReturnType<typeof setTimeout>;
        },
        clearTimeoutFn: (id) => {
          const idx = pending.findIndex((t) => t.id === (id as unknown as number));
          if (idx >= 0) pending.splice(idx, 1);
        },
      }
    );

    // 4 rapid sub-frame events accumulate into a single 16ms packet
    coalescer.enqueue({ dx: 4, dy: -2 });
    coalescer.enqueue({ dx: 6, dy: -3 });
    coalescer.enqueue({ dx: 5, dy: 1, scrollY: 2 });
    coalescer.enqueue({ dx: 0, dy: 0, scrollY: 3 });

    assert.equal(pending.length, 1);
    assert.equal(pending[0].ms, 16);
    assert.equal(flushed.length, 0);

    // Trigger 16ms tick
    const job = pending.shift()!;
    job.cb();

    assert.equal(flushed.length, 1);
    assert.deepEqual(flushed[0], { dx: 15, dy: -4, scrollY: 5 });

    // Oversized accumulated delta clamps safely on flush
    coalescer.enqueue({ dx: 300, dy: -400 });
    coalescer.flush();
    assert.equal(flushed.length, 2);
    assert.deepEqual(flushed[1], {
      dx: MAX_POINTER_DELTA,
      dy: -MAX_POINTER_DELTA,
    });
    assert.equal(pending.length, 0);
  });

  it('splits long UTF-8 keyboard text into byte-safe chunks without breaking emojis', () => {
    const emoji = '🎯'; // 4 bytes each
    const text = emoji.repeat(100); // 400 bytes
    const chunks = splitKeyboardTextChunks(text, MAX_KEYBOARD_TEXT_BYTES);
    assert.equal(chunks.length, 2);
    assert.equal(chunks.join(''), text);
    for (const chunk of chunks) {
      assert.ok(utf8ByteLength(chunk) <= MAX_KEYBOARD_TEXT_BYTES);
    }
  });

  it('maps server input_error codes to localized translation keys', () => {
    assert.equal(
      resolveInputErrorTranslationKey({ code: 'PERMISSION_DENIED' }),
      'ws.inputErrorDisabled'
    );
    assert.equal(
      resolveInputErrorTranslationKey({ code: 'PERMISSION_REQUIRED' }),
      'ws.inputErrorPermissionRequired'
    );
    assert.equal(
      resolveInputErrorTranslationKey({ code: 'RATE_LIMITED' }),
      'ws.inputErrorRateLimited'
    );
    assert.equal(
      resolveInputErrorTranslationKey({ code: 'CAPABILITY_UNAVAILABLE' }),
      'ws.inputErrorUnavailable'
    );
    assert.equal(
      resolveInputErrorTranslationKey({ code: 'INVALID_ARGUMENT' }),
      'ws.inputErrorInvalid'
    );
  });

  it('parses granular remoteInputControl capabilities and host activity payloads', () => {
    const caps = {
      remoteInputControl: {
        pointer: true,
        keyboard: true,
        presenter: true,
        permissionRequired: false,
        platform: 'darwin',
        backend: 'quartz',
      },
    };
    assert.equal(isCapabilitySupported(caps, 'remoteInputControl'), true);
    assert.deepEqual(getRemoteInputCapabilities(caps), caps.remoteInputControl);
    assert.equal(
      isCapabilitySupported({ remoteInputControl: false }, 'remoteInputControl'),
      false
    );

    const activity = normalizeRemoteInputActivity({
      active: true,
      deviceId: 'dev_1',
      deviceName: 'Pixel 9',
      kind: 'input_pointer_delta',
      timestamp: 12345,
    });
    assert.deepEqual(activity, {
      active: true,
      deviceId: 'dev_1',
      deviceName: 'Pixel 9',
      kind: 'input_pointer_delta',
      timestamp: 12345,
    });
  });

  it('builds keyboard shortcut presets for macOS vs Windows/Linux', () => {
    const macPresets = getKeyboardShortcutPresets('darwin');
    const byIdMac = Object.fromEntries(macPresets.map((p) => [p.id, p]));
    assert.deepEqual(byIdMac.copy.modifiers, ['meta']);
    assert.equal(byIdMac.copy.key, 'c');
    assert.equal(byIdMac.copy.shortcutHint, 'Cmd+C');
    assert.deepEqual(byIdMac.paste.modifiers, ['meta']);
    assert.equal(byIdMac.paste.key, 'v');
    assert.deepEqual(byIdMac.undo.modifiers, ['meta']);
    assert.equal(byIdMac.undo.key, 'z');
    assert.deepEqual(byIdMac.redo.modifiers, ['meta', 'shift']);
    assert.equal(byIdMac.redo.key, 'z');
    assert.equal(byIdMac.redo.shortcutHint, 'Cmd+Shift+Z');
    assert.deepEqual(byIdMac.select_all.modifiers, ['meta']);
    assert.equal(byIdMac.select_all.key, 'a');
    assert.deepEqual(byIdMac.save.modifiers, ['meta']);
    assert.equal(byIdMac.save.key, 's');
    assert.deepEqual(byIdMac.switch_app.modifiers, ['meta']);
    assert.equal(byIdMac.switch_app.key, 'tab');
    assert.equal(byIdMac.switch_app.shortcutHint, 'Cmd+Tab');

    for (const platform of ['win32', 'linux', undefined]) {
      const presets = getKeyboardShortcutPresets(platform);
      const byId = Object.fromEntries(presets.map((p) => [p.id, p]));
      assert.deepEqual(byId.copy.modifiers, ['ctrl']);
      assert.equal(byId.copy.key, 'c');
      assert.equal(byId.copy.shortcutHint, 'Ctrl+C');
      assert.deepEqual(byId.paste.modifiers, ['ctrl']);
      assert.equal(byId.paste.key, 'v');
      assert.deepEqual(byId.undo.modifiers, ['ctrl']);
      assert.equal(byId.undo.key, 'z');
      assert.deepEqual(byId.redo.modifiers, ['ctrl']);
      assert.equal(byId.redo.key, 'y');
      assert.equal(byId.redo.shortcutHint, 'Ctrl+Y');
      assert.deepEqual(byId.select_all.modifiers, ['ctrl']);
      assert.equal(byId.select_all.key, 'a');
      assert.deepEqual(byId.save.modifiers, ['ctrl']);
      assert.equal(byId.save.key, 's');
      assert.deepEqual(byId.switch_app.modifiers, ['alt']);
      assert.equal(byId.switch_app.key, 'tab');
      assert.equal(byId.switch_app.shortcutHint, 'Alt+Tab');
    }
  });

  it('builds plain text payloads without modifiers and special key payloads with active modifiers', () => {
    const textPayloads = buildKeyboardTextPayloads('hello world');
    assert.deepEqual(textPayloads, [
      { type: 'input_keyboard', text: 'hello world' },
    ]);
    assert.equal('modifiers' in textPayloads[0], false);

    let mods = toggleKeyboardModifier([], 'meta');
    assert.deepEqual(mods, ['meta']);
    mods = toggleKeyboardModifier(mods, 'shift');
    assert.deepEqual(mods, ['meta', 'shift']);
    assert.deepEqual(buildSpecialKeyPayload('tab', mods), {
      type: 'input_keyboard',
      key: 'tab',
      modifiers: ['meta', 'shift'],
    });
    mods = toggleKeyboardModifier(mods, 'meta');
    assert.deepEqual(mods, ['shift']);
    assert.deepEqual(buildSpecialKeyPayload('escape', []), {
      type: 'input_keyboard',
      key: 'escape',
    });
  });

  it('matches conflict-free revoke shortcuts and rejects Ctrl+Shift+Escape', () => {
    assert.equal(getRemoteInputRevokeShortcutLabel(false), 'Ctrl+Alt+Shift+R');
    assert.equal(getRemoteInputRevokeShortcutLabel(true), 'Cmd+Option+Shift+R');

    // Windows / Linux: Ctrl+Alt+Shift+R matches
    assert.equal(
      isRemoteInputRevokeShortcut(
        {
          key: 'R',
          code: 'KeyR',
          ctrlKey: true,
          metaKey: false,
          altKey: true,
          shiftKey: true,
        },
        false
      ),
      true
    );

    // macOS: Cmd+Option+Shift+R matches even when Option remaps e.key to '‰'
    assert.equal(
      isRemoteInputRevokeShortcut(
        {
          key: '‰',
          code: 'KeyR',
          ctrlKey: false,
          metaKey: true,
          altKey: true,
          shiftKey: true,
        },
        true
      ),
      true
    );

    // Old Ctrl+Shift+Escape must never match
    assert.equal(
      isRemoteInputRevokeShortcut(
        {
          key: 'Escape',
          code: 'Escape',
          ctrlKey: true,
          metaKey: false,
          altKey: false,
          shiftKey: true,
        },
        false
      ),
      false
    );

    // Missing Alt/Option modifier must not match
    assert.equal(
      isRemoteInputRevokeShortcut(
        {
          key: 'R',
          code: 'KeyR',
          ctrlKey: true,
          metaKey: false,
          altKey: false,
          shiftKey: true,
        },
        false
      ),
      false
    );
  });
});
