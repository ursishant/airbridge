'use strict';

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  VALID_HOST_COMMAND_PRESETS,
  normalizeHostCommandPreset,
  normalizeRemoteHostCommandPresets,
  resolveCommandSpecForPreset,
  probeRemoteHostCommandCapabilities,
  createRemoteHostCommandExecutor,
} = require('../lib/osHostCommands');
const { StateStore } = require('../lib/stateStore');
const { createServerInfoBuilder } = require('../routes/info');
const { createOfficeRouter } = require('../routes/office');
const { createRemoteCommandsRouter } = require('../routes/remoteCommands');
const { BOOT_HOST_SECRET } = require('../middleware/auth');
const {
  clearSecurityEvents,
  getSecurityEvents,
} = require('../security/auditLog');

function startTestServer(app) {
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(resolve));
}

describe('osHostCommands', () => {
  it('normalizes only fixed allowlisted preset identifiers', () => {
    assert.equal(normalizeHostCommandPreset('lock'), 'lock');
    assert.equal(normalizeHostCommandPreset(' SLEEP '), 'sleep');
    assert.equal(normalizeHostCommandPreset('display_off'), 'display_off');
    assert.equal(normalizeHostCommandPreset('shutdown'), null);
    assert.equal(normalizeHostCommandPreset('lock; rm -rf /'), null);
    assert.equal(normalizeHostCommandPreset(''), null);
    assert.equal(normalizeHostCommandPreset(null), null);
    assert.equal(normalizeHostCommandPreset(123), null);
    assert.deepEqual(VALID_HOST_COMMAND_PRESETS, [
      'lock',
      'sleep',
      'display_off',
    ]);
  });

  it('defaults all remoteHostCommandPresets flags to false', () => {
    assert.deepEqual(normalizeRemoteHostCommandPresets(undefined), {
      lock: false,
      sleep: false,
      displayOff: false,
    });
    assert.deepEqual(normalizeRemoteHostCommandPresets({ lock: true }), {
      lock: true,
      sleep: false,
      displayOff: false,
    });
    assert.deepEqual(
      normalizeRemoteHostCommandPresets(
        { sleep: true },
        { lock: true, sleep: false, displayOff: true },
      ),
      { lock: true, sleep: true, displayOff: true },
    );
  });

  it('resolves hardcoded OS-native binaries for macOS, Windows, and Linux without shells', () => {
    const fakeWhich = (available) => (bin) =>
      available.includes(bin) ? `/bin/${bin}` : null;

    // macOS
    const macCaps = probeRemoteHostCommandCapabilities({
      platform: 'darwin',
      whichSync: fakeWhich(['osascript', 'pmset']),
    });
    assert.deepEqual(macCaps.supportedPresets, [
      'lock',
      'sleep',
      'display_off',
    ]);
    assert.deepEqual(
      resolveCommandSpecForPreset('sleep', {
        platform: 'darwin',
        whichSync: fakeWhich(['pmset']),
      }),
      { file: '/bin/pmset', args: ['sleepnow'] },
    );
    assert.deepEqual(
      resolveCommandSpecForPreset('display_off', {
        platform: 'darwin',
        whichSync: fakeWhich(['pmset']),
      }),
      { file: '/bin/pmset', args: ['displaysleepnow'] },
    );

    // Windows
    const winCaps = probeRemoteHostCommandCapabilities({
      platform: 'win32',
      whichSync: fakeWhich(['rundll32.exe', 'powershell.exe']),
    });
    assert.deepEqual(winCaps.supportedPresets, [
      'lock',
      'sleep',
      'display_off',
    ]);
    assert.deepEqual(
      resolveCommandSpecForPreset('lock', {
        platform: 'win32',
        whichSync: fakeWhich(['rundll32.exe']),
      }),
      { file: '/bin/rundll32.exe', args: ['user32.dll,LockWorkStation'] },
    );

    // Linux partial support
    const linuxCaps = probeRemoteHostCommandCapabilities({
      platform: 'linux',
      whichSync: fakeWhich(['loginctl', 'systemctl']),
    });
    assert.deepEqual(linuxCaps.supportedPresets, ['lock', 'sleep']);
    assert.equal(
      resolveCommandSpecForPreset('display_off', {
        platform: 'linux',
        whichSync: fakeWhich(['loginctl', 'systemctl']),
      }),
      null,
    );
  });

  it('invokes execFile with shell: false and hardcoded args', async () => {
    const calls = [];
    const executor = createRemoteHostCommandExecutor({
      platform: 'darwin',
      whichSync: (bin) => (bin === 'pmset' ? '/usr/bin/pmset' : null),
      execFileImpl: (file, args, opts, cb) => {
        calls.push({ file, args, opts });
        cb(null, '', '');
      },
    });

    const result = await executor.executePreset('sleep');
    assert.equal(result.preset, 'sleep');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].file, '/usr/bin/pmset');
    assert.deepEqual(calls[0].args, ['sleepnow']);
    assert.equal(calls[0].opts.shell, false);
  });
});

