'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { WebSocket } = require('ws');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-host-notifier-test-'),
);
const UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
const DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

fs.mkdirSync(UPLOADS_DIR, { recursive: true });
fs.mkdirSync(DATA_DIR, { recursive: true });

process.env.AIRBRIDGE_UPLOADS_DIR = UPLOADS_DIR;
process.env.AIRBRIDGE_DATA_DIR = DATA_DIR;
process.env.AIRBRIDGE_DISABLE_NOTIFICATIONS = '1';

const {
  sanitizeNotificationText,
  buildPlatformNotificationCommand,
  createHostNotifier,
} = require('../lib/hostNotifier');
const { broadcast, broadcastFilesUploaded, stateStore } = require('../index');

const flushUploadBatches = broadcastFilesUploaded.flushBatches;
const handleHostBroadcastNotification = broadcast.handleHostNotification;

after(async () => {
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

describe('hostNotifier sanitization and command construction', () => {
  it('strips control characters, truncates long strings, and redacts Room PIN and host token', () => {
    const raw =
      'Pixel\u0007\n\t9 sent secret_847291_file with token tok-secret-999 ' +
      'x'.repeat(200);
    const cleaned = sanitizeNotificationText(raw, {
      maxLength: 80,
      secrets: ['847291', 'tok-secret-999'],
    });

    assert.equal(cleaned.includes('847291'), false);
    assert.equal(cleaned.includes('tok-secret-999'), false);
    assert.equal(cleaned.includes('[redacted]'), true);
    assert.equal(cleaned.includes('\n'), false);
    assert.equal(cleaned.includes('\t'), false);
    assert.equal(cleaned.includes('\u0007'), false);
    assert.ok(cleaned.length <= 80);
    assert.ok(cleaned.endsWith('...'));
  });

  it('constructs safe macOS osascript argv without AppleScript interpolation', () => {
    const injected = '"; do shell script "rm -rf /" -- "';
    const cmd = buildPlatformNotificationCommand({
      platform: 'darwin',
      env: { PATH: '/usr/bin' },
      title: 'Incoming Files',
      body: `Evil sent ${injected}`,
    });

    assert.ok(cmd);
    assert.equal(cmd.command, 'osascript');
    const sepIdx = cmd.args.indexOf('--');
    assert.ok(sepIdx > 0);
    // Script lines before `--` must not contain any user-supplied string
    const scriptPart = cmd.args.slice(0, sepIdx).join(' ');
    assert.equal(scriptPart.includes('do shell script'), false);
    assert.equal(cmd.args[sepIdx + 1], 'Incoming Files');
    assert.equal(cmd.args[sepIdx + 2], `Evil sent ${injected}`);
  });

  it('constructs safe Linux notify-send argv when DISPLAY or WAYLAND_DISPLAY is present and skips headless Linux', () => {
    assert.equal(
      buildPlatformNotificationCommand({
        platform: 'linux',
        env: {},
        title: 'Incoming Files',
        body: 'Phone sent photo.jpg',
      }),
      null,
    );

    const x11Cmd = buildPlatformNotificationCommand({
      platform: 'linux',
      env: { DISPLAY: ':0' },
      title: '-u critical',
      body: 'Phone sent photo.jpg',
    });
    assert.ok(x11Cmd);
    assert.equal(x11Cmd.command, 'notify-send');
    assert.deepEqual(x11Cmd.args, [
      '--app-name=AirBridge',
      '--',
      '-u critical',
      'Phone sent photo.jpg',
    ]);

    const waylandCmd = buildPlatformNotificationCommand({
      platform: 'linux',
      env: { WAYLAND_DISPLAY: 'wayland-0' },
      title: 'Incoming Files',
      body: 'Phone sent report.pdf',
    });
    assert.ok(waylandCmd);
    assert.equal(waylandCmd.command, 'notify-send');
  });

  it('constructs safe Windows powershell.exe command using env vars for title and body', () => {
    const injected = '$(calc.exe); `whoami`';
    const cmd = buildPlatformNotificationCommand({
      platform: 'win32',
      env: { SystemRoot: 'C:\\Windows' },
      title: 'Transfer Approval Needed',
      body: `Peer sent ${injected}`,
    });

    assert.ok(cmd);
    assert.equal(cmd.command, 'powershell.exe');
    assert.equal(cmd.args[0], '-NoProfile');
    assert.equal(cmd.args[1], '-NonInteractive');
    assert.equal(cmd.args[2], '-Command');
    // PowerShell command must never interpolate user text
    assert.equal(cmd.args[3].includes('calc.exe'), false);
    assert.equal(cmd.args[3].includes('whoami'), false);
    assert.equal(cmd.env.AIRBRIDGE_NOTIFY_TITLE, 'Transfer Approval Needed');
    assert.equal(cmd.env.AIRBRIDGE_NOTIFY_BODY, `Peer sent ${injected}`);
  });

  it('returns null on unsupported platforms', () => {
    assert.equal(
      buildPlatformNotificationCommand({
        platform: 'freebsd',
        env: {},
        title: 'AirBridge',
        body: 'Hello',
      }),
      null,
    );
  });
});

describe('createHostNotifier rate limiting, timeout, error handling, and auto-open wake', () => {
  it('enforces per-sender cooldown and dynamic secret redaction', async () => {
    let clock = 1000;
    const calls = [];
    let currentPin = '123456';

    const notifier = createHostNotifier({
      platform: 'linux',
      env: { DISPLAY: ':0' },
      cooldownMs: 5000,
      now: () => clock,
      getSecrets: () => [currentPin],
      execFile: (cmd, args, opts, cb) => {
        calls.push({ cmd, args, opts });
        cb(null, '', '');
        return { kill() {} };
      },
    });

    const first = notifier.notify({
      title: 'Incoming Files',
      body: 'Pixel sent pin 123456.txt',
      senderKey: 'dev_pixel',
    });
    assert.equal(first.dispatched, true);
    assert.equal(first.body.includes('123456'), false);
    assert.equal(first.body.includes('[redacted]'), true);
    await first.promise;

    // Rapid second notification from same sender is rate-limited
    clock += 1000;
    const second = notifier.notify({
      title: 'Incoming Files',
      body: 'Pixel sent photo2.jpg',
      senderKey: 'dev_pixel',
    });
    assert.equal(second.dispatched, false);
    assert.equal(second.reason, 'rate_limited');

    // Different sender is allowed immediately
    const otherSender = notifier.notify({
      title: 'Incoming Files',
      body: 'iPad sent notes.pdf',
      senderKey: 'dev_ipad',
    });
    assert.equal(otherSender.dispatched, true);
    await otherSender.promise;

    // Original sender allowed again after cooldown expires, with rotated PIN redacted
    currentPin = '998877';
    clock += 5000;
    const third = notifier.notify({
      title: 'Incoming Files',
      body: 'Pixel sent 998877.txt',
      senderKey: 'dev_pixel',
    });
    assert.equal(third.dispatched, true);
    assert.equal(third.body.includes('998877'), false);
    await third.promise;
    assert.equal(calls.length, 3);
  });

  it('guards slow subprocesses with timeout and releases in-flight slots', async () => {
    const killedSignals = [];
    const notifier = createHostNotifier({
      platform: 'darwin',
      env: {},
      timeoutMs: 40,
      maxInFlight: 1,
      execFile: (_cmd, _args, opts) => {
        assert.equal(opts.timeout, 40);
        // Never invoke callback to simulate hung process
        return {
          kill(sig) {
            killedSignals.push(sig);
          },
        };
      },
    });

    const first = notifier.notify({
      title: 'Incoming Files',
      body: 'Phone sent file.bin',
      senderKey: 'dev_1',
    });
    assert.equal(first.dispatched, true);
    assert.equal(notifier.getInFlightCount(), 1);

    // Second concurrent notification blocked by maxInFlight
    const blocked = notifier.notify({
      title: 'Incoming Files',
      body: 'Tablet sent file2.bin',
      senderKey: 'dev_2',
    });
    assert.equal(blocked.dispatched, false);
    assert.equal(blocked.reason, 'in_flight_limit');

    const keepAlive = setTimeout(() => {}, 250);
    let result;
    try {
      result = await first.promise;
    } finally {
      clearTimeout(keepAlive);
    }
    assert.equal(result.ok, false);
    assert.equal(result.timedOut, true);
    assert.equal(notifier.getInFlightCount(), 0);
    assert.deepEqual(killedSignals, ['SIGTERM']);
  });

  it('fails quietly on ENOENT and skips subsequent retries', async () => {
    let attempts = 0;
    const notifier = createHostNotifier({
      platform: 'linux',
      env: { DISPLAY: ':0' },
      cooldownMs: 0,
      execFile: (_cmd, _args, _opts, cb) => {
        attempts += 1;
        const err = new Error('spawn notify-send ENOENT');
        err.code = 'ENOENT';
        cb(err);
        return { kill() {} };
      },
    });

    const first = notifier.notify({
      title: 'Incoming Files',
      body: 'Phone sent photo.jpg',
      senderKey: 'dev_1',
    });
    assert.equal(first.dispatched, true);
    const res = await first.promise;
    assert.equal(res.ok, false);
    assert.equal(res.errorCode, 'ENOENT');
    assert.equal(notifier.isCommandUnavailable(), true);

    const second = notifier.notify({
      title: 'Incoming Files',
      body: 'Phone sent photo2.jpg',
      senderKey: 'dev_2',
    });
    assert.equal(second.dispatched, false);
    assert.equal(second.reason, 'command_unavailable');
    assert.equal(attempts, 1);
  });

  it('triggers openBrowserUrl once per cooldown window when auto-open is enabled and no host is connected', () => {
    let clock = 5000;
    const openedUrls = [];
    const notifier = createHostNotifier({
      platform: 'darwin',
      getPort: () => 5055,
      wakeCooldownMs: 10000,
      now: () => clock,
      openBrowserUrl: (url) => {
        openedUrls.push(url);
        return 'macos';
      },
    });

    // Disabled by default
    assert.deepEqual(
      notifier.maybeAutoOpenForApproval({ hasConnectedHost: false }),
      { opened: false, reason: 'disabled' },
    );

    notifier.setAutoOpenOnApproval(true);

    // Skipped when host browser tab is connected
    assert.deepEqual(
      notifier.maybeAutoOpenForApproval({ hasConnectedHost: true }),
      { opened: false, reason: 'host_connected' },
    );

    // Opens localhost:<port> when no host tab is connected
    assert.deepEqual(
      notifier.maybeAutoOpenForApproval({ hasConnectedHost: false }),
      { opened: true, url: 'http://localhost:5055' },
    );
    assert.deepEqual(openedUrls, ['http://localhost:5055']);

    // Rate-limited within cooldown window
    clock += 3000;
    assert.deepEqual(
      notifier.maybeAutoOpenForApproval({ hasConnectedHost: false }),
      { opened: false, reason: 'rate_limited' },
    );
    assert.equal(openedUrls.length, 1);

    // Opens again after cooldown window passes
    clock += 10000;
    assert.deepEqual(
      notifier.maybeAutoOpenForApproval({ hasConnectedHost: false }),
      { opened: true, url: 'http://localhost:5055' },
    );
    assert.equal(openedUrls.length, 2);
  });
});

describe('Server upload and approval notification hooks', () => {
  it('notifies hostNotifier and updates tray summary on peer uploads when no host tab is open, skipping self-uploads and active host tabs', () => {
    const notifications = [];
    const traySummaries = [];
    const mockNotifier = {
      notify(payload) {
        notifications.push(payload);
      },
    };
    const mockTray = {
      setRecentTransferSummary(summary) {
        traySummaries.push(summary);
      },
    };

    const peerBatch = {
      files: [{ name: 'vacation.jpg', originalName: 'vacation.jpg' }],
      sender: 'Pixel 9',
      senderDeviceId: 'dev_pixel',
      isHostSender: false,
    };

    // 1) Zero connected clients (background tray host) -> notifies and updates tray
    flushUploadBatches([peerBatch], {
      clients: new Set(),
      connectedClients: new Map(),
      stateStore,
      hostNotifier: mockNotifier,
      trayController: mockTray,
    });
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].title, 'Incoming Files');
    assert.equal(notifications[0].body, 'Pixel 9 sent vacation.jpg');
    assert.deepEqual(traySummaries, ['Pixel 9 sent vacation.jpg']);

    // 2) Self-upload from host (isHostSender: true) -> skipped
    flushUploadBatches(
      [
        {
          files: [{ name: 'local.txt', originalName: 'local.txt' }],
          sender: 'MacBook',
          senderDeviceId: 'dev_host',
          isHostSender: true,
        },
      ],
      {
        clients: new Set(),
        connectedClients: new Map(),
        stateStore,
        hostNotifier: mockNotifier,
        trayController: mockTray,
      },
    );
    assert.equal(notifications.length, 1);
    assert.equal(traySummaries.length, 1);

    // 3) Active host browser tab connected -> skipped
    const openHostWs = {
      readyState: WebSocket.OPEN,
      isHost: true,
      isAuthenticated: true,
      send() {},
    };
    flushUploadBatches([peerBatch], {
      clients: new Set([openHostWs]),
      connectedClients: new Map([[openHostWs, { id: 'dev_host' }]]),
      stateStore,
      hostNotifier: mockNotifier,
      trayController: mockTray,
    });
    assert.equal(notifications.length, 1);
    assert.equal(traySummaries.length, 1);
  });

  it('notifies, refreshes tray, and triggers auto-open wake on incoming_transfer_review, device_approval_requested, and share link approvals', () => {
    const notifications = [];
    const wakeCalls = [];
    let trayRefreshes = 0;

    const mockNotifier = {
      notify(payload) {
        notifications.push(payload);
      },
      maybeAutoOpenForApproval(opts) {
        wakeCalls.push(opts);
      },
    };
    const mockTray = {
      scheduleRefresh() {
        trayRefreshes += 1;
      },
    };

    // No connected host tab
    const emptyClients = new Set();

    handleHostBroadcastNotification(
      {
        type: 'incoming_transfer_review',
        session: {
          sender: 'iPhone 16',
          deviceId: 'dev_iphone',
          files: [{ name: 'a.jpg' }, { name: 'b.jpg' }],
        },
      },
      {
        clients: emptyClients,
        hostNotifier: mockNotifier,
        trayController: mockTray,
      },
    );
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].title, 'Transfer Approval Needed');
    assert.equal(notifications[0].body, 'iPhone 16 wants to send 2 files');
    assert.equal(wakeCalls.length, 1);
    assert.equal(trayRefreshes, 1);

    handleHostBroadcastNotification(
      {
        type: 'device_approval_requested',
        device: { id: 'dev_laptop', name: 'Office Laptop' },
      },
      {
        clients: emptyClients,
        hostNotifier: mockNotifier,
        trayController: mockTray,
      },
    );
    assert.equal(notifications.length, 2);
    assert.equal(notifications[1].title, 'Device Approval Needed');
    assert.equal(
      notifications[1].body,
      'Office Laptop wants to join AirBridge',
    );
    assert.equal(wakeCalls.length, 2);
    assert.equal(trayRefreshes, 2);

    handleHostBroadcastNotification(
      {
        type: 'share_links_updated',
        id: 'link_1',
        pendingRequest: {
          requestId: 'req_1',
          deviceLabel: 'iPhone · Safari',
          summary: 'Upload deck.pdf (2.1 MB)',
        },
      },
      {
        clients: emptyClients,
        hostNotifier: mockNotifier,
        trayController: mockTray,
      },
    );
    assert.equal(notifications.length, 3);
    assert.equal(notifications[2].title, 'Share Link Approval Needed');
    assert.equal(
      notifications[2].body,
      'iPhone · Safari: Upload deck.pdf (2.1 MB)',
    );
    assert.equal(wakeCalls.length, 3);
    assert.equal(trayRefreshes, 3);

    // Resolution events refresh tray without notifying or waking
    handleHostBroadcastNotification(
      { type: 'incoming_transfer_review_resolved', sessionId: 's1' },
      {
        clients: emptyClients,
        hostNotifier: mockNotifier,
        trayController: mockTray,
      },
    );
    handleHostBroadcastNotification(
      { type: 'device_approval_resolved', deviceId: 'dev_laptop' },
      {
        clients: emptyClients,
        hostNotifier: mockNotifier,
        trayController: mockTray,
      },
    );
    assert.equal(notifications.length, 3);
    assert.equal(wakeCalls.length, 3);
    assert.equal(trayRefreshes, 5);

    // Connected host tab suppresses OS notifications & auto-open wake but still refreshes tray
    const openHostWs = { readyState: WebSocket.OPEN, isHost: true };
    handleHostBroadcastNotification(
      {
        type: 'device_approval_requested',
        device: { id: 'dev_tablet', name: 'Tablet' },
      },
      {
        clients: new Set([openHostWs]),
        hostNotifier: mockNotifier,
        trayController: mockTray,
      },
    );
    assert.equal(notifications.length, 3);
    assert.equal(wakeCalls.length, 3);
    assert.equal(trayRefreshes, 6);
  });
});
