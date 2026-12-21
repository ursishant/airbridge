import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  GUEST_UPLOAD_BATCH_SIZE,
  computeBatchItemStatuses,
  createSpeedEstimator,
  formatEtaSeconds,
  formatTransferSpeed,
  runGuestUploadQueue,
  stageGuestFiles,
  summarizeGuestQueue,
  uploadGuestBatchXhr,
  type GuestQueueItemStatus,
  type GuestUploadProgress,
  type XhrLike,
} from '../src/utils/guestUpload.ts';

function makeFile(name: string, sizeBytes: number): File {
  return new File([new Uint8Array(sizeBytes)], name, { type: 'application/octet-stream' });
}

class MockXhr implements XhrLike {
  status = 0;
  responseText = '';
  upload: XhrLike['upload'] = { onprogress: null };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  method = '';
  url = '';
  headers: Record<string, string> = {};
  sentBody: FormData | null = null;
  aborted = false;

  open(method: string, url: string): void {
    this.method = method;
    this.url = url;
  }

  setRequestHeader(name: string, value: string): void {
    this.headers[name] = value;
  }

  send(body: FormData): void {
    this.sentBody = body;
  }

  abort(): void {
    this.aborted = true;
    this.onabort?.();
  }

  emitProgress(loaded: number, total: number): void {
    this.upload.onprogress?.({ loaded, total, lengthComputable: true });
  }

  emitLoad(status: number, body: Record<string, unknown>): void {
    this.status = status;
    this.responseText = JSON.stringify(body);
    this.onload?.();
  }
}

