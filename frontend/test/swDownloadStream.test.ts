import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { createServer, type ViteDevServer } from 'vite';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('Service Worker parallel range download streaming', () => {
  let vite: ViteDevServer;
  let downloadMod: typeof import('../src/utils/download.ts');

  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  const originalFetch = globalThis.fetch;
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  before(async () => {
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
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
    downloadMod = (await vite.ssrLoadModule('/src/utils/download.ts')) as typeof import('../src/utils/download.ts');
  });

  after(async () => {
    await vite?.close();
    if (originalNavigator) {
      Object.defineProperty(globalThis, 'navigator', originalNavigator);
    }
  });

  beforeEach(() => {
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
        platform: 'MacIntel',
        maxTouchPoints: 0,
      },
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    (globalThis as any).window = originalWindow;
    (globalThis as any).document = originalDocument;
    globalThis.fetch = originalFetch;
    if (originalNavigator) {
      Object.defineProperty(globalThis, 'navigator', originalNavigator);
    }
  });

  function setupSwStreamEnv(options: {
    userAgent?: string;
    platform?: string;
    maxTouchPoints?: number;
    startDelayMs?: number;
    cancelDelayMs?: number;
  } = {}) {
    const receivedChunks: Uint8Array[] = [];
    let clickedHref = '';
    let swEnded = false;
    let swPort: MessagePort | null = null;

    const controllerStub = {
      postMessage(msg: any, transfer?: Transferable[]) {
        assert.equal(msg.type, 'AIRBRIDGE_SW_DOWNLOAD_REGISTER');
        swPort = transfer?.[0] as MessagePort;
        assert.ok(swPort);
        swPort.onmessage = (ev: MessageEvent) => {
          const item = ev.data;
          if (item.type === 'chunk') {
            receivedChunks.push(new Uint8Array(item.data));
            swPort?.postMessage({ type: 'pull' });
          } else if (item.type === 'end') {
            swEnded = true;
            swPort?.postMessage({ type: 'done' });
            swPort?.close();
          }
        };
        queueMicrotask(() => swPort?.postMessage({ type: 'ready', id: msg.id }));
      },
    };

    Object.defineProperty(globalThis, 'navigator', {
      value: {
        userAgent:
          options.userAgent ??
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
        platform: options.platform ?? 'MacIntel',
        maxTouchPoints: options.maxTouchPoints ?? 0,
        serviceWorker: { controller: controllerStub },
      },
      configurable: true,
      writable: true,
    });

    (globalThis as any).window = {
      location: { origin: 'https://192.168.1.50:5443', protocol: 'https:' },
      addEventListener() {},
      removeEventListener() {},
      URL: globalThis.URL,
    };
    (globalThis as any).document = {
      visibilityState: 'visible',
      addEventListener() {},
      removeEventListener() {},
      createElement(tag: string) {
        return {
          tagName: tag.toUpperCase(),
          src: '',
          href: '',
          download: '',
          tabIndex: 0,
          style: {},
          setAttribute() {},
          remove() {},
          click() {},
        };
      },
      body: {
        appendChild(el: { src?: string }) {
          if (el.src && el.src.startsWith('/sw-download/')) {
            clickedHref = el.src;
            if (options.cancelDelayMs !== undefined) {
              setTimeout(() => {
                swPort?.postMessage({ type: 'cancel' });
                swPort?.close();
              }, options.cancelDelayMs);
            } else if (options.startDelayMs !== undefined && options.startDelayMs > 0) {
              setTimeout(() => {
                swPort?.postMessage({ type: 'start' });
              }, options.startDelayMs);
            } else {
              queueMicrotask(() => swPort?.postMessage({ type: 'start' }));
            }
          }
        },
        removeChild() {},
      },
    };

    return {
      receivedChunks,
      getClickedHref: () => clickedHref,
      isSwEnded: () => swEnded,
      getSwPort: () => swPort,
      closePort: () => {
        try {
          if (swPort) {
            swPort.onmessage = null;
            swPort.close();
          }
        } catch {}
      },
    };
  }

  it('assembles out-of-order 6x range slices in exact byte order via MessagePort and writes to OS downloads', async () => {
    const TOTAL_SIZE = 72 * 1024 * 1024; // 72 MiB -> 9 slices of 8 MiB
    const SLICE_SIZE = 8 * 1024 * 1024;
    const env = setupSwStreamEnv();

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/office/download-token')) {
        return new Response(JSON.stringify({ token: 'tok', expiresInMs: 120000 }), { status: 200 });
      }
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const match = /^bytes=(\d+)-(\d+)$/.exec(headers.Range || headers.range || '')!;
      const start = Number(match[1]);
      const end = Number(match[2]);
      const sliceIndex = Math.floor(start / SLICE_SIZE);
      // Deliberately complete lower-index slices slower so out-of-order assembly is exercised
      await delay(sliceIndex % 2 === 0 ? 15 : 2);
      const buf = new Uint8Array(end - start + 1);
      buf.fill((sliceIndex + 17) & 0xff);
      return {
        ok: true,
        status: 206,
        headers: new Headers({ 'Content-Range': `bytes ${start}-${end}/${TOTAL_SIZE}` }),
        body: null,
        arrayBuffer: async () => buf.buffer,
      } as unknown as Response;
    }) as typeof fetch;

    const startedAt = performance.now();
    const result = await downloadMod.downloadFileSafely('/api/files/big-video.mp4', 'big-video.mp4', TOTAL_SIZE);
    const elapsedMs = performance.now() - startedAt;

    assert.equal(result.ok, true);
    assert.equal(result.status, 'saved');
    assert.equal(result.mode, 'parallel');
    assert.equal(env.isSwEnded(), true);
    assert.ok(elapsedMs < 1000, `Expected fast completion well below 3000ms swDone stall, took ${elapsedMs.toFixed(1)}ms`);
    assert.match(env.getClickedHref(), /^\/sw-download\/[^/]+\/big-video\.mp4$/);
    assert.equal(env.receivedChunks.length, 9);
    for (let i = 0; i < 9; i++) {
      assert.equal(env.receivedChunks[i].byteLength, SLICE_SIZE);
      assert.equal(env.receivedChunks[i][0], (i + 17) & 0xff);
      assert.equal(env.receivedChunks[i][env.receivedChunks[i].byteLength - 1], (i + 17) & 0xff);
    }
  });

  it('completes desktop >= 80 MiB (10 ranges) out-of-order stream exceeding maxReorderWindow without deadlock', async () => {
    const TOTAL_SIZE = 80 * 1024 * 1024; // 80 MiB -> 10 slices of 8 MiB (> desktop maxReorderWindow = 8)
    const SLICE_SIZE = 8 * 1024 * 1024;
    const env = setupSwStreamEnv();

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/office/download-token')) {
        return new Response(JSON.stringify({ token: 'tok', expiresInMs: 120000 }), { status: 200 });
      }
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const match = /^bytes=(\d+)-(\d+)$/.exec(headers.Range || headers.range || '')!;
      const start = Number(match[1]);
      const end = Number(match[2]);
      const sliceIndex = Math.floor(start / SLICE_SIZE);
      // Stall slice 0 so slices 1..7 complete and workers 8 & 9 block in beforeRangeFetch
      await delay(sliceIndex === 0 ? 40 : 2);
      const buf = new Uint8Array(end - start + 1);
      const marker = (sliceIndex + 31) & 0xff;
      buf[0] = marker;
      buf[buf.byteLength - 1] = marker;
      return {
        ok: true,
        status: 206,
        headers: new Headers({ 'Content-Range': `bytes ${start}-${end}/${TOTAL_SIZE}` }),
        body: null,
        arrayBuffer: async () => buf.buffer,
      } as unknown as Response;
    }) as typeof fetch;

    const startedAt = performance.now();
    const result = await downloadMod.downloadFileSafely('/api/files/desktop-80mb.mp4', 'desktop-80mb.mp4', TOTAL_SIZE);
    const elapsedMs = performance.now() - startedAt;

    assert.equal(result.ok, true);
    assert.equal(result.status, 'saved');
    assert.equal(result.mode, 'parallel');
    assert.equal(env.isSwEnded(), true);
    assert.ok(elapsedMs < 500, `Expected desktop 80 MiB transfer < 500ms, took ${elapsedMs.toFixed(1)}ms`);
    assert.equal(env.receivedChunks.length, 10);
    for (let i = 0; i < 10; i++) {
      assert.equal(env.receivedChunks[i].byteLength, SLICE_SIZE);
      assert.equal(env.receivedChunks[i][0], (i + 31) & 0xff);
      assert.equal(env.receivedChunks[i][env.receivedChunks[i].byteLength - 1], (i + 31) & 0xff);
    }
  });

  it('completes when Service Worker start event arrives after range fetches queue waiters', async () => {
    const TOTAL_SIZE = 72 * 1024 * 1024; // 72 MiB -> 9 slices of 8 MiB
    const SLICE_SIZE = 8 * 1024 * 1024;
    const env = setupSwStreamEnv({ startDelayMs: 45 });

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/office/download-token')) {
        return new Response(JSON.stringify({ token: 'tok', expiresInMs: 120000 }), { status: 200 });
      }
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const match = /^bytes=(\d+)-(\d+)$/.exec(headers.Range || headers.range || '')!;
      const start = Number(match[1]);
      const end = Number(match[2]);
      const sliceIndex = Math.floor(start / SLICE_SIZE);
      await delay(2);
      const buf = new Uint8Array(end - start + 1);
      const marker = (sliceIndex + 53) & 0xff;
      buf[0] = marker;
      buf[buf.byteLength - 1] = marker;
      return {
        ok: true,
        status: 206,
        headers: new Headers({ 'Content-Range': `bytes ${start}-${end}/${TOTAL_SIZE}` }),
        body: null,
        arrayBuffer: async () => buf.buffer,
      } as unknown as Response;
    }) as typeof fetch;

    const startedAt = performance.now();
    const result = await downloadMod.downloadFileSafely('/api/files/delayed-start.mp4', 'delayed-start.mp4', TOTAL_SIZE);
    const elapsedMs = performance.now() - startedAt;

    assert.equal(result.ok, true);
    assert.equal(result.status, 'saved');
    assert.equal(result.mode, 'parallel');
    assert.equal(env.isSwEnded(), true);
    assert.ok(elapsedMs < 500, `Expected delayed-start transfer < 500ms, took ${elapsedMs.toFixed(1)}ms`);
    assert.equal(env.receivedChunks.length, 9);
    for (let i = 0; i < 9; i++) {
      assert.equal(env.receivedChunks[i].byteLength, SLICE_SIZE);
      assert.equal(env.receivedChunks[i][0], (i + 53) & 0xff);
      assert.equal(env.receivedChunks[i][env.receivedChunks[i].byteLength - 1], (i + 53) & 0xff);
    }
  });

  it('completes mobile >= 12 MiB (6 ranges) out-of-order stream exceeding mobile maxReorderWindow without deadlock', async () => {
    const TOTAL_SIZE = 12 * 1024 * 1024; // 12 MiB -> 6 slices of 2 MiB (> mobile maxReorderWindow = 4)
    const SLICE_SIZE = 2 * 1024 * 1024;
    const env = setupSwStreamEnv({
      userAgent:
        'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
      platform: 'Linux armv8l',
      maxTouchPoints: 5,
    });

    const mobileVite = await createServer({
      root: new URL('..', import.meta.url).pathname,
      server: { middlewareMode: true, hmr: false },
      appType: 'custom',
      logLevel: 'silent',
    });

    try {
      const mobileDownloadMod = (await mobileVite.ssrLoadModule(
        '/src/utils/download.ts'
      )) as typeof import('../src/utils/download.ts');
      assert.equal(mobileDownloadMod.isMobileDevice(), true);

      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.includes('/api/office/download-token')) {
          return new Response(JSON.stringify({ token: 'tok', expiresInMs: 120000 }), { status: 200 });
        }
        const headers = (init?.headers ?? {}) as Record<string, string>;
        const match = /^bytes=(\d+)-(\d+)$/.exec(headers.Range || headers.range || '')!;
        const start = Number(match[1]);
        const end = Number(match[2]);
        const sliceIndex = Math.floor(start / SLICE_SIZE);
        // Stall slice 0 so slices 1..3 finish and workers 4 & 5 block in beforeRangeFetch
        await delay(sliceIndex === 0 ? 40 : 2);
        const buf = new Uint8Array(end - start + 1);
        const marker = (sliceIndex + 71) & 0xff;
        buf[0] = marker;
        buf[buf.byteLength - 1] = marker;
        return {
          ok: true,
          status: 206,
          headers: new Headers({ 'Content-Range': `bytes ${start}-${end}/${TOTAL_SIZE}` }),
          body: null,
          arrayBuffer: async () => buf.buffer,
        } as unknown as Response;
      }) as typeof fetch;

      const startedAt = performance.now();
      const result = await mobileDownloadMod.downloadFileSafely(
        '/api/files/mobile-12mb.mp4',
        'mobile-12mb.mp4',
        TOTAL_SIZE,
        undefined,
        undefined,
        { mobileTurboParallel: true }
      );
      const elapsedMs = performance.now() - startedAt;

      assert.equal(result.ok, true);
      assert.equal(result.status, 'saved');
      assert.equal(result.mode, 'parallel');
      assert.equal(env.isSwEnded(), true);
      assert.ok(elapsedMs < 500, `Expected mobile 12 MiB transfer < 500ms, took ${elapsedMs.toFixed(1)}ms`);
      assert.equal(env.receivedChunks.length, 6);
      for (let i = 0; i < 6; i++) {
        assert.equal(env.receivedChunks[i].byteLength, SLICE_SIZE);
        assert.equal(env.receivedChunks[i][0], (i + 71) & 0xff);
        assert.equal(env.receivedChunks[i][env.receivedChunks[i].byteLength - 1], (i + 71) & 0xff);
      }
    } finally {
      await mobileVite.close();
    }
  });

  it('aborts in-flight range fetches immediately when the OS Downloads manager cancels the SW stream', async () => {
    const TOTAL_SIZE = 72 * 1024 * 1024;
    let abortedFetchCount = 0;
    setupSwStreamEnv({ cancelDelayMs: 25 });

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/office/download-token')) {
        return new Response(JSON.stringify({ token: 'tok', expiresInMs: 120000 }), { status: 200 });
      }
      return await new Promise<Response>((_resolve, reject) => {
        const onAbort = () => {
          abortedFetchCount++;
          const err = new Error('Aborted');
          err.name = 'AbortError';
          reject(err);
        };
        init?.signal?.addEventListener('abort', onAbort, { once: true });
      });
    }) as typeof fetch;

    const result = await downloadMod.downloadFileSafely('/api/files/huge.mp4', 'huge.mp4', TOTAL_SIZE);

    assert.equal(result.ok, false);
    assert.equal(result.status, 'cancelled');
    assert.ok(abortedFetchCount >= 1, 'Expected active range fetches to abort on SW stream cancel');
  });

  it('releases pending beforeRangeFetch waiters cleanly when aborted via external AbortSignal', async () => {
    const TOTAL_SIZE = 80 * 1024 * 1024; // 10 slices of 8 MiB -> workers 8 & 9 wait in beforeRangeFetch
    const SLICE_SIZE = 8 * 1024 * 1024;
    const env = setupSwStreamEnv();
    const abortController = new AbortController();
    let stalledSlice0Aborted = false;
    let slice0Started = false;
    let completedSlicesCount = 0;
    let abortedAt = 0;
    let abortScheduled = false;
    let abortTimer: ReturnType<typeof setTimeout> | null = null;

    const maybeTriggerAbort = () => {
      if (abortScheduled || !slice0Started || completedSlicesCount < 7) return;
      abortScheduled = true;
      // Yield a brief tick so workers that finished slices 1..7 advance into beforeRangeFetch for slices 8 & 9.
      abortTimer = setTimeout(() => {
        abortedAt = performance.now();
        abortController.abort();
      }, 10);
    };

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/office/download-token')) {
        return new Response(JSON.stringify({ token: 'tok', expiresInMs: 120000 }), { status: 200 });
      }
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const match = /^bytes=(\d+)-(\d+)$/.exec(headers.Range || headers.range || '')!;
      const start = Number(match[1]);
      const end = Number(match[2]);
      const sliceIndex = Math.floor(start / SLICE_SIZE);
      if (sliceIndex === 0) {
        return await new Promise<Response>((_resolve, reject) => {
          const onAbort = () => {
            stalledSlice0Aborted = true;
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
          };
          if (init?.signal?.aborted) {
            onAbort();
            return;
          }
          init?.signal?.addEventListener('abort', onAbort, { once: true });
          slice0Started = true;
          maybeTriggerAbort();
        });
      }
      // Slices 1..7 complete quickly so workers advance to slices 8 & 9 and block in beforeRangeFetch
      await delay(2);
      const buf = new Uint8Array(end - start + 1);
      const marker = (sliceIndex + 1) & 0xff;
      buf[0] = marker;
      buf[buf.byteLength - 1] = marker;
      return {
        ok: true,
        status: 206,
        headers: new Headers({ 'Content-Range': `bytes ${start}-${end}/${TOTAL_SIZE}` }),
        body: null,
        arrayBuffer: async () => {
          completedSlicesCount++;
          maybeTriggerAbort();
          return buf.buffer;
        },
      } as unknown as Response;
    }) as typeof fetch;

    try {
      const result = await downloadMod.downloadFileSafely(
        '/api/files/abort-waiters.mp4',
        'abort-waiters.mp4',
        TOTAL_SIZE,
        undefined,
        undefined,
        { signal: abortController.signal }
      );
      assert.ok(abortedAt > 0, 'Expected abort to trigger after slice 0 stalled and slices 1..7 completed');
      const elapsedMs = performance.now() - abortedAt;

      assert.equal(result.ok, false);
      assert.equal(result.status, 'cancelled');
      assert.equal(stalledSlice0Aborted, true);
      assert.ok(elapsedMs < 500, `Expected abort to release pending waiters promptly, took ${elapsedMs.toFixed(1)}ms`);
    } finally {
      if (abortTimer) clearTimeout(abortTimer);
      env.closePort();
    }
  });
});

