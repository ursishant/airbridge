'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  escapeXml,
  escapeVbsString,
  escapeDesktopExecArg,
  runExecFile,
  pathExists,
  removeIfExists,
  enableAutostart,
  disableAutostart,
  getAutostartStatus,
  hasLegacyMacKeepAlive,
  migrateLegacyMacLaunchAgent,
} = require('../lib/autostart');

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-autostart-'));

after(() => {
  try {
    fs.rmSync(TMP_ROOT, { recursive: true, force: true });
  } catch {}
});

describe('cross-platform autostart module', () => {
  it('installs, reports, and removes macOS LaunchAgent without hardcoding PORT=5050', async () => {
    const homeDir = path.join(TMP_ROOT, 'macos-home');
    const calls = [];
    const execFileImpl = (cmd, args, _opts, cb) => {
      calls.push([cmd, ...args]);
      cb(null, '', '');
    };

    const enabled = await enableAutostart({
      platform: 'darwin',
      homeDir,
      projectRoot: '/Users/dev/airbridge',
      nodePath: '/opt/homebrew/bin/node',
      execFileImpl,
    });

    assert.equal(enabled.enabled, true);
    assert.equal(enabled.platform, 'darwin');
    assert.equal(enabled.method, 'launchd');
    assert.ok(
      enabled.path.endsWith('Library/LaunchAgents/com.airbridge.server.plist'),
    );

    const plist = fs.readFileSync(enabled.path, 'utf8');
    assert.match(plist, /com\.airbridge\.server/);
    assert.match(plist, /<key>AUTO_OPEN<\/key>/);
    assert.match(plist, /<string>--hidden<\/string>/);
    assert.match(
      plist,
      /<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>\s*<\/dict>/,
    );
    assert.doesNotMatch(plist, /<key>KeepAlive<\/key>\s*<true\s*\/>/);
    assert.doesNotMatch(plist, /<key>PORT<\/key>/);
    assert.doesNotMatch(plist, /5050/);

    const status = await getAutostartStatus({ platform: 'darwin', homeDir });
    assert.equal(status.enabled, true);

    const disabled = await disableAutostart({
      platform: 'darwin',
      homeDir,
      execFileImpl,
    });
    assert.equal(disabled.enabled, false);
    assert.equal(disabled.removed, true);
    assert.equal(fs.existsSync(enabled.path), false);
    assert.ok(calls.some((c) => c[0] === 'launchctl' && c[1] === 'load'));
  });

  it('rejects and removes plist when macOS launchctl load fails, while tolerating unload failures', async () => {
    const unloadFailHome = path.join(TMP_ROOT, 'macos-unload-fail-home');
    const unloadCalls = [];
    const unloadFailExec = (cmd, args, _opts, cb) => {
      unloadCalls.push([cmd, ...args]);
      if (cmd === 'launchctl' && args[0] === 'unload') {
        cb(new Error('Could not find specified service'), '', 'Not loaded');
        return;
      }
      cb(null, '', '');
    };

    const enabled = await enableAutostart({
      platform: 'darwin',
      homeDir: unloadFailHome,
      projectRoot: '/Users/dev/airbridge',
      nodePath: '/opt/homebrew/bin/node',
      execFileImpl: unloadFailExec,
    });
    assert.equal(enabled.enabled, true);
    assert.equal(fs.existsSync(enabled.path), true);
    assert.equal(unloadCalls.length, 2);
    assert.equal(unloadCalls[0][1], 'unload');
    assert.equal(unloadCalls[1][1], 'load');

    const loadFailHome = path.join(TMP_ROOT, 'macos-load-fail-home');
    const loadFailExec = (cmd, args, _opts, cb) => {
      if (cmd === 'launchctl' && args[0] === 'unload') {
        cb(new Error('Not loaded'), '', '');
        return;
      }
      if (cmd === 'launchctl' && args[0] === 'load') {
        cb(
          new Error('Command failed'),
          '',
          'Load failed: 5: Input/output error',
        );
        return;
      }
      cb(null, '', '');
    };

    await assert.rejects(
      () =>
        enableAutostart({
          platform: 'darwin',
          homeDir: loadFailHome,
          projectRoot: '/Users/dev/airbridge',
          nodePath: '/opt/homebrew/bin/node',
          execFileImpl: loadFailExec,
        }),
      (err) => {
        assert.match(err.message, /Failed to load macOS LaunchAgent/);
        assert.match(err.message, /Load failed: 5: Input\/output error/);
        return true;
      },
    );

    const status = await getAutostartStatus({
      platform: 'darwin',
      homeDir: loadFailHome,
    });
    assert.equal(status.enabled, false);
    assert.equal(fs.existsSync(status.path), false);
  });

  it('detects, rewrites, and reloads legacy macOS LaunchAgent plists with unconditional KeepAlive true', async () => {
    const homeDir = path.join(TMP_ROOT, 'macos-legacy-home');
    const launchAgentsDir = path.join(homeDir, 'Library', 'LaunchAgents');
    const plistPath = path.join(launchAgentsDir, 'com.airbridge.server.plist');
    fs.mkdirSync(launchAgentsDir, { recursive: true });

    const legacyPlist = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0">',
      '<dict>',
      '  <key>Label</key>',
      '  <string>com.airbridge.server</string>',
      '  <key>ProgramArguments</key>',
      '  <array>',
      '    <string>/custom/bin/node</string>',
      '    <string>/custom/airbridge/server/index.js</string>',
      '    <string>--hidden</string>',
      '  </array>',
      '  <key>RunAtLoad</key>',
      '  <true/>',
      '  <key>KeepAlive</key>',
      '  <true/>',
      '</dict>',
      '</plist>',
      '',
    ].join('\n');
    fs.writeFileSync(plistPath, legacyPlist, 'utf8');

    assert.equal(hasLegacyMacKeepAlive(legacyPlist), true);

    const calls = [];
    const execFileImpl = (cmd, args, _opts, cb) => {
      calls.push([cmd, ...args]);
      cb(null, '', '');
    };

    const status = await getAutostartStatus({
      platform: 'darwin',
      homeDir,
      execFileImpl,
    });
    assert.equal(status.enabled, true);

    const migratedPlist = fs.readFileSync(plistPath, 'utf8');
    assert.equal(hasLegacyMacKeepAlive(migratedPlist), false);
    assert.match(
      migratedPlist,
      /<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>\s*<\/dict>/,
    );
    assert.match(migratedPlist, /\/custom\/bin\/node/);
    assert.deepEqual(calls, [
      ['launchctl', 'unload', plistPath],
      ['launchctl', 'load', plistPath],
    ]);

    // Subsequent migration check is a no-op and does not reload launchd again.
    calls.length = 0;
    const secondRun = await migrateLegacyMacLaunchAgent({
      platform: 'darwin',
      homeDir,
      execFileImpl,
    });
    assert.equal(secondRun.migrated, false);
    assert.equal(secondRun.reloaded, false);
    assert.equal(calls.length, 0);
  });

  it('installs, reports, and removes Windows Startup VBS without hardcoding PORT=5050', async () => {
    const homeDir = path.join(TMP_ROOT, 'win-home');
    const appDataDir = path.join(homeDir, 'AppData', 'Roaming');

    const enabled = await enableAutostart({
      platform: 'win32',
      homeDir,
      appDataDir,
      projectRoot: 'C:\\AirBridge',
      nodePath: 'C:\\Program Files\\nodejs\\node.exe',
    });

    assert.equal(enabled.enabled, true);
    assert.equal(enabled.platform, 'win32');
    assert.ok(
      enabled.path.endsWith(
        path.join(
          'Microsoft',
          'Windows',
          'Start Menu',
          'Programs',
          'Startup',
          'AirBridge.vbs',
        ),
      ),
    );

    const vbs = fs.readFileSync(enabled.path, 'utf8');
    assert.match(vbs, /AUTO_OPEN/);
    assert.match(vbs, /--hidden/);
    assert.doesNotMatch(vbs, /5050/);
    assert.doesNotMatch(vbs, /\bPORT\b/);

    const status = await getAutostartStatus({
      platform: 'win32',
      homeDir,
      appDataDir,
    });
    assert.equal(status.enabled, true);

    const disabled = await disableAutostart({
      platform: 'win32',
      homeDir,
      appDataDir,
    });
    assert.equal(disabled.enabled, false);
    assert.equal(disabled.removed, true);
    assert.equal(fs.existsSync(enabled.path), false);
  });

  it('installs Linux systemd user unit when systemctl --user is available', async () => {
    const homeDir = path.join(TMP_ROOT, 'linux-systemd-home');
    const calls = [];
    const execFileImpl = (cmd, args, _opts, cb) => {
      calls.push([cmd, ...args]);
      cb(null, '', '');
    };

    const enabled = await enableAutostart({
      platform: 'linux',
      homeDir,
      projectRoot: '/home/dev/airbridge',
      nodePath: '/usr/bin/node',
      execFileImpl,
    });

    assert.equal(enabled.enabled, true);
    assert.equal(enabled.method, 'systemd');
    assert.ok(
      enabled.path.endsWith(
        path.join('.config', 'systemd', 'user', 'airbridge.service'),
      ),
    );

    const unit = fs.readFileSync(enabled.path, 'utf8');
    assert.match(unit, /Environment=AUTO_OPEN=false/);
    assert.match(unit, /ExecStart=.*--hidden/);
    assert.doesNotMatch(unit, /PORT=5050/);

    const status = await getAutostartStatus({ platform: 'linux', homeDir });
    assert.equal(status.enabled, true);
    assert.equal(status.method, 'systemd');

    const disabled = await disableAutostart({
      platform: 'linux',
      homeDir,
      execFileImpl,
    });
    assert.equal(disabled.enabled, false);
    assert.equal(disabled.removed, true);
    assert.equal(fs.existsSync(enabled.path), false);
    assert.ok(calls.some((c) => c[0] === 'systemctl' && c.includes('enable')));
  });

  it('falls back to Linux XDG autostart .desktop entry when systemctl --user is unavailable', async () => {
    const homeDir = path.join(TMP_ROOT, 'linux-xdg-home');
    const execFileImpl = (_cmd, _args, _opts, cb) => {
      const err = new Error('System has not been booted with systemd');
      err.code = 'ENOENT';
      cb(err);
    };

    const enabled = await enableAutostart({
      platform: 'linux',
      homeDir,
      projectRoot: '/home/dev/airbridge',
      nodePath: '/usr/bin/node',
      execFileImpl,
    });

    assert.equal(enabled.enabled, true);
    assert.equal(enabled.method, 'xdg-autostart');
    assert.ok(
      enabled.path.endsWith(
        path.join('.config', 'autostart', 'airbridge.desktop'),
      ),
    );

    const desktop = fs.readFileSync(enabled.path, 'utf8');
    assert.match(desktop, /\[Desktop Entry\]/);
    assert.match(desktop, /AUTO_OPEN=false/);
    assert.match(desktop, /Exec=.*--hidden/);
    assert.doesNotMatch(desktop, /PORT=5050/);

    const status = await getAutostartStatus({ platform: 'linux', homeDir });
    assert.equal(status.enabled, true);
    assert.equal(status.method, 'xdg-autostart');

    const disabled = await disableAutostart({
      platform: 'linux',
      homeDir,
      execFileImpl,
    });
    assert.equal(disabled.enabled, false);
    assert.equal(disabled.removed, true);
    assert.equal(fs.existsSync(enabled.path), false);
  });
});

