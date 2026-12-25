import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { createServer, type ViteDevServer } from 'vite';

interface MockAnchor {
  href: string;
  download: string;
  style: { display: string };
  clicked: boolean;
  click: () => void;
}

describe('useEncryptedFileDecrypt pipeline', () => {
  let vite: ViteDevServer;
  let e2eeMod: typeof import('../src/utils/e2ee.ts');
  let hookMod: typeof import('../src/hooks/useEncryptedFileDecrypt.ts');

  const originalDocument = (globalThis as any).document;
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;

  let createdAnchors: MockAnchor[] = [];
  let appendedAnchors: MockAnchor[] = [];
  let removedAnchors: MockAnchor[] = [];
  let createdBlobUrls: string[] = [];
  let revokedBlobUrls: string[] = [];

  before(async () => {
    vite = await createServer({
      root: process.cwd(),
      server: { middlewareMode: true },
      appType: 'custom',
      logLevel: 'error',
    });
    e2eeMod = (await vite.ssrLoadModule('/src/utils/e2ee.ts')) as typeof import('../src/utils/e2ee.ts');
    hookMod = (await vite.ssrLoadModule(
      '/src/hooks/useEncryptedFileDecrypt.ts'
    )) as typeof import('../src/hooks/useEncryptedFileDecrypt.ts');
  });

  after(async () => {
    await vite.close();
  });

  beforeEach(() => {
    createdAnchors = [];
    appendedAnchors = [];
    removedAnchors = [];
    createdBlobUrls = [];
    revokedBlobUrls = [];

    (globalThis as any).document = {
      createElement(tag: string) {
        assert.equal(tag, 'a');
        const anchor: MockAnchor = {
          href: '',
          download: '',
          style: { display: '' },
          clicked: false,
          click() {
            this.clicked = true;
          },
        };
        createdAnchors.push(anchor);
        return anchor;
      },
      body: {
        appendChild(el: MockAnchor) {
          appendedAnchors.push(el);
          return el;
        },
        removeChild(el: MockAnchor) {
          removedAnchors.push(el);
          return el;
        },
      },
    };

    URL.createObjectURL = () => {
      const url = `blob:mock-${createdBlobUrls.length + 1}`;
      createdBlobUrls.push(url);
      return url;
    };
    URL.revokeObjectURL = (url: string) => {
      revokedBlobUrls.push(url);
    };
  });

  afterEach(() => {
    if (originalDocument === undefined) {
      delete (globalThis as any).document;
    } else {
      (globalThis as any).document = originalDocument;
    }
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
  });

  function createHarness() {
    let cache: import('../src/hooks/useEncryptedFileDecrypt.ts').DecryptCacheEntry | null = null;
    const isDecryptingHistory: boolean[] = [];
    const stageHistory: string[] = [];
    const progressHistory: Array<{ loaded: number; total: number; percent: number | null } | null> = [];
    const errorHistory: string[] = [];
    const storageWarningHistory: string[] = [];
    let passphraseCleared = 0;

    return {
      get cache() {
        return cache;
      },
      isDecryptingHistory,
      stageHistory,
      progressHistory,
      errorHistory,
      storageWarningHistory,
      get passphraseCleared() {
        return passphraseCleared;
      },
      callbacks: {
        getCache: () => cache,
        setCache: (entry: import('../src/hooks/useEncryptedFileDecrypt.ts').DecryptCacheEntry | null) => {
          cache = entry;
        },
        setIsDecrypting: (val: boolean) => {
          isDecryptingHistory.push(val);
        },
        setDecryptStage: (stage: 'idle' | 'downloading' | 'decrypting') => {
          stageHistory.push(stage);
        },
        setDecryptProgress: (progress: { loaded: number; total: number; percent: number | null } | null) => {
          progressHistory.push(progress);
        },
        setDecryptError: (err: string) => {
          errorHistory.push(err);
        },
        setStorageWarning: (warning: string) => {
          storageWarningHistory.push(warning);
        },
        clearPassphrase: () => {
          passphraseCleared++;
        },
      },
    };
  }

  it('rejects empty passphrases without fetching ciphertext', async () => {
    const harness = createHarness();
    let fetchCalls = 0;

    const result = await hookMod.executeEncryptedFileDecrypt(
      {
        cacheKey: '/api/files/secret.txt.abenc',
        fallbackName: 'secret.txt.abenc',
        passphrase: '',
        emptyPassphraseError: 'Enter the passphrase used to encrypt this file.',
        fetchCiphertext: async () => {
          fetchCalls++;
          return new Response(new Uint8Array(0));
        },
      },
      harness.callbacks
    );

    assert.equal(result.status, 'error');
    assert.equal(fetchCalls, 0);
    assert.deepEqual(harness.errorHistory, ['Enter the passphrase used to encrypt this file.']);
    assert.deepEqual(harness.isDecryptingHistory, []);
  });

  it('aborts cleanly on DECRYPT_FETCH_ABORT without setting a generic error or caching', async () => {
    const harness = createHarness();

    const result = await hookMod.executeEncryptedFileDecrypt(
      {
        cacheKey: 'share-token-401',
        fallbackName: 'report.pdf.abenc',
        fallbackTotalBytes: 1024,
        passphrase: 'correct-passphrase',
        fetchCiphertext: async () => hookMod.DECRYPT_FETCH_ABORT,
      },
      harness.callbacks
    );

    assert.equal(result.status, 'aborted');
    assert.equal(harness.cache, null);
    assert.deepEqual(harness.errorHistory, ['']);
    assert.deepEqual(harness.isDecryptingHistory, [true, false]);
    assert.deepEqual(harness.stageHistory, ['downloading', 'idle']);
    assert.equal(createdAnchors.length, 0);
  });

  it('caches legacy ABENC1 ciphertext across retries, decrypts, triggers anchor download, and respects revokeAfterMs', async () => {
    const plaintext = new TextEncoder().encode('Confidential LAN payload');
    const originalFile = new File([plaintext], 'notes.txt', { type: 'text/plain' });

    // Build a genuine legacy ABENC1 payload
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const header = new Uint8Array(34);
    header.set(new TextEncoder().encode('ABENC1'), 0);
    header.set(salt, 6);
    header.set(iv, 22);
    const metaBytes = new TextEncoder().encode(JSON.stringify({ name: originalFile.name, mimeType: originalFile.type }));
    const frame = new Uint8Array(4 + metaBytes.length + plaintext.length);
    new DataView(frame.buffer).setUint32(0, metaBytes.length, false);
    frame.set(metaBytes, 4);
    frame.set(plaintext, 4 + metaBytes.length);
    const baseKey = await crypto.subtle.importKey('raw', new TextEncoder().encode('right-pass'), 'PBKDF2', false, ['deriveKey']);
    const key = await crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt, iterations: 310000, hash: 'SHA-256' },
      baseKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt']
    );
    const cipherBuf = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: header, tagLength: 128 }, key, frame);
    const encryptedBytes = new Uint8Array(34 + cipherBuf.byteLength);
    encryptedBytes.set(header, 0);
    encryptedBytes.set(new Uint8Array(cipherBuf), 34);

    const harness = createHarness();
    let fetchCalls = 0;

    // 1. First attempt with wrong passphrase fetches and caches ABENC1 ciphertext, then reports error
    const failedResult = await hookMod.executeEncryptedFileDecrypt(
      {
        cacheKey: 'tok-1',
        fallbackName: 'notes.txt.abenc',
        fallbackTotalBytes: encryptedBytes.byteLength,
        passphrase: 'wrong-pass',
        fetchCiphertext: async () => {
          fetchCalls++;
          return new Response(encryptedBytes, {
            status: 200,
            headers: { 'content-length': String(encryptedBytes.byteLength) },
          });
        },
      },
      harness.callbacks
    );

    assert.equal(failedResult.status, 'error');
    assert.equal(fetchCalls, 1);
    assert.equal(harness.cache?.key, 'tok-1');
    assert.equal(harness.cache?.bytes.byteLength, encryptedBytes.byteLength);
    assert.equal(createdAnchors.length, 0);
    assert.equal(harness.passphraseCleared, 0);

    // 2. Retry with right passphrase reuses cached ABENC1 ciphertext without re-fetching
    const onSuccessPayloads: Array<{ name: string; blobUrl: string; durationMs: number }> = [];
    const okResult = await hookMod.executeEncryptedFileDecrypt(
      {
        cacheKey: 'tok-1',
        fallbackName: 'notes.txt.abenc',
        fallbackTotalBytes: encryptedBytes.byteLength,
        passphrase: 'right-pass',
        fetchCiphertext: async () => {
          fetchCalls++;
          return new Response(encryptedBytes);
        },
        onSuccess: ({ decrypted, blobUrl, durationMs }) => {
          onSuccessPayloads.push({ name: decrypted.name, blobUrl, durationMs });
        },
      },
      harness.callbacks
    );

    assert.equal(okResult.status, 'success');
    assert.equal(fetchCalls, 1, 'Retry with matching cacheKey must reuse cached ABENC1 ciphertext');
    assert.equal(createdAnchors.length, 1);
    assert.equal(createdAnchors[0].download, 'notes.txt');
    assert.equal(createdAnchors[0].href, 'blob:mock-1');
    assert.equal(createdAnchors[0].style.display, 'none');
    assert.equal(createdAnchors[0].clicked, true);
    assert.equal(appendedAnchors.length, 1);
    assert.equal(removedAnchors.length, 1);
    assert.equal(harness.passphraseCleared, 1);
    assert.equal(onSuccessPayloads.length, 1);
    assert.equal(onSuccessPayloads[0].name, 'notes.txt');
    assert.equal(onSuccessPayloads[0].blobUrl, 'blob:mock-1');
    assert.ok(onSuccessPayloads[0].durationMs >= 1);

    // Omitting revokeAfterMs leaves blobUrl active
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.deepEqual(revokedBlobUrls, []);

    // 3. Different cacheKey triggers a fresh fetch and revokeAfterMs revokes the new blobUrl
    const okRevokeResult = await hookMod.executeEncryptedFileDecrypt(
      {
        cacheKey: 'tok-2',
        fallbackName: 'notes.txt.abenc',
        fallbackTotalBytes: encryptedBytes.byteLength,
        passphrase: 'right-pass',
        revokeAfterMs: 10,
        fetchCiphertext: async () => {
          fetchCalls++;
          return new Response(encryptedBytes, {
            status: 200,
            headers: { 'content-length': String(encryptedBytes.byteLength) },
          });
        },
      },
      harness.callbacks
    );

    assert.equal(okRevokeResult.status, 'success');
    assert.equal(fetchCalls, 2, 'New cacheKey must fetch fresh ciphertext');
    assert.equal(harness.cache?.key, 'tok-2');
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.deepEqual(revokedBlobUrls, ['blob:mock-2']);
  });

  it('rejects wrong passphrase on ABENC2 after Frame 0 without downloading the full ciphertext body or caching', async () => {
    const chunkSize = 4096;
    const payload = new Uint8Array(chunkSize * 5 + 321);
    for (let i = 0; i < payload.length; i++) payload[i] = i & 0xff;
    const originalFile = new File([payload], 'huge-secret.bin', { type: 'application/octet-stream' });
    const encryptedFile = await e2eeMod.encryptFileAesGcm(originalFile, 'correct-pass', chunkSize);
    const encryptedBytes = new Uint8Array(await encryptedFile.arrayBuffer());

    const metaCipherLen = new DataView(encryptedBytes.buffer).getUint32(e2eeMod.ABENC2_HEADER_BYTES, false);
    const prefixLen = e2eeMod.ABENC2_HEADER_BYTES + 4 + metaCipherLen;

    let bytesPulled = 0;
    let streamCancelled = false;
    let offset = 0;
    const slicedStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset >= encryptedBytes.byteLength) {
          controller.close();
          return;
        }
        // First chunk delivers exact prefix (header + Frame 0), subsequent pulls deliver 4KB data chunks
        const nextEnd = offset === 0 ? prefixLen : Math.min(encryptedBytes.byteLength, offset + 4096);
        const slice = encryptedBytes.subarray(offset, nextEnd);
        offset = nextEnd;
        bytesPulled += slice.byteLength;
        controller.enqueue(slice);
      },
      cancel() {
        streamCancelled = true;
      },
    });

    const harness = createHarness();
    const res = await hookMod.executeEncryptedFileDecrypt(
      {
        cacheKey: 'abenc2-wrong-pass',
        fallbackName: encryptedFile.name,
        fallbackTotalBytes: encryptedBytes.byteLength,
        passphrase: 'wrong-pass',
        fetchCiphertext: async () =>
          new Response(slicedStream, {
            status: 200,
            headers: { 'content-length': String(encryptedBytes.byteLength) },
          }),
      },
      harness.callbacks
    );

    assert.equal(res.status, 'error');
    assert.equal(harness.cache, null, 'ABENC2 streams must never cache full ciphertext in cacheRef');
    assert.equal(streamCancelled, true, 'Underlying response stream must be cancelled on Frame 0 auth failure');
    assert.ok(
      bytesPulled <= prefixLen + 4096 && bytesPulled < encryptedBytes.byteLength,
      `Expected early abort after Frame 0 (pulled ${bytesPulled} of ${encryptedBytes.byteLength} bytes)`
    );
  });

  it('streams ABENC2 plaintext directly to disk via showSaveFilePicker and aborts writable on tampered chunk', async () => {
    const chunkSize = 4096;
    const payload = new Uint8Array(chunkSize * 2 + 777);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 13) & 0xff;
    const originalFile = new File([payload], 'movie.mp4', { type: 'video/mp4' });
    const encryptedFile = await e2eeMod.encryptFileAesGcm(originalFile, 'disk-pass', chunkSize);
    const encryptedBytes = new Uint8Array(await encryptedFile.arrayBuffer());

    const originalWindow = (globalThis as any).window;
    const writtenChunks: Uint8Array[] = [];
    let closed = false;
    let aborted = false;
    let suggestedFilename = '';

    (globalThis as any).window = {
      async showSaveFilePicker(opts?: { suggestedName?: string }) {
        suggestedFilename = opts?.suggestedName || '';
        return {
          async createWritable() {
            return {
              async write(chunk: Uint8Array) {
                writtenChunks.push(chunk.slice());
              },
              async close() {
                closed = true;
              },
              async abort() {
                aborted = true;
              },
            };
          },
        };
      },
    };

    try {
      const harness = createHarness();
      const okRes = await hookMod.executeEncryptedFileDecrypt(
        {
          cacheKey: 'abenc2-disk-ok',
          fallbackName: encryptedFile.name,
          fallbackTotalBytes: encryptedBytes.byteLength,
          passphrase: 'disk-pass',
          fetchCiphertext: async () =>
            new Response(encryptedBytes, {
              status: 200,
              headers: { 'content-length': String(encryptedBytes.byteLength) },
            }),
        },
        harness.callbacks
      );

      assert.equal(okRes.status, 'success');
      if (okRes.status === 'success') {
        assert.equal(okRes.deliveryMode, 'direct_disk');
        assert.equal(okRes.totalBytes, payload.byteLength);
        assert.equal(okRes.decrypted.bytes.byteLength, 0, 'Must not retain plaintext bytes in RAM when streaming to disk');
        assert.equal(okRes.blobUrl, '');
      }
      assert.equal(suggestedFilename, 'movie.mp4');
      assert.equal(closed, true);
      assert.equal(aborted, false);
      assert.equal(harness.cache, null);
      assert.equal(createdAnchors.length, 0);

      const totalWritten = writtenChunks.reduce((sum, c) => sum + c.byteLength, 0);
      const mergedWritten = new Uint8Array(totalWritten);
      let off = 0;
      for (const c of writtenChunks) {
        mergedWritten.set(c, off);
        off += c.byteLength;
      }
      assert.deepEqual(mergedWritten, payload);

      // Tamper with final chunk -> writable.abort() MUST be called, writable.close() MUST NOT be called
      writtenChunks.length = 0;
      closed = false;
      aborted = false;
      const tampered = encryptedBytes.slice();
      tampered[tampered.byteLength - 5] ^= 0xff;

      const failRes = await hookMod.executeEncryptedFileDecrypt(
        {
          cacheKey: 'abenc2-disk-tamper',
          fallbackName: encryptedFile.name,
          fallbackTotalBytes: tampered.byteLength,
          passphrase: 'disk-pass',
          fetchCiphertext: async () =>
            new Response(tampered, {
              status: 200,
              headers: { 'content-length': String(tampered.byteLength) },
            }),
        },
        harness.callbacks
      );

      assert.equal(failRes.status, 'error');
      assert.equal(closed, false, 'Tampered download must never close writable as a completed file');
      assert.equal(aborted, true, 'Tampered download must abort FileSystemWritableFileStream');
    } finally {
      if (originalWindow === undefined) {
        delete (globalThis as any).window;
      } else {
        (globalThis as any).window = originalWindow;
      }
    }
  });

  it('streams ABENC2 plaintext via Service Worker when showSaveFilePicker is unavailable and signals error on tampering', async () => {
    const chunkSize = 4096;
    const payload = new Uint8Array(chunkSize * 2 + 500);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 7) & 0xff;
    const originalFile = new File([payload], 'archive.tar', { type: 'application/x-tar' });
    const encryptedFile = await e2eeMod.encryptFileAesGcm(originalFile, 'sw-pass', chunkSize);
    const encryptedBytes = new Uint8Array(await encryptedFile.arrayBuffer());

    const originalWindow = (globalThis as any).window;
    const originalNavigator = (globalThis as any).navigator;
    const originalDoc = (globalThis as any).document;

    let swReceivedChunks: Uint8Array[] = [];
    let swEnded = false;
    let swErrorMessage: string | null = null;
    let swRegisteredMeta: any = null;

    // Remove showSaveFilePicker so Service Worker path is selected
    (globalThis as any).window = {};
    (globalThis as any).document = {
      ...originalDoc,
      createElement(tag: string) {
        if (tag === 'iframe') {
          return {
            style: {},
            src: '',
            remove() {},
          };
        }
        return originalDoc.createElement(tag);
      },
      body: {
        appendChild(el: any) {
          return el;
        },
        removeChild(el: any) {
          return el;
        },
      },
    };
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:124.0) Gecko/20100101 Firefox/124.0',
        serviceWorker: {
          controller: {
            postMessage(data: any, transfer: any[]) {
              assert.equal(data.type, 'AIRBRIDGE_SW_DOWNLOAD_REGISTER');
              swRegisteredMeta = data;
              const swPort = transfer[0] as MessagePort;
              swPort.onmessage = (ev: MessageEvent) => {
                const msg = ev.data;
                if (msg.type === 'chunk') {
                  swReceivedChunks.push(new Uint8Array(msg.data));
                  swPort.postMessage({ type: 'pull' });
                } else if (msg.type === 'end') {
                  swEnded = true;
                  swPort.postMessage({ type: 'done' });
                  swPort.close();
                } else if (msg.type === 'error') {
                  swErrorMessage = msg.message;
                  swPort.close();
                }
              };
              setTimeout(() => {
                swPort.postMessage({ type: 'ready', id: data.id });
                setTimeout(() => {
                  swPort.postMessage({ type: 'start', id: data.id });
                }, 5);
              }, 5);
            },
          },
        },
      },
      configurable: true,
      writable: true,
    });

    try {
      const harness = createHarness();
      const okRes = await hookMod.executeEncryptedFileDecrypt(
        {
          cacheKey: 'abenc2-sw-ok',
          fallbackName: encryptedFile.name,
          fallbackTotalBytes: encryptedBytes.byteLength,
          passphrase: 'sw-pass',
          fetchCiphertext: async () =>
            new Response(encryptedBytes, {
              status: 200,
              headers: { 'content-length': String(encryptedBytes.byteLength) },
            }),
        },
        harness.callbacks
      );

      assert.equal(okRes.status, 'success');
      if (okRes.status === 'success') {
        assert.equal(okRes.deliveryMode, 'service_worker');
        assert.equal(okRes.totalBytes, payload.byteLength);
        assert.equal(okRes.decrypted.bytes.byteLength, 0);
      }
      assert.equal(swRegisteredMeta.filename, 'archive.tar');
      assert.equal(swRegisteredMeta.size, payload.byteLength);
      assert.equal(swEnded, true);
      assert.equal(swErrorMessage, null);

      const totalSw = swReceivedChunks.reduce((sum, c) => sum + c.byteLength, 0);
      const mergedSw = new Uint8Array(totalSw);
      let off = 0;
      for (const c of swReceivedChunks) {
        mergedSw.set(c, off);
        off += c.byteLength;
      }
      assert.deepEqual(mergedSw, payload);

      // Tamper final chunk -> SW port must receive `{ type: 'error' }` and never `{ type: 'end' }`
      swReceivedChunks = [];
      swEnded = false;
      swErrorMessage = null;
      const tampered = encryptedBytes.slice();
      tampered[tampered.byteLength - 3] ^= 0x55;

      const failRes = await hookMod.executeEncryptedFileDecrypt(
        {
          cacheKey: 'abenc2-sw-tamper',
          fallbackName: encryptedFile.name,
          fallbackTotalBytes: tampered.byteLength,
          passphrase: 'sw-pass',
          fetchCiphertext: async () =>
            new Response(tampered, {
              status: 200,
              headers: { 'content-length': String(tampered.byteLength) },
            }),
        },
        harness.callbacks
      );

      assert.equal(failRes.status, 'error');
      assert.equal(swEnded, false, 'Tampered SW stream must never send end');
      assert.ok(swErrorMessage && /Incorrect passphrase or tampered/.test(swErrorMessage));
    } finally {
      if (originalWindow === undefined) {
        delete (globalThis as any).window;
      } else {
        (globalThis as any).window = originalWindow;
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
      (globalThis as any).document = originalDoc;
    }
  });

  it('persists ABENC2 ciphertext to OPFS on single-use links, retries without re-fetching, and deletes OPFS file on success', async () => {
    const chunkSize = 4096;
    const payload = new Uint8Array(chunkSize * 3 + 123);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 19 + 3) & 0xff;
    const originalFile = new File([payload], 'single-use-secret.bin', { type: 'application/octet-stream' });
    const encryptedFile = await e2eeMod.encryptFileAesGcm(originalFile, 'opfs-right-pass', chunkSize);
    const encryptedBytes = new Uint8Array(await encryptedFile.arrayBuffer());

    const opfsFiles = new Map<string, Uint8Array>();
    const removedOpfsFiles: string[] = [];
    const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

    const mockStagingDir = {
      async getFileHandle(name: string, opts?: { create?: boolean }) {
        if (!opfsFiles.has(name)) {
          if (!opts?.create) {
            const err = new Error(`Not found: ${name}`);
            err.name = 'NotFoundError';
            throw err;
          }
          opfsFiles.set(name, new Uint8Array(0));
        }
        return {
          name,
          async getFile() {
            return new Blob([(opfsFiles.get(name) ?? new Uint8Array(0)).slice()]);
          },
          async createWritable(wOpts?: { keepExistingData?: boolean }) {
            if (!wOpts?.keepExistingData) {
              opfsFiles.set(name, new Uint8Array(0));
            }
            return {
              async write(chunk: { type: 'write'; position: number; data: Uint8Array }) {
                const current = opfsFiles.get(name) ?? new Uint8Array(0);
                const end = chunk.position + chunk.data.byteLength;
                const next = end > current.byteLength ? new Uint8Array(end) : current.slice();
                if (end > current.byteLength) next.set(current, 0);
                next.set(chunk.data, chunk.position);
                opfsFiles.set(name, next);
              },
              async close() {},
              async abort() {},
            };
          },
        };
      },
      async removeEntry(name: string) {
        opfsFiles.delete(name);
        removedOpfsFiles.push(name);
      },
    };

    Object.defineProperty(globalThis, 'navigator', {
      value: {
        storage: {
          async estimate() {
            return { quota: 512 * 1024 * 1024, usage: 0 };
          },
          async getDirectory() {
            return {
              async getDirectoryHandle() {
                return mockStagingDir;
              },
            };
          },
        },
      },
      configurable: true,
      writable: true,
    });

    try {
      const harness = createHarness();
      let fetchCalls = 0;

      // 1. First attempt with wrong passphrase downloads into OPFS and fails locally
      const wrongRes = await hookMod.executeEncryptedFileDecrypt(
        {
          cacheKey: 'single-use-tok-opfs',
          fallbackName: encryptedFile.name,
          fallbackTotalBytes: encryptedBytes.byteLength,
          passphrase: 'wrong-passphrase',
          cacheAbenc2Ciphertext: true,
          fetchCiphertext: async () => {
            fetchCalls++;
            return new Response(encryptedBytes, {
              status: 200,
              headers: { 'content-length': String(encryptedBytes.byteLength) },
            });
          },
        },
        harness.callbacks
      );

      assert.equal(wrongRes.status, 'error');
      assert.equal(fetchCalls, 1);
      assert.equal(harness.cache?.key, 'single-use-tok-opfs');
      assert.equal(harness.cache?.format, 'ABENC2');
      assert.ok(harness.cache?.opfsFileName, 'Expected ABENC2 ciphertext to be cached in OPFS');
      assert.equal(opfsFiles.size, 1, 'Temporary OPFS file must remain until retry succeeds');
      assert.equal(createdAnchors.length, 0);

      // 2. Retry with right passphrase reopens OPFS stream without calling fetchCiphertext again
      const okRes = await hookMod.executeEncryptedFileDecrypt(
        {
          cacheKey: 'single-use-tok-opfs',
          fallbackName: encryptedFile.name,
          fallbackTotalBytes: encryptedBytes.byteLength,
          passphrase: 'opfs-right-pass',
          cacheAbenc2Ciphertext: true,
          fetchCiphertext: async () => {
            fetchCalls++;
            throw new Error('fetchCiphertext must not be called on cached retry');
          },
        },
        harness.callbacks
      );

      assert.equal(okRes.status, 'success');
      if (okRes.status === 'success') {
        assert.equal(okRes.decrypted.name, 'single-use-secret.bin');
        assert.deepEqual(okRes.decrypted.bytes, payload);
      }
      assert.equal(fetchCalls, 1, 'Retry must reuse OPFS-cached ABENC2 ciphertext without re-fetching');
      assert.equal(harness.cache, null, 'Cache entry must be cleared immediately after success');
      assert.equal(opfsFiles.size, 0, 'Temporary OPFS file must be deleted immediately after success');
      assert.equal(removedOpfsFiles.length, 1);
      assert.equal(createdAnchors.length, 1);
      assert.equal(createdAnchors[0].download, 'single-use-secret.bin');
    } finally {
      if (originalNavigator) {
        Object.defineProperty(globalThis, 'navigator', originalNavigator);
      } else {
        delete (globalThis as any).navigator;
      }
    }
  });

  it('falls back to bounded in-memory cache when OPFS is unavailable and clears it after successful retry', async () => {
    const chunkSize = 4096;
    const payload = new Uint8Array(chunkSize * 2 + 55);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 11) & 0xff;
    const originalFile = new File([payload], 'private-mode.txt', { type: 'text/plain' });
    const encryptedFile = await e2eeMod.encryptFileAesGcm(originalFile, 'mem-right-pass', chunkSize);
    const encryptedBytes = new Uint8Array(await encryptedFile.arrayBuffer());

    const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    // Simulate private browsing where OPFS getDirectory rejects with SecurityError
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        storage: {
          async estimate() {
            return { quota: 512 * 1024 * 1024, usage: 0 };
          },
          async getDirectory() {
            const err = new Error('OPFS unavailable in private browsing');
            err.name = 'SecurityError';
            throw err;
          },
        },
      },
      configurable: true,
      writable: true,
    });

    try {
      const harness = createHarness();
      let fetchCalls = 0;

      const wrongRes = await hookMod.executeEncryptedFileDecrypt(
        {
          cacheKey: 'single-use-tok-mem',
          fallbackName: encryptedFile.name,
          fallbackTotalBytes: encryptedBytes.byteLength,
          passphrase: 'wrong-pass',
          cacheAbenc2Ciphertext: true,
          maxMemoryCacheBytes: encryptedBytes.byteLength + 1024,
          fetchCiphertext: async () => {
            fetchCalls++;
            return new Response(encryptedBytes, {
              status: 200,
              headers: { 'content-length': String(encryptedBytes.byteLength) },
            });
          },
        },
        harness.callbacks
      );

      assert.equal(wrongRes.status, 'error');
      assert.equal(fetchCalls, 1);
      assert.equal(harness.cache?.key, 'single-use-tok-mem');
      assert.equal(harness.cache?.format, 'ABENC2');
      assert.equal(harness.cache?.opfsFileName, undefined);
      assert.equal(harness.cache?.bytes.byteLength, encryptedBytes.byteLength);

      const okRes = await hookMod.executeEncryptedFileDecrypt(
        {
          cacheKey: 'single-use-tok-mem',
          fallbackName: encryptedFile.name,
          fallbackTotalBytes: encryptedBytes.byteLength,
          passphrase: 'mem-right-pass',
          cacheAbenc2Ciphertext: true,
          maxMemoryCacheBytes: encryptedBytes.byteLength + 1024,
          fetchCiphertext: async () => {
            fetchCalls++;
            throw new Error('fetchCiphertext must not be called on memory-cached retry');
          },
        },
        harness.callbacks
      );

      assert.equal(okRes.status, 'success');
      if (okRes.status === 'success') {
        assert.equal(okRes.decrypted.name, 'private-mode.txt');
        assert.deepEqual(okRes.decrypted.bytes, payload);
      }
      assert.equal(fetchCalls, 1);
      assert.equal(harness.cache, null, 'In-memory ABENC2 buffer must be cleared after success');
    } finally {
      if (originalNavigator) {
        Object.defineProperty(globalThis, 'navigator', originalNavigator);
      } else {
        delete (globalThis as any).navigator;
      }
    }
  });

  it('surfaces a storage warning and falls back to direct streaming when OPFS is unavailable and file exceeds memory cap', async () => {
    const chunkSize = 4096;
    const payload = new Uint8Array(chunkSize * 2 + 100);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 5) & 0xff;
    const originalFile = new File([payload], 'oversized.bin', { type: 'application/octet-stream' });
    const encryptedFile = await e2eeMod.encryptFileAesGcm(originalFile, 'direct-pass', chunkSize);
    const encryptedBytes = new Uint8Array(await encryptedFile.arrayBuffer());

    const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', {
      value: {},
      configurable: true,
      writable: true,
    });

    try {
      const harness = createHarness();
      const res = await hookMod.executeEncryptedFileDecrypt(
        {
          cacheKey: 'single-use-oversized',
          fallbackName: encryptedFile.name,
          fallbackTotalBytes: encryptedBytes.byteLength,
          passphrase: 'direct-pass',
          cacheAbenc2Ciphertext: true,
          maxMemoryCacheBytes: 1024, // smaller than encryptedBytes
          fetchCiphertext: async () =>
            new Response(encryptedBytes, {
              status: 200,
              headers: { 'content-length': String(encryptedBytes.byteLength) },
            }),
        },
        harness.callbacks
      );

      assert.equal(res.status, 'success');
      if (res.status === 'success') {
        assert.equal(res.decrypted.name, 'oversized.bin');
        assert.deepEqual(res.decrypted.bytes, payload);
      }
      assert.equal(harness.cache, null, 'Oversized file must not be retained in RAM');
      assert.ok(
        harness.storageWarningHistory.some((msg) => msg === hookMod.ABENC2_STORAGE_FALLBACK_WARNING),
        'Expected clear storage fallback warning notice'
      );
    } finally {
      if (originalNavigator) {
        Object.defineProperty(globalThis, 'navigator', originalNavigator);
      } else {
        delete (globalThis as any).navigator;
      }
    }
  });

  it('falls back to Service Worker streaming when showSaveFilePicker rejects with SecurityError or NotAllowedError', async () => {
    const chunkSize = 4096;
    const payload = new Uint8Array(chunkSize * 2 + 256);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 11) & 0xff;
    const originalFile = new File([payload], 'approved-share.bin', {
      type: 'application/octet-stream',
    });
    const encryptedFile = await e2eeMod.encryptFileAesGcm(originalFile, 'picker-sw-pass', chunkSize);
    const encryptedBytes = new Uint8Array(await encryptedFile.arrayBuffer());

    const originalWindow = (globalThis as any).window;
    const originalNavigator = (globalThis as any).navigator;
    const originalDoc = (globalThis as any).document;

    for (const errName of ['SecurityError', 'NotAllowedError'] as const) {
      let pickerCalls = 0;
      let swReceivedChunks: Uint8Array[] = [];
      let swEnded = false;
      let swErrorMessage: string | null = null;
      let swRegisteredMeta: any = null;

      (globalThis as any).window = {
        async showSaveFilePicker() {
          pickerCalls++;
          throw new DOMException('Must be handling a user gesture to show a file picker.', errName);
        },
      };
      (globalThis as any).document = {
        ...originalDoc,
        createElement(tag: string) {
          if (tag === 'iframe') {
            return {
              style: {},
              src: '',
              remove() {},
            };
          }
          return originalDoc.createElement(tag);
        },
        body: {
          appendChild(el: any) {
            return el;
          },
          removeChild(el: any) {
            return el;
          },
        },
      };
      Object.defineProperty(globalThis, 'navigator', {
        value: {
          userAgent:
            'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
          userActivation: { isActive: true },
          serviceWorker: {
            controller: {
              postMessage(data: any, transfer: any[]) {
                assert.equal(data.type, 'AIRBRIDGE_SW_DOWNLOAD_REGISTER');
                swRegisteredMeta = data;
                const swPort = transfer[0] as MessagePort;
                swPort.onmessage = (ev: MessageEvent) => {
                  const msg = ev.data;
                  if (msg.type === 'chunk') {
                    swReceivedChunks.push(new Uint8Array(msg.data));
                    swPort.postMessage({ type: 'pull' });
                  } else if (msg.type === 'end') {
                    swEnded = true;
                    swPort.postMessage({ type: 'done' });
                    swPort.close();
                  } else if (msg.type === 'error') {
                    swErrorMessage = msg.message;
                    swPort.close();
                  }
                };
                setTimeout(() => {
                  swPort.postMessage({ type: 'ready', id: data.id });
                  setTimeout(() => {
                    swPort.postMessage({ type: 'start', id: data.id });
                  }, 5);
                }, 5);
              },
            },
          },
        },
        configurable: true,
        writable: true,
      });

      try {
        const harness = createHarness();
        const res = await hookMod.executeEncryptedFileDecrypt(
          {
            cacheKey: `abenc2-picker-sw-${errName}`,
            fallbackName: encryptedFile.name,
            fallbackTotalBytes: encryptedBytes.byteLength,
            passphrase: 'picker-sw-pass',
            fetchCiphertext: async () =>
              new Response(encryptedBytes, {
                status: 200,
                headers: { 'content-length': String(encryptedBytes.byteLength) },
              }),
          },
          harness.callbacks
        );

        assert.equal(pickerCalls, 1, `Expected showSaveFilePicker to be attempted for ${errName}`);
        assert.equal(res.status, 'success', `Expected fallback success for ${errName}`);
        if (res.status === 'success') {
          assert.equal(res.deliveryMode, 'service_worker');
          assert.equal(res.totalBytes, payload.byteLength);
          assert.equal(res.decrypted.name, 'approved-share.bin');
        }
        assert.equal(swRegisteredMeta.filename, 'approved-share.bin');
        assert.equal(swEnded, true);
        assert.equal(swErrorMessage, null);
        assert.equal(createdAnchors.length, 0);

        const totalSw = swReceivedChunks.reduce((sum, c) => sum + c.byteLength, 0);
        const mergedSw = new Uint8Array(totalSw);
        let off = 0;
        for (const c of swReceivedChunks) {
          mergedSw.set(c, off);
          off += c.byteLength;
        }
        assert.deepEqual(mergedSw, payload);
      } finally {
        if (originalWindow === undefined) {
          delete (globalThis as any).window;
        } else {
          (globalThis as any).window = originalWindow;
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
        (globalThis as any).document = originalDoc;
      }
    }
  });

  it('falls back to Blob delivery when showSaveFilePicker rejects with a non-abort error and no Service Worker controller exists', async () => {
    const chunkSize = 4096;
    const payload = new Uint8Array(chunkSize + 300);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 5) & 0xff;
    const originalFile = new File([payload], 'vault-doc.pdf', { type: 'application/pdf' });
    const encryptedFile = await e2eeMod.encryptFileAesGcm(originalFile, 'picker-blob-pass', chunkSize);
    const encryptedBytes = new Uint8Array(await encryptedFile.arrayBuffer());

    const originalWindow = (globalThis as any).window;
    const originalNavigator = (globalThis as any).navigator;

    let pickerCalls = 0;
    (globalThis as any).window = {
      async showSaveFilePicker() {
        pickerCalls++;
        throw new DOMException('Transient activation required.', 'SecurityError');
      },
    };
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        userActivation: { isActive: true },
        serviceWorker: { controller: null },
      },
      configurable: true,
      writable: true,
    });

    try {
      const harness = createHarness();
      const res = await hookMod.executeEncryptedFileDecrypt(
        {
          cacheKey: 'abenc2-picker-blob-fallback',
          fallbackName: encryptedFile.name,
          fallbackTotalBytes: encryptedBytes.byteLength,
          passphrase: 'picker-blob-pass',
          fetchCiphertext: async () =>
            new Response(encryptedBytes, {
              status: 200,
              headers: { 'content-length': String(encryptedBytes.byteLength) },
            }),
        },
        harness.callbacks
      );

      assert.equal(pickerCalls, 1);
      assert.equal(res.status, 'success');
      if (res.status === 'success') {
        assert.equal(res.deliveryMode, 'blob');
        assert.equal(res.totalBytes, payload.byteLength);
        assert.equal(res.decrypted.name, 'vault-doc.pdf');
        assert.deepEqual(res.decrypted.bytes, payload);
      }
      assert.equal(createdAnchors.length, 1);
      assert.equal(createdAnchors[0].download, 'vault-doc.pdf');
      assert.equal(createdAnchors[0].clicked, true);

      // Tampered ciphertext must still abort Blob fallback cleanly without creating an anchor
      const tampered = encryptedBytes.slice();
      tampered[tampered.byteLength - 4] ^= 0xff;
      const failRes = await hookMod.executeEncryptedFileDecrypt(
        {
          cacheKey: 'abenc2-picker-blob-tamper',
          fallbackName: encryptedFile.name,
          fallbackTotalBytes: tampered.byteLength,
          passphrase: 'picker-blob-pass',
          fetchCiphertext: async () =>
            new Response(tampered, {
              status: 200,
              headers: { 'content-length': String(tampered.byteLength) },
            }),
        },
        harness.callbacks
      );

      assert.equal(failRes.status, 'error');
      assert.equal(createdAnchors.length, 1, 'Tampered Blob fallback must not trigger anchor download');
    } finally {
      if (originalWindow === undefined) {
        delete (globalThis as any).window;
      } else {
        (globalThis as any).window = originalWindow;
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
    }
  });

  it('cancels the decrypt stream and returns aborted on AbortError from showSaveFilePicker without fallback delivery', async () => {
    const chunkSize = 4096;
    const payload = new Uint8Array(chunkSize * 2 + 123);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 3) & 0xff;
    const originalFile = new File([payload], 'cancel-me.zip', { type: 'application/zip' });
    const encryptedFile = await e2eeMod.encryptFileAesGcm(originalFile, 'abort-pass', chunkSize);
    const encryptedBytes = new Uint8Array(await encryptedFile.arrayBuffer());

    const metaCipherLen = new DataView(encryptedBytes.buffer).getUint32(
      e2eeMod.ABENC2_HEADER_BYTES,
      false
    );
    const prefixLen = e2eeMod.ABENC2_HEADER_BYTES + 4 + metaCipherLen;

    let streamCancelled = false;
    let offset = 0;
    const cancellableStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset >= encryptedBytes.byteLength) {
          controller.close();
          return;
        }
        const nextEnd =
          offset === 0 ? prefixLen : Math.min(encryptedBytes.byteLength, offset + chunkSize);
        const slice = encryptedBytes.subarray(offset, nextEnd);
        offset = nextEnd;
        controller.enqueue(slice);
      },
      cancel() {
        streamCancelled = true;
      },
    });

    const originalWindow = (globalThis as any).window;
    const originalNavigator = (globalThis as any).navigator;
    let swPostMessageCalls = 0;

    (globalThis as any).window = {
      async showSaveFilePicker() {
        throw new DOMException('The user aborted a request.', 'AbortError');
      },
    };
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        userActivation: { isActive: true },
        serviceWorker: {
          controller: {
            postMessage() {
              swPostMessageCalls++;
            },
          },
        },
      },
      configurable: true,
      writable: true,
    });

    try {
      const harness = createHarness();
      const res = await hookMod.executeEncryptedFileDecrypt(
        {
          cacheKey: 'abenc2-picker-abort',
          fallbackName: encryptedFile.name,
          fallbackTotalBytes: encryptedBytes.byteLength,
          passphrase: 'abort-pass',
          fetchCiphertext: async () =>
            new Response(cancellableStream, {
              status: 200,
              headers: { 'content-length': String(encryptedBytes.byteLength) },
            }),
        },
        harness.callbacks
      );

      assert.equal(res.status, 'aborted');
      assert.equal(streamCancelled, true, 'Underlying decrypt stream must be cancelled on AbortError');
      assert.equal(swPostMessageCalls, 0, 'AbortError must not invoke Service Worker delivery');
      assert.equal(createdAnchors.length, 0, 'AbortError must not invoke Blob anchor delivery');
      assert.equal(harness.passphraseCleared, 0);
    } finally {
      if (originalWindow === undefined) {
        delete (globalThis as any).window;
      } else {
        (globalThis as any).window = originalWindow;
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
    }
  });

  it('skips showSaveFilePicker when navigator.userActivation.isActive is false and streams via fallback', async () => {
    const chunkSize = 4096;
    const payload = new Uint8Array(chunkSize + 200);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 17) & 0xff;
    const originalFile = new File([payload], 'async-approved.txt', { type: 'text/plain' });
    const encryptedFile = await e2eeMod.encryptFileAesGcm(originalFile, 'inactive-pass', chunkSize);
    const encryptedBytes = new Uint8Array(await encryptedFile.arrayBuffer());

    const originalWindow = (globalThis as any).window;
    const originalNavigator = (globalThis as any).navigator;
    const originalDoc = (globalThis as any).document;

    let pickerCalls = 0;
    const swReceivedChunks: Uint8Array[] = [];
    let swEnded = false;

    (globalThis as any).window = {
      async showSaveFilePicker() {
        pickerCalls++;
        throw new Error('showSaveFilePicker should not be called when userActivation is inactive');
      },
    };
    (globalThis as any).document = {
      ...originalDoc,
      createElement(tag: string) {
        if (tag === 'iframe') {
          return {
            style: {},
            src: '',
            remove() {},
          };
        }
        return originalDoc.createElement(tag);
      },
      body: {
        appendChild(el: any) {
          return el;
        },
        removeChild(el: any) {
          return el;
        },
      },
    };
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        userActivation: { isActive: false },
        serviceWorker: {
          controller: {
            postMessage(data: any, transfer: any[]) {
              const swPort = transfer[0] as MessagePort;
              swPort.onmessage = (ev: MessageEvent) => {
                const msg = ev.data;
                if (msg.type === 'chunk') {
                  swReceivedChunks.push(new Uint8Array(msg.data));
                  swPort.postMessage({ type: 'pull' });
                } else if (msg.type === 'end') {
                  swEnded = true;
                  swPort.postMessage({ type: 'done' });
                  swPort.close();
                }
              };
              setTimeout(() => {
                swPort.postMessage({ type: 'ready', id: data.id });
                setTimeout(() => {
                  swPort.postMessage({ type: 'start', id: data.id });
                }, 5);
              }, 5);
            },
          },
        },
      },
      configurable: true,
      writable: true,
    });

    try {
      const harness = createHarness();
      const res = await hookMod.executeEncryptedFileDecrypt(
        {
          cacheKey: 'abenc2-inactive-activation',
          fallbackName: encryptedFile.name,
          fallbackTotalBytes: encryptedBytes.byteLength,
          passphrase: 'inactive-pass',
          fetchCiphertext: async () =>
            new Response(encryptedBytes, {
              status: 200,
              headers: { 'content-length': String(encryptedBytes.byteLength) },
            }),
        },
        harness.callbacks
      );

      assert.equal(pickerCalls, 0, 'showSaveFilePicker must be skipped when userActivation.isActive is false');
      assert.equal(res.status, 'success');
      if (res.status === 'success') {
        assert.equal(res.deliveryMode, 'service_worker');
        assert.equal(res.totalBytes, payload.byteLength);
      }
      assert.equal(swEnded, true);
      const totalSw = swReceivedChunks.reduce((sum, c) => sum + c.byteLength, 0);
      const mergedSw = new Uint8Array(totalSw);
      let off = 0;
      for (const c of swReceivedChunks) {
        mergedSw.set(c, off);
        off += c.byteLength;
      }
      assert.deepEqual(mergedSw, payload);
    } finally {
      if (originalWindow === undefined) {
        delete (globalThis as any).window;
      } else {
        (globalThis as any).window = originalWindow;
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
      (globalThis as any).document = originalDoc;
    }
  });
});
