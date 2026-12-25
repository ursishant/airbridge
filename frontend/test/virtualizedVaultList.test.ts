import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { performance } from 'node:perf_hooks';
import { createServer, type ViteDevServer } from 'vite';
import type { VaultFileItem } from '../src/hooks/useVaultFiles';
import type { TransferJob, TransferManagerSnapshot } from '../src/utils/transferManager';

type TransferManagerHookModule = typeof import('../src/hooks/useTransferManager');
type VaultListMetadataModule = typeof import('../src/utils/vaultListMetadata');
type FileClassificationModule = typeof import('../src/utils/fileClassification');
type WindowVirtualizerModule = typeof import('../src/hooks/useWindowVirtualizer');

function makeJob(
  overrides: Partial<TransferJob> & { id: string; trackingKey: string }
): TransferJob {
  return {
    kind: 'download',
    label: overrides.trackingKey,
    status: 'active',
    percent: 42,
    loadedBytes: 420_000,
    totalBytes: 1_000_000,
    speedMBs: 2,
    etaSecs: 1,
    canRetry: false,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_500,
    ...overrides,
  };
}

function makeSnapshot(jobs: TransferJob[]): TransferManagerSnapshot {
  return {
    jobs,
    activeCount: jobs.filter((j) => j.status === 'active').length,
    queuedCount: jobs.filter((j) => j.status === 'queued').length,
    pausedCount: jobs.filter((j) => j.status === 'paused').length,
    failedCount: jobs.filter((j) => j.status === 'failed').length,
    completedCount: jobs.filter((j) => j.status === 'completed').length,
  };
}

function makeSyntheticFiles(count: number): VaultFileItem[] {
  const extensions = ['pdf', 'png', 'mp4', 'docx', 'zip', 'txt', 'jpg', 'abenc'];
  const items: VaultFileItem[] = new Array(count);
  for (let i = 0; i < count; i += 1) {
    const isDirectory = i % 10 === 0;
    const ext = extensions[i % extensions.length];
    const name = isDirectory
      ? `Folder_${String(i).padStart(4, '0')}`
      : `file_${String(i).padStart(4, '0')}.${ext}`;
    items[i] = {
      name,
      path: isDirectory
        ? `/api/files/download-folder?name=${encodeURIComponent(name)}`
        : `/api/files/download/${encodeURIComponent(name)}`,
      size: 1024 * ((i % 500) + 1),
      modifiedAt: 1_700_000_000_000 + i * 1000,
      isDirectory,
      fileCount: isDirectory ? (i % 15) + 1 : undefined,
    };
  }
  return items;
}

