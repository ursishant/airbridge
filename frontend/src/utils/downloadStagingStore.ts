export const OPFS_STAGING_DIR = 'airbridge-downloads';
export const DOWNLOAD_STAGING_DB_NAME = 'airbridge-download-staging';
export const DOWNLOAD_STAGING_STORE_NAME = 'downloads';
export const DEFAULT_CHECKPOINT_MAX_AGE_MS = 24 * 60 * 60 * 1000; // 24 hours

export interface DownloadCheckpointRecord {
  id: string;
  filePath: string;
  filename: string;
  fileSize: number;
  chunkSize: number;
  totalRanges: number;
  expectedSha256: string | null;
  completedRangeBitmask: string;
  downloadLeaseToken: string | null;
  trackingKey?: string;
  opfsFileName: string;
  createdAt: number;
  updatedAt: number;
}

export interface OpfsWritableLike {
  write: (data: { type: 'write'; position: number; data: Uint8Array | ArrayBuffer }) => Promise<void>;
  close: () => Promise<void>;
  abort?: () => Promise<void>;
}

export interface OpfsFileHandleLike {
  createWritable: (options?: { keepExistingData?: boolean }) => Promise<OpfsWritableLike>;
  getFile: () => Promise<File | Blob>;
}

export interface DownloadStagingStore {
  canStage: (fileSize: number) => Promise<boolean>;
  saveCheckpoint: (record: DownloadCheckpointRecord) => Promise<void>;
  getCheckpoint: (id: string) => Promise<DownloadCheckpointRecord | null>;
  listCheckpoints: () => Promise<DownloadCheckpointRecord[]>;
  openStagingFileHandle: (opfsFileName: string, create?: boolean) => Promise<OpfsFileHandleLike | null>;
  deleteCheckpoint: (id: string) => Promise<void>;
  pruneExpiredCheckpoints: (maxAgeMs?: number, now?: number) => Promise<number>;
}

export function createRangeBitmask(totalRanges: number): string {
  if (!Number.isInteger(totalRanges) || totalRanges <= 0) return '';
  const byteLength = Math.ceil(totalRanges / 8);
  return '00'.repeat(byteLength);
}

function decodeBitmaskBytes(bitmask: string, totalRanges: number): Uint8Array {
  const expectedBytes = Math.ceil(Math.max(0, totalRanges) / 8);
  const bytes = new Uint8Array(expectedBytes);
  if (!bitmask || expectedBytes === 0) return bytes;
  const maxChars = Math.min(bitmask.length, expectedBytes * 2);
  for (let i = 0; i + 1 < maxChars; i += 2) {
    const byteVal = Number.parseInt(bitmask.slice(i, i + 2), 16);
    bytes[i >> 1] = Number.isNaN(byteVal) ? 0 : byteVal;
  }
  return bytes;
}

function encodeBitmaskBytes(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

export function isRangeBitSet(bitmask: string, index: number, totalRanges: number): boolean {
  if (!Number.isInteger(index) || index < 0 || index >= totalRanges) return false;
  const byteIndex = index >> 3;
  const charOffset = byteIndex * 2;
  if (charOffset + 2 > bitmask.length) return false;
  const byteVal = Number.parseInt(bitmask.slice(charOffset, charOffset + 2), 16);
  if (Number.isNaN(byteVal)) return false;
  return (byteVal & (1 << (index & 7))) !== 0;
}

export function setRangeBit(bitmask: string, index: number, totalRanges: number): string {
  if (!Number.isInteger(index) || index < 0 || index >= totalRanges) return bitmask;
  const bytes = decodeBitmaskBytes(bitmask, totalRanges);
  bytes[index >> 3] |= 1 << (index & 7);
  return encodeBitmaskBytes(bytes);
}

export function countSetRangeBits(bitmask: string, totalRanges: number): number {
  if (!bitmask || totalRanges <= 0) return 0;
  let count = 0;
  for (let i = 0; i < totalRanges; i++) {
    if (isRangeBitSet(bitmask, i, totalRanges)) {
      count++;
    }
  }
  return count;
}

export function computeCompletedBytes(
  bitmask: string,
  totalRanges: number,
  chunkSize: number,
  fileSize: number
): number {
  if (!bitmask || totalRanges <= 0 || chunkSize <= 0 || fileSize <= 0) return 0;
  let completed = 0;
  for (let i = 0; i < totalRanges; i++) {
    if (!isRangeBitSet(bitmask, i, totalRanges)) continue;
    const start = i * chunkSize;
    const end = Math.min(fileSize - 1, start + chunkSize - 1);
    if (end >= start) {
      completed += end - start + 1;
    }
  }
  return Math.min(fileSize, completed);
}

export function sanitizeOpfsFileName(id: string): string {
  const cleaned = id.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 96);
  return `dl_${cleaned || 'part'}.part`;
}

export function computeQuotaSafetyMargin(fileSize: number): number {
  return Math.min(64 * 1024 * 1024, Math.max(8 * 1024 * 1024, Math.ceil(fileSize * 0.05)));
}

