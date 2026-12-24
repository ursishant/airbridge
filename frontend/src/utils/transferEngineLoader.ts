import { isSaveDataEnabled, type NavigatorConnectionLike } from './lazyCore.ts';
import type {
  TransferBatchZipInput,
  TransferCompletedDownloadInput,
  TransferDownloadInput,
  TransferManager,
  TransferManagerCallbacks,
  TransferManagerSnapshot,
  TransferUploadInput,
} from './transferManager.ts';

export type TransferManagerModule = Pick<typeof import('./transferManager.ts'), 'createTransferManager'>;

const EMPTY_TRANSFER_SNAPSHOT: TransferManagerSnapshot = {
  jobs: [],
  activeCount: 0,
  queuedCount: 0,
  pausedCount: 0,
  failedCount: 0,
  completedCount: 0,
};

export interface TransferEngineLoaderOptions {
  shouldSkipPrefetch?: () => boolean;
}

export interface TransferEngineLoader {
  load: () => Promise<TransferManagerModule>;
  prefetch: (options?: { force?: boolean }) => Promise<void>;
  isLoaded: () => boolean;
}

export function createTransferEngineLoader(
  importer: () => Promise<TransferManagerModule>,
  options?: TransferEngineLoaderOptions
): TransferEngineLoader {
  let inFlight: Promise<TransferManagerModule> | null = null;
  let loaded = false;

  const load = (): Promise<TransferManagerModule> => {
    if (!inFlight) {
      inFlight = importer().then(
        (mod) => {
          loaded = true;
          return mod;
        },
        (err) => {
          inFlight = null;
          throw err;
        }
      );
    }
    return inFlight;
  };

  const prefetch = (prefetchOptions?: { force?: boolean }): Promise<void> => {
    if (loaded) {
      return Promise.resolve();
    }
    const skip = options?.shouldSkipPrefetch
      ? options.shouldSkipPrefetch()
      : isSaveDataEnabled();
    if (!prefetchOptions?.force && skip) {
      return Promise.resolve();
    }
    return load().then(
      () => undefined,
      () => undefined
    );
  };

  return {
    load,
    prefetch,
    isLoaded: () => loaded,
  };
}

const sharedTransferEngineLoader = createTransferEngineLoader(
  () => import('./transferManager.ts')
);

export function loadTransferManagerModule(): Promise<TransferManagerModule> {
  return sharedTransferEngineLoader.load();
}

export function prefetchTransferEngine(options?: { force?: boolean }): Promise<void> {
  return sharedTransferEngineLoader.prefetch(options);
}

export function isTransferEngineLoaded(): boolean {
  return sharedTransferEngineLoader.isLoaded();
}

export interface IdleSchedulerHost {
  requestIdleCallback?: (
    callback: () => void,
    options?: { timeout?: number }
  ) => number;
  cancelIdleCallback?: (handle: number) => void;
  setTimeout: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout: (handle: ReturnType<typeof setTimeout>) => void;
}

export interface ScheduleIdlePrefetchOptions {
  timeoutMs?: number;
  fallbackDelayMs?: number;
  nav?: NavigatorConnectionLike | null;
  prefetchFn?: () => Promise<void>;
  host?: IdleSchedulerHost;
}

export function scheduleIdleTransferEnginePrefetch(
  options?: ScheduleIdlePrefetchOptions
): () => void {
  const nav = options?.nav;
  if (isSaveDataEnabled(nav)) {
    return () => {};
  }

  const prefetchFn = options?.prefetchFn ?? (() => prefetchTransferEngine());
  const timeoutMs = options?.timeoutMs ?? 2000;
  const fallbackDelayMs = options?.fallbackDelayMs ?? 1200;

  const host: IdleSchedulerHost | null =
    options?.host ??
    (typeof window !== 'undefined'
      ? {
          requestIdleCallback:
            typeof window.requestIdleCallback === 'function'
              ? window.requestIdleCallback.bind(window)
              : undefined,
          cancelIdleCallback:
            typeof window.cancelIdleCallback === 'function'
              ? window.cancelIdleCallback.bind(window)
              : undefined,
          setTimeout: window.setTimeout.bind(window),
          clearTimeout: window.clearTimeout.bind(window),
        }
      : typeof globalThis.setTimeout === 'function'
        ? {
            setTimeout: globalThis.setTimeout.bind(globalThis),
            clearTimeout: globalThis.clearTimeout.bind(globalThis),
          }
        : null);

  if (!host) {
    return () => {};
  }

  let cancelled = false;
  const runPrefetch = () => {
    if (cancelled) return;
    if (isSaveDataEnabled(nav)) return;
    void prefetchFn();
  };

  if (typeof host.requestIdleCallback === 'function') {
    const idleId = host.requestIdleCallback(runPrefetch, { timeout: timeoutMs });
    return () => {
      if (cancelled) return;
      cancelled = true;
      if (typeof host.cancelIdleCallback === 'function') {
        host.cancelIdleCallback(idleId);
      }
    };
  }

  const timerId = host.setTimeout(runPrefetch, fallbackDelayMs);
  return () => {
    if (cancelled) return;
    cancelled = true;
    host.clearTimeout(timerId);
  };
}

