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

describe('custom host commands: CRUD, peer sanitization, execution, timeout, cancellation, and truncation', () => {
  beforeEach(() => {
    clearSecurityEvents();
  });

  it('persists remoteHostCustomCommands in StateStore and sanitizes serverInfo for peers', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-customcmd-'));
    try {
      const store = new StateStore({ appDataDir: tmpDir });
      assert.deepEqual(
        store.getState().roomSettings.remoteHostCustomCommands,
        [],
      );

      store.getState().roomSettings.remoteHostCustomCommands = [
        {
          id: 'cmd_test1',
          name: 'List Files',
          executable: process.execPath,
          args: ['-e', 'console.log("ok")'],
          enabled: true,
          requireConfirm: false,
          timeoutMs: 12000,
          createdAt: 1700000000000,
        },
      ];
      await store.save();

      const reloaded = new StateStore({ appDataDir: tmpDir });
      const saved = reloaded.getState().roomSettings.remoteHostCustomCommands;
      assert.equal(saved.length, 1);
      assert.equal(saved[0].id, 'cmd_test1');
      assert.equal(saved[0].executable, process.execPath);
      assert.deepEqual(saved[0].args, ['-e', 'console.log("ok")']);

      const buildInfo = createServerInfoBuilder({
        getNetworkIps: () => ({ primaryIp: '192.168.1.10', allIps: [] }),
        PORT: 5050,
        getSanitizedHostname: () => 'TestHost',
        isWindows: false,
        isMac: false,
        isLinux: true,
        getSanitizedDownloadsDir: () => '~/Downloads',
        getUniqueDevices: () => [],
        getHostClipboardStatus: () => ({ available: false }),
      });

      const hostInfo = buildInfo({
        req: null,
        state: reloaded.getState(),
        isHost: true,
      });
      assert.equal(
        hostInfo.roomSettings.remoteHostCustomCommands[0].executable,
        process.execPath,
      );

      const peerInfo = buildInfo({
        req: null,
        state: reloaded.getState(),
        isHost: false,
      });
      assert.deepEqual(peerInfo.roomSettings.remoteHostCustomCommands, [
        {
          id: 'cmd_test1',
          name: 'List Files',
          enabled: true,
          requireConfirm: false,
        },
      ]);
      assert.equal(
        'executable' in peerInfo.roomSettings.remoteHostCustomCommands[0],
        false,
      );
      assert.equal(
        'args' in peerInfo.roomSettings.remoteHostCustomCommands[0],
        false,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('enforces host-only CRUD, 32-command cap, shell-free argv execution, truncation, timeout, cancellation, and audit logging', async () => {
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
        allowRemoteHostCommands: true,
        remoteHostCommandPresets: {
          lock: false,
          sleep: false,
          displayOff: false,
        },
        remoteHostCustomCommands: [],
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
    let currentTime = 2_000_000;
    const executor = createRemoteHostCommandExecutor({
      now: () => currentTime,
    });

    const app = express();
    app.use(express.json());
    app.use(
      '/api/remote-commands',
      createRemoteCommandsRouter({
        stateStore,
        executor,
        broadcast: (msg) => broadcasts.push(msg),
        cooldownMs: 5000,
        rateLimitWindowMs: 60000,
        rateLimitMaxRequests: 20,
        now: () => currentTime,
      }),
    );

    const { server, baseUrl } = await startTestServer(app);
    const hostHeaders = {
      'Content-Type': 'application/json',
      'x-airbridge-host-token': BOOT_HOST_SECRET,
    };
    try {
      // 1. Non-host POST /custom rejected with 403 + audit event
      const unauthCreate = await fetch(
        `${baseUrl}/api/remote-commands/custom`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: 'Sneaky',
            executable: process.execPath,
            args: ['-e', 'console.log(1)'],
          }),
        },
      );
      assert.equal(unauthCreate.status, 403);
      assert.equal((await unauthCreate.json()).code, 'HOST_ONLY');

      // 2. Host creates a shell-free argv command (metacharacters passed literally, never interpreted by shell)
      const createRes = await fetch(`${baseUrl}/api/remote-commands/custom`, {
        method: 'POST',
        headers: hostHeaders,
        body: JSON.stringify({
          name: 'Echo Args',
          executable: process.execPath,
          args: [
            '-e',
            'process.stdout.write(process.argv[1]); process.stderr.write("err-line");',
            'hello; echo INJECTED',
          ],
          enabled: true,
          requireConfirm: true,
          timeoutMs: 10000,
        }),
      });
      assert.equal(createRes.status, 201);
      const created = await createRes.json();
      const cmdId = created.command.id;
      assert.ok(cmdId.startsWith('cmd_'));
      assert.ok(broadcasts.some((b) => b.type === 'room_settings_updated'));

      // 3. Peer GET /custom returns sanitized enabled commands without executable/args
      const peerListRes = await fetch(`${baseUrl}/api/remote-commands/custom`);
      assert.equal(peerListRes.status, 200);
      const peerList = await peerListRes.json();
      assert.deepEqual(peerList.commands, [
        {
          id: cmdId,
          name: 'Echo Args',
          enabled: true,
          requireConfirm: true,
        },
      ]);

      // 4. Host GET /custom returns full definitions
      const hostListRes = await fetch(`${baseUrl}/api/remote-commands/custom`, {
        headers: { 'x-airbridge-host-token': BOOT_HOST_SECRET },
      });
      const hostList = await hostListRes.json();
      assert.equal(hostList.commands[0].executable, process.execPath);

      // 5. Run custom command: verifies literal argv (no shell), stdout, stderr, exitCode 0
      const runRes = await fetch(
        `${baseUrl}/api/remote-commands/custom/${cmdId}/run`,
        { method: 'POST' },
      );
      assert.equal(runRes.status, 200);
      const runBody = await runRes.json();
      assert.equal(runBody.success, true);
      assert.equal(runBody.exitCode, 0);
      assert.equal(runBody.stdout, 'hello; echo INJECTED');
      assert.equal(runBody.stderr, 'err-line');
      assert.equal(runBody.timedOut, false);
      assert.equal(runBody.cancelled, false);
      assert.equal(runBody.truncated, false);
      assert.equal(typeof runBody.durationMs, 'number');

      // 6. Immediate repeat hits per-command 5s cooldown
      currentTime += 1000;
      const coolRes = await fetch(
        `${baseUrl}/api/remote-commands/custom/${cmdId}/run`,
        { method: 'POST' },
      );
      assert.equal(coolRes.status, 429);
      assert.equal((await coolRes.json()).code, 'COMMAND_COOLDOWN');

      // 7. Output > 64 KiB is capped and sets truncated: true
      currentTime += 6000;
      const bigCreate = await fetch(`${baseUrl}/api/remote-commands/custom`, {
        method: 'POST',
        headers: hostHeaders,
        body: JSON.stringify({
          name: 'Big Output',
          executable: process.execPath,
          args: ['-e', 'process.stdout.write("A".repeat(70000));'],
          enabled: true,
          requireConfirm: false,
          timeoutMs: 10000,
        }),
      });
      const bigId = (await bigCreate.json()).command.id;
      const bigRunRes = await fetch(
        `${baseUrl}/api/remote-commands/custom/${bigId}/run`,
        { method: 'POST' },
      );
      const bigRun = await bigRunRes.json();
      assert.equal(bigRun.exitCode, 0);
      assert.equal(bigRun.truncated, true);
      assert.equal(Buffer.byteLength(bigRun.stdout, 'utf8'), 64 * 1024);

      // 8. Timeout handling
      const timeoutCreate = await fetch(
        `${baseUrl}/api/remote-commands/custom`,
        {
          method: 'POST',
          headers: hostHeaders,
          body: JSON.stringify({
            name: 'Slow Command',
            executable: process.execPath,
            args: ['-e', 'setTimeout(() => {}, 10000);'],
            enabled: true,
            requireConfirm: false,
            timeoutMs: 1000,
          }),
        },
      );
      const timeoutId = (await timeoutCreate.json()).command.id;
      const timeoutRunRes = await fetch(
        `${baseUrl}/api/remote-commands/custom/${timeoutId}/run`,
        { method: 'POST' },
      );
      const timeoutRun = await timeoutRunRes.json();
      assert.equal(timeoutRun.success, false);
      assert.equal(timeoutRun.timedOut, true);

      // 9. Process cancellation via POST /custom/:id/stop
      const cancelCreate = await fetch(
        `${baseUrl}/api/remote-commands/custom`,
        {
          method: 'POST',
          headers: hostHeaders,
          body: JSON.stringify({
            name: 'Long Runner',
            executable: process.execPath,
            args: ['-e', 'setTimeout(() => {}, 15000);'],
            enabled: true,
            requireConfirm: false,
            timeoutMs: 15000,
          }),
        },
      );
      const cancelId = (await cancelCreate.json()).command.id;
      const runPromise = fetch(
        `${baseUrl}/api/remote-commands/custom/${cancelId}/run`,
        { method: 'POST' },
      );
      // Wait briefly for process to register
      await new Promise((r) => setTimeout(r, 120));
      const stopRes = await fetch(
        `${baseUrl}/api/remote-commands/custom/${cancelId}/stop`,
        { method: 'POST' },
      );
      assert.equal(stopRes.status, 200);
      const stopBody = await stopRes.json();
      assert.equal(stopBody.stopped, true);
      const cancelledRun = await (await runPromise).json();
      assert.equal(cancelledRun.cancelled, true);
      assert.equal(cancelledRun.success, false);

      // 10. Host disables command -> peer execution immediately blocked (403)
      const disableRes = await fetch(
        `${baseUrl}/api/remote-commands/custom/${cmdId}`,
        {
          method: 'PUT',
          headers: hostHeaders,
          body: JSON.stringify({ enabled: false }),
        },
      );
      assert.equal(disableRes.status, 200);
      currentTime += 6000;
      const blockedRun = await fetch(
        `${baseUrl}/api/remote-commands/custom/${cmdId}/run`,
        { method: 'POST' },
      );
      assert.equal(blockedRun.status, 403);
      assert.equal((await blockedRun.json()).code, 'COMMAND_DISABLED');

      // 11. Non-host PUT / DELETE rejected with 403
      const unauthPut = await fetch(
        `${baseUrl}/api/remote-commands/custom/${cmdId}`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: true }),
        },
      );
      assert.equal(unauthPut.status, 403);
      const unauthDel = await fetch(
        `${baseUrl}/api/remote-commands/custom/${cmdId}`,
        { method: 'DELETE' },
      );
      assert.equal(unauthDel.status, 403);

      // 12. Host deletes command -> 404 on subsequent run
      const delRes = await fetch(
        `${baseUrl}/api/remote-commands/custom/${cmdId}`,
        { method: 'DELETE', headers: hostHeaders },
      );
      assert.equal(delRes.status, 200);
      const deletedRun = await fetch(
        `${baseUrl}/api/remote-commands/custom/${cmdId}/run`,
        { method: 'POST' },
      );
      assert.equal(deletedRun.status, 404);

      // 13. Enforce maximum of 32 saved custom commands
      while (state.roomSettings.remoteHostCustomCommands.length < 32) {
        state.roomSettings.remoteHostCustomCommands.push({
          id: `cmd_fill_${state.roomSettings.remoteHostCustomCommands.length}`,
          name: 'Filler',
          executable: process.execPath,
          args: [],
          enabled: false,
          requireConfirm: true,
          timeoutMs: 10000,
          createdAt: currentTime,
        });
      }
      const capRes = await fetch(`${baseUrl}/api/remote-commands/custom`, {
        method: 'POST',
        headers: hostHeaders,
        body: JSON.stringify({
          name: 'Over Cap',
          executable: process.execPath,
        }),
      });
      assert.equal(capRes.status, 400);
      assert.equal((await capRes.json()).code, 'MAX_CUSTOM_COMMANDS_REACHED');

      // 14. Verify audit events recorded for execution, cancellation, rejection, rate limits, failures
      const events = getSecurityEvents(100);
      assert.ok(events.some((e) => e.type === 'remote_host_command_executed'));
      assert.ok(events.some((e) => e.type === 'remote_host_command_cancelled'));
      assert.ok(events.some((e) => e.type === 'remote_host_command_rejected'));
      assert.ok(
        events.some((e) => e.type === 'remote_host_command_rate_limited'),
      );
      assert.ok(events.some((e) => e.type === 'remote_host_command_failed'));
    } finally {
      await closeServer(server);
    }
  });
});
