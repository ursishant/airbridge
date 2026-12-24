export interface SequentialPollerDocumentTarget {
  readonly hidden: boolean;
  addEventListener: (type: string, listener: EventListenerOrEventListenerObject) => void;
  removeEventListener: (type: string, listener: EventListenerOrEventListenerObject) => void;
}

export type SequentialPollerTimeoutHandle = ReturnType<typeof globalThis.setTimeout>;

export interface SequentialPollerContext {
  signal: AbortSignal;
  stop: () => void;
}

export interface SequentialPollerOptions {
  intervalMs: number;
  poll: (context: SequentialPollerContext) => Promise<void> | void;
  immediate?: boolean;
  documentTarget?: SequentialPollerDocumentTarget | null;
  setTimeoutFn?: (callback: () => void, ms: number) => SequentialPollerTimeoutHandle;
  clearTimeoutFn?: (id: SequentialPollerTimeoutHandle) => void;
}

export interface SequentialPoller {
  start: () => void;
  stop: () => void;
  triggerNow: () => Promise<void>;
  isRunning: () => boolean;
}

/**
 * Sequential async poller that schedules the next `setTimeout` only after the
 * active poll settles, aborts in-flight requests on `stop()`, and pauses
 * scheduling while the document tab is hidden.
 */
export function createSequentialPoller(options: SequentialPollerOptions): SequentialPoller {
  const {
    intervalMs,
    poll,
    immediate = false,
    documentTarget = typeof document !== 'undefined' ? document : null,
    setTimeoutFn = (callback, ms) => globalThis.setTimeout(callback, ms),
    clearTimeoutFn = (id) => {
      globalThis.clearTimeout(id);
    },
  } = options;

  const safeIntervalMs = Math.max(0, intervalMs);
  let running = false;
  let inFlight = false;
  let generation = 0;
  let timer: SequentialPollerTimeoutHandle | null = null;
  let activeController: AbortController | null = null;
  let listenerAttached = false;

  const clearPendingTimer = () => {
    if (timer !== null) {
      clearTimeoutFn(timer);
      timer = null;
    }
  };

  const scheduleNext = (expectedGen: number) => {
    if (!running || expectedGen !== generation || documentTarget?.hidden || inFlight) {
      return;
    }
    clearPendingTimer();
    timer = setTimeoutFn(() => {
      timer = null;
      if (!running || expectedGen !== generation || documentTarget?.hidden) {
        return;
      }
      void runOnce(expectedGen);
    }, safeIntervalMs);
  };

  const stop = () => {
    if (!running && timer === null && activeController === null && !listenerAttached) {
      return;
    }
    running = false;
    generation += 1;
    clearPendingTimer();
    if (listenerAttached) {
      documentTarget?.removeEventListener('visibilitychange', handleVisibilityChange);
      listenerAttached = false;
    }
    if (activeController) {
      const controller = activeController;
      activeController = null;
      controller.abort();
    }
  };

  const runOnce = async (expectedGen: number): Promise<void> => {
    if (!running || expectedGen !== generation || inFlight || documentTarget?.hidden) {
      return;
    }
    clearPendingTimer();
    inFlight = true;
    const controller = new AbortController();
    activeController = controller;

    try {
      await poll({ signal: controller.signal, stop });
    } catch {
      // Ignore unhandled poll errors and aborts so sequential scheduling remains resilient
    } finally {
      if (activeController === controller) {
        activeController = null;
      }
      if (expectedGen === generation) {
        inFlight = false;
        if (running && !documentTarget?.hidden) {
          scheduleNext(expectedGen);
        }
      }
    }
  };

  const handleVisibilityChange: EventListener = () => {
    if (!running) return;
    if (documentTarget?.hidden) {
      clearPendingTimer();
    } else if (!inFlight) {
      void runOnce(generation);
    }
  };

  const start = () => {
    if (running) return;
    running = true;
    inFlight = false;
    generation += 1;
    const currentGen = generation;

    if (documentTarget && !listenerAttached) {
      documentTarget.addEventListener('visibilitychange', handleVisibilityChange);
      listenerAttached = true;
    }

    if (documentTarget?.hidden) {
      return;
    }

    if (immediate) {
      void runOnce(currentGen);
    } else {
      scheduleNext(currentGen);
    }
  };

  const triggerNow = async (): Promise<void> => {
    if (!running) return;
    await runOnce(generation);
  };

  const isRunning = () => running;

  return { start, stop, triggerNow, isRunning };
}
