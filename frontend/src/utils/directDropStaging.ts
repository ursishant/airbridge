/**
 * Receiver-side staging for resumable WebRTC DataChannel transfers.
 *
 * Keyed by `(transferId, fileId)` (with secondary lookup by `fileId` for batch retries):
 * 1. Origin Private File System (OPFS) when available and within storage quota headroom.
 * 2. IndexedDB (`airbridge-direct-drop-staging`) fallback when OPFS is unavailable or blocked.
 * 3. In-memory fallback (`recvChunksRef`) when both OPFS and IndexedDB are unavailable or
 *    exceed browser storage quotas — reporting `isPersistent = false` so disconnect restarts from 0.
 */

export const DIRECT_DROP_OPFS_DIR = 'airbridge-direct-drop-staging';
export const DIRECT_DROP_IDB_NAME = 'airbridge-direct-drop-staging';
export const DIRECT_DROP_IDB_STORE = 'chunks';
export const DIRECT_DROP_QUOTA_MIN_HEADROOM_BYTES = 16 * 1024 * 1024; // 16 MiB safety floor
export const DIRECT_DROP_QUOTA_HEADROOM_RATIO = 0.1;
const STREAM_READ_SLICE_BYTES = 512 * 1024;

export type DirectDropStagingBackend = 'opfs' | 'indexeddb' | 'memory';

export interface StagingOpfsWritableLike {
  write: (
    data: { type: 'write'; position: number; data: Uint8Array } | Uint8Array | ArrayBuffer
  ) => Promise<void>;
  truncate?: (size: number) => Promise<void>;
  close: () => Promise<void>;
  abort?: () => Promise<void>;
}

export interface StagingOpfsFileHandleLike {
  createWritable?: (options?: { keepExistingData?: boolean }) => Promise<StagingOpfsWritableLike>;
  getFile: () => Promise<Blob>;
}

export interface StagingOpfsDirectoryLike {
  getDirectoryHandle: (
    name: string,
    options?: { create?: boolean }
  ) => Promise<StagingOpfsDirectoryLike>;
  getFileHandle: (
    name: string,
    options?: { create?: boolean }
  ) => Promise<StagingOpfsFileHandleLike>;
  removeEntry: (name: string, options?: { recursive?: boolean }) => Promise<void>;
}

export interface StagingStorageManagerLike {
  getDirectory?: () => Promise<StagingOpfsDirectoryLike>;
  estimate?: () => Promise<{ quota?: number; usage?: number }>;
}

export interface StagingEnvironment {
  storage?: StagingStorageManagerLike | null;
  indexedDB?: IDBFactory | null;
}

export interface ReceiverStagingEntry {
  readonly key: string;
  readonly transferId: string;
  readonly fileId: string;
  readonly backend: DirectDropStagingBackend;
  readonly isPersistent: boolean;
  readonly receivedBytes: number;
  appendChunk: (chunk: ArrayBuffer) => Promise<void>;
  flush: () => Promise<void>;
  resetToZero: () => Promise<void>;
  toReadableStream: () => Promise<ReadableStream<Uint8Array>>;
  readChunks: () => Promise<ArrayBuffer[]>;
  delete: () => Promise<void>;
}

export function makeStagingKey(transferId: string, fileId?: string): string {
  const safeTransfer = String(transferId || 'default').replace(/[^a-zA-Z0-9._-]/g, '_');
  const safeFile = String(fileId || 'single').replace(/[^a-zA-Z0-9._-]/g, '_');
  return `${safeTransfer}__${safeFile}`;
}

export function isQuotaError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = 'name' in err ? String((err as { name?: unknown }).name) : '';
  const message = 'message' in err ? String((err as { message?: unknown }).message) : '';
  return (
    name === 'QuotaExceededError' ||
    name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
    /quota/i.test(message)
  );
}

function getDefaultStorage(): StagingStorageManagerLike | null {
  if (typeof navigator === 'undefined') return null;
  return (navigator as Navigator & { storage?: StagingStorageManagerLike }).storage ?? null;
}

function getDefaultIndexedDB(): IDBFactory | null {
  if (typeof indexedDB === 'undefined') return null;
  return indexedDB;
}

