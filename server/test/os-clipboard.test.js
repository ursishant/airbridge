const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const fs = require('node:fs');
const { execFileSync, spawnSync } = require('node:child_process');
const {
  buildMacUtf8Env,
  parseMacClipboardSnapshotOutput,
  pollOsClipboardSnapshot,
  readOsClipboard,
  readOsClipboardImage,
  writeOsClipboard,
} = require('../lib/osClipboard');

// Valid 1x1 PNG bytes
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8cf000000040001f61738550000000049454e44ae426082',
  'hex'
);

describe('osClipboard UTF-8 handling', () => {
  it('forces UTF-8 locale env vars on macOS even when caller env has none', () => {
    const env = buildMacUtf8Env({ PATH: '/usr/bin:/bin' });
    assert.equal(env.PATH, '/usr/bin:/bin');
    assert.equal(env.LANG, 'en_US.UTF-8');
    assert.equal(env.LC_CTYPE, 'UTF-8');
  });

  it('passes UTF-8 env and utf8 encoding to pbpaste and pbcopy on darwin', async () => {
    let capturedRead = null;
    const text = await readOsClipboard({
      platform: 'darwin',
      env: { PATH: '/usr/bin:/bin' },
      execFile: (cmd, args, opts, cb) => {
        capturedRead = { cmd, args, opts };
        cb(null, 'You\u2019re welcome! Glad it helped \uD83D\uDE0A');
      },
    });
    assert.equal(text, 'You\u2019re welcome! Glad it helped \uD83D\uDE0A');
    assert.equal(capturedRead.cmd, 'pbpaste');
    assert.equal(capturedRead.opts.encoding, 'utf8');
    assert.equal(capturedRead.opts.env.LANG, 'en_US.UTF-8');
    assert.equal(capturedRead.opts.env.LC_CTYPE, 'UTF-8');

    let capturedWrite = null;
    writeOsClipboard('You\u2019re welcome! Glad it helped \uD83D\uDE0A', {
      platform: 'darwin',
      env: { PATH: '/usr/bin:/bin' },
      spawn: (cmd, args, opts) => {
        capturedWrite = { cmd, args, opts, endArgs: null };
        return {
          on() {},
          stdin: {
            on() {},
            end: (...endArgs) => {
              capturedWrite.endArgs = endArgs;
            },
          },
        };
      },
    });
    assert.equal(capturedWrite.cmd, 'pbcopy');
    assert.equal(capturedWrite.opts.env.LANG, 'en_US.UTF-8');
    assert.equal(capturedWrite.opts.env.LC_CTYPE, 'UTF-8');
    assert.deepEqual(capturedWrite.endArgs, ['You\u2019re welcome! Glad it helped \uD83D\uDE0A', 'utf8']);
  });

  it('round-trips smart quotes, emojis, and non-ASCII text on macOS find pasteboard when env lacks LANG', { skip: process.platform !== 'darwin' }, () => {
    const existing = execFileSync('pbpaste', ['-pboard', 'find']);
    if (existing.length > 0) return;

    const sample = 'You\u2019re welcome! Glad it helped \uD83D\uDE0A \u0928\u092E\u0938\u094D\u0924\u0947';
    const utf8Env = buildMacUtf8Env({ PATH: process.env.PATH });
    try {
      spawnSync('pbcopy', ['-pboard', 'find'], {
        input: Buffer.from(sample, 'utf8'),
        env: utf8Env,
      });
      const readBack = execFileSync('pbpaste', ['-pboard', 'find'], {
        encoding: 'utf8',
        env: utf8Env,
      });
      assert.equal(readBack, sample);
    } finally {
      spawnSync('pbcopy', ['-pboard', 'find'], { input: Buffer.alloc(0) });
    }
  });
});

