import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DirectDropBatchSaver } from '../src/utils/directDropSaver.ts';
import {
  DirectDropStagingStore,
  type StagingOpfsDirectoryLike,
  type StagingOpfsFileHandleLike,
  type StagingStorageManagerLike,
} from '../src/utils/directDropStaging.ts';

function createMockOpfsStorage(options: {
  quota?: number;
  usage?: number;
  failWriteAfterCalls?: number;
  failWithQuotaError?: boolean;
} = {}): {
  storage: StagingStorageManagerLike;
  files: Map<string, Uint8Array>;
  removed: string[];
} {
  const files = new Map<string, Uint8Array>();
  const removed: string[] = [];
  let writeCalls = 0;

  const makeDir = (): StagingOpfsDirectoryLike => ({
    async getDirectoryHandle() {
      return makeDir();
    },
    async getFileHandle(name: string): Promise<StagingOpfsFileHandleLike> {
      if (!files.has(name)) {
        files.set(name, new Uint8Array(0));
      }
      return {
        async createWritable(opts) {
          if (!opts?.keepExistingData) {
            files.set(name, new Uint8Array(0));
          }
          return {
            async write(payload) {
              writeCalls += 1;
              if (
                options.failWriteAfterCalls !== undefined &&
                writeCalls > options.failWriteAfterCalls
              ) {
                const err = new Error('Storage quota exceeded');
                if (options.failWithQuotaError !== false) {
                  err.name = 'QuotaExceededError';
                }
                throw err;
              }
              const current = files.get(name) ?? new Uint8Array(0);
              const bytes =
                payload instanceof Uint8Array
                  ? payload
                  : payload instanceof ArrayBuffer
                    ? new Uint8Array(payload)
                    : payload.data;
              const position =
                !(payload instanceof Uint8Array) && !(payload instanceof ArrayBuffer)
                  ? payload.position
                  : current.byteLength;
              const nextLen = Math.max(current.byteLength, position + bytes.byteLength);
              const next = new Uint8Array(nextLen);
              next.set(current);
              next.set(bytes, position);
              files.set(name, next);
            },
            async close() {},
            async abort() {},
          };
        },
        async getFile() {
          const data = files.get(name) ?? new Uint8Array(0);
          return new Blob([new Uint8Array(data)]);
        },
      };
    },
    async removeEntry(name: string) {
      files.delete(name);
      removed.push(name);
    },
  });

  const storage: StagingStorageManagerLike = {
    async estimate() {
      return {
        quota: options.quota ?? 1024 * 1024 * 1024,
        usage: options.usage ?? 0,
      };
    },
    async getDirectory() {
      return makeDir();
    },
  };

  return { storage, files, removed };
}

function createMockIndexedDB(options: { failPutWithQuota?: boolean } = {}): {
  indexedDB: IDBFactory;
  records: Map<string, { id: string; key: string; seq: number; data: ArrayBuffer }>;
} {
  const records = new Map<string, { id: string; key: string; seq: number; data: ArrayBuffer }>();

  const makeDb = (): IDBDatabase =>
    ({
      objectStoreNames: {
        contains: () => true,
      },
      transaction(_storeName: string, _mode: string) {
        const tx: Record<string, unknown> = {
          oncomplete: null as (() => void) | null,
          onerror: null as (() => void) | null,
          onabort: null as (() => void) | null,
          error: null as Error | null,
          objectStore() {
            return {
              put(record: { id: string; key: string; seq: number; data: ArrayBuffer }) {
                queueMicrotask(() => {
                  if (options.failPutWithQuota) {
                    const err = new Error('IDB quota exceeded');
                    err.name = 'QuotaExceededError';
                    tx.error = err;
                    (tx.onerror as (() => void) | null)?.();
                    return;
                  }
                  records.set(record.id, record);
                  (tx.oncomplete as (() => void) | null)?.();
                });
              },
              delete(id: string) {
                records.delete(id);
              },
              index() {
                return {
                  getAll(key: string) {
                    const req: Record<string, unknown> = {
                      result: [] as unknown[],
                      onsuccess: null as (() => void) | null,
                      onerror: null as (() => void) | null,
                    };
                    queueMicrotask(() => {
                      req.result = [...records.values()].filter((r) => r.key === key);
                      (req.onsuccess as (() => void) | null)?.();
                    });
                    return req;
                  },
                  getAllKeys(key: string) {
                    const req: Record<string, unknown> = {
                      result: [] as string[],
                      onsuccess: null as (() => void) | null,
                      onerror: null as (() => void) | null,
                    };
                    queueMicrotask(() => {
                      req.result = [...records.values()]
                        .filter((r) => r.key === key)
                        .map((r) => r.id);
                      (req.onsuccess as (() => void) | null)?.();
                      queueMicrotask(() => {
                        (tx.oncomplete as (() => void) | null)?.();
                      });
                    });
                    return req;
                  },
                };
              },
            };
          },
        };
        return tx;
      },
    }) as unknown as IDBDatabase;

  const idb = {
    open() {
      const req: Record<string, unknown> = {
        result: makeDb(),
        onupgradeneeded: null as (() => void) | null,
        onsuccess: null as (() => void) | null,
        onerror: null as (() => void) | null,
      };
      queueMicrotask(() => {
        (req.onsuccess as (() => void) | null)?.();
      });
      return req;
    },
  } as unknown as IDBFactory;

  return { indexedDB: idb, records };
}