describe('runServiceWorkerDownloadStream session runner', () => {
  let vite: ViteDevServer;
  let swStreamMod: typeof import('../src/utils/swDownloadStream.ts');
  let opfsMod: typeof import('../src/utils/opfsStaging.ts');

  const originalDocument = globalThis.document;
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  before(async () => {
    vite = await createServer({
      root: new URL('..', import.meta.url).pathname,
      server: { middlewareMode: true, hmr: false },
      appType: 'custom',
      logLevel: 'silent',
    });
    swStreamMod = (await vite.ssrLoadModule(
      '/src/utils/swDownloadStream.ts'
    )) as typeof import('../src/utils/swDownloadStream.ts');
    opfsMod = (await vite.ssrLoadModule(
      '/src/utils/opfsStaging.ts'
    )) as typeof import('../src/utils/opfsStaging.ts');
  });

  after(async () => {
    await vite?.close();
  });

  afterEach(() => {
    (globalThis as any).document = originalDocument;
    if (originalNavigator) {
      Object.defineProperty(globalThis, 'navigator', originalNavigator);
    }
  });

  function installController(
    postMessage: (msg: any, transfer?: Transferable[]) => void
  ) {
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        serviceWorker: {
          controller: { postMessage },
        },
      },
      configurable: true,
      writable: true,
    });
  }

  it('returns { ok: false } on registration timeout without triggering download or invoking run', async () => {
    let swPort = null as MessagePort | null;
    let triggerCalled = false;
    let runCalled = false;

    installController((msg, transfer) => {
      assert.equal(msg.type, 'AIRBRIDGE_SW_DOWNLOAD_REGISTER');
      swPort = transfer?.[0] as MessagePort;
      // Intentionally never send { type: 'ready' }
    });

    try {
      const result = await swStreamMod.runServiceWorkerDownloadStream(
        {
          filename: 'timeout.bin',
          mimeType: 'application/octet-stream',
          size: 1024,
          registerTimeoutMs: 40,
          triggerDownload: () => {
            triggerCalled = true;
            return () => {};
          },
        },
        async () => {
          runCalled = true;
          return 'should-not-run';
        }
      );

      assert.deepEqual(result, { ok: false });
      assert.equal(triggerCalled, false);
      assert.equal(runCalled, false);
    } finally {
      try { swPort?.close(); } catch {}
    }
  });

  it('enforces credit backpressure until pull arrives and completes end handshake', async () => {
    let swPort = null as MessagePort | null;
    const receivedChunks: Uint8Array[] = [];
    let endReceived = false;
    let iframeCleaned = false;
    let triggeredUrl = '';

    installController((msg, transfer) => {
      assert.equal(msg.type, 'AIRBRIDGE_SW_DOWNLOAD_REGISTER');
      assert.equal(msg.filename, 'backpressure.bin');
      assert.equal(msg.size, 12);
      swPort = transfer?.[0] as MessagePort;
      swPort.onmessage = (ev: MessageEvent) => {
        const item = ev.data;
        if (item.type === 'chunk') {
          receivedChunks.push(new Uint8Array(item.data));
        } else if (item.type === 'end') {
          endReceived = true;
          swPort?.postMessage({ type: 'done' });
          swPort?.close();
        }
      };
      queueMicrotask(() => swPort?.postMessage({ type: 'ready', id: msg.id }));
    });

    try {
      let thirdChunkResolved = false;

      const result = await swStreamMod.runServiceWorkerDownloadStream(
        {
          filename: 'backpressure.bin',
          mimeType: 'application/octet-stream',
          size: 12,
          triggerDownload: (url) => {
            triggeredUrl = url;
            queueMicrotask(() => swPort?.postMessage({ type: 'start' }));
            return () => {
              iframeCleaned = true;
            };
          },
        },
        async (session) => {
          // Initial start grants 2 credits: first two chunks send immediately
          await session.sendChunk(new Uint8Array([1, 2, 3, 4]).buffer);
          await session.sendChunk(new Uint8Array([5, 6, 7, 8]).buffer);

          // Third chunk must wait for a 'pull' credit
          const thirdPromise = session.sendChunk(new Uint8Array([9, 10, 11, 12]).buffer).then(() => {
            thirdChunkResolved = true;
          });

          await delay(25);
          assert.equal(thirdChunkResolved, false, 'Third chunk must block while credits are exhausted');

          swPort?.postMessage({ type: 'pull' });
          await thirdPromise;
          assert.equal(thirdChunkResolved, true);
          return receivedChunks.length;
        }
      );

      assert.equal(result.ok, true);
      assert.match(triggeredUrl, /^\/sw-download\/[^/]+\/backpressure\.bin$/);
      assert.equal(endReceived, true);
      assert.equal(iframeCleaned, true);
      assert.equal(receivedChunks.length, 3);
      assert.deepEqual([...receivedChunks[0]], [1, 2, 3, 4]);
      assert.deepEqual([...receivedChunks[1]], [5, 6, 7, 8]);
      assert.deepEqual([...receivedChunks[2]], [9, 10, 11, 12]);
    } finally {
      try { swPort?.close(); } catch {}
    }
  });

  it('aborts cleanly on Service Worker cancel without posting an error message', async () => {
    let swPort = null as MessagePort | null;
    const swMessages: any[] = [];
    let sessionAborted = false;

    installController((msg, transfer) => {
      swPort = transfer?.[0] as MessagePort;
      swPort.onmessage = (ev: MessageEvent) => {
        swMessages.push(ev.data);
      };
      queueMicrotask(() => swPort?.postMessage({ type: 'ready', id: msg.id }));
    });

    try {
      await assert.rejects(
        swStreamMod.runServiceWorkerDownloadStream(
          {
            filename: 'cancelled.bin',
            mimeType: 'application/octet-stream',
            size: 1024,
            triggerDownload: () => {
              queueMicrotask(() => {
                swPort?.postMessage({ type: 'start' });
                setTimeout(() => {
                  swPort?.postMessage({ type: 'cancel' });
                }, 15);
              });
              return () => {};
            },
          },
          async (session) => {
            await session.waitForCredit();
            try {
              await session.waitUntil(() => false);
            } catch (err) {
              sessionAborted = session.signal.aborted;
              throw err;
            }
          }
        ),
        (err: unknown) => swStreamMod.isAbortError(err)
      );

      await delay(15);
      assert.equal(sessionAborted, true);
      assert.equal(swMessages.some((m) => m?.type === 'error'), false);
      assert.equal(swMessages.some((m) => m?.type === 'end'), false);
    } finally {
      try { swPort?.close(); } catch {}
    }
  });

  it('aborts cleanly on external AbortSignal without posting an error message', async () => {
    let swPort = null as MessagePort | null;
    const swMessages: any[] = [];
    const externalAbort = new AbortController();
    let sessionAborted = false;

    installController((msg, transfer) => {
      swPort = transfer?.[0] as MessagePort;
      swPort.onmessage = (ev: MessageEvent) => {
        swMessages.push(ev.data);
      };
      queueMicrotask(() => swPort?.postMessage({ type: 'ready', id: msg.id }));
    });

    try {
      await assert.rejects(
        swStreamMod.runServiceWorkerDownloadStream(
          {
            filename: 'external-abort.bin',
            mimeType: 'application/octet-stream',
            size: 1024,
            signal: externalAbort.signal,
            triggerDownload: () => {
              queueMicrotask(() => swPort?.postMessage({ type: 'start' }));
              return () => {};
            },
          },
          async (session) => {
            await session.waitForCredit();
            setTimeout(() => externalAbort.abort(), 15);
            try {
              await session.waitUntil(() => false);
            } catch (err) {
              sessionAborted = session.signal.aborted;
              throw err;
            }
          }
        ),
        (err: unknown) => swStreamMod.isAbortError(err)
      );

      await delay(15);
      assert.equal(sessionAborted, true);
      assert.equal(swMessages.some((m) => m?.type === 'error'), false);
      assert.equal(swMessages.some((m) => m?.type === 'end'), false);
    } finally {
      try { swPort?.close(); } catch {}
    }
  });

  it('delivers error message to Service Worker before closing port on non-abort failure', async () => {
    let swPort = null as MessagePort | null;
    const swMessages: any[] = [];
    const expectedError = new Error('Checksum verification failed');

    installController((msg, transfer) => {
      swPort = transfer?.[0] as MessagePort;
      swPort.onmessage = (ev: MessageEvent) => {
        swMessages.push(ev.data);
        if (ev.data?.type === 'error') {
          swPort?.close();
        }
      };
      queueMicrotask(() => swPort?.postMessage({ type: 'ready', id: msg.id }));
    });

    try {
      await assert.rejects(
        swStreamMod.runServiceWorkerDownloadStream(
          {
            filename: 'corrupt.bin',
            mimeType: 'application/octet-stream',
            size: 1024,
            triggerDownload: () => {
              queueMicrotask(() => swPort?.postMessage({ type: 'start' }));
              return () => {};
            },
          },
          async (session) => {
            await session.waitForCredit();
            throw expectedError;
          }
        ),
        (err: unknown) => err === expectedError
      );

      const errorMsg = swMessages.find((m) => m?.type === 'error');
      assert.ok(errorMsg, 'Expected SW port to receive { type: "error" } before port close');
      assert.equal(errorMsg.message, 'Checksum verification failed');
      assert.equal(swMessages.some((m) => m?.type === 'end'), false);
    } finally {
      try { swPort?.close(); } catch {}
    }
  });

  it('defaults triggerDownload in streamBlobViaServiceWorker to triggerServiceWorkerDownload', async () => {
    let swPort = null as MessagePort | null;
    const receivedChunks: Uint8Array[] = [];
    let iframeSrc = '';
    let iframeRemoved = false;

    installController((msg, transfer) => {
      swPort = transfer?.[0] as MessagePort;
      swPort.onmessage = (ev: MessageEvent) => {
        if (ev.data?.type === 'chunk') {
          receivedChunks.push(new Uint8Array(ev.data.data));
          swPort?.postMessage({ type: 'pull' });
        } else if (ev.data?.type === 'end') {
          swPort?.postMessage({ type: 'done' });
          swPort?.close();
        }
      };
      queueMicrotask(() => swPort?.postMessage({ type: 'ready', id: msg.id }));
    });

    (globalThis as any).document = {
      createElement(tag: string) {
        assert.equal(tag, 'iframe');
        return {
          style: {},
          src: '',
          tabIndex: 0,
          setAttribute() {},
          remove() {
            iframeRemoved = true;
          },
        };
      },
      body: {
        appendChild(el: { src: string }) {
          iframeSrc = el.src;
          queueMicrotask(() => swPort?.postMessage({ type: 'start' }));
        },
        removeChild() {},
      },
    };

    try {
      const bytes = new Uint8Array([10, 20, 30, 40]);
      const result = await opfsMod.streamBlobViaServiceWorker(
        new Blob([bytes]),
        'staged.bin',
        bytes.byteLength,
        'application/octet-stream'
      );

      assert.deepEqual(result, { ok: true, mimeType: 'application/octet-stream' });
      assert.match(iframeSrc, /^\/sw-download\/[^/]+\/staged\.bin$/);
      assert.equal(iframeRemoved, true);
      assert.equal(receivedChunks.length, 1);
      assert.deepEqual([...receivedChunks[0]], [10, 20, 30, 40]);
    } finally {
      try { swPort?.close(); } catch {}
    }
  });
});
