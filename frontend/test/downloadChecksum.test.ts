import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { createServer, type ViteDevServer } from 'vite';

function sha256Hex(data: Uint8Array): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function makePatternBytes(size: number, seed = 13): Uint8Array {
  const buf = new Uint8Array(size);
  for (let i = 0; i < size; i += 4096) {
    buf[i] = (i / 4096 + seed) & 0xff;
  }
  if (size > 0) {
    buf[0] = (seed + 1) & 0xff;
    buf[size - 1] = (seed + 7) & 0xff;
  }
  return buf;
}

describe('Client download SHA-256 verification', () => {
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

  function setupBrowserStubs(extraWindow: Record<string, unknown> = {}) {
    const clickedLinks: Array<{ href: string; download: string }> = [];
    const blobUrls: string[] = [];

    (globalThis as any).window = {
      location: { origin: 'http://192.168.1.50:5050', protocol: 'http:' },
      addEventListener() {},
      removeEventListener() {},
      URL: {
        createObjectURL(blob: Blob) {
          const url = `blob:test/${blobUrls.length}/${blob.size}`;
          blobUrls.push(url);
          return url;
        },
        revokeObjectURL() {},
      },
      ...extraWindow,
    };

    (globalThis as any).document = {
      visibilityState: 'visible',
      addEventListener() {},
      removeEventListener() {},
      createElement(tag: string) {
        const el = {
          tagName: tag.toUpperCase(),
          href: '',
          src: '',
          download: '',
          tabIndex: 0,
          style: {},
          setAttribute() {},
          remove() {},
          click() {
            if (tag.toLowerCase() === 'a') {
              clickedLinks.push({ href: el.href, download: el.download });
            }
          },
        };
        return el;
      },
      body: {
        appendChild() {},
        removeChild() {},
      },
    };

    return { clickedLinks, blobUrls };
  }

  function mockRangedFetch(
    fileBytes: Uint8Array,
    options: {
      headerForRange?: (start: number, end: number, index: number) => string | null;
      mtimeForRange?: (start: number, end: number, index: number) => number | null;
      digestResponse?:
        | { sha256: string; size: number; mtimeMs: number }
        | { status: number }
        | null;
      corruptByteAt?: number;
      onDigestFetch?: (url: string) => void;
    } = {}
  ) {
    let rangeCallIndex = 0;
    const defaultMtimeMs = 1700000000000;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/office/download-token')) {
        return new Response(JSON.stringify({ token: 'tok', expiresInMs: 120000 }), { status: 200 });
      }
      if (url.includes('/api/files-sha256/')) {
        options.onDigestFetch?.(url);
        if (options.digestResponse && 'status' in options.digestResponse) {
          return new Response(JSON.stringify({ error: 'Not found' }), {
            status: options.digestResponse.status,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (options.digestResponse === null) {
          return new Response(JSON.stringify({ error: 'Not found' }), {
            status: 404,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        const payload = options.digestResponse ?? {
          sha256: sha256Hex(fileBytes),
          size: fileBytes.byteLength,
          mtimeMs: defaultMtimeMs,
        };
        return new Response(JSON.stringify(payload), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const match = /^bytes=(\d+)-(\d+)$/.exec(headers.Range || headers.range || '');
      assert.ok(match, `Expected Range header, got ${JSON.stringify(headers)}`);
      const start = Number(match[1]);
      const end = Number(match[2]);
      const idx = rangeCallIndex++;

      const slice = new Uint8Array(fileBytes.subarray(start, end + 1));
      if (
        options.corruptByteAt !== undefined &&
        options.corruptByteAt >= start &&
        options.corruptByteAt <= end
      ) {
        slice[options.corruptByteAt - start] ^= 0xff;
      }

      const respHeaders = new Headers({
        'Content-Range': `bytes ${start}-${end}/${fileBytes.byteLength}`,
      });
      const mtimeMs = options.mtimeForRange ? options.mtimeForRange(start, end, idx) : defaultMtimeMs;
      if (mtimeMs !== null) {
        respHeaders.set('X-Content-MtimeMs', String(mtimeMs));
      }
      const digest = options.headerForRange
        ? options.headerForRange(start, end, idx)
        : sha256Hex(fileBytes);
      if (digest !== null) {
        respHeaders.set('X-Content-SHA256', digest);
      }

      return {
        ok: true,
        status: 206,
        headers: respHeaders,
        body: null,
        arrayBuffer: async () => slice.buffer,
      } as unknown as Response;
    }) as typeof fetch;
  }

  it('verifies valid SHA-256 digests in downloadFileParallel via downloadFileSafely', async () => {
    const fileBytes = makePatternBytes(8 * 1024 * 1024, 5); // 8 MiB -> 2 ranges of 4 MiB
    const { clickedLinks, blobUrls } = setupBrowserStubs();
    mockRangedFetch(fileBytes);

    const res = await downloadMod.downloadFileSafely(
      '/api/files/valid.bin',
      'valid.bin',
      fileBytes.byteLength,
      undefined,
      undefined,
      { deferBlobRevocation: true }
    );

    assert.equal(res.ok, true);
    assert.equal(res.status, 'saved');
    assert.equal(res.mode, 'parallel');
    assert.equal(blobUrls.length, 1);
    assert.equal(clickedLinks.length, 1);
    assert.equal(clickedLinks[0].download, 'valid.bin');
  });

  it('rejects corrupted range bytes with DownloadChecksumError and does not fall back to native download', async () => {
    const fileBytes = makePatternBytes(8 * 1024 * 1024, 9);
    const { clickedLinks, blobUrls } = setupBrowserStubs();
    mockRangedFetch(fileBytes, {
      corruptByteAt: 5 * 1024 * 1024 + 17, // corrupt byte in second range
    });

    const res = await downloadMod.downloadFileSafely(
      '/api/files/corrupt.bin',
      'corrupt.bin',
      fileBytes.byteLength
    );

    assert.equal(res.ok, false);
    assert.equal(res.status, 'failed');
    assert.match(res.error || '', /checksum mismatch/i);
    assert.equal(blobUrls.length, 0, 'Must not create blob URL for corrupted download');
    assert.equal(clickedLinks.length, 0, 'Must not fall back to native download on checksum mismatch');
  });

  it('rejects mid-transfer X-Content-SHA256 changes across parallel ranges without native fallback', async () => {
    const fileBytes = makePatternBytes(8 * 1024 * 1024, 21);
    const digestA = sha256Hex(fileBytes);
    const digestB = sha256Hex(new Uint8Array([1, 2, 3, 4]));
    const { clickedLinks } = setupBrowserStubs();

    mockRangedFetch(fileBytes, {
      headerForRange: (start) => (start === 0 ? digestA : digestB),
    });

    const res = await downloadMod.downloadFileSafely(
      '/api/files/changed-mid-transfer.bin',
      'changed-mid-transfer.bin',
      fileBytes.byteLength
    );

    assert.equal(res.ok, false);
    assert.equal(res.status, 'failed');
    assert.match(res.error || '', /changed on server/i);
    assert.equal(clickedLinks.length, 0, 'Must not fall back to native download on mid-transfer digest change');
  });

  it('fetches /api/files-sha256/* in parallel on cold cache misses, verifies valid/corrupted payloads, and rejects mtimeMs/size drift', async () => {
    const fileBytes = makePatternBytes(8 * 1024 * 1024, 31);
    const digestUrls: string[] = [];
    const { clickedLinks } = setupBrowserStubs();
    mockRangedFetch(fileBytes, {
      headerForRange: () => null,
      onDigestFetch: (url) => digestUrls.push(url),
    });

    const okRes = await downloadMod.downloadFileSafely(
      '/api/files/cold-miss.bin',
      'cold-miss.bin',
      fileBytes.byteLength,
      undefined,
      undefined,
      { deferBlobRevocation: true }
    );

    assert.equal(okRes.ok, true);
    assert.equal(okRes.status, 'saved');
    assert.equal(okRes.mode, 'parallel');
    assert.equal(clickedLinks.length, 1);
    assert.equal(digestUrls.length, 1, 'Should request /api/files-sha256/* once in parallel per cold transfer');
    assert.match(digestUrls[0], /\/api\/files-sha256\/cold-miss\.bin$/);

    // Corrupted payload on cold cache miss must still fail with checksum mismatch
    const corruptStubs = setupBrowserStubs();
    mockRangedFetch(fileBytes, {
      headerForRange: () => null,
      corruptByteAt: 4 * 1024 * 1024 + 99,
    });
    const corruptRes = await downloadMod.downloadFileSafely(
      '/api/files/cold-corrupt.bin',
      'cold-corrupt.bin',
      fileBytes.byteLength
    );
    assert.equal(corruptRes.ok, false);
    assert.equal(corruptRes.status, 'failed');
    assert.match(corruptRes.error || '', /checksum mismatch/i);
    assert.equal(corruptStubs.clickedLinks.length, 0);

    // mtimeMs drift between ranged transfer start and /api/files-sha256/* fails with DownloadChecksumError
    setupBrowserStubs();
    mockRangedFetch(fileBytes, {
      headerForRange: () => null,
      mtimeForRange: () => 1700000000000,
      digestResponse: {
        sha256: sha256Hex(fileBytes),
        size: fileBytes.byteLength,
        mtimeMs: 1700000005000,
      },
    });
    const driftRes = await downloadMod.downloadFileSafely(
      '/api/files/cold-drift.bin',
      'cold-drift.bin',
      fileBytes.byteLength
    );
    assert.equal(driftRes.ok, false);
    assert.equal(driftRes.status, 'failed');
    assert.match(driftRes.error || '', /changed on server/i);

    // Cold-to-warm transition mid-transfer (range 0 misses, range 1 hits matching hash) succeeds cleanly
    const warmStubs = setupBrowserStubs();
    mockRangedFetch(fileBytes, {
      headerForRange: (start) => (start === 0 ? null : sha256Hex(fileBytes)),
    });
    const warmRes = await downloadMod.downloadFileSafely(
      '/api/files/cold-to-warm.bin',
      'cold-to-warm.bin',
      fileBytes.byteLength,
      undefined,
      undefined,
      { deferBlobRevocation: true }
    );
    assert.equal(warmRes.ok, true);
    assert.equal(warmRes.status, 'saved');
    assert.equal(warmStubs.clickedLinks.length, 1);

    // Graceful skip when both header and /api/files-sha256/* are unavailable (404)
    const fallbackStubs = setupBrowserStubs();
    mockRangedFetch(fileBytes, {
      headerForRange: () => null,
      digestResponse: { status: 404 },
    });
    const fallbackRes = await downloadMod.downloadFileSafely(
      '/api/files/no-digest-endpoint.bin',
      'no-digest-endpoint.bin',
      fileBytes.byteLength,
      undefined,
      undefined,
      { deferBlobRevocation: true }
    );
    assert.equal(fallbackRes.ok, true);
    assert.equal(fallbackRes.status, 'saved');
    assert.equal(fallbackStubs.clickedLinks.length, 1);
  });

  it('verifies written files in downloadParallelToDisk and aborts uncommitted writable on mid-transfer digest change', async () => {
    const fileBytes = makePatternBytes(8 * 1024 * 1024, 41);
    setupBrowserStubs();

    const makeDiskHandle = () => {
      const storage = new Uint8Array(fileBytes.byteLength);
      let closed = false;
      let aborted = false;
      const writable = {
        async write(chunk: { position?: number; data: Uint8Array }) {
          storage.set(chunk.data, chunk.position ?? 0);
        },
        async close() {
          closed = true;
        },
        async abort() {
          aborted = true;
        },
      };
      return {
        isClosed: () => closed,
        isAborted: () => aborted,
        handle: {
          async createWritable() {
            return writable;
          },
          async getFile() {
            return new Blob([storage]);
          },
        },
      };
    };

    // Valid write passes
    mockRangedFetch(fileBytes);
    const good = makeDiskHandle();
    const ok = await downloadMod.downloadParallelToDisk(
      'http://192.168.1.50:5050/api/files/disk-good.bin',
      good.handle,
      fileBytes.byteLength
    );
    assert.equal(ok, true);
    assert.equal(good.isClosed(), true);
    assert.equal(good.isAborted(), false);

    // Corrupted written bytes throw DownloadChecksumError
    mockRangedFetch(fileBytes, { corruptByteAt: 1024 });
    const bad = makeDiskHandle();
    await assert.rejects(
      () =>
        downloadMod.downloadParallelToDisk(
          'http://192.168.1.50:5050/api/files/disk-bad.bin',
          bad.handle,
          fileBytes.byteLength
        ),
      (err: unknown) => err instanceof downloadMod.DownloadChecksumError
    );

    // Mid-transfer digest change aborts uncommitted writable before close
    const digestA = sha256Hex(fileBytes);
    const digestB = sha256Hex(new Uint8Array([9, 8, 7]));
    mockRangedFetch(fileBytes, {
      headerForRange: (start) => (start === 0 ? digestA : digestB),
    });
    const changed = makeDiskHandle();
    await assert.rejects(
      () =>
        downloadMod.downloadParallelToDisk(
          'http://192.168.1.50:5050/api/files/disk-changed.bin',
          changed.handle,
          fileBytes.byteLength
        ),
      (err: unknown) => err instanceof downloadMod.DownloadChecksumError
    );
    assert.equal(changed.isClosed(), false);
    assert.equal(changed.isAborted(), true);
  });

  it('verifies contiguous slices in downloadParallelViaServiceWorker and sends error instead of end on mismatch', async () => {
    const fileBytes = makePatternBytes(8 * 1024 * 1024, 55);
    const runSwCase = async (corruptByteAt?: number) => {
      let swEnded = false;
      let swErrorMessage = '';
      let swPort = null as MessagePort | null;

      const controllerStub = {
        postMessage(msg: any, transfer?: Transferable[]) {
          swPort = transfer?.[0] as MessagePort;
          swPort.onmessage = (ev: MessageEvent) => {
            const item = ev.data;
            if (item.type === 'chunk') {
              swPort?.postMessage({ type: 'pull' });
            } else if (item.type === 'end') {
              swEnded = true;
              swPort?.postMessage({ type: 'done' });
              swPort?.close();
            } else if (item.type === 'error') {
              swErrorMessage = item.message;
              swPort?.close();
            }
          };
          queueMicrotask(() => swPort?.postMessage({ type: 'ready', id: msg.id }));
        },
      };

      Object.defineProperty(globalThis, 'navigator', {
        value: {
          userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/131.0.0.0',
          platform: 'MacIntel',
          maxTouchPoints: 0,
          serviceWorker: { controller: controllerStub },
        },
        configurable: true,
        writable: true,
      });

      setupBrowserStubs();
      (globalThis as any).document.body.appendChild = (el: { src?: string }) => {
        if (el.src?.startsWith('/sw-download/')) {
          queueMicrotask(() => swPort?.postMessage({ type: 'start' }));
        }
      };

      mockRangedFetch(fileBytes, { corruptByteAt });

      try {
        const res = await downloadMod.downloadParallelViaServiceWorker(
          'http://192.168.1.50:5050/api/files/sw-file.bin',
          'sw-file.bin',
          fileBytes.byteLength
        );
        return { res, swEnded, swErrorMessage };
      } catch (err) {
        // Allow queued MessagePort error event to be delivered before closing swPort
        await new Promise((resolve) => setTimeout(resolve, 20));
        return { err, swEnded, swErrorMessage };
      } finally {
        try { swPort?.close(); } catch {}
      }
    };

    const valid = await runSwCase();
    assert.equal(valid.res?.ok, true);
    assert.equal(valid.swEnded, true);
    assert.equal(valid.swErrorMessage, '');

    const invalid = await runSwCase(4 * 1024 * 1024 + 5);
    assert.ok(invalid.err instanceof downloadMod.DownloadChecksumError);
    assert.equal(invalid.swEnded, false, 'SW stream must not receive end on checksum mismatch');
    assert.match(invalid.swErrorMessage, /checksum mismatch/i);
  });

  it('verifies streamed files in downloadFolderDirect and aborts writable on mismatch without ZIP fallback', async () => {
    const payload = makePatternBytes(64 * 1024, 77);
    const validHash = sha256Hex(payload);
    const wrongHash = sha256Hex(new Uint8Array([0, 1, 2, 3]));

    const runFolderCase = async (headerHash: string | null) => {
      let closed = false;
      let aborted = false;
      const writable = {
        async write() {},
        async close() { closed = true; },
        async abort() { aborted = true; },
      };
      const dirHandle = {
        async getDirectoryHandle() { return dirHandle; },
        async getFileHandle() {
          return {
            async createWritable() { return writable; },
          };
        },
      };

      const { clickedLinks } = setupBrowserStubs({
        showDirectoryPicker: async () => dirHandle,
      });

      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.includes('/api/office/download-token')) {
          return new Response(JSON.stringify({ token: 'tok', expiresInMs: 120000 }), { status: 200 });
        }
        if (url.includes('/api/folder-manifest/')) {
          return new Response(
            JSON.stringify({
              folderName: 'Docs',
              totalBytes: payload.byteLength,
              files: [{ relativePath: 'note.bin', size: payload.byteLength, url: '/api/files/Docs/note.bin' }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('/api/files-sha256/')) {
          return new Response(
            JSON.stringify({
              sha256: headerHash === null ? validHash : headerHash,
              size: payload.byteLength,
              mtimeMs: 1700000000000,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        const headers = new Headers({
          'X-Content-MtimeMs': '1700000000000',
        });
        if (headerHash !== null) {
          headers.set('X-Content-SHA256', headerHash);
        }
        return new Response(payload.buffer as ArrayBuffer, { status: 200, headers });
      }) as typeof fetch;

      const res = await downloadMod.downloadFileSafely('/api/download-folder/Docs', 'Docs.zip', payload.byteLength);
      return { res, closed, aborted, clickedLinks };
    };

    const okRun = await runFolderCase(validHash);
    assert.equal(okRun.res.ok, true);
    assert.equal(okRun.res.status, 'saved');
    assert.equal(okRun.closed, true);
    assert.equal(okRun.aborted, false);

    // Cold cache miss in folder-manifest download verifies via /api/files-sha256/*
    const coldOkRun = await runFolderCase(null);
    assert.equal(coldOkRun.res.ok, true);
    assert.equal(coldOkRun.res.status, 'saved');
    assert.equal(coldOkRun.closed, true);
    assert.equal(coldOkRun.aborted, false);

    const badRun = await runFolderCase(wrongHash);
    assert.equal(badRun.res.ok, false);
    assert.equal(badRun.res.status, 'failed');
    assert.match(badRun.res.error || '', /checksum mismatch/i);
    assert.equal(badRun.closed, false, 'Corrupted file must not be closed/committed');
    assert.equal(badRun.aborted, true, 'Uncommitted writable must be aborted on checksum mismatch');
    assert.equal(badRun.clickedLinks.length, 0, 'Must not fall back to native ZIP download on checksum mismatch');
  });
});
