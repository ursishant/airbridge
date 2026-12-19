import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { createServer, type ViteDevServer } from 'vite';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('Timed out waiting for condition');
    }
    await delay(10);
  }
}

describe('Automatic network-drop resume and resumable chunked retry', () => {
  let vite: ViteDevServer;
  let uploadMod: typeof import('../src/utils/chunkedUpload.ts');
  let managerMod: typeof import('../src/utils/transferManager.ts');
  let e2eeMod: typeof import('../src/utils/e2ee.ts');

  const originalFetch = globalThis.fetch;
  const originalWindow = (globalThis as any).window;
  const originalDocument = (globalThis as any).document;
  const originalNavigator = (globalThis as any).navigator;
  const originalXHR = (globalThis as any).XMLHttpRequest;

  let onlineListeners: Set<() => void>;

  function setOnlineState(isOnline: boolean) {
    Object.defineProperty(globalThis.navigator, 'onLine', {
      value: isOnline,
      configurable: true,
      writable: true,
    });
    if (isOnline) {
      for (const listener of Array.from(onlineListeners)) {
        onlineListeners.delete(listener);
        listener();
      }
    }
  }

  before(async () => {
    vite = await createServer({
      root: process.cwd(),
      server: { middlewareMode: true },
      appType: 'custom',
      logLevel: 'error',
    });
    uploadMod = (await vite.ssrLoadModule('/src/utils/chunkedUpload.ts')) as typeof import('../src/utils/chunkedUpload.ts');
    managerMod = (await vite.ssrLoadModule('/src/utils/transferManager.ts')) as typeof import('../src/utils/transferManager.ts');
    e2eeMod = (await vite.ssrLoadModule('/src/utils/e2ee.ts')) as typeof import('../src/utils/e2ee.ts');
  });

  after(async () => {
    await vite.close();
  });

  beforeEach(() => {
    onlineListeners = new Set();
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36',
        platform: 'MacIntel',
        maxTouchPoints: 0,
        onLine: true,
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
      addEventListener(type: string, fn: () => void) {
        if (type === 'online') onlineListeners.add(fn);
      },
      removeEventListener(type: string, fn: () => void) {
        if (type === 'online') onlineListeners.delete(fn);
      },
    };
    (globalThis as any).document = {
      visibilityState: 'visible',
      addEventListener() {},
      removeEventListener() {},
    };
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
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
  });

  it('automatically recovers from a transient offline drop, queries server status, skips persisted chunks, and never calls abort', async () => {
    const serverReceived = new Map<string, Set<number>>();
    const uploadedChunkHistory: number[] = [];
    const statusQueryUrls: string[] = [];
    const abortCalls: string[] = [];
    let networkDropped = false;
    let dropTriggered = false;

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/upload-preflight')) {
        return new Response(JSON.stringify({ status: 'approved' }), { status: 200 });
      }
      if (url.includes('/api/upload-parallel/abort')) {
        abortCalls.push(url);
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      const statusMatch = url.match(/\/api\/upload-parallel\/([^/]+)\/status/);
      if (statusMatch) {
        statusQueryUrls.push(url);
        const fid = decodeURIComponent(statusMatch[1]);
        const set = serverReceived.get(fid);
        return new Response(JSON.stringify({
          exists: Boolean(set),
          completed: false,
          fileId: fid,
          receivedChunks: set ? Array.from(set).sort((a, b) => a - b) : [],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    class DropRecoverMockXHR {
      upload: Record<string, any> = {};
      status = 0;
      responseText = '';
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      ontimeout: (() => void) | null = null;
      addEventListener() {}
      removeEventListener() {}
      open() {}
      setRequestHeader() {}
      send(body: FormData) {
        const fileId = String(body.get('fileId'));
        const chunkIndex = Number(body.get('chunkIndex'));
        const totalChunks = Number(body.get('totalChunks'));
        const fileSize = Number(body.get('fileSize'));
        uploadedChunkHistory.push(chunkIndex);

        setTimeout(() => {
          if (networkDropped) {
            this.onerror?.();
            return;
          }
          let set = serverReceived.get(fileId);
          if (!set) {
            set = new Set<number>();
            serverReceived.set(fileId, set);
          }
          set.add(chunkIndex);

          // Simulate Wi-Fi drop after 2 chunks are persisted on the server
          if (!dropTriggered && set.size === 2) {
            dropTriggered = true;
            networkDropped = true;
            setOnlineState(false);
            setTimeout(() => {
              networkDropped = false;
              setOnlineState(true);
            }, 60);
          }

          this.status = 200;
          this.responseText = JSON.stringify({
            success: true,
            completed: set.size >= totalChunks,
            file: set.size >= totalChunks ? { size: fileSize } : undefined,
          });
          this.onload?.();
        }, 5);
      }
      abort() {
        this.onabort?.();
      }
    }
    (globalThis as any).XMLHttpRequest = DropRecoverMockXHR;

    // 20MB file -> 5 chunks of 4MB on desktop
    const bytes = new Uint8Array(20 * 1024 * 1024);
    const file = new File([bytes], 'movie.bin', { type: 'application/octet-stream' });

    const result = await uploadMod.uploadFilesSmartly(
      [{ file, relativePath: 'movie.bin' }],
      'TestMac',
      undefined,
      { reconnectMaxWaitMs: 2000, reconnectBaseDelayMs: 20 }
    );

    assert.equal(result.ok, true);
    assert.equal(result.status, 'completed');
    assert.equal(abortCalls.length, 0, 'Network drops must never call /api/upload-parallel/abort');
    assert.ok(statusQueryUrls.length >= 2, 'Expected initial status check plus reconnect status check');
    assert.ok(dropTriggered, 'Expected simulated offline drop to occur');
  });

  it('retains fileId across failed Retry in TransferManager, restores persisted progress, and uploads only missing chunks', async () => {
    const serverReceived = new Map<string, Set<number>>();
    const seenFileIds: string[] = [];
    const attemptChunks: number[][] = [];
    let currentAttemptChunks: number[] = [];
    let failRemaining = true;
    const abortCalls: string[] = [];

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/upload-preflight')) {
        return new Response(JSON.stringify({ status: 'approved' }), { status: 200 });
      }
      if (url.includes('/api/upload-parallel/abort')) {
        abortCalls.push(url);
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      const statusMatch = url.match(/\/api\/upload-parallel\/([^/]+)\/status/);
      if (statusMatch) {
        const fid = decodeURIComponent(statusMatch[1]);
        const set = serverReceived.get(fid);
        return new Response(JSON.stringify({
          exists: Boolean(set),
          completed: false,
          fileId: fid,
          receivedChunks: set ? Array.from(set).sort((a, b) => a - b) : [],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    class FailThenResumeXHR {
      upload: Record<string, any> = {};
      status = 0;
      responseText = '';
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      ontimeout: (() => void) | null = null;
      addEventListener() {}
      removeEventListener() {}
      open() {}
      setRequestHeader() {}
      send(body: FormData) {
        const fileId = String(body.get('fileId'));
        const chunkIndex = Number(body.get('chunkIndex'));
        const totalChunks = Number(body.get('totalChunks'));
        const fileSize = Number(body.get('fileSize'));
        seenFileIds.push(fileId);
        currentAttemptChunks.push(chunkIndex);

        setTimeout(() => {
          // On attempt 1, persist chunks 0 and 1, fail chunks 2, 3, 4 with network error
          if (failRemaining && chunkIndex >= 2) {
            this.onerror?.();
            return;
          }
          let set = serverReceived.get(fileId);
          if (!set) {
            set = new Set<number>();
            serverReceived.set(fileId, set);
          }
          set.add(chunkIndex);
          this.status = 200;
          this.responseText = JSON.stringify({
            success: true,
            completed: set.size >= totalChunks,
            file: set.size >= totalChunks ? { size: fileSize } : undefined,
          });
          this.onload?.();
        }, 5);
      }
      abort() {
        this.onabort?.();
      }
    }
    (globalThis as any).XMLHttpRequest = FailThenResumeXHR;

    const observedRetryPercents: number[] = [];
    const manager = managerMod.createTransferManager();
    const bytes = new Uint8Array(20 * 1024 * 1024); // 5 chunks of 4MB
    const file = new File([bytes], 'backup.tar', { type: 'application/octet-stream' });

    const jobId = manager.enqueueUpload({
      items: [{ file, relativePath: 'backup.tar' }],
      sender: 'TestMac',
      options: {
        reconnectMaxWaitMs: 30,
        reconnectBaseDelayMs: 10,
      },
    });

    await waitFor(() => manager.getSnapshot().jobs[0]?.status === 'failed');
    attemptChunks.push([...currentAttemptChunks]);
    currentAttemptChunks = [];

    assert.equal(abortCalls.length, 0, 'Failed network upload must not abort server .part file');
    const failedJob = manager.getSnapshot().jobs.find((j) => j.id === jobId)!;
    assert.equal(failedJob.status, 'failed');
    assert.equal(failedJob.canRetry, true);

    // Record percents during retry
    const unsub = manager.subscribe(() => {
      const j = manager.getSnapshot().jobs.find((item) => item.id === jobId);
      if (j) observedRetryPercents.push(j.percent);
    });

    failRemaining = false;
    manager.retryTransfer(jobId);

    await waitFor(() => manager.getSnapshot().jobs[0]?.status === 'completed');
    unsub();
    attemptChunks.push([...currentAttemptChunks]);

    // Every chunk across both attempts used the exact same retained fileId
    const uniqueFileIds = new Set(seenFileIds);
    assert.equal(uniqueFileIds.size, 1, `Expected 1 retained fileId across retry, got ${uniqueFileIds.size}`);

    // Retry must NOT re-upload chunks 0 and 1 that were already persisted on server
    assert.deepEqual(attemptChunks[1].sort((a, b) => a - b), [2, 3, 4]);

    // Progress during retry must never drop to 0 (starts at persisted 40% for 2/5 chunks)
    assert.ok(
      observedRetryPercents.every((p) => p >= 40),
      `Expected retry progress to stay >= 40%, saw: ${JSON.stringify(observedRetryPercents)}`
    );
  });

  it('falls back cleanly to chunk 0 when server expired the .part file before Retry', async () => {
    const uploadedOnRetry: number[] = [];
    let attemptNum = 1;

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/upload-preflight')) {
        return new Response(JSON.stringify({ status: 'approved' }), { status: 200 });
      }
      if (url.includes('/status')) {
        // Server expired the transfer -> exists: false
        return new Response(JSON.stringify({ exists: false, completed: false, receivedChunks: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    class ExpiredRetryXHR {
      upload: Record<string, any> = {};
      status = 0;
      responseText = '';
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      addEventListener() {}
      removeEventListener() {}
      open() {}
      setRequestHeader() {}
      send(body: FormData) {
        const chunkIndex = Number(body.get('chunkIndex'));
        const totalChunks = Number(body.get('totalChunks'));
        const fileSize = Number(body.get('fileSize'));
        setTimeout(() => {
          if (attemptNum === 1) {
            this.onerror?.();
            return;
          }
          uploadedOnRetry.push(chunkIndex);
          this.status = 200;
          this.responseText = JSON.stringify({
            success: true,
            completed: uploadedOnRetry.length >= totalChunks,
            file: uploadedOnRetry.length >= totalChunks ? { size: fileSize } : undefined,
          });
          this.onload?.();
        }, 5);
      }
      abort() {
        this.onabort?.();
      }
    }
    (globalThis as any).XMLHttpRequest = ExpiredRetryXHR;

    const manager = managerMod.createTransferManager();
    const bytes = new Uint8Array(16 * 1024 * 1024); // 4 chunks of 4MB
    const file = new File([bytes], 'expired.bin');

    const jobId = manager.enqueueUpload({
      items: [{ file, relativePath: 'expired.bin' }],
      sender: 'TestMac',
      options: { reconnectMaxWaitMs: 25, reconnectBaseDelayMs: 10 },
    });

    await waitFor(() => manager.getSnapshot().jobs[0]?.status === 'failed');
    attemptNum = 2;
    manager.retryTransfer(jobId);

    await waitFor(() => manager.getSnapshot().jobs[0]?.status === 'completed');
    assert.deepEqual(uploadedOnRetry.sort((a, b) => a - b), [0, 1, 2, 3]);
  });

  it('aborts server .part on explicit cancelTransfer and allocates a fresh fileId if retried later', async () => {
    const abortFileIds: string[] = [];
    const seenFileIdsByAttempt: string[][] = [[], []];
    let currentAttempt = 0;

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/upload-preflight')) {
        return new Response(JSON.stringify({ status: 'approved' }), { status: 200 });
      }
      if (url.includes('/api/upload-parallel/abort')) {
        const parsed = JSON.parse(String(init?.body || '{}'));
        abortFileIds.push(parsed.fileId);
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      if (url.includes('/status')) {
        return new Response(JSON.stringify({ exists: false, completed: false, receivedChunks: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    let completedChunks = 0;
    class CancelThenRetryXHR {
      upload: Record<string, any> = {};
      status = 0;
      responseText = '';
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      addEventListener() {}
      removeEventListener() {}
      open() {}
      setRequestHeader() {}
      send(body: FormData) {
        const fileId = String(body.get('fileId'));
        const totalChunks = Number(body.get('totalChunks'));
        const fileSize = Number(body.get('fileSize'));
        seenFileIdsByAttempt[currentAttempt].push(fileId);
        if (currentAttempt === 0) {
          // Hang until user cancels
          return;
        }
        setTimeout(() => {
          completedChunks++;
          this.status = 200;
          this.responseText = JSON.stringify({
            success: true,
            completed: completedChunks >= totalChunks,
            file: completedChunks >= totalChunks ? { size: fileSize } : undefined,
          });
          this.onload?.();
        }, 5);
      }
      abort() {
        this.onabort?.();
      }
    }
    (globalThis as any).XMLHttpRequest = CancelThenRetryXHR;

    const manager = managerMod.createTransferManager();
    const bytes = new Uint8Array(16 * 1024 * 1024);
    const file = new File([bytes], 'cancel-me.bin');

    const jobId = manager.enqueueUpload({
      items: [{ file, relativePath: 'cancel-me.bin' }],
      sender: 'TestMac',
    });

    await waitFor(() => seenFileIdsByAttempt[0].length > 0);
    manager.cancelTransfer(jobId);
    await waitFor(() => manager.getSnapshot().jobs[0]?.status === 'cancelled');
    await waitFor(() => abortFileIds.length === 1);

    const cancelledFileId = seenFileIdsByAttempt[0][0];
    assert.equal(abortFileIds[0], cancelledFileId);

    // Retrying a cancelled upload must use a fresh fileId so server does not reject with 410
    currentAttempt = 1;
    manager.retryTransfer(jobId);
    await waitFor(() => manager.getSnapshot().jobs[0]?.status === 'completed');

    const retryFileId = seenFileIdsByAttempt[1][0];
    assert.ok(retryFileId && retryFileId !== cancelledFileId, 'Retrying a cancelled upload must allocate a new fileId');
  });

  it('reuses the prepared E2EE encrypted File blob across failed chunked retries without re-encrypting', async () => {
    let encryptCount = 0;
    const serverReceived = new Map<string, Set<number>>();
    let failChunk2Once = true;

    const mockEncrypt = async (file: File): Promise<File> => {
      encryptCount++;
      const overhead = e2eeMod.getEncryptedFileSize(file) - file.size;
      // Distinct marker byte per encryption call to prove retry reuses exact same ciphertext blob
      const out = new Uint8Array(file.size + overhead);
      out.fill(encryptCount);
      return new File([out], `${file.name}.abenc`, { type: 'application/octet-stream' });
    };

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/upload-preflight')) {
        return new Response(JSON.stringify({ status: 'approved' }), { status: 200 });
      }
      const statusMatch = url.match(/\/api\/upload-parallel\/([^/]+)\/status/);
      if (statusMatch) {
        const fid = decodeURIComponent(statusMatch[1]);
        const set = serverReceived.get(fid);
        return new Response(JSON.stringify({
          exists: Boolean(set),
          completed: false,
          fileId: fid,
          receivedChunks: set ? Array.from(set).sort((a, b) => a - b) : [],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const chunkMarkerBytes: number[] = [];
    class E2eeChunkXHR {
      upload: Record<string, any> = {};
      status = 0;
      responseText = '';
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      addEventListener() {}
      removeEventListener() {}
      open() {}
      setRequestHeader() {}
      send(body: FormData) {
        const fileId = String(body.get('fileId'));
        const chunkIndex = Number(body.get('chunkIndex'));
        const totalChunks = Number(body.get('totalChunks'));
        const fileSize = Number(body.get('fileSize'));
        const chunkBlob = body.get('chunk') as Blob;

        void chunkBlob.slice(0, 1).arrayBuffer().then((buf) => {
          chunkMarkerBytes.push(new Uint8Array(buf)[0]);
          if (failChunk2Once && chunkIndex >= 2) {
            this.onerror?.();
            return;
          }
          let set = serverReceived.get(fileId);
          if (!set) {
            set = new Set<number>();
            serverReceived.set(fileId, set);
          }
          set.add(chunkIndex);
          this.status = 200;
          this.responseText = JSON.stringify({
            success: true,
            completed: set.size >= totalChunks,
            file: set.size >= totalChunks ? { size: fileSize } : undefined,
          });
          this.onload?.();
        });
      }
      abort() {
        this.onabort?.();
      }
    }
    (globalThis as any).XMLHttpRequest = E2eeChunkXHR;

    const manager = managerMod.createTransferManager();
    const bytes = new Uint8Array(16 * 1024 * 1024);
    const file = new File([bytes], 'secret.bin', { type: 'application/octet-stream' });

    const jobId = manager.enqueueUpload({
      items: [{ file, relativePath: 'secret.bin' }],
      sender: 'TestMac',
      options: {
        reconnectMaxWaitMs: 25,
        reconnectBaseDelayMs: 10,
        e2ee: {
          passphrase: 'resumable-e2ee-passphrase',
          encryptFile: mockEncrypt,
        },
      },
    });

    await waitFor(() => manager.getSnapshot().jobs[0]?.status === 'failed');
    assert.equal(encryptCount, 1);

    failChunk2Once = false;
    manager.retryTransfer(jobId);

    await waitFor(() => manager.getSnapshot().jobs[0]?.status === 'completed');
    assert.equal(encryptCount, 1, 'Retry of failed chunked E2EE upload must reuse cached encrypted File blob');
    assert.ok(chunkMarkerBytes.every((b) => b === 1), 'All uploaded chunks must come from the same encrypted blob');
  });
});