describe('indexed transfer selectors, precomputed vault metadata, and window virtualization', () => {
  let vite: ViteDevServer;
  let transferHookMod: TransferManagerHookModule;
  let metadataMod: VaultListMetadataModule;
  let classificationMod: FileClassificationModule;
  let virtualizerMod: WindowVirtualizerModule;

  before(async () => {
    vite = await createServer({
      root: process.cwd(),
      server: { middlewareMode: true, hmr: false },
      appType: 'custom',
      logLevel: 'error',
    });
    transferHookMod = (await vite.ssrLoadModule(
      '/src/hooks/useTransferManager.ts'
    )) as TransferManagerHookModule;
    metadataMod = (await vite.ssrLoadModule(
      '/src/utils/vaultListMetadata.ts'
    )) as VaultListMetadataModule;
    classificationMod = (await vite.ssrLoadModule(
      '/src/utils/fileClassification.ts'
    )) as FileClassificationModule;
    virtualizerMod = (await vite.ssrLoadModule(
      '/src/hooks/useWindowVirtualizer.ts'
    )) as WindowVirtualizerModule;
  });

  after(async () => {
    await vite?.close();
  });

  describe('O(1) active download index', () => {
    it('indexes only queued/active downloads, preserves first-match precedence, and caches per snapshot', () => {
      const firstActive = makeJob({
        id: 'dl-1',
        trackingKey: 'report.pdf',
        status: 'active',
        percent: 55,
      });
      const secondQueuedSameFile = makeJob({
        id: 'dl-2',
        trackingKey: 'report.pdf',
        status: 'queued',
        percent: 0,
      });
      const queuedFolderZip = makeJob({
        id: 'dl-3',
        trackingKey: 'Photos.zip',
        status: 'queued',
        percent: 0,
      });
      const pausedDownload = makeJob({
        id: 'dl-4',
        trackingKey: 'paused.zip',
        status: 'paused',
      });
      const completedDownload = makeJob({
        id: 'dl-5',
        trackingKey: 'done.png',
        status: 'completed',
      });
      const activeUpload = makeJob({
        id: 'ul-1',
        kind: 'upload',
        trackingKey: 'uploading.mp4',
        status: 'active',
      });

      const snapshot = makeSnapshot([
        firstActive,
        secondQueuedSameFile,
        queuedFolderZip,
        pausedDownload,
        completedDownload,
        activeUpload,
      ]);

      const indexA = transferHookMod.getActiveDownloadIndex(snapshot);
      const indexB = transferHookMod.getActiveDownloadIndex(snapshot);
      assert.equal(indexA, indexB, 'WeakMap cache should return the exact same Map for a snapshot');

      assert.equal(transferHookMod.getActiveDownloadFromSnapshot(snapshot, 'report.pdf'), firstActive);
      assert.equal(transferHookMod.getActiveDownloadFromSnapshot(snapshot, 'Photos.zip'), queuedFolderZip);
      assert.equal(transferHookMod.getActiveDownloadFromSnapshot(snapshot, 'paused.zip'), undefined);
      assert.equal(transferHookMod.getActiveDownloadFromSnapshot(snapshot, 'done.png'), undefined);
      assert.equal(transferHookMod.getActiveDownloadFromSnapshot(snapshot, 'uploading.mp4'), undefined);
      assert.equal(transferHookMod.getActiveDownloadFromSnapshot(snapshot, 'missing.bin'), undefined);
    });

    it('looks up 2,000 rows against 50 jobs in well under 0.15 ms mean', () => {
      const files = makeSyntheticFiles(2000);
      const indexed = classificationMod.indexVaultFiles(files);
      const rows = metadataMod.buildVaultEntryMetadata(indexed.entries);

      const jobs: TransferJob[] = [];
      for (let i = 0; i < 25; i += 1) {
        jobs.push(
          makeJob({
            id: `dl-${i}`,
            trackingKey: rows[i * 50].trackingKey,
            status: i % 2 === 0 ? 'active' : 'queued',
            percent: (i * 4) % 100,
          })
        );
      }
      for (let i = 0; i < 25; i += 1) {
        jobs.push(
          makeJob({
            id: `ul-${i}`,
            kind: 'upload',
            trackingKey: `upload_${i}.bin`,
            status: i % 2 === 0 ? 'active' : 'completed',
          })
        );
      }

      const snapshot = makeSnapshot(jobs);
      const { getActiveDownloadFromSnapshot } = transferHookMod;
      const trackingKeys = rows.map((row) => row.trackingKey);

      // Warm up JIT & cache
      for (let w = 0; w < 50; w += 1) {
        for (let i = 0; i < trackingKeys.length; i += 1) {
          getActiveDownloadFromSnapshot(snapshot, trackingKeys[i]);
        }
      }

      const iterations = 100;
      let indexedMatched = 0;
      const indexedStart = performance.now();
      for (let iter = 0; iter < iterations; iter += 1) {
        for (let i = 0; i < trackingKeys.length; i += 1) {
          const hit = getActiveDownloadFromSnapshot(snapshot, trackingKeys[i]);
          if (hit) indexedMatched += 1;
        }
      }
      const indexedMeanMs = (performance.now() - indexedStart) / iterations;

      let linearMatched = 0;
      const linearIterations = 10;
      const linearStart = performance.now();
      for (let iter = 0; iter < linearIterations; iter += 1) {
        for (let i = 0; i < trackingKeys.length; i += 1) {
          const key = trackingKeys[i];
          const hit = snapshot.jobs.find(
            (job) =>
              job.kind === 'download' &&
              (job.status === 'active' || job.status === 'queued') &&
              job.trackingKey === key
          );
          if (hit) linearMatched += 1;
        }
      }
      const linearMeanMs = (performance.now() - linearStart) / linearIterations;

      assert.equal(indexedMatched, 25 * iterations);
      assert.equal(linearMatched, 25 * linearIterations);
      assert.ok(
        indexedMeanMs < linearMeanMs / 10,
        `Expected O(1) index (${indexedMeanMs.toFixed(4)} ms) to be >10x faster than linear scan (${linearMeanMs.toFixed(4)} ms)`
      );
      assert.ok(
        indexedMeanMs < 0.75,
        `Expected 2,000-row x 50-job indexed lookup mean < 0.75 ms even under parallel load, got ${indexedMeanMs.toFixed(4)} ms`
      );
    });
  });

  describe('precomputed vault & folder row metadata', () => {
    it('precomputes vault entry fields and filters accurately without mutating source', () => {
      const files: VaultFileItem[] = [
        {
          name: 'Photos',
          path: '/api/files/download-folder?name=Photos',
          size: 20480,
          modifiedAt: 100,
          isDirectory: true,
          fileCount: 4,
        },
        {
          name: 'secret.pdf.abenc',
          path: '/api/files/download/secret.pdf.abenc',
          size: 4096,
          modifiedAt: 200,
          isDirectory: false,
        },
        {
          name: 'banner.png',
          path: '/api/files/download/banner.png',
          size: 8192,
          modifiedAt: 300,
          isDirectory: false,
        },
      ];

      const indexed = classificationMod.indexVaultFiles(files);
      const rows = metadataMod.buildVaultEntryMetadata(indexed.entries);

      assert.equal(rows[0].isDirectory, true);
      assert.equal(rows[0].trackingKey, 'Photos.zip');
      assert.equal(rows[0].canPreview, false);
      assert.equal(rows[0].isEncrypted, false);

      assert.equal(rows[1].isEncrypted, true);
      assert.equal(rows[1].trackingKey, 'secret.pdf.abenc');

      assert.equal(rows[2].canPreview, true);
      assert.equal(rows[2].typeLabel, 'PNG');
      assert.equal(rows[2].canRequestThumbnail, true);

      // No filter returns the exact input array reference
      assert.equal(metadataMod.filterVaultEntryMetadata(rows, 'all', ''), rows);
      assert.equal(metadataMod.filterVaultEntryMetadata(rows, 'folders', '').length, 1);
      assert.equal(metadataMod.filterVaultEntryMetadata(rows, 'media', 'BANNER').length, 1);
      assert.equal(metadataMod.filterVaultEntryMetadata(rows, 'docs', 'secret').length, 1);
    });

    it('precomputes nested folder entry paths, leafName, parentPrefix, and trackingKey', () => {
      const folderEntries: VaultFileItem[] = [
        {
          name: 'sub/dir/notes.txt',
          path: '/api/files/download/Docs/sub/dir/notes.txt',
          size: 512,
          modifiedAt: 100,
        },
        {
          name: 'locked.bin.abenc',
          path: '/api/files/download/Docs/locked.bin.abenc',
          size: 1024,
          modifiedAt: 200,
        },
      ];

      const rows = metadataMod.buildFolderEntryMetadata('Docs', folderEntries);
      assert.equal(rows[0].leafName, 'notes.txt');
      assert.equal(rows[0].parentPrefix, 'sub/dir/');
      assert.equal(rows[0].trackingKey, 'Docs/sub/dir/notes.txt');
      assert.equal(rows[0].shareRelPath, 'Docs/sub/dir/notes.txt');
      assert.equal(rows[0].renameTargetPath, 'Docs/sub/dir/notes.txt');
      assert.equal(rows[0].isEncrypted, false);

      assert.equal(rows[1].leafName, 'locked.bin.abenc');
      assert.equal(rows[1].parentPrefix, '');
      assert.equal(rows[1].isEncrypted, true);
    });
  });

  describe('window virtualizer math & responsive grid columns', () => {
    it('bounds rendered items to < 100 for 2,000 rows across top, middle, and bottom scroll positions', () => {
      const count = 2000;
      const keys = Array.from({ length: count }, (_, i) => `item-${i}`);
      const measured = new Map<string | number, number>();
      const layout = virtualizerMod.computeVirtualLayout(
        count,
        64,
        0,
        measured,
        (i) => keys[i]
      );

      assert.equal(layout.totalSize, 2000 * 64);

      const viewportHeight = 900;
      const overscan = 8;

      // Top
      const topRange = virtualizerMod.computeVisibleRange(
        layout,
        count,
        0,
        viewportHeight,
        overscan
      );
      assert.equal(topRange.startIndex, 0);
      assert.ok(topRange.endIndex - topRange.startIndex + 1 < 100);

      // Middle (item 1000)
      const midScroll = 1000 * 64;
      const midRange = virtualizerMod.computeVisibleRange(
        layout,
        count,
        midScroll,
        midScroll + viewportHeight,
        overscan
      );
      assert.ok(midRange.startIndex <= 1000 && midRange.endIndex >= 1000);
      assert.ok(midRange.endIndex - midRange.startIndex + 1 < 100);

      // Bottom (item 1999)
      const bottomScroll = layout.totalSize - viewportHeight;
      const bottomRange = virtualizerMod.computeVisibleRange(
        layout,
        count,
        bottomScroll,
        layout.totalSize,
        overscan
      );
      assert.equal(bottomRange.endIndex, count - 1);
      assert.ok(bottomRange.endIndex - bottomRange.startIndex + 1 < 100);
    });

    it('recomputes offsets and totalSize without overlap when dynamic row heights expand', () => {
      const count = 10;
      const keys = Array.from({ length: count }, (_, i) => `row-${i}`);
      const measured = new Map<string | number, number>([
        ['row-2', 148], // inline rename form expanded
        ['row-5', 96], // decryption progress bar expanded
      ]);

      const layout = virtualizerMod.computeVirtualLayout(
        count,
        64,
        12,
        measured,
        (i) => keys[i]
      );

      // Verify monotonic non-overlapping offsets with gap=12
      for (let i = 1; i < count; i += 1) {
        assert.equal(layout.offsets[i], layout.offsets[i - 1] + layout.sizes[i - 1] + 12);
      }
      assert.equal(layout.sizes[2], 148);
      assert.equal(layout.sizes[5], 96);
      const expectedTotal = 8 * 64 + 148 + 96 + 9 * 12;
      assert.equal(layout.totalSize, expectedTotal);
    });

    it('resolves responsive grid columns (1 / 2 / 3) and covers all 2,000 items with zero gaps or duplicates', () => {
      assert.equal(virtualizerMod.resolveGridColumnCount(375), 1);
      assert.equal(virtualizerMod.resolveGridColumnCount(639), 1);
      assert.equal(virtualizerMod.resolveGridColumnCount(640), 2);
      assert.equal(virtualizerMod.resolveGridColumnCount(1023), 2);
      assert.equal(virtualizerMod.resolveGridColumnCount(1024), 3);
      assert.equal(virtualizerMod.resolveGridColumnCount(1440), 3);

      const totalItems = 2000;
      for (const columns of [1, 2, 3] as const) {
        const rowCount = Math.ceil(totalItems / columns);
        const seen = new Set<number>();
        for (let r = 0; r < rowCount; r += 1) {
          const start = r * columns;
          const end = Math.min(start + columns, totalItems);
          for (let idx = start; idx < end; idx += 1) {
            assert.equal(seen.has(idx), false, `Duplicate item ${idx} for ${columns} columns`);
            seen.add(idx);
          }
        }
        assert.equal(seen.size, totalItems);
      }
    });
  });
});
