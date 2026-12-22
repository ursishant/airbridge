import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { after, afterEach, before, describe, it } from 'node:test';
import { createServer, type ViteDevServer } from 'vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '../public');
const PUBLIC_WASM_PATH = path.join(PUBLIC_DIR, 'sha256.wasm');
const SW_JS_PATH = path.join(PUBLIC_DIR, 'sw.js');

function nodeSha256(data: string | Uint8Array): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

describe('WASM SHA-256 engine, verification worker, and Service Worker stream hashing', () => {
  let vite: ViteDevServer;
  let wasmMod: typeof import('../src/utils/sha256Wasm.ts');
  let shaMod: typeof import('../src/utils/sha256.ts');

  const originalWorker = (globalThis as any).Worker;
  const originalWindow = (globalThis as any).window;
  const originalCryptoDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  const originalWasmInstantiate = WebAssembly.instantiate;

  before(async () => {
    vite = await createServer({
      root: path.resolve(__dirname, '..'),
      server: { middlewareMode: true, hmr: false },
      appType: 'custom',
      logLevel: 'silent',
    });
    wasmMod = (await vite.ssrLoadModule('/src/utils/sha256Wasm.ts')) as typeof import('../src/utils/sha256Wasm.ts');
    shaMod = (await vite.ssrLoadModule('/src/utils/sha256.ts')) as typeof import('../src/utils/sha256.ts');
  });

  after(async () => {
    await vite?.close();
  });

  afterEach(() => {
    shaMod.terminateSha256WorkerPool();
    wasmMod.resetWasmSha256Cache();
    WebAssembly.instantiate = originalWasmInstantiate;
    if (originalWorker === undefined) {
      delete (globalThis as any).Worker;
    } else {
      (globalThis as any).Worker = originalWorker;
    }
    if (originalWindow === undefined) {
      delete (globalThis as any).window;
    } else {
      (globalThis as any).window = originalWindow;
    }
    if (originalCryptoDescriptor) {
      Object.defineProperty(globalThis, 'crypto', originalCryptoDescriptor);
    }
  });

  it('matches NIST FIPS 180-4 and WebCrypto SHA-256 digests bit-for-bit in WASM and matches public/sha256.wasm', async () => {
    const publicWasmBytes = new Uint8Array(fs.readFileSync(PUBLIC_WASM_PATH));
    assert.deepEqual(
      wasmMod.WASM_SHA256_BYTES,
      publicWasmBytes,
      'frontend/public/sha256.wasm must match embedded worker WASM bytes'
    );

    const encoder = new TextEncoder();
    const vectors = [
      '',
      'abc',
      'abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq',
      'a'.repeat(55),
      'a'.repeat(56),
      'a'.repeat(63),
      'a'.repeat(64),
      'a'.repeat(65),
      'a'.repeat(131072),
    ];

    for (const input of vectors) {
      const bytes = encoder.encode(input);
      const hasher = await wasmMod.createWasmSha256Hasher();
      assert.ok(hasher, 'Expected WASM SHA-256 hasher to initialize');
      for (let i = 0; i < bytes.length; i += 29) {
        hasher.update(bytes.subarray(i, Math.min(bytes.length, i + 29)));
      }
      const wasmDigest = hasher.digestHex();
      const webCryptoBuf = await crypto.webcrypto.subtle.digest('SHA-256', bytes);
      const webCryptoDigest = Buffer.from(webCryptoBuf).toString('hex');
      assert.equal(wasmDigest, webCryptoDigest);
      assert.equal(wasmDigest, nodeSha256(bytes));
    }

    // Multi-megabyte streaming parity check across WASM 64 KiB buffer boundaries
    const bigPayload = crypto.randomBytes(3 * 1024 * 1024 + 137);
    const hasher = await wasmMod.createWasmSha256Hasher();
    assert.ok(hasher);
    hasher.update(bigPayload.subarray(0, 1024 * 1024 + 13));
    hasher.update(bigPayload.subarray(1024 * 1024 + 13, 2 * 1024 * 1024 + 55));
    hasher.update(bigPayload.subarray(2 * 1024 * 1024 + 55));
    assert.equal(hasher.digestHex(), nodeSha256(bigPayload));
  });

  it('returns null from createWasmSha256Hasher when WebAssembly.instantiate is blocked', async () => {
    wasmMod.resetWasmSha256Cache();
    WebAssembly.instantiate = (() => {
      throw new Error('WASM blocked by CSP');
    }) as typeof WebAssembly.instantiate;

    const hasher = await wasmMod.createWasmSha256Hasher();
    assert.equal(hasher, null);
  });

  it('routes small buffers to crypto.subtle.digest on secure contexts and to verification worker on plain HTTP', async () => {
    const payload = crypto.randomBytes(128 * 1024);
    const expected = nodeSha256(payload);

    // 1. Secure context: uses crypto.subtle.digest without spawning a Worker
    let workerSpawned = 0;
    let subtleCalls = 0;
    (globalThis as any).window = { isSecureContext: true };
    Object.defineProperty(globalThis, 'crypto', {
      value: {
        getRandomValues: (arr: Uint8Array) => crypto.randomFillSync(arr),
        subtle: {
          async digest(alg: string, data: ArrayBuffer) {
            subtleCalls++;
            return crypto.webcrypto.subtle.digest(alg, data);
          },
        },
      },
      configurable: true,
    });
    (globalThis as any).Worker = class CountingWorker {
      constructor() {
        workerSpawned++;
      }
      addEventListener() {}
      postMessage() {}
      terminate() {}
    };

    const secureDigest = await shaMod.computeBufferSha256(payload);
    assert.equal(secureDigest, expected);
    assert.equal(subtleCalls, 1);
    assert.equal(workerSpawned, 0);

    // 2. Plain HTTP: routes to verification worker (WASM or pure-JS)
    Object.defineProperty(globalThis, 'crypto', {
      value: { subtle: undefined },
      configurable: true,
    });
    let workerBufferCalls = 0;
    (globalThis as any).Worker = class MockVerificationWorker {
      private listeners = new Map<string, Set<(ev: any) => void>>();
      addEventListener(type: string, fn: (ev: any) => void) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type)!.add(fn);
      }
      postMessage(msg: any) {
        if (msg?.type === 'hash-buffer') {
          workerBufferCalls++;
          void (async () => {
            const hasher = (await wasmMod.createWasmSha256Hasher()) ?? new shaMod.Sha256Hasher();
            const view = msg.data instanceof Uint8Array ? msg.data : new Uint8Array(msg.data);
            hasher.update(view);
            for (const fn of this.listeners.get('message') || []) {
              fn({ data: { type: 'result', id: msg.id, digest: hasher.digestHex() } });
            }
          })();
        }
      }
      terminate() {}
    };

    const plainDigest = await shaMod.computeBufferSha256(payload);
    assert.equal(plainDigest, expected);
    assert.equal(workerBufferCalls, 1);
  });

  it('streams chunks through createStreamingSha256Verifier in worker and falls back cleanly on worker error', async () => {
    const chunkA = crypto.randomBytes(64 * 1024 + 7);
    const chunkB = crypto.randomBytes(96 * 1024 + 19);
    const combined = new Uint8Array(chunkA.length + chunkB.length);
    combined.set(chunkA, 0);
    combined.set(chunkB, chunkA.length);
    const expected = nodeSha256(combined);

    let streamUpdates = 0;
    let transferredBuffers = 0;
    (globalThis as any).Worker = class StreamMockWorker {
      private listeners = new Map<string, Set<(ev: any) => void>>();
      private sessions = new Map<number, any>();
      addEventListener(type: string, fn: (ev: any) => void) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type)!.add(fn);
      }
      postMessage(msg: any, transfer?: Transferable[]) {
        if (transfer && transfer.length > 0) transferredBuffers += transfer.length;
        const emit = (data: any) => {
          for (const fn of this.listeners.get('message') || []) {
            fn({ data });
          }
        };
        if (msg.type === 'stream-init') {
          void wasmMod.createWasmSha256Hasher().then((hasher) => {
            this.sessions.set(msg.id, hasher ?? new shaMod.Sha256Hasher());
            emit({ type: 'stream-ready', id: msg.id, engine: hasher ? 'wasm' : 'js' });
          });
        } else if (msg.type === 'stream-update') {
          streamUpdates++;
          const hasher = this.sessions.get(msg.id);
          const view = msg.chunk instanceof Uint8Array ? msg.chunk : new Uint8Array(msg.chunk);
          hasher.update(view);
          queueMicrotask(() => emit({ type: 'stream-ack', id: msg.id, seq: msg.seq }));
        } else if (msg.type === 'stream-digest') {
          const hasher = this.sessions.get(msg.id);
          this.sessions.delete(msg.id);
          queueMicrotask(() => emit({ type: 'result', id: msg.id, digest: hasher.digestHex() }));
        } else if (msg.type === 'stream-abort') {
          this.sessions.delete(msg.id);
        }
      }
      terminate() {}
    };

    const verifier = shaMod.createStreamingSha256Verifier();
    await verifier.update(chunkA.slice().buffer, { transfer: true });
    await verifier.update(chunkB.slice().buffer, { transfer: true });
    const digest = await verifier.digestHex();
    assert.equal(digest, expected);
    assert.equal(streamUpdates, 2);
    assert.equal(transferredBuffers, 2);

    // Fallback when Worker emits error during init
    shaMod.terminateSha256WorkerPool();
    (globalThis as any).Worker = class FailingInitWorker {
      private listeners = new Map<string, Set<(ev: any) => void>>();
      addEventListener(type: string, fn: (ev: any) => void) {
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

    const fallbackVerifier = shaMod.createStreamingSha256Verifier();
    await fallbackVerifier.update(chunkA);
    await fallbackVerifier.update(chunkB);
    assert.equal(await fallbackVerifier.digestHex(), expected);
  });

  it('verifies expectedSha256 in frontend/public/sw.js handleDownloadStreamRequest via WASM and aborts stream on mismatch', async () => {
    const swSource = fs.readFileSync(SW_JS_PATH, 'utf8');
    const wasmBytes = fs.readFileSync(PUBLIC_WASM_PATH);

    const runSwHarness = async (options: { disableWasm?: boolean } = {}) => {
      const listeners = new Map<string, Array<(event: any) => void>>();
      const sandbox: Record<string, any> = {
        URL,
        Headers,
        Response,
        ReadableStream,
        Uint8Array,
        Uint32Array,
        ArrayBuffer,
        Map,
        Set,
        Promise,
        Error,
        Number,
        String,
        Boolean,
        Math,
        encodeURIComponent,
        setTimeout,
        clearTimeout,
        WebAssembly: options.disableWasm
          ? {
              instantiate: () => {
                throw new Error('WASM blocked');
              },
            }
          : WebAssembly,
        fetch: async (url: string) => {
          if (String(url).endsWith('/sha256.wasm')) {
            return new Response(wasmBytes, {
              status: 200,
              headers: { 'Content-Type': 'application/wasm' },
            });
          }
          return new Response('Not found', { status: 404 });
        },
        caches: {
          keys: async () => [],
          delete: async () => true,
          open: async () => ({ put: async () => {} }),
          match: async () => undefined,
        },
      };
      sandbox.self = {
        location: { origin: 'http://192.168.1.50:5050' },
        skipWaiting: () => {},
        clients: { claim: async () => {} },
        addEventListener: (type: string, fn: (event: any) => void) => {
          if (!listeners.has(type)) listeners.set(type, []);
          listeners.get(type)!.push(fn);
        },
      };
      vm.runInNewContext(swSource, sandbox, { filename: 'sw.js' });

      const dispatchMessage = (data: any, port: MessagePort) => {
        for (const fn of listeners.get('message') || []) {
          fn({ origin: 'http://192.168.1.50:5050', data, ports: [port] });
        }
      };

      const dispatchFetch = async (pathname: string): Promise<Response> => {
        let responsePromise: Promise<Response> | Response | null = null;
        for (const fn of listeners.get('fetch') || []) {
          fn({
            request: {
              method: 'GET',
              url: `http://192.168.1.50:5050${pathname}`,
              mode: 'navigate',
            },
            respondWith(p: Promise<Response> | Response) {
              responsePromise = p;
            },
          });
        }
        assert.ok(responsePromise, 'Expected sw.js fetch handler to call respondWith');
        return await responsePromise;
      };

      const runStream = async (payload: Uint8Array, expectedSha256: string, passAtRegistration: boolean) => {
        const channel = new MessageChannel();
        const clientPort = channel.port1;
        const streamId = `stream_${Math.random().toString(36).slice(2, 12)}`;
        const events: any[] = [];

        const waitForEvent = (predicate: (msg: any) => boolean) =>
          new Promise<any>((resolve) => {
            const existing = events.find(predicate);
            if (existing) {
              resolve(existing);
              return;
            }
            const prev = clientPort.onmessage;
            clientPort.onmessage = (ev: MessageEvent) => {
              events.push(ev.data);
              if (predicate(ev.data)) {
                resolve(ev.data);
              }
              prev?.call(clientPort, ev);
            };
          });

        clientPort.onmessage = (ev: MessageEvent) => {
          events.push(ev.data);
        };

        const readyPromise = waitForEvent((m) => m?.type === 'ready');
        dispatchMessage(
          {
            type: 'AIRBRIDGE_SW_DOWNLOAD_REGISTER',
            id: streamId,
            filename: 'verified.bin',
            size: payload.byteLength,
            mimeType: 'application/octet-stream',
            ...(passAtRegistration ? { expectedSha256 } : {}),
          },
          channel.port2
        );

        const readyMsg = await readyPromise;
        assert.equal(readyMsg.supportsSha256, true);

        const startPromise = waitForEvent((m) => m?.type === 'start');
        const response = await dispatchFetch(`/sw-download/${streamId}/verified.bin`);
        await startPromise;

        if (!passAtRegistration) {
          clientPort.postMessage({ type: 'expected-sha256', expectedSha256 });
        }

        const terminalPromise = waitForEvent((m) => m?.type === 'done' || m?.type === 'error');
        const half = Math.floor(payload.byteLength / 2);
        const part1 = Uint8Array.from(payload.subarray(0, half)).buffer;
        const part2 = Uint8Array.from(payload.subarray(half)).buffer;
        try {
          clientPort.postMessage({ type: 'chunk', data: part1 }, [part1]);
          clientPort.postMessage({ type: 'chunk', data: part2 }, [part2]);
          clientPort.postMessage({ type: 'end' });

          let readError: unknown = null;
          const chunks: Uint8Array[] = [];
          try {
            const reader = response.body!.getReader();
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (value) chunks.push(value);
            }
          } catch (err) {
            readError = err;
          }

          const terminalMsg = await terminalPromise;
          return { terminalMsg, readError, totalRead: chunks.reduce((s, c) => s + c.byteLength, 0) };
        } finally {
          clientPort.close();
        }
      };

      return { runStream };
    };

    const payload = crypto.randomBytes(256 * 1024 + 11);
    const validSha = nodeSha256(payload);
    const wrongSha = nodeSha256(new Uint8Array([1, 2, 3, 4]));

    // 1. WASM enabled: valid digest at registration
    const wasmHarness = await runSwHarness({ disableWasm: false });
    const okReg = await wasmHarness.runStream(payload, validSha, true);
    assert.equal(okReg.readError, null);
    assert.equal(okReg.totalRead, payload.byteLength);
    assert.equal(okReg.terminalMsg.type, 'done');
    assert.equal(okReg.terminalMsg.sha256, validSha);

    // 2. WASM enabled: mismatch via expected-sha256 port message aborts stream before close
    const badPort = await wasmHarness.runStream(payload, wrongSha, false);
    assert.ok(badPort.readError instanceof Error, 'ReadableStream must error before close on mismatch');
    assert.equal(badPort.terminalMsg.type, 'error');
    assert.equal(badPort.terminalMsg.code, 'CHECKSUM_MISMATCH');
    assert.equal(badPort.terminalMsg.expectedSha256, wrongSha);
    assert.equal(badPort.terminalMsg.actualSha256, validSha);

    // 3. WASM blocked: pure-JS fallback in sw.js still verifies accurately
    const jsHarness = await runSwHarness({ disableWasm: true });
    const okFallback = await jsHarness.runStream(payload, validSha, false);
    assert.equal(okFallback.readError, null);
    assert.equal(okFallback.terminalMsg.type, 'done');
    assert.equal(okFallback.terminalMsg.sha256, validSha);
  });
});
