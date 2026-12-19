const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const filenameRules = require('../security/filenameRules');
const securityLayer = require('../security');
const { validatePreflightRename } = require('../lib/uploadPreflight');

const {
  WINDOWS_RESERVED_NAME_RE,
  ASCII_CONTROL_CHARS_RE,
  sanitizeFilenameSegment,
  validateFilenameSegment,
} = filenameRules;

describe('security/filenameRules exports', () => {
  it('re-exports identical references through server/security/index.js', () => {
    for (const [key, val] of Object.entries(filenameRules)) {
      assert.strictEqual(securityLayer[key], val, `Expected security/${key} to match security/filenameRules`);
    }
  });

  it('exports stateless regexes without global flag', () => {
    assert.equal(WINDOWS_RESERVED_NAME_RE instanceof RegExp, true);
    assert.equal(WINDOWS_RESERVED_NAME_RE.global, false);
    assert.equal(ASCII_CONTROL_CHARS_RE instanceof RegExp, true);
    assert.equal(ASCII_CONTROL_CHARS_RE.global, false);

    // Repeated .test() calls remain deterministic
    assert.equal(ASCII_CONTROL_CHARS_RE.test('a\x00b'), true);
    assert.equal(ASCII_CONTROL_CHARS_RE.test('a\x00b'), true);
    assert.equal(ASCII_CONTROL_CHARS_RE.test('normal.txt'), false);
  });
});

describe('sanitizeFilenameSegment', () => {
  it('preserves normal filenames and interior dots', () => {
    assert.equal(sanitizeFilenameSegment('notes.txt'), 'notes.txt');
    assert.equal(sanitizeFilenameSegment('archive.tar.gz'), 'archive.tar.gz');
    assert.equal(sanitizeFilenameSegment('report 2026 (final).pdf'), 'report 2026 (final).pdf');
  });

  it('replaces all ASCII control characters with underscores', () => {
    assert.equal(sanitizeFilenameSegment('bad\x00file.txt'), 'bad_file.txt');
    assert.equal(sanitizeFilenameSegment('a\x01\x1fb\x7fc.txt'), 'a__b_c.txt');
    assert.equal(sanitizeFilenameSegment('line\nbreak\r.txt'), 'line_break_.txt');
  });

  it('trims whitespace and strips trailing dots and spaces', () => {
    assert.equal(sanitizeFilenameSegment('  report.txt  '), 'report.txt');
    assert.equal(sanitizeFilenameSegment('report.txt. '), 'report.txt');
    assert.equal(sanitizeFilenameSegment('report.txt...  '), 'report.txt');
  });

  it('falls back to "file" for empty, nullish, whitespace, or dot-only segments', () => {
    for (const input of ['', '   ', '.', '..', '...', '. . ', null, undefined]) {
      assert.equal(sanitizeFilenameSegment(input), 'file', `Expected ${JSON.stringify(input)} -> "file"`);
    }
  });

  it('prefixes hidden dot-prefixed names with an underscore', () => {
    assert.equal(sanitizeFilenameSegment('.env'), '_.env');
    assert.equal(sanitizeFilenameSegment('.git'), '_.git');
    assert.equal(sanitizeFilenameSegment('  .htaccess. '), '_.htaccess');
    assert.equal(sanitizeFilenameSegment('..hidden'), '_..hidden');
  });

  it('prefixes Windows reserved device names regardless of case or extension', () => {
    const reserved = [
      'CON', 'con', 'con.txt',
      'PRN', 'prn.tar.gz',
      'AUX', 'aux.log',
      'NUL', 'nul.txt',
      'COM1', 'com9.log',
      'LPT1', 'lpt9.pdf',
    ];
    for (const name of reserved) {
      assert.equal(sanitizeFilenameSegment(name), `_${name}`);
    }
    assert.equal(sanitizeFilenameSegment('  CON. . '), '_CON');

    // Non-reserved similar names are untouched
    for (const allowed of ['COM0', 'LPT0', 'COM10', 'LPT10', 'console.txt', 'null.txt']) {
      assert.equal(sanitizeFilenameSegment(allowed), allowed);
    }
  });
});

