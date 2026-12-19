import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { createServer, type ViteDevServer } from 'vite';

function nodeSha256(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

describe('streaming SHA-256 helper and browser upload checksum verification', () => {
  let vite: ViteDevServer;
  let shaMod: typeof import('../src/utils/sha256.ts');
  let uploadMod: typeof import('../src/utils/chunkedUpload.ts');

  const originalWindow = (globalThis as any).window;
  const originalDocument = (globalThis as any).document;
  const originalNavigator = (globalThis as any).navigator;
  const originalXHR = (globalThis as any).XMLHttpRequest;
  const originalFetch = globalThis.fetch;
  const originalCryptoDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');

  before(async () => {
    vite = await createServer({
      root: process.cwd(),
      server: { middlewareMode: true },
      appType: 'custom',
      logLevel: 'error',
    });
    shaMod = (await vite.ssrLoadModule('/src/utils/sha256.ts')) as typeof import('../src/utils/sha256.ts');
    uploadMod = (await vite.ssrLoadModule('/src/utils/chunkedUpload.ts')) as typeof import('../src/utils/chunkedUpload.ts');
  });

  after(async () => {
    await vite.close();
  });

  beforeEach(() => {
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36',
        platform: 'MacIntel',
        maxTouchPoints: 0,
      },
      configurable: true,
      writable: true,
    });
    (globalThis as any).window = {
      location: {
        origin: 'http://192.168.1.50:5050',
        hostname: '192.168.1.50',
        protocol: 'http:',
        pathname: '/',
      },
      addEventListener() {},
      removeEventListener() {},
    };
    (globalThis as any).document = {
      visibilityState: 'visible',
      addEventListener() {},
      removeEventListener() {},
    };
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/upload-preflight')) {
        return new Response(JSON.stringify({ status: 'approved' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;
  });

  afterEach(() => {
    if (originalCryptoDescriptor) {
      Object.defineProperty(globalThis, 'crypto', originalCryptoDescriptor);
    }
    if (originalWindow === undefined) {
      delete (globalThis as any).window;
    } else {
      (globalThis as any).window = originalWindow;
    }
    if (originalDocument === undefined) {
      delete (globalThis as any).document;
    } else {
      (globalThis as any).document = originalDocument;
    }
    if (originalNavigator === undefined) {
      delete (globalThis as any).navigator;
    } else {
      Object.defineProperty(globalThis, 'navigator', {
        value: originalNavigator,
        configurable: true,
        writable: true,
      });
    }
    if (originalXHR === undefined) {
      delete (globalThis as any).XMLHttpRequest;
    } else {
      (globalThis as any).XMLHttpRequest = originalXHR;
    }
    globalThis.fetch = originalFetch;
  });

  it('matches Node crypto SHA-256 across standard and block-boundary vectors in pure-TS hasher', () => {
    const vectors: Array<Uint8Array | string> = [
      '',
      'abc',
      'a'.repeat(55),
      'a'.repeat(56),
      'a'.repeat(63),
      'a'.repeat(64),
      'a'.repeat(65),
      'abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq',
      'Hello AirBridge Secure Transfer!',
      new Uint8Array(10000).map((_, i) => (i * 31 + 17) & 0xff),
    ];

    for (const input of vectors) {
      const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input;
      const hasher = shaMod.createSha256Hasher();
      // Feed in irregular slice sizes to exercise partial-block buffering
      for (let offset = 0; offset < bytes.length; offset += 13) {
        hasher.update(bytes.subarray(offset, Math.min(bytes.length, offset + 13)));
      }
      assert.equal(hasher.digestHex(), nodeSha256(bytes));
    }
  });

  it('falls back to incremental pure-TS SHA-256 on plain-HTTP origins without crypto.subtle', async () => {
    Object.defineProperty(globalThis, 'crypto', {
      value: {
        getRandomValues: (arr: Uint8Array) => arr,
        subtle: undefined,
      },
      configurable: true,
      writable: true,
    });

    const payload = new Uint8Array(256 * 1024).map((_, i) => (i * 7 + 3) & 0xff);
    const file = new File([payload], 'plain-http.bin', { type: 'application/octet-stream' });
    const digest = await shaMod.computeFileSha256(file, { chunkSize: 64 * 1024 });
    assert.equal(digest, nodeSha256(payload));
  });

  it('uses streaming pure-TS fallback for files at or above 16 MB without calling crypto.subtle.digest', async () => {
    let subtleCalls = 0;
    const baseCrypto = globalThis.crypto;
    Object.defineProperty(globalThis, 'crypto', {
      value: {
        getRandomValues: baseCrypto.getRandomValues.bind(baseCrypto),
        randomUUID: baseCrypto.randomUUID.bind(baseCrypto),
        subtle: {
          digest: async (algo: AlgorithmIdentifier, data: BufferSource) => {
            subtleCalls++;
            return baseCrypto.subtle.digest(algo, data);
          },
        },
      },
      configurable: true,
      writable: true,
    });

    const payload = new Uint8Array(16 * 1024 * 1024);
    for (let i = 0; i < payload.length; i += 4096) {
      payload[i] = (i >>> 12) & 0xff;
    }
    const file = new File([payload], 'large-16mb.bin', { type: 'application/octet-stream' });
    const digest = await shaMod.computeFileSha256(file, { chunkSize: 4 * 1024 * 1024 });

    assert.equal(subtleCalls, 0);
    assert.equal(digest, nodeSha256(payload));
  });

  it('stops reading slices immediately when AbortSignal is aborted', async () => {
    const controller = new AbortController();
    let slicesRead = 0;
    const fakeBlob = {
      size: 16 * 1024 * 1024,
      slice(start?: number, end?: number) {
        slicesRead++;
        const len = Math.max(0, (end ?? 0) - (start ?? 0));
        return {
          async arrayBuffer() {
            if (slicesRead === 1) {
              controller.abort();
            }
            return new ArrayBuffer(len);
          },
        };
      },
    } as unknown as Blob;

    await assert.rejects(
      () => shaMod.computeFileSha256(fakeBlob, {
        signal: controller.signal,
        chunkSize: 4 * 1024 * 1024,
        forceFallback: true,
      }),
      (err: unknown) => err instanceof Error && err.name === 'AbortError'
    );
    assert.equal(slicesRead, 1);
  });

  it('attaches expectedSha256 to chunked upload FormData before finalization and expectedSha256s to small batches', async () => {
    const parallelRequests: Array<{ chunkIndex: number; totalChunks: number; expectedSha256: string | null; fileId: string }> = [];
    const batchRequests: Array<{ paths: string[]; expectedSha256s: string[] }> = [];

    class MockXHR {
      upload: { onprogress?: (e: ProgressEvent) => void } = {};
      status = 0;
      responseText = '';
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      ontimeout: (() => void) | null = null;
      private url = '';
      private listeners = new Map<string, Array<() => void>>();

      open(_method: string, url: string) {
        this.url = url;
      }

      setRequestHeader() {}

      addEventListener(event: string, fn: () => void) {
        const list = this.listeners.get(event) ?? [];
        list.push(fn);
        this.listeners.set(event, list);
      }

      abort() {
        this.onabort?.();
        this.emit('loadend');
      }

      private emit(event: string) {
        for (const fn of this.listeners.get(event) ?? []) fn();
      }

      send(body: FormData) {
        queueMicrotask(() => {
          if (this.url.includes('/api/upload-parallel')) {
            const chunkIndex = Number(body.get('chunkIndex'));
            const totalChunks = Number(body.get('totalChunks'));
            const fileId = String(body.get('fileId'));
            const fileSize = Number(body.get('fileSize'));
            const expectedSha256 = body.get('expectedSha256');
            parallelRequests.push({
              chunkIndex,
              totalChunks,
              fileId,
              expectedSha256: typeof expectedSha256 === 'string' ? expectedSha256 : null,
            });
            this.status = 200;
            this.responseText = JSON.stringify(
              chunkIndex === totalChunks - 1
                ? { success: true, completed: true, file: { size: fileSize } }
                : { success: true, completed: false }
            );
          } else {
            const paths = JSON.parse(String(body.get('paths') || '[]')) as string[];
            const expectedSha256s = JSON.parse(String(body.get('expectedSha256s') || '[]')) as string[];
            batchRequests.push({ paths, expectedSha256s });
            this.status = 200;
            this.responseText = JSON.stringify({ success: true });
          }
          this.onload?.();
          this.emit('loadend');
        });
      }
    }

    (globalThis as any).XMLHttpRequest = MockXHR;

    // 1. Small multi-file batch
    const smallA = new TextEncoder().encode('alpha-payload');
    const smallB = new TextEncoder().encode('beta-payload');
    const batchResult = await uploadMod.uploadFilesSmartly(
      [
        { file: new File([smallA], 'a.txt'), relativePath: 'dir/a.txt' },
        { file: new File([smallB], 'b.txt'), relativePath: 'dir/b.txt' },
      ],
      'Tester'
    );
    assert.equal(batchResult.ok, true);
    assert.equal(batchRequests.length, 1);
    assert.deepEqual(batchRequests[0].paths, ['dir/a.txt', 'dir/b.txt']);
    assert.deepEqual(batchRequests[0].expectedSha256s, [nodeSha256(smallA), nodeSha256(smallB)]);

    // 2. Large chunked file (>= 16 MB)
    const largeBytes = new Uint8Array(16 * 1024 * 1024 + 512);
    for (let i = 0; i < largeBytes.length; i += 8192) {
      largeBytes[i] = (i >>> 13) & 0xff;
    }
    const expectedLargeHash = nodeSha256(largeBytes);
    const largeResult = await uploadMod.uploadFilesSmartly(
      [{ file: new File([largeBytes], 'movie.bin'), relativePath: 'movie.bin' }],
      'Tester'
    );
    assert.equal(largeResult.ok, true);
    assert.ok(parallelRequests.length >= 4);
    const finalChunkReq = parallelRequests.find((req) => req.chunkIndex === req.totalChunks - 1);
    assert.ok(finalChunkReq);
    assert.equal(finalChunkReq.expectedSha256, expectedLargeHash);
  });

  it('does not retry HTTP 400 checksum mismatches in uploadOneChunk, formats retry guidance, and preserves failedItems', async () => {
    const chunkAttempts = new Map<number, number>();
    const seenFileIds = new Set<string>();
    let rejectWithMismatch = true;

    class MismatchXHR {
      upload: { onprogress?: (e: ProgressEvent) => void } = {};
      status = 0;
      responseText = '';
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      ontimeout: (() => void) | null = null;
      private listeners = new Map<string, Array<() => void>>();

      open() {}
      setRequestHeader() {}
      addEventListener(event: string, fn: () => void) {
        const list = this.listeners.get(event) ?? [];
        list.push(fn);
        this.listeners.set(event, list);
      }
      abort() {
        this.onabort?.();
        this.emit('loadend');
      }
      private emit(event: string) {
        for (const fn of this.listeners.get(event) ?? []) fn();
      }
      send(body: FormData) {
        queueMicrotask(() => {
          const chunkIndex = Number(body.get('chunkIndex'));
          const totalChunks = Number(body.get('totalChunks'));
          const fileId = String(body.get('fileId'));
          const fileSize = Number(body.get('fileSize'));
          seenFileIds.add(fileId);
          chunkAttempts.set(chunkIndex, (chunkAttempts.get(chunkIndex) ?? 0) + 1);

          if (rejectWithMismatch && chunkIndex === totalChunks - 1) {
            this.status = 400;
            this.responseText = JSON.stringify({ error: 'Checksum mismatch: file corrupted in transit' });
          } else {
            this.status = 200;
            this.responseText = JSON.stringify(
              chunkIndex === totalChunks - 1
                ? { success: true, completed: true, file: { size: fileSize } }
                : { success: true, completed: false }
            );
          }
          this.onload?.();
          this.emit('loadend');
        });
      }
    }

    (globalThis as any).XMLHttpRequest = MismatchXHR;

    const largeBytes = new Uint8Array(16 * 1024 * 1024);
    const item = { file: new File([largeBytes], 'archive.bin'), relativePath: 'archive.bin' };
    const failedResult = await uploadMod.uploadFilesSmartly([item], 'Tester');

    assert.equal(failedResult.ok, false);
    assert.equal(failedResult.status, 'failed');
    assert.equal(failedResult.failedItems.length, 1);
    assert.equal(failedResult.failedItems[0], item);
    assert.match(failedResult.error || '', /integrity check failed in transit/i);
    assert.match(failedResult.error || '', /retry/i);
    // Final chunk must NOT be retried on HTTP 400 checksum mismatch
    const finalChunkIndex = Math.max(...chunkAttempts.keys());
    assert.equal(chunkAttempts.get(finalChunkIndex), 1);

    // Retrying with failedItems uses a fresh fileId and succeeds
    rejectWithMismatch = false;
    const retryResult = await uploadMod.uploadFilesSmartly(failedResult.failedItems, 'Tester');
    assert.equal(retryResult.ok, true);
    assert.equal(seenFileIds.size, 2);
  });

  it('bisects small batches on HTTP 400 checksum mismatch to isolate the corrupted file', async () => {
    class BisectMismatchXHR {
      upload: { onprogress?: (e: ProgressEvent) => void } = {};
      status = 0;
      responseText = '';
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      ontimeout: (() => void) | null = null;
      private listeners = new Map<string, Array<() => void>>();

      open() {}
      setRequestHeader() {}
      addEventListener(event: string, fn: () => void) {
        const list = this.listeners.get(event) ?? [];
        list.push(fn);
        this.listeners.set(event, list);
      }
      abort() {
        this.onabort?.();
        this.emit('loadend');
      }
      private emit(event: string) {
        for (const fn of this.listeners.get(event) ?? []) fn();
      }
      send(body: FormData) {
        queueMicrotask(() => {
          const paths = JSON.parse(String(body.get('paths') || '[]')) as string[];
          if (paths.includes('corrupt.txt')) {
            this.status = 400;
            this.responseText = JSON.stringify({ error: 'Checksum mismatch: file corrupted in transit' });
          } else {
            this.status = 200;
            this.responseText = JSON.stringify({ success: true });
          }
          this.onload?.();
          this.emit('loadend');
        });
      }
    }

    (globalThis as any).XMLHttpRequest = BisectMismatchXHR;

    const goodItem = { file: new File(['ok'], 'good.txt'), relativePath: 'good.txt' };
    const corruptItem = { file: new File(['bad'], 'corrupt.txt'), relativePath: 'corrupt.txt' };
    const result = await uploadMod.uploadFilesSmartly([goodItem, corruptItem], 'Tester');

    assert.equal(result.ok, false);
    assert.equal(result.status, 'partial');
    assert.equal(result.uploadedCount, 1);
    assert.deepEqual(result.failedItems, [corruptItem]);
    assert.match(result.failures[0].error, /integrity check failed in transit/i);
    assert.match(result.failures[0].error, /retry/i);
  });
});