async function hasOpfsQuota(
  storage: StagingStorageManagerLike | null,
  expectedSize: number
): Promise<boolean> {
  if (!storage || typeof storage.getDirectory !== 'function') return false;
  if (typeof storage.estimate === 'function' && expectedSize > 0) {
    try {
      const est = await storage.estimate();
      const quota = est?.quota;
      const usage = typeof est?.usage === 'number' && Number.isFinite(est.usage) ? est.usage : 0;
      if (typeof quota === 'number' && Number.isFinite(quota) && quota > 0) {
        const headroom = Math.max(
          DIRECT_DROP_QUOTA_MIN_HEADROOM_BYTES,
          Math.ceil(expectedSize * DIRECT_DROP_QUOTA_HEADROOM_RATIO)
        );
        if (Math.max(0, quota - usage) < expectedSize + headroom) {
          return false;
        }
      }
    } catch {
      return false;
    }
  }
  return true;
}

class MemoryStagingEntry implements ReceiverStagingEntry {
  readonly key: string;
  readonly transferId: string;
  readonly fileId: string;
  readonly backend: DirectDropStagingBackend = 'memory';
  readonly isPersistent = false;
  private readonly chunksRef: { current: ArrayBuffer[] };
  private bytes = 0;

  constructor(
    key: string,
    transferId: string,
    fileId: string,
    chunksRef: { current: ArrayBuffer[] }
  ) {
    this.key = key;
    this.transferId = transferId;
    this.fileId = fileId;
    this.chunksRef = chunksRef;
    this.chunksRef.current = [];
  }

  get receivedBytes(): number {
    return this.bytes;
  }

  async appendChunk(chunk: ArrayBuffer): Promise<void> {
    this.chunksRef.current.push(chunk);
    this.bytes += chunk.byteLength;
  }

  async flush(): Promise<void> {
    // In-memory writes are synchronous
  }

  async resetToZero(): Promise<void> {
    this.chunksRef.current = [];
    this.bytes = 0;
  }

  async readChunks(): Promise<ArrayBuffer[]> {
    return [...this.chunksRef.current];
  }

  async toReadableStream(): Promise<ReadableStream<Uint8Array>> {
    const chunks = [...this.chunksRef.current];
    let idx = 0;
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        if (idx >= chunks.length) {
          controller.close();
          return;
        }
        const next = chunks[idx++];
        controller.enqueue(new Uint8Array(next));
      },
    });
  }

  async delete(): Promise<void> {
    this.chunksRef.current = [];
    this.bytes = 0;
  }
}

class OpfsStagingEntry implements ReceiverStagingEntry {
  readonly key: string;
  readonly transferId: string;
  readonly fileId: string;
  readonly backend: DirectDropStagingBackend = 'opfs';
  private _isPersistent = true;
  private readonly dir: StagingOpfsDirectoryLike;
  private readonly fileName: string;
  private fileHandle: StagingOpfsFileHandleLike;
  private writable: StagingOpfsWritableLike | null = null;
  private writeChain: Promise<void> = Promise.resolve();
  private bytes = 0;
  private readonly fallbackChunksRef: { current: ArrayBuffer[] };
  private fallenBack = false;

  constructor(
    key: string,
    transferId: string,
    fileId: string,
    dir: StagingOpfsDirectoryLike,
    fileName: string,
    fileHandle: StagingOpfsFileHandleLike,
    fallbackChunksRef: { current: ArrayBuffer[] }
  ) {
    this.key = key;
    this.transferId = transferId;
    this.fileId = fileId;
    this.dir = dir;
    this.fileName = fileName;
    this.fileHandle = fileHandle;
    this.fallbackChunksRef = fallbackChunksRef;
  }

  get isPersistent(): boolean {
    return this._isPersistent;
  }

  get receivedBytes(): number {
    return this.bytes;
  }

  private async ensureWritable(): Promise<StagingOpfsWritableLike> {
    if (this.writable) return this.writable;
    if (typeof this.fileHandle.createWritable !== 'function') {
      throw new Error('OPFS createWritable is unavailable');
    }
    this.writable = await this.fileHandle.createWritable({ keepExistingData: this.bytes > 0 });
    return this.writable;
  }

