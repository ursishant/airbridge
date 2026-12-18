import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { createServer, type ViteDevServer } from 'vite';

type MockXhrBehavior = (xhr: MockXMLHttpRequest, attemptNumber: number) => void;

class MockXMLHttpRequest {
  static behaviors: MockXhrBehavior[] = [];
  static instances: MockXMLHttpRequest[] = [];

  status = 0;
  responseText = '';
  aborted = false;
  method = '';
  url = '';
  headers: Record<string, string> = {};
  upload: { onprogress: ((e: { lengthComputable: boolean; loaded: number }) => void) | null } = {
    onprogress: null,
  };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  ontimeout: (() => void) | null = null;
  onabort: (() => void) | null = null;
  private listeners = new Map<string, Array<() => void>>();
  private settled = false;

  open(method: string, url: string) {
    this.method = method;
    this.url = url;
  }

  setRequestHeader(key: string, val: string) {
    this.headers[key] = val;
  }

  addEventListener(event: string, fn: () => void) {
    const list = this.listeners.get(event) || [];
    list.push(fn);
    this.listeners.set(event, list);
  }

  private emit(event: string) {
    for (const fn of this.listeners.get(event) || []) {
      fn();
    }
  }

  send(_body: unknown) {
    MockXMLHttpRequest.instances.push(this);
    const attempt = MockXMLHttpRequest.instances.length;
    const behavior =
      MockXMLHttpRequest.behaviors[Math.min(attempt - 1, MockXMLHttpRequest.behaviors.length - 1)];
    if (behavior) {
      behavior(this, attempt);
    }
  }

  succeed(status = 200, responseText = '{"success":true}') {
    if (this.settled) return;
    this.settled = true;
    this.status = status;
    this.responseText = responseText;
    this.onload?.();
    this.emit('loadend');
  }

  failHttp(status: number, responseText = '{"error":"Server error"}') {
    if (this.settled) return;
    this.settled = true;
    this.status = status;
    this.responseText = responseText;
    this.onload?.();
    this.emit('loadend');
  }

  failNetwork() {
    if (this.settled) return;
    this.settled = true;
    this.onerror?.();
    this.emit('loadend');
  }

  abort() {
    if (this.settled) return;
    this.settled = true;
    this.aborted = true;
    this.onabort?.();
    this.emit('loadend');
  }
}

function makeFakeFile(name: string, size: number): File {
  if (size <= 1024 * 1024) {
    return new File([new Uint8Array(size)], name, { type: 'application/octet-stream' });
  }
  return {
    name,
    size,
    type: 'application/octet-stream',
    slice(start = 0, end = size) {
      return new Blob([new Uint8Array(Math.max(0, Math.min(size, end) - start))]);
    },
  } as unknown as File;
}

