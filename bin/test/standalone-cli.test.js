'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { isStandaloneMode } = require('../lib/standalone');
const {
  resolveServerSpawnSpec,
  ensureServerRunning,
} = require('../lib/serverControl');
const { enableAutostart, resolveAutostartTarget } = require('../lib/autostart');
const { installContextMenu } = require('../lib/contextMenu');

const TMP_ROOT = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-standalone-cli-'),
);

after(() => {
  try {
    fs.rmSync(TMP_ROOT, { recursive: true, force: true });
  } catch {}
});

describe('standalone mode detection', () => {
  it('respects explicit standalone option and AIRBRIDGE_STANDALONE env var', () => {
    assert.equal(isStandaloneMode({ standalone: true, env: {} }), true);
    assert.equal(
      isStandaloneMode({
        standalone: false,
        env: { AIRBRIDGE_STANDALONE: '1' },
      }),
      false,
    );
    assert.equal(
      isStandaloneMode({ env: { AIRBRIDGE_STANDALONE: '1' } }),
      true,
    );
    assert.equal(
      isStandaloneMode({ env: { AIRBRIDGE_STANDALONE: 'true' } }),
      true,
    );
    assert.equal(isStandaloneMode({ env: {} }), false);
  });
});

describe('serverControl standalone spawning', () => {
  it('resolves process.execPath with --hidden in standalone mode without requiring server/index.js', () => {
    const fakeBin = path.join(TMP_ROOT, 'bin', 'airbridge');
    const spec = resolveServerSpawnSpec({
      env: { AIRBRIDGE_STANDALONE: '1' },
      nodePath: fakeBin,
      projectRoot: path.join(TMP_ROOT, 'nonexistent-checkout'),
    });

    assert.equal(spec.standalone, true);
    assert.equal(spec.command, fakeBin);
    assert.deepEqual(spec.args, ['--hidden']);
    assert.equal(spec.cwd, path.dirname(fakeBin));
  });

  it('spawns process.execPath with --hidden in ensureServerRunning when standalone', async () => {
    const fakeBin = path.join(TMP_ROOT, 'bin', 'airbridge');
    let spawnCall = null;
    let probeCount = 0;

    const probeImpl = async () => {
      probeCount += 1;
      if (probeCount === 1) {
        return { status: 'unreachable' };
      }
      return { status: 'ready', info: { port: 5055, version: '1.1.0' } };
    };

    const spawnImpl = (command, args, opts) => {
      spawnCall = { command, args, opts };
      const child = new EventEmitter();
      child.pid = 42424;
      child.unref = () => {};
      return child;
    };

    const result = await ensureServerRunning({
      baseUrl: 'http://127.0.0.1:5055',
      host: '127.0.0.1',
      port: 5055,
      nodePath: fakeBin,
      projectRoot: path.join(TMP_ROOT, 'does-not-exist'),
      env: { AIRBRIDGE_STANDALONE: '1' },
      probeImpl,
      spawnImpl,
      timeoutMs: 2000,
    });

    assert.equal(result.started, true);
    assert.equal(result.pid, 42424);
    assert.ok(spawnCall);
    assert.equal(spawnCall.command, fakeBin);
    assert.deepEqual(spawnCall.args, ['--hidden']);
    assert.equal(spawnCall.opts.cwd, path.dirname(fakeBin));
    assert.equal(spawnCall.opts.env.AUTO_OPEN, 'false');
    assert.equal(spawnCall.opts.env.PORT, '5055');
  });
});

