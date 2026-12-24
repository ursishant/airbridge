import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createViteServer } from 'vite';
import type { E2eeWorkerRequest, E2eeWorkerResponse } from '../src/utils/e2ee.worker.ts';

type E2eeModule = typeof import('../src/utils/e2ee.ts');
type DecryptHookModule = typeof import('../src/hooks/useEncryptedFileDecrypt.ts');

async function loadModules(): Promise<{
  e2eeMod: E2eeModule;
  decryptMod: DecryptHookModule;
  close: () => Promise<void>;
}> {
  const vite = await createViteServer({
    root: process.cwd(),
    server: { middlewareMode: true, hmr: false },
    appType: 'custom',
    logLevel: 'error',
  });
  const e2eeMod = (await vite.ssrLoadModule('/src/utils/e2ee.ts')) as E2eeModule;
  const decryptMod = (await vite.ssrLoadModule(
    '/src/hooks/useEncryptedFileDecrypt.ts'
  )) as DecryptHookModule;
  return { e2eeMod, decryptMod, close: () => vite.close() };
}

function buildPatternBytes(length: number, seed = 17): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) {
    out[i] = (i * 31 + seed) & 0xff;
  }
  return out;
}

async function buildLegacyAbenc1Payload(
  e2eeMod: E2eeModule,
  plainBytes: Uint8Array,
  name: string,
  mimeType: string,
  passphrase: string
): Promise<Uint8Array<ArrayBuffer>> {
  const salt = crypto.getRandomValues(new Uint8Array(e2eeMod.SALT_BYTES));
  const iv = crypto.getRandomValues(new Uint8Array(e2eeMod.IV_BYTES));
  const header = new Uint8Array(e2eeMod.ABENC1_HEADER_BYTES);
  header.set(e2eeMod.ABENC1_MAGIC, 0);
  header.set(salt, e2eeMod.ABENC1_MAGIC.length);
  header.set(iv, e2eeMod.ABENC1_MAGIC.length + e2eeMod.SALT_BYTES);

  const metaBytes = new TextEncoder().encode(JSON.stringify({ name, mimeType }));
  const framed = new Uint8Array(4 + metaBytes.byteLength + plainBytes.byteLength);
  new DataView(framed.buffer).setUint32(0, metaBytes.byteLength, false);
  framed.set(metaBytes, 4);
  framed.set(plainBytes, 4 + metaBytes.byteLength);

  const key = await e2eeMod.deriveAesGcmKey(passphrase, salt, ['encrypt']);
  const cipherBuf = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: header, tagLength: 128 },
    key,
    framed
  );
  const cipherBytes = new Uint8Array(cipherBuf);
  const out = new Uint8Array(header.byteLength + cipherBytes.byteLength);
  out.set(header, 0);
  out.set(cipherBytes, header.byteLength);
  return out;
}