describe('client-side transfer cancel and retry', () => {
  let vite: ViteDevServer;
  let uploadMod: typeof import('../src/utils/chunkedUpload.ts');
  let downloadMod: typeof import('../src/utils/download.ts');

  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  const originalFetch = globalThis.fetch;
  const originalXhr = (globalThis as any).XMLHttpRequest;
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  let nativeAnchorClicks = 0;

  before(async () => {
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/130.0.0.0',
        platform: 'MacIntel',
        maxTouchPoints: 0,
      },
      configurable: true,
      writable: true,
    });

    vite = await createServer({
      root: new URL('..', import.meta.url).pathname,
      server: { middlewareMode: true, hmr: false },
      appType: 'custom',
      logLevel: 'silent',
    });
    uploadMod = (await vite.ssrLoadModule('/src/utils/chunkedUpload.ts')) as typeof import('../src/utils/chunkedUpload.ts');
    downloadMod = (await vite.ssrLoadModule('/src/utils/download.ts')) as typeof import('../src/utils/download.ts');
  });

  after(async () => {
    await vite?.close();
    if (originalNavigator) {
      Object.defineProperty(globalThis, 'navigator', originalNavigator);
    }
  });

  beforeEach(() => {
    nativeAnchorClicks = 0;
    MockXMLHttpRequest.instances = [];
    MockXMLHttpRequest.behaviors = [];
    (globalThis as any).XMLHttpRequest = MockXMLHttpRequest;
    (globalThis as any).document = {
      visibilityState: 'visible',
      addEventListener() {},
      removeEventListener() {},
      createElement() {
        return {
          style: {},
          click() {
            nativeAnchorClicks++;
          },
        };
      },
      body: {
        appendChild() {},
        removeChild() {},
      },
    };
    (globalThis as any).window = {
      location: {
        origin: 'http://192.168.1.50:5050',
        protocol: 'http:',
      },
      addEventListener() {},
      removeEventListener() {},
      URL: {
        createObjectURL: () => 'blob:mock-url',
        revokeObjectURL: () => {},
      },
    };
  });

  afterEach(() => {
    (globalThis as any).window = originalWindow;
    (globalThis as any).document = originalDocument;
    (globalThis as any).XMLHttpRequest = originalXhr;
    globalThis.fetch = originalFetch;
  });

  describe('chunkedUpload AbortSignal and single small-file retry', () => {
    it('aborts in-flight single small-file upload XHR without retrying', async () => {
      const controller = new AbortController();
      MockXMLHttpRequest.behaviors = [
        () => {
          setTimeout(() => controller.abort(), 10);
        },
      ];

      const item = { file: makeFakeFile('photo.jpg', 1024), relativePath: 'photo.jpg' };
      const result = await uploadMod.uploadFilesSmartly([item], 'Tester', () => {}, {
        signal: controller.signal,
      });

      assert.equal(result.ok, false);
      assert.equal(result.status, 'cancelled');
      assert.equal(MockXMLHttpRequest.instances.length, 1);
      assert.equal(MockXMLHttpRequest.instances[0].aborted, true);
    });

    it('retries single small-file upload (< 16MB) up to 3 attempts and succeeds on attempt 3', async () => {
      MockXMLHttpRequest.behaviors = [
        (xhr) => setTimeout(() => xhr.failNetwork(), 5),
        (xhr) => setTimeout(() => xhr.failHttp(503, '{"error":"Busy"}'), 5),
        (xhr) => setTimeout(() => xhr.succeed(200), 5),
      ];

      const item = { file: makeFakeFile('notes.txt', 2048), relativePath: 'notes.txt' };
      const result = await uploadMod.uploadFilesSmartly([item], 'Tester', () => {});

      assert.equal(result.ok, true);
      assert.equal(result.status, 'completed');
      assert.equal(MockXMLHttpRequest.instances.length, 3);
    });

    it('returns failed status after 3 failed retryable attempts on single small-file upload', async () => {
      MockXMLHttpRequest.behaviors = [
        (xhr) => setTimeout(() => xhr.failHttp(502, '{"error":"Bad Gateway"}'), 5),
      ];

      const item = { file: makeFakeFile('report.pdf', 4096), relativePath: 'report.pdf' };
      const result = await uploadMod.uploadFilesSmartly([item], 'Tester', () => {});

      assert.equal(result.ok, false);
      assert.equal(result.status, 'failed');
      assert.match(result.error || '', /Bad Gateway/);
      assert.equal(MockXMLHttpRequest.instances.length, 3);
    });

    it('does not retry non-retryable 4xx errors on single small-file upload', async () => {
      MockXMLHttpRequest.behaviors = [
        (xhr) => setTimeout(() => xhr.failHttp(403, '{"error":"Uploads disabled"}'), 5),
      ];

      const item = { file: makeFakeFile('blocked.txt', 512), relativePath: 'blocked.txt' };
      const result = await uploadMod.uploadFilesSmartly([item], 'Tester', () => {});

      assert.equal(result.ok, false);
      assert.equal(result.status, 'failed');
      assert.match(result.error || '', /Uploads disabled/);
      assert.equal(MockXMLHttpRequest.instances.length, 1);
    });

    it('aborts active XHRs and stops queuing chunks for large chunked uploads', async () => {
      const controller = new AbortController();
      const FILE_SIZE = 32 * 1024 * 1024; // 8 chunks of 4MB, 6 workers
      MockXMLHttpRequest.behaviors = [
        () => {
          if (MockXMLHttpRequest.instances.length === 2) {
            setTimeout(() => controller.abort(), 10);
          }
        },
      ];

      const item = { file: makeFakeFile('video.mp4', FILE_SIZE), relativePath: 'video.mp4' };
      const result = await uploadMod.uploadFilesSmartly([item], 'Tester', () => {}, {
        signal: controller.signal,
      });

      assert.equal(result.ok, false);
      assert.equal(result.status, 'cancelled');
      assert.ok(MockXMLHttpRequest.instances.length < 8, 'Should stop queuing remaining chunks after abort');
      assert.ok(
        MockXMLHttpRequest.instances.every((xhr) => xhr.aborted),
        'All in-flight chunk XHRs should be aborted'
      );
    });
  });

  describe('download AbortSignal and native fallback guard', () => {
    it('aborts parallel range fetches and does not trigger native download fallback', async () => {
      const controller = new AbortController();
      const observedSignals: AbortSignal[] = [];
      const observedModes: string[] = [];

      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.includes('/api/office/download-token')) {
          return new Response(JSON.stringify({ token: 'tok', expiresInMs: 120000 }), { status: 200 });
        }
        if (init?.signal) observedSignals.push(init.signal);
        return await new Promise<Response>((_resolve, reject) => {
          const onAbort = () => {
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
          };
          if (init?.signal?.aborted) {
            onAbort();
            return;
          }
          init?.signal?.addEventListener('abort', onAbort, { once: true });
          if (observedSignals.length === 2) {
            setTimeout(() => controller.abort(), 10);
          }
        });
      }) as typeof fetch;

      const result = await downloadMod.downloadFileSafely(
        '/api/files/archive.bin',
        'archive.bin',
        8 * 1024 * 1024,
        () => {},
        () => {},
        {
          signal: controller.signal,
          onModeChange: (mode) => observedModes.push(mode),
        }
      );

      assert.equal(result.ok, false);
      assert.equal(result.status, 'cancelled');
      assert.ok(observedSignals.length >= 1);
      assert.ok(observedSignals.every((s) => s.aborted));
      assert.equal(nativeAnchorClicks, 0, 'Must not trigger native fallback on user abort');
      assert.deepEqual(observedModes, ['parallel']);
    });

    it('aborts disk-streamed download, calls writable.abort(), and skips native fallback', async () => {
      const controller = new AbortController();
      let writableAborted = false;
      let writableClosed = false;

      const mockHandle = {
        async createWritable() {
          return {
            async write() {},
            async close() {
              writableClosed = true;
            },
            async abort() {
              writableAborted = true;
            },
          };
        },
      };

      (globalThis as any).window.showSaveFilePicker = async () => mockHandle;

      let rangeFetches = 0;
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.includes('/api/office/download-token')) {
          return new Response(JSON.stringify({ token: 'tok', expiresInMs: 120000 }), { status: 200 });
        }
        rangeFetches++;
        return await new Promise<Response>((_resolve, reject) => {
          const onAbort = () => {
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
          };
          init?.signal?.addEventListener('abort', onAbort, { once: true });
          if (rangeFetches === 2) {
            setTimeout(() => controller.abort(), 10);
          }
        });
      }) as typeof fetch;

      const result = await downloadMod.downloadFileSafely(
        '/api/files/movie.mkv',
        'movie.mkv',
        64 * 1024 * 1024,
        () => {},
        () => {},
        { signal: controller.signal }
      );

      assert.equal(result.ok, false);
      assert.equal(result.status, 'cancelled');
      assert.equal(writableAborted, true);
      assert.equal(writableClosed, false);
      assert.equal(nativeAnchorClicks, 0, 'Must not trigger native fallback on disk download abort');
    });

    it('returns failed status on terminal HTTP errors without falling back to native download', async () => {
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.includes('/api/office/download-token')) {
          return new Response(JSON.stringify({ token: 'tok', expiresInMs: 120000 }), { status: 200 });
        }
        return new Response(null, { status: 404 });
      }) as typeof fetch;

      const result = await downloadMod.downloadFileSafely(
        '/api/files/missing.bin',
        'missing.bin',
        8 * 1024 * 1024,
        () => {},
        () => {}
      );

      assert.equal(result.ok, false);
      assert.equal(result.status, 'failed');
      assert.equal(result.httpStatus, 404);
      assert.equal(nativeAnchorClicks, 0);
    });

    it('reports native mode on loopback downloads so UI skips cancel controls', async () => {
      (globalThis as any).window.location = {
        origin: 'http://127.0.0.1:5050',
        hostname: '127.0.0.1',
        protocol: 'http:',
      };
      const modes: string[] = [];
      const result = await downloadMod.downloadFileSafely(
        '/api/files/local.bin',
        'local.bin',
        16 * 1024 * 1024,
        undefined,
        undefined,
        { onModeChange: (m) => modes.push(m) }
      );

      assert.equal(result.ok, true);
      assert.equal(result.status, 'started_native');
      assert.deepEqual(modes, ['native']);
      assert.equal(nativeAnchorClicks, 1);
    });
  });
});
