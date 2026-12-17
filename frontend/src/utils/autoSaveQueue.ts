export const AUTO_SAVE_STAGGER_MS = 350;
export const AUTO_SAVE_DEDUPE_WINDOW_MS = 60_000;

export interface AutoSaveFileCandidate {
  name?: string;
  path?: string;
  size?: number;
  uploadedAt?: number;
  senderDeviceId?: string;
}

export interface FilesArrivedDetail {
  files?: AutoSaveFileCandidate[];
  sender?: string;
  senderDeviceId?: string;
}

export interface AutoSaveQueueItem {
  key: string;
  name: string;
  path: string;
  size?: number;
  uploadedAt?: number;
  sender?: string;
  senderDeviceId?: string;
}

export interface AutoSaveQueueStatus {
  isDownloading: boolean;
  activeFileName: string | null;
  pendingCount: number;
  completedInBatch: number;
  totalInBatch: number;
}

export interface AutoSaveDownloadContext {
  item: AutoSaveQueueItem;
  indexInBatch: number;
  totalInBatch: number;
  mobileTurboParallel: boolean;
  skipFilePicker: true;
}

export interface AutoSaveDownloadResult {
  success: boolean;
  mode?: 'parallel' | 'disk' | 'native';
}

export interface AutoSaveQueueControllerOptions {
  getMyDeviceId: () => string;
  getDeviceName: () => string;
  getMobileTurboParallel: () => boolean;
  downloadItem: (ctx: AutoSaveDownloadContext) => Promise<AutoSaveDownloadResult | boolean>;
  onStatusChange?: (status: AutoSaveQueueStatus) => void;
  onBatchComplete?: (summary: { completedCount: number; failedCount: number; totalCount: number }) => void;
  staggerMs?: number;
  dedupeWindowMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export function isSelfUploadedFile(
  file: AutoSaveFileCandidate,
  eventSenderDeviceId: string | undefined,
  eventSender: string | undefined,
  myDeviceId: string,
  deviceName: string
): boolean {
  const effectiveSenderDeviceId = (
    typeof file.senderDeviceId === 'string' && file.senderDeviceId.trim()
      ? file.senderDeviceId.trim()
      : typeof eventSenderDeviceId === 'string' && eventSenderDeviceId.trim()
        ? eventSenderDeviceId.trim()
        : ''
  );

  const cleanMyDeviceId = (myDeviceId || '').trim();
  if (effectiveSenderDeviceId) {
    return Boolean(cleanMyDeviceId && effectiveSenderDeviceId === cleanMyDeviceId);
  }

  // Backward-compatible fallback for external/curl uploaders omitting x-airbridge-device-id
  const cleanSender = (eventSender || '').trim();
  const cleanDeviceName = (deviceName || '').trim();
  if (cleanSender && cleanDeviceName) {
    return cleanSender.toLowerCase() === cleanDeviceName.toLowerCase();
  }
  return false;
}

export function getAutoSaveDedupeKey(file: { path: string; uploadedAt?: number }): string {
  const ts = typeof file.uploadedAt === 'number' && Number.isFinite(file.uploadedAt) ? String(file.uploadedAt) : '';
  return `${file.path}::${ts}`;
}

export interface AutoSaveQueueController {
  enqueue: (detail: FilesArrivedDetail | null | undefined) => number;
  clear: () => void;
  getStatus: () => AutoSaveQueueStatus;
  whenIdle: () => Promise<void>;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

export function createAutoSaveQueueController(
  options: AutoSaveQueueControllerOptions
): AutoSaveQueueController {
  const staggerMs = options.staggerMs ?? AUTO_SAVE_STAGGER_MS;
  const dedupeWindowMs = options.dedupeWindowMs ?? AUTO_SAVE_DEDUPE_WINDOW_MS;
  const nowFn = options.now ?? Date.now;
  const sleepFn = options.sleep ?? defaultSleep;

  const queue: AutoSaveQueueItem[] = [];
  const seenKeys = new Map<string, number>();

  let isDraining = false;
  let activeFileName: string | null = null;
  let completedInBatch = 0;
  let failedInBatch = 0;
  let totalInBatch = 0;
  let drainGeneration = 0;
  let idleResolvers: Array<() => void> = [];

  const emitStatus = () => {
    options.onStatusChange?.(getStatus());
  };

  const getStatus = (): AutoSaveQueueStatus => ({
    isDownloading: isDraining,
    activeFileName,
    pendingCount: queue.length,
    completedInBatch,
    totalInBatch,
  });

  const pruneSeenKeys = (now: number) => {
    for (const [key, seenAt] of seenKeys.entries()) {
      if (now - seenAt > dedupeWindowMs) {
        seenKeys.delete(key);
      }
    }
  };

  const resolveIdleWaiters = () => {
    if (idleResolvers.length === 0) return;
    const waiters = idleResolvers;
    idleResolvers = [];
    for (const resolve of waiters) {
      resolve();
    }
  };

  const drain = async (generation: number) => {
    if (isDraining) return;
    isDraining = true;
    emitStatus();

    try {
      while (queue.length > 0 && generation === drainGeneration) {
        const nextItem = queue.shift()!;
        activeFileName = nextItem.name;
        const indexInBatch = completedInBatch + failedInBatch + 1;
        emitStatus();

        let succeeded = false;
        try {
          const result = await options.downloadItem({
            item: nextItem,
            indexInBatch,
            totalInBatch,
            mobileTurboParallel: options.getMobileTurboParallel(),
            skipFilePicker: true,
          });
          succeeded = typeof result === 'boolean' ? result : Boolean(result?.success);
        } catch {
          succeeded = false;
        }

        if (generation !== drainGeneration) {
          return;
        }

        if (succeeded) {
          completedInBatch += 1;
        } else {
          failedInBatch += 1;
        }

        activeFileName = null;
        emitStatus();

        if (queue.length > 0 && staggerMs > 0) {
          await sleepFn(staggerMs);
        }
      }

      if (generation === drainGeneration && totalInBatch > 0) {
        options.onBatchComplete?.({
          completedCount: completedInBatch,
          failedCount: failedInBatch,
          totalCount: totalInBatch,
        });
      }
    } finally {
      if (generation === drainGeneration) {
        isDraining = false;
        activeFileName = null;
        completedInBatch = 0;
        failedInBatch = 0;
        totalInBatch = 0;
        emitStatus();
        resolveIdleWaiters();
      }
    }
  };

  const enqueue = (detail: FilesArrivedDetail | null | undefined): number => {
    const arrived = Array.isArray(detail?.files) ? detail.files : [];
    if (arrived.length === 0) return 0;

    const now = nowFn();
    pruneSeenKeys(now);

    const myDeviceId = options.getMyDeviceId();
    const deviceName = options.getDeviceName();
    let enqueuedCount = 0;

    for (const file of arrived) {
      if (!file || typeof file.path !== 'string' || !file.path || typeof file.name !== 'string' || !file.name) {
        continue;
      }

      if (isSelfUploadedFile(file, detail?.senderDeviceId, detail?.sender, myDeviceId, deviceName)) {
        continue;
      }

      const key = getAutoSaveDedupeKey({ path: file.path, uploadedAt: file.uploadedAt });
      const prevSeen = seenKeys.get(key);
      if (prevSeen !== undefined && now - prevSeen <= dedupeWindowMs) {
        continue;
      }

      seenKeys.set(key, now);
      queue.push({
        key,
        name: file.name,
        path: file.path,
        size: file.size,
        uploadedAt: file.uploadedAt,
        sender: detail?.sender,
        senderDeviceId: file.senderDeviceId || detail?.senderDeviceId,
      });
      totalInBatch += 1;
      enqueuedCount += 1;
    }

    if (enqueuedCount > 0) {
      emitStatus();
      if (!isDraining) {
        void drain(drainGeneration);
      }
    }

    return enqueuedCount;
  };

  const clear = () => {
    drainGeneration += 1;
    queue.length = 0;
    isDraining = false;
    activeFileName = null;
    completedInBatch = 0;
    failedInBatch = 0;
    totalInBatch = 0;
    emitStatus();
    resolveIdleWaiters();
  };

  const whenIdle = (): Promise<void> => {
    if (!isDraining && queue.length === 0) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      idleResolvers.push(resolve);
    });
  };

  return {
    enqueue,
    clear,
    getStatus,
    whenIdle,
  };
}
