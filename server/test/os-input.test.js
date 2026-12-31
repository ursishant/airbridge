'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  probeOsInputCapabilities,
  normalizePresenterAction,
  normalizeRemoteKey,
  buildKeyCommand,
  createOsInputController,
} = require('../lib/osInput');

describe('osInput startup capability probe and allowlist validation', () => {
  it('probes platform binaries across darwin, linux, win32, and unknown platforms', () => {
    const macCaps = probeOsInputCapabilities({
      platform: 'darwin',
      whichSync: (bin) => (bin === 'osascript' ? '/usr/bin/osascript' : null),
    });
    assert.deepEqual(macCaps, {
      presenter: true,
      keyboard: true,
      platform: 'darwin',
      tool: 'osascript',
    });

    const linuxXdo = probeOsInputCapabilities({
      platform: 'linux',
      whichSync: (bin) => (bin === 'xdotool' ? '/usr/bin/xdotool' : null),
    });
    assert.deepEqual(linuxXdo, {
      presenter: true,
      keyboard: true,
      platform: 'linux',
      tool: 'xdotool',
    });

    const linuxYdo = probeOsInputCapabilities({
      platform: 'linux',
      whichSync: (bin) => (bin === 'ydotool' ? '/usr/bin/ydotool' : null),
    });
    assert.deepEqual(linuxYdo, {
      presenter: true,
      keyboard: true,
      platform: 'linux',
      tool: 'ydotool',
    });

    const linuxNone = probeOsInputCapabilities({
      platform: 'linux',
      whichSync: () => null,
    });
    assert.deepEqual(linuxNone, {
      presenter: false,
      keyboard: false,
      platform: 'linux',
      tool: null,
    });

    const winCaps = probeOsInputCapabilities({
      platform: 'win32',
      whichSync: (bin) =>
        bin === 'powershell.exe' ? 'C:\\Windows\\powershell.exe' : null,
    });
    assert.deepEqual(winCaps, {
      presenter: true,
      keyboard: true,
      platform: 'win32',
      tool: 'powershell.exe',
    });

    const unknownCaps = probeOsInputCapabilities({
      platform: 'freebsd',
      whichSync: () => '/usr/bin/any',
    });
    assert.deepEqual(unknownCaps, {
      presenter: false,
      keyboard: false,
      platform: 'freebsd',
      tool: null,
    });
  });

  it('validates allowlisted presenter actions and discrete keys strictly', () => {
    assert.equal(normalizePresenterAction(' next_slide '), 'next_slide');
    assert.equal(normalizePresenterAction('PREV_SLIDE'), 'prev_slide');
    assert.equal(
      normalizePresenterAction('start_presentation'),
      'start_presentation',
    );
    assert.equal(
      normalizePresenterAction('exit_presentation'),
      'exit_presentation',
    );
    assert.equal(normalizePresenterAction('blank_screen'), 'blank_screen');
    assert.equal(normalizePresenterAction('rm -rf /'), null);
    assert.equal(normalizePresenterAction(''), null);
    assert.equal(normalizePresenterAction(null), null);

    assert.equal(normalizeRemoteKey(' ESCAPE '), 'escape');
    assert.equal(normalizeRemoteKey('space'), 'space');
    assert.equal(normalizeRemoteKey('enter'), 'enter');
    assert.equal(normalizeRemoteKey('tab'), 'tab');
    assert.equal(normalizeRemoteKey('backspace'), 'backspace');
    assert.equal(normalizeRemoteKey('up'), 'up');
    assert.equal(normalizeRemoteKey('down'), 'down');
    assert.equal(normalizeRemoteKey('left'), 'left');
    assert.equal(normalizeRemoteKey('right'), 'right');
    assert.equal(normalizeRemoteKey('ctrl+alt+del'), null);
    assert.equal(normalizeRemoteKey('a; echo pwned'), null);
  });

  it('builds non-shell OS commands for macOS, Windows, and Linux', () => {
    const macSpec = buildKeyCommand('right', {
      platform: 'darwin',
      tool: 'osascript',
    });
    assert.deepEqual(macSpec, {
      file: 'osascript',
      args: ['-e', 'tell application "System Events" to key code 124'],
    });

    const winSpec = buildKeyCommand('f5', {
      platform: 'win32',
      tool: 'powershell.exe',
    });
    assert.equal(winSpec.file, 'powershell.exe');
    assert.equal(winSpec.args[0], '-NoProfile');
    assert.equal(winSpec.args[1], '-NonInteractive');
    assert.equal(winSpec.args[2], '-Command');
    assert.ok(winSpec.args[3].includes("SendWait('{F5}')"));

    const xdoSpec = buildKeyCommand('escape', {
      platform: 'linux',
      tool: 'xdotool',
    });
    assert.deepEqual(xdoSpec, {
      file: 'xdotool',
      args: ['key', '--clearmodifiers', 'Escape'],
    });

    const ydoSpec = buildKeyCommand('space', {
      platform: 'linux',
      tool: 'ydotool',
    });
    assert.deepEqual(ydoSpec, {
      file: 'ydotool',
      args: ['key', '57:1', '57:0'],
    });
  });

  it('rejects invalid arguments and unavailable capabilities without spawning OS processes', async () => {
    const calls = [];
    const ctrl = createOsInputController({
      platform: 'linux',
      whichSync: () => null,
      execFileAsync: async (file, args) => {
        calls.push({ file, args });
        return '';
      },
    });

    const badAction = await ctrl.executePresenterCommand('unknown_cmd');
    assert.equal(badAction.ok, false);
    assert.equal(badAction.code, 'INVALID_ARGUMENT');
    assert.equal(calls.length, 0);

    const badKey = await ctrl.executeKeyAction('super_key');
    assert.equal(badKey.ok, false);
    assert.equal(badKey.code, 'INVALID_ARGUMENT');
    assert.equal(calls.length, 0);

    const unavailable = await ctrl.executePresenterCommand('next_slide');
    assert.equal(unavailable.ok, false);
    assert.equal(unavailable.code, 'CAPABILITY_UNAVAILABLE');
    assert.equal(calls.length, 0);
  });

  it('detects macOS Accessibility permission denial and returns actionable error', async () => {
    const ctrl = createOsInputController({
      platform: 'darwin',
      whichSync: (bin) => (bin === 'osascript' ? '/usr/bin/osascript' : null),
      execFileAsync: async () => {
        const err = new Error('Command failed');
        err.stderr =
          'execution error: System Events got an error: osascript is not allowed assistive access. (-1719)';
        throw err;
      },
    });

    const res = await ctrl.executePresenterCommand('next_slide');
    assert.equal(res.ok, false);
    assert.equal(res.code, 'PERMISSION_DENIED');
    assert.equal(res.reason, 'accessibility_permission_required');
  });
});
