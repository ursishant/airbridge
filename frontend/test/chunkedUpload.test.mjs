import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createServer } from 'vite';

const FRONTEND_DIR = path.resolve(import.meta.dirname, '..');

// Minimal browser globals for chunkedUpload.ts
globalThis.window = {
  location: { origin: 'http://localhost:8080', hostname: 'localhost', protocol: 'http:' },
};
globalThis.localStorage = {
  _map: new Map(),
  getItem(k) { return this._map.get(k) ?? null; },
  setItem(k, v) { this._map.set(k, String(v)); },
  removeItem(k) { this._map.delete(k); },
};

class MockFormData {
  constructor() { this.entries = new Map(); }
  append(k, v) { this.entries.set(k, v); }
  get(k) { return this.entries.get(k); }
}
globalThis.FormData = MockFormData;

function makeMockFile(name, size) {
  return {
    name,
    size,
    slice(start, end) {
      return { size: Math.max(0, Math.min(size, end) - start) };
    },
  };
}

let viteServer;
let uploadFilesSmartly;

test.before(async () => {
  viteServer = await createServer({
    root: FRONTEND_DIR,
    logLevel: 'silent',
    server: { middlewareMode: true },
    appType: 'custom',
  });
  const mod = await viteServer.ssrLoadModule('/src/utils/chunkedUpload.ts');
  uploadFilesSmartly = mod.uploadFilesSmartly;
});

test.after(async () => {
  await viteServer?.close();
});

test('18 concurrent XHRs firing every 50ms for 5s emit <= 50 throttled progress ticks (instead of 1,800)', async () => {
  let fakeNow = 1000;
  const origPerfNow = performance.now.bind(performance);
  performance.now = () => fakeNow;

  const activeXhrs = [];
  class ControlledXHR {
    constructor() {
      this.upload = {};
      this.headers = {};
      this.status = 200;
      this.responseText = '';
      this._listeners = {};
    }
    open(method, url) { this.method = method; this.url = url; }
    setRequestHeader(k, v) { this.headers[k] = v; }
    addEventListener(evt, fn) { (this._listeners[evt] ||= []).push(fn); }
    abort() {}
    send(formData) {
      this.formData = formData;
      activeXhrs.push(this);
    }
    emitProgress(loaded, total) {
      this.upload.onprogress?.({ lengthComputable: true, loaded, total });
    }
    complete(status = 200, body = { success: true }) {
      this.status = status;
      this.responseText = JSON.stringify(body);
      this.onload?.();
      for (const fn of this._listeners.loadend || []) fn();
    }
  }
  const origXHR = globalThis.XMLHttpRequest;
  globalThis.XMLHttpRequest = ControlledXHR;

  try {
    // 3 large files x 24MB (6 chunks of 4MB each) = 18 concurrent XHRs
    const fileSize = 24 * 1024 * 1024;
    const chunkSize = 4 * 1024 * 1024;
    const items = [0, 1, 2].map((i) => ({
      file: makeMockFile(`video_${i}.mp4`, fileSize),
      relativePath: `video_${i}.mp4`,
    }));

    const events = [];
    const uploadPromise = uploadFilesSmartly(items, 'Tester', (info) => {
      events.push({ ...info, t: fakeNow });
    });

    // Wait for microtasks so all 18 XHRs are created
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(activeXhrs.length, 18, 'Expected 18 concurrent chunk XHRs (3 files x 6 chunks)');

    // Fire 100 ticks at 50ms intervals (5 seconds total -> 1,800 XHR progress events)
    let totalRawTicks = 0;
    for (let tick = 1; tick <= 100; tick++) {
      fakeNow = 1000 + tick * 50;
      const loaded = Math.min(chunkSize, Math.floor((tick / 100) * chunkSize));
      for (const xhr of activeXhrs) {
        xhr.emitProgress(loaded, chunkSize);
        totalRawTicks++;
      }
    }

    assert.equal(totalRawTicks, 1800, 'Should have fired 1,800 raw XHR progress events');
    const activeTickCount = events.length;
    assert.ok(
      activeTickCount <= 50,
      `Expected <= 50 throttled callbacks during 5s active transfer, got ${activeTickCount}`
    );
    assert.ok(
      activeTickCount >= 45,
      `Expected ~50 throttled callbacks (10 Hz) during 5s active transfer, got ${activeTickCount}`
    );
    assert.ok(
      events.every((e) => e.percent <= 99),
      'No pre-completion event should exceed 99%'
    );

    // Complete all 18 XHRs (mark last chunk of each file completed: true)
    const byFile = new Map();
    for (const xhr of activeXhrs) {
      const fid = xhr.formData.get('fileId');
      if (!byFile.has(fid)) byFile.set(fid, []);
      byFile.get(fid).push(xhr);
    }
    fakeNow += 10;
    for (const xhrs of byFile.values()) {
      xhrs.forEach((xhr, idx) => {
        const isLast = idx === xhrs.length - 1;
        xhr.complete(200, isLast ? { completed: true, file: { size: fileSize } } : { success: true });
      });
    }

    const result = await uploadPromise;
    assert.equal(result.ok, true);
    assert.equal(result.totalBytes, fileSize * 3);

    const lastEvent = events[events.length - 1];
    assert.equal(lastEvent.percent, 100);
    assert.equal(lastEvent.currentFileName, 'Complete');
    assert.equal(lastEvent.etaSecs, 0);
  } finally {
    performance.now = origPerfNow;
    globalThis.XMLHttpRequest = origXHR;
  }
});

