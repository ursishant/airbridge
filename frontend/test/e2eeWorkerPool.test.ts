import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { createServer, type ViteDevServer } from 'vite';
import type { E2eeWorkerRequest, E2eeWorkerResponse } from '../src/utils/e2ee.worker.ts';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('E2EE Web Worker pool and chunkedUpload integration', () => {
  let vite: ViteDevServer;
  let e2eeMod: typeof import('../src/utils/e2ee.ts');
  let poolMod: typeof import('../src/utils/e2eeWorkerPool.ts');
  let uploadMod: typeof import('../src/utils/chunkedUpload.ts');

  const originalWindow = (globalThis as any).window;
  const originalDocument = (globalThis as any).document;
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const originalWorker = (globalThis as any).Worker;
  const originalSelf = (globalThis as any).self;
  const originalXHR = (globalThis as any).XMLHttpRequest;
  const originalFetch = globalThis.fetch;

  function setNavigator(userAgent: string, hardwareConcurrency?: number) {
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        userAgent,
        platform: 'MacIntel',
        maxTouchPoints: 0,
        ...(hardwareConcurrency !== undefined ? { hardwareConcurrency } : {}),
      },
      configurable: true,
      writable: true,
    });
  }

  before(async () => {
    vite = await createServer({
      root: process.cwd(),
      server: { middlewareMode: true, hmr: false },
      appType: 'custom',
      logLevel: 'silent',
    });
    e2eeMod = (await vite.ssrLoadModule('/src/utils/e2ee.ts')) as typeof import('../src/utils/e2ee.ts');
    poolMod = (await vite.ssrLoadModule('/src/utils/e2eeWorkerPool.ts')) as typeof import('../src/utils/e2eeWorkerPool.ts');
    uploadMod = (await vite.ssrLoadModule('/src/utils/chunkedUpload.ts')) as typeof import('../src/utils/chunkedUpload.ts');
  });

  after(async () => {
    await vite.close();
  });

  beforeEach(() => {
    setNavigator(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
      4
    );
    (globalThis as any).window = {
      location: {
        origin: 'http://localhost:5050',
        hostname: 'localhost',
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
    poolMod.terminateE2eeWorkerPool();
    if (originalWorker === undefined) {
      delete (globalThis as any).Worker;
    } else {
      (globalThis as any).Worker = originalWorker;
    }
    if (originalSelf === undefined) {
      delete (globalThis as any).self;
    } else {
      (globalThis as any).self = originalSelf;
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
    if (originalNavigator) {
      Object.defineProperty(globalThis, 'navigator', originalNavigator);
    } else {
      delete (globalThis as any).navigator;
    }
    if (originalXHR === undefined) {
      delete (globalThis as any).XMLHttpRequest;
    } else {
      (globalThis as any).XMLHttpRequest = originalXHR;
    }
    globalThis.fetch = originalFetch;
  });

  it('encrypts files inside e2ee.worker.ts with transferable ArrayBuffer and decrypts with buffer and streaming decoders', async () => {
    const workerVite = await createServer({
      root: process.cwd(),
      server: { middlewareMode: true, hmr: false },
      appType: 'custom',
      logLevel: 'silent',
    });

    const responses: Array<{ msg: E2eeWorkerResponse; transfer?: Transferable[] }> = [];
    let messageListener: ((event: MessageEvent<E2eeWorkerRequest>) => void) | null = null;

    (globalThis as any).self = {
      location: { origin: 'http://localhost:5050' },
      addEventListener(type: string, listener: (event: MessageEvent<E2eeWorkerRequest>) => void) {
        if (type === 'message') messageListener = listener;
      },
      postMessage(msg: E2eeWorkerResponse, transfer?: Transferable[]) {
        responses.push({ msg, transfer });
      },
    };

    try {
      await workerVite.ssrLoadModule('/src/utils/e2ee.worker.ts');
      assert.ok(messageListener, 'Worker should register a message listener');

      const send = (data: E2eeWorkerRequest) => {
        messageListener!({ origin: '', data } as MessageEvent<E2eeWorkerRequest>);
      };

      const payload = new Uint8Array(12_345);
      for (let i = 0; i < payload.length; i++) {
        payload[i] = (i * 23 + 7) & 0xff;
      }
      const file = new File([payload], 'report.pdf', { type: 'application/pdf' });
      const passphrase = 'worker-roundtrip-passphrase';

      send({ type: 'encrypt', id: 1, file, passphrase, plaintextChunkSize: 4096 });
      const start = Date.now();
      while (responses.length === 0 && Date.now() - start < 5000) {
        await delay(10);
      }

      assert.equal(responses.length, 1);
      const { msg, transfer } = responses[0];
      assert.equal(msg.type, 'result');
      if (msg.type === 'result') {
        assert.equal(msg.id, 1);
        assert.equal(msg.encryptedName, 'report.pdf.abenc');
        assert.ok(msg.buffer instanceof ArrayBuffer);
        assert.ok(Array.isArray(transfer) && transfer.length === 1 && transfer[0] === msg.buffer, 'Encrypted ArrayBuffer must be transferred zero-copy');
        assert.equal(msg.buffer.byteLength, e2eeMod.getEncryptedFileSize(file, 4096));

        // 1. Decrypt with buffer decryptor
        const decrypted = await e2eeMod.decryptBufferAesGcm(msg.buffer, passphrase, msg.encryptedName);
        assert.equal(decrypted.name, 'report.pdf');
        assert.equal(decrypted.mimeType, 'application/pdf');
        assert.deepEqual(decrypted.bytes, payload);

        // 2. Decrypt with streaming ABENC2 decryptor
        const raw = new Uint8Array(msg.buffer);
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(raw);
            controller.close();
          },
        });
        const opened = await e2eeMod.openAbenc2DecryptStream(
          stream.getReader(),
          new Uint8Array(0),
          passphrase,
          msg.encryptedName,
          raw.byteLength
        );
        assert.equal(opened.name, 'report.pdf');
        assert.equal(opened.mimeType, 'application/pdf');
        const reader = opened.plaintextStream.getReader();
        const parts: Uint8Array[] = [];
        let total = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            parts.push(value);
            total += value.byteLength;
          }
        }
        const merged = new Uint8Array(total);
        let offset = 0;
        for (const p of parts) {
          merged.set(p, offset);
          offset += p.byteLength;
        }
        assert.deepEqual(merged, payload);
      }
    } finally {
      await workerVite.close();
    }
  });

  it('bounds worker pool concurrency to 2-6 on desktop and 2 on mobile', () => {
    const desktopUA =
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36';
    const mobileUA =
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1';

    setNavigator(desktopUA, undefined);
    assert.equal(poolMod.getE2eeWorkerPoolConcurrency(), 2);

    setNavigator(desktopUA, 1);
    assert.equal(poolMod.getE2eeWorkerPoolConcurrency(), 2);

    setNavigator(desktopUA, 2);
    assert.equal(poolMod.getE2eeWorkerPoolConcurrency(), 2);

    setNavigator(desktopUA, 4);
    assert.equal(poolMod.getE2eeWorkerPoolConcurrency(), 4);

    setNavigator(desktopUA, 6);
    assert.equal(poolMod.getE2eeWorkerPoolConcurrency(), 6);

    setNavigator(desktopUA, 16);
    assert.equal(poolMod.getE2eeWorkerPoolConcurrency(), 6);

    setNavigator(mobileUA, 8);
    assert.equal(poolMod.getE2eeWorkerPoolConcurrency(), 2);

    setNavigator(mobileUA, 1);
    assert.equal(poolMod.getE2eeWorkerPoolConcurrency(), 2);
  });

  it('spawns workers lazily up to pool cap, wraps transferred ArrayBuffers into .abenc Files, and terminates idle workers', async () => {
    let spawnedWorkers = 0;
    let terminatedWorkers = 0;
    let inFlight = 0;
    let peakInFlight = 0;

    class DelayedMockWorker {
      private listeners = new Map<string, Set<(event: any) => void>>();
      constructor() {
        spawnedWorkers++;
      }
      addEventListener(type: string, fn: (event: any) => void) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type)!.add(fn);
      }
      private emit(msg: E2eeWorkerResponse) {
        for (const fn of this.listeners.get('message') || []) {
          fn({ data: msg });
        }
      }
      postMessage(msg: E2eeWorkerRequest) {
        if (msg.type !== 'encrypt') return;
        inFlight++;
        peakInFlight = Math.max(peakInFlight, inFlight);
        const bytes = new TextEncoder().encode(`enc:${msg.file.name}`);
        setTimeout(() => {
          inFlight--;
          this.emit({
            type: 'result',
            id: msg.id,
            buffer: bytes.buffer,
            encryptedName: `${msg.file.name}.abenc`,
          });
        }, 25);
      }
      terminate() {
        terminatedWorkers++;
      }
    }

    (globalThis as any).Worker = DelayedMockWorker;
    poolMod.setE2eeWorkerIdleTimeoutMs(40);

    const files = Array.from({ length: 10 }, (_, i) =>
      new File([`payload-${i}`], `file-${i}.txt`, { type: 'text/plain' })
    );

    const encrypted = await Promise.all(
      files.map((file) => poolMod.encryptFileAesGcmInWorkerPool(file, 'secret-pass'))
    );

    assert.equal(spawnedWorkers, 4, '4-core desktop should cap worker pool at 4');
    assert.equal(peakInFlight, 4, '4-core desktop should run 4 encryptions concurrently');
    assert.equal(encrypted.length, 10);
    for (let i = 0; i < files.length; i++) {
      assert.equal(encrypted[i].name, `file-${i}.txt.abenc`);
      assert.equal(encrypted[i].type, 'application/octet-stream');
      assert.equal(await encrypted[i].text(), `enc:file-${i}.txt`);
    }

    // Idle workers should terminate after inactivity timeout
    await delay(80);
    assert.equal(poolMod.getActiveE2eeWorkerCount(), 0, 'Idle workers must terminate after inactivity timeout');
    assert.equal(terminatedWorkers, 4, 'All 4 idle workers must be terminated');

    // Subsequent work lazily spawns a fresh worker
    const nextEncrypted = await poolMod.encryptFileAesGcmInWorkerPool(files[0], 'secret-pass');
    assert.equal(nextEncrypted.name, 'file-0.txt.abenc');
    assert.equal(spawnedWorkers, 5, 'Pool should lazily respawn a worker after idle termination');
  });

  it('cancels queued and in-flight worker tasks via AbortSignal without dispatching queued work', async () => {
    const dispatchedIds: number[] = [];
    const abortedIds: number[] = [];
    const resolvers: Array<() => void> = [];

    class PausingMockWorker {
      private listeners = new Map<string, Set<(event: any) => void>>();
      addEventListener(type: string, fn: (event: any) => void) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type)!.add(fn);
      }
      private emit(msg: E2eeWorkerResponse) {
        for (const fn of this.listeners.get('message') || []) {
          fn({ data: msg });
        }
      }
      postMessage(msg: E2eeWorkerRequest) {
        if (msg.type === 'abort') {
          abortedIds.push(msg.id);
          return;
        }
        dispatchedIds.push(msg.id);
        resolvers.push(() => {
          this.emit({
            type: 'error',
            id: msg.id,
            name: 'AbortError',
            message: 'Transfer aborted',
          });
        });
      }
      terminate() {}
    }

    (globalThis as any).Worker = PausingMockWorker;
    setNavigator('Mozilla/5.0 Chrome/131.0.0.0', 2);

    // Pre-aborted signal rejects immediately without spawning workers
    const preAborted = new AbortController();
    preAborted.abort();
    await assert.rejects(
      () =>
        poolMod.encryptFileAesGcmInWorkerPool(
          new File(['x'], 'pre.txt'),
          'pass',
          { signal: preAborted.signal }
        ),
      (err: any) => err?.name === 'AbortError'
    );
    assert.equal(poolMod.getActiveE2eeWorkerCount(), 0);

    // Enqueue 6 tasks on a 2-worker pool -> 2 in-flight, 4 queued
    const controller = new AbortController();
    const promises = Array.from({ length: 6 }, (_, i) =>
      poolMod.encryptFileAesGcmInWorkerPool(
        new File([`data-${i}`], `doc-${i}.txt`),
        'pass',
        { signal: controller.signal }
      )
    );

    assert.equal(dispatchedIds.length, 2, 'Only 2 tasks should be dispatched to 2-worker pool');

    controller.abort();
    const settled = await Promise.allSettled(promises);
    assert.equal(settled.length, 6);
    for (const entry of settled) {
      assert.equal(entry.status, 'rejected');
      assert.equal((entry.reason as Error).name, 'AbortError');
    }

    // Release in-flight worker responses and verify queued tasks were never dispatched
    for (const finish of resolvers) {
      finish();
    }
    await delay(10);
    assert.equal(dispatchedIds.length, 2, 'Queued tasks must be removed and never dispatched after abort');
    assert.deepEqual(abortedIds.sort((a, b) => a - b), dispatchedIds.sort((a, b) => a - b));
  });

  it('falls back cleanly to main-thread encryptFileAesGcm when Worker is unavailable, throws, or crashes before verification', async () => {
    const payload = new Uint8Array([10, 20, 30, 40, 50]);
    const file = new File([payload], 'fallback.bin', { type: 'application/octet-stream' });
    const passphrase = 'fallback-passphrase';

    // Case 1: Worker is undefined
    delete (globalThis as any).Worker;
    const enc1 = await poolMod.encryptFileAesGcmInWorkerPool(file, passphrase, { plaintextChunkSize: 4096 });
    assert.equal(enc1.name, 'fallback.bin.abenc');
    const dec1 = await e2eeMod.decryptBufferAesGcm(await enc1.arrayBuffer(), passphrase, enc1.name);
    assert.deepEqual(dec1.bytes, payload);

    // Case 2: Worker constructor throws (e.g. CSP blocked)
    poolMod.terminateE2eeWorkerPool();
    (globalThis as any).Worker = class ThrowingWorker {
      constructor() {
        throw new Error('Blocked by CSP');
      }
    };
    const enc2 = await poolMod.encryptFileAesGcmInWorkerPool(file, passphrase, { plaintextChunkSize: 4096 });
    const dec2 = await e2eeMod.decryptBufferAesGcm(await enc2.arrayBuffer(), passphrase, enc2.name);
    assert.deepEqual(dec2.bytes, payload);

    // Case 3: Worker emits 'error' before verification -> falls back in-flight AND drains queued tasks
    poolMod.terminateE2eeWorkerPool();
    setNavigator('Mozilla/5.0 Chrome/131.0.0.0', 2);
    let spawned = 0;
    (globalThis as any).Worker = class CrashingWorker {
      private listeners = new Map<string, Set<(event: any) => void>>();
      constructor() {
        spawned++;
      }
      addEventListener(type: string, fn: (event: any) => void) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type)!.add(fn);
      }
      postMessage() {
        queueMicrotask(() => {
          for (const fn of this.listeners.get('error') || []) {
            fn(new Event('error'));
          }
        });
      }
      terminate() {}
    };

    const files = [
      new File([payload], 'c1.bin', { type: 'application/octet-stream' }),
      new File([payload], 'c2.bin', { type: 'application/octet-stream' }),
      new File([payload], 'c3.bin', { type: 'application/octet-stream' }),
    ];
    const results = await Promise.all(
      files.map((f) => poolMod.encryptFileAesGcmInWorkerPool(f, passphrase, { plaintextChunkSize: 4096 }))
    );
    assert.equal(results.length, 3);
    for (let i = 0; i < results.length; i++) {
      assert.equal(results[i].name, `c${i + 1}.bin.abenc`);
      const dec = await e2eeMod.decryptBufferAesGcm(await results[i].arrayBuffer(), passphrase, results[i].name);
      assert.deepEqual(dec.bytes, payload);
    }

    // Subsequent call must not spawn another worker after unverified crash disabled the pool
    const spawnedAfterCrash = spawned;
    const enc4 = await poolMod.encryptFileAesGcmInWorkerPool(file, passphrase, { plaintextChunkSize: 4096 });
    assert.equal(spawned, spawnedAfterCrash, 'Pool must stay disabled after unverified worker crash');
    const dec4 = await e2eeMod.decryptBufferAesGcm(await enc4.arrayBuffer(), passphrase, enc4.name);
    assert.deepEqual(dec4.bytes, payload);
  });

  it('prepares multi-file batches concurrently in prepareBatchItemsForUpload while preserving exact item order', async () => {
    let active = 0;
    let peak = 0;

    class OutOfOrderMockWorker {
      private listeners = new Map<string, Set<(event: any) => void>>();
      addEventListener(type: string, fn: (event: any) => void) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type)!.add(fn);
      }
      private emit(msg: E2eeWorkerResponse) {
        for (const fn of this.listeners.get('message') || []) {
          fn({ data: msg });
        }
      }
      postMessage(msg: E2eeWorkerRequest) {
        if (msg.type !== 'encrypt') return;
        active++;
        peak = Math.max(peak, active);
        // Earlier files take longer than later files to verify ordering preservation
        const idx = Number(msg.file.name.replace(/\D/g, '')) || 0;
        const waitMs = Math.max(5, 45 - idx * 8);
        setTimeout(() => {
          active--;
          const buf = new TextEncoder().encode(`cipher-${idx}`).buffer;
          this.emit({
            type: 'result',
            id: msg.id,
            buffer: buf,
            encryptedName: `${msg.file.name}.abenc`,
          });
        }, waitMs);
      }
      terminate() {}
    }

    (globalThis as any).Worker = OutOfOrderMockWorker;
    setNavigator('Mozilla/5.0 Chrome/131.0.0.0', 4);

    const batch = Array.from({ length: 6 }, (_, i) => ({
      file: new File([`plain-${i}`], `item-${i}.txt`, { type: 'text/plain' }),
      relativePath: `dir/item-${i}.txt`,
    }));

    const prepared = await uploadMod.prepareBatchItemsForUpload(batch, {
      e2ee: { passphrase: 'batch-pass' },
    });

    assert.equal(peak, 4, 'Multi-file batch should encrypt up to pool concurrency (4) in parallel');
    assert.deepEqual(
      prepared.map((entry) => entry.relativePath),
      batch.map((entry) => `${entry.relativePath}.abenc`),
      'preparedBatch must preserve original input item order'
    );
    assert.deepEqual(
      prepared.map((entry) => entry.file.name),
      batch.map((entry) => `${entry.file.name}.abenc`)
    );
  });

  it('dispatches uploadFilesSmartly small-file E2EE across worker pool cores and preserves custom encryptFile override', async () => {
    let activeWorkers = 0;
    let peakWorkers = 0;

    class FastMockWorker {
      private listeners = new Map<string, Set<(event: any) => void>>();
      addEventListener(type: string, fn: (event: any) => void) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type)!.add(fn);
      }
      private emit(msg: E2eeWorkerResponse) {
        for (const fn of this.listeners.get('message') || []) {
          fn({ data: msg });
        }
      }
      postMessage(msg: E2eeWorkerRequest) {
        if (msg.type !== 'encrypt') return;
        activeWorkers++;
        peakWorkers = Math.max(peakWorkers, activeWorkers);
        setTimeout(() => {
          activeWorkers--;
          const buf = new Uint8Array(msg.file.size + 64).buffer;
          this.emit({
            type: 'result',
            id: msg.id,
            buffer: buf,
            encryptedName: `${msg.file.name}.abenc`,
          });
        }, 30);
      }
      terminate() {}
    }

    class MockXHR {
      upload: Record<string, any> = {};
      status = 200;
      responseText = JSON.stringify({ success: true });
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      addEventListener() {}
      removeEventListener() {}
      open() {}
      setRequestHeader() {}
      send() {
        setTimeout(() => this.onload?.(), 5);
      }
      abort() {
        this.onabort?.();
      }
    }

    (globalThis as any).Worker = FastMockWorker;
    (globalThis as any).XMLHttpRequest = MockXHR;
    setNavigator('Mozilla/5.0 Chrome/131.0.0.0', 4);

    const items = Array.from({ length: 8 }, (_, i) => ({
      file: new File([new Uint8Array(1024)], `small-${i}.txt`, { type: 'text/plain' }),
      relativePath: `small-${i}.txt`,
    }));

    const result = await uploadMod.uploadFilesSmartly(items, 'TestMac', undefined, {
      e2ee: { passphrase: 'secret' },
    });

    assert.equal(result.ok, true);
    assert.equal(result.uploadedCount, 8);
    assert.equal(peakWorkers, 4, 'Small-file E2EE upload must utilize 4 worker slots on 4-core desktop');

    // Custom encryptFile override must bypass worker pool
    let customCalls = 0;
    const workerPeakBefore = peakWorkers;
    peakWorkers = 0;
    const customResult = await uploadMod.uploadFilesSmartly(items.slice(0, 2), 'TestMac', undefined, {
      e2ee: {
        passphrase: 'secret',
        encryptFile: async (file) => {
          customCalls++;
          return new File([new Uint8Array(file.size + 64)], `${file.name}.abenc`, {
            type: 'application/octet-stream',
          });
        },
      },
    });

    assert.equal(customResult.ok, true);
    assert.equal(customCalls, 2);
    assert.equal(peakWorkers, 0, 'Custom e2ee.encryptFile override must not dispatch to worker pool');
    assert.ok(workerPeakBefore === 4);
  });
});