  appendChunk(chunk: ArrayBuffer): Promise<void> {
    const task = this.writeChain.then(async () => {
      if (this.fallenBack) {
        this.fallbackChunksRef.current.push(chunk);
        this.bytes += chunk.byteLength;
        return;
      }
      try {
        const w = await this.ensureWritable();
        await w.write({
          type: 'write',
          position: this.bytes,
          data: new Uint8Array(chunk),
        });
        this.bytes += chunk.byteLength;
      } catch (err) {
        if (isQuotaError(err)) {
          await this.fallbackToMemory(chunk);
          return;
        }
        throw err;
      }
    });
    this.writeChain = task.catch(() => {});
    return task;
  }

  private async fallbackToMemory(pendingChunk: ArrayBuffer): Promise<void> {
    this.fallenBack = true;
    this._isPersistent = false;
    const preserved: ArrayBuffer[] = [];
    try {
      if (this.writable) {
        await this.writable.close().catch(() => {});
        this.writable = null;
      }
      if (this.bytes > 0) {
        const existingBlob = await this.fileHandle.getFile();
        if (existingBlob.size > 0) {
          preserved.push(await existingBlob.arrayBuffer());
        }
      }
    } catch {
      // Ignore read errors during quota fallback
    }
    await this.dir.removeEntry(this.fileName).catch(() => {});
    preserved.push(pendingChunk);
    this.fallbackChunksRef.current = preserved;
    this.bytes = preserved.reduce((sum, b) => sum + b.byteLength, 0);
  }

  async flush(): Promise<void> {
    await this.writeChain;
    if (!this.fallenBack && this.writable) {
      const w = this.writable;
      this.writable = null;
      await w.close();
    }
  }

  async resetToZero(): Promise<void> {
    await this.flush().catch(() => {});
    if (this.fallenBack) {
      this.fallbackChunksRef.current = [];
      this.bytes = 0;
      return;
    }
    if (typeof this.fileHandle.createWritable === 'function') {
      const w = await this.fileHandle.createWritable({ keepExistingData: false });
      await w.close();
    }
    this.bytes = 0;
  }

  async readChunks(): Promise<ArrayBuffer[]> {
    await this.flush();
    if (this.fallenBack) {
      return [...this.fallbackChunksRef.current];
    }
    const blob = await this.fileHandle.getFile();
    if (blob.size === 0) return [];
    return [await blob.arrayBuffer()];
  }

  async toReadableStream(): Promise<ReadableStream<Uint8Array>> {
    await this.flush();
    if (this.fallenBack) {
      const chunks = [...this.fallbackChunksRef.current];
      let idx = 0;
      return new ReadableStream<Uint8Array>({
        pull(controller) {
          if (idx >= chunks.length) {
            controller.close();
            return;
          }
          controller.enqueue(new Uint8Array(chunks[idx++]));
        },
      });
    }
    const blob = await this.fileHandle.getFile();
    if (typeof blob.stream === 'function') {
      return blob.stream() as ReadableStream<Uint8Array>;
    }
    let offset = 0;
    const total = blob.size;
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (offset >= total) {
          controller.close();
          return;
        }
        const end = Math.min(total, offset + STREAM_READ_SLICE_BYTES);
        const buf = await blob.slice(offset, end).arrayBuffer();
        offset = end;
        controller.enqueue(new Uint8Array(buf));
      },
    });
  }

  async delete(): Promise<void> {
    await this.writeChain.catch(() => {});
    if (this.writable) {
      const w = this.writable;
      this.writable = null;
      await (w.abort ? w.abort() : w.close()).catch(() => {});
    }
    this.fallbackChunksRef.current = [];
    this.bytes = 0;
    await this.dir.removeEntry(this.fileName).catch(() => {});
  }
}

interface IdbChunkRecord {
  id: string;
  key: string;
  seq: number;
  data: ArrayBuffer;
}

function openStagingIdb(idb: IDBFactory): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const req = idb.open(DIRECT_DROP_IDB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(DIRECT_DROP_IDB_STORE)) {
        const store = db.createObjectStore(DIRECT_DROP_IDB_STORE, { keyPath: 'id' });
        store.createIndex('by_key', 'key', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('Failed to open IndexedDB staging'));
  });
}

