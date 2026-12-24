import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  createLazyTransferManagerController,
  createTransferEngineLoader,
  scheduleIdleTransferEnginePrefetch,
  type IdleSchedulerHost,
  type TransferManagerModule,
} from '../src/utils/transferEngineLoader.ts';
import type {
  TransferJob,
  TransferManager,
  TransferManagerCallbacks,
  TransferManagerSnapshot,
} from '../src/utils/transferManager.ts';

function createMockTransferManager(initialCallbacks?: TransferManagerCallbacks) {
  let callbacks = initialCallbacks;
  let seq = 0;
  let destroyed = false;
  const jobs: TransferJob[] = [];
  const listeners = new Set<() => void>();
  const calls: Array<{ method: string; args: unknown[] }> = [];

  const emit = () => {
    for (const listener of listeners) {
      listener();
    }
  };

  let snapshot: TransferManagerSnapshot = {
    jobs: [],
    activeCount: 0,
    queuedCount: 0,
    pausedCount: 0,
    failedCount: 0,
    completedCount: 0,
  };

  const refreshSnapshot = () => {
    snapshot = {
      jobs: [...jobs],
      activeCount: jobs.filter((j) => j.status === 'active').length,
      queuedCount: jobs.filter((j) => j.status === 'queued').length,
      pausedCount: jobs.filter((j) => j.status === 'paused').length,
      failedCount: jobs.filter((j) => j.status === 'failed').length,
      completedCount: jobs.filter((j) => j.status === 'completed').length,
    };
    emit();
  };

  const pushJob = (kind: 'upload' | 'download', label: string, status: TransferJob['status'] = 'queued'): string => {
    const id = `real_tx_${++seq}`;
    const now = Date.now();
    jobs.push({
      id,
      kind,
      label,
      status,
      percent: status === 'completed' ? 100 : 0,
      canRetry: false,
      createdAt: now,
      updatedAt: now,
    });
    refreshSnapshot();
    return id;
  };

  const manager: TransferManager = {
    enqueueUpload: (input) => {
      calls.push({ method: 'enqueueUpload', args: [input] });
      return pushJob('upload', input.label ?? 'upload');
    },
    enqueueDownload: (input) => {
      calls.push({ method: 'enqueueDownload', args: [input] });
      return pushJob('download', input.label ?? input.filename);
    },
    enqueueBatchZipDownload: (input) => {
      calls.push({ method: 'enqueueBatchZipDownload', args: [input] });
      return pushJob('download', input.label ?? input.filename);
    },
    recordCompletedDownload: (input) => {
      calls.push({ method: 'recordCompletedDownload', args: [input] });
      return pushJob('download', input.label ?? input.filename, 'completed');
    },
    pauseTransfer: (id) => {
      calls.push({ method: 'pauseTransfer', args: [id] });
    },
    resumeTransfer: (id) => {
      calls.push({ method: 'resumeTransfer', args: [id] });
    },
    cancelTransfer: (id) => {
      calls.push({ method: 'cancelTransfer', args: [id] });
    },
    retryTransfer: (id) => {
      calls.push({ method: 'retryTransfer', args: [id] });
    },
    retryTransferFile: (jobId, fileKey) => {
      calls.push({ method: 'retryTransferFile', args: [jobId, fileKey] });
    },
    skipTransferFile: (jobId, fileKey) => {
      calls.push({ method: 'skipTransferFile', args: [jobId, fileKey] });
    },
    redownloadTransfer: (id) => {
      calls.push({ method: 'redownloadTransfer', args: [id] });
    },
    dismissTransfer: (id) => {
      calls.push({ method: 'dismissTransfer', args: [id] });
    },
    clearCompleted: () => {
      calls.push({ method: 'clearCompleted', args: [] });
    },
    setCallbacks: (next) => {
      callbacks = next;
      calls.push({ method: 'setCallbacks', args: [next] });
    },
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    destroy: () => {
      destroyed = true;
      listeners.clear();
      calls.push({ method: 'destroy', args: [] });
    },
  };

  return {
    manager,
    calls,
    getCallbacks: () => callbacks,
    isDestroyed: () => destroyed,
  };
}