function createRealMockE2eeWorker(e2eeMod: E2eeModule) {
  const listeners = new Set<(event: MessageEvent<E2eeWorkerResponse>) => void>();
  const sessions = new Map<
    number,
    {
      mode: 'encrypt' | 'decrypt';
      key: CryptoKey;
      header: Uint8Array<ArrayBuffer>;
      baseNonce: Uint8Array<ArrayBuffer>;
    }
  >();
  const recordedMessages: Array<{ type: E2eeWorkerRequest['type']; transferCount: number }> = [];
  let inFlightFrames = 0;
  let maxConcurrentFrames = 0;
  let closedSessionIds: number[] = [];

  const emit = (msg: E2eeWorkerResponse) => {
    for (const listener of listeners) {
      listener({ data: msg } as MessageEvent<E2eeWorkerResponse>);
    }
  };

  const worker = {
    addEventListener(
      type: 'message' | 'error',
      listener: (event: MessageEvent<E2eeWorkerResponse> | ErrorEvent) => void
    ) {
      if (type === 'message') {
        listeners.add(listener as (event: MessageEvent<E2eeWorkerResponse>) => void);
      }
    },
    postMessage(msg: E2eeWorkerRequest, transfer?: Transferable[]) {
      recordedMessages.push({ type: msg.type, transferCount: transfer?.length ?? 0 });

      if (msg.type === 'close') {
        sessions.delete(msg.id);
        closedSessionIds.push(msg.id);
        return;
      }

      if (msg.type === 'init-encrypt') {
        void (async () => {
          try {
            const salt = new Uint8Array(msg.salt);
            const baseNonce = new Uint8Array(msg.baseNonce);
            const key = await e2eeMod.deriveAesGcmKey(msg.passphrase, salt, ['encrypt']);
            const header = e2eeMod.buildAbenc2Header(salt, baseNonce, msg.chunkSize);
            sessions.set(msg.id, { mode: 'encrypt', key, header, baseNonce });
            const headerCopy = new Uint8Array(header);
            emit({ type: 'init-ok', id: msg.id, header: headerCopy.buffer, chunkSize: msg.chunkSize });
          } catch (err) {
            emit({
              type: 'error',
              id: msg.id,
              name: err instanceof Error ? err.name : 'Error',
              message: err instanceof Error ? err.message : String(err),
            });
          }
        })();
        return;
      }

      if (msg.type === 'encrypt-frame') {
        inFlightFrames++;
        maxConcurrentFrames = Math.max(maxConcurrentFrames, inFlightFrames);
        void (async () => {
          try {
            await new Promise((r) => setTimeout(r, 5));
            const s = sessions.get(msg.id);
            if (!s || s.mode !== 'encrypt') throw new Error('Unknown session');
            const cipher = await crypto.subtle.encrypt(
              {
                name: 'AES-GCM',
                iv: e2eeMod.deriveAbenc2ChunkNonce(s.baseNonce, msg.frameIndex),
                additionalData: e2eeMod.buildAbenc2ChunkAad(s.header, msg.frameIndex, msg.isFinal),
                tagLength: 128,
              },
              s.key,
              msg.data
            );
            inFlightFrames--;
            emit({ type: 'frame-ok', id: msg.id, seq: msg.seq, data: cipher });
          } catch (err) {
            inFlightFrames--;
            emit({
              type: 'error',
              id: msg.id,
              seq: msg.seq,
              name: err instanceof Error ? err.name : 'Error',
              message: err instanceof Error ? err.message : String(err),
            });
          }
        })();
        return;
      }

      if (msg.type === 'init-decrypt') {
        void (async () => {
          try {
            const header = new Uint8Array(msg.header);
            const parsed = e2eeMod.parseAbenc2Header(header);
            const key = await e2eeMod.deriveAesGcmKey(msg.passphrase, parsed.salt, ['decrypt']);
            sessions.set(msg.id, { mode: 'decrypt', key, header, baseNonce: parsed.baseNonce });
            emit({ type: 'init-ok', id: msg.id, chunkSize: parsed.chunkSize });
          } catch (err) {
            emit({
              type: 'error',
              id: msg.id,
              name: err instanceof Error ? err.name : 'Error',
              message: err instanceof Error ? err.message : String(err),
            });
          }
        })();
        return;
      }

      if (msg.type === 'decrypt-frame') {
        inFlightFrames++;
        maxConcurrentFrames = Math.max(maxConcurrentFrames, inFlightFrames);
        void (async () => {
          try {
            await new Promise((r) => setTimeout(r, 5));
            const s = sessions.get(msg.id);
            if (!s || s.mode !== 'decrypt') throw new Error('Unknown session');
            const plain = await crypto.subtle.decrypt(
              {
                name: 'AES-GCM',
                iv: e2eeMod.deriveAbenc2ChunkNonce(s.baseNonce, msg.frameIndex),
                additionalData: e2eeMod.buildAbenc2ChunkAad(s.header, msg.frameIndex, msg.isFinal),
                tagLength: 128,
              },
              s.key,
              msg.data
            );
            inFlightFrames--;
            emit({ type: 'frame-ok', id: msg.id, seq: msg.seq, data: plain });
          } catch {
            inFlightFrames--;
            emit({
              type: 'error',
              id: msg.id,
              seq: msg.seq,
              name: 'Error',
              message: 'Incorrect passphrase or tampered encrypted file',
            });
          }
        })();
        return;
      }

      if (msg.type === 'decrypt-abenc1') {
        void (async () => {
          try {
            const raw = new Uint8Array(msg.data);
            const header = raw.subarray(0, e2eeMod.ABENC1_HEADER_BYTES);
            const salt = raw.subarray(
              e2eeMod.ABENC1_MAGIC.length,
              e2eeMod.ABENC1_MAGIC.length + e2eeMod.SALT_BYTES
            );
            const iv = raw.subarray(
              e2eeMod.ABENC1_MAGIC.length + e2eeMod.SALT_BYTES,
              e2eeMod.ABENC1_HEADER_BYTES
            );
            const ciphertext = raw.subarray(e2eeMod.ABENC1_HEADER_BYTES);
            const key = await e2eeMod.deriveAesGcmKey(msg.passphrase, salt, ['decrypt']);
            const plain = await crypto.subtle.decrypt(
              { name: 'AES-GCM', iv, additionalData: header, tagLength: 128 },
              key,
              ciphertext
            );
            const parsed = e2eeMod.parseAbenc1PlaintextFrame(new Uint8Array(plain), msg.fallbackName);
            const exactCopy = new Uint8Array(parsed.bytes.byteLength);
            exactCopy.set(parsed.bytes);
            emit({
              type: 'abenc1-ok',
              id: msg.id,
              name: parsed.name,
              mimeType: parsed.mimeType,
              data: exactCopy.buffer,
            });
          } catch {
            emit({
              type: 'error',
              id: msg.id,
              name: 'Error',
              message: 'Incorrect passphrase or tampered encrypted file',
            });
          }
        })();
      }
    },
    terminate() {
      sessions.clear();
      listeners.clear();
    },
  };

  return {
    worker,
    recordedMessages,
    getMaxConcurrentFrames: () => maxConcurrentFrames,
    getClosedSessionIds: () => closedSessionIds,
    getActiveSessionCount: () => sessions.size,
  };
}

