import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { loadLocaleCatalog } from '../src/i18n/locale.ts';
import {
  HOST_MEDIA_ACTIONS,
  getHostMediaActionLabelKey,
  getHostMediaControlAvailability,
  handleHostMediaActionResult,
  isValidHostMediaAction,
  normalizeHostMediaAction,
} from '../src/utils/remoteMediaControl.ts';

describe('remoteMediaControl utilities', () => {
  before(async () => {
    await loadLocaleCatalog('en');
  });

  it('validates and normalizes only the 6 allowlisted actions', () => {
    assert.deepEqual([...HOST_MEDIA_ACTIONS], [
      'play_pause',
      'next',
      'previous',
      'volume_up',
      'volume_down',
      'volume_mute',
    ]);

    for (const action of HOST_MEDIA_ACTIONS) {
      assert.equal(isValidHostMediaAction(action), true);
      assert.equal(normalizeHostMediaAction(`  ${action.toUpperCase()}  `), action);
      assert.ok(getHostMediaActionLabelKey(action).startsWith('tools.mediaAction'));
    }

    for (const invalid of ['', '   ', 'play', 'mute', 'volume_up; ls', null, undefined, 123]) {
      assert.equal(isValidHostMediaAction(invalid), false);
      assert.equal(normalizeHostMediaAction(invalid), null);
    }
  });

  it('gates availability on capability, connection status, and host opt-in setting', () => {
    assert.deepEqual(
      getHostMediaControlAvailability({
        isConnected: true,
        allowRemoteMediaControl: true,
        capabilities: { remoteMediaControl: false },
      }),
      { enabled: false, disabledReason: 'unsupported' }
    );

    assert.deepEqual(
      getHostMediaControlAvailability({
        isConnected: false,
        allowRemoteMediaControl: true,
        capabilities: { remoteMediaControl: true },
      }),
      { enabled: false, disabledReason: 'offline' }
    );

    assert.deepEqual(
      getHostMediaControlAvailability({
        isConnected: true,
        allowRemoteMediaControl: false,
        capabilities: { remoteMediaControl: true },
      }),
      { enabled: false, disabledReason: 'disabled_by_host' }
    );

    assert.deepEqual(
      getHostMediaControlAvailability({
        isConnected: true,
        allowRemoteMediaControl: undefined,
        capabilities: undefined,
      }),
      { enabled: false, disabledReason: 'disabled_by_host' }
    );

    assert.deepEqual(
      getHostMediaControlAvailability({
        isConnected: true,
        allowRemoteMediaControl: true,
        capabilities: { remoteMediaControl: true },
      }),
      { enabled: true, disabledReason: null }
    );
  });

  it('emits localized confirmation and error toasts for host_media_action_result', () => {
    const toasts: Array<{ msg: string; type?: string }> = [];
    const showToast = (msg: string, type?: string) => {
      toasts.push({ msg, type });
    };
    const hostInfo = { platform: 'darwin', isMac: true };

    handleHostMediaActionResult(
      { ok: true, action: 'play_pause' },
      hostInfo,
      'en',
      showToast
    );
    assert.equal(toasts.length, 1);
    assert.equal(toasts[0].type, 'success');
    assert.match(toasts[0].msg, /Play \/ Pause/);
    assert.match(toasts[0].msg, /Mac/);

    const errorCases = [
      { reason: 'forbidden', pattern: /disabled by the room host/i },
      { reason: 'rate_limited', pattern: /Too many media control requests/i },
      { reason: 'invalid_action', pattern: /Unsupported media control action/i },
      { reason: 'unsupported_platform', pattern: /not supported on this host/i },
      { reason: 'command_failed', pattern: /failed to execute/i },
      { reason: 'unknown_reason', pattern: /failed to execute/i },
    ];

    for (const tc of errorCases) {
      toasts.length = 0;
      handleHostMediaActionResult(
        { ok: false, action: 'volume_up', reason: tc.reason },
        hostInfo,
        'en',
        showToast
      );
      assert.equal(toasts.length, 1);
      assert.equal(toasts[0].type, 'error');
      assert.match(toasts[0].msg, tc.pattern);
    }
  });
});
