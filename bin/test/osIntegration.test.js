'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  SUPPORTED_PLATFORMS,
  escapeXml,
  escapeVbsString,
  escapeDesktopExecArg,
  runExecFile,
  pathExists,
  removeIfExists,
} = require('../lib/osIntegration');

const TMP_ROOT = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-os-integration-'),
);

after(() => {
  try {
    fs.rmSync(TMP_ROOT, { recursive: true, force: true });
  } catch {}
});

describe('osIntegration helpers', () => {
  it('exposes the supported platforms set', () => {
    assert.ok(SUPPORTED_PLATFORMS instanceof Set);
    assert.deepEqual([...SUPPORTED_PLATFORMS].sort(), [
      'darwin',
      'linux',
      'win32',
    ]);
  });

  it('escapes XML special characters and coerces non-string inputs', () => {
    assert.equal(
      escapeXml(`<tag attr="a&b" note='c'>`),
      '&lt;tag attr=&quot;a&amp;b&quot; note=&apos;c&apos;&gt;',
    );
    assert.equal(escapeXml(42), '42');
  });

  it('escapes VBScript double quotes and coerces non-string inputs', () => {
    assert.equal(
      escapeVbsString('C:\\Program Files\\"AirBridge"\\node.exe'),
      'C:\\Program Files\\""AirBridge""\\node.exe',
    );
    assert.equal(escapeVbsString(123), '123');
  });

  it('quotes and escapes desktop Exec arguments', () => {
    assert.equal(
      escapeDesktopExecArg('/opt/my dir/a\\b"c`d$HOME'),
      '"/opt/my dir/a\\\\b\\"c\\`d\\$HOME"',
    );
    assert.equal(escapeDesktopExecArg(8080), '"8080"');
  });

  it('runExecFile passes windowsHide and timeout options and resolves streams', async () => {
    let captured;
    const execFileImpl = (cmd, args, opts, cb) => {
      captured = { cmd, args, opts };
      cb(null, 'ok-out', 'ok-err');
    };

    const result = await runExecFile(execFileImpl, 'systemctl', [
      '--user',
      'daemon-reload',
    ]);

    assert.deepEqual(captured, {
      cmd: 'systemctl',
      args: ['--user', 'daemon-reload'],
      opts: { windowsHide: true, timeout: 10000 },
    });
    assert.deepEqual(result, { stdout: 'ok-out', stderr: 'ok-err' });
  });

  it('runExecFile attaches stdout and stderr on error and timeout', async () => {
    const execErr = new Error('Command timed out');
    execErr.killed = true;
    execErr.signal = 'SIGTERM';

    const execFileImpl = (_cmd, _args, _opts, cb) => {
      cb(execErr, 'partial-out', 'partial-err');
    };

    await assert.rejects(
      () => runExecFile(execFileImpl, 'launchctl', ['load', '/tmp/test.plist']),
      (err) => {
        assert.equal(err, execErr);
        assert.equal(err.stdout, 'partial-out');
        assert.equal(err.stderr, 'partial-err');
        return true;
      },
    );
  });

  it('pathExists detects files, directories, symlinks, and missing paths', async () => {
    const filePath = path.join(TMP_ROOT, 'exists.txt');
    const dirPath = path.join(TMP_ROOT, 'exists-dir');
    const brokenLinkPath = path.join(TMP_ROOT, 'broken-link');
    const missingPath = path.join(TMP_ROOT, 'does-not-exist');

    fs.writeFileSync(filePath, 'hello', 'utf8');
    fs.mkdirSync(dirPath);
    fs.symlinkSync(missingPath, brokenLinkPath);

    assert.equal(await pathExists(filePath), true);
    assert.equal(await pathExists(dirPath), true);
    assert.equal(await pathExists(brokenLinkPath), true);
    assert.equal(await pathExists(missingPath), false);
  });

  it('removeIfExists returns false for ENOENT in both modes', async () => {
    const missingPath = path.join(TMP_ROOT, 'missing-target');
    assert.equal(await removeIfExists(missingPath), false);
    assert.equal(await removeIfExists(missingPath, { recursive: true }), false);
  });

  it('removeIfExists removes files non-recursively by default and rejects on directories', async () => {
    const filePath = path.join(TMP_ROOT, 'single-file.txt');
    const dirPath = path.join(TMP_ROOT, 'non-recursive-dir');
    fs.writeFileSync(filePath, 'content', 'utf8');
    fs.mkdirSync(dirPath);

    assert.equal(await removeIfExists(filePath), true);
    assert.equal(fs.existsSync(filePath), false);

    await assert.rejects(
      () => removeIfExists(dirPath),
      (err) => {
        assert.ok(
          err && (err.code === 'ERR_FS_EISDIR' || err.code === 'EISDIR'),
          `Expected directory removal error, got ${err && err.code}`,
        );
        return true;
      },
    );
    assert.equal(fs.existsSync(dirPath), true);
  });

  it('removeIfExists removes nested directories when recursive is true', async () => {
    const dirPath = path.join(TMP_ROOT, 'recursive-dir');
    const nestedDir = path.join(dirPath, 'Contents');
    const nestedFile = path.join(nestedDir, 'Info.plist');
    fs.mkdirSync(nestedDir, { recursive: true });
    fs.writeFileSync(nestedFile, '<plist/>', 'utf8');

    assert.equal(await removeIfExists(dirPath, { recursive: true }), true);
    assert.equal(fs.existsSync(dirPath), false);
  });

  it('removeIfExists rethrows non-ENOENT lstat errors', async () => {
    const regularFile = path.join(TMP_ROOT, 'regular-file');
    fs.writeFileSync(regularFile, 'data', 'utf8');
    const invalidChildPath = path.join(regularFile, 'child');

    await assert.rejects(
      () => removeIfExists(invalidChildPath),
      (err) => {
        assert.equal(err.code, 'ENOTDIR');
        return true;
      },
    );
  });
});