describe('DirectDropStagingStore', () => {
  it('stages chunks in OPFS, finalizes through DirectDropBatchSaver, and deletes staging entry on cleanup', async () => {
    const { storage, files, removed } = createMockOpfsStorage();
    const store = new DirectDropStagingStore({ storage, indexedDB: null });
    const recvChunksRef = { current: [] as ArrayBuffer[] };

    const entry = await store.getOrCreate({
      transferId: 'tx_opfs',
      fileId: 'f_1',
      expectedSize: 10,
      recvChunksRef,
    });
    assert.equal(entry.backend, 'opfs');
    assert.equal(entry.isPersistent, true);

    const part1 = new Uint8Array([1, 2, 3, 4, 5]).buffer;
    const part2 = new Uint8Array([6, 7, 8, 9, 10]).buffer;
    await entry.appendChunk(part1);
    await entry.appendChunk(part2);
    await entry.flush();

    assert.equal(entry.receivedBytes, 10);
    assert.equal(files.size, 1);

    let downloadedBlob: Blob | null = null;
    let downloadedName = '';
    const saver = new DirectDropBatchSaver({
      mode: 'direct',
      triggerDownload(blob, filename) {
        downloadedBlob = blob;
        downloadedName = filename;
      },
    });

    const stream = await entry.toReadableStream();
    const saveRes = await saver.saveStream('resume-test.bin', stream, {
      mime: 'application/octet-stream',
    });
    assert.equal(saveRes.bytes, 10);
    assert.equal(downloadedName, 'resume-test.bin');
    assert.ok(downloadedBlob);
    assert.deepEqual(
      Array.from(new Uint8Array(await (downloadedBlob as Blob).arrayBuffer())),
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
    );

    await store.deleteEntry('tx_opfs', 'f_1');
    assert.equal(store.size, 0);
    assert.equal(files.size, 0);
    assert.equal(removed.length, 1);
  });

  it('falls back to IndexedDB when OPFS quota is insufficient and cleans up on deleteAll', async () => {
    const { storage } = createMockOpfsStorage({ quota: 1024, usage: 1000 });
    const { indexedDB, records } = createMockIndexedDB();
    const store = new DirectDropStagingStore({ storage, indexedDB });
    const recvChunksRef = { current: [] as ArrayBuffer[] };

    const entry = await store.getOrCreate({
      transferId: 'tx_idb',
      fileId: 'f_2',
      expectedSize: 1024,
      recvChunksRef,
    });
    assert.equal(entry.backend, 'indexeddb');
    assert.equal(entry.isPersistent, true);

    await entry.appendChunk(new Uint8Array([11, 22, 33]).buffer);
    await entry.appendChunk(new Uint8Array([44, 55]).buffer);
    await entry.flush();

    assert.equal(entry.receivedBytes, 5);
    assert.equal(records.size, 2);

    const chunks = await entry.readChunks();
    const merged = new Uint8Array(chunks.reduce((s, c) => s + c.byteLength, 0));
    let off = 0;
    for (const c of chunks) {
      merged.set(new Uint8Array(c), off);
      off += c.byteLength;
    }
    assert.deepEqual(Array.from(merged), [11, 22, 33, 44, 55]);

    await store.deleteAll();
    assert.equal(store.size, 0);
    assert.equal(records.size, 0);
  });

  it('falls back to in-memory recvChunksRef when OPFS throws QuotaExceededError mid-transfer', async () => {
    const { storage, files } = createMockOpfsStorage({
      failWriteAfterCalls: 1,
      failWithQuotaError: true,
    });
    const store = new DirectDropStagingStore({ storage, indexedDB: null });
    const recvChunksRef = { current: [] as ArrayBuffer[] };

    const entry = await store.getOrCreate({
      transferId: 'tx_quota',
      fileId: 'f_3',
      expectedSize: 8,
      recvChunksRef,
    });
    assert.equal(entry.backend, 'opfs');
    assert.equal(entry.isPersistent, true);

    await entry.appendChunk(new Uint8Array([1, 2, 3, 4]).buffer);
    assert.equal(entry.isPersistent, true);

    // Second write triggers QuotaExceededError -> seamlessly moves bytes to recvChunksRef
    await entry.appendChunk(new Uint8Array([5, 6, 7, 8]).buffer);
    await entry.flush();

    assert.equal(entry.isPersistent, false);
    assert.equal(files.size, 0);
    assert.equal(entry.receivedBytes, 8);
    assert.ok(recvChunksRef.current.length >= 1);

    const chunks = await entry.readChunks();
    const merged = new Uint8Array(chunks.reduce((s, c) => s + c.byteLength, 0));
    let off = 0;
    for (const c of chunks) {
      merged.set(new Uint8Array(c), off);
      off += c.byteLength;
    }
    assert.deepEqual(Array.from(merged), [1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it('uses in-memory fallback immediately when both OPFS and IndexedDB are unavailable', async () => {
    const store = new DirectDropStagingStore({ storage: null, indexedDB: null });
    const recvChunksRef = { current: [] as ArrayBuffer[] };

    const entry = await store.getOrCreate({
      transferId: 'tx_mem',
      fileId: 'f_4',
      expectedSize: 4,
      recvChunksRef,
    });
    assert.equal(entry.backend, 'memory');
    assert.equal(entry.isPersistent, false);

    await entry.appendChunk(new Uint8Array([9, 8, 7, 6]).buffer);
    assert.equal(entry.receivedBytes, 4);
    assert.equal(recvChunksRef.current.length, 1);

    await store.deleteEntry('tx_mem', 'f_4');
    assert.equal(recvChunksRef.current.length, 0);
  });
});
