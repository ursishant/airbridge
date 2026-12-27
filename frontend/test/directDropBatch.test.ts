import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  MAX_DIRECT_DROP_BATCH_PREVIEW_ITEMS,
  buildDirectBatchManifest,
  parseDirectBatchManifest,
  resolveDirectQueueItems,
} from '../src/utils/directDropBatch.ts';

function makeFile(name: string, size: number, webkitRelativePath?: string): File {
  const f = new File([new Uint8Array(size)], name, { type: 'application/octet-stream' });
  if (webkitRelativePath !== undefined) {
    Object.defineProperty(f, 'webkitRelativePath', {
      value: webkitRelativePath,
      configurable: true,
    });
  }
  return f;
}

describe('directDropBatch manifest utilities', () => {
  it('resolves relative paths from explicit array, webkitRelativePath, or file name', () => {
    const f1 = makeFile('hero.png', 100);
    const f2 = makeFile('slides.pdf', 200, 'design-kit/slides.pdf');
    const f3 = makeFile('notes.md', 50);

    const resolved = resolveDirectQueueItems([f1, f2, f3], ['design-kit/hero.png']);
    assert.equal(resolved.length, 3);
    assert.equal(resolved[0].relativePath, 'design-kit/hero.png');
    assert.equal(resolved[1].relativePath, 'design-kit/slides.pdf');
    assert.equal(resolved[2].relativePath, 'notes.md');
  });

  it('computes total bytes across all items and caps batchItems at 50 with overflow count', () => {
    const items = Array.from({ length: 65 }, (_, i) => ({
      file: makeFile(`file-${i + 1}.txt`, 1000),
      relativePath: `folder/file-${i + 1}.txt`,
    }));

    const manifest = buildDirectBatchManifest(items);
    assert.equal(manifest.batchTotalBytes, 65_000);
    assert.equal(manifest.batchItems.length, MAX_DIRECT_DROP_BATCH_PREVIEW_ITEMS);
    assert.equal(manifest.batchOverflowCount, 15);
    assert.deepEqual(manifest.batchItems[0], {
      name: 'file-1.txt',
      relativePath: 'folder/file-1.txt',
      size: 1000,
    });
    assert.deepEqual(manifest.batchItems[49], {
      name: 'file-50.txt',
      relativePath: 'folder/file-50.txt',
      size: 1000,
    });
  });

  it('parses legacy invites without batchTotalBytes or batchItems safely', () => {
    const parsed = parseDirectBatchManifest(
      {
        kind: 'invite',
        sessionId: 'dd_1',
        name: 'report.pdf',
        size: 4096,
        batchId: 'batch_1',
        batchIndex: 1,
        batchTotal: 3,
      },
      3
    );
    assert.equal(parsed.batchTotalBytes, 0);
    assert.deepEqual(parsed.batchItems, []);
    assert.equal(parsed.batchOverflowCount, 0);
  });

  it('parses modern multi-file invites and derives overflow when needed', () => {
    const parsed = parseDirectBatchManifest(
      {
        batchTotalBytes: 28_400_000,
        batchItems: [
          { name: 'hero-banner.png', relativePath: 'design-kit/hero-banner.png', size: 4_200_000 },
          { name: 'slides-q4.pdf', relativePath: 'design-kit/slides-q4.pdf', size: 12_800_000 },
          null,
          { name: '', relativePath: '' },
        ],
      },
      5
    );
    assert.equal(parsed.batchTotalBytes, 28_400_000);
    assert.equal(parsed.batchItems.length, 2);
    assert.equal(parsed.batchOverflowCount, 3);
    assert.equal(parsed.batchItems[0].relativePath, 'design-kit/hero-banner.png');
  });
});
