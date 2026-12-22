import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createServer } from 'vite';

const vite = await createServer({
  root: process.cwd(),
  server: { middlewareMode: true, hmr: false },
  appType: 'custom',
  logLevel: 'silent',
});

const stagingMod = (await vite.ssrLoadModule(
  '/src/utils/downloadStagingStore.ts'
)) as typeof import('../src/utils/downloadStagingStore');
const downloadMod = (await vite.ssrLoadModule(
  '/src/utils/download.ts'
)) as typeof import('../src/utils/download');
const tmMod = (await vite.ssrLoadModule(
  '/src/utils/transferManager.ts'
)) as typeof import('../src/utils/transferManager');

function sha256Hex(bytes: Uint8Array): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('OPFS download staging, bitmask resume, pruning, and transferManager hydration', () => {
  it('tracks completed range bitmasks accurately and computes cached byte counts', () => {
    const fileSize = 10 * 1024 * 1024; // 10 MiB
    const chunkSize = 4 * 1024 * 1024; // 4 MiB -> 3 ranges (4M, 4M, 2M)
    const totalRanges = 3;

    let mask = stagingMod.createRangeBitmask(totalRanges);
    assert.equal(stagingMod.countSetRangeBits(mask, totalRanges), 0);
    assert.equal(stagingMod.computeCompletedBytes(mask, totalRanges, chunkSize, fileSize), 0);

    mask = stagingMod.setRangeBit(mask, 0, totalRanges);
    assert.equal(stagingMod.isRangeBitSet(mask, 0, totalRanges), true);
    assert.equal(stagingMod.isRangeBitSet(mask, 1, totalRanges), false);
    assert.equal(
      stagingMod.computeCompletedBytes(mask, totalRanges, chunkSize, fileSize),
      4 * 1024 * 1024
    );

    mask = stagingMod.setRangeBit(mask, 2, totalRanges);
    assert.equal(stagingMod.countSetRangeBits(mask, totalRanges), 2);
    assert.equal(
      stagingMod.computeCompletedBytes(mask, totalRanges, chunkSize, fileSize),
      6 * 1024 * 1024
    );
  });

  it('prunes abandoned OPFS staging files older than 24 hours on startup', async () => {
    const store = stagingMod.createInMemoryDownloadStagingStore();
    const now = Date.now();
    const oldTime = now - 25 * 60 * 60 * 1000; // 25h ago
    const recentTime = now - 2 * 60 * 60 * 1000; // 2h ago

    await store.saveCheckpoint({
      id: 'dl_old',
      filePath: '/api/files/old.bin',
      filename: 'old.bin',
      fileSize: 8 * 1024 * 1024,
      chunkSize: 4 * 1024 * 1024,
      totalRanges: 2,
      expectedSha256: null,
      completedRangeBitmask: stagingMod.setRangeBit(stagingMod.createRangeBitmask(2), 0, 2),
      downloadLeaseToken: null,
      opfsFileName: 'dl_old.part',
      createdAt: oldTime,
      updatedAt: oldTime,
    });
    store.files.set('dl_old.part', new Uint8Array(4 * 1024 * 1024));

    await store.saveCheckpoint({
      id: 'dl_recent',
      filePath: '/api/files/recent.bin',
      filename: 'recent.bin',
      fileSize: 8 * 1024 * 1024,
      chunkSize: 4 * 1024 * 1024,
      totalRanges: 2,
      expectedSha256: null,
      completedRangeBitmask: stagingMod.setRangeBit(stagingMod.createRangeBitmask(2), 0, 2),
      downloadLeaseToken: null,
      opfsFileName: 'dl_recent.part',
      createdAt: recentTime,
      updatedAt: recentTime,
    });
    store.files.set('dl_recent.part', new Uint8Array(4 * 1024 * 1024));

    const pruned = await store.pruneExpiredCheckpoints(stagingMod.DEFAULT_CHECKPOINT_MAX_AGE_MS, now);
    assert.equal(pruned, 1);
    assert.equal(await store.getCheckpoint('dl_old'), null);
    assert.equal(store.files.has('dl_old.part'), false);
    assert.ok(await store.getCheckpoint('dl_recent'));
    assert.equal(store.files.has('dl_recent.part'), true);
  });

  it('returns null from downloadParallelViaOpfs when quota is insufficient or OPFS is unavailable', async () => {
    const fileSize = 8 * 1024 * 1024;
    const lowQuotaStore = stagingMod.createInMemoryDownloadStagingStore({
      available: true,
      freeQuotaBytes: 4 * 1024 * 1024, // less than fileSize
    });
    const resLow = await downloadMod.downloadParallelViaOpfs(
      'http://192.168.1.10:5050/api/files/big.bin',
      '/api/files/big.bin',
      'big.bin',
      fileSize,
      { checkpointId: 'dl_low_quota', stagingStore: lowQuotaStore }
    );
    assert.equal(resLow, null);

    const unavailableStore = stagingMod.createInMemoryDownloadStagingStore({
      available: false,
    });
    const resUnavail = await downloadMod.downloadParallelViaOpfs(
      'http://192.168.1.10:5050/api/files/big.bin',
      '/api/files/big.bin',
      'big.bin',
      fileSize,
      { checkpointId: 'dl_unavail', stagingStore: unavailableStore }
    );
    assert.equal(resUnavail, null);
  });

  it('pauses an OPFS download, hydrates on reload, resumes fetching ONLY missing ranges, verifies SHA-256, and cleans up', async () => {
    const fileSize = 8 * 1024 * 1024; // 2 ranges of 4 MiB
    const payload = crypto.randomBytes(fileSize);
    const expectedSha = sha256Hex(payload);
    const store = stagingMod.createInMemoryDownloadStagingStore();

    const requestedRanges: string[] = [];
    let headCount = 0;
    let savedBytes: Uint8Array | null = null;
    const mockTargetHandle = {
      createWritable: async () => {
        let written: Uint8Array = new Uint8Array(0);
        return {
          write: async (blob: Blob) => {
            written = new Uint8Array(await blob.arrayBuffer());
          },
          close: async () => {
            savedBytes = written;
          },
        };
      },
    };

    const origFetch = globalThis.fetch;
    const origWindow = (globalThis as any).window;
    (globalThis as any).window = {
      location: { origin: 'http://192.168.1.10:5050', hostname: '192.168.1.10', protocol: 'http:' },
      addEventListener: () => {},
      removeEventListener: () => {},
    };

    const pauseController = new AbortController();
    let range1StartedResolve: (() => void) | null = null;
    const range1Started = new Promise<void>((r) => {
      range1StartedResolve = r;
    });

    globalThis.fetch = (async (_input: any, init?: RequestInit) => {
      const method = (init?.method || 'GET').toUpperCase();
      if (method === 'HEAD') {
        headCount++;
        return new Response(null, {
          status: 200,
          headers: {
            'Content-Length': String(fileSize),
            'X-Content-SHA256': expectedSha,
            'X-AirBridge-Download-Lease': 'lease_tok_1',
          },
        });
      }
      const headers = new Headers(init?.headers);
      const rangeHeader = headers.get('Range') || '';
      requestedRanges.push(rangeHeader);
      const m = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
      assert.ok(m, `Expected Range header, got "${rangeHeader}"`);
      const start = Number(m[1]);
      const end = Number(m[2]);

      // On the first run, pause while range 1 is in flight after range 0 completes
      if (start > 0 && !pauseController.signal.aborted && requestedRanges.length <= 2) {
        range1StartedResolve?.();
        await new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(downloadMod.createAbortError()), {
            once: true,
          });
        });
      }

      const slice = payload.subarray(start, end + 1);
      return new Response(slice, {
        status: 206,
        headers: {
          'Content-Range': `bytes ${start}-${end}/${fileSize}`,
          'Content-Length': String(slice.byteLength),
          'X-Content-SHA256': expectedSha,
          'X-AirBridge-Download-Lease': 'lease_tok_1',
        },
      });
    }) as typeof fetch;

    try {
      // Run 1: download range 0, then abort/pause while range 1 is in flight
      const run1Promise = downloadMod.downloadParallelViaOpfs(
        'http://192.168.1.10:5050/api/files/archive.tar.gz',
        '/api/files/archive.tar.gz',
        'archive.tar.gz',
        fileSize,
        {
          checkpointId: 'dl_reload_test',
          stagingStore: store,
          targetFileHandle: mockTargetHandle,
          signal: pauseController.signal,
        }
      );

      await range1Started;
      await waitFor(() => {
        const rec = store.records.get('dl_reload_test');
        return Boolean(rec && stagingMod.isRangeBitSet(rec.completedRangeBitmask, 0, rec.totalRanges));
      });
      pauseController.abort('pause');
      await assert.rejects(run1Promise, (err: unknown) => downloadMod.isAbortError(err));

      // Verify checkpoint persisted with range 0 completed and OPFS file intact
      const savedRec = await store.getCheckpoint('dl_reload_test');
      assert.ok(savedRec);
      assert.equal(stagingMod.isRangeBitSet(savedRec.completedRangeBitmask, 0, 2), true);
      assert.equal(stagingMod.isRangeBitSet(savedRec.completedRangeBitmask, 1, 2), false);
      assert.equal(savedRec.expectedSha256, expectedSha);
      assert.equal(savedRec.downloadLeaseToken, 'lease_tok_1');
      assert.equal(store.files.has(savedRec.opfsFileName), true);

      // Simulate reload: fresh transferManager hydrates the saved OPFS download as paused
      const resumedRangesBefore = requestedRanges.length;
      const manager = tmMod.createTransferManager({
        stagingStore: store,
        hydrateOnInit: false,
        downloadFn: async (filePath, filename, size, onProgress, _onComplete, opts) => {
          const res = await downloadMod.downloadParallelViaOpfs(
            `http://192.168.1.10:5050${filePath}`,
            filePath,
            filename,
            size || fileSize,
            {
              checkpointId: opts!.checkpointId!,
              resumeFromCheckpoint: opts!.resumeFromCheckpoint,
              stagingStore: store,
              targetFileHandle: mockTargetHandle,
              onProgress,
              onCheckpointUpdate: opts?.onCheckpointUpdate,
              signal: opts?.signal,
            }
          );
          assert.ok(res);
          return { ok: true, status: 'saved', mode: res.mode, saveHint: res.saveHint };
        },
      });

      await manager.hydrateDownloads();
      const hydratedJob = manager.getSnapshot().jobs.find((j) => j.id === 'dl_reload_test');
      assert.ok(hydratedJob);
      assert.equal(hydratedJob.status, 'paused');
      assert.equal(hydratedJob.savedLocally, true);
      assert.equal(hydratedJob.canPause, true);
      assert.equal(hydratedJob.percent, 50);
      assert.equal(hydratedJob.loadedBytes, 4 * 1024 * 1024);

      // Click Resume All -> HEAD probe + fetches ONLY range 1 + verifies SHA-256 + cleans up
      manager.resumeAllRecoverableDownloads();
      await waitFor(() => manager.getSnapshot().jobs.find((j) => j.id === 'dl_reload_test')?.status === 'completed');

      assert.equal(headCount, 1, 'Expected 1 HEAD probe before resuming');
      const resumedRanges = requestedRanges.slice(resumedRangesBefore);
      assert.deepEqual(resumedRanges, [`bytes=${4 * 1024 * 1024}-${fileSize - 1}`]);
      assert.ok(savedBytes);
      assert.equal(sha256Hex(savedBytes), expectedSha);
      assert.equal(await store.getCheckpoint('dl_reload_test'), null, 'Checkpoint should be deleted on completion');
      assert.equal(store.files.size, 0, 'OPFS staging file should be deleted on completion');

      manager.destroy();
    } finally {
      globalThis.fetch = origFetch;
      (globalThis as any).window = origWindow;
    }
  });

  it('marks checkpoint stale when remote X-Content-SHA256 changes and removes OPFS/IDB immediately on discardTransfer', async () => {
    const fileSize = 8 * 1024 * 1024;
    const store = stagingMod.createInMemoryDownloadStagingStore();
    const now = Date.now();
    await store.saveCheckpoint({
      id: 'dl_stale',
      filePath: '/api/files/changed.bin',
      filename: 'changed.bin',
      fileSize,
      chunkSize: 4 * 1024 * 1024,
      totalRanges: 2,
      expectedSha256: 'a'.repeat(64),
      completedRangeBitmask: stagingMod.setRangeBit(stagingMod.createRangeBitmask(2), 0, 2),
      downloadLeaseToken: null,
      opfsFileName: 'dl_stale.part',
      createdAt: now,
      updatedAt: now,
    });
    store.files.set('dl_stale.part', new Uint8Array(1024));

    await store.saveCheckpoint({
      id: 'dl_discard',
      filePath: '/api/files/discard.bin',
      filename: 'discard.bin',
      fileSize,
      chunkSize: 4 * 1024 * 1024,
      totalRanges: 2,
      expectedSha256: 'c'.repeat(64),
      completedRangeBitmask: stagingMod.setRangeBit(stagingMod.createRangeBitmask(2), 0, 2),
      downloadLeaseToken: null,
      opfsFileName: 'dl_discard.part',
      createdAt: now,
      updatedAt: now,
    });
    store.files.set('dl_discard.part', new Uint8Array(1024));

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(null, {
        status: 200,
        headers: {
          'Content-Length': String(fileSize),
          'X-Content-SHA256': 'b'.repeat(64),
        },
      })) as typeof fetch;

    try {
      const manager = tmMod.createTransferManager({
        stagingStore: store,
        hydrateOnInit: false,
        downloadFn: async (filePath, filename, size, _onProgress, _onComplete, opts) => {
          try {
            await downloadMod.downloadParallelViaOpfs(
              `http://192.168.1.10:5050${filePath}`,
              filePath,
              filename,
              size || fileSize,
              {
                checkpointId: opts!.checkpointId!,
                resumeFromCheckpoint: opts!.resumeFromCheckpoint,
                stagingStore: store,
                signal: opts?.signal,
              }
            );
            return { ok: true, status: 'saved' };
          } catch (err: any) {
            if (err instanceof downloadMod.DownloadStaleCheckpointError) {
              return { ok: false, status: 'failed', staleCheckpoint: true, error: err.message };
            }
            return { ok: false, status: 'failed', error: err?.message };
          }
        },
      });

      await manager.hydrateDownloads();
      assert.equal(manager.getSnapshot().jobs.length, 2);

      // Discard removes OPFS file, IndexedDB record, and tray job immediately
      manager.discardTransfer('dl_discard');
      assert.equal(manager.getSnapshot().jobs.some((j) => j.id === 'dl_discard'), false);
      assert.equal(await store.getCheckpoint('dl_discard'), null);
      assert.equal(store.files.has('dl_discard.part'), false);

      // Resuming stale checkpoint detects HEAD SHA-256 mismatch, deletes checkpoint, prompts fresh download
      manager.resumeTransfer('dl_stale');
      await waitFor(() => manager.getSnapshot().jobs.find((j) => j.id === 'dl_stale')?.status === 'failed');
      const staleJob = manager.getSnapshot().jobs.find((j) => j.id === 'dl_stale')!;
      assert.equal(staleJob.staleCheckpoint, true);
      assert.equal(staleJob.savedLocally, false);
      assert.equal(staleJob.canRetry, true);
      assert.equal(await store.getCheckpoint('dl_stale'), null);
      assert.equal(store.files.has('dl_stale.part'), false);

      manager.destroy();
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

await vite.close();