describe('autostart standalone launchers', () => {
  it('generates direct standalone binary launchers across macOS, Windows, and Linux', async () => {
    const execFileImpl = (_cmd, _args, _opts, cb) => cb(null, '', '');

    // macOS
    const macHome = path.join(TMP_ROOT, 'auto-mac');
    const macBin = '/opt/homebrew/bin/airbridge';
    const macRes = await enableAutostart({
      platform: 'darwin',
      homeDir: macHome,
      nodePath: macBin,
      env: { AIRBRIDGE_STANDALONE: '1' },
      execFileImpl,
    });
    const plist = fs.readFileSync(macRes.path, 'utf8');
    assert.match(plist, /<string>\/opt\/homebrew\/bin\/airbridge<\/string>/);
    assert.match(plist, /<string>--hidden<\/string>/);
    assert.doesNotMatch(plist, /server\/index\.js/);

    // Windows
    const winHome = path.join(TMP_ROOT, 'auto-win');
    const winBin = 'C:\\Users\\dev\\scoop\\shims\\airbridge.exe';
    const winRes = await enableAutostart({
      platform: 'win32',
      homeDir: winHome,
      appDataDir: path.join(winHome, 'AppData', 'Roaming'),
      nodePath: winBin,
      env: { AIRBRIDGE_STANDALONE: '1' },
    });
    const vbs = fs.readFileSync(winRes.path, 'utf8');
    assert.ok(
      vbs.includes(
        '"""C:\\Users\\dev\\scoop\\shims\\airbridge.exe"" --hidden"',
      ),
    );
    assert.doesNotMatch(vbs, /server\\index\.js|server\/index\.js/);

    // Linux systemd
    const linuxHome = path.join(TMP_ROOT, 'auto-linux');
    const linuxBin = '/usr/bin/airbridge';
    const systemdRes = await enableAutostart({
      platform: 'linux',
      homeDir: linuxHome,
      nodePath: linuxBin,
      linuxMethod: 'systemd',
      env: { AIRBRIDGE_STANDALONE: '1' },
      execFileImpl,
    });
    const unit = fs.readFileSync(systemdRes.path, 'utf8');
    assert.match(unit, /ExecStart="\/usr\/bin\/airbridge" --hidden/);
    assert.doesNotMatch(unit, /server\/index\.js/);

    // Linux XDG desktop
    const xdgRes = await enableAutostart({
      platform: 'linux',
      homeDir: linuxHome,
      nodePath: linuxBin,
      linuxMethod: 'xdg-autostart',
      env: { AIRBRIDGE_STANDALONE: '1' },
    });
    const desktop = fs.readFileSync(xdgRes.path, 'utf8');
    assert.match(
      desktop,
      /Exec=env AUTO_OPEN=false "\/usr\/bin\/airbridge" --hidden/,
    );
    assert.doesNotMatch(desktop, /server\/index\.js/);

    // Source mode still includes server/index.js
    const sourceTarget = resolveAutostartTarget({
      platform: 'linux',
      homeDir: linuxHome,
      nodePath: '/usr/bin/node',
      projectRoot: '/srv/airbridge',
      env: {},
    });
    assert.equal(sourceTarget.standalone, false);
    assert.equal(
      sourceTarget.serverPath,
      path.join('/srv/airbridge', 'server', 'index.js'),
    );
  });
});