function isBrowserOpfsAvailable(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    Boolean(navigator.storage) &&
    typeof navigator.storage.getDirectory === 'function' &&
    typeof indexedDB !== 'undefined'
  );
}

async function openStagingDb(): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DOWNLOAD_STAGING_DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(DOWNLOAD_STAGING_STORE_NAME)) {
        db.createObjectStore(DOWNLOAD_STAGING_STORE_NAME, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Failed to open download staging IndexedDB'));
  });
}

async function withStore<T>(
  mode: IDBTransactionMode,
  fn: (store: IDBObjectStore) => IDBRequest<T>
): Promise<T> {
  const db = await openStagingDb();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(DOWNLOAD_STAGING_STORE_NAME, mode);
      const store = tx.objectStore(DOWNLOAD_STAGING_STORE_NAME);
      const request = fn(store);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error('IndexedDB operation failed'));
    });
  } finally {
    db.close();
  }
}

async function getOpfsStagingDirectory(create = true): Promise<FileSystemDirectoryHandle | null> {
  if (!isBrowserOpfsAvailable()) return null;
  try {
    const root = await navigator.storage.getDirectory();
    return await root.getDirectoryHandle(OPFS_STAGING_DIR, { create });
  } catch {
    return null;
  }
}

export function createBrowserDownloadStagingStore(): DownloadStagingStore {
  const canStage = async (fileSize: number): Promise<boolean> => {
    if (!Number.isFinite(fileSize) || fileSize <= 0) return false;
    if (!isBrowserOpfsAvailable()) return false;

    try {
      if (typeof navigator.storage.estimate === 'function') {
        const estimate = await navigator.storage.estimate();
        const quota = Number(estimate?.quota);
        const usage = Number(estimate?.usage ?? 0);
        if (Number.isFinite(quota) && quota > 0 && Number.isFinite(usage) && usage >= 0) {
          const freeBytes = Math.max(0, quota - usage);
          if (freeBytes < fileSize + computeQuotaSafetyMargin(fileSize)) {
            return false;
          }
        }
      }
      const dir = await getOpfsStagingDirectory(true);
      return Boolean(dir);
    } catch {
      return false;
    }
  };

  const saveCheckpoint = async (record: DownloadCheckpointRecord): Promise<void> => {
    if (!isBrowserOpfsAvailable()) return;
    await withStore('readwrite', (store) => store.put({ ...record }));
  };

  const getCheckpoint = async (id: string): Promise<DownloadCheckpointRecord | null> => {
    if (!isBrowserOpfsAvailable()) return null;
    try {
      const result = await withStore<DownloadCheckpointRecord | undefined>('readonly', (store) =>
        store.get(id)
      );
      return result ?? null;
    } catch {
      return null;
    }
  };

  const listCheckpoints = async (): Promise<DownloadCheckpointRecord[]> => {
    if (!isBrowserOpfsAvailable()) return [];
    try {
      const records = await withStore<DownloadCheckpointRecord[]>('readonly', (store) =>
        store.getAll()
      );
      return (Array.isArray(records) ? records : []).sort((a, b) => b.updatedAt - a.updatedAt);
    } catch {
      return [];
    }
  };

  const openStagingFileHandle = async (
    opfsFileName: string,
    create = true
  ): Promise<OpfsFileHandleLike | null> => {
    const dir = await getOpfsStagingDirectory(create);
    if (!dir) return null;
    try {
      const handle = await dir.getFileHandle(opfsFileName, { create });
      return handle as unknown as OpfsFileHandleLike;
    } catch {
      return null;
    }
  };

  const deleteOpfsFile = async (opfsFileName: string): Promise<void> => {
    const dir = await getOpfsStagingDirectory(false);
    if (!dir) return;
    try {
      await dir.removeEntry(opfsFileName);
    } catch {
      // File may already be deleted
    }
  };

  const deleteCheckpoint = async (id: string): Promise<void> => {
    if (!isBrowserOpfsAvailable()) return;
    const existing = await getCheckpoint(id);
    if (existing?.opfsFileName) {
      await deleteOpfsFile(existing.opfsFileName);
    }
    try {
      await withStore('readwrite', (store) => store.delete(id));
    } catch {
      // Ignore cleanup errors
    }
  };

  const pruneExpiredCheckpoints = async (
    maxAgeMs = DEFAULT_CHECKPOINT_MAX_AGE_MS,
    now = Date.now()
  ): Promise<number> => {
    if (!isBrowserOpfsAvailable()) return 0;
    const records = await listCheckpoints();
    const activeOpfsNames = new Set<string>();
    let pruned = 0;

    for (const record of records) {
      const ageMs = now - (record.updatedAt || record.createdAt || 0);
      if (ageMs >= maxAgeMs) {
        await deleteCheckpoint(record.id);
        pruned++;
      } else if (record.opfsFileName) {
        activeOpfsNames.add(record.opfsFileName);
      }
    }

    // Remove any orphaned OPFS files that no longer have an IndexedDB checkpoint
    const dir = await getOpfsStagingDirectory(false);
    if (dir && typeof (dir as unknown as { entries?: () => AsyncIterable<[string, FileSystemHandle]> }).entries === 'function') {
      try {
        const iterable = (dir as unknown as { entries: () => AsyncIterable<[string, FileSystemHandle]> }).entries();
        for await (const [name] of iterable) {
          if (!activeOpfsNames.has(name)) {
            await deleteOpfsFile(name);
          }
        }
      } catch {
        // Ignore directory iteration errors
      }
    }

    return pruned;
  };

  return {
    canStage,
    saveCheckpoint,
    getCheckpoint,
    listCheckpoints,
    openStagingFileHandle,
    deleteCheckpoint,
    pruneExpiredCheckpoints,
  };
}

