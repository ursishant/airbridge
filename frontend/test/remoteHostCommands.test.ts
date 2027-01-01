import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  DEFAULT_REMOTE_HOST_COMMAND_PRESETS,
  getEnabledSupportedPresets,
  isPresetEnabled,
  normalizeCustomHostCommands,
  normalizeRemoteHostCommandPresets,
  normalizeSupportedHostCommandPresets,
  reloadCustomHostCommands,
  triggerCustomHostCommand,
  triggerRemoteHostCommandPreset,
} from '../src/utils/remoteHostCommands.ts';

describe('remoteHostCommands helpers', () => {
  const originalWindow = globalThis.window;

  beforeEach(() => {
    (
      globalThis as unknown as {
        window: { location: { protocol: string; origin: string } };
      }
    ).window = {
      location: { protocol: 'http:', origin: 'http://localhost:5050' },
    };
  });

  afterEach(() => {
    if (originalWindow === undefined) {
      delete (globalThis as unknown as { window?: unknown }).window;
    } else {
      globalThis.window = originalWindow;
    }
  });
  it('defaults all preset flags to false when omitted or invalid', () => {
    assert.deepEqual(
      normalizeRemoteHostCommandPresets(undefined),
      DEFAULT_REMOTE_HOST_COMMAND_PRESETS
    );
    assert.deepEqual(normalizeRemoteHostCommandPresets(null), {
      lock: false,
      sleep: false,
      displayOff: false,
    });
    assert.deepEqual(normalizeRemoteHostCommandPresets({ lock: true }), {
      lock: true,
      sleep: false,
      displayOff: false,
    });
  });

  it('filters supported presets to known allowlisted identifiers without duplicates', () => {
    assert.deepEqual(
      normalizeSupportedHostCommandPresets([
        'lock',
        'sleep',
        'lock',
        'shutdown',
        123,
        'display_off',
      ]),
      ['lock', 'sleep', 'display_off']
    );
    assert.deepEqual(normalizeSupportedHostCommandPresets(null), []);
  });

  it('computes visible peer presets as the intersection of enabled and host-supported presets', () => {
    const flags = { lock: true, sleep: true, displayOff: true };
    assert.equal(isPresetEnabled(flags, 'lock'), true);
    assert.equal(isPresetEnabled(flags, 'sleep'), true);
    assert.equal(isPresetEnabled(flags, 'display_off'), true);

    assert.deepEqual(getEnabledSupportedPresets(flags, ['lock', 'sleep']), [
      'lock',
      'sleep',
    ]);
    assert.deepEqual(
      getEnabledSupportedPresets(
        { lock: false, sleep: true, displayOff: false },
        ['lock', 'sleep', 'display_off']
      ),
      ['sleep']
    );
    assert.deepEqual(
      getEnabledSupportedPresets(
        { lock: true, sleep: false, displayOff: false },
        ['sleep']
      ),
      []
    );
  });

  it('posts preset execution requests and surfaces permission/cooldown/network errors', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const okRes = await triggerRemoteHostCommandPreset('lock', {
      fallbackError: 'Failed',
      forbiddenError: 'Forbidden',
      networkError: 'Network error',
      unavailableError: 'Unavailable',
      headers: { 'Content-Type': 'application/json' },
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(url), init });
        return new Response(
          JSON.stringify({ success: true, preset: 'lock', executedAt: 12345 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }) as typeof fetch,
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.data?.preset, 'lock');
    assert.equal(calls.length, 1);
    assert.ok(calls[0].url.endsWith('/api/remote-commands/preset'));
    assert.equal(calls[0].init?.method, 'POST');
    assert.equal(calls[0].init?.body, JSON.stringify({ preset: 'lock' }));

    const deniedRes = await triggerRemoteHostCommandPreset('sleep', {
      fallbackError: 'Failed',
      forbiddenError: 'Forbidden',
      networkError: 'Network error',
      unavailableError: 'Unavailable',
      headers: { 'Content-Type': 'application/json' },
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            code: 'PRESET_DISABLED',
            error: 'This remote host command preset is not enabled by the host.',
          }),
          { status: 403, headers: { 'Content-Type': 'application/json' } }
        )) as typeof fetch,
    });
    assert.equal(deniedRes.ok, false);
    assert.equal(deniedRes.status, 403);
    assert.equal(
      deniedRes.error,
      'This remote host command preset is not enabled by the host.'
    );
  });

  it('normalizes custom host commands and strips duplicates/invalid entries', () => {
    assert.deepEqual(normalizeCustomHostCommands(null), []);
    assert.deepEqual(
      normalizeCustomHostCommands([
        { id: 'dev', name: 'Start Dev Server', confirm: true, executable: '/secret' },
        { id: 'dev', name: 'Duplicate', confirm: false },
        { id: 'ping', name: 'Quick Ping', confirm: false },
        { id: '', name: 'Missing ID' },
        { id: 'no_name', name: '   ' },
        'invalid',
      ]),
      [
        { id: 'dev', name: 'Start Dev Server', confirm: true },
        { id: 'ping', name: 'Quick Ping', confirm: false },
      ]
    );
  });

  it('posts custom command run and reload requests with expected URLs and exitCode payloads', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const runRes = await triggerCustomHostCommand('backup_notes', {
      fallbackError: 'Failed',
      forbiddenError: 'Forbidden',
      networkError: 'Network error',
      unavailableError: 'Unavailable',
      headers: { 'Content-Type': 'application/json' },
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(url), init });
        return new Response(
          JSON.stringify({
            success: true,
            commandId: 'backup_notes',
            exitCode: 0,
            executedAt: 99999,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }) as typeof fetch,
    });
    assert.equal(runRes.ok, true);
    assert.equal(runRes.data?.exitCode, 0);
    assert.equal(runRes.data?.commandId, 'backup_notes');
    assert.ok(calls[0].url.endsWith('/api/remote-commands/custom/backup_notes/run'));

    const reloadRes = await reloadCustomHostCommands({
      fallbackError: 'Reload failed',
      forbiddenError: 'Forbidden',
      networkError: 'Network error',
      unavailableError: 'Unavailable',
      headers: { 'Content-Type': 'application/json' },
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(url), init });
        return new Response(
          JSON.stringify({
            success: true,
            commands: [{ id: 'backup_notes', name: 'Backup Notes', confirm: true }],
            reloadedAt: 100000,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }) as typeof fetch,
    });
    assert.equal(reloadRes.ok, true);
    assert.equal(reloadRes.data?.commands?.length, 1);
    assert.ok(calls[1].url.endsWith('/api/remote-commands/custom/reload'));
  });
});