describe('remote host commands stateStore & serverInfo', () => {
  it('defaults allowRemoteHostCommands and all presets to false on fresh and upgraded state', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-hostcmd-'));
    try {
      // Simulate legacy .airbridge_state.json without remoteHostCommands fields
      fs.writeFileSync(
        path.join(tmpDir, '.airbridge_state.json'),
        JSON.stringify({
          roomSettings: {
            roomName: 'Legacy Room',
            allowRemoteMediaControl: true,
          },
        }),
      );
      const store = new StateStore({ appDataDir: tmpDir });
      assert.equal(
        store.getState().roomSettings.allowRemoteHostCommands,
        false,
      );
      assert.deepEqual(store.getState().roomSettings.remoteHostCommandPresets, {
        lock: false,
        sleep: false,
        displayOff: false,
      });

      // Persist updated flags and verify reload
      store.getState().roomSettings.allowRemoteHostCommands = true;
      store.getState().roomSettings.remoteHostCommandPresets = {
        lock: true,
        sleep: false,
        displayOff: true,
      };
      await store.save();

      const reloaded = new StateStore({ appDataDir: tmpDir });
      assert.equal(
        reloaded.getState().roomSettings.allowRemoteHostCommands,
        true,
      );
      assert.deepEqual(
        reloaded.getState().roomSettings.remoteHostCommandPresets,
        {
          lock: true,
          sleep: false,
          displayOff: true,
        },
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('advertises remoteHostCommands and supported presets in serverInfo.capabilities', () => {
    const buildInfo = createServerInfoBuilder({
      getNetworkIps: () => ({ primaryIp: '192.168.1.10', allIps: [] }),
      PORT: 5050,
      getSanitizedHostname: () => 'TestHost',
      isWindows: false,
      isMac: true,
      isLinux: false,
      getSanitizedDownloadsDir: () => '~/Downloads',
      getUniqueDevices: () => [],
      getHostClipboardStatus: () => ({ available: false }),
      getRemoteHostCommandCapabilities: () => ({
        platform: 'darwin',
        supportedPresets: ['lock', 'sleep', 'display_off'],
      }),
    });

    const info = buildInfo({ req: null, state: {} });
    assert.equal(info.capabilities.remoteHostCommands, true);
    assert.deepEqual(info.capabilities.remoteHostCommandPresets, [
      'lock',
      'sleep',
      'display_off',
    ]);
    assert.equal(info.roomSettings.allowRemoteHostCommands, false);
    assert.deepEqual(info.roomSettings.remoteHostCommandPresets, {
      lock: false,
      sleep: false,
      displayOff: false,
    });
  });
});

describe('POST /api/remote-commands/preset and host-only room-settings', () => {
  beforeEach(() => {
    clearSecurityEvents();
  });

  it('enforces fail-closed authorization, cooldown, rate limit, audit logging, and preset dispatch', async () => {
    const state = {
      roomSettings: {
        roomName: 'Test Room',
        maxParticipants: 0,
        allowUploads: true,
        allowChat: true,
        allowClipboard: true,
        collisionPolicy: 'auto_suffix',
        requireReceiveReview: false,
        allowRemoteMediaControl: false,
        allowRemoteHostCommands: false,
        remoteHostCommandPresets: {
          lock: false,
          sleep: false,
          displayOff: false,
        },
      },
      officeSecurity: { enabled: false, pin: '1234', requireApproval: false },
      approvedDevices: [],
      pendingApprovalRequests: [],
    };
    const stateStore = {
      getState: () => state,
      save: async () => {},
    };
    const broadcasts = [];
    const executed = [];
    let currentTime = 1_000_000;

    const fakeExecutor = {
      getSupportedPresets: () => ['lock', 'sleep'],
      executePreset: async (preset) => {
        executed.push(preset);
        return { preset, executedAt: currentTime };
      },
    };

    const app = express();
    app.use(express.json());
    app.use(
      '/api/office',
      createOfficeRouter({
        stateStore,
        broadcast: (msg) => broadcasts.push(msg),
        getUniqueDevices: () => [],
      }),
    );
    app.use(
      '/api/remote-commands',
      createRemoteCommandsRouter({
        stateStore,
        executor: fakeExecutor,
        cooldownMs: 5000,
        rateLimitWindowMs: 60000,
        rateLimitMaxRequests: 3,
        now: () => currentTime,
      }),
    );

    const { server, baseUrl } = await startTestServer(app);
    try {
      // 1. Unverified request to update allowRemoteHostCommands fails with 403
      const unverifiedRes = await fetch(`${baseUrl}/api/office/room-settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ allowRemoteHostCommands: true }),
      });
      assert.equal(unverifiedRes.status, 403);
      assert.equal(state.roomSettings.allowRemoteHostCommands, false);

      // 2. Preset request while allowRemoteHostCommands is false fails with 403 + audit log
      const disabledRes = await fetch(`${baseUrl}/api/remote-commands/preset`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ preset: 'lock' }),
      });
      assert.equal(disabledRes.status, 403);
      const disabledBody = await disabledRes.json();
      assert.equal(disabledBody.code, 'REMOTE_HOST_COMMANDS_DISABLED');
      assert.equal(executed.length, 0);

      // 3. Verified host enables remote host commands + lock preset (sleep stays false)
      const hostUpdateRes = await fetch(`${baseUrl}/api/office/room-settings`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({
          allowRemoteHostCommands: true,
          remoteHostCommandPresets: { lock: true, displayOff: true },
        }),
      });
      assert.equal(hostUpdateRes.status, 200);
      assert.equal(state.roomSettings.allowRemoteHostCommands, true);
      assert.deepEqual(state.roomSettings.remoteHostCommandPresets, {
        lock: true,
        sleep: false,
        displayOff: true,
      });
      assert.ok(
        broadcasts.some((b) => b.type === 'room_settings_updated'),
        'expected room_settings_updated broadcast',
      );

      // 4. Disabled individual preset (sleep) fails with 403
      const sleepDisabledRes = await fetch(
        `${baseUrl}/api/remote-commands/preset`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ preset: 'sleep' }),
        },
      );
      assert.equal(sleepDisabledRes.status, 403);
      assert.equal((await sleepDisabledRes.json()).code, 'PRESET_DISABLED');

      // 5. Invalid preset fails with 400
      const invalidRes = await fetch(`${baseUrl}/api/remote-commands/preset`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ preset: 'reboot' }),
      });
      assert.equal(invalidRes.status, 400);
      assert.equal((await invalidRes.json()).code, 'INVALID_PRESET');

      // 6. Enabled & supported preset (lock) succeeds with 200
      const lockRes = await fetch(`${baseUrl}/api/remote-commands/preset`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ preset: 'lock' }),
      });
      assert.equal(lockRes.status, 200);
      const lockBody = await lockRes.json();
      assert.equal(lockBody.success, true);
      assert.equal(lockBody.preset, 'lock');
      assert.deepEqual(executed, ['lock']);

      // 7. Immediate repeat within 5s cooldown fails with 429 PRESET_COOLDOWN
      currentTime += 1000;
      const cooldownRes = await fetch(`${baseUrl}/api/remote-commands/preset`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ preset: 'lock' }),
      });
      assert.equal(cooldownRes.status, 429);
      const cooldownBody = await cooldownRes.json();
      assert.equal(cooldownBody.code, 'PRESET_COOLDOWN');
      assert.ok(Number(cooldownRes.headers.get('retry-after')) >= 1);

      // 8. Enabled but unsupported OS preset (display_off) returns 501
      currentTime += 6000;
      const unsupportedRes = await fetch(
        `${baseUrl}/api/remote-commands/preset`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ preset: 'display_off' }),
        },
      );
      assert.equal(unsupportedRes.status, 501);
      assert.equal((await unsupportedRes.json()).code, 'PRESET_UNSUPPORTED');

      // 9. 4th request within 60s window hits per-client rate limit (429 RATE_LIMITED)
      currentTime += 6000;
      const rateLimitRes = await fetch(
        `${baseUrl}/api/remote-commands/preset`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ preset: 'lock' }),
        },
      );
      assert.equal(rateLimitRes.status, 429);
      assert.equal((await rateLimitRes.json()).code, 'RATE_LIMITED');

      // 10. Audit log recorded rejections, execution, and rate limits
      const events = getSecurityEvents(50);
      assert.ok(
        events.some((e) => e.type === 'remote_host_command_executed'),
        'expected remote_host_command_executed audit event',
      );
      assert.ok(
        events.some((e) => e.type === 'remote_host_command_rejected'),
        'expected remote_host_command_rejected audit event',
      );
      assert.ok(
        events.some((e) => e.type === 'remote_host_command_rate_limited'),
        'expected remote_host_command_rate_limited audit event',
      );
    } finally {
      await closeServer(server);
    }
  });
});

describe('custom host commands config loader, reload, and execution', () => {
  beforeEach(() => {
    clearSecurityEvents();
  });

  it('loads and validates custom-commands.json, skips malformed entries with warnings, enforces 32-command cap, and hides executable/args', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-customcmd-'));
    try {
      const warnings = [];
      const warn = (msg) => warnings.push(msg);

      // Missing file returns empty cleanly without warning
      const emptyExec = createRemoteHostCommandExecutor({
        appDataDir: tmpDir,
        warn,
      });
      assert.deepEqual(emptyExec.getCustomCommands(), []);
      assert.equal(warnings.length, 0);

      // Write file with valid + malformed entries + duplicate + >32 cap
      const configPath = path.join(tmpDir, 'custom-commands.json');
      const entries = [
        {
          id: 'dev_server',
          name: 'Start Dev Server',
          executable: '/usr/bin/env',
          args: ['node', 'dev.js'],
          confirm: true,
          timeoutMs: 15000,
        },
        {
          id: 'quick_ping',
          name: 'Quick Ping',
          executable: '/bin/true',
          args: [],
          confirm: false,
          timeoutMs: 99999, // clamped to 30000
        },
        // Malformed: relative executable path
        {
          id: 'bad_rel',
          name: 'Relative Exec',
          executable: './run.sh',
          args: [],
        },
        // Malformed: missing args array
        {
          id: 'bad_args',
          name: 'Missing Args',
          executable: '/bin/true',
        },
        // Malformed: duplicate id
        {
          id: 'dev_server',
          name: 'Duplicate',
          executable: '/bin/true',
          args: [],
        },
        // Malformed: invalid id chars
        {
          id: 'bad id; rm -rf /',
          name: 'Bad ID',
          executable: '/bin/true',
          args: [],
        },
      ];
      // Add 35 more valid entries to test 32-command cap
      for (let i = 0; i < 35; i += 1) {
        entries.push({
          id: `cmd_${i}`,
          name: `Command ${i}`,
          executable: '/bin/true',
          args: [],
        });
      }

      fs.writeFileSync(configPath, JSON.stringify({ commands: entries }));

      const loaded = emptyExec.reloadCustomCommands();
      assert.equal(loaded.length, 32);
      assert.ok(
        warnings.length >= 5,
        'expected warnings for malformed/capped entries',
      );

      // Verify public metadata never exposes executable, args, or timeoutMs
      assert.deepEqual(loaded[0], {
        id: 'dev_server',
        name: 'Start Dev Server',
        confirm: true,
      });
      assert.equal('executable' in loaded[0], false);
      assert.equal('args' in loaded[0], false);
      assert.equal('timeoutMs' in loaded[0], false);

      assert.deepEqual(loaded[1], {
        id: 'quick_ping',
        name: 'Quick Ping',
        confirm: false,
      });
      // Verify timeoutMs was clamped to 30000
      assert.equal(
        emptyExec.getCustomCommandById('quick_ping').timeoutMs,
        30000,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('exposes only read-only customHostCommands metadata in serverInfo', () => {
    const buildInfo = createServerInfoBuilder({
      getNetworkIps: () => ({ primaryIp: '192.168.1.10', allIps: [] }),
      PORT: 5050,
      getSanitizedHostname: () => 'TestHost',
      isWindows: false,
      isMac: true,
      isLinux: false,
      getSanitizedDownloadsDir: () => '~/Downloads',
      getUniqueDevices: () => [],
      getHostClipboardStatus: () => ({ available: false }),
      getCustomHostCommands: () => [
        {
          id: 'backup',
          name: 'Backup Notes',
          confirm: true,
          executable: '/secret/path/backup.sh',
          args: ['--token=secret'],
        },
      ],
    });

    const info = buildInfo({ req: null, state: {} });
    assert.deepEqual(info.customHostCommands, [
      { id: 'backup', name: 'Backup Notes', confirm: true },
    ]);
    assert.equal('executable' in info.customHostCommands[0], false);
    assert.equal('args' in info.customHostCommands[0], false);
  });

  it('enforces host-only reload, allowRemoteHostCommands, shell-free execution, exitCode reporting, cooldown, rate limit, and audit logging', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-customroute-'));
    const configPath = path.join(tmpDir, 'custom-commands.json');
    fs.writeFileSync(
      configPath,
      JSON.stringify([
        {
          id: 'ok_cmd',
          name: 'OK Command',
          executable: '/usr/bin/ok',
          args: ['--flag'],
          confirm: true,
          timeoutMs: 8000,
        },
        {
          id: 'fail_cmd',
          name: 'Fail Command',
          executable: '/usr/bin/fail',
          args: [],
          confirm: false,
        },
      ]),
    );

    const execCalls = [];
    const broadcasts = [];
    const executor = createRemoteHostCommandExecutor({
      appDataDir: tmpDir,
      execFileImpl: (file, args, opts, cb) => {
        execCalls.push({ file, args, opts });
        if (file === '/usr/bin/fail') {
          const err = new Error('exit 2');
          err.code = 2;
          err.killed = false;
          cb(err, 'secret stdout', 'secret stderr');
          return;
        }
        cb(null, 'stdout should not leak', 'stderr should not leak');
      },
    });

    const state = {
      roomSettings: {
        allowRemoteHostCommands: false,
        remoteHostCommandPresets: {
          lock: false,
          sleep: false,
          displayOff: false,
        },
      },
    };
    const stateStore = { getState: () => state };
    let currentTime = 1_700_000_000_000;

    const app = express();
    app.use(express.json());
    app.use(
      '/api/remote-commands',
      createRemoteCommandsRouter({
        stateStore,
        executor,
        broadcast: (msg) => broadcasts.push(msg),
        now: () => currentTime,
        cooldownMs: 5000,
        rateLimitWindowMs: 60000,
        rateLimitMaxRequests: 4,
      }),
    );

    const { server, baseUrl } = await startTestServer(app);
    try {
      // 1. Non-host reload is rejected with 403 HOST_ONLY
      const unauthReload = await fetch(
        `${baseUrl}/api/remote-commands/custom/reload`,
        { method: 'POST' },
      );
      assert.equal(unauthReload.status, 403);
      assert.equal((await unauthReload.json()).code, 'HOST_ONLY');

      // 2. Host reload succeeds, returns metadata without executable/args, and broadcasts
      const hostReload = await fetch(
        `${baseUrl}/api/remote-commands/custom/reload`,
        {
          method: 'POST',
          headers: { 'x-airbridge-host-token': BOOT_HOST_SECRET },
        },
      );
      assert.equal(hostReload.status, 200);
      const reloadBody = await hostReload.json();
      assert.equal(reloadBody.success, true);
      assert.equal(reloadBody.commands.length, 2);
      assert.equal('executable' in reloadBody.commands[0], false);
      assert.equal(broadcasts.length, 1);
      assert.equal(broadcasts[0].type, 'custom_host_commands_updated');

      // 3. Run blocked when allowRemoteHostCommands is false
      const disabledRun = await fetch(
        `${baseUrl}/api/remote-commands/custom/ok_cmd/run`,
        { method: 'POST' },
      );
      assert.equal(disabledRun.status, 403);
      assert.equal(
        (await disabledRun.json()).code,
        'REMOTE_HOST_COMMANDS_DISABLED',
      );

      // Enable remote host commands
      state.roomSettings.allowRemoteHostCommands = true;

      // 4. Unknown command returns 404
      const missingRun = await fetch(
        `${baseUrl}/api/remote-commands/custom/unknown_cmd/run`,
        { method: 'POST' },
      );
      assert.equal(missingRun.status, 404);
      assert.equal((await missingRun.json()).code, 'CUSTOM_COMMAND_NOT_FOUND');

      // 5. Valid command runs with shell:false and returns exitCode 0 without stdout/stderr
      const okRun = await fetch(
        `${baseUrl}/api/remote-commands/custom/ok_cmd/run`,
        { method: 'POST' },
      );
      assert.equal(okRun.status, 200);
      const okBody = await okRun.json();
      assert.equal(okBody.success, true);
      assert.equal(okBody.commandId, 'ok_cmd');
      assert.equal(okBody.exitCode, 0);
      assert.equal(typeof okBody.executedAt, 'number');
      assert.equal('stdout' in okBody, false);
      assert.equal('stderr' in okBody, false);
      assert.equal(execCalls[0].file, '/usr/bin/ok');
      assert.deepEqual(execCalls[0].args, ['--flag']);
      assert.equal(execCalls[0].opts.shell, false);
      assert.equal(execCalls[0].opts.timeout, 8000);

      // 6. Immediate repeat hits per-command cooldown (429 COMMAND_COOLDOWN)
      currentTime += 1000;
      const coolRun = await fetch(
        `${baseUrl}/api/remote-commands/custom/ok_cmd/run`,
        { method: 'POST' },
      );
      assert.equal(coolRun.status, 429);
      assert.equal((await coolRun.json()).code, 'COMMAND_COOLDOWN');

      // 7. Non-zero exit code returns success:false with numeric exitCode
      const failRun = await fetch(
        `${baseUrl}/api/remote-commands/custom/fail_cmd/run`,
        { method: 'POST' },
      );
      assert.equal(failRun.status, 200);
      const failBody = await failRun.json();
      assert.equal(failBody.success, false);
      assert.equal(failBody.commandId, 'fail_cmd');
      assert.equal(failBody.exitCode, 2);

      // 8. Audit log recorded executed, failed, rejected, and rate_limited events
      const events = getSecurityEvents(50);
      assert.ok(events.some((e) => e.type === 'remote_host_command_executed'));
      assert.ok(events.some((e) => e.type === 'remote_host_command_failed'));
      assert.ok(events.some((e) => e.type === 'remote_host_command_rejected'));
      assert.ok(
        events.some((e) => e.type === 'remote_host_command_rate_limited'),
      );
    } finally {
      await closeServer(server);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
