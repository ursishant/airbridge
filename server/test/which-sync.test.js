'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { whichSync } = require('../lib/whichSync');

function createFile(filePath, { executable = true } = {}) {
  fs.writeFileSync(filePath, '#!/bin/sh\nexit 0\n', 'utf8');
  fs.chmodSync(filePath, executable ? 0o755 : 0o644);
  return filePath;
}

describe('whichSync', () => {
  let tmpDir;
  let originalPath;
  let originalPathext;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-which-sync-'));
    originalPath = process.env.PATH;
    originalPathext = process.env.PATHEXT;
  });

  afterEach(() => {
    if (originalPath === undefined) {
      delete process.env.PATH;
    } else {
      process.env.PATH = originalPath;
    }
    if (originalPathext === undefined) {
      delete process.env.PATHEXT;
    } else {
      process.env.PATHEXT = originalPathext;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('returns null for empty or non-string binary names', () => {
    assert.equal(whichSync(''), null);
    assert.equal(whichSync(null), null);
    assert.equal(whichSync(undefined), null);
    assert.equal(whichSync(123), null);
    assert.equal(whichSync({}), null);
    assert.equal(whichSync(['ls']), null);
  });

  it('resolves executable absolute paths and returns null for missing or non-executable ones', () => {
    const execPath = createFile(path.join(tmpDir, 'abs-tool'), {
      executable: true,
    });
    const missingPath = path.join(tmpDir, 'missing-tool');

    process.env.PATH = '';
    assert.equal(whichSync(execPath), execPath);
    assert.equal(whichSync(missingPath), null);

    if (process.platform !== 'win32') {
      const nonExecPath = createFile(path.join(tmpDir, 'non-exec-tool'), {
        executable: false,
      });
      assert.equal(whichSync(nonExecPath), null);
    }
  });

  it('scans PATH directories in order using path.delimiter and skips missing or non-executable entries', () => {
    const dirA = path.join(tmpDir, 'bin-a');
    const dirB = path.join(tmpDir, 'bin-b');
    fs.mkdirSync(dirA);
    fs.mkdirSync(dirB);

    const firstTool = createFile(path.join(dirA, 'shared-tool'), {
      executable: true,
    });
    createFile(path.join(dirB, 'shared-tool'), { executable: true });
    const secondOnlyTool = createFile(path.join(dirB, 'second-only'), {
      executable: true,
    });

    process.env.PATH = [
      '',
      path.join(tmpDir, 'does-not-exist'),
      dirA,
      dirB,
      '',
    ].join(path.delimiter);

    assert.equal(whichSync('shared-tool', { platform: 'linux' }), firstTool);
    assert.equal(
      whichSync('second-only', { platform: 'linux' }),
      secondOnlyTool,
    );
    assert.equal(whichSync('not-found-anywhere', { platform: 'linux' }), null);

    if (process.platform !== 'win32') {
      createFile(path.join(dirA, 'fallback-tool'), { executable: false });
      const executableFallback = createFile(path.join(dirB, 'fallback-tool'), {
        executable: true,
      });
      assert.equal(
        whichSync('fallback-tool', { platform: 'linux' }),
        executableFallback,
      );
    }

    process.env.PATH = '';
    assert.equal(whichSync('shared-tool', { platform: 'linux' }), null);
  });

  it('expands PATHEXT extensions when platform override is win32', () => {
    const binDir = path.join(tmpDir, 'win-bin');
    fs.mkdirSync(binDir);

    const cmdFile = createFile(path.join(binDir, 'helper.CMD'), {
      executable: true,
    });
    const customExtFile = createFile(path.join(binDir, 'script.PS1'), {
      executable: true,
    });

    process.env.PATH = binDir;
    delete process.env.PATHEXT;

    // Default PATHEXT (.EXE;.CMD;.BAT) resolves .CMD on win32 override
    assert.equal(whichSync('helper', { platform: 'win32' }), cmdFile);
    // Non-win32 platforms do not append PATHEXT extensions
    assert.equal(whichSync('helper', { platform: 'linux' }), null);
    assert.equal(whichSync('helper', { platform: 'darwin' }), null);

    // Custom PATHEXT is honored in order on win32 override
    process.env.PATHEXT = '.PS1;.CMD';
    assert.equal(whichSync('script', { platform: 'win32' }), customExtFile);
    assert.equal(whichSync('helper', { platform: 'win32' }), cmdFile);
  });
});
