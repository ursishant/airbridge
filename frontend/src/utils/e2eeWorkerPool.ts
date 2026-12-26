import { createAbortError } from './download';
import { encryptFileAesGcm } from './e2ee';
import type { E2eeWorkerRequest, E2eeWorkerResponse } from './e2ee.worker';

const DESKTOP_MIN_E2EE_WORKERS = 2;
const DESKTOP_MAX_E2EE_WORKERS = 6;
const MOBILE_MAX_E2EE_WORKERS = 2;
const DEFAULT_IDLE_TIMEOUT_MS = 30_000;

function isMobileE2eeDevice(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    /android|iphone|ipad|ipod|mobile/i.test(navigator.userAgent)
  );
}

/**
 * Returns the maximum number of E2EE Web Workers allowed for the current device:
 * 2 on mobile, and Math.min(6, Math.max(2, hardwareConcurrency)) on desktop.
 */
export function getE2eeWorkerPoolConcurrency(): number {
  if (isMobileE2eeDevice()) {
    return MOBILE_MAX_E2EE_WORKERS;
  }
  const rawCores =
    typeof navigator !== 'undefined' &&
    typeof navigator.hardwareConcurrency === 'number' &&
    Number.isFinite(navigator.hardwareConcurrency)
      ? Math.floor(navigator.hardwareConcurrency)
      : 0;
  return Math.min(DESKTOP_MAX_E2EE_WORKERS, Math.max(DESKTOP_MIN_E2EE_WORKERS, rawCores));
}

export interface EncryptFileInWorkerPoolOptions {
  signal?: AbortSignal;
  plaintextChunkSize?: number;
}

interface PendingEncryptTask {
  id: number;
  file: File;
  passphrase: string;
  plaintextChunkSize?: number;
  signal?: AbortSignal;
  resolve: (file: File) => void;
  reject: (err: unknown) => void;
  cleanupAbort?: () => void;
  settled: boolean;
}

interface PoolWorkerSlot {
  worker: Worker;
  busy: boolean;
  currentTask: PendingEncryptTask | null;
  idleTimer: ReturnType<typeof globalThis.setTimeout> | null;
}

let nextWorkerTaskId = 1;
let workerPoolDisabled = false;
let workerPoolVerified = false;
let idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS;
const workerSlots: PoolWorkerSlot[] = [];
const pendingTasks: PendingEncryptTask[] = [];

/**
 * Configures the idle inactivity timeout after which unused E2EE workers are terminated.
 * Primarily used by tests; passing a non-positive value resets to the default 30s timeout.
 */
export function setE2eeWorkerIdleTimeoutMs(ms: number): void {
  idleTimeoutMs = Number.isFinite(ms) && ms > 0 ? Math.floor(ms) : DEFAULT_IDLE_TIMEOUT_MS;
}

/**
 * Returns the number of currently live pooled E2EE workers (useful for diagnostics and tests).
 */
export function getActiveE2eeWorkerCount(): number {
  return workerSlots.length;
}

function clearSlotIdleTimer(slot: PoolWorkerSlot): void {
  if (slot.idleTimer !== null) {
    globalThis.clearTimeout(slot.idleTimer);
    slot.idleTimer = null;
  }
}

function scheduleSlotIdleTimer(slot: PoolWorkerSlot): void {
  clearSlotIdleTimer(slot);
  if (slot.busy || pendingTasks.length > 0) {
    return;
  }
  const timer = globalThis.setTimeout(() => {
    slot.idleTimer = null;
    if (!slot.busy && pendingTasks.length === 0) {
      removeWorkerSlot(slot);
    }
  }, idleTimeoutMs);
  const maybeTimer = timer as unknown as { unref?: () => void };
  maybeTimer?.unref?.();
  slot.idleTimer = timer;
}

function settleTaskResolve(task: PendingEncryptTask, encryptedFile: File): void {
  if (task.settled) return;
  task.settled = true;
  task.cleanupAbort?.();
  task.resolve(encryptedFile);
}