let sharedStagingStore: DownloadStagingStore | null = null;

export function getSharedDownloadStagingStore(): DownloadStagingStore {
  if (!sharedStagingStore) {
    sharedStagingStore = createBrowserDownloadStagingStore();
  }
  return sharedStagingStore;
}

export interface InMemoryStagingStoreOptions {
  available?: boolean;
  freeQuotaBytes?: number;
}

export interface InMemoryDownloadStagingStore extends DownloadStagingStore {
  readonly files: Map<string, Uint8Array>;
  readonly records: Map<string, DownloadCheckpointRecord>;
}

/**
 * In-memory OPFS + IndexedDB staging store for deterministic Node.js unit tests.
 */
export function createInMemoryDownloadStagingStore(
  options: InMemoryStagingStoreOptions = {}
): InMemoryDownloadStagingStore {
  const available = options.available ?? true;
  const freeQuotaBytes = options.freeQuotaBytes ?? Number.POSITIVE_INFINITY;
  const files = new Map<string, Uint8Array>();
  const records = new Map<string, DownloadCheckpointRecord>();

  const canStage = async (fileSize: number): Promise<boolean> => {
    if (!available || !Number.isFinite(fileSize) || fileSize <= 0) return false;
    if (Number.isFinite(freeQuotaBytes)) {
      return freeQuotaBytes >= fileSize + computeQuotaSafetyMargin(fileSize);
    }
    return true;
  };

  const saveCheckpoint = async (record: DownloadCheckpointRecord): Promise<void> => {
    records.set(record.id, { ...record });
  };

  const getCheckpoint = async (id: string): Promise<DownloadCheckpointRecord | null> => {
    const rec = records.get(id);
    return rec ? { ...rec } : null;
  };

  const listCheckpoints = async (): Promise<DownloadCheckpointRecord[]> => {
    return Array.from(records.values())
      .map((r) => ({ ...r }))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  };

  const openStagingFileHandle = async (
    opfsFileName: string,
    create = true
  ): Promise<OpfsFileHandleLike | null> => {
    if (!available) return null;
    if (!files.has(opfsFileName)) {
      if (!create) return null;
      files.set(opfsFileName, new Uint8Array(0));
    }
    return {
      createWritable: async (opts?: { keepExistingData?: boolean }): Promise<OpfsWritableLike> => {
        const existingBytes = opts?.keepExistingData ? files.get(opfsFileName) : undefined;
        let buffer = existingBytes ? new Uint8Array(existingBytes) : new Uint8Array(0);
        return {
          write: async ({ position, data }) => {
            const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
            const needed = position + bytes.byteLength;
            if (needed > buffer.byteLength) {
              const resized = new Uint8Array(needed);
              resized.set(buffer, 0);
              buffer = resized;
            }
            buffer.set(bytes, position);
            files.set(opfsFileName, new Uint8Array(buffer));
          },
          close: async () => {
            files.set(opfsFileName, new Uint8Array(buffer));
          },
          abort: async () => {
            // Keep previously committed writes intact unless explicitly deleted
          },
        };
      },
      getFile: async (): Promise<Blob> => {
        const bytes = files.get(opfsFileName) || new Uint8Array(0);
        const copy = new Uint8Array(bytes.byteLength);
        copy.set(bytes);
        return new Blob([copy], { type: 'application/octet-stream' });
      },
    };
  };

  const deleteCheckpoint = async (id: string): Promise<void> => {
    const existing = records.get(id);
    if (existing?.opfsFileName) {
      files.delete(existing.opfsFileName);
    }
    records.delete(id);
  };

  const pruneExpiredCheckpoints = async (
    maxAgeMs = DEFAULT_CHECKPOINT_MAX_AGE_MS,
    now = Date.now()
  ): Promise<number> => {
    let pruned = 0;
    const activeNames = new Set<string>();
    for (const [id, rec] of Array.from(records.entries())) {
      const ageMs = now - (rec.updatedAt || rec.createdAt || 0);
      if (ageMs >= maxAgeMs) {
        await deleteCheckpoint(id);
        pruned++;
      } else {
        activeNames.add(rec.opfsFileName);
      }
    }
    for (const name of Array.from(files.keys())) {
      if (!activeNames.has(name)) {
        files.delete(name);
      }
    }
    return pruned;
  };

  return {
    files,
    records,
    canStage,
    saveCheckpoint,
    getCheckpoint,
    listCheckpoints,
    openStagingFileHandle,
    deleteCheckpoint,
    pruneExpiredCheckpoints,
  };
}
