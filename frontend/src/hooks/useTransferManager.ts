import { createContext, useContext, useSyncExternalStore } from 'react';
import type {
  TransferBatchZipInput,
  TransferCompletedDownloadInput,
  TransferDownloadInput,
  TransferJob,
  TransferManagerCallbacks,
  TransferManagerSnapshot,
  TransferUploadInput,
} from '../utils/transferManager';

export interface TransferManagerActions {
  enqueueUpload: (input: TransferUploadInput) => string;
  enqueueDownload: (input: TransferDownloadInput) => string;
  enqueueBatchZipDownload: (input: TransferBatchZipInput) => string;
  recordCompletedDownload: (input: TransferCompletedDownloadInput) => string;
  pauseTransfer: (id: string) => void;
  resumeTransfer: (id: string) => void;
  cancelTransfer: (id: string) => void;
  retryTransfer: (id: string) => void;
  retryTransferFile: (jobId: string, fileKey: string) => void;
  skipTransferFile: (jobId: string, fileKey: string) => void;
  redownloadTransfer: (id: string) => void;
  dismissTransfer: (id: string) => void;
  clearCompleted: () => void;
  setCallbacks: (callbacks: TransferManagerCallbacks) => void;
  getActiveDownloadForKey: (trackingKey: string) => TransferJob | undefined;
}

export interface TransferManagerContextValue
  extends TransferManagerSnapshot,
    TransferManagerActions {}

export interface TransferManagerStore extends TransferManagerActions {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => TransferManagerSnapshot;
}

const activeDownloadIndexCache = new WeakMap<
  TransferManagerSnapshot,
  ReadonlyMap<string, TransferJob>
>();
let lastIndexedSnapshot: TransferManagerSnapshot | null = null;
let lastIndexedMap: ReadonlyMap<string, TransferJob> | null = null;

/**
 * Builds an O(1) lookup map from trackingKey to the first active or queued
 * download job in the given jobs array (matching snapshot.jobs.find semantics).
 */
export function buildActiveDownloadIndex(
  jobs: readonly TransferJob[]
): ReadonlyMap<string, TransferJob> {
  const index = new Map<string, TransferJob>();
  for (let i = 0; i < jobs.length; i += 1) {
    const job = jobs[i];
    if (
      job.kind === 'download' &&
      (job.status === 'active' || job.status === 'queued') &&
      job.trackingKey &&
      !index.has(job.trackingKey)
    ) {
      index.set(job.trackingKey, job);
    }
  }
  return index;
}

/**
 * Returns a WeakMap-cached O(1) active-download index for the given snapshot.
 */
export function getActiveDownloadIndex(
  snapshot: TransferManagerSnapshot
): ReadonlyMap<string, TransferJob> {
  if (snapshot === lastIndexedSnapshot && lastIndexedMap !== null) {
    return lastIndexedMap;
  }
  const cached = activeDownloadIndexCache.get(snapshot);
  if (cached) {
    lastIndexedSnapshot = snapshot;
    lastIndexedMap = cached;
    return cached;
  }
  const built = buildActiveDownloadIndex(snapshot.jobs);
  activeDownloadIndexCache.set(snapshot, built);
  lastIndexedSnapshot = snapshot;
  lastIndexedMap = built;
  return built;
}

export function getActiveDownloadFromSnapshot(
  snapshot: TransferManagerSnapshot,
  trackingKey: string
): TransferJob | undefined {
  return getActiveDownloadIndex(snapshot).get(trackingKey);
}

export const TransferManagerContext = createContext<TransferManagerContextValue | null>(null);
export const TransferManagerStoreContext = createContext<TransferManagerStore | null>(null);

const NOOP_SUBSCRIBE = () => () => {};
const NOOP_GET_JOB = (): TransferJob | undefined => undefined;

export function useTransferManager(): TransferManagerContextValue {
  const ctx = useContext(TransferManagerContext);
  if (!ctx) {
    throw new Error('useTransferManager must be used within a TransferManagerProvider');
  }
  return ctx;
}

/**
 * Returns referentially stable transfer manager actions without subscribing
 * the calling component to per-tick transfer snapshot updates.
 * Falls back to TransferManagerContext when used in tests that mock the context directly.
 */
export function useTransferManagerActions(): TransferManagerActions {
  const store = useContext(TransferManagerStoreContext);
  const ctx = useContext(TransferManagerContext);
  if (store) {
    return store;
  }
  if (ctx) {
    return ctx;
  }
  throw new Error('useTransferManagerActions must be used within a TransferManagerProvider');
}

/**
 * Subscribes a component to the active/queued download job for a single trackingKey.
 * Uses O(1) per-snapshot Map lookup so only rows whose download state actually
 * changes re-render on transfer progress ticks.
 */
export function useActiveDownloadForKey(
  trackingKey: string,
  fallbackGetActiveDownload?: (trackingKey: string) => TransferJob | undefined
): TransferJob | undefined {
  const store = useContext(TransferManagerStoreContext);
  const ctx = useContext(TransferManagerContext);

  const shouldUseStore = Boolean(
    store &&
      (!fallbackGetActiveDownload || fallbackGetActiveDownload === store.getActiveDownloadForKey)
  );

  const storeJob = useSyncExternalStore(
    shouldUseStore && store ? store.subscribe : NOOP_SUBSCRIBE,
    shouldUseStore && store
      ? () => getActiveDownloadFromSnapshot(store.getSnapshot(), trackingKey)
      : NOOP_GET_JOB,
    shouldUseStore && store
      ? () => getActiveDownloadFromSnapshot(store.getSnapshot(), trackingKey)
      : NOOP_GET_JOB
  );

  if (shouldUseStore) {
    return storeJob;
  }
  if (fallbackGetActiveDownload) {
    return fallbackGetActiveDownload(trackingKey);
  }
  return ctx ? ctx.getActiveDownloadForKey(trackingKey) : undefined;
}
