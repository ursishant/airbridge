import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';
import {
  DEFAULT_ACTIVE_EXCLUDE_PRESETS,
  EXCLUDE_PRESET_PATTERNS,
  FOLDER_EXCLUDE_PREFS_STORAGE_KEY,
  MAX_EXCLUDE_PATTERNS,
  MAX_EXCLUDE_PATTERN_LENGTH,
  compileExcludeMatcher,
  compileFolderExcludeOptions,
  compileGitignoreLayer,
  createDefaultFolderExcludePrefs,
  isGitignored,
  loadFolderExcludePrefs,
  saveFolderExcludePrefs,
  validateExcludePatterns,
  validateFolderExcludePrefs,
} from '../src/utils/excludePatterns.ts';
import {
  hasHiddenPathSegment,
  partitionHiddenFiles,
  partitionUploadFilesAsync,
  scanDataTransferItems,
  type TraversedFile,
} from '../src/utils/folderUpload.ts';

const require = createRequire(import.meta.url);
const serverExclude = require('../../server/lib/excludePatterns.js');

interface MockFsNode {
  name: string;
  isDir: boolean;
  content?: string;
  children?: MockFsNode[];
}

function makeFileEntry(name: string, content: string, readLog: string[]) {
  return {
    isFile: true,
    isDirectory: false,
    name,
    file(resolve: (f: File) => void) {
      readLog.push(name);
      queueMicrotask(() => resolve(new File([content], name)));
    },
  };
}

function makeDirEntry(
  name: string,
  children: any[],
  openedDirLog: string[],
  batchSize = 50,
) {
  return {
    isFile: false,
    isDirectory: true,
    name,
    createReader() {
      openedDirLog.push(name);
      let offset = 0;
      return {
        readEntries(resolve: (entries: any[]) => void) {
          queueMicrotask(() => {
            const slice = children.slice(offset, offset + batchSize);
            offset += slice.length;
            resolve(slice);
          });
        },
      };
    },
  };
}

function buildEntryTree(
  node: MockFsNode,
  openedDirLog: string[],
  readLog: string[],
): any {
  if (!node.isDir) {
    return makeFileEntry(node.name, node.content ?? 'data', readLog);
  }
  const kids = (node.children ?? []).map((c) => buildEntryTree(c, openedDirLog, readLog));
  return makeDirEntry(node.name, kids, openedDirLog);
}

function flattenToFileListItems(node: MockFsNode, prefix = ''): TraversedFile[] {
  const rel = prefix ? `${prefix}/${node.name}` : node.name;
  if (!node.isDir) {
    return [{ file: new File([node.content ?? 'data'], node.name), relativePath: rel }];
  }
  const out: TraversedFile[] = [];
  for (const child of node.children ?? []) {
    out.push(...flattenToFileListItems(child, rel));
  }
  return out;
}

function makeDataTransferList(entries: any[]): DataTransferItemList {
  const list: Record<number, any> & { length: number } = { length: entries.length };
  entries.forEach((entry, idx) => {
    list[idx] = {
      kind: 'file',
      webkitGetAsEntry: () => entry,
      getAsFile: () => null,
    };
  });
  return list as unknown as DataTransferItemList;
}