class IndexedDbStagingEntry implements ReceiverStagingEntry {
  readonly key: string;
  readonly transferId: string;
  readonly fileId: string;
  readonly backend: DirectDropStagingBackend = 'indexeddb';
  private _isPersistent = true;
  private readonly db: IDBDatabase;
  private writeChain: Promise<void> = Promise.resolve();
  private seq = 0;
  private bytes = 0;
  private readonly fallbackChunksRef: { current: ArrayBuffer[] };
  private fallenBack = false;

  constructor(
    key: string,
    transferId: string,
    fileId: string,
    db: IDBDatabase,
    fallbackChunksRef: { current: ArrayBuffer[] }
  ) {
    this.key = key;
    this.transferId = transferId;
    this.fileId = fileId;
    this.db = db;
    this.fallbackChunksRef = fallbackChunksRef;
  }

  get isPersistent(): boolean {
    return this._isPersistent;
  }

  get receivedBytes(): number {
    return this.bytes;
  }

  private putRecord(record: IdbChunkRecord): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const tx = this.db.transaction(DIRECT_DROP_IDB_STORE, 'readwrite');
      const store = tx.objectStore(DIRECT_DROP_IDB_STORE);
      store.put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('IndexedDB write failed'));
      tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
    });
  }

  private getAllRecords(): Promise<IdbChunkRecord[]> {
    return new Promise<IdbChunkRecord[]>((resolve, reject) => {
      const tx = this.db.transaction(DIRECT_DROP_IDB_STORE, 'readonly');
      const store = tx.objectStore(DIRECT_DROP_IDB_STORE);
      const index = store.index('by_key');
      const req = index.getAll(this.key);
      req.onsuccess = () => {
        const records = (req.result as IdbChunkRecord[]) || [];
        records.sort((a, b) => a.seq - b.seq);
        resolve(records);
      };
      req.onerror = () => reject(req.error ?? new Error('IndexedDB read failed'));
    });
  }

  private deleteAllRecords(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const tx = this.db.transaction(DIRECT_DROP_IDB_STORE, 'readwrite');
      const store = tx.objectStore(DIRECT_DROP_IDB_STORE);
      const index = store.index('by_key');
      const req = index.getAllKeys(this.key);
      req.onsuccess = () => {
        for (const primaryKey of req.result || []) {
          store.delete(primaryKey);
        }
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('IndexedDB delete failed'));
      tx.onabort = () => reject(tx.error ?? new Error('IndexedDB delete aborted'));
    });
  }

  appendChunk(chunk: ArrayBuffer): Promise<void> {
    const task = this.writeChain.then(async () => {
      if (this.fallenBack) {
        this.fallbackChunksRef.current.push(chunk);
        this.bytes += chunk.byteLength;
        return;
      }
      const seq = this.seq++;
      try {
        await this.putRecord({
          id: `${this.key}:${seq}`,
          key: this.key,
          seq,
          data: chunk,
        });
        this.bytes += chunk.byteLength;
      } catch (err) {
        if (isQuotaError(err)) {
          await this.fallbackToMemory(chunk);
          return;
        }
        throw err;
      }
    });
    this.writeChain = task.catch(() => {});
    return task;
  }

  private async fallbackToMemory(pendingChunk: ArrayBuffer): Promise<void> {
    this.fallenBack = true;
    this._isPersistent = false;
    const preserved: ArrayBuffer[] = [];
    try {
      const records = await this.getAllRecords();
      for (const rec of records) {
        preserved.push(rec.data);
      }
    } catch {
      // ignore read errors on quota fallback
    }
    await this.deleteAllRecords().catch(() => {});
    preserved.push(pendingChunk);
    this.fallbackChunksRef.current = preserved;
    this.bytes = preserved.reduce((sum, b) => sum + b.byteLength, 0);
  }

  async flush(): Promise<void> {
    await this.writeChain;
  }

  async resetToZero(): Promise<void> {
    await this.flush().catch(() => {});
    this.seq = 0;
    this.bytes = 0;
    if (this.fallenBack) {
      this.fallbackChunksRef.current = [];
      return;
    }
    await this.deleteAllRecords().catch(() => {});
  }

  async readChunks(): Promise<ArrayBuffer[]> {
    await this.flush();
    if (this.fallenBack) {
      return [...this.fallbackChunksRef.current];
    }
    const records = await this.getAllRecords();
    return records.map((r) => r.data);
  }

  async toReadableStream(): Promise<ReadableStream<Uint8Array>> {
    const chunks = await this.readChunks();
    let idx = 0;
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        if (idx >= chunks.length) {
          controller.close();
          return;
        }
        controller.enqueue(new Uint8Array(chunks[idx++]));
      },
    });
  }

  async delete(): Promise<void> {
    await this.writeChain.catch(() => {});
    this.fallbackChunksRef.current = [];
    this.seq = 0;
    this.bytes = 0;
    await this.deleteAllRecords().catch(() => {});
  }
}

