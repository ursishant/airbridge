import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  CUSTOM_COMMAND_DEFAULT_TIMEOUT_MS,
  CUSTOM_COMMAND_MAX_TIMEOUT_MS,
  CUSTOM_COMMAND_MIN_TIMEOUT_MS,
  DEFAULT_REMOTE_HOST_COMMAND_PRESETS,
  clampCustomCommandTimeoutMs,
  createCustomHostCommand,
  deleteCustomHostCommand,
  formatCustomCommandArgs,
  formatCustomCommandDuration,
  formatCustomCommandPreview,
  getEnabledSupportedPresets,
  getSampleCustomCommandTemplates,
  isPresetEnabled,
  normalizeRemoteHostCommandPresets,
  normalizeRemoteHostCustomCommands,
  normalizeSupportedHostCommandPresets,
  parseCustomCommandArgs,
  runCustomHostCommand,
  stopCustomHostCommand,
  triggerRemoteHostCommandPreset,
  updateCustomHostCommand,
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

  it('normalizes custom commands, clamps timeouts, and preserves peer-sanitized entries', () => {
    assert.equal(clampCustomCommandTimeoutMs(undefined), CUSTOM_COMMAND_DEFAULT_TIMEOUT_MS);
    assert.equal(clampCustomCommandTimeoutMs(100), CUSTOM_COMMAND_MIN_TIMEOUT_MS);
    assert.equal(clampCustomCommandTimeoutMs(999_999), CUSTOM_COMMAND_MAX_TIMEOUT_MS);

    const normalized = normalizeRemoteHostCustomCommands([
      {
        id: 'cmd-1',
        name: '  Uptime  ',
        executable: ' /usr/bin/uptime ',
        args: ['-p', 42],
        enabled: true,
        requireConfirm: false,
        timeoutMs: 15_000,
      },
      {
        id: 'cmd-1',
        name: 'Duplicate ID ignored',
      },
      {
        id: 'cmd-peer',
        name: 'Peer Visible Only',
        enabled: true,
      },
      { id: '', name: 'Missing ID' },
    ]);

    assert.equal(normalized.length, 2);
    assert.deepEqual(normalized[0], {
      id: 'cmd-1',
      name: 'Uptime',
      executable: '/usr/bin/uptime',
      args: ['-p'],
      enabled: true,
      requireConfirm: false,
      timeoutMs: 15_000,
    });
    assert.deepEqual(normalized[1], {
      id: 'cmd-peer',
      name: 'Peer Visible Only',
      enabled: true,
      requireConfirm: true,
    });
  });

  it('parses and formats argv strings without shell interpretation', () => {
    assert.deepEqual(parseCustomCommandArgs('--user restart pipewire'), [
      '--user',
      'restart',
      'pipewire',
    ]);
    assert.deepEqual(parseCustomCommandArgs('-m "hello world" \'$HOME;whoami\''), [
      '-m',
      'hello world',
      '$HOME;whoami',
    ]);
    assert.equal(
      formatCustomCommandArgs(['-m', 'hello world', '--flag']),
      '-m "hello world" --flag'
    );
    assert.equal(
      formatCustomCommandPreview({
        executable: '/usr/bin/rsync',
        args: ['-av', '/My Notes', '/Backup'],
      }),
      '/usr/bin/rsync -av "/My Notes" /Backup'
    );
    assert.equal(formatCustomCommandDuration(240), '240ms');
    assert.equal(formatCustomCommandDuration(1420), '1.4s');
  });

  it('returns OS-specific sample templates for macOS, Windows, and Linux', () => {
    assert.ok(getSampleCustomCommandTemplates('darwin').some((t) => t.executable.includes('caffeinate')));
    assert.ok(getSampleCustomCommandTemplates('win32').some((t) => t.executable.includes('hostname.exe')));
    assert.ok(getSampleCustomCommandTemplates('linux').some((t) => t.executable.includes('systemctl')));
  });

  it('calls custom command CRUD, run, and stop endpoints with expected methods and URLs', async () => {
    const calls: Array<{ url: string; method?: string; body?: string }> = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(url),
        method: init?.method,
        body: typeof init?.body === 'string' ? init.body : undefined,
      });
      return new Response(
        JSON.stringify({
          success: true,
          id: 'cmd-1',
          name: 'Uptime',
          exitCode: 0,
          stdout: 'up 2h',
          stderr: '',
          timedOut: false,
          cancelled: false,
          truncated: false,
          durationMs: 12,
          executedAt: 1000,
          commands: [],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch;

    const opts = {
      fallbackError: 'Failed',
      forbiddenError: 'Forbidden',
      networkError: 'Network error',
      unavailableError: 'Unavailable',
      headers: { 'Content-Type': 'application/json' },
      fetchImpl,
    };

    const created = await createCustomHostCommand(
      {
        name: 'Uptime',
        executable: '/usr/bin/uptime',
        args: ['-p'],
        enabled: true,
        requireConfirm: false,
        timeoutMs: 5_000,
      },
      opts
    );
    assert.equal(created.ok, true);

    const updated = await updateCustomHostCommand('cmd-1', { enabled: false }, opts);
    assert.equal(updated.ok, true);

    const run = await runCustomHostCommand('cmd-1', opts);
    assert.equal(run.ok, true);
    assert.equal(run.data?.stdout, 'up 2h');

    const stopped = await stopCustomHostCommand('cmd-1', opts);
    assert.equal(stopped.ok, true);

    const deleted = await deleteCustomHostCommand('cmd-1', opts);
    assert.equal(deleted.ok, true);

    assert.deepEqual(
      calls.map((c) => `${c.method} ${new URL(c.url).pathname}`),
      [
        'POST /api/remote-commands/custom',
        'PUT /api/remote-commands/custom/cmd-1',
        'POST /api/remote-commands/custom/cmd-1/run',
        'POST /api/remote-commands/custom/cmd-1/stop',
        'DELETE /api/remote-commands/custom/cmd-1',
      ]
    );
  });
});