describe('shared client/server excludePatterns parity & traversal pruning', () => {
  it('matches server/lib/excludePatterns.js identically across wildcards, **, dirOnly, and nested negated .gitignore rules', () => {
    const patterns = [
      'node_modules',
      '*.log',
      'temp-?.txt',
      'coverage/',
      'tmp/cache/**',
      'packages/*/dist/',
    ];

    const serverMatcher = serverExclude.compileExcludeMatcher(patterns);
    const clientMatcher = compileExcludeMatcher(patterns);

    const cases: Array<[string, string, boolean, string | null]> = [
      ['proj/node_modules', 'node_modules', true, 'node_modules'],
      ['proj/node_modules/lodash/index.js', 'index.js', false, 'node_modules/lodash/index.js'],
      ['proj/src/debug.log', 'debug.log', false, 'src/debug.log'],
      ['proj/src/temp-1.txt', 'temp-1.txt', false, 'src/temp-1.txt'],
      ['proj/src/temp-12.txt', 'temp-12.txt', false, 'src/temp-12.txt'],
      ['proj/coverage', 'coverage', true, 'coverage'],
      ['proj/coverage', 'coverage', false, 'coverage'],
      ['proj/coverage/lcov.info', 'lcov.info', false, 'coverage/lcov.info'],
      ['proj/tmp/cache/a/b.bin', 'b.bin', false, 'tmp/cache/a/b.bin'],
      ['proj/packages/web/dist', 'dist', true, 'packages/web/dist'],
      ['proj/packages/web/dist/app.js', 'app.js', false, 'packages/web/dist/app.js'],
      ['proj/packages/web/src/app.js', 'app.js', false, 'packages/web/src/app.js'],
    ];

    for (const [rel, name, isDir, within] of cases) {
      assert.equal(
        clientMatcher.isExcluded(rel, name, isDir, within),
        serverMatcher.isExcluded(rel, name, isDir, within),
        `Mismatch for ${rel} (isDir=${isDir})`,
      );
    }

    const rootGitignore = [
      '# root rules',
      '*.log',
      '!important.log',
      'ignored-dir/',
      'build/*',
      '!build/keep.txt',
      'tmp/**',
    ].join('\n');
    const nestedGitignore = ['generated/', '*.snap', '!keep.snap'].join('\n');

    const serverLayers = [
      serverExclude.compileGitignoreLayer(rootGitignore, ''),
      serverExclude.compileGitignoreLayer(nestedGitignore, 'packages/ui'),
    ];
    const clientLayers = [
      compileGitignoreLayer(rootGitignore, ''),
      compileGitignoreLayer(nestedGitignore, 'packages/ui'),
    ];

    const gitCases: Array<[string, boolean]> = [
      ['src/app.log', false],
      ['src/important.log', false],
      ['ignored-dir', true],
      ['ignored-dir', false],
      ['build', true],
      ['build/bundle.js', false],
      ['build/keep.txt', false],
      ['tmp', true],
      ['tmp/a/b.txt', false],
      ['packages/ui/generated', true],
      ['packages/ui/button.snap', false],
      ['packages/ui/keep.snap', false],
      ['packages/api/button.snap', false],
    ];

    for (const [relWithin, isDir] of gitCases) {
      assert.equal(
        isGitignored(clientLayers, relWithin, isDir),
        serverExclude.isGitignored(serverLayers, relWithin, isDir),
        `Gitignore mismatch for ${relWithin} (isDir=${isDir})`,
      );
    }
  });

  it('enforces the same 200-pattern, 256-char, control-char, and ".." traversal limits as server/lib/excludePatterns.js', () => {
    const tooMany = Array.from({ length: MAX_EXCLUDE_PATTERNS + 1 }, (_, i) => `pat_${i}`);
    assert.equal(validateExcludePatterns(tooMany).ok, false);
    assert.equal(serverExclude.validateExcludePatterns(tooMany).ok, false);

    const tooLong = ['a'.repeat(MAX_EXCLUDE_PATTERN_LENGTH + 1)];
    assert.equal(validateExcludePatterns(tooLong).ok, false);
    assert.equal(serverExclude.validateExcludePatterns(tooLong).ok, false);

    const traversal = ['../secret', 'foo/../bar'];
    for (const pat of traversal) {
      assert.equal(validateExcludePatterns([pat]).ok, false);
      assert.equal(serverExclude.validateExcludePatterns([pat]).ok, false);
    }

    const controlChar = ['bad\x00pattern'];
    assert.equal(validateExcludePatterns(controlChar).ok, false);
    assert.equal(serverExclude.validateExcludePatterns(controlChar).ok, false);
  });

  it('prunes node_modules in enqueueEntry without calling createReader() or reading nested files', async () => {
    const openedDirs: string[] = [];
    const readFiles: string[] = [];

    const tree: MockFsNode = {
      name: 'my-app',
      isDir: true,
      children: [
        {
          name: 'node_modules',
          isDir: true,
          children: [
            {
              name: 'react',
              isDir: true,
              children: [{ name: 'index.js', isDir: false, content: 'module.exports = {}' }],
            },
          ],
        },
        {
          name: 'dist',
          isDir: true,
          children: [{ name: 'bundle.js', isDir: false, content: 'console.log(1)' }],
        },
        {
          name: '.git',
          isDir: true,
          children: [{ name: 'HEAD', isDir: false, content: 'ref: refs/heads/main' }],
        },
        {
          name: 'src',
          isDir: true,
          children: [{ name: 'main.ts', isDir: false, content: 'export const ok = true;' }],
        },
        { name: 'package.json', isDir: false, content: '{}' },
      ],
    };

    const { options } = compileFolderExcludeOptions(createDefaultFolderExcludePrefs());
    const rootEntry = buildEntryTree(tree, openedDirs, readFiles);
    const scanned = await scanDataTransferItems(makeDataTransferList([rootEntry]), options);

    // node_modules, dist, and .git MUST NOT be opened via createReader()
    assert.deepEqual(openedDirs.sort(), ['my-app', 'src']);
    assert.deepEqual(readFiles.sort(), ['main.ts', 'package.json']);

    const partitioned = await partitionUploadFilesAsync(scanned, options);
    assert.deepEqual(
      partitioned.shareable.map((item) => item.relativePath).sort(),
      ['my-app/package.json', 'my-app/src/main.ts'],
    );
    assert.deepEqual(
      partitioned.skippedExcluded.map((item) => item.relativePath).sort(),
      ['my-app/dist', 'my-app/node_modules'],
    );
    assert.deepEqual(
      partitioned.skippedHidden.map((item) => item.relativePath).sort(),
      ['my-app/.git'],
    );
  });

  it('produces identical shareable sets across drag-and-drop scanDataTransferItems and webkitdirectory FileList with nested .gitignore + negations', async () => {
    const tree: MockFsNode = {
      name: 'monorepo',
      isDir: true,
      children: [
        {
          name: '.gitignore',
          isDir: false,
          content: ['*.log', '!important.log', 'logs/', 'build/*', '!build/keep.txt'].join('\n'),
        },
        { name: 'README.md', isDir: false, content: '# Monorepo' },
        { name: 'debug.log', isDir: false, content: 'noise' },
        { name: 'important.log', isDir: false, content: 'keep me' },
        {
          name: 'logs',
          isDir: true,
          children: [{ name: 'server.txt', isDir: false, content: 'ignored dir' }],
        },
        {
          name: 'build',
          isDir: true,
          children: [
            { name: 'out.js', isDir: false, content: 'ignored' },
            { name: 'keep.txt', isDir: false, content: 'negated keep' },
          ],
        },
        {
          name: 'packages',
          isDir: true,
          children: [
            {
              name: 'web',
              isDir: true,
              children: [
                {
                  name: '.gitignore',
                  isDir: false,
                  content: ['generated/', '*.snap', '!hero.snap'].join('\n'),
                },
                {
                  name: 'generated',
                  isDir: true,
                  children: [{ name: 'schema.ts', isDir: false, content: 'gen' }],
                },
                { name: 'btn.snap', isDir: false, content: 'snap' },
                { name: 'hero.snap', isDir: false, content: 'keep snap' },
                { name: 'index.tsx', isDir: false, content: 'export {}' },
              ],
            },
          ],
        },
      ],
    };

    const options = {
      excludeMatcher: compileExcludeMatcher(['*.tmp']),
      useGitignore: true,
    };

    // 1. Drag-and-drop traversal (also verify ignored directories are pruned before createReader)
    const openedDirs: string[] = [];
    const readFiles: string[] = [];
    const rootEntry = buildEntryTree(tree, openedDirs, readFiles);
    const scanned = await scanDataTransferItems(makeDataTransferList([rootEntry]), options);
    const dndPartitioned = await partitionUploadFilesAsync(scanned, options);

    assert.equal(openedDirs.includes('logs'), false, 'Expected gitignored directory logs/ to be pruned');
    assert.equal(
      openedDirs.includes('generated'),
      false,
      'Expected nested gitignored directory generated/ to be pruned',
    );
    assert.equal(openedDirs.includes('build'), true, 'Expected build/ to be entered because rule is build/*');

    // 2. Flat <input webkitdirectory> FileList partitioning
    const flatItems = flattenToFileListItems(tree);
    const fileListPartitioned = await partitionUploadFilesAsync(flatItems, options);

    const expectedShareable = [
      'monorepo/README.md',
      'monorepo/build/keep.txt',
      'monorepo/important.log',
      'monorepo/packages/web/hero.snap',
      'monorepo/packages/web/index.tsx',
    ];

    assert.deepEqual(
      dndPartitioned.shareable.map((item) => item.relativePath).sort(),
      expectedShareable,
    );
    assert.deepEqual(
      fileListPartitioned.shareable.map((item) => item.relativePath).sort(),
      expectedShareable,
    );
    // `.gitignore` files themselves are always hidden and never uploaded
    assert.equal(
      dndPartitioned.shareable.some((item) => hasHiddenPathSegment(item.relativePath)),
      false,
    );
    assert.equal(
      fileListPartitioned.shareable.some((item) => hasHiddenPathSegment(item.relativePath)),
      false,
    );
    assert.ok(dndPartitioned.skippedExcluded.length > 0);
    assert.ok(fileListPartitioned.skippedExcluded.length > 0);
  });

  it('scopes .gitignore rules strictly to each dropped folder root', async () => {
    const projA: MockFsNode = {
      name: 'projA',
      isDir: true,
      children: [
        { name: '.gitignore', isDir: false, content: '*.txt\n' },
        { name: 'notes.txt', isDir: false, content: 'ignored in A' },
        { name: 'app.ts', isDir: false, content: 'kept in A' },
      ],
    };
    const projB: MockFsNode = {
      name: 'projB',
      isDir: true,
      children: [{ name: 'notes.txt', isDir: false, content: 'kept in B' }],
    };

    const options = { excludeMatcher: compileExcludeMatcher([]), useGitignore: true };
    const flatItems = [...flattenToFileListItems(projA), ...flattenToFileListItems(projB)];
    const partitioned = await partitionUploadFilesAsync(flatItems, options);

    assert.deepEqual(
      partitioned.shareable.map((i) => i.relativePath).sort(),
      ['projA/app.ts', 'projB/notes.txt'],
    );
  });

  it('validates custom patterns live without blocking valid patterns and persists prefs in localStorage', () => {
    assert.deepEqual([...EXCLUDE_PRESET_PATTERNS], [
      'node_modules',
      'dist',
      'build',
      '.venv',
      '__pycache__',
      'target',
    ]);
    assert.ok(DEFAULT_ACTIVE_EXCLUDE_PRESETS.includes('node_modules'));

    const prefs = {
      presets: ['node_modules' as const],
      customInput: '*.log, ../secret\ncoverage/\n' + 'x'.repeat(260),
      useGitignore: true,
    };

    const validation = validateFolderExcludePrefs(prefs);
    assert.deepEqual(validation.validCustomPatterns, ['*.log', 'coverage/']);
    assert.equal(validation.invalidCustomPatterns.length, 2);
    assert.deepEqual(validation.activePatterns, ['node_modules', '*.log', 'coverage/']);

    const { options } = compileFolderExcludeOptions(prefs);
    const items: TraversedFile[] = [
      { file: new File(['a'], 'app.log'), relativePath: 'proj/app.log' },
      { file: new File(['b'], 'lcov.info'), relativePath: 'proj/coverage/lcov.info' },
      { file: new File(['c'], 'index.ts'), relativePath: 'proj/src/index.ts' },
    ];
    const partitioned = partitionHiddenFiles(items, options);
    assert.deepEqual(
      partitioned.shareable.map((i) => i.relativePath),
      ['proj/src/index.ts'],
    );
    assert.equal(partitioned.skippedExcluded.length, 2);

    // Persistence round-trip
    const backing = new Map<string, string>();
    const fakeStorage = {
      getItem: (k: string) => backing.get(k) ?? null,
      setItem: (k: string, v: string) => {
        backing.set(k, v);
      },
    };
    saveFolderExcludePrefs(prefs, fakeStorage);
    assert.ok(backing.has(FOLDER_EXCLUDE_PREFS_STORAGE_KEY));
    const loaded = loadFolderExcludePrefs(fakeStorage);
    assert.deepEqual(loaded, prefs);
  });
});