function settleTaskReject(task: PendingEncryptTask, err: unknown): void {
  if (task.settled) return;
  task.settled = true;
  task.cleanupAbort?.();
  task.reject(err);
}

async function encryptFileOnMainThread(
  file: File,
  passphrase: string,
  plaintextChunkSize?: number,
  signal?: AbortSignal
): Promise<File> {
  if (signal?.aborted) {
    throw createAbortError();
  }
  const encryptedFile = await encryptFileAesGcm(file, passphrase, plaintextChunkSize);
  if (signal?.aborted) {
    throw createAbortError();
  }
  return encryptedFile;
}

function fallbackTaskToMainThread(task: PendingEncryptTask): void {
  if (task.settled) return;
  if (task.signal?.aborted) {
    settleTaskReject(task, createAbortError());
    return;
  }
  task.cleanupAbort?.();
  encryptFileOnMainThread(
    task.file,
    task.passphrase,
    task.plaintextChunkSize,
    task.signal
  ).then(
    (encryptedFile) => settleTaskResolve(task, encryptedFile),
    (err) => settleTaskReject(task, err)
  );
}

function removeWorkerSlot(slot: PoolWorkerSlot): void {
  clearSlotIdleTimer(slot);
  const idx = workerSlots.indexOf(slot);
  if (idx !== -1) {
    workerSlots.splice(idx, 1);
  }
  try {
    slot.worker.terminate();
  } catch {
    // Ignore worker termination errors
  }
}

function drainPendingToMainThread(): void {
  while (pendingTasks.length > 0) {
    const task = pendingTasks.shift()!;
    fallbackTaskToMainThread(task);
  }
}

function spawnWorkerSlot(): PoolWorkerSlot | null {
  if (workerPoolDisabled || typeof Worker !== 'function') {
    return null;
  }

  let worker: Worker;
  try {
    worker = new Worker(new URL('./e2ee.worker.ts', import.meta.url), {
      type: 'module',
    });
  } catch {
    workerPoolDisabled = true;
    return null;
  }

  const slot: PoolWorkerSlot = {
    worker,
    busy: false,
    currentTask: null,
    idleTimer: null,
  };

  worker.addEventListener('message', (event: MessageEvent<E2eeWorkerResponse>) => {
    const data = event.data;
    if (!data) return;

    const task = slot.currentTask;
    if (!task || task.id !== data.id) {
      return;
    }

    slot.busy = false;
    slot.currentTask = null;
    workerPoolVerified = true;

    if (data.type === 'result') {
      const encryptedFile = new File([data.buffer], data.encryptedName, {
        type: 'application/octet-stream',
        lastModified: Date.now(),
      });
      settleTaskResolve(task, encryptedFile);
    } else if (data.name === 'AbortError') {
      settleTaskReject(task, createAbortError());
    } else {
      const error = new Error(data.message || 'E2EE worker error');
      error.name = data.name || 'Error';
      settleTaskReject(task, error);
    }

    pumpWorkerPool();
    if (!slot.busy) {
      scheduleSlotIdleTimer(slot);
    }
  });

  worker.addEventListener('error', () => {
    const failedTask = slot.currentTask;
    const wasUnverified = !workerPoolVerified;
    slot.busy = false;
    slot.currentTask = null;
    removeWorkerSlot(slot);

    if (wasUnverified) {
      workerPoolDisabled = true;
    }

    if (failedTask) {
      fallbackTaskToMainThread(failedTask);
    }

    if (workerPoolDisabled) {
      drainPendingToMainThread();
    } else {
      pumpWorkerPool();
    }
  });

  workerSlots.push(slot);
  return slot;
}

