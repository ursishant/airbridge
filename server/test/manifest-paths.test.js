const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const manifestPaths = require('../security/manifestPaths');
const { normalizeManifestRelativePath } = manifestPaths;

describe('manifestPaths', () => {
  it('exports only normalizeManifestRelativePath and keeps slash stripping private', () => {
    assert.deepEqual(Object.keys(manifestPaths), [
      'normalizeManifestRelativePath',
    ]);
    assert.equal(typeof normalizeManifestRelativePath, 'function');
    assert.equal(manifestPaths.stripLeadingAndTrailingSlashes, undefined);
  });

  describe('normalizeManifestRelativePath', () => {
    it('returns empty string for non-string, empty, or whitespace-only inputs', () => {
      for (const input of [null, undefined, 123, {}, [], '', '   ', '\t\n']) {
        assert.equal(normalizeManifestRelativePath(input), '');
      }
    });

    it('trims surrounding whitespace on valid paths', () => {
      assert.equal(
        normalizeManifestRelativePath('  docs/report.pdf  '),
        'docs/report.pdf',
      );
      assert.equal(
        normalizeManifestRelativePath('\tphotos/2026/img.png\n'),
        'photos/2026/img.png',
      );
    });

    it('rejects paths containing null bytes', () => {
      assert.equal(normalizeManifestRelativePath('file\0.txt'), '');
      assert.equal(normalizeManifestRelativePath('dir/sub\0/file.txt'), '');
    });

    it('normalizes Windows backslashes to POSIX separators', () => {
      assert.equal(
        normalizeManifestRelativePath('project\\src\\app.js'),
        'project/src/app.js',
      );
      assert.equal(
        normalizeManifestRelativePath('a\\b/c\\d.txt'),
        'a/b/c/d.txt',
      );
    });

    it('rejects absolute POSIX and UNC-style paths', () => {
      assert.equal(normalizeManifestRelativePath('/etc/passwd'), '');
      assert.equal(normalizeManifestRelativePath('/'), '');
      assert.equal(normalizeManifestRelativePath('///a/b.txt'), '');
      assert.equal(normalizeManifestRelativePath('\\absolute\\file.txt'), '');
      assert.equal(normalizeManifestRelativePath('\\\\server\\share\\a'), '');
    });

    it('rejects Windows drive-letter prefixes', () => {
      assert.equal(normalizeManifestRelativePath('C:\\Users\\file.txt'), '');
      assert.equal(normalizeManifestRelativePath('c:/Users/file.txt'), '');
      assert.equal(normalizeManifestRelativePath('D:relative.txt'), '');
    });

    it('rejects parent directory traversal and dot-only paths', () => {
      for (const input of [
        '.',
        './',
        '..',
        '../secret.txt',
        '..\\secret.txt',
        'a/../../secret.txt',
        'a/b/../../../c.txt',
        'a/..',
      ]) {
        assert.equal(
          normalizeManifestRelativePath(input),
          '',
          `expected ${JSON.stringify(input)} to be rejected`,
        );
      }
    });

    it('normalizes benign relative dot segments that stay within the manifest root', () => {
      assert.equal(normalizeManifestRelativePath('./docs/a.txt'), 'docs/a.txt');
      assert.equal(
        normalizeManifestRelativePath('a/b/../c/file.txt'),
        'a/c/file.txt',
      );
    });

    it('strips trailing slashes and collapses redundant slashes', () => {
      assert.equal(normalizeManifestRelativePath('folder/sub/'), 'folder/sub');
      assert.equal(
        normalizeManifestRelativePath('folder///sub//file.txt'),
        'folder/sub/file.txt',
      );
      assert.equal(
        normalizeManifestRelativePath('folder/sub///'),
        'folder/sub',
      );
    });

    it('rejects hidden dot-prefixed segments while allowing non-leading dots', () => {
      for (const hidden of [
        '.env',
        '.git/config',
        'dir/.hidden/file.txt',
        'dir/.DS_Store',
        'dir\\ .secret\\file.txt',
      ]) {
        assert.equal(
          normalizeManifestRelativePath(hidden),
          '',
          `expected ${JSON.stringify(hidden)} to be rejected`,
        );
      }

      assert.equal(normalizeManifestRelativePath('file.txt'), 'file.txt');
      assert.equal(
        normalizeManifestRelativePath('v1.2/archive.tar.gz'),
        'v1.2/archive.tar.gz',
      );
    });
  });
});
