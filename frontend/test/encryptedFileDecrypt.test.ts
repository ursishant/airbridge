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
    let cache: { key: string; bytes: Uint8Array<ArrayBuffer> } | null = null;
    const isDecryptingHistory: boolean[] = [];
    const stageHistory: string[] = [];
    const progressHistory: Array<{ loaded: number; total: number; percent: number | null } | null> = [];
    const errorHistory: string[] = [];
    let passphraseCleared = 0;

    return {
      get cache() {
        return cache;
      },
      isDecryptingHistory,
      stageHistory,
      progressHistory,
      errorHistory,
      get passphraseCleared() {
        return passphraseCleared;
      },
      callbacks: {
        getCache: () => cache,
        setCache: (entry: { key: string; bytes: Uint8Array<ArrayBuffer> } | null) => {
          cache = entry;
        },
        setIsDecrypting: (val: boolean) => {
          isDecryptingHistory.push(val);
        },
        setDecryptStage: (stage: 'idle' | 'downloading' | 'streaming_decrypt' | 'decrypting') => {
          stageHistory.push(stage);
        },
        setDecryptProgress: (progress: { loaded: number; total: number; percent: number | null } | null) => {
          progressHistory.push(progress);
        },
        setDecryptError: (err: string) => {
          errorHistory.push(err);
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
      const largeSize = 64 * 1024 * 1024;
      const harness = createHarness();
      const okRes = await hookMod.executeEncryptedFileDecrypt(
        {
          cacheKey: 'abenc2-disk-ok',
          fallbackName: encryptedFile.name,
          fallbackTotalBytes: largeSize,
          passphrase: 'disk-pass',
          fetchCiphertext: async () =>
            new Response(encryptedBytes, {
              status: 200,
              headers: { 'content-length': String(largeSize) },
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
          fallbackTotalBytes: largeSize,
          passphrase: 'disk-pass',
          fetchCiphertext: async () =>
            new Response(tampered, {
              status: 200,
              headers: { 'content-length': String(largeSize) },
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

  it('preserves passphrase when clearPassphraseOnSuccess is false', async () => {
    const payload = new TextEncoder().encode('Bundle item 1 plaintext');
    const originalFile = new File([payload], 'Q4_Financials.pdf', { type: 'application/pdf' });
    const encryptedFile = await e2eeMod.encryptFileAesGcm(originalFile, 'bundle-pass', 4096);
    const encryptedBytes = new Uint8Array(await encryptedFile.arrayBuffer());

    const harness = createHarness();
    const res = await hookMod.executeEncryptedFileDecrypt(
      {
        cacheKey: 'tok-bundle:item:0',
        fallbackName: 'Q4_Financials.pdf.abenc',
        fallbackTotalBytes: encryptedBytes.byteLength,
        passphrase: 'bundle-pass',
        clearPassphraseOnSuccess: false,
        fetchCiphertext: async () =>
          new Response(encryptedBytes, {
            status: 200,
            headers: { 'content-length': String(encryptedBytes.byteLength) },
          }),
      },
      harness.callbacks
    );

    assert.equal(res.status, 'success');
    assert.equal(harness.passphraseCleared, 0, 'Bundle item decrypt must keep session passphrase for subsequent items');
    assert.equal(createdAnchors.length, 1);
    assert.equal(createdAnchors[0].download, 'Q4_Financials.pdf');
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
        const largeSize = 64 * 1024 * 1024;
        const harness = createHarness();
        const res = await hookMod.executeEncryptedFileDecrypt(
          {
            cacheKey: `abenc2-picker-sw-${errName}`,
            fallbackName: encryptedFile.name,
            fallbackTotalBytes: largeSize,
            passphrase: 'picker-sw-pass',
            fetchCiphertext: async () =>
              new Response(encryptedBytes, {
                status: 200,
                headers: { 'content-length': String(largeSize) },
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
      const largeSize = 64 * 1024 * 1024;
      const harness = createHarness();
      const res = await hookMod.executeEncryptedFileDecrypt(
        {
          cacheKey: 'abenc2-picker-blob-fallback',
          fallbackName: encryptedFile.name,
          fallbackTotalBytes: largeSize,
          passphrase: 'picker-blob-pass',
          fetchCiphertext: async () =>
            new Response(encryptedBytes, {
              status: 200,
              headers: { 'content-length': String(largeSize) },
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
      const largeSize = 64 * 1024 * 1024;
      const harness = createHarness();
      const res = await hookMod.executeEncryptedFileDecrypt(
        {
          cacheKey: 'abenc2-picker-abort',
          fallbackName: encryptedFile.name,
          fallbackTotalBytes: largeSize,
          passphrase: 'abort-pass',
          fetchCiphertext: async () =>
            new Response(cancellableStream, {
              status: 200,
              headers: { 'content-length': String(largeSize) },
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

  it('transitions through streaming_decrypt with live progress updates during ABENC2 streaming', async () => {
    const chunkSize = 4096;
    const payload = new Uint8Array(chunkSize * 3 + 123);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 5) & 0xff;
    const originalFile = new File([payload], 'live-progress.bin', { type: 'application/octet-stream' });
    const encryptedFile = await e2eeMod.encryptFileAesGcm(originalFile, 'live-pass', chunkSize);
    const encryptedBytes = new Uint8Array(await encryptedFile.arrayBuffer());

    let offset = 0;
    const slowStream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (offset >= encryptedBytes.byteLength) {
          controller.close();
          return;
        }
        // Space chunks slightly so progress throttling emits intermediate live updates
        if (offset > 0) {
          await new Promise((resolve) => setTimeout(resolve, 110));
        }
        const nextEnd = Math.min(encryptedBytes.byteLength, offset + 4096);
        controller.enqueue(encryptedBytes.subarray(offset, nextEnd));
        offset = nextEnd;
      },
    });

    const harness = createHarness();
    const res = await hookMod.executeEncryptedFileDecrypt(
      {
        cacheKey: 'abenc2-live-progress',
        fallbackName: encryptedFile.name,
        fallbackTotalBytes: encryptedBytes.byteLength,
        passphrase: 'live-pass',
        fetchCiphertext: async () =>
          new Response(slowStream, {
            status: 200,
            headers: { 'content-length': String(encryptedBytes.byteLength) },
          }),
      },
      harness.callbacks
    );

    assert.equal(res.status, 'success');
    assert.deepEqual(harness.stageHistory, ['downloading', 'streaming_decrypt', 'idle']);
    const nonNullProgress = harness.progressHistory.filter(
      (p): p is { loaded: number; total: number; percent: number | null } => Boolean(p)
    );
    assert.ok(nonNullProgress.length >= 3, `Expected multiple live progress updates, got ${nonNullProgress.length}`);
    const intermediate = nonNullProgress.find((p) => p.percent !== null && p.percent > 0 && p.percent < 100);
    assert.ok(intermediate, 'Expected at least one intermediate percentage between 0 and 100');
    assert.equal(nonNullProgress[nonNullProgress.length - 1].percent, 100);
  });

  it('forwards AbortSignal to fetchCiphertext and aborts cleanly without error', async () => {
    const controller = new AbortController();
    const harness = createHarness();
    let receivedSignal: AbortSignal | undefined;

    const res = await hookMod.executeEncryptedFileDecrypt(
      {
        cacheKey: 'abort-during-fetch',
        fallbackName: 'big.zip.abenc',
        fallbackTotalBytes: 10000,
        passphrase: 'secret',
        signal: controller.signal,
        fetchCiphertext: async (signal) => {
          receivedSignal = signal;
          return new Promise((_resolve, reject) => {
            signal?.addEventListener(
              'abort',
              () => {
                reject(new DOMException('The operation was aborted.', 'AbortError'));
              },
              { once: true }
            );
            controller.abort();
          });
        },
      },
      harness.callbacks
    );

    assert.equal(receivedSignal, controller.signal);
    assert.equal(res.status, 'aborted');
    assert.deepEqual(harness.errorHistory, ['']);
    assert.deepEqual(harness.isDecryptingHistory, [true, false]);
    assert.deepEqual(harness.stageHistory, ['downloading', 'idle']);
    assert.equal(createdAnchors.length, 0);
  });

  it('aborts cleanly during direct_disk ABENC2 delivery, aborting writable and cancelling stream', async () => {
    const chunkSize = 4096;
    const payload = new Uint8Array(chunkSize * 4 + 200);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 11) & 0xff;
    const originalFile = new File([payload], 'disk-cancel.bin', { type: 'application/octet-stream' });
    const encryptedFile = await e2eeMod.encryptFileAesGcm(originalFile, 'disk-cancel-pass', chunkSize);
    const encryptedBytes = new Uint8Array(await encryptedFile.arrayBuffer());

    const originalWindow = (globalThis as any).window;
    const controller = new AbortController();
    let closed = false;
    let aborted = false;
    let writes = 0;
    let streamCancelled = false;

    let offset = 0;
    const cancellableStream = new ReadableStream<Uint8Array>({
      pull(ctrl) {
        if (offset >= encryptedBytes.byteLength) {
          ctrl.close();
          return;
        }
        const nextEnd = Math.min(encryptedBytes.byteLength, offset + 4096);
        ctrl.enqueue(encryptedBytes.subarray(offset, nextEnd));
        offset = nextEnd;
      },
      cancel() {
        streamCancelled = true;
      },
    });

    (globalThis as any).window = {
      async showSaveFilePicker() {
        return {
          async createWritable() {
            return {
              async write() {
                writes++;
                if (writes === 1) {
                  controller.abort();
                }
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
      const largeSize = 64 * 1024 * 1024;
      const harness = createHarness();
      const res = await hookMod.executeEncryptedFileDecrypt(
        {
          cacheKey: 'abenc2-disk-abort',
          fallbackName: encryptedFile.name,
          fallbackTotalBytes: largeSize,
          passphrase: 'disk-cancel-pass',
          signal: controller.signal,
          fetchCiphertext: async () =>
            new Response(cancellableStream, {
              status: 200,
              headers: { 'content-length': String(largeSize) },
            }),
        },
        harness.callbacks
      );

      assert.equal(res.status, 'aborted');
      assert.equal(closed, false, 'Aborted direct_disk delivery must never close writable');
      assert.equal(aborted, true, 'Aborted direct_disk delivery must call writable.abort()');
      assert.equal(streamCancelled, true, 'Aborted direct_disk delivery must cancel underlying ciphertext stream');
      assert.deepEqual(harness.errorHistory, ['']);
      assert.deepEqual(harness.isDecryptingHistory, [true, false]);
      assert.deepEqual(harness.stageHistory, ['downloading', 'streaming_decrypt', 'idle']);
    } finally {
      if (originalWindow === undefined) {
        delete (globalThis as any).window;
      } else {
        (globalThis as any).window = originalWindow;
      }
    }
  });

  it('aborts cleanly during service_worker ABENC2 delivery and forwards AbortSignal', async () => {
    const chunkSize = 4096;
    const payload = new Uint8Array(chunkSize * 4 + 200);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 3) & 0xff;
    const originalFile = new File([payload], 'sw-cancel.bin', { type: 'application/octet-stream' });
    const encryptedFile = await e2eeMod.encryptFileAesGcm(originalFile, 'sw-cancel-pass', chunkSize);
    const encryptedBytes = new Uint8Array(await encryptedFile.arrayBuffer());

    const originalWindow = (globalThis as any).window;
    const originalNavigator = (globalThis as any).navigator;
    const originalDoc = (globalThis as any).document;
    const controller = new AbortController();

    let swEnded = false;
    let chunksReceived = 0;
    let streamCancelled = false;

    let offset = 0;
    const cancellableStream = new ReadableStream<Uint8Array>({
      pull(ctrl) {
        if (offset >= encryptedBytes.byteLength) {
          ctrl.close();
          return;
        }
        const nextEnd = Math.min(encryptedBytes.byteLength, offset + 4096);
        ctrl.enqueue(encryptedBytes.subarray(offset, nextEnd));
        offset = nextEnd;
      },
      cancel() {
        streamCancelled = true;
      },
    });

    (globalThis as any).window = {};
    (globalThis as any).document = {
      ...originalDoc,
      createElement(tag: string) {
        if (tag === 'iframe') {
          return { style: {}, src: '', remove() {} };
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
              const swPort = transfer[0] as MessagePort;
              swPort.onmessage = (ev: MessageEvent) => {
                const msg = ev.data;
                if (msg.type === 'chunk') {
                  chunksReceived++;
                  if (chunksReceived === 1) {
                    controller.abort();
                  } else {
                    swPort.postMessage({ type: 'pull' });
                  }
                } else if (msg.type === 'end') {
                  swEnded = true;
                  swPort.postMessage({ type: 'done' });
                  swPort.close();
                } else if (msg.type === 'error') {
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
          cacheKey: 'abenc2-sw-abort',
          fallbackName: encryptedFile.name,
          fallbackTotalBytes: encryptedBytes.byteLength,
          passphrase: 'sw-cancel-pass',
          signal: controller.signal,
          fetchCiphertext: async () =>
            new Response(cancellableStream, {
              status: 200,
              headers: { 'content-length': String(encryptedBytes.byteLength) },
            }),
        },
        harness.callbacks
      );

      assert.equal(res.status, 'aborted');
      assert.equal(swEnded, false, 'Aborted SW delivery must never send end');
      assert.equal(streamCancelled, true, 'Aborted SW delivery must cancel underlying ciphertext stream');
      assert.deepEqual(harness.errorHistory, ['']);
      assert.deepEqual(harness.isDecryptingHistory, [true, false]);
      assert.deepEqual(harness.stageHistory, ['downloading', 'streaming_decrypt', 'idle']);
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

  it('aborts cleanly during blob fallback ABENC2 delivery without creating an anchor download', async () => {
    const chunkSize = 4096;
    const payload = new Uint8Array(chunkSize * 4 + 200);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 17) & 0xff;
    const originalFile = new File([payload], 'blob-cancel.bin', { type: 'application/octet-stream' });
    const encryptedFile = await e2eeMod.encryptFileAesGcm(originalFile, 'blob-cancel-pass', chunkSize);
    const encryptedBytes = new Uint8Array(await encryptedFile.arrayBuffer());

    const controller = new AbortController();
    let streamCancelled = false;
    let pulls = 0;
    let offset = 0;

    const cancellableStream = new ReadableStream<Uint8Array>({
      pull(ctrl) {
        pulls++;
        if (pulls === 3) {
          controller.abort();
          return;
        }
        if (offset >= encryptedBytes.byteLength) {
          ctrl.close();
          return;
        }
        const nextEnd = Math.min(encryptedBytes.byteLength, offset + 4096);
        ctrl.enqueue(encryptedBytes.subarray(offset, nextEnd));
        offset = nextEnd;
      },
      cancel() {
        streamCancelled = true;
      },
    });

    const harness = createHarness();
    const res = await hookMod.executeEncryptedFileDecrypt(
      {
        cacheKey: 'abenc2-blob-abort',
        fallbackName: encryptedFile.name,
        fallbackTotalBytes: encryptedBytes.byteLength,
        passphrase: 'blob-cancel-pass',
        signal: controller.signal,
        fetchCiphertext: async () =>
          new Response(cancellableStream, {
            status: 200,
            headers: { 'content-length': String(encryptedBytes.byteLength) },
          }),
      },
      harness.callbacks
    );

    assert.equal(res.status, 'aborted');
    assert.equal(streamCancelled, true, 'Aborted blob delivery must cancel underlying ciphertext stream');
    assert.equal(createdAnchors.length, 0, 'Aborted blob delivery must not trigger anchor download');
    assert.deepEqual(harness.errorHistory, ['']);
    assert.deepEqual(harness.isDecryptingHistory, [true, false]);
    assert.deepEqual(harness.stageHistory, ['downloading', 'streaming_decrypt', 'idle']);
  });

  it('streams ABENC2 plaintext directly to a pre-acquired fileHandle without re-invoking showSaveFilePicker and aborts on tampering', async () => {
    const chunkSize = 4096;
    const payload = new Uint8Array(chunkSize * 2 + 333);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 19) & 0xff;
    const originalFile = new File([payload], 'backup.tar.gz', { type: 'application/gzip' });
    const encryptedFile = await e2eeMod.encryptFileAesGcm(originalFile, 'pre-handle-pass', chunkSize);
    const encryptedBytes = new Uint8Array(await encryptedFile.arrayBuffer());

    const originalWindow = (globalThis as any).window;
    let pickerCalls = 0;
    (globalThis as any).window = {
      async showSaveFilePicker() {
        pickerCalls++;
        throw new Error('showSaveFilePicker must not be called when fileHandle is pre-acquired');
      },
    };

    const writtenChunks: Uint8Array[] = [];
    let createWritableCalls = 0;
    let closed = false;
    let aborted = false;

    const mockHandle = {
      async createWritable() {
        createWritableCalls++;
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
    } as unknown as FileSystemFileHandle;

    try {
      const harness = createHarness();
      const okRes = await hookMod.executeEncryptedFileDecrypt(
        {
          cacheKey: 'abenc2-pre-handle-ok',
          fallbackName: encryptedFile.name,
          fallbackTotalBytes: encryptedBytes.byteLength,
          passphrase: 'pre-handle-pass',
          fileHandle: mockHandle,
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
        assert.equal(okRes.decrypted.bytes.byteLength, 0);
        assert.equal(okRes.blobUrl, '');
      }
      assert.equal(pickerCalls, 0);
      assert.equal(createWritableCalls, 1);
      assert.equal(closed, true);
      assert.equal(aborted, false);
      assert.equal(createdAnchors.length, 0);

      const merged = new Uint8Array(writtenChunks.reduce((sum, c) => sum + c.byteLength, 0));
      let off = 0;
      for (const c of writtenChunks) {
        merged.set(c, off);
        off += c.byteLength;
      }
      assert.deepEqual(merged, payload);

      // Tampered mid-stream chunk must abort the writable stream and never close it
      writtenChunks.length = 0;
      closed = false;
      aborted = false;
      const tampered = encryptedBytes.slice();
      tampered[tampered.byteLength - 4] ^= 0xff;

      const failRes = await hookMod.executeEncryptedFileDecrypt(
        {
          cacheKey: 'abenc2-pre-handle-tamper',
          fallbackName: encryptedFile.name,
          fallbackTotalBytes: tampered.byteLength,
          passphrase: 'pre-handle-pass',
          fileHandle: mockHandle,
          fetchCiphertext: async () =>
            new Response(tampered, {
              status: 200,
              headers: { 'content-length': String(tampered.byteLength) },
            }),
        },
        harness.callbacks
      );

      assert.equal(failRes.status, 'error');
      assert.equal(closed, false);
      assert.equal(aborted, true);
    } finally {
      if (originalWindow === undefined) {
        delete (globalThis as any).window;
      } else {
        (globalThis as any).window = originalWindow;
      }
    }
  });

  it('does not call createWritable on a pre-acquired fileHandle when ABENC2 passphrase is wrong', async () => {
    const chunkSize = 4096;
    const payload = new Uint8Array(chunkSize + 128);
    for (let i = 0; i < payload.length; i++) payload[i] = i & 0xff;
    const originalFile = new File([payload], 'secret-doc.pdf', { type: 'application/pdf' });
    const encryptedFile = await e2eeMod.encryptFileAesGcm(originalFile, 'right-pass', chunkSize);
    const encryptedBytes = new Uint8Array(await encryptedFile.arrayBuffer());

    let createWritableCalls = 0;
    const mockHandle = {
      async createWritable() {
        createWritableCalls++;
        throw new Error('createWritable must not be called when passphrase fails');
      },
    } as unknown as FileSystemFileHandle;

    const harness = createHarness();
    const res = await hookMod.executeEncryptedFileDecrypt(
      {
        cacheKey: 'abenc2-wrong-pass-pre-handle',
        fallbackName: encryptedFile.name,
        fallbackTotalBytes: encryptedBytes.byteLength,
        passphrase: 'wrong-pass',
        fileHandle: mockHandle,
        fetchCiphertext: async () =>
          new Response(encryptedBytes, {
            status: 200,
            headers: { 'content-length': String(encryptedBytes.byteLength) },
          }),
      },
      harness.callbacks
    );

    assert.equal(res.status, 'error');
    assert.equal(createWritableCalls, 0, 'createWritable must not be called before Frame 0 auth succeeds');
    assert.equal(harness.passphraseCleared, 0);
    assert.equal(createdAnchors.length, 0);
  });

  it('acquireSaveFileHandle distinguishes acquired, aborted, fallback, and unavailable outcomes', async () => {
    const originalWindow = (globalThis as any).window;
    try {
      // 1. Unavailable
      (globalThis as any).window = {};
      assert.deepEqual(await hookMod.acquireSaveFileHandle('report.pdf'), {
        status: 'unavailable',
        handle: null,
      });

      // 2. Acquired
      const fakeHandle = { kind: 'file' } as unknown as FileSystemFileHandle;
      let capturedName = '';
      (globalThis as any).window = {
        async showSaveFilePicker(opts?: { suggestedName?: string }) {
          capturedName = opts?.suggestedName || '';
          return fakeHandle;
        },
      };
      const acquired = await hookMod.acquireSaveFileHandle('report.pdf');
      assert.equal(acquired.status, 'acquired');
      assert.equal(acquired.handle, fakeHandle);
      assert.equal(capturedName, 'report.pdf');

      // 3. Aborted by user
      (globalThis as any).window = {
        async showSaveFilePicker() {
          const err = new Error('The user aborted a request.');
          err.name = 'AbortError';
          throw err;
        },
      };
      assert.deepEqual(await hookMod.acquireSaveFileHandle('report.pdf'), {
        status: 'aborted',
        handle: null,
      });

      // 4. Non-abort error -> fallback
      (globalThis as any).window = {
        async showSaveFilePicker() {
          const err = new Error('Not allowed');
          err.name = 'NotAllowedError';
          throw err;
        },
      };
      assert.deepEqual(await hookMod.acquireSaveFileHandle('report.pdf'), {
        status: 'fallback',
        handle: null,
      });
    } finally {
      if (originalWindow === undefined) {
        delete (globalThis as any).window;
      } else {
        (globalThis as any).window = originalWindow;
      }
    }
  });

  it('writes legacy ABENC1 payload to a pre-acquired fileHandle only after passphrase succeeds', async () => {
    const plaintext = new TextEncoder().encode('Legacy ABENC1 direct disk payload');
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const header = new Uint8Array(34);
    header.set(new TextEncoder().encode('ABENC1'), 0);
    header.set(salt, 6);
    header.set(iv, 22);
    const metaBytes = new TextEncoder().encode(JSON.stringify({ name: 'legacy.txt', mimeType: 'text/plain' }));
    const frame = new Uint8Array(4 + metaBytes.length + plaintext.length);
    new DataView(frame.buffer).setUint32(0, metaBytes.length, false);
    frame.set(metaBytes, 4);
    frame.set(plaintext, 4 + metaBytes.length);
    const baseKey = await crypto.subtle.importKey('raw', new TextEncoder().encode('v1-pass'), 'PBKDF2', false, ['deriveKey']);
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

    const writtenChunks: Uint8Array[] = [];
    let createWritableCalls = 0;
    let closed = false;
    const mockHandle = {
      async createWritable() {
        createWritableCalls++;
        return {
          async write(chunk: Uint8Array) {
            writtenChunks.push(chunk.slice());
          },
          async close() {
            closed = true;
          },
          async abort() {},
        };
      },
    } as unknown as FileSystemFileHandle;

    const harness = createHarness();
    // Wrong passphrase must fail before createWritable()
    const badRes = await hookMod.executeEncryptedFileDecrypt(
      {
        cacheKey: 'abenc1-pre-handle',
        fallbackName: 'legacy.txt.abenc',
        fallbackTotalBytes: encryptedBytes.byteLength,
        passphrase: 'wrong',
        fileHandle: mockHandle,
        fetchCiphertext: async () => new Response(encryptedBytes),
      },
      harness.callbacks
    );
    assert.equal(badRes.status, 'error');
    assert.equal(createWritableCalls, 0);

    // Correct passphrase reuses cached ABENC1 ciphertext and writes to pre-acquired handle
    const okRes = await hookMod.executeEncryptedFileDecrypt(
      {
        cacheKey: 'abenc1-pre-handle',
        fallbackName: 'legacy.txt.abenc',
        fallbackTotalBytes: encryptedBytes.byteLength,
        passphrase: 'v1-pass',
        fileHandle: mockHandle,
        fetchCiphertext: async () => new Response(encryptedBytes),
      },
      harness.callbacks
    );
    assert.equal(okRes.status, 'success');
    if (okRes.status === 'success') {
      assert.equal(okRes.deliveryMode, 'direct_disk');
      assert.equal(okRes.totalBytes, plaintext.byteLength);
    }
    assert.equal(createWritableCalls, 1);
    assert.equal(closed, true);
    assert.equal(writtenChunks.length, 1);
    assert.deepEqual(writtenChunks[0], plaintext);
    assert.equal(createdAnchors.length, 0);
  });

  it('runs fetchCiphertext and passphrase verification before showSaveFilePicker and never invokes picker on wrong passphrase or HTTP error', async () => {
    const events: string[] = [];
    const mockHandle = {
      async createWritable() {
        return {
          async write() {},
          async close() {},
          async abort() {},
        };
      },
    } as unknown as FileSystemFileHandle;

    let pickerCalls = 0;
    let suggestedNameSeen = '';
    const originalWindow = (globalThis as any).window;
    const originalNavigator = (globalThis as any).navigator;
    (globalThis as any).window = {
      ...(originalWindow || {}),
      showSaveFilePicker: async (opts?: { suggestedName?: string }) => {
        pickerCalls++;
        suggestedNameSeen = opts?.suggestedName ?? '';
        events.push('picker');
        return mockHandle;
      },
    };
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        userActivation: { isActive: true },
      },
      configurable: true,
      writable: true,
    });

    const originalFile = new File([new TextEncoder().encode('hello verified')], 'verified-report.pdf', {
      type: 'application/pdf',
    });
    const encryptedFile = await e2eeMod.encryptFileAesGcm(originalFile, 'secret', 4096);
    const encryptedBytes = new Uint8Array(await encryptedFile.arrayBuffer());
    const largeSize = 64 * 1024 * 1024;

    try {
      const harness = createHarness();

      // 1. Wrong passphrase must NEVER invoke showSaveFilePicker
      const wrongPass = await hookMod.executeEncryptedFileDecrypt(
        {
          cacheKey: 'verify-order-wrong-pass',
          fallbackName: 'outer-name.pdf.abenc',
          fallbackTotalBytes: largeSize,
          passphrase: 'wrong-secret',
          fetchCiphertext: async () => {
            events.push('fetch');
            return new Response(encryptedBytes, {
              status: 200,
              headers: { 'content-length': String(largeSize) },
            });
          },
        },
        harness.callbacks
      );

      assert.equal(wrongPass.status, 'error');
      assert.equal(pickerCalls, 0, 'Wrong passphrase must never open showSaveFilePicker');
      assert.deepEqual(events, ['fetch']);

      // 2. HTTP error during fetchCiphertext must NEVER invoke showSaveFilePicker
      events.length = 0;
      const httpErr = await hookMod.executeEncryptedFileDecrypt(
        {
          cacheKey: 'verify-order-http-err',
          fallbackName: 'outer-name.pdf.abenc',
          fallbackTotalBytes: largeSize,
          passphrase: 'secret',
          fetchCiphertext: async () => {
            events.push('fetch');
            throw new Error('Failed to fetch encrypted file (404)');
          },
        },
        harness.callbacks
      );
      assert.equal(httpErr.status, 'error');
      assert.equal(pickerCalls, 0, 'HTTP fetch error must never open showSaveFilePicker');
      assert.deepEqual(events, ['fetch']);

      // 3. Correct passphrase on >= 64 MB file runs fetch & Frame 0 auth BEFORE showSaveFilePicker
      //    and passes the authenticated decrypted filename (not fallbackName) to the picker.
      events.length = 0;
      const ok = await hookMod.executeEncryptedFileDecrypt(
        {
          cacheKey: 'verify-order-ok',
          fallbackName: 'outer-name.pdf.abenc',
          fallbackTotalBytes: largeSize,
          passphrase: 'secret',
          fetchCiphertext: async () => {
            events.push('fetch');
            return new Response(encryptedBytes, {
              status: 200,
              headers: { 'content-length': String(largeSize) },
            });
          },
        },
        harness.callbacks
      );

      assert.equal(ok.status, 'success');
      if (ok.status === 'success') {
        assert.equal(ok.deliveryMode, 'direct_disk');
      }
      assert.equal(suggestedNameSeen, 'verified-report.pdf');
      assert.deepEqual(events, ['fetch', 'picker']);
    } finally {
      (globalThis as any).window = originalWindow;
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

  it('skips showSaveFilePicker for files below 64 MB and downloads via Blob without OS save dialog', async () => {
    let pickerCalls = 0;
    const originalWindow = (globalThis as any).window;
    const originalNavigator = (globalThis as any).navigator;
    (globalThis as any).window = {
      ...(originalWindow || {}),
      showSaveFilePicker: async () => {
        pickerCalls++;
        throw new Error('showSaveFilePicker must not be called for files smaller than 64 MB');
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

    const payload = new TextEncoder().encode('small encrypted file content');
    const originalFile = new File([payload], 'notes.txt', { type: 'text/plain' });
    const encryptedFile = await e2eeMod.encryptFileAesGcm(originalFile, 'small-pass', 4096);
    const encryptedBytes = new Uint8Array(await encryptedFile.arrayBuffer());

    try {
      const harness = createHarness();
      const res = await hookMod.executeEncryptedFileDecrypt(
        {
          cacheKey: 'small-file-no-picker',
          fallbackName: encryptedFile.name,
          fallbackTotalBytes: encryptedBytes.byteLength,
          passphrase: 'small-pass',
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
        assert.equal(res.deliveryMode, 'blob');
        assert.equal(res.decrypted.name, 'notes.txt');
        assert.deepEqual(res.decrypted.bytes, payload);
      }
      assert.equal(pickerCalls, 0, 'Files smaller than 64 MB must not open showSaveFilePicker');
      assert.equal(createdAnchors.length, 1);
      assert.equal(createdAnchors[0].download, 'notes.txt');
    } finally {
      (globalThis as any).window = originalWindow;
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

  it('holds verified ABENC2 stream when >= 64 MB and userActivation expired, then saves or cleans up via executePendingDecryptedSave', async () => {
    const chunkSize = 4096;
    const payload = new Uint8Array(chunkSize * 6 + 123);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 23) & 0xff;
    const originalFile = new File([payload], 'archive-large.tar', { type: 'application/x-tar' });
    const encryptedFile = await e2eeMod.encryptFileAesGcm(originalFile, 'pending-pass', chunkSize);
    const encryptedBytes = new Uint8Array(await encryptedFile.arrayBuffer());
    const largeSize = 64 * 1024 * 1024;

    const originalWindow = (globalThis as any).window;
    const originalNavigator = (globalThis as any).navigator;

    let pickerCalls = 0;
    let suggestedName = '';
    let pickerMode: 'ok' | 'abort' | 'write_error' = 'ok';
    const writtenChunks: Uint8Array[] = [];
    let writableClosed = false;
    let writableAborted = false;

    (globalThis as any).window = {
      async showSaveFilePicker(opts?: { suggestedName?: string }) {
        pickerCalls++;
        suggestedName = opts?.suggestedName ?? '';
        if (pickerMode === 'abort') {
          const err = new Error('User cancelled');
          err.name = 'AbortError';
          throw err;
        }
        return {
          async createWritable() {
            return {
              async write(chunk: Uint8Array) {
                if (pickerMode === 'write_error') {
                  throw new Error('Disk full');
                }
                writtenChunks.push(chunk.slice());
              },
              async close() {
                writableClosed = true;
              },
              async abort() {
                writableAborted = true;
              },
            };
          },
        };
      },
    };
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        userActivation: { isActive: false },
      },
      configurable: true,
      writable: true,
    });

    try {
      // 1. Activation expired -> holds stream in awaiting_save without calling picker or re-fetching
      let fetchCalls = 0;
      let heldSession: import('../src/hooks/useEncryptedFileDecrypt.ts').PendingDecryptedSaveSession | null = null;
      const harness = createHarness();
      const firstRes = await hookMod.executeEncryptedFileDecrypt(
        {
          cacheKey: 'pending-save-ok',
          fallbackName: 'outer.tar.abenc',
          fallbackTotalBytes: largeSize,
          passphrase: 'pending-pass',
          fetchCiphertext: async () => {
            fetchCalls++;
            return new Response(encryptedBytes, {
              status: 200,
              headers: { 'content-length': String(largeSize) },
            });
          },
        },
        {
          ...harness.callbacks,
          setPendingSave: (session) => {
            heldSession = session;
          },
        }
      );

      assert.equal(firstRes.status, 'awaiting_save');
      if (firstRes.status === 'awaiting_save') {
        assert.equal(firstRes.name, 'archive-large.tar');
      }
      assert.equal(pickerCalls, 0);
      assert.equal(fetchCalls, 1);
      assert.ok(heldSession, 'Expected pending save session to be held');

      // Clicking "Save decrypted file" opens picker with verified name and streams without re-fetching
      const saveRes = await hookMod.executePendingDecryptedSave(heldSession!, harness.callbacks);
      assert.equal(saveRes.status, 'success');
      if (saveRes.status === 'success') {
        assert.equal(saveRes.deliveryMode, 'direct_disk');
        assert.equal(saveRes.totalBytes, payload.byteLength);
      }
      assert.equal(fetchCalls, 1, 'Must not issue duplicate GET request');
      assert.equal(pickerCalls, 1);
      assert.equal(suggestedName, 'archive-large.tar');
      assert.equal(writableClosed, true);
      assert.equal(writableAborted, false);
      const merged = new Uint8Array(writtenChunks.reduce((sum, c) => sum + c.byteLength, 0));
      let off = 0;
      for (const c of writtenChunks) {
        merged.set(c, off);
        off += c.byteLength;
      }
      assert.deepEqual(merged, payload);

      // 2. Cancelling post-verification save dialog cancels the held ABENC2 stream cleanly
      let streamCancelled = false;
      let offset = 0;
      const makeStream = () => {
        streamCancelled = false;
        offset = 0;
        return new ReadableStream<Uint8Array>({
          pull(ctrl) {
            if (offset >= encryptedBytes.byteLength) {
              ctrl.close();
              return;
            }
            const nextEnd = Math.min(encryptedBytes.byteLength, offset + chunkSize);
            ctrl.enqueue(encryptedBytes.subarray(offset, nextEnd));
            offset = nextEnd;
          },
          cancel() {
            streamCancelled = true;
          },
        });
      };

      heldSession = null;
      await hookMod.executeEncryptedFileDecrypt(
        {
          cacheKey: 'pending-save-cancel',
          fallbackName: 'outer.tar.abenc',
          fallbackTotalBytes: largeSize,
          passphrase: 'pending-pass',
          fetchCiphertext: async () =>
            new Response(makeStream(), {
              status: 200,
              headers: { 'content-length': String(largeSize) },
            }),
        },
        {
          ...harness.callbacks,
          setPendingSave: (session) => {
            heldSession = session;
          },
        }
      );
      pickerMode = 'abort';
      const abortRes = await hookMod.executePendingDecryptedSave(heldSession!, harness.callbacks);
      assert.equal(abortRes.status, 'aborted');
      assert.equal(streamCancelled, true, 'Cancelling post-verification picker must cancel held stream');

      // 3. Stream write error after createWritable() calls writable.abort() and cancels held stream
      heldSession = null;
      writableClosed = false;
      writableAborted = false;
      await hookMod.executeEncryptedFileDecrypt(
        {
          cacheKey: 'pending-save-write-err',
          fallbackName: 'outer.tar.abenc',
          fallbackTotalBytes: largeSize,
          passphrase: 'pending-pass',
          fetchCiphertext: async () =>
            new Response(makeStream(), {
              status: 200,
              headers: { 'content-length': String(largeSize) },
            }),
        },
        {
          ...harness.callbacks,
          setPendingSave: (session) => {
            heldSession = session;
          },
        }
      );
      pickerMode = 'write_error';
      const errRes = await hookMod.executePendingDecryptedSave(heldSession!, harness.callbacks);
      assert.equal(errRes.status, 'error');
      assert.equal(writableClosed, false, 'Write error must never close writable');
      assert.equal(writableAborted, true, 'Write error must call writable.abort()');
      assert.equal(streamCancelled, true, 'Write error must cancel held stream');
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

  it('verifies ABENC2 passphrase against cached header prefix before calling fetchCiphertext', async () => {
    const chunkSize = 4096;
    const payload = new Uint8Array(chunkSize * 2 + 123);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 7) & 0xff;
    const originalFile = new File([payload], 'single-use-secret.bin', {
      type: 'application/octet-stream',
    });
    const encryptedFile = await e2eeMod.encryptFileAesGcm(originalFile, 'right-pass', chunkSize);
    const encryptedBytes = new Uint8Array(await encryptedFile.arrayBuffer());
    const metaCipherLen = new DataView(encryptedBytes.buffer).getUint32(
      e2eeMod.ABENC2_HEADER_BYTES,
      false
    );
    const prefixBytes = encryptedBytes.slice(0, e2eeMod.ABENC2_HEADER_BYTES + 4 + metaCipherLen);

    const harness = createHarness();
    let headerCache: { key: string; bytes: Uint8Array<ArrayBuffer> } | null = null;
    const callbacks = {
      ...harness.callbacks,
      getHeaderPrefixCache: () => headerCache,
      setHeaderPrefixCache: (entry: { key: string; bytes: Uint8Array<ArrayBuffer> } | null) => {
        headerCache = entry;
      },
    };

    let headerFetchCalls = 0;
    let ciphertextFetchCalls = 0;

    // 3 wrong passphrases: header fetched once & cached, ciphertext NEVER fetched
    for (let attempt = 0; attempt < 3; attempt++) {
      const res = await hookMod.executeEncryptedFileDecrypt(
        {
          cacheKey: 'single-use-token',
          fallbackName: encryptedFile.name,
          fallbackTotalBytes: encryptedBytes.byteLength,
          passphrase: `wrong-pass-${attempt}`,
          fetchHeaderPrefix: async () => {
            headerFetchCalls++;
            return prefixBytes;
          },
          fetchCiphertext: async () => {
            ciphertextFetchCalls++;
            return new Response(encryptedBytes, {
              status: 200,
              headers: { 'content-length': String(encryptedBytes.byteLength) },
            });
          },
        },
        callbacks
      );

      assert.equal(res.status, 'error');
      assert.equal(headerFetchCalls, 1, 'Header prefix should be cached across retries');
      assert.equal(ciphertextFetchCalls, 0, 'Wrong passphrase must never fetch full ciphertext');
    }

    // 4th attempt with correct passphrase: reuses cached header, then fetches ciphertext once and succeeds
    const okRes = await hookMod.executeEncryptedFileDecrypt(
      {
        cacheKey: 'single-use-token',
        fallbackName: encryptedFile.name,
        fallbackTotalBytes: encryptedBytes.byteLength,
        passphrase: 'right-pass',
        fetchHeaderPrefix: async () => {
          headerFetchCalls++;
          return prefixBytes;
        },
        fetchCiphertext: async () => {
          ciphertextFetchCalls++;
          return new Response(encryptedBytes, {
            status: 200,
            headers: { 'content-length': String(encryptedBytes.byteLength) },
          });
        },
      },
      callbacks
    );

    assert.equal(okRes.status, 'success');
    assert.equal(headerFetchCalls, 1);
    assert.equal(ciphertextFetchCalls, 1);
    if (okRes.status === 'success') {
      assert.equal(okRes.decrypted.name, 'single-use-secret.bin');
      assert.deepEqual(okRes.decrypted.bytes, payload);
    }
  });

  it('falls through to legacy ABENC1 full-buffer path on DECRYPT_HEADER_UNSUPPORTED and aborts cleanly on DECRYPT_FETCH_ABORT', async () => {
    const plaintext = new TextEncoder().encode('Legacy ABENC1 payload');
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const header = new Uint8Array(34);
    header.set(new TextEncoder().encode('ABENC1'), 0);
    header.set(salt, 6);
    header.set(iv, 22);
    const metaBytes = new TextEncoder().encode(
      JSON.stringify({ name: 'legacy.txt', mimeType: 'text/plain' })
    );
    const frame = new Uint8Array(4 + metaBytes.length + plaintext.length);
    new DataView(frame.buffer).setUint32(0, metaBytes.length, false);
    frame.set(metaBytes, 4);
    frame.set(plaintext, 4 + metaBytes.length);
    const baseKey = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode('legacy-pass'),
      'PBKDF2',
      false,
      ['deriveKey']
    );
    const key = await crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt, iterations: 310000, hash: 'SHA-256' },
      baseKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt']
    );
    const cipherBuf = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: header, tagLength: 128 },
      key,
      frame
    );
    const abenc1Bytes = new Uint8Array(34 + cipherBuf.byteLength);
    abenc1Bytes.set(header, 0);
    abenc1Bytes.set(new Uint8Array(cipherBuf), 34);

    const harness = createHarness();
    let headerCalls = 0;
    let cipherCalls = 0;

    // 1. DECRYPT_FETCH_ABORT from fetchHeaderPrefix aborts without calling fetchCiphertext
    const abortRes = await hookMod.executeEncryptedFileDecrypt(
      {
        cacheKey: 'abort-header',
        fallbackName: 'legacy.txt.abenc',
        passphrase: 'legacy-pass',
        fetchHeaderPrefix: async () => {
          headerCalls++;
          return hookMod.DECRYPT_FETCH_ABORT;
        },
        fetchCiphertext: async () => {
          cipherCalls++;
          return new Response(abenc1Bytes);
        },
      },
      harness.callbacks
    );
    assert.equal(abortRes.status, 'aborted');
    assert.equal(headerCalls, 1);
    assert.equal(cipherCalls, 0);

    // 2. DECRYPT_HEADER_UNSUPPORTED falls through to fetchCiphertext and caches legacy ABENC1
    const okRes = await hookMod.executeEncryptedFileDecrypt(
      {
        cacheKey: 'legacy-abenc1',
        fallbackName: 'legacy.txt.abenc',
        fallbackTotalBytes: abenc1Bytes.byteLength,
        passphrase: 'legacy-pass',
        fetchHeaderPrefix: async () => {
          headerCalls++;
          return hookMod.DECRYPT_HEADER_UNSUPPORTED;
        },
        fetchCiphertext: async () => {
          cipherCalls++;
          return new Response(abenc1Bytes, {
            status: 200,
            headers: { 'content-length': String(abenc1Bytes.byteLength) },
          });
        },
      },
      harness.callbacks
    );
    assert.equal(okRes.status, 'success');
    assert.equal(headerCalls, 2);
    assert.equal(cipherCalls, 1);
    assert.equal(harness.cache?.key, 'legacy-abenc1');
  });
});
