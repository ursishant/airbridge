import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  encodeVaultPathSegments,
  mapFolderManifestEntries,
  prefixUploadRelativePaths,
  removeFolderBrowserEntry,
  validateSubfolderName,
} from '../src/utils/folderBrowserPaths.ts';

describe('folderBrowserPaths', () => {
  describe('encodeVaultPathSegments', () => {
    it('encodes each segment separately while preserving forward slashes', () => {
      assert.equal(
        encodeVaultPathSegments('My Photos/Sub Folder/photo #1 (final).jpg'),
        'My%20Photos/Sub%20Folder/photo%20%231%20(final).jpg'
      );
      assert.equal(encodeVaultPathSegments('/leading/trailing/'), 'leading/trailing');
      assert.equal(encodeVaultPathSegments('a\\b\\c file.txt'), 'a/b/c%20file.txt');
    });
  });

  describe('prefixUploadRelativePaths', () => {
    it('prepends the active folder or subfolder prefix to each relativePath', () => {
      const fakeFileA = { name: 'a.txt', size: 10 } as File;
      const fakeFileB = { name: 'b.txt', size: 20 } as File;

      const prefixed = prefixUploadRelativePaths(
        [
          { file: fakeFileA, relativePath: 'a.txt' },
          { file: fakeFileB, relativePath: 'nested/b.txt' },
        ],
        'Photos/Raw'
      );

      assert.equal(prefixed.length, 2);
      assert.equal(prefixed[0].relativePath, 'Photos/Raw/a.txt');
      assert.equal(prefixed[1].relativePath, 'Photos/Raw/nested/b.txt');
    });

    it('normalizes slashes on prefix and item paths', () => {
      const fakeFile = { name: 'doc.pdf', size: 5 } as File;
      const prefixed = prefixUploadRelativePaths(
        [{ file: fakeFile, relativePath: '/doc.pdf' }],
        '/Docs/'
      );
      assert.equal(prefixed[0].relativePath, 'Docs/doc.pdf');
    });
  });

  describe('validateSubfolderName', () => {
    it('accepts valid folder names and trims surrounding whitespace', () => {
      assert.deepEqual(validateSubfolderName('  Raw Photos  '), { ok: true, name: 'Raw Photos' });
      assert.deepEqual(validateSubfolderName('2026-Q4'), { ok: true, name: '2026-Q4' });
    });

    it('rejects empty, dot-prefixed, traversal, slash, and reserved names', () => {
      assert.deepEqual(validateSubfolderName('   '), { ok: false, error: 'required' });
      assert.deepEqual(validateSubfolderName('..'), { ok: false, error: 'noLeadingDot' });
      assert.deepEqual(validateSubfolderName('.hidden'), { ok: false, error: 'noLeadingDot' });
      assert.deepEqual(validateSubfolderName('a/b'), { ok: false, error: 'noSlashes' });
      assert.deepEqual(validateSubfolderName('a\\b'), { ok: false, error: 'noSlashes' });
      assert.deepEqual(validateSubfolderName('CON'), { ok: false, error: 'invalid' });
      assert.deepEqual(validateSubfolderName('trailing.'), { ok: false, error: 'invalid' });
      assert.deepEqual(validateSubfolderName('a'.repeat(256)), { ok: false, error: 'tooLong' });
    });
  });

  describe('mapFolderManifestEntries', () => {
    it('maps nested subdirectories before regular files and deduplicates directories', () => {
      const items = mapFolderManifestEntries({
        folderName: 'Photos',
        totalBytes: 150,
        directories: [
          { relativePath: 'empty-sub' },
          { relativePath: '/empty-sub/' },
          { relativePath: 'nested/deep' },
        ],
        files: [
          { relativePath: 'cover.png', size: 150, url: '/api/files/Photos/cover.png' },
        ],
      });

      assert.equal(items.length, 3);
      assert.deepEqual(items[0], {
        name: 'empty-sub',
        size: 0,
        path: '',
        isDirectory: true,
      });
      assert.deepEqual(items[1], {
        name: 'nested/deep',
        size: 0,
        path: '',
        isDirectory: true,
      });
      assert.deepEqual(items[2], {
        name: 'cover.png',
        size: 150,
        path: '/api/files/Photos/cover.png',
        isDirectory: false,
      });
    });
  });

  describe('removeFolderBrowserEntry', () => {
    it('removes a single file and updates totalBytes', () => {
      const result = removeFolderBrowserEntry(
        [
          { name: 'sub', size: 0, path: '', isDirectory: true },
          { name: 'a.txt', size: 100, path: '/api/files/F/a.txt', isDirectory: false },
          { name: 'sub/b.txt', size: 250, path: '/api/files/F/sub/b.txt', isDirectory: false },
        ],
        'a.txt',
        false
      );
      assert.equal(result.files.length, 2);
      assert.equal(result.totalBytes, 250);
    });

    it('removes a directory and all its nested descendants and recalculates totalBytes', () => {
      const result = removeFolderBrowserEntry(
        [
          { name: 'sub', size: 0, path: '', isDirectory: true },
          { name: 'sub/inner', size: 0, path: '', isDirectory: true },
          { name: 'sub/b.txt', size: 250, path: '/api/files/F/sub/b.txt', isDirectory: false },
          { name: 'sub2/c.txt', size: 40, path: '/api/files/F/sub2/c.txt', isDirectory: false },
        ],
        'sub',
        true
      );
      assert.equal(result.files.length, 1);
      assert.equal(result.files[0].name, 'sub2/c.txt');
      assert.equal(result.totalBytes, 40);
    });
  });
});
