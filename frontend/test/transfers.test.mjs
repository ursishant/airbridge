import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import createJiti from 'jiti';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const jiti = createJiti(import.meta.url, { interopDefault: true });

function installBrowserMocks({ origin = 'http://192.168.1.42:5050' } = {}) {
  const storage = new Map();
  const clickedLinks = [];

  globalThis.localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => { storage.set(k, String(v)); },
    removeItem: (k) => { storage.delete(k); },
    clear: () => { storage.clear(); },
  };

  globalThis.window = {
    location: {
      protocol: new URL(origin).protocol,
      origin,
      hostname: new URL(origin).hostname,
    },
    URL: {
      createObjectURL: () => 'blob:mock-url',
      revokeObjectURL: () => {},
    },
  };

  globalThis.document = {
    createElement: (tag) => ({
      tagName: tag.toUpperCase(),
      href: '',
      download: '',
      style: {},
      click() {
        clickedLinks.push({ href: this.href, download: this.download });
      },
    }),
    body: {
      appendChild: () => {},
      removeChild: () => {},
    },
  };

  return { clickedLinks, storage };
}

class MockFile {
  constructor(name, size) {
    this.name = name;
    this.size = size;
  }
  slice(start = 0, end = this.size) {
    const clampedStart = Math.max(0, Math.min(this.size, start));
    const clampedEnd = Math.max(clampedStart, Math.min(this.size, end));
    return { size: clampedEnd - clampedStart, name: this.name };
  }
}

class MockFormData {
  constructor() {
    this.entries = [];
  }
  append(key, value, filename) {
    this.entries.push({ key, value, filename });
  }
  get(key) {
    const found = this.entries.find((e) => e.key === key);
    return found ? found.value : null;
  }
}

describe('chunkedUpload abort and partial failure recovery', () => {
  const originalXHR = globalThis.XMLHttpRequest;
  const originalFormData = globalThis.FormData;
  const originalWindow = globalThis.window;
  const originalLocalStorage = globalThis.localStorage;
  let chunkedUpload;

  beforeEach(async () => {
    installBrowserMocks();
    globalThis.FormData = MockFormData;
    chunkedUpload = jiti(path.resolve(__dirname, '../src/utils/chunkedUpload.ts'));
  });

  afterEach(() => {
    globalThis.XMLHttpRequest = originalXHR;
    globalThis.FormData = originalFormData;
    globalThis.window = originalWindow;
    globalThis.localStorage = originalLocalStorage;
  });

  it('aborts in-flight XHRs immediately on AbortSignal and skips retries', async () => {
    const activeXhrs = [];
    let abortCalls = 0;

    globalThis.XMLHttpRequest = class MockXHR {
      constructor() {
        this.status = 0;
        this.responseText = '';
        this.upload = {};
        this._listeners = new Map();
      }
      addEventListener(type, fn) {
        if (!this._listeners.has(type)) this._listeners.set(type, []);
        this._listeners.get(type).push(fn);
      }
      _emit(type) {
        for (const fn of this._listeners.get(type) || []) fn();
      }
      open(method, url) {
        this.method = method;
        this.url = url;
      }
      setRequestHeader() {}
      send(body) {
        this.body = body;
        activeXhrs.push(this);
      }
      abort() {
        abortCalls++;
        this._emit('loadend');
        this.onabort?.();
      }
    };

    const controller = new AbortController();
    const largeFile = new MockFile('movie.mp4', 20 * 1024 * 1024); // 20MB -> chunked upload
    const uploadPromise = chunkedUpload.uploadFilesSmartly(
      [{ file: largeFile, relativePath: 'movie.mp4' }],
      'Test Mac',
      () => {},
      { signal: controller.signal }
    );

    // Wait one microtask tick for chunk workers to open XHRs
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(activeXhrs.length > 0, 'expected in-flight chunk XHRs');
    const startedBeforeAbort = activeXhrs.length;

    controller.abort();
    const result = await uploadPromise;

    assert.equal(result.ok, false);
    assert.equal(result.status, 'cancelled');
    assert.equal(result.cancelled, true);
    assert.equal(abortCalls, startedBeforeAbort, 'every active XHR should be aborted');
    assert.equal(activeXhrs.length, startedBeforeAbort, 'no retry XHRs should start after abort');
  });

  it('preserves failed TraversedFile records on partial multi-file failure and retries only failed files', async () => {
    const uploadedFilenames = [];
    let shouldFailBeta = true;

    globalThis.XMLHttpRequest = class MockXHR {
      constructor() {
        this.status = 0;
        this.responseText = '';
        this.upload = {};
        this._listeners = new Map();
      }
      addEventListener(type, fn) {
        if (!this._listeners.has(type)) this._listeners.set(type, []);
        this._listeners.get(type).push(fn);
      }
      _emit(type) {
        for (const fn of this._listeners.get(type) || []) fn();
      }
      open(method, url) {
        this.method = method;
        this.url = url;
      }
      setRequestHeader() {}
      send(body) {
        const filename = body.get('filename');
        const chunkIndex = Number(body.get('chunkIndex'));
        const totalChunks = Number(body.get('totalChunks'));
        const fileSize = Number(body.get('fileSize'));
        uploadedFilenames.push(filename);

        queueMicrotask(() => {
          if (filename === 'beta.bin' && shouldFailBeta) {
            this.status = 403;
            this.responseText = JSON.stringify({ error: 'Uploads paused by host' });
            this._emit('loadend');
            this.onload?.();
            return;
          }
          this.status = 200;
          const isLast = chunkIndex === totalChunks - 1;
          this.responseText = JSON.stringify(
            isLast ? { completed: true, file: { size: fileSize } } : { ok: true }
          );
          this._emit('loadend');
          this.onload?.();
        });
      }
      abort() {
        this._emit('loadend');
        this.onabort?.();
      }
    };

    const alphaItem = { file: new MockFile('alpha.bin', 16 * 1024 * 1024), relativePath: 'dir/alpha.bin' };
    const betaItem = { file: new MockFile('beta.bin', 16 * 1024 * 1024), relativePath: 'dir/beta.bin' };

    const firstResult = await chunkedUpload.uploadFilesSmartly(
      [alphaItem, betaItem],
      'Test Mac',
      () => {}
    );

    assert.equal(firstResult.ok, false);
    assert.equal(firstResult.status, 'partial');
    assert.equal(firstResult.cancelled, false);
    assert.equal(firstResult.succeededCount, 1);
    assert.equal(firstResult.totalFiles, 2);
    assert.equal(firstResult.failedItems.length, 1);
    assert.equal(firstResult.failedItems[0].item, betaItem, 'failed TraversedFile reference must be preserved');
    assert.equal(firstResult.failedItems[0].relativePath, 'dir/beta.bin');
    assert.match(firstResult.failedItems[0].reason, /Uploads paused by host/);

    // Now retry only the failed items
    uploadedFilenames.length = 0;
    shouldFailBeta = false;
    const retryItems = firstResult.failedItems.map((entry) => entry.item);
    const retryResult = await chunkedUpload.uploadFilesSmartly(retryItems, 'Test Mac', () => {});

    assert.equal(retryResult.ok, true);
    assert.equal(retryResult.status, 'completed');
    assert.equal(retryResult.succeededCount, 1);
    assert.equal(retryResult.failedItems.length, 0);
    assert.ok(uploadedFilenames.every((name) => name === 'beta.bin'), 'retry should only upload failed file');
  });
});