describe('contextMenu standalone launchers', () => {
  it('references standalone binary directly without bin/airbridge.js on macOS, Windows, and Linux', async () => {
    const execFileImpl = (_cmd, _args, _opts, cb) => cb(null, '', '');

    // macOS
    const macHome = path.join(TMP_ROOT, 'cm-mac');
    const macRes = await installContextMenu({
      platform: 'darwin',
      homeDir: macHome,
      nodePath: '/opt/homebrew/bin/airbridge',
      env: { AIRBRIDGE_STANDALONE: '1' },
    });
    const wflow = fs.readFileSync(
      path.join(macRes.path, 'Contents', 'document.wflow'),
      'utf8',
    );
    assert.ok(
      wflow.includes(
        '&apos;/opt/homebrew/bin/airbridge&apos; send --notify --',
      ),
    );
    assert.doesNotMatch(wflow, /airbridge\.js/);

    // Windows
    const winHome = path.join(TMP_ROOT, 'cm-win');
    const winRes = await installContextMenu({
      platform: 'win32',
      homeDir: winHome,
      appDataDir: path.join(winHome, 'AppData', 'Roaming'),
      nodePath: 'C:\\Tools\\airbridge.exe',
      env: { AIRBRIDGE_STANDALONE: '1' },
      execFileImpl,
    });
    const vbs = fs.readFileSync(winRes.path, 'utf8');
    assert.ok(vbs.includes('"""C:\\Tools\\airbridge.exe"" send --notify --"'));
    assert.doesNotMatch(vbs, /airbridge\.js/);

    // Linux (Nautilus, .desktop, Dolphin, Thunar)
    const linuxHome = path.join(TMP_ROOT, 'cm-linux');
    const linuxRes = await installContextMenu({
      platform: 'linux',
      homeDir: linuxHome,
      nodePath: '/usr/bin/airbridge',
      env: { AIRBRIDGE_STANDALONE: '1' },
    });
    const [nautilusPath, desktopPath, dolphinPath, thunarPath] = linuxRes.paths;

    const nautilus = fs.readFileSync(nautilusPath, 'utf8');
    assert.ok(nautilus.includes("exec '/usr/bin/airbridge' send --notify --"));
    assert.doesNotMatch(nautilus, /airbridge\.js/);

    const desktop = fs.readFileSync(desktopPath, 'utf8');
    assert.ok(
      desktop.includes('Exec="/usr/bin/airbridge" send --notify -- %F'),
    );
    assert.doesNotMatch(desktop, /airbridge\.js/);

    const dolphin = fs.readFileSync(dolphinPath, 'utf8');
    assert.ok(
      dolphin.includes('Exec="/usr/bin/airbridge" send --notify -- %F'),
    );
    assert.doesNotMatch(dolphin, /airbridge\.js/);

    const thunar = fs.readFileSync(thunarPath, 'utf8');
    assert.ok(
      thunar.includes(
        '<command>&apos;/usr/bin/airbridge&apos; send --notify -- %F</command>',
      ),
    );
    assert.doesNotMatch(thunar, /airbridge\.js/);

    // Source mode preserves nodePath + cliPath
    const sourceHome = path.join(TMP_ROOT, 'cm-source');
    const sourceRes = await installContextMenu({
      platform: 'linux',
      homeDir: sourceHome,
      nodePath: '/usr/bin/node',
      cliPath: '/srv/airbridge/bin/airbridge.js',
      env: {},
    });
    const sourceDesktop = fs.readFileSync(sourceRes.paths[1], 'utf8');
    assert.ok(
      sourceDesktop.includes(
        'Exec="/usr/bin/node" "/srv/airbridge/bin/airbridge.js" send --notify -- %F',
      ),
    );
  });
});

describe('standalone-entry.cjs CLI routing', () => {
  const ENTRY_SCRIPT = path.resolve(
    __dirname,
    '../../scripts/standalone-entry.cjs',
  );

  it('routes --version, --help, autostart status, and context-menu status to runCli', () => {
    const versionOut = execFileSync(
      process.execPath,
      [ENTRY_SCRIPT, '--version'],
      { encoding: 'utf8' },
    );
    assert.match(versionOut, /^airbridge v\d+\.\d+\.\d+/);

    const helpOut = execFileSync(process.execPath, [ENTRY_SCRIPT, '--help'], {
      encoding: 'utf8',
    });
    assert.match(helpOut, /Usage:/);

    const autoOut = execFileSync(
      process.execPath,
      [ENTRY_SCRIPT, 'autostart', 'status', '--platform', 'linux', '--json'],
      { encoding: 'utf8' },
    );
    assert.equal(JSON.parse(autoOut).supported, true);

    const cmOut = execFileSync(
      process.execPath,
      [ENTRY_SCRIPT, 'context-menu', 'status', '--platform', 'linux', '--json'],
      { encoding: 'utf8' },
    );
    assert.equal(JSON.parse(cmOut).platform, 'linux');
  });
});