export class DirectDropStagingStore {
  private readonly entries = new Map<string, ReceiverStagingEntry>();
  private readonly byFileId = new Map<string, ReceiverStagingEntry>();
  private readonly env: StagingEnvironment;
  private idbPromise: Promise<IDBDatabase | null> | null = null;

  constructor(env: StagingEnvironment = {}) {
    this.env = env;
  }

  private getStorage(): StagingStorageManagerLike | null {
    return this.env.storage !== undefined ? this.env.storage : getDefaultStorage();
  }

  private getIndexedDB(): IDBFactory | null {
    return this.env.indexedDB !== undefined ? this.env.indexedDB : getDefaultIndexedDB();
  }

  private async getIdbDatabase(): Promise<IDBDatabase | null> {
    const idb = this.getIndexedDB();
    if (!idb) return null;
    if (!this.idbPromise) {
      this.idbPromise = openStagingIdb(idb).catch(() => null);
    }
    return this.idbPromise;
  }

  get(transferId: string, fileId?: string): ReceiverStagingEntry | undefined {
    const key = makeStagingKey(transferId, fileId);
    const direct = this.entries.get(key);
    if (direct) return direct;
    if (fileId) {
      return this.byFileId.get(fileId);
    }
    return undefined;
  }

  getByFileId(fileId: string): ReceiverStagingEntry | undefined {
    if (!fileId) return undefined;
    return this.byFileId.get(fileId);
  }

  async getOrCreate(options: {
    transferId: string;
    fileId?: string;
    expectedSize: number;
    recvChunksRef: { current: ArrayBuffer[] };
  }): Promise<ReceiverStagingEntry> {
    const { transferId, fileId = 'single', expectedSize, recvChunksRef } = options;
    const existing = this.get(transferId, fileId);
    if (existing) {
      return existing;
    }

    const key = makeStagingKey(transferId, fileId);
    let entry: ReceiverStagingEntry | null = null;

    // 1. Try OPFS
    const storage = this.getStorage();
    if (await hasOpfsQuota(storage, expectedSize)) {
      try {
        const root = await storage!.getDirectory!();
        const dir = await root.getDirectoryHandle(DIRECT_DROP_OPFS_DIR, { create: true });
        const fileName = `${key}.part`;
        const fileHandle = await dir.getFileHandle(fileName, { create: true });
        if (typeof fileHandle.createWritable === 'function') {
          entry = new OpfsStagingEntry(
            key,
            transferId,
            fileId,
            dir,
            fileName,
            fileHandle,
            recvChunksRef
          );
        }
      } catch {
        entry = null;
      }
    }

    // 2. Try IndexedDB
    if (!entry) {
      const db = await this.getIdbDatabase();
      if (db) {
        entry = new IndexedDbStagingEntry(key, transferId, fileId, db, recvChunksRef);
      }
    }

    // 3. Fallback to in-memory recvChunksRef
    if (!entry) {
      entry = new MemoryStagingEntry(key, transferId, fileId, recvChunksRef);
    }

    this.entries.set(key, entry);
    if (fileId && fileId !== 'single') {
      this.byFileId.set(fileId, entry);
    }
    return entry;
  }

  async deleteEntry(transferId: string, fileId?: string): Promise<void> {
    const entry = this.get(transferId, fileId);
    if (!entry) return;
    this.entries.delete(entry.key);
    if (entry.fileId && entry.fileId !== 'single' && this.byFileId.get(entry.fileId) === entry) {
      this.byFileId.delete(entry.fileId);
    }
    await entry.delete();
  }

  async deleteAll(): Promise<void> {
    const all = [...this.entries.values()];
    this.entries.clear();
    this.byFileId.clear();
    await Promise.all(all.map((entry) => entry.delete().catch(() => {})));
  }

  get size(): number {
    return this.entries.size;
  }
}