describe('guestUpload utilities', () => {
  it('stages nested folder files, filters hidden dot-prefixed entries, and deduplicates', () => {
    const f1 = makeFile('hero.png', 1024);
    const f2 = makeFile('.DS_Store', 128);
    const f3 = makeFile('config', 64);
    const f4 = makeFile('brief.pdf', 2048);

    const first = stageGuestFiles([], [
      { file: f1, relativePath: 'Design-Assets/hero.png' },
      { file: f2, relativePath: 'Design-Assets/.DS_Store' },
      { file: f3, relativePath: 'Design-Assets/.git/config' },
      { file: f4, relativePath: 'Design-Assets/specs/brief.pdf' },
    ]);

    assert.equal(first.addedCount, 2);
    assert.equal(first.skippedHiddenCount, 2);
    assert.equal(first.duplicateCount, 0);
    assert.deepEqual(
      first.items.map((item) => item.relativePath),
      ['Design-Assets/hero.png', 'Design-Assets/specs/brief.pdf'],
    );

    const summary = summarizeGuestQueue(first.items);
    assert.equal(summary.fileCount, 2);
    assert.equal(summary.totalBytes, 3072);
    assert.equal(summary.folderCount, 1);
    assert.equal(summary.singleFolderName, 'Design-Assets');
    assert.equal(summary.batchCount, 1);

    // Re-adding the same file deduplicates cleanly
    const second = stageGuestFiles(first.items, [
      { file: f1, relativePath: 'Design-Assets/hero.png' },
    ]);
    assert.equal(second.addedCount, 0);
    assert.equal(second.duplicateCount, 1);
    assert.equal(second.items.length, 2);
  });

  it('serializes relative paths before files and attaches auth headers on XHR upload', async () => {
    const staged = stageGuestFiles([], [
      { file: makeFile('a.txt', 100), relativePath: 'Folder/sub/a.txt' },
      { file: makeFile('b.txt', 200), relativePath: 'Folder/b.txt' },
    ]);
    const xhr = new MockXhr();
    const progressEvents: Array<[number, number]> = [];

    const handle = uploadGuestBatchXhr({
      url: '/api/share/tok/upload',
      items: staged.items,
      headers: {
        'x-airbridge-share-access': 'pin-tok',
        'x-airbridge-share-approval': 'appr-tok',
      },
      onProgress: (loaded, total) => progressEvents.push([loaded, total]),
      xhrFactory: () => xhr,
    });

    assert.equal(xhr.method, 'POST');
    assert.equal(xhr.url, '/api/share/tok/upload');
    assert.equal(xhr.headers['x-airbridge-share-access'], 'pin-tok');
    assert.equal(xhr.headers['x-airbridge-share-approval'], 'appr-tok');
    assert.ok(xhr.sentBody instanceof FormData);

    // Verify `paths` is serialized as JSON array and appears before `files` entries
    const fieldOrder = Array.from(xhr.sentBody.keys());
    assert.equal(fieldOrder[0], 'paths');
    assert.equal(fieldOrder[1], 'files');
    assert.deepEqual(
      JSON.parse(String(xhr.sentBody.get('paths'))),
      ['Folder/sub/a.txt', 'Folder/b.txt'],
    );

    xhr.emitProgress(150, 300);
    xhr.emitLoad(201, { uploadedCount: 2 });

    const res = await handle.promise;
    assert.equal(res.ok, true);
    assert.equal(res.aborted, false);
    assert.equal(res.status, 201);
    assert.deepEqual(progressEvents, [[150, 300]]);
  });

  it('chunks 250 files into 2 batches (200 + 50) under one unified progress bar and forwards headers on every batch', async () => {
    const files = Array.from({ length: 250 }, (_, idx) => ({
      file: makeFile(`img-${idx}.jpg`, 1000),
      relativePath: `Photos/img-${idx}.jpg`,
    }));
    const { items } = stageGuestFiles([], files);
    assert.equal(items.length, 250);
    assert.equal(GUEST_UPLOAD_BATCH_SIZE, 200);

    const xhrs: MockXhr[] = [];
    const progressLog: GuestUploadProgress[] = [];
    const finalStatuses = new Map<string, GuestQueueItemStatus>();
    let clock = 1000;

    const handle = runGuestUploadQueue({
      url: '/api/share/tok/upload',
      items,
      headers: {
        'x-airbridge-share-access': 'pin-123',
        'x-airbridge-share-approval': 'appr-456',
      },
      now: () => clock,
      onProgress: (p) => progressLog.push(p),
      onItemStatuses: (updates) => {
        for (const [id, st] of updates) {
          finalStatuses.set(id, st);
        }
      },
      xhrFactory: () => {
        const xhr = new MockXhr();
        xhrs.push(xhr);
        // Simulate async progress + completion on next microtasks
        queueMicrotask(() => {
          const batchPaths = JSON.parse(String(xhr.sentBody?.get('paths') || '[]')) as string[];
          const batchBytes = batchPaths.length * 1000;
          clock += 500;
          xhr.emitProgress(batchBytes / 2, batchBytes);
          clock += 500;
          xhr.emitLoad(201, { uploadedCount: batchPaths.length });
        });
        return xhr;
      },
    });

    const result = await handle.promise;
    assert.equal(result.ok, true);
    assert.equal(result.aborted, false);
    assert.equal(result.uploadedCount, 250);
    assert.equal(xhrs.length, 2);

    // Every batch receives PIN and approval headers
    for (const xhr of xhrs) {
      assert.equal(xhr.headers['x-airbridge-share-access'], 'pin-123');
      assert.equal(xhr.headers['x-airbridge-share-approval'], 'appr-456');
    }
    assert.equal(JSON.parse(String(xhrs[0].sentBody?.get('paths'))).length, 200);
    assert.equal(JSON.parse(String(xhrs[1].sentBody?.get('paths'))).length, 50);

    // Unified progress reaches 100% across all 250,000 bytes
    const lastProgress = progressLog[progressLog.length - 1];
    assert.equal(lastProgress.percent, 100);
    assert.equal(lastProgress.loadedBytes, 250_000);
    assert.equal(lastProgress.totalBytes, 250_000);

    // Every item transitioned to done
    for (const item of items) {
      assert.equal(finalStatuses.get(item.id), 'done');
    }
  });

  it('aborts the active XHR immediately, skips remaining batches, and marks remaining items canceled', async () => {
    const files = Array.from({ length: 205 }, (_, idx) => ({
      file: makeFile(`f-${idx}.bin`, 1000),
      relativePath: `Archive/f-${idx}.bin`,
    }));
    const { items } = stageGuestFiles([], files);
    const xhrs: MockXhr[] = [];
    const statuses = new Map<string, GuestQueueItemStatus>();

    const handle = runGuestUploadQueue({
      url: '/api/share/tok/upload',
      items,
      onItemStatuses: (updates) => {
        for (const [id, st] of updates) {
          statuses.set(id, st);
        }
      },
      xhrFactory: () => {
        const xhr = new MockXhr();
        xhrs.push(xhr);
        return xhr;
      },
    });

    // Wait a tick for batch 1 XHR to open and send
    await Promise.resolve();
    assert.equal(xhrs.length, 1);

    handle.abort();
    const res = await handle.promise;
    assert.equal(res.ok, false);
    assert.equal(res.aborted, true);
    assert.equal(xhrs.length, 1, 'Batch 2 must never start after cancel');
    assert.equal(xhrs[0].aborted, true);
    assert.equal(statuses.get(items[0].id), 'canceled');
    assert.equal(statuses.get(items[204].id), 'canceled');
  });

  it('computes per-item batch statuses, smoothed speed, and formatted telemetry strings', () => {
    const { items } = stageGuestFiles([], [
      { file: makeFile('a.png', 100), relativePath: 'Dir/a.png' },
      { file: makeFile('b.pdf', 100), relativePath: 'Dir/b.pdf' },
      { file: makeFile('c.mp4', 800), relativePath: 'Dir/c.mp4' },
      { file: makeFile('d.txt', 200), relativePath: 'Dir/d.txt' },
    ]);

    const mid = computeBatchItemStatuses(items, 500);
    assert.equal(mid.get(items[0].id), 'done');
    assert.equal(mid.get(items[1].id), 'done');
    assert.equal(mid.get(items[2].id), 'uploading');
    assert.equal(mid.get(items[3].id), 'queued');

    const estimator = createSpeedEstimator(0);
    const sample1 = estimator.update(10 * 1024 * 1024, 50 * 1024 * 1024, 1000);
    assert.ok(sample1.bytesPerSec > 0);
    assert.ok(sample1.etaSeconds !== null && sample1.etaSeconds > 3.5 && sample1.etaSeconds < 4.5);

    assert.equal(formatTransferSpeed(18.4 * 1024 * 1024), '18.4 MB/s');
    assert.equal(formatTransferSpeed(512 * 1024), '512.0 KB/s');
    assert.equal(formatEtaSeconds(4), '4s');
    assert.equal(formatEtaSeconds(75), '1m 15s');
    assert.equal(formatEtaSeconds(0.2), '<1s');
  });
});