test('Single-file fast path throttles ticks and forces 100% completion even under 100ms', async () => {
  let fakeNow = 2000;
  const origPerfNow = performance.now.bind(performance);
  performance.now = () => fakeNow;

  const origXHR = globalThis.XMLHttpRequest;
  let lastXhr;
  globalThis.XMLHttpRequest = class {
    constructor() { this.upload = {}; this._listeners = {}; }
    open() {}
    setRequestHeader() {}
    addEventListener(evt, fn) { (this._listeners[evt] ||= []).push(fn); }
    abort() {}
    send() { lastXhr = this; }
    finish() {
      this.status = 200;
      this.responseText = JSON.stringify({ success: true });
      this.onload?.();
      for (const fn of this._listeners.loadend || []) fn();
    }
  };

  try {
    // Subcase A: finishes in 30ms (< 100ms)
    const fastEvents = [];
    const fileSize = 512 * 1024;
    const fastPromise = uploadFilesSmartly(
      [{ file: makeMockFile('quick.txt', fileSize), relativePath: 'quick.txt' }],
      'Tester',
      (info) => fastEvents.push(info)
    );
    await new Promise((r) => setTimeout(r, 5));
    fakeNow += 10;
    lastXhr.upload.onprogress({ lengthComputable: true, loaded: fileSize / 2, total: fileSize });
    fakeNow += 10;
    lastXhr.upload.onprogress({ lengthComputable: true, loaded: fileSize, total: fileSize });
    fakeNow += 10;
    lastXhr.finish();

    const fastResult = await fastPromise;
    assert.equal(fastResult.ok, true);
    assert.equal(fastEvents.length, 2, 'Expected 1 initial tick + 1 forced 100% completion');
    assert.equal(fastEvents[0].percent, 50);
    assert.equal(fastEvents[1].percent, 100);
    assert.equal(fastEvents[1].currentFileName, 'Complete');

    // Subcase B: 2000ms single file firing every 20ms (100 ticks) -> <= 21 ticks + final 100%
    const slowEvents = [];
    const slowPromise = uploadFilesSmartly(
      [{ file: makeMockFile('doc.pdf', 10 * 1024 * 1024), relativePath: 'doc.pdf' }],
      'Tester',
      (info) => slowEvents.push(info)
    );
    await new Promise((r) => setTimeout(r, 5));
    for (let i = 1; i <= 100; i++) {
      fakeNow += 20;
      lastXhr.upload.onprogress({
        lengthComputable: true,
        loaded: Math.floor((i / 100) * 10 * 1024 * 1024),
        total: 10 * 1024 * 1024,
      });
    }
    fakeNow += 10;
    lastXhr.finish();

    await slowPromise;
    assert.ok(slowEvents.length <= 22, `Expected <= 22 callbacks for 2s upload, got ${slowEvents.length}`);
    assert.equal(slowEvents[slowEvents.length - 1].percent, 100);
  } finally {
    performance.now = origPerfNow;
    globalThis.XMLHttpRequest = origXHR;
  }
});

