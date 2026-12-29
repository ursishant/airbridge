const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { HierarchicalPathMap } = require('../lib/hierarchicalPathMap');
const { normalizeTargetedFileKey } = require('../lib/stateStore');

describe('HierarchicalPathMap', () => {
  it('requires a normalizeKey function at construction time', () => {
    assert.throws(() => new HierarchicalPathMap(), TypeError);
    assert.throws(() => new HierarchicalPathMap(null), TypeError);
    assert.throws(() => new HierarchicalPathMap({}), TypeError);

    const byFn = new HierarchicalPathMap((k) => normalizeTargetedFileKey(k));
    const byObj = new HierarchicalPathMap({
      normalizeKey: (k) => normalizeTargetedFileKey(k),
    });
    assert.equal(byFn.size, 0);
    assert.equal(byObj.size, 0);
  });

  it('delegates Map-compatible accessors and iterators', () => {
    const map = new HierarchicalPathMap((k) => normalizeTargetedFileKey(k));
    assert.equal(map.set('a.txt', 1), map);
    map.set('dir/b.txt', 2);

    assert.equal(map.size, 2);
    assert.equal(map.has('a.txt'), true);
    assert.equal(map.has('missing.txt'), false);
    assert.equal(map.get('a.txt'), 1);
    assert.equal(map.get('dir/b.txt'), 2);

    assert.deepEqual(Array.from(map.keys()), ['a.txt', 'dir/b.txt']);
    assert.deepEqual(Array.from(map.values()), [1, 2]);
    assert.deepEqual(Array.from(map.entries()), [
      ['a.txt', 1],
      ['dir/b.txt', 2],
    ]);
    assert.deepEqual(Array.from(map), [
      ['a.txt', 1],
      ['dir/b.txt', 2],
    ]);

    assert.equal(map.delete('a.txt'), true);
    assert.equal(map.delete('a.txt'), false);
    assert.equal(map.size, 1);

    map.clear();
    assert.equal(map.size, 0);
  });

  it('deletes exact keys and nested descendants while preserving sibling prefixes', () => {
    const map = new HierarchicalPathMap((k) => normalizeTargetedFileKey(k));
    map.set('docs/a.txt', { id: 1 });
    map.set('folder/sub/b.txt', { id: 2 });
    map.set('folder/c.txt', { id: 3 });
    map.set('folder_sibling/d.txt', { id: 4 });
    map.set('keep/e.txt', { id: 5 });

    const deleted = [];
    const removed = map.deletePaths(['docs/a.txt', 'folder/', 'missing.txt'], {
      onDelete: (key, value) => deleted.push([key, value.id]),
    });

    assert.equal(removed, true);
    assert.deepEqual(deleted, [
      ['docs/a.txt', 1],
      ['folder/sub/b.txt', 2],
      ['folder/c.txt', 3],
    ]);
    assert.equal(map.has('docs/a.txt'), false);
    assert.equal(map.has('folder/sub/b.txt'), false);
    assert.equal(map.has('folder/c.txt'), false);
    assert.deepEqual(map.get('folder_sibling/d.txt'), { id: 4 });
    assert.deepEqual(map.get('keep/e.txt'), { id: 5 });

    // Empty, non-iterable, string, and unmatched inputs return false cleanly
    assert.equal(map.deletePaths([]), false);
    assert.equal(map.deletePaths(null), false);
    assert.equal(map.deletePaths('keep/e.txt'), false);
    assert.equal(map.deletePaths(['../invalid', '']), false);
    assert.equal(map.deletePaths(['does-not-exist']), false);
    assert.equal(map.size, 2);
  });

  it('renames direct entries and nested prefixes with default LRU refresh', () => {
    const map = new HierarchicalPathMap((k) => normalizeTargetedFileKey(k));
    map.set('folder', 'dir-entry');
    map.set('folder/a.txt', 'a');
    map.set('folder/nested/b.txt', 'b');
    map.set('folder_sibling/c.txt', 'sibling');
    map.set('renamed/a.txt', 'stale-target');
    map.set('keep.txt', 'keep');

    const migrated = map.renamePrefix('folder', 'renamed');
    assert.equal(migrated, true);

    assert.equal(map.has('folder'), false);
    assert.equal(map.has('folder/a.txt'), false);
    assert.equal(map.has('folder/nested/b.txt'), false);

    assert.equal(map.get('renamed'), 'dir-entry');
    assert.equal(map.get('renamed/a.txt'), 'a');
    assert.equal(map.get('renamed/nested/b.txt'), 'b');
    assert.equal(map.get('folder_sibling/c.txt'), 'sibling');
    assert.equal(map.get('keep.txt'), 'keep');

    // Migrated entries should be refreshed to the end of iteration order (LRU)
    assert.deepEqual(Array.from(map.keys()), [
      'folder_sibling/c.txt',
      'keep.txt',
      'renamed',
      'renamed/a.txt',
      'renamed/nested/b.txt',
    ]);

    // Invalid, equal, or unmatched renames return false
    assert.equal(map.renamePrefix('', 'other'), false);
    assert.equal(map.renamePrefix('renamed', 'renamed'), false);
    assert.equal(map.renamePrefix('missing', 'target'), false);
  });

  it('supports custom writeEntry merge hooks during renamePrefix', () => {
    const map = new HierarchicalPathMap((k) => normalizeTargetedFileKey(k));
    map.set('src/file.txt', { tags: ['from-src'] });
    map.set('dst/file.txt', { tags: ['existing-dst'] });
    map.set('src/only.txt', { tags: ['only-src'] });

    const seen = [];
    const migrated = map.renamePrefix('src', 'dst', {
      writeEntry: (targetKey, incoming, existing) => {
        seen.push({ targetKey, incoming, existing });
        map.set(
          targetKey,
          existing ? { tags: [...existing.tags, ...incoming.tags] } : incoming,
        );
      },
    });

    assert.equal(migrated, true);
    assert.equal(map.has('src/file.txt'), false);
    assert.equal(map.has('src/only.txt'), false);
    assert.deepEqual(map.get('dst/file.txt'), {
      tags: ['existing-dst', 'from-src'],
    });
    assert.deepEqual(map.get('dst/only.txt'), { tags: ['only-src'] });
    assert.equal(seen.length, 2);
    assert.deepEqual(seen[0].existing, { tags: ['existing-dst'] });
    assert.equal(seen[1].existing, undefined);
  });

  it('reflects dynamic normalizeKey behavior such as caseInsensitive toggles', () => {
    let caseInsensitive = false;
    const map = new HierarchicalPathMap((k) =>
      normalizeTargetedFileKey(k, { caseInsensitive }),
    );
    map.set('docs/report.txt', 'v1');

    // Case-sensitive mode does not match different case
    assert.equal(map.deletePaths(['DOCS']), false);
    assert.equal(map.size, 1);

    // Toggling caseInsensitive dynamically affects subsequent mutations
    caseInsensitive = true;
    assert.equal(map.renamePrefix('DOCS', 'Archive'), true);
    assert.equal(map.get('archive/report.txt'), 'v1');
    assert.equal(map.deletePaths(['ARCHIVE']), true);
    assert.equal(map.size, 0);
  });
});
