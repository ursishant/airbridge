'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { execFile, spawnSync } = require('node:child_process');
const { promisify } = require('node:util');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const execFileAsync = promisify(execFile);

const REPO_ROOT = path.resolve(__dirname, '../..');
const APP_BUNDLE = path.join(REPO_ROOT, 'AirBridge.app');
const LAUNCHER_PATH = path.join(APP_BUNDLE, 'Contents', 'MacOS', 'AirBridge');
const APPLESCRIPT_PATH = path.join(
  APP_BUNDLE,
  'Contents',
  'Resources',
  'AirBridge.applescript',
);
const BUILD_APPLET_SCRIPT = path.join(
  REPO_ROOT,
  'scripts',
  'build-macos-app-applet.sh',
);

function writeExecutable(filePath, content) {
  fs.writeFileSync(filePath, content, { mode: 0o755 });
  fs.chmodSync(filePath, 0o755);
}

function startMockServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, port: addr.port });
    });
    server.on('error', reject);
  });
}

describe('macOS AirBridge.app launcher and applet wrapper', () => {
  it('ships canonical AppleScript handlers and valid Bash scripts', () => {
    const appleScript = fs.readFileSync(APPLESCRIPT_PATH, 'utf8');
    for (const token of [
      'on run',
      'on reopen',
      'on open droppedItems',
      'on sendToAirBridge',
      'Contents/MacOS/AirBridge',
      'POSIX path of itemRef',
      '--clipboard-text',
    ]) {
      assert.equal(
        appleScript.includes(token),
        true,
        `AirBridge.applescript must include ${token}`,
      );
    }

    const launcher = fs.readFileSync(LAUNCHER_PATH, 'utf8');
    assert.equal(
      launcher.includes('open -na'),
      false,
      'AirBridge.app launcher must not use open -na',
    );
    assert.equal(
      launcher.includes('/api/upload" > /dev/null 2>&1 || true'),
      false,
      'AirBridge.app launcher must not suppress upload curl errors',
    );
    assert.equal(
      launcher.includes('/api/clipboard" > /dev/null 2>&1 || true'),
      false,
      'AirBridge.app launcher must not suppress clipboard curl errors',
    );

    if (process.platform !== 'win32') {
      for (const scriptPath of [LAUNCHER_PATH, BUILD_APPLET_SCRIPT]) {
        const res = spawnSync('bash', ['-n', scriptPath], { encoding: 'utf8' });
        assert.equal(
          res.status,
          0,
          `bash -n failed for ${scriptPath}: ${res.stderr}`,
        );
      }
    }
  });

  it('compiles and wires applet executable into Info.plist while preserving document types and services', () => {
    if (process.platform === 'win32') return;
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-applet-test-'));
    try {
      const copiedApp = path.join(tmpRoot, 'AirBridge.app');
      fs.cpSync(APP_BUNDLE, copiedApp, { recursive: true });

      const fakeBin = path.join(tmpRoot, 'fake-bin');
      fs.mkdirSync(fakeBin, { recursive: true });
      const cmdLog = path.join(tmpRoot, 'cmds.log');

      writeExecutable(
        path.join(fakeBin, 'osacompile'),
        `#!/usr/bin/env bash
printf 'osacompile %s\\n' "$*" >> ${JSON.stringify(cmdLog)}
out=""
while [ $# -gt 0 ]; do
  if [ "$1" = "-o" ]; then
    out="$2"
    shift 2
    continue
  fi
  shift
done
mkdir -p "$out/Contents/MacOS" "$out/Contents/Resources/Scripts"
printf '#!/bin/sh\\nexit 0\\n' > "$out/Contents/MacOS/applet"
chmod 755 "$out/Contents/MacOS/applet"
printf 'scpt' > "$out/Contents/Resources/Scripts/main.scpt"
`,
      );
      writeExecutable(
        path.join(fakeBin, 'xattr'),
        `#!/usr/bin/env bash
printf 'xattr %s\\n' "$*" >> ${JSON.stringify(cmdLog)}
`,
      );
      writeExecutable(
        path.join(fakeBin, 'codesign'),
        `#!/usr/bin/env bash
printf 'codesign %s\\n' "$*" >> ${JSON.stringify(cmdLog)}
`,
      );
      const fakeLsregister = path.join(fakeBin, 'lsregister');
      writeExecutable(
        fakeLsregister,
        `#!/usr/bin/env bash
printf 'lsregister %s\\n' "$*" >> ${JSON.stringify(cmdLog)}
`,
      );

      const res = spawnSync('bash', [BUILD_APPLET_SCRIPT, copiedApp], {
        encoding: 'utf8',
        env: {
          ...process.env,
          AIRBRIDGE_LSREGISTER_BIN: fakeLsregister,
          PATH: `${fakeBin}:${process.env.PATH || ''}`,
        },
      });
      assert.equal(
        res.status,
        0,
        `build-macos-app-applet.sh failed: ${res.stderr}`,
      );

      assert.equal(
        fs.existsSync(path.join(copiedApp, 'Contents', 'MacOS', 'applet')),
        true,
        'expected compiled applet binary',
      );
      assert.equal(
        fs.existsSync(
          path.join(copiedApp, 'Contents', 'Resources', 'Scripts', 'main.scpt'),
        ),
        true,
        'expected compiled main.scpt resource',
      );

      const plist = fs.readFileSync(
        path.join(copiedApp, 'Contents', 'Info.plist'),
        'utf8',
      );
      assert.equal(
        plist.includes(
          '<key>CFBundleExecutable</key>\n    <string>applet</string>',
        ),
        true,
        `expected CFBundleExecutable=applet in Info.plist:\n${plist}`,
      );
      assert.equal(plist.includes('<key>CFBundleDocumentTypes</key>'), true);
      assert.equal(plist.includes('<key>NSServices</key>'), true);
      assert.equal(
        plist.includes('<key>CFBundleShortVersionString</key>'),
        true,
      );

      const cmds = fs.readFileSync(cmdLog, 'utf8');
      assert.equal(cmds.includes('osacompile'), true);
      assert.equal(cmds.includes('codesign --force --deep --sign -'), true);
      assert.equal(cmds.includes(`lsregister -f ${copiedApp}`), true);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('logs and notifies upload/clipboard failures and passes HTTPS/LAN/mDNS focus URLs', async () => {
    if (process.platform === 'win32') return;
    const { server, port } = await startMockServer((req, res) => {
      if (req.method === 'GET' && req.url === '/api/info') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            port,
            httpsPort: 5443,
            primaryIp: '192.168.1.77',
            localHostname: 'studio.local',
            url: `http://192.168.1.77:${port}`,
            httpsUrl: 'https://192.168.1.77:5443',
          }),
        );
        return;
      }
      if (req.method === 'POST' && req.url === '/api/upload') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'disk full' }));
        return;
      }
      if (req.method === 'POST' && req.url === '/api/clipboard') {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'clipboard denied' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-launcher-test-'));
    try {
      const fakeBin = path.join(tmpRoot, 'fake-bin');
      const appsDir = path.join(tmpRoot, 'Applications');
      fs.mkdirSync(fakeBin, { recursive: true });
      fs.mkdirSync(path.join(appsDir, 'Google Chrome.app'), {
        recursive: true,
      });

      const osaLog = path.join(tmpRoot, 'osa.log');
      const openLog = path.join(tmpRoot, 'open.log');
      writeExecutable(
        path.join(fakeBin, 'pgrep'),
        '#!/usr/bin/env bash\nexit 0\n',
      );
      writeExecutable(
        path.join(fakeBin, 'osascript'),
        `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(osaLog)}
exit 0
`,
      );
      writeExecutable(
        path.join(fakeBin, 'open'),
        `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(openLog)}
`,
      );

      const dropFile = path.join(tmpRoot, 'fail.txt');
      fs.writeFileSync(dropFile, 'hello');

      await execFileAsync(
        'bash',
        [LAUNCHER_PATH, '--clipboard-text', 'test clip', dropFile],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            HOME: tmpRoot,
            PORT: String(port),
            AIRBRIDGE_MAC_APPS_DIR: appsDir,
            PATH: `${fakeBin}:${process.env.PATH || ''}`,
          },
        },
      );

      const logPath = path.join(
        tmpRoot,
        'Library',
        'Logs',
        'AirBridge',
        'airbridge.log',
      );
      const logContent = fs.readFileSync(logPath, 'utf8');
      assert.equal(logContent.includes("Upload failed for 'fail.txt'"), true);
      assert.equal(logContent.includes('http_status=500'), true);
      assert.equal(logContent.includes('disk full'), true);
      assert.equal(logContent.includes('Clipboard share failed'), true);
      assert.equal(logContent.includes('http_status=403'), true);
      assert.equal(logContent.includes('clipboard denied'), true);

      const osaContent = fs.readFileSync(osaLog, 'utf8');
      assert.equal(osaContent.includes('AirBridge Upload Failed'), true);
      assert.equal(osaContent.includes('AirBridge Clipboard Error'), true);
      assert.equal(osaContent.includes('https://localhost:5443'), true);
      assert.equal(osaContent.includes(`http://192.168.1.77:${port}`), true);
      assert.equal(osaContent.includes('https://192.168.1.77:5443'), true);
      assert.equal(osaContent.includes(`http://studio.local:${port}`), true);

      const openContent = fs.readFileSync(openLog, 'utf8').trim();
      assert.equal(
        openContent,
        `-a ${path.join(appsDir, 'Google Chrome.app')} http://localhost:${port}`,
      );
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
