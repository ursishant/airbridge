import { createAbortError } from './abortError.ts';

export interface AbortableWaiter {
  waitUntil: (
    predicate: () => boolean,
    timeoutMs?: number,
    timeoutMessage?: string
  ) => Promise<void>;
  notify: () => void;
  clear: () => void;
}

const DEFAULT_TIMEOUT_MESSAGE = 'Timed out waiting for condition';

export function createAbortableWaiter(signal: AbortSignal): AbortableWaiter {
  const waiters = new Set<() => void>();

  const notify = (): void => {
    for (const wake of Array.from(waiters)) {
      wake();
    }
  };

  const waitUntil = (
    predicate: () => boolean,
    timeoutMs?: number,
    timeoutMessage = DEFAULT_TIMEOUT_MESSAGE
  ): Promise<void> => {
    if (predicate()) return Promise.resolve();
    if (signal.aborted) return Promise.reject(createAbortError());

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;

      const cleanup = () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        signal.removeEventListener('abort', onAbort);
        waiters.delete(check);
      };

      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(createAbortError());
      };

      const check = () => {
        if (settled) return;
        if (signal.aborted) {
          onAbort();
          return;
        }
        if (predicate()) {
          settled = true;
          cleanup();
          resolve();
        }
      };

      if (timeoutMs !== undefined && timeoutMs > 0) {
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(new Error(timeoutMessage));
        }, timeoutMs);
      }

      signal.addEventListener('abort', onAbort, { once: true });
      waiters.add(check);
    });
  };

  const clear = (): void => {
    waiters.clear();
  };

  return { waitUntil, notify, clear };
}