describe('exported OS integration helpers', () => {
  it('escapes XML, VBScript strings, and desktop Exec arguments', () => {
    assert.equal(
      escapeXml(`<tag attr="a&b" note='c'>`),
      '&lt;tag attr=&quot;a&amp;b&quot; note=&apos;c&apos;&gt;',
    );
    assert.equal(escapeXml(42), '42');

    assert.equal(
      escapeVbsString('C:\\"AirBridge"\\node.exe'),
      'C:\\""AirBridge""\\node.exe',
    );
    assert.equal(escapeVbsString('plain'), 'plain');

    assert.equal(
      escapeDesktopExecArg('/opt/my "dir"\\$HOME/`test`'),
      '"/opt/my \\"dir\\"\\\\\\$HOME/\\`test\\`"',
    );
  });

  it('runs execFile with fixed options and attaches stdout/stderr on failure', async () => {
    let seenCommand;
    let seenArgs;
    let seenOpts;
    const okExec = (cmd, args, opts, cb) => {
      seenCommand = cmd;
      seenArgs = args;
      seenOpts = opts;
      cb(null, 'ok-out', 'ok-err');
    };

    const result = await runExecFile(okExec, 'systemctl', ['--user', 'status']);
    assert.equal(seenCommand, 'systemctl');
    assert.deepEqual(seenArgs, ['--user', 'status']);
    assert.deepEqual(seenOpts, { windowsHide: true, timeout: 10000 });
    assert.deepEqual(result, { stdout: 'ok-out', stderr: 'ok-err' });

    const failExec = (_cmd, _args, _opts, cb) => {
      cb(new Error('command failed'), 'partial-out', 'failure-err');
    };

    await assert.rejects(
      () => runExecFile(failExec, 'reg.exe', ['delete', 'HKCU\\Test']),
      (err) => {
        assert.equal(err.message, 'command failed');
        assert.equal(err.stdout, 'partial-out');
        assert.equal(err.stderr, 'failure-err');
        return true;
      },
    );
  });

  it('checks pathExists for files, directories, and missing paths', async () => {
    const helperDir = path.join(TMP_ROOT, 'helper-exists');
    const helperFile = path.join(helperDir, 'sample.txt');
    const missingPath = path.join(helperDir, 'does-not-exist');

    fs.mkdirSync(helperDir, { recursive: true });
    fs.writeFileSync(helperFile, 'hello', 'utf8');

    assert.equal(await pathExists(helperDir), true);
    assert.equal(await pathExists(helperFile), true);
    assert.equal(await pathExists(missingPath), false);
  });

  it('supports non-recursive and recursive removal in removeIfExists', async () => {
    const helperDir = path.join(TMP_ROOT, 'helper-remove');
    const filePath = path.join(helperDir, 'entry.txt');
    const nestedDir = path.join(helperDir, 'workflow.workflow');
    const nestedFile = path.join(nestedDir, 'Info.plist');
    const missingPath = path.join(helperDir, 'missing.txt');

    fs.mkdirSync(nestedDir, { recursive: true });
    fs.writeFileSync(filePath, 'content', 'utf8');
    fs.writeFileSync(nestedFile, '<plist/>', 'utf8');

    assert.equal(await removeIfExists(missingPath), false);
    assert.equal(await removeIfExists(missingPath, { recursive: true }), false);

    assert.equal(await removeIfExists(filePath), true);
    assert.equal(fs.existsSync(filePath), false);

    await assert.rejects(
      () => removeIfExists(nestedDir),
      (err) => err && (err.code === 'ERR_FS_EISDIR' || err.code === 'EISDIR'),
    );
    assert.equal(fs.existsSync(nestedDir), true);

    assert.equal(await removeIfExists(nestedDir, { recursive: true }), true);
    assert.equal(fs.existsSync(nestedDir), false);
  });
});