describe('transferEngineLoader', () => {
  it('deduplicates concurrent load/prefetch calls and retries after rejection', async () => {
    let importCalls = 0;
    let shouldFail = true;
    const fakeModule: TransferManagerModule = {
      createTransferManager: (deps) => createMockTransferManager(deps?.callbacks).manager,
    };

    const loader = createTransferEngineLoader(
      async () => {
        importCalls += 1;
        if (shouldFail) {
          throw new Error('offline chunk error');
        }
        return fakeModule;
      },
      { shouldSkipPrefetch: () => false }
    );

    assert.equal(loader.isLoaded(), false);
    await assert.doesNotReject(() => loader.prefetch());
    assert.equal(importCalls, 1);
    assert.equal(loader.isLoaded(), false);

    shouldFail = false;
    const [m1, m2] = await Promise.all([loader.load(), loader.load()]);
    assert.equal(importCalls, 2);
    assert.strictEqual(m1, fakeModule);
    assert.strictEqual(m2, fakeModule);
    assert.equal(loader.isLoaded(), true);

    await loader.prefetch();
    assert.equal(importCalls, 2, 'Prefetch after load must be a no-op');
  });

  it('skips speculative prefetch when saveData is enabled unless forced or loaded directly', async () => {
    let importCalls = 0;
    const fakeModule: TransferManagerModule = {
      createTransferManager: (deps) => createMockTransferManager(deps?.callbacks).manager,
    };

    const loader = createTransferEngineLoader(
      async () => {
        importCalls += 1;
        return fakeModule;
      },
      { shouldSkipPrefetch: () => true }
    );

    await loader.prefetch();
    assert.equal(importCalls, 0, 'Speculative prefetch must be skipped under saveData');

    await loader.load();
    assert.equal(importCalls, 1, 'Explicit transfer load must bypass saveData');
  });

  it('schedules idle prefetch via requestIdleCallback and cancels cleanly on unmount', () => {
    let idleCallback: (() => void) | null = null;
    let idleTimeout: number | undefined;
    let cancelledHandle: number | null = null;
    let prefetchCalls = 0;

    const host: IdleSchedulerHost = {
      requestIdleCallback: (cb, opts) => {
        idleCallback = cb;
        idleTimeout = opts?.timeout;
        return 77;
      },
      cancelIdleCallback: (handle) => {
        cancelledHandle = handle;
      },
      setTimeout: () => {
        throw new Error('Should not fall back to setTimeout when requestIdleCallback exists');
      },
      clearTimeout: () => {},
    };

    const cancel = scheduleIdleTransferEnginePrefetch({
      timeoutMs: 2500,
      nav: { connection: { saveData: false } },
      host,
      prefetchFn: async () => {
        prefetchCalls += 1;
      },
    });

    assert.equal(idleTimeout, 2500);
    assert.ok(idleCallback !== null);

    cancel();
    assert.equal(cancelledHandle, 77);
    (idleCallback as () => void)();
    assert.equal(prefetchCalls, 0, 'Cancelled idle callback must not trigger prefetch');
  });

  it('falls back to setTimeout when requestIdleCallback is unavailable and skips under saveData', () => {
    let timerCallback: (() => void) | null = null;
    let timerDelay = -1;
    let prefetchCalls = 0;

    const host: IdleSchedulerHost = {
      setTimeout: (cb, ms) => {
        timerCallback = cb;
        timerDelay = ms;
        return 12 as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout: () => {},
    };

    // Save-Data enabled: must not schedule timer at all
    const cancelSaveData = scheduleIdleTransferEnginePrefetch({
      nav: { connection: { saveData: true } },
      host,
      prefetchFn: async () => {
        prefetchCalls += 1;
      },
    });
    assert.equal(timerCallback, null, 'Must not schedule idle timer when saveData is true');
    cancelSaveData();

    // Save-Data disabled: schedules fallback timer
    const cancelNormal = scheduleIdleTransferEnginePrefetch({
      fallbackDelayMs: 900,
      nav: { connection: { saveData: false } },
      host,
      prefetchFn: async () => {
        prefetchCalls += 1;
      },
    });
    assert.equal(timerDelay, 900);
    assert.ok(timerCallback !== null);
    (timerCallback as () => void)();
    assert.equal(prefetchCalls, 1);
    cancelNormal();
  });

  it('queues transfer calls before chunk resolves and replays them in order with mapped IDs', async () => {
    let resolveModule!: (mod: TransferManagerModule) => void;
    const modulePromise = new Promise<TransferManagerModule>((resolve) => {
      resolveModule = resolve;
    });

    let createdMock: ReturnType<typeof createMockTransferManager> | null = null;
    const controller = createLazyTransferManagerController({
      loadModule: () => modulePromise,
    });

    const latestCallbacks: TransferManagerCallbacks = {
      onToast: () => {},
    };
    controller.setCallbacks(latestCallbacks);

    let notifications = 0;
    const unsubscribe = controller.subscribe(() => {
      notifications += 1;
    });

    // Initial snapshot before module loads is empty
    assert.deepEqual(controller.getSnapshot().jobs, []);

    // Trigger transfers before transfer-engine chunk resolves
    const pendingDownloadId = controller.enqueueDownload({
      path: 'photo.png',
      filename: 'photo.png',
      fileSize: 1024,
    });
    const pendingUploadId = controller.enqueueUpload({
      items: [],
      sender: 'MacBook',
      label: 'report.pdf',
    });
    controller.cancelTransfer(pendingDownloadId);

    assert.ok(pendingDownloadId.startsWith('pending_tx_'));
    assert.ok(pendingUploadId.startsWith('pending_tx_'));

    // Now resolve the dynamic import
    resolveModule({
      createTransferManager: (deps) => {
        createdMock = createMockTransferManager(deps?.callbacks);
        return createdMock.manager;
      },
    });

    await controller.ensureLoaded();

    assert.ok(createdMock !== null, 'Expected transfer manager to be instantiated');
    const mock = createdMock as ReturnType<typeof createMockTransferManager>;
    assert.strictEqual(mock.getCallbacks(), latestCallbacks);
    assert.deepEqual(
      mock.calls.map((c) => c.method),
      ['enqueueDownload', 'enqueueUpload', 'cancelTransfer']
    );
    assert.equal(
      mock.calls[2].args[0],
      'real_tx_1',
      'Queued cancelTransfer must map pending ID to real job ID'
    );
    assert.equal(controller.getSnapshot().jobs.length, 2);
    assert.ok(notifications >= 1, 'Store subscribers must be notified once manager loads');

    unsubscribe();
    controller.destroy();
    assert.equal(mock.isDestroyed(), true);
  });

  it('does not instantiate manager if destroyed before dynamic import resolves', async () => {
    let resolveModule!: (mod: TransferManagerModule) => void;
    const modulePromise = new Promise<TransferManagerModule>((resolve) => {
      resolveModule = resolve;
    });

    let createCalls = 0;
    const controller = createLazyTransferManagerController({
      loadModule: () => modulePromise,
    });

    controller.enqueueDownload({ path: 'a.txt', filename: 'a.txt' });
    controller.destroy();

    resolveModule({
      createTransferManager: (deps) => {
        createCalls += 1;
        return createMockTransferManager(deps?.callbacks).manager;
      },
    });

    await modulePromise;
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(createCalls, 0, 'Destroyed controller must not instantiate transfer manager');
  });
});
