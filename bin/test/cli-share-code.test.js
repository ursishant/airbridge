'use strict';

const { describe, it, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Writable } = require('node:stream');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-cli-share-code-test-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const { parseArgs, getHelpText } = require('../lib/args');
const {
  selectClipboardCommands,
  copyTextToClipboard,
} = require('../lib/clipboard');
const {
  parseShareCode,
  resolveShareCodeAcrossHosts,
} = require('../lib/receive');
const { runCli } = require('../airbridge');
const { server, stateStore } = require('../../server/index');
const {
  clearShareLinks,
  revokeShareLink,
} = require('../../server/security/shareLinks');
const {
  resetShareLinkRateLimiters,
} = require('../../server/routes/shareLinks');

function createCaptureStream() {
  const chunks = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.from(chunk));
      callback();
    },
  });
  stream.isTTY = false;
  stream.getText = () => Buffer.concat(chunks).toString('utf8');
  return stream;
}

function createMockSpawn(behaviorByCommand) {
  const calls = [];
  const spawnImpl = (command, args) => {
    calls.push({ command, args });
    const child = new EventEmitter();
    let written = '';
    child.stdin = new EventEmitter();
    child.stdin.end = (data = '') => {
      written += String(data);
      const behavior = behaviorByCommand[command] || { error: 'ENOENT' };
      setImmediate(() => {
        if (behavior.error) {
          const err = new Error(behavior.error);
          err.code = behavior.error;
          child.emit('error', err);
        } else {
          if (typeof behavior.onWrite === 'function') {
            behavior.onWrite(written);
          }
          child.emit('close', behavior.exitCode ?? 0);
        }
      });
    };
    child.kill = () => {};
    return child;
  };
  return { spawnImpl, calls };
}

beforeEach(() => {
  clearShareLinks();
  resetShareLinkRateLimiters();
});