describe('validateFilenameSegment', () => {
  it('accepts valid names and trims by default', () => {
    assert.deepEqual(validateFilenameSegment('notes.txt'), { ok: true, name: 'notes.txt' });
    assert.deepEqual(validateFilenameSegment('  report_v2.pdf  '), { ok: true, name: 'report_v2.pdf' });
    assert.deepEqual(validateFilenameSegment('a'.repeat(255)), { ok: true, name: 'a'.repeat(255) });
  });

  it('rejects non-string, empty, and overlong names', () => {
    for (const invalid of [null, undefined, 123, {}, []]) {
      assert.equal(validateFilenameSegment(invalid).ok, false);
    }
    assert.equal(validateFilenameSegment('').ok, false);
    assert.equal(validateFilenameSegment('   ').ok, false);
    assert.equal(validateFilenameSegment('a'.repeat(256)).ok, false);
  });

  it('rejects path separators, null bytes, and ASCII control characters', () => {
    for (const invalid of ['sub/file.txt', 'sub\\file.txt', 'bad\x00file.txt', 'bad\x07file.txt', 'bad\nfile.txt', 'bad\x7ffile.txt']) {
      assert.equal(validateFilenameSegment(invalid).ok, false, `Expected rejection for ${JSON.stringify(invalid)}`);
    }
  });

  it('rejects dot-only and hidden dot-prefixed names', () => {
    for (const invalid of ['.', '..', '.env', '.git', ' .secret']) {
      assert.equal(validateFilenameSegment(invalid).ok, false, `Expected rejection for ${JSON.stringify(invalid)}`);
    }
  });

  it('rejects trailing dots and (when trim is false) trailing spaces', () => {
    assert.equal(validateFilenameSegment('file.').ok, false);
    assert.equal(validateFilenameSegment('file.txt.').ok, false);
    assert.equal(validateFilenameSegment('dir ', { trim: false }).ok, false);
    assert.equal(validateFilenameSegment('  ', { trim: false }).ok, false);
  });

  it('rejects Windows reserved names and allows similar non-reserved names', () => {
    for (const reserved of ['CON', 'prn.txt', 'AUX', 'nul', 'com1', 'COM9.bin', 'lpt1', 'LPT9.txt']) {
      assert.equal(validateFilenameSegment(reserved).ok, false, `Expected rejection for ${reserved}`);
    }
    for (const allowed of ['COM0', 'LPT0', 'COM10', 'console.txt', 'null.json']) {
      assert.deepEqual(validateFilenameSegment(allowed), { ok: true, name: allowed });
    }
  });
});

describe('validatePreflightRename delegation to filenameRules', () => {
  it('validates single-segment and nested relative renames via filenameRules', () => {
    assert.deepEqual(validatePreflightRename('folder/old.txt', 'new.txt'), {
      ok: true,
      relativePath: 'folder/new.txt',
    });
    assert.deepEqual(validatePreflightRename('old.txt', 'nested/sub/new.txt'), {
      ok: true,
      relativePath: 'nested/sub/new.txt',
    });

    assert.equal(validatePreflightRename('old.txt', '.env').ok, false);
    assert.equal(validatePreflightRename('old.txt', 'file.').ok, false);
    assert.equal(validatePreflightRename('old.txt', 'CON.txt').ok, false);
    assert.equal(validatePreflightRename('old.txt', 'dir /file.txt').ok, false);
    assert.equal(validatePreflightRename('old.txt', 'dir/nul.txt').ok, false);
    assert.equal(validatePreflightRename('old.txt', 'bad\x07name.txt').ok, false);
    assert.equal(validatePreflightRename('old.txt', 'a'.repeat(256)).ok, false);
  });
});
