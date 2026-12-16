import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '..');

async function loadChunkedUpload() {
  const server = await createServer({
    root: frontendRoot,
    logLevel: 'silent',
    server: { middlewareMode: true, hmr: false },
    appType: 'custom',
  });
  const mod = await server.ssrLoadModule('/src/utils/chunkedUpload.ts');
  return { mod, close: () => server.close() };
}

function makeFakeFile(name, size) {
  return {
    name,
    size,
    slice(start, end) {
      return { size: Math.max(0, Math.min(size, end) - start) };
    },
  };
}

class MockFormData {
  constructor() {
    this.entries = new Map();
  }
  append(key, value) {
    this.entries.set(key, value);
  }
  get(key) {
    return this.entries.get(key);
  }
}

test('chunkedUpload throttles 18 concurrent XHRs over 5 seconds to at most 51 callbacks', async (t) => {
  const { mod, close } = await loadChunkedUpload();
  t.after(async () => {
    await close();
  });

  // Deterministic virtual clock
  let virtualNow = 1000;
  const origPerfNow = performance.now.bind(performance);
  const origXHR = globalThis.XMLHttpRequest;
  const origFormData = globalThis.FormData;
  const origWindow = globalThis.window;

  const activeXhrs = [];
  const fileChunkCounts = new Map();

  class MockXMLHttpRequest {
    constructor() {
      this.upload = { onprogress: null };
      this.status = 200;
      this.responseText = '';
      this.onload = null;
      this.onerror = null;
      this.ontimeout = null;
      this._listeners = new Map();
    }
    open(_method, url) {
      this.url = url;
    }
    setRequestHeader() {}
    addEventListener(type, fn) {
      this._listeners.set(type, fn);
    }
    abort() {}
    send(formData) {
      this.formData = formData;
      this.chunkSize = formData.get('chunk')?.size ?? 0;
      this.fileId = formData.get('fileId');
      this.fileSize = Number(formData.get('fileSize'));
      this.totalChunks = Number(formData.get('totalChunks'));
      activeXhrs.push(this);
    }
    fireProgress(loaded) {
      if (this.upload.onprogress) {
        this.upload.onprogress({ lengthComputable: true, loaded });
      }
    }
    complete() {
      const done = (fileChunkCounts.get(this.fileId) ?? 0) + 1;
      fileChunkCounts.set(this.fileId, done);
      const isLast = done === this.totalChunks;
      this.status = 200;
      this.responseText = JSON.stringify(
        isLast ? { completed: true, file: { size: this.fileSize } } : { ok: true }
      );
      this._listeners.get('loadend')?.();
      this.onload?.();
    }
  }

  performance.now = () => virtualNow;
  globalThis.XMLHttpRequest = MockXMLHttpRequest;
  Object.defineProperty(globalThis, 'FormData', { value: MockFormData, configurable: true, writable: true });
  globalThis.window = { location: { protocol: 'http:', origin: 'http://localhost:3000' } };

  t.after(() => {
    performance.now = origPerfNow;
    globalThis.XMLHttpRequest = origXHR;
    Object.defineProperty(globalThis, 'FormData', { value: origFormData, configurable: true, writable: true });
    if (origWindow === undefined) delete globalThis.window;
    else globalThis.window = origWindow;
  });

  // 3 large files of 24MB each -> 6 chunks of 4MB each -> 3 * 6 = 18 concurrent XHRs
  const fileSize = 24 * 1024 * 1024;
  const items = [
    { file: makeFakeFile('video1.mp4', fileSize), relativePath: 'video1.mp4' },
    { file: makeFakeFile('video2.mp4', fileSize), relativePath: 'video2.mp4' },
    { file: makeFakeFile('video3.mp4', fileSize), relativePath: 'video3.mp4' },
  ];

  const emissions = [];
  const uploadPromise = mod.uploadFilesSmartly(items, 'TestMac', (info) => {
    emissions.push({ ...info, at: virtualNow });
  });

  // Wait a microtask for all 18 chunk XHRs to start
  await Promise.resolve();
  assert.equal(activeXhrs.length, 18, 'Expected 18 concurrent chunk XHRs (3 files x 6 chunks)');

  // Fire 100 progress ticks (every 50ms over 5,000ms) across all 18 XHRs = 1,800 raw events
  let rawTicks = 0;
  for (let step = 1; step <= 100; step++) {
    virtualNow = 1000 + step * 50;
    const fraction = step / 100;
    for (const xhr of activeXhrs) {
      rawTicks++;
      xhr.fireProgress(Math.floor(xhr.chunkSize * fraction));
    }
  }
  assert.equal(rawTicks, 1800);

  const throttledCountBeforeComplete = emissions.length;
  assert.ok(
    throttledCountBeforeComplete <= 51,
    `Expected <= 51 throttled callbacks over 5s (got ${throttledCountBeforeComplete})`
  );

  // Complete all 18 XHRs at the same timestamp (verifies forced completion emissions)
  for (const xhr of activeXhrs) {
    xhr.complete();
  }

  const result = await uploadPromise;
  assert.equal(result.ok, true);
  assert.equal(result.totalBytes, fileSize * 3);

  // Verify final callback is 100% Complete
  const last = emissions[emissions.length - 1];
  assert.equal(last.percent, 100);
  assert.equal(last.currentFileName, 'Complete');
  assert.equal(last.etaSecs, 0);
});