describe('pollOsClipboardSnapshot and macOS image descriptor reuse', () => {
  it('parses macOS snapshot output preserving UTF-8 text, multiline content, and image descriptors', () => {
    const textOnly = parseMacClipboardSnapshotOutput('\nYou\u2019re welcome!\nLine 2 \uD83D\uDE0A\n');
    assert.equal(textOnly.text, 'You\u2019re welcome!\nLine 2 \uD83D\uDE0A');
    assert.equal(textOnly.imageSignature, '');
    assert.equal(textOnly.imageDescriptor, null);

    const trailingNewline = parseMacClipboardSnapshotOutput('\nhello\n\n');
    assert.equal(trailingNewline.text, 'hello\n');
    assert.equal(trailingNewline.imageSignature, '');

    const imageOnly = parseMacClipboardSnapshotOutput('«class PNGf», 14230\n\n');
    assert.equal(imageOnly.text, '');
    assert.equal(imageOnly.imageSignature, 'PNGf:14230');
    assert.deepEqual(imageOnly.imageDescriptor, {
      appleClass: 'PNGf',
      ext: 'png',
      mimeType: 'image/png',
      size: 14230,
      signature: 'PNGf:14230',
    });

    const empty = parseMacClipboardSnapshotOutput('');
    assert.deepEqual(empty, { text: '', imageSignature: '', imageDescriptor: null });
  });

  it('spawns a single osascript subprocess with UTF-8 env on macOS', async () => {
    const calls = [];
    const snapshot = await pollOsClipboardSnapshot({
      platform: 'darwin',
      env: { PATH: '/usr/bin:/bin' },
      execFile: (cmd, args, opts, cb) => {
        calls.push({ cmd, args, opts });
        cb(null, '«class TIFF», 99000\nSmart \u201Cquote\u201D \uD83D\uDE0A\n');
      },
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].cmd, 'osascript');
    assert.equal(calls[0].opts.encoding, 'utf8');
    assert.equal(calls[0].opts.env.LANG, 'en_US.UTF-8');
    assert.equal(calls[0].opts.env.LC_CTYPE, 'UTF-8');
    assert.equal(snapshot.text, 'Smart \u201Cquote\u201D \uD83D\uDE0A');
    assert.equal(snapshot.imageSignature, 'TIFF:99000');
    assert.equal(snapshot.imageDescriptor.appleClass, 'TIFF');
  });

  it('spawns a single powershell -STA -NoProfile subprocess with UTF-8 JSON output on Windows', async () => {
    const calls = [];
    const snapshot = await pollOsClipboardSnapshot({
      platform: 'win32',
      env: { PATH: 'C:\\Windows\\System32' },
      execFile: (cmd, args, opts, cb) => {
        calls.push({ cmd, args, opts });
        cb(null, JSON.stringify({
          text: 'Hello \u2019 \uD83D\uDE0A',
          imageSignature: 'WIN:1920x1080:b96b3caa-0728-11d3-9d7b-0000f81ef32e',
        }));
      },
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].cmd, 'powershell');
    assert.equal(calls[0].args[0], '-STA');
    assert.equal(calls[0].args[1], '-NoProfile');
    assert.match(calls[0].args[3], /\[Console\]::OutputEncoding = \[System\.Text\.Encoding\]::UTF8/);
    assert.equal(calls[0].opts.encoding, 'utf8');
    assert.equal(snapshot.text, 'Hello \u2019 \uD83D\uDE0A');
    assert.equal(snapshot.imageSignature, 'WIN:1920x1080:b96b3caa-0728-11d3-9d7b-0000f81ef32e');
    assert.equal(snapshot.imageDescriptor, null);
  });

  it('performs zero subprocess spawns on Linux', async () => {
    let spawned = 0;
    const snapshot = await pollOsClipboardSnapshot({
      platform: 'linux',
      execFile: () => {
        spawned++;
      },
    });
    assert.equal(spawned, 0);
    assert.deepEqual(snapshot, { text: '', imageSignature: '', imageDescriptor: null });
  });

  it('skips duplicate osascript clipboard info spawn when imageDescriptor is passed to readOsClipboardImage on macOS', async () => {
    const calls = [];
    const descriptor = {
      appleClass: 'PNGf',
      ext: 'png',
      mimeType: 'image/png',
      size: TINY_PNG.length,
      signature: `PNGf:${TINY_PNG.length}`,
    };

    const result = await readOsClipboardImage({
      platform: 'darwin',
      env: { PATH: '/usr/bin:/bin' },
      imageDescriptor: descriptor,
      execFile: (cmd, args, opts, cb) => {
        calls.push({ cmd, args, opts });
        if (cmd === 'osascript' && args[1] === 'clipboard info') {
          return cb(new Error('Should not run duplicate clipboard info'));
        }
        const targetPath = args[args.length - 1];
        fs.writeFileSync(targetPath, TINY_PNG);
        cb(null, '', '');
      },
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].cmd, 'osascript');
    assert.match(calls[0].args[1], /«class PNGf»/);
    assert.ok(result);
    assert.equal(result.mimeType, 'image/png');
    assert.equal(result.signature, descriptor.signature);
    assert.equal(result.buffer.equals(TINY_PNG), true);
  });

  it('skips duplicate clipboard info spawn for TIFF and converts via sips when imageDescriptor is passed', async () => {
    const calls = [];
    const descriptor = {
      appleClass: 'TIFF',
      ext: 'tiff',
      mimeType: 'image/tiff',
      size: 2048,
      signature: 'TIFF:2048',
    };

    const result = await readOsClipboardImage({
      platform: 'darwin',
      env: { PATH: '/usr/bin:/bin' },
      imageDescriptor: descriptor,
      execFile: (cmd, args, opts, cb) => {
        calls.push({ cmd, args, opts });
        if (cmd === 'osascript') {
          const targetPath = args[args.length - 1];
          fs.writeFileSync(targetPath, Buffer.from('fake-tiff'));
          return cb(null, '', '');
        }
        if (cmd === '/usr/bin/sips') {
          const outPath = args[args.length - 1];
          fs.writeFileSync(outPath, TINY_PNG);
          return cb(null, '', '');
        }
        cb(new Error(`Unexpected command: ${cmd}`));
      },
    });

    assert.equal(calls.length, 2);
    assert.equal(calls[0].cmd, 'osascript');
    assert.equal(calls[1].cmd, '/usr/bin/sips');
    assert.ok(result);
    assert.equal(result.mimeType, 'image/png');
    assert.equal(result.signature, 'TIFF:2048');
  });
});