test('Chunk retry subtracts failed bytes accurately without drift or exceeding 99%', async () => {
  let fakeNow = 5000;
  const origPerfNow = performance.now.bind(performance);
  performance.now = () => fakeNow;

  const origXHR = globalThis.XMLHttpRequest;
  const origSetTimeout = globalThis.setTimeout;
  const xhrs = [];

  globalThis.XMLHttpRequest = class {
    constructor() { this.upload = {}; this._listeners = {}; }
    open() {}
    setRequestHeader() {}
    addEventListener(evt, fn) { (this._listeners[evt] ||= []).push(fn); }
    abort() {}
    send(formData) {
      this.formData = formData;
      this.chunkIndex = Number(formData.get('chunkIndex'));
      xhrs.push(this);
    }
    failNetwork() {
      this.onerror?.();
      for (const fn of this._listeners.loadend || []) fn();
    }
    complete(body) {
      this.status = 200;
      this.responseText = JSON.stringify(body);
      this.onload?.();
      for (const fn of this._listeners.loadend || []) fn();
    }
  };

  try {
    // 16MB file = 4 chunks of 4MB each
    const fileSize = 16 * 1024 * 1024;
    const chunkSize = 4 * 1024 * 1024;
    const events = [];

    const promise = uploadFilesSmartly(
      [{ file: makeMockFile('archive.zip', fileSize), relativePath: 'archive.zip' }],
      'Tester',
      (info) => events.push({ ...info })
    );

    await new Promise((r) => origSetTimeout(r, 10));
    assert.equal(xhrs.length, 4);

    // All 4 chunks reach 50% (total 8MB / 16MB = 50%)
    fakeNow += 150;
    for (const xhr of xhrs) {
      xhr.upload.onprogress({ lengthComputable: true, loaded: chunkSize / 2, total: chunkSize });
    }
    // Force an emit at +150ms
    fakeNow += 150;
    xhrs[0].upload.onprogress({ lengthComputable: true, loaded: chunkSize / 2, total: chunkSize });
    assert.equal(events[events.length - 1].percent, 50);

    // Fail chunk 1 (drops 2MB -> total 6MB / 16MB = 38%)
    fakeNow += 150;
    xhrs[1].failNetwork();

    // Wait for retry backoff (~280ms)
    await new Promise((r) => origSetTimeout(r, 380));
    assert.equal(xhrs.length, 5, 'Expected chunk 1 to retry');

    // Emit progress on chunk 0 to observe accurate 6MB/16MB = 38% (not 50%!)
    fakeNow += 150;
    xhrs[0].upload.onprogress({ lengthComputable: true, loaded: chunkSize / 2, total: chunkSize });
    assert.equal(events[events.length - 1].percent, 38, 'Failed chunk bytes should have been subtracted cleanly');

    // Complete all chunks (original 0, 2, 3 and retried 4)
    fakeNow += 150;
    xhrs[0].upload.onprogress({ lengthComputable: true, loaded: chunkSize, total: chunkSize });
    xhrs[2].upload.onprogress({ lengthComputable: true, loaded: chunkSize, total: chunkSize });
    xhrs[3].upload.onprogress({ lengthComputable: true, loaded: chunkSize, total: chunkSize });
    xhrs[4].upload.onprogress({ lengthComputable: true, loaded: chunkSize, total: chunkSize });
    assert.ok(events.every((e) => e.percent <= 99), 'Progress must never exceed 99% before completion');

    xhrs[0].complete({ success: true });
    xhrs[2].complete({ success: true });
    xhrs[3].complete({ success: true });
    xhrs[4].complete({ completed: true, file: { size: fileSize } });

    const res = await promise;
    assert.equal(res.ok, true);
    assert.equal(events[events.length - 1].percent, 100);
  } finally {
    performance.now = origPerfNow;
    globalThis.XMLHttpRequest = origXHR;
  }
});