test('chunkedUpload single small file fast path throttles progress and forces 100% completion', async (t) => {
  const { mod, close } = await loadChunkedUpload();
  t.after(async () => {
    await close();
  });

  let virtualNow = 2000;
  const origPerfNow = performance.now.bind(performance);
  const origXHR = globalThis.XMLHttpRequest;
  const origFormData = globalThis.FormData;
  const origWindow = globalThis.window;

  let currentXhr = null;
  class SingleMockXHR {
    constructor() {
      this.upload = { onprogress: null };
      this.status = 200;
      this.responseText = '{}';
      this._listeners = new Map();
    }
    open() {}
    setRequestHeader() {}
    addEventListener(type, fn) {
      this._listeners.set(type, fn);
    }
    abort() {}
    send() {
      currentXhr = this;
    }
  }

  performance.now = () => virtualNow;
  globalThis.XMLHttpRequest = SingleMockXHR;
  Object.defineProperty(globalThis, 'FormData', { value: MockFormData, configurable: true, writable: true });
  globalThis.window = { location: { protocol: 'http:', origin: 'http://localhost:3000' } };

  t.after(() => {
    performance.now = origPerfNow;
    globalThis.XMLHttpRequest = origXHR;
    Object.defineProperty(globalThis, 'FormData', { value: origFormData, configurable: true, writable: true });
    if (origWindow === undefined) delete globalThis.window;
    else globalThis.window = origWindow;
  });

  const fileSize = 5 * 1024 * 1024;
  const items = [{ file: makeFakeFile('photo.jpg', fileSize), relativePath: 'photo.jpg' }];
  const emissions = [];

  const uploadPromise = mod.uploadFilesSmartly(items, 'TestMac', (info) => {
    emissions.push(info);
  });

  await Promise.resolve();
  assert.ok(currentXhr);

  // Fire 50 rapid progress events spaced 10ms apart (500ms total)
  for (let i = 1; i <= 50; i++) {
    virtualNow = 2000 + i * 10;
    currentXhr.upload.onprogress({ lengthComputable: true, loaded: Math.floor((fileSize * i) / 50) });
  }

  // Should be throttled to ~5 emissions over 500ms
  assert.ok(emissions.length <= 6, `Expected <= 6 emissions over 500ms, got ${emissions.length}`);

  currentXhr._listeners.get('loadend')?.();
  currentXhr.onload();

  const result = await uploadPromise;
  assert.equal(result.ok, true);
  assert.equal(emissions[emissions.length - 1].percent, 100);
});
