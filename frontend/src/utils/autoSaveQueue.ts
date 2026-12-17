export interface AutoSaveFileItem {
  path: string;
  name: string;
  size?: number;
}

/**
 * Short stagger delay between sequential auto-save downloads so browsers do not
 * throttle or drop rapid-fire programmatic `<a download>` triggers.
 */
export const AUTO_SAVE_STAGGER_MS = 250;

/**
 * Compares the arrived drop's sender name against the live `deviceName` from
 * `useWebSocket` (case-insensitive, trimmed).
 *
 * Known limitation (frontend-only without backend sender device IDs):
 * Two distinct LAN clients sharing the same default name (such as two `MacBook`
 * or two `iPhone` devices) will still suppress each other's auto-save drops
 * until unique device names or sender device IDs are used.
 */
export function isSelfSender(sender: string | undefined, currentDeviceName: string): boolean {
  const normalizedSender = (sender || '').trim().toLowerCase();
  const normalizedDevice = (currentDeviceName || '').trim().toLowerCase();
  return Boolean(normalizedSender && normalizedDevice && normalizedSender === normalizedDevice);
}

/**
 * Filters an arrived files payload to valid downloadable file descriptors in
 * their original arrival order.
 */
export function extractValidAutoSaveFiles(files: unknown): AutoSaveFileItem[] {
  if (!Array.isArray(files)) return [];
  const valid: AutoSaveFileItem[] = [];
  for (const entry of files) {
    if (
      entry &&
      typeof entry === 'object' &&
      typeof (entry as AutoSaveFileItem).path === 'string' &&
      (entry as AutoSaveFileItem).path.length > 0 &&
      typeof (entry as AutoSaveFileItem).name === 'string' &&
      (entry as AutoSaveFileItem).name.length > 0
    ) {
      const item = entry as AutoSaveFileItem;
      valid.push({
        path: item.path,
        name: item.name,
        size: typeof item.size === 'number' ? item.size : undefined,
      });
    }
  }
  return valid;
}

export interface SequentialDownloadQueueOptions {
  download: (file: AutoSaveFileItem) => Promise<void>;
  isEnabled: () => boolean;
  staggerMs?: number;
}

export interface SequentialDownloadQueue {
  enqueue: (files: AutoSaveFileItem[]) => void;
  clear: () => void;
  dispose: () => void;
  size: () => number;
  isProcessing: () => boolean;
}

/**
 * Creates a sequential FIFO download queue that drains every enqueued file in
 * arrival order with a cancellable stagger delay between consecutive downloads.
 */
export function createSequentialDownloadQueue(
  options: SequentialDownloadQueueOptions
): SequentialDownloadQueue {
  const staggerMs = options.staggerMs ?? AUTO_SAVE_STAGGER_MS;
  const queue: AutoSaveFileItem[] = [];
  let processing = false;
  let disposed = false;
  let staggerTimer: ReturnType<typeof setTimeout> | null = null;
  let staggerResolve: (() => void) | null = null;

  const cancelStagger = () => {
    if (staggerTimer !== null) {
      clearTimeout(staggerTimer);
      staggerTimer = null;
    }
    if (staggerResolve) {
      const resolve = staggerResolve;
      staggerResolve = null;
      resolve();
    }
  };

  const waitStagger = (): Promise<void> => {
    if (staggerMs <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      staggerResolve = resolve;
      staggerTimer = setTimeout(() => {
        staggerTimer = null;
        staggerResolve = null;
        resolve();
      }, staggerMs);
    });
  };

  const drain = async () => {
    if (processing || disposed) return;
    processing = true;
    try {
      while (!disposed && options.isEnabled() && queue.length > 0) {
        const nextFile = queue.shift();
        if (!nextFile) break;
        try {
          await options.download(nextFile);
        } catch {
          // Individual download errors should not stall remaining queued files.
        }
        if (!disposed && options.isEnabled() && queue.length > 0) {
          await waitStagger();
        }
      }
    } finally {
      processing = false;
      if (!disposed && options.isEnabled() && queue.length > 0) {
        void drain();
      }
    }
  };

  return {
    enqueue(files: AutoSaveFileItem[]) {
      if (disposed || !options.isEnabled() || files.length === 0) return;
      queue.push(...files);
      void drain();
    },
    clear() {
      queue.length = 0;
      cancelStagger();
    },
    dispose() {
      disposed = true;
      queue.length = 0;
      cancelStagger();
    },
    size() {
      return queue.length;
    },
    isProcessing() {
      return processing;
    },
  };
}
