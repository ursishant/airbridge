import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  HEAVY_DIRECTORY_SEGMENTS,
  getPrimaryHeavyDirectorySegment,
  hasHeavyDirectoryPaths,
  hasHeavyDirectorySegment,
  hasHiddenPathSegment,
  partitionHiddenFiles,
  type HeavyDirectorySegment,
} from '../src/utils/folderUpload.ts';
import { computeFolderExclusionPlan } from '../src/utils/folderExclusion.ts';

function makeItem(relativePath: string, sizeBytes: number) {
  const name = relativePath.split('/').pop() || 'file.bin';
  return {
    relativePath,
    size: sizeBytes,
    file: new File([new Uint8Array(Math.min(sizeBytes, 16))], name),
  };
}

describe('folderUpload heavy directory classification and exclusion planner', () => {
  it('classifies all 7 well-known heavy directory segments and ignores non-heavy paths and matching filenames', () => {
    assert.deepEqual(
      [...HEAVY_DIRECTORY_SEGMENTS],
      ['node_modules', 'dist', 'build', '.venv', '__pycache__', 'target', 'vendor'],
    );

    for (const seg of HEAVY_DIRECTORY_SEGMENTS) {
      assert.equal(getPrimaryHeavyDirectorySegment(`my-app/${seg}/file.js`), seg);
      assert.equal(getPrimaryHeavyDirectorySegment(`${seg}/nested/file.js`), seg);
      assert.equal(getPrimaryHeavyDirectorySegment(`my-app\\${seg}\\win.js`), seg);
      assert.equal(hasHeavyDirectorySegment(`my-app/${seg}/file.js`), true);
      // A file literally named `dist` or `build` at root or inside src/ is NOT a heavy directory
      assert.equal(getPrimaryHeavyDirectorySegment(seg), null);
      assert.equal(getPrimaryHeavyDirectorySegment(`my-app/src/${seg}`), null);
    }

    assert.equal(getPrimaryHeavyDirectorySegment('my-app/src/index.ts'), null);
    assert.equal(hasHeavyDirectorySegment('photo.jpg'), false);
    assert.equal(hasHeavyDirectorySegment(''), false);
    assert.equal(hasHeavyDirectorySegment(null), false);
  });

  it('uses the outermost heavy directory segment for nested heavy dirs so bytes are never double-counted', () => {
    assert.equal(
      getPrimaryHeavyDirectorySegment('my-app/node_modules/pkg/dist/bundle.js'),
      'node_modules',
    );
    assert.equal(
      getPrimaryHeavyDirectorySegment('my-app/vendor/lib/build/out.o'),
      'vendor',
    );

    const items = [
      makeItem('my-app/src/index.ts', 1_000),
      makeItem('my-app/node_modules/pkg/dist/bundle.js', 50_000),
      makeItem('my-app/node_modules/pkg/index.js', 25_000),
    ];

    const plan = computeFolderExclusionPlan(items);
    assert.equal(plan.heavyPresets.length, 1);
    assert.equal(plan.heavyPresets[0].segment, 'node_modules');
    assert.equal(plan.heavyPresets[0].fileCount, 2);
    assert.equal(plan.heavyPresets[0].totalBytes, 75_000);
    assert.equal(plan.excludedCount, 2);
    assert.equal(plan.excludedBytes, 75_000);
    assert.equal(plan.includedCount, 1);
    assert.equal(plan.includedBytes, 1_000);
  });

  it('detects heavy directories across a batch via hasHeavyDirectoryPaths', () => {
    assert.equal(
      hasHeavyDirectoryPaths([
        makeItem('my-app/README.md', 500),
        makeItem('my-app/src/app.tsx', 1200),
      ]),
      false,
    );
    assert.equal(
      hasHeavyDirectoryPaths([
        makeItem('my-app/README.md', 500),
        makeItem('my-app/dist/app.js', 120_000),
      ]),
      true,
    );
    assert.equal(hasHeavyDirectoryPaths([]), false);
  });

  it('excludes detected heavy presets by default and recalculates totals when presets or subfolders are toggled', () => {
    const items = [
      makeItem('project/README.md', 1_000),
      makeItem('project/src/index.ts', 2_000),
      makeItem('project/src/App.tsx', 3_000),
      makeItem('project/dist/bundle.js', 400_000),
      makeItem('project/dist/style.css', 100_000),
      makeItem('project/node_modules/react/index.js', 2_000_000),
      makeItem('project/node_modules/vite/index.js', 1_000_000),
    ];

    // Default state: node_modules and dist are excluded
    const defaultPlan = computeFolderExclusionPlan(items);
    assert.deepEqual(
      defaultPlan.heavyPresets.map((p) => [p.segment, p.fileCount, p.totalBytes, p.isExcluded]),
      [
        ['node_modules', 2, 3_000_000, true],
        ['dist', 2, 500_000, true],
      ],
    );
    assert.equal(defaultPlan.includedCount, 3);
    assert.equal(defaultPlan.includedBytes, 6_000);
    assert.equal(defaultPlan.excludedCount, 4);
    assert.equal(defaultPlan.excludedBytes, 3_500_000);
    assert.deepEqual(
      defaultPlan.subfolderGroups.map((g) => [g.key, g.label, g.heavyPreset, g.isExcluded]),
      [
        ['project/node_modules', 'node_modules/', 'node_modules', true],
        ['project/dist', 'dist/', 'dist', true],
        ['project/src', 'src/', null, false],
      ],
    );

    // Scenario 2: User toggles off `dist` exclusion chip while leaving `node_modules` excluded
    const includeDist = new Set<HeavyDirectorySegment>(['dist']);
    const distIncludedPlan = computeFolderExclusionPlan(items, includeDist);
    assert.equal(distIncludedPlan.includedCount, 5);
    assert.equal(distIncludedPlan.includedBytes, 506_000);
    assert.equal(distIncludedPlan.excludedCount, 2);
    assert.equal(distIncludedPlan.excludedBytes, 3_000_000);
    assert.equal(
      distIncludedPlan.heavyPresets.find((p) => p.segment === 'dist')?.isExcluded,
      false,
    );
    assert.equal(
      distIncludedPlan.heavyPresets.find((p) => p.segment === 'node_modules')?.isExcluded,
      true,
    );
    assert.deepEqual(
      distIncludedPlan.includedItems.map((i) => i.relativePath),
      [
        'project/README.md',
        'project/src/index.ts',
        'project/src/App.tsx',
        'project/dist/bundle.js',
        'project/dist/style.css',
      ],
    );

    // User also unchecks `project/src` in the subfolder checklist
    const excludeSrc = new Set<string>(['project/src']);
    const srcExcludedPlan = computeFolderExclusionPlan(items, includeDist, excludeSrc);
    assert.equal(srcExcludedPlan.includedCount, 3);
    assert.equal(srcExcludedPlan.includedBytes, 501_000);
    assert.deepEqual(
      srcExcludedPlan.includedItems.map((i) => i.relativePath),
      ['project/README.md', 'project/dist/bundle.js', 'project/dist/style.css'],
    );
  });

  it('returns empty presets and subfolders for flat file selections and preserves hidden dot-file filtering', () => {
    const flatItems = [
      makeItem('report.pdf', 10_000),
      makeItem('notes.txt', 500),
    ];
    const plan = computeFolderExclusionPlan(flatItems);
    assert.equal(plan.heavyPresets.length, 0);
    assert.equal(plan.subfolderGroups.length, 0);
    assert.equal(plan.includedCount, 2);
    assert.equal(plan.includedBytes, 10_500);

    // Existing dot-file filter remains intact
    assert.equal(hasHiddenPathSegment('proj/.env'), true);
    assert.equal(hasHiddenPathSegment('proj/.git/config'), true);
    assert.equal(hasHiddenPathSegment('proj/.venv/bin/python'), true);
    assert.equal(hasHiddenPathSegment('proj/node_modules/pkg/index.js'), false);

    const { shareable, skippedHidden } = partitionHiddenFiles([
      { file: new File(['a'], '.env'), relativePath: 'proj/.env' },
      { file: new File(['b'], 'index.js'), relativePath: 'proj/node_modules/pkg/index.js' },
      { file: new File(['c'], 'main.ts'), relativePath: 'proj/src/main.ts' },
    ]);
    assert.equal(skippedHidden.length, 1);
    assert.equal(shareable.length, 2);
  });
});