test('Small-file batches handle retry and partial failure cleanup without exceeding 99%', async () => {
  let fakeNow = 9000;
  const origPerfNow = performance.now.bind(performance);
  performance.now = () => fakeNow;

  const origXHR = globalThis.XMLHttpRequest;
  const origSetTimeout = globalThis.setTimeout;
  const batchXhrs = [];

  globalThis.XMLHttpRequest = class {
    constructor() { this.upload = {}; this._listeners = {}; }
    open() {}
    setRequestHeader() {}
    addEventListener(evt, fn) { (this._listeners[evt] ||= []).push(fn); }
    abort() {}
    send(formData) {
      this.formData = formData;
      batchXhrs.push(this);
    }
    complete(status, body = { success: true }) {
      this.status = status;
      this.responseText = JSON.stringify(body);
      this.onload?.();
      for (const fn of this._listeners.loadend || []) fn();
    }
  };

  try {
    // 2 batches: each 10MB file (2 files -> >100MB triggers 2 batches? Wait: 100MB threshold or 200 files)
    // Create 12 files of 10MB each -> batch 0 has 10 files (100MB), batch 1 has 2 files (20MB)
    const fileSize = 10 * 1024 * 1024;
    const items = Array.from({ length: 12 }, (_, i) => ({
      file: makeMockFile(`small_${i}.bin`, fileSize),
      relativePath: `small_${i}.bin`,
    }));

    const events = [];
    const promise = uploadFilesSmartly(items, 'Tester', (info) => events.push({ ...info }));

    await new Promise((r) => origSetTimeout(r, 10));
    assert.equal(batchXhrs.length, 2, 'Expected 2 concurrent small-file batches');

    // Batch 0 uploads 50MB (50/120 = 42%), Batch 1 uploads 10MB (total 60/120 = 50%)
    fakeNow += 150;
    batchXhrs[0].upload.onprogress({ lengthComputable: true, loaded: 50 * 1024 * 1024, total: 100 * 1024 * 1024 });
    fakeNow += 150;
    batchXhrs[1].upload.onprogress({ lengthComputable: true, loaded: 10 * 1024 * 1024, total: 20 * 1024 * 1024 });
    assert.equal(events[events.length - 1].percent, 50);

    // Batch 1 fails with non-retryable 400 -> deleteActiveBytes cleans up 10MB
    batchXhrs[1].complete(400, { error: 'Rejected file type' });
    await new Promise((r) => origSetTimeout(r, 10));

    // Batch 0 progresses to 60MB (60/120 = 50%, NOT 70/120 = 58%!)
    fakeNow += 150;
    batchXhrs[0].upload.onprogress({ lengthComputable: true, loaded: 60 * 1024 * 1024, total: 100 * 1024 * 1024 });
    assert.equal(events[events.length - 1].percent, 50, 'Failed batch bytes should be removed from activeBytesTotal');

    // Complete batch 0 -> forces batch completion milestone
    fakeNow += 10;
    batchXhrs[0].complete(200);

    await assert.rejects(promise, /Failed to upload 2 file\(s\)/);
    assert.ok(events.every((e) => e.percent <= 99), 'Partial failure must never emit 100%');
    // Batch 0 completion milestone was forced (100MB / 120MB = 83%)
    assert.equal(events[events.length - 1].percent, 83);
  } finally {
    performance.now = origPerfNow;
    globalThis.XMLHttpRequest = origXHR;
  }
});