after(async () => {
  try {
    clearShareLinks();
  } catch {}
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

describe('CLI --code, --no-copy, and clipboard helper unit tests', () => {
  it('parses --code, --no-copy, and --qr-expire overrides', () => {
    const codeOnly = parseArgs(['send', '--code', 'report.pdf']);
    assert.equal(codeOnly.command, 'send');
    assert.equal(codeOnly.code, true);
    assert.equal(codeOnly.qr, false);
    assert.equal(codeOnly.copy, true);
    assert.equal(codeOnly.qrExpireExplicit, false);

    const codeNoCopy = parseArgs([
      'send',
      '--code',
      '--no-copy',
      '--qr-expire',
      '1h',
      'report.pdf',
    ]);
    assert.equal(codeNoCopy.code, true);
    assert.equal(codeNoCopy.copy, false);
    assert.equal(codeNoCopy.qrExpire, '1h');
    assert.equal(codeNoCopy.qrExpireExplicit, true);

    const help = getHelpText();
    assert.match(help, /--code/);
    assert.match(help, /--no-copy/);
    assert.match(help, /share-code/);
  });

  it('selects cross-platform OS clipboard commands and falls back cleanly on headless sessions', async () => {
    assert.deepEqual(selectClipboardCommands('darwin', {}), [
      { command: 'pbcopy', args: [] },
    ]);
    assert.deepEqual(selectClipboardCommands('win32', {}), [
      { command: 'clip.exe', args: [] },
    ]);
    assert.deepEqual(
      selectClipboardCommands('linux', { WAYLAND_DISPLAY: 'wayland-0' }),
      [{ command: 'wl-copy', args: [] }],
    );
    assert.deepEqual(selectClipboardCommands('linux', { DISPLAY: ':0' }), [
      { command: 'xclip', args: ['-selection', 'clipboard'] },
      { command: 'xsel', args: ['--clipboard', '--input'] },
    ]);
    assert.deepEqual(selectClipboardCommands('linux', {}), []);

    // Headless Linux returns copied: false without spawning
    const headlessRes = await copyTextToClipboard(
      'airbridge get 482-amber-fox',
      {
        platform: 'linux',
        env: {},
      },
    );
    assert.equal(headlessRes.copied, false);
    assert.match(headlessRes.reason || '', /No graphical clipboard/i);

    // X11 fallback from missing xclip to xsel
    let captured = '';
    const { spawnImpl, calls } = createMockSpawn({
      xclip: { error: 'ENOENT' },
      xsel: {
        exitCode: 0,
        onWrite: (text) => {
          captured = text;
        },
      },
    });
    const fallbackRes = await copyTextToClipboard(
      'airbridge get 482-amber-fox',
      {
        platform: 'linux',
        env: { DISPLAY: ':0' },
        spawnImpl,
      },
    );
    assert.equal(fallbackRes.copied, true);
    assert.equal(fallbackRes.command, 'xsel');
    assert.equal(captured, 'airbridge get 482-amber-fox');
    assert.deepEqual(
      calls.map((c) => c.command),
      ['xclip', 'xsel'],
    );
  });

  it('parses speakable share codes and rejects vault filenames', () => {
    assert.equal(parseShareCode('482-amber-fox'), '482-amber-fox');
    assert.equal(parseShareCode('  482-AMBER-FOX  '), '482-amber-fox');
    assert.equal(parseShareCode('report.pdf'), null);
    assert.equal(parseShareCode('folder/482-amber-fox'), null);
    assert.equal(parseShareCode('http://127.0.0.1:5050/s/tok'), null);
  });
});

describe('CLI send --code and get <code> end-to-end tests', () => {
  it('sends with --code (15m default, clipboard copy, --no-copy, --json), and receives via mDNS and explicit --host', async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const srcDir = path.join(TEST_ROOT_DIR, 'src');
    const outMdnsDir = path.join(TEST_ROOT_DIR, 'out-mdns');
    const outHostDir = path.join(TEST_ROOT_DIR, 'out-host');
    fs.mkdirSync(srcDir, { recursive: true });
    fs.mkdirSync(outMdnsDir, { recursive: true });
    fs.mkdirSync(outHostDir, { recursive: true });
    const sampleFile = path.join(srcDir, 'report.pdf');
    fs.writeFileSync(sampleFile, 'HELLO-SPEAKABLE-CODE-TRANSFER');

    try {
      // 1. send --code copies receive command by default and uses 15m TTL
      const copiedTexts = [];
      const stdout1 = createCaptureStream();
      const stderr1 = createCaptureStream();
      const exit1 = await runCli(
        ['send', sampleFile, '--code', '--url', baseUrl, '--no-progress'],
        {
          stdout: stdout1,
          stderr: stderr1,
          qrModule: null,
          copyTextToClipboard: async (text) => {
            copiedTexts.push(text);
            return { copied: true, command: 'pbcopy', reason: null };
          },
        },
      );
      assert.equal(exit1, 0, stderr1.getText());
      const out1 = stdout1.getText();
      const codeMatch = /Share code:\s+(\d{3}-[a-z]+-[a-z]+)/.exec(out1);
      assert.ok(codeMatch, `Expected Share code in output:\n${out1}`);
      const code = codeMatch[1];
      assert.match(out1, new RegExp(`Receive:\\s+airbridge get ${code}`));
      assert.match(out1, /Expires in: 15m/);
      assert.match(
        out1,
        new RegExp(`Copied "airbridge get ${code}" to clipboard\\.`),
      );
      assert.deepEqual(copiedTexts, [`airbridge get ${code}`]);

      // 2. get <code> resolves via mDNS discovery without --host or URL
      let discoverCalls = 0;
      const stdoutGetMdns = createCaptureStream();
      const stderrGetMdns = createCaptureStream();
      const exitGetMdns = await runCli(
        ['get', code, '--out', outMdnsDir, '--no-progress'],
        {
          stdout: stdoutGetMdns,
          stderr: stderrGetMdns,
          discoverHostsImpl: async () => {
            discoverCalls += 1;
            return {
              hosts: [{ baseUrl, reachable: true }],
              timeoutMs: 200,
              boundPort: null,
              warning: null,
              errorCode: null,
            };
          },
        },
      );
      assert.equal(exitGetMdns, 0, stderrGetMdns.getText());
      assert.equal(discoverCalls, 1);
      assert.equal(
        fs.readFileSync(path.join(outMdnsDir, 'report.pdf'), 'utf8'),
        'HELLO-SPEAKABLE-CODE-TRANSFER',
      );

      // 3. get <code> with explicit --host and --port skips mDNS discovery
      let discoverCallsExplicit = 0;
      const stdoutGetHost = createCaptureStream();
      const stderrGetHost = createCaptureStream();
      const exitGetHost = await runCli(
        [
          'get',
          code,
          '--host',
          '127.0.0.1',
          '--port',
          String(port),
          '--out',
          outHostDir,
          '--no-progress',
        ],
        {
          stdout: stdoutGetHost,
          stderr: stderrGetHost,
          discoverHostsImpl: async () => {
            discoverCallsExplicit += 1;
            return { hosts: [] };
          },
        },
      );
      assert.equal(exitGetHost, 0, stderrGetHost.getText());
      assert.equal(discoverCallsExplicit, 0);
      assert.equal(
        fs.readFileSync(path.join(outHostDir, 'report.pdf'), 'utf8'),
        'HELLO-SPEAKABLE-CODE-TRANSFER',
      );

      // 4. send --code --no-copy skips clipboard copy
      let noCopyCalled = false;
      const stdoutNoCopy = createCaptureStream();
      const stderrNoCopy = createCaptureStream();
      const exitNoCopy = await runCli(
        [
          'send',
          sampleFile,
          '--code',
          '--no-copy',
          '--url',
          baseUrl,
          '--no-progress',
        ],
        {
          stdout: stdoutNoCopy,
          stderr: stderrNoCopy,
          qrModule: null,
          copyTextToClipboard: async () => {
            noCopyCalled = true;
            return { copied: true, command: 'pbcopy', reason: null };
          },
        },
      );
      assert.equal(exitNoCopy, 0, stderrNoCopy.getText());
      assert.equal(noCopyCalled, false);
      assert.doesNotMatch(stdoutNoCopy.getText(), /Copied .* to clipboard/);

      // 5. Clipboard copy failure is a non-fatal warning
      const stdoutWarn = createCaptureStream();
      const stderrWarn = createCaptureStream();
      const exitWarn = await runCli(
        ['send', sampleFile, '--code', '--url', baseUrl, '--no-progress'],
        {
          stdout: stdoutWarn,
          stderr: stderrWarn,
          qrModule: null,
          copyTextToClipboard: async () => ({
            copied: false,
            command: null,
            reason: 'No graphical clipboard session detected',
          }),
        },
      );
      assert.equal(exitWarn, 0);
      assert.match(
        stderrWarn.getText(),
        /Warning: Could not copy receive command to clipboard/i,
      );

      // 6. send --code --json emits code & receiveCommand and skips clipboard copy
      let jsonCopyCalled = false;
      const stdoutJson = createCaptureStream();
      const stderrJson = createCaptureStream();
      const exitJson = await runCli(
        [
          'send',
          sampleFile,
          '--code',
          '--json',
          '--url',
          baseUrl,
          '--no-progress',
        ],
        {
          stdout: stdoutJson,
          stderr: stderrJson,
          qrModule: null,
          copyTextToClipboard: async () => {
            jsonCopyCalled = true;
            return { copied: true, command: 'pbcopy', reason: null };
          },
        },
      );
      assert.equal(exitJson, 0, stderrJson.getText());
      assert.equal(jsonCopyCalled, false);
      const parsedJson = JSON.parse(stdoutJson.getText());
      assert.ok(parsedJson.shareLink && parsedJson.shareLink.code);
      assert.equal(
        parsedJson.shareLink.receiveCommand,
        `airbridge get ${parsedJson.shareLink.code}`,
      );
      assert.equal(parsedJson.shareLink.expiresIn, '15m');

      // 7. Revoking link causes get <code> to fail with revoked error
      revokeShareLink(parsedJson.shareLink.id, { isHost: true });
      const stdoutRevoked = createCaptureStream();
      const stderrRevoked = createCaptureStream();
      const exitRevoked = await runCli(
        [
          'get',
          parsedJson.shareLink.code,
          '--host',
          '127.0.0.1',
          '--port',
          String(port),
          '--out',
          outHostDir,
          '--no-progress',
        ],
        { stdout: stdoutRevoked, stderr: stderrRevoked },
      );
      assert.equal(exitRevoked, 1);
      assert.match(stderrRevoked.getText(), /revoked/i);

      // 8. mDNS fallback error when no host has the code
      await assert.rejects(
        () =>
          resolveShareCodeAcrossHosts({
            code: '999-amber-fox',
            discoverHostsImpl: async () => ({ hosts: [] }),
            fallbackBaseUrl: null,
          }),
        /pass --host <ip>/i,
      );
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
