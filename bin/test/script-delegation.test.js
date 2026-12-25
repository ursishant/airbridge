'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const PRINT_PORT_SCRIPT = path.join(REPO_ROOT, 'bin', 'lib', 'printPort.js');

const TMP_ROOT = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-print-port-'),
);

after(() => {
  try {
    fs.rmSync(TMP_ROOT, { recursive: true, force: true });
  } catch {}
});

describe('bin/lib/printPort.js helper', () => {
  it('prints default port 5050 when no state or PORT override exists', () => {
    const dataDir = path.join(TMP_ROOT, 'empty-data');
    fs.mkdirSync(dataDir, { recursive: true });
    const env = { ...process.env, AIRBRIDGE_DATA_DIR: dataDir };
    delete env.PORT;

    const output = execFileSync(process.execPath, [PRINT_PORT_SCRIPT], {
      env,
      encoding: 'utf8',
    });
    assert.equal(output.trim(), '5050');
  });

  it('prints persisted httpPort from .airbridge_state.json', () => {
    const dataDir = path.join(TMP_ROOT, 'persisted-data');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, '.airbridge_state.json'),
      JSON.stringify({ networkSettings: { httpPort: 6123 } }),
      'utf8',
    );
    const env = { ...process.env, AIRBRIDGE_DATA_DIR: dataDir };
    delete env.PORT;

    const output = execFileSync(process.execPath, [PRINT_PORT_SCRIPT], {
      env,
      encoding: 'utf8',
    });
    assert.equal(output.trim(), '6123');
  });

  it('honors explicit PORT environment override over persisted state', () => {
    const dataDir = path.join(TMP_ROOT, 'override-data');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, '.airbridge_state.json'),
      JSON.stringify({ networkSettings: { httpPort: 6123 } }),
      'utf8',
    );
    const env = {
      ...process.env,
      AIRBRIDGE_DATA_DIR: dataDir,
      PORT: '7456',
    };

    const output = execFileSync(process.execPath, [PRINT_PORT_SCRIPT], {
      env,
      encoding: 'utf8',
    });
    assert.equal(output.trim(), '7456');
  });
});

describe('launcher and service script delegation', () => {
  const allScripts = [
    'start.sh',
    path.join('AirBridge.app', 'Contents', 'MacOS', 'AirBridge'),
    'install-service.sh',
    'uninstall-service.sh',
    'install-service-windows.bat',
    'uninstall-service-windows.bat',
  ];

  it('uses bin/lib/printPort.js with zero inline resolveStartupNetworkConfig snippets', () => {
    for (const relPath of allScripts) {
      const content = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
      assert.doesNotMatch(
        content,
        /resolveStartupNetworkConfig/,
        `${relPath} must not duplicate inline resolveStartupNetworkConfig logic`,
      );
      assert.doesNotMatch(
        content,
        /\bnode\s+-e\b/,
        `${relPath} must not contain inline node -e blocks`,
      );
      assert.match(
        content,
        /printPort\.js/,
        `${relPath} must invoke bin/lib/printPort.js`,
      );
    }
  });

  it('delegates macOS and Windows service installation to bin/airbridge.js autostart on', () => {
    const macInstall = fs.readFileSync(
      path.join(REPO_ROOT, 'install-service.sh'),
      'utf8',
    );
    assert.match(macInstall, /bin\/airbridge\.js"\s+autostart\s+on/);
    assert.doesNotMatch(macInstall, /<plist\s+version=/);

    const winInstall = fs.readFileSync(
      path.join(REPO_ROOT, 'install-service-windows.bat'),
      'utf8',
    );
    assert.match(winInstall, /bin\\airbridge\.js"\s+autostart\s+on/);
    assert.doesNotMatch(winInstall, /CreateObject\("WScript\.Shell"\)/);
  });

  it('delegates macOS and Windows service uninstallation to autostart off and stop without PID scanning', () => {
    const macUninstall = fs.readFileSync(
      path.join(REPO_ROOT, 'uninstall-service.sh'),
      'utf8',
    );
    assert.match(macUninstall, /bin\/airbridge\.js"\s+autostart\s+off/);
    assert.match(macUninstall, /bin\/airbridge\.js"\s+stop/);
    assert.doesNotMatch(macUninstall, /host-token-/);

    const winUninstall = fs.readFileSync(
      path.join(REPO_ROOT, 'uninstall-service-windows.bat'),
      'utf8',
    );
    assert.match(winUninstall, /bin\\airbridge\.js"\s+autostart\s+off/);
    assert.match(winUninstall, /bin\\airbridge\.js"\s+stop/);
    assert.doesNotMatch(winUninstall, /host-token-/);
  });
});