function dispatchTaskToSlot(slot: PoolWorkerSlot, task: PendingEncryptTask): void {
  if (task.settled || task.signal?.aborted) {
    settleTaskReject(task, createAbortError());
    pumpWorkerPool();
    if (!slot.busy) {
      scheduleSlotIdleTimer(slot);
    }
    return;
  }

  clearSlotIdleTimer(slot);
  slot.busy = true;
  slot.currentTask = task;

  const message: E2eeWorkerRequest = {
    type: 'encrypt',
    id: task.id,
    file: task.file,
    passphrase: task.passphrase,
    plaintextChunkSize: task.plaintextChunkSize,
  };

  try {
    slot.worker.postMessage(message);
  } catch {
    slot.busy = false;
    slot.currentTask = null;
    fallbackTaskToMainThread(task);
    pumpWorkerPool();
    if (!slot.busy) {
      scheduleSlotIdleTimer(slot);
    }
  }
}

function pumpWorkerPool(): void {
  const maxWorkers = getE2eeWorkerPoolConcurrency();

  while (pendingTasks.length > 0) {
    if (workerPoolDisabled || typeof Worker !== 'function') {
      drainPendingToMainThread();
      return;
    }

    let slot = workerSlots.find((s) => !s.busy) ?? null;
    if (!slot && workerSlots.length < maxWorkers) {
      slot = spawnWorkerSlot();
    }
    if (!slot) {
      if (workerPoolDisabled) {
        drainPendingToMainThread();
      }
      return;
    }

    const nextTask = pendingTasks.shift()!;
    if (nextTask.settled || nextTask.signal?.aborted) {
      settleTaskReject(nextTask, createAbortError());
      continue;
    }

    dispatchTaskToSlot(slot, nextTask);
  }
}

/**
 * Encrypts a File using ABENC2 inside a bounded pool of module Web Workers.
 * Falls back transparently to main-thread `encryptFileAesGcm` when Web Workers
 * are unavailable or fail to initialize.
 */
export function encryptFileAesGcmInWorkerPool(
  file: File,
  passphrase: string,
  options?: EncryptFileInWorkerPoolOptions
): Promise<File> {
  const signal = options?.signal;
  if (signal?.aborted) {
    return Promise.reject(createAbortError());
  }

  if (workerPoolDisabled || typeof Worker !== 'function') {
    return encryptFileOnMainThread(file, passphrase, options?.plaintextChunkSize, signal);
  }

  return new Promise<File>((resolve, reject) => {
    const task: PendingEncryptTask = {
      id: nextWorkerTaskId++,
      file,
      passphrase,
      plaintextChunkSize: options?.plaintextChunkSize,
      signal,
      resolve,
      reject,
      settled: false,
    };

    if (signal) {
      const onAbort = () => {
        const queuedIdx = pendingTasks.indexOf(task);
        if (queuedIdx !== -1) {
          pendingTasks.splice(queuedIdx, 1);
          settleTaskReject(task, createAbortError());
          return;
        }

        const activeSlot = workerSlots.find((s) => s.currentTask === task);
        if (activeSlot) {
          try {
            const abortMsg: E2eeWorkerRequest = { type: 'abort', id: task.id };
            activeSlot.worker.postMessage(abortMsg);
          } catch {
            // Ignore postMessage errors during abort
          }
        }
        settleTaskReject(task, createAbortError());
      };

      signal.addEventListener('abort', onAbort, { once: true });
      task.cleanupAbort = () => {
        signal.removeEventListener('abort', onAbort);
      };
    }

    pendingTasks.push(task);
    pumpWorkerPool();
  });
}

/**
 * Terminates all pooled E2EE workers and resets pool state.
 * Primarily used by tests and teardown paths.
 */
export function terminateE2eeWorkerPool(): void {
  while (pendingTasks.length > 0) {
    const task = pendingTasks.shift()!;
    settleTaskReject(task, createAbortError());
  }
  while (workerSlots.length > 0) {
    const slot = workerSlots.pop()!;
    clearSlotIdleTimer(slot);
    if (slot.currentTask) {
      settleTaskReject(slot.currentTask, createAbortError());
      slot.currentTask = null;
    }
    slot.busy = false;
    try {
      slot.worker.terminate();
    } catch {
      // Ignore worker termination errors
    }
  }
  workerPoolDisabled = false;
  workerPoolVerified = false;
  idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS;
}