function createDecryptHarness() {
  let cache: { key: string; bytes: Uint8Array<ArrayBuffer> } | null = null;
  let lastError = '';
  let lastSizeCap: { fileSize: number; limitBytes: number } | null = null;
  const callbacks = {
    getCache: () => cache,
    setCache: (entry: { key: string; bytes: Uint8Array<ArrayBuffer> } | null) => {
      cache = entry;
    },
    setIsDecrypting: () => {},
    setDecryptStage: () => {},
    setDecryptProgress: () => {},
    setDecryptError: (err: string) => {
      lastError = err;
    },
    setSizeCapExceeded: (info: { fileSize: number; limitBytes: number } | null) => {
      lastSizeCap = info;
    },
    clearPassphrase: () => {},
  };
  return {
    callbacks,
    getLastError: () => lastError,
    getLastSizeCap: () => lastSizeCap,
  };
}

describe('E2EE Web Worker offload and safe Blob-chunk decrypt fallback', () => {
  let cleanupVite: (() => Promise<void>) | null = null;

  afterEach(async () => {
    if (cleanupVite) {
      await cleanupVite();
      cleanupVite = null;
    }
  });

  it('offloads ABENC2 encrypt/decrypt and legacy ABENC1 decrypt to the E2EE Web Worker with transferable buffers and 1-in-flight backpressure', async () => {
    const { e2eeMod, close } = await loadModules();
    cleanupVite = close;

    const mock = createRealMockE2eeWorker(e2eeMod);
    e2eeMod.setE2eeWorkerFactoryForTest(() => mock.worker);

    try {
      // Test empty, single-chunk, exact-multiple, and multi-chunk with remainder
      const chunkSize = 1024;
      const sizes = [0, 512, 2048, 3500];

      for (const size of sizes) {
        const plain = buildPatternBytes(size, 11 + size);
        const file = new File([plain], `sample-${size}.bin`, {
          type: 'application/octet-stream',
        });

        const encryptedFile = await e2eeMod.encryptFileAesGcm(file, 'worker-pass', chunkSize);
        assert.equal(encryptedFile.size, e2eeMod.getEncryptedFileSize(file, chunkSize));

        const encryptedBytes = new Uint8Array(await encryptedFile.arrayBuffer());
        const decrypted = await e2eeMod.decryptBufferAesGcm(
          encryptedBytes,
          'worker-pass',
          encryptedFile.name
        );
        assert.equal(decrypted.name, file.name);
        assert.deepEqual(decrypted.bytes, plain);
      }

      // Verify concurrent encryptAbenc2Range calls on the same session enforce 1-in-flight backpressure
      const bigPlain = buildPatternBytes(4096, 99);
      const bigFile = new File([bigPlain], 'concurrent.bin', { type: 'application/octet-stream' });
      const session = await e2eeMod.createAbenc2EncryptionSession(bigFile, 'worker-pass', 1024);
      try {
        const half = Math.floor(session.totalEncryptedSize / 2);
        const [b1, b2] = await Promise.all([
          e2eeMod.encryptAbenc2Range(bigFile, session, 0, half),
          e2eeMod.encryptAbenc2Range(bigFile, session, half, session.totalEncryptedSize),
        ]);
        assert.equal(b1.size + b2.size, session.totalEncryptedSize);
      } finally {
        session.close?.();
      }

      // Verify legacy ABENC1 decryption also offloads to the worker
      const legacyPlain = buildPatternBytes(1500, 42);
      const legacyCipher = await buildLegacyAbenc1Payload(
        e2eeMod,
        legacyPlain,
        'legacy.txt',
        'text/plain',
        'legacy-pass'
      );
      const legacyDecrypted = await e2eeMod.decryptBufferAesGcm(
        legacyCipher,
        'legacy-pass',
        'legacy.txt.abenc'
      );
      assert.equal(legacyDecrypted.name, 'legacy.txt');
      assert.equal(legacyDecrypted.mimeType, 'text/plain');
      assert.deepEqual(legacyDecrypted.bytes, legacyPlain);

      // Assert worker protocol invariants
      assert.ok(
        mock.recordedMessages.some((m) => m.type === 'init-encrypt' && m.transferCount === 2),
        'init-encrypt must transfer salt and baseNonce ArrayBuffers'
      );
      assert.ok(
        mock.recordedMessages.some((m) => m.type === 'encrypt-frame' && m.transferCount === 1),
        'encrypt-frame must transfer plaintext ArrayBuffer'
      );
      assert.ok(
        mock.recordedMessages.some((m) => m.type === 'init-decrypt' && m.transferCount === 1),
        'init-decrypt must transfer header ArrayBuffer'
      );
      assert.ok(
        mock.recordedMessages.some((m) => m.type === 'decrypt-frame' && m.transferCount === 1),
        'decrypt-frame must transfer ciphertext ArrayBuffer'
      );
      assert.ok(
        mock.recordedMessages.some((m) => m.type === 'decrypt-abenc1' && m.transferCount === 1),
        'decrypt-abenc1 must transfer ciphertext ArrayBuffer'
      );
      assert.equal(
        mock.getMaxConcurrentFrames(),
        1,
        'Strict 1-in-flight backpressure per session must hold'
      );
      assert.equal(mock.getActiveSessionCount(), 0, 'All worker sessions must be closed cleanly');
      assert.ok(mock.getClosedSessionIds().length >= 9, 'Worker close messages must be sent');
    } finally {
      e2eeMod.resetE2eeWorkerForTest();
    }
  });

  it('enforces safe Blob-chunk RAM cap when neither showSaveFilePicker nor Service Worker is available', async () => {
    const { e2eeMod, decryptMod, close } = await loadModules();
    cleanupVite = close;

    const originalWindow = (globalThis as Record<string, unknown>).window;
    const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const originalDocument = (globalThis as Record<string, unknown>).document;
    const originalCreateObjectURL = URL.createObjectURL;
    const originalRevokeObjectURL = URL.revokeObjectURL;

    // Simulate non-Chromium browser without showSaveFilePicker and without active Service Worker
    (globalThis as Record<string, unknown>).window = {};
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15',
      },
      configurable: true,
      writable: true,
    });
    (globalThis as Record<string, unknown>).document = {
      createElement: () => ({ href: '', download: '', style: {}, click: () => {} }),
      body: { appendChild: () => {}, removeChild: () => {} },
    };
    URL.createObjectURL = () => 'blob:mock-fallback';
    URL.revokeObjectURL = () => {};

    try {
      assert.equal(e2eeMod.supportsFileSystemWritableStream(), false);
      assert.equal(e2eeMod.supportsServiceWorkerDecryptStream(), false);
      assert.equal(e2eeMod.supportsStreamingDecrypt(), false);
      assert.equal(
        e2eeMod.getSafeBlobDecryptLimitBytes(),
        e2eeMod.DEFAULT_SAFE_BLOB_DECRYPT_LIMIT_BYTES
      );

      // 1. Pre-fetch cap check: rejects immediately without fetching ciphertext
      let fetchCalls = 0;
      const preFetchHarness = createDecryptHarness();
      const preFetchRes = await decryptMod.executeEncryptedFileDecrypt(
        {
          cacheKey: 'cap-prefetch',
          fallbackName: 'huge.bin.abenc',
          fallbackTotalBytes: 4096,
          safeBlobDecryptLimitBytes: 2048,
          passphrase: 'secret',
          fetchCiphertext: async () => {
            fetchCalls++;
            return new Response(new Uint8Array(0));
          },
        },
        preFetchHarness.callbacks
      );
      assert.equal(preFetchRes.status, 'size_cap_exceeded');
      assert.equal(fetchCalls, 0, 'Pre-fetch size cap must prevent downloading ciphertext');
      assert.deepEqual(preFetchHarness.getLastSizeCap(), { fileSize: 4096, limitBytes: 2048 });

      // 2. Mid-stream / post-Frame-0 cap check when fallbackTotalBytes was unknown
      const payload = buildPatternBytes(3072, 7);
      const encryptedFile = await e2eeMod.encryptFileAesGcm(
        new File([payload], 'overcap.bin', { type: 'application/octet-stream' }),
        'secret',
        1024
      );
      const encryptedBytes = new Uint8Array(await encryptedFile.arrayBuffer());
      let streamCancelled = false;

      const midStreamHarness = createDecryptHarness();
      const midStreamRes = await decryptMod.executeEncryptedFileDecrypt(
        {
          cacheKey: 'cap-midstream',
          fallbackName: encryptedFile.name,
          safeBlobDecryptLimitBytes: 2048,
          passphrase: 'secret',
          fetchCiphertext: async () =>
            new Response(
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(encryptedBytes);
                  controller.close();
                },
                cancel() {
                  streamCancelled = true;
                },
              }),
              { status: 200 }
            ),
        },
        midStreamHarness.callbacks
      );
      assert.equal(midStreamRes.status, 'size_cap_exceeded');
      assert.equal(midStreamHarness.getLastSizeCap()?.limitBytes, 2048);
      assert.ok(streamCancelled || midStreamRes.fileSize > 2048);

      // 3. Under safe cap: progressive Blob fallback succeeds
      const underCapHarness = createDecryptHarness();
      const underCapRes = await decryptMod.executeEncryptedFileDecrypt(
        {
          cacheKey: 'cap-under',
          fallbackName: encryptedFile.name,
          fallbackTotalBytes: encryptedBytes.byteLength,
          safeBlobDecryptLimitBytes: 16384,
          passphrase: 'secret',
          fetchCiphertext: async () =>
            new Response(encryptedBytes, {
              status: 200,
              headers: { 'content-length': String(encryptedBytes.byteLength) },
            }),
        },
        underCapHarness.callbacks
      );
      assert.equal(underCapRes.status, 'success');
      if (underCapRes.status === 'success') {
        assert.equal(underCapRes.deliveryMode, 'blob');
        assert.deepEqual(underCapRes.decrypted.bytes, payload);
      }

      // 4. Mobile UA uses 64 MiB default safe cap
      Object.defineProperty(globalThis, 'navigator', {
        value: {
          userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1',
        },
        configurable: true,
        writable: true,
      });
      assert.equal(
        e2eeMod.getSafeBlobDecryptLimitBytes(),
        e2eeMod.MOBILE_SAFE_BLOB_DECRYPT_LIMIT_BYTES
      );
    } finally {
      if (originalWindow === undefined) {
        delete (globalThis as Record<string, unknown>).window;
      } else {
        (globalThis as Record<string, unknown>).window = originalWindow;
      }
      if (originalNavigator) {
        Object.defineProperty(globalThis, 'navigator', originalNavigator);
      }
      if (originalDocument === undefined) {
        delete (globalThis as Record<string, unknown>).document;
      } else {
        (globalThis as Record<string, unknown>).document = originalDocument;
      }
      URL.createObjectURL = originalCreateObjectURL;
      URL.revokeObjectURL = originalRevokeObjectURL;
    }
  });
});