describe('downloadFileSafely cancellation, terminal HTTP errors, and state isolation', () => {
  const originalFetch = globalThis.fetch;
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  const originalLocalStorage = globalThis.localStorage;
  let downloadMod;
  let downloadStateMod;
  let clickedLinks;

  beforeEach(async () => {
    ({ clickedLinks } = installBrowserMocks({ origin: 'http://192.168.1.42:5050' }));
    downloadMod = jiti(path.resolve(__dirname, '../src/utils/download.ts'));
    downloadStateMod = jiti(path.resolve(__dirname, '../src/utils/downloadState.ts'));
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    globalThis.window = originalWindow;
    globalThis.document = originalDocument;
    globalThis.localStorage = originalLocalStorage;
  });

  it('returns cancelled on showSaveFilePicker AbortError and never falls back or toasts Saved', async () => {
    let fetchCalls = 0;
    globalThis.fetch = async () => {
      fetchCalls++;
      throw new Error('fetch should not be called');
    };
    globalThis.window.showSaveFilePicker = async () => {
      const err = new Error('The user aborted a request.');
      err.name = 'AbortError';
      throw err;
    };

    const result = await downloadMod.downloadFileSafely(
      '/api/files/huge-archive.zip',
      'huge-archive.zip',
      300 * 1024 * 1024 // >= 256MB -> Tier 1 save picker
    );

    assert.equal(result.status, 'cancelled');
    assert.equal(fetchCalls, 0);
    assert.equal(clickedLinks.length, 0, 'must not fall back to native anchor click');

    const toast = downloadStateMod.getDownloadResultToast('huge-archive.zip', result);
    assert.equal(toast.type, 'info');
    assert.match(toast.message, /Download cancelled/);
    assert.doesNotMatch(toast.message, /Saved/i);
  });

  for (const statusCode of [401, 403, 404, 410]) {
    it(`returns failed on HTTP ${statusCode} without retrying or falling back to native download`, async () => {
      let fetchCalls = 0;
      globalThis.fetch = async () => {
        fetchCalls++;
        return {
          status: statusCode,
          headers: new Headers(),
        };
      };

      const result = await downloadMod.downloadFileSafely(
        '/api/files/protected.bin',
        'protected.bin',
        8 * 1024 * 1024 // 8MB -> desktop parallel range download
      );

      assert.equal(result.status, 'failed');
      assert.equal(result.httpStatus, statusCode);
      assert.equal(clickedLinks.length, 0, 'must not trigger native anchor fallback on terminal HTTP errors');
      assert.ok(fetchCalls <= 4, 'must not retry terminal HTTP errors');

      const toast = downloadStateMod.getDownloadResultToast('protected.bin', result);
      assert.equal(toast.type, 'error');
      assert.match(toast.message, new RegExp(String(statusCode)));
      assert.doesNotMatch(toast.message, /Saved/i);
    });
  }

  it('aborts active range fetches and open disk writer stream on AbortSignal', async () => {
    let writableAborted = false;
    let writableClosed = false;
    let abortedFetches = 0;

    globalThis.window.showSaveFilePicker = async () => ({
      createWritable: async () => ({
        write: async () => {},
        close: async () => { writableClosed = true; },
        abort: async () => { writableAborted = true; },
      }),
    });

    globalThis.fetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        const onAbort = () => {
          abortedFetches++;
          const err = new Error('Aborted');
          err.name = 'AbortError';
          reject(err);
        };
        if (init?.signal?.aborted) {
          onAbort();
        } else {
          init?.signal?.addEventListener('abort', onAbort, { once: true });
        }
      });

    const controller = new AbortController();
    const promise = downloadMod.downloadFileSafely(
      '/api/files/big-video.mov',
      'big-video.mov',
      300 * 1024 * 1024,
      undefined,
      undefined,
      controller.signal
    );

    await new Promise((r) => setTimeout(r, 15));
    controller.abort();
    const result = await promise;

    assert.equal(result.status, 'cancelled');
    assert.ok(abortedFetches > 0, 'expected in-flight range fetches to abort');
    assert.equal(writableAborted, true, 'expected open FileSystemWritableFileStream to abort');
    assert.equal(writableClosed, false, 'aborted stream must not close');
    assert.equal(clickedLinks.length, 0);
  });

  it('isolates concurrent download state entries and maps all four DownloadResult outcomes accurately', () => {
    let state = {};
    state = downloadStateMod.startDownloadEntry(state, 'alpha.mp4', 'alpha.mp4');
    state = downloadStateMod.startDownloadEntry(state, 'beta.zip', 'beta.zip');

    state = downloadStateMod.updateDownloadEntryProgress(state, 'alpha.mp4', { percent: 42, speedMBs: 55.2 });
    state = downloadStateMod.updateDownloadEntryProgress(state, 'beta.zip', { percent: 17, speedMBs: 31.0 });

    assert.equal(state['alpha.mp4'].progress.percent, 42);
    assert.equal(state['beta.zip'].progress.percent, 17);

    // Finishing or cancelling alpha.mp4 leaves beta.zip untouched
    state = downloadStateMod.removeDownloadEntry(state, 'alpha.mp4');
    assert.equal(state['alpha.mp4'], undefined);
    assert.equal(state['beta.zip'].progress.percent, 17);
    assert.equal(state['beta.zip'].progress.speedMBs, 31.0);

    // Toast mapping for all four outcomes
    const savedToast = downloadStateMod.getDownloadResultToast('alpha.mp4', {
      status: 'saved',
      mode: 'parallel',
      stats: { durationMs: 2500, avgSpeedMBs: 40, mode: 'parallel' },
    });
    assert.equal(savedToast.type, 'success');
    assert.match(savedToast.message, /^Saved alpha\.mp4/);

    const nativeToast = downloadStateMod.getDownloadResultToast('folder.zip', {
      status: 'native_started',
      mode: 'native',
    });
    assert.equal(nativeToast.type, 'info');
    assert.match(nativeToast.message, /Download started in browser/);
    assert.doesNotMatch(nativeToast.message, /Saved/i);

    const cancelledToast = downloadStateMod.getDownloadResultToast('alpha.mp4', {
      status: 'cancelled',
    });
    assert.equal(cancelledToast.type, 'info');
    assert.match(cancelledToast.message, /Download cancelled/);

    const failedToast = downloadStateMod.getDownloadResultToast('alpha.mp4', {
      status: 'failed',
      error: 'File not found (HTTP 404)',
      httpStatus: 404,
    });
    assert.equal(failedToast.type, 'error');
    assert.match(failedToast.message, /File not found/);
  });
});