type PendingOperation =
  | { kind: 'enqueueUpload'; pendingId: string; input: TransferUploadInput }
  | { kind: 'enqueueDownload'; pendingId: string; input: TransferDownloadInput }
  | { kind: 'enqueueBatchZipDownload'; pendingId: string; input: TransferBatchZipInput }
  | { kind: 'recordCompletedDownload'; pendingId: string; input: TransferCompletedDownloadInput }
  | { kind: 'pauseTransfer'; id: string }
  | { kind: 'resumeTransfer'; id: string }
  | { kind: 'cancelTransfer'; id: string }
  | { kind: 'retryTransfer'; id: string }
  | { kind: 'retryTransferFile'; jobId: string; fileKey: string }
  | { kind: 'skipTransferFile'; jobId: string; fileKey: string }
  | { kind: 'redownloadTransfer'; id: string }
  | { kind: 'dismissTransfer'; id: string }
  | { kind: 'clearCompleted' };

export interface LazyTransferManagerControllerOptions {
  callbacks?: TransferManagerCallbacks;
  loadModule?: () => Promise<TransferManagerModule>;
}

export interface LazyTransferManagerController extends TransferManager {
  ensureLoaded: () => Promise<TransferManager | null>;
}

export function createLazyTransferManagerController(
  options?: LazyTransferManagerControllerOptions
): LazyTransferManagerController {
  const loadModule = options?.loadModule ?? loadTransferManagerModule;
  const listeners = new Set<() => void>();
  const pendingOps: PendingOperation[] = [];
  const pendingIdToRealId = new Map<string, string>();
  let pendingSeq = 0;
  let latestCallbacks: TransferManagerCallbacks | undefined = options?.callbacks;
  let manager: TransferManager | null = null;
  let initPromise: Promise<TransferManager | null> | null = null;
  let unsubscribeManager: (() => void) | null = null;
  let destroyed = false;

  const emit = () => {
    for (const listener of listeners) {
      listener();
    }
  };

  const resolveId = (id: string): string => pendingIdToRealId.get(id) ?? id;

  const flushPendingOps = (activeManager: TransferManager) => {
    const queued = pendingOps.splice(0, pendingOps.length);
    for (const op of queued) {
      switch (op.kind) {
        case 'enqueueUpload': {
          const realId = activeManager.enqueueUpload(op.input);
          pendingIdToRealId.set(op.pendingId, realId);
          break;
        }
        case 'enqueueDownload': {
          const realId = activeManager.enqueueDownload(op.input);
          pendingIdToRealId.set(op.pendingId, realId);
          break;
        }
        case 'enqueueBatchZipDownload': {
          const realId = activeManager.enqueueBatchZipDownload(op.input);
          pendingIdToRealId.set(op.pendingId, realId);
          break;
        }
        case 'recordCompletedDownload': {
          const realId = activeManager.recordCompletedDownload(op.input);
          pendingIdToRealId.set(op.pendingId, realId);
          break;
        }
        case 'pauseTransfer':
          activeManager.pauseTransfer(resolveId(op.id));
          break;
        case 'resumeTransfer':
          activeManager.resumeTransfer(resolveId(op.id));
          break;
        case 'cancelTransfer':
          activeManager.cancelTransfer(resolveId(op.id));
          break;
        case 'retryTransfer':
          activeManager.retryTransfer(resolveId(op.id));
          break;
        case 'retryTransferFile':
          activeManager.retryTransferFile(resolveId(op.jobId), op.fileKey);
          break;
        case 'skipTransferFile':
          activeManager.skipTransferFile(resolveId(op.jobId), op.fileKey);
          break;
        case 'redownloadTransfer':
          activeManager.redownloadTransfer(resolveId(op.id));
          break;
        case 'dismissTransfer':
          activeManager.dismissTransfer(resolveId(op.id));
          break;
        case 'clearCompleted':
          activeManager.clearCompleted();
          break;
      }
    }
  };

  const ensureLoaded = (): Promise<TransferManager | null> => {
    if (destroyed) {
      return Promise.resolve(null);
    }
    if (manager) {
      return Promise.resolve(manager);
    }
    if (!initPromise) {
      initPromise = loadModule()
        .then((mod) => {
          if (destroyed) {
            return null;
          }
          const created = mod.createTransferManager({ callbacks: latestCallbacks });
          manager = created;
          unsubscribeManager = created.subscribe(emit);
          flushPendingOps(created);
          emit();
          return created;
        })
        .catch(() => {
          initPromise = null;
          return null;
        });
    }
    return initPromise;
  };

  const nextPendingId = () => `pending_tx_${++pendingSeq}`;

  const enqueueUpload = (input: TransferUploadInput): string => {
    if (manager) {
      return manager.enqueueUpload(input);
    }
    const pendingId = nextPendingId();
    if (!destroyed) {
      pendingOps.push({ kind: 'enqueueUpload', pendingId, input });
      void ensureLoaded();
    }
    return pendingId;
  };

  const enqueueDownload = (input: TransferDownloadInput): string => {
    if (manager) {
      return manager.enqueueDownload(input);
    }
    const pendingId = nextPendingId();
    if (!destroyed) {
      pendingOps.push({ kind: 'enqueueDownload', pendingId, input });
      void ensureLoaded();
    }
    return pendingId;
  };

  const enqueueBatchZipDownload = (input: TransferBatchZipInput): string => {
    if (manager) {
      return manager.enqueueBatchZipDownload(input);
    }
    const pendingId = nextPendingId();
    if (!destroyed) {
      pendingOps.push({ kind: 'enqueueBatchZipDownload', pendingId, input });
      void ensureLoaded();
    }
    return pendingId;
  };

  const recordCompletedDownload = (input: TransferCompletedDownloadInput): string => {
    if (manager) {
      return manager.recordCompletedDownload(input);
    }
    const pendingId = nextPendingId();
    if (!destroyed) {
      pendingOps.push({ kind: 'recordCompletedDownload', pendingId, input });
      void ensureLoaded();
    }
    return pendingId;
  };

  const pauseTransfer = (id: string): void => {
    if (manager) {
      manager.pauseTransfer(resolveId(id));
      return;
    }
    if (!destroyed && pendingOps.length > 0) {
      pendingOps.push({ kind: 'pauseTransfer', id });
      void ensureLoaded();
    }
  };

  const resumeTransfer = (id: string): void => {
    if (manager) {
      manager.resumeTransfer(resolveId(id));
      return;
    }
    if (!destroyed && pendingOps.length > 0) {
      pendingOps.push({ kind: 'resumeTransfer', id });
      void ensureLoaded();
    }
  };

  const cancelTransfer = (id: string): void => {
    if (manager) {
      manager.cancelTransfer(resolveId(id));
      return;
    }
    if (!destroyed && pendingOps.length > 0) {
      pendingOps.push({ kind: 'cancelTransfer', id });
      void ensureLoaded();
    }
  };

  const retryTransfer = (id: string): void => {
    if (manager) {
      manager.retryTransfer(resolveId(id));
      return;
    }
    if (!destroyed && pendingOps.length > 0) {
      pendingOps.push({ kind: 'retryTransfer', id });
      void ensureLoaded();
    }
  };

  const retryTransferFile = (jobId: string, fileKey: string): void => {
    if (manager) {
      manager.retryTransferFile(resolveId(jobId), fileKey);
      return;
    }
    if (!destroyed && pendingOps.length > 0) {
      pendingOps.push({ kind: 'retryTransferFile', jobId, fileKey });
      void ensureLoaded();
    }
  };

  const skipTransferFile = (jobId: string, fileKey: string): void => {
    if (manager) {
      manager.skipTransferFile(resolveId(jobId), fileKey);
      return;
    }
    if (!destroyed && pendingOps.length > 0) {
      pendingOps.push({ kind: 'skipTransferFile', jobId, fileKey });
      void ensureLoaded();
    }
  };

  const redownloadTransfer = (id: string): void => {
    if (manager) {
      manager.redownloadTransfer(resolveId(id));
      return;
    }
    if (!destroyed && pendingOps.length > 0) {
      pendingOps.push({ kind: 'redownloadTransfer', id });
      void ensureLoaded();
    }
  };

  const dismissTransfer = (id: string): void => {
    if (manager) {
      manager.dismissTransfer(resolveId(id));
      return;
    }
    if (!destroyed && pendingOps.length > 0) {
      pendingOps.push({ kind: 'dismissTransfer', id });
      void ensureLoaded();
    }
  };

  const clearCompleted = (): void => {
    if (manager) {
      manager.clearCompleted();
      return;
    }
    if (!destroyed && pendingOps.length > 0) {
      pendingOps.push({ kind: 'clearCompleted' });
      void ensureLoaded();
    }
  };

  const setCallbacks = (callbacks: TransferManagerCallbacks): void => {
    latestCallbacks = callbacks;
    if (manager) {
      manager.setCallbacks(callbacks);
    }
  };

  const getSnapshot = (): TransferManagerSnapshot => {
    return manager ? manager.getSnapshot() : EMPTY_TRANSFER_SNAPSHOT;
  };

  const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  const destroy = (): void => {
    destroyed = true;
    pendingOps.length = 0;
    pendingIdToRealId.clear();
    if (unsubscribeManager) {
      unsubscribeManager();
      unsubscribeManager = null;
    }
    if (manager) {
      manager.destroy();
      manager = null;
    }
    listeners.clear();
  };

  return {
    enqueueUpload,
    enqueueDownload,
    enqueueBatchZipDownload,
    recordCompletedDownload,
    pauseTransfer,
    resumeTransfer,
    cancelTransfer,
    retryTransfer,
    retryTransferFile,
    skipTransferFile,
    redownloadTransfer,
    dismissTransfer,
    clearCompleted,
    setCallbacks,
    getSnapshot,
    subscribe,
    destroy,
    ensureLoaded,
  };
}
