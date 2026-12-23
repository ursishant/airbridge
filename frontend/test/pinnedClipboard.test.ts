import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import {
  HISTORY_DB_VERSION,
  PINNED_CLIPBOARD_LIMIT,
  clearClipboardHistory,
  deletePinnedClipboardItem,
  getAllPinnedClipboardItems,
  hydrateHistory,
  putClipboardItem,
  putPinnedClipboardItem,
  replaceCachedClipboard,
  resetHistoryDBForTesting,
  sanitizePinnedClipboardItems,
  type PinnedClipboardItem,
} from '../src/utils/historyStore.ts';

function createMockIndexedDB() {
  const stores = new Map<string, { keyPath: string; records: Map<string, any> }>();
  let openedVersion = 0;

  const makeStoreNames = () => ({
    contains: (name: string) => stores.has(name),
  });

  const makeDb = () => ({
    objectStoreNames: makeStoreNames(),
    onversionchange: null as null | (() => void),
    onclose: null as null | (() => void),
    close() {},
    createObjectStore(name: string, opts: { keyPath: string }) {
      if (!stores.has(name)) {
        stores.set(name, { keyPath: opts.keyPath, records: new Map() });
      }
      return {
        createIndex() {},
      };
    },
    transaction(_storeNames: string | string[], _mode?: string) {
      const tx: any = {
        oncomplete: null,
        onerror: null,
        onabort: null,
        objectStore(name: string) {
          const store = stores.get(name);
          if (!store) throw new Error(`Missing store: ${name}`);
          return {
            put(record: any) {
              store.records.set(record[store.keyPath], structuredClone(record));
            },
            delete(key: string) {
              store.records.delete(key);
            },
            clear() {
              store.records.clear();
            },
            count() {
              const req: any = { result: store.records.size, onsuccess: null };
              queueMicrotask(() => req.onsuccess?.());
              return req;
            },
            index(indexName: string) {
              const getSorted = () =>
                Array.from(store.records.values()).sort(
                  (a, b) => (a[indexName] ?? 0) - (b[indexName] ?? 0),
                );
              return {
                getAll() {
                  const req: any = { result: getSorted(), onsuccess: null, onerror: null };
                  queueMicrotask(() => req.onsuccess?.());
                  return req;
                },
                openKeyCursor() {
                  const sorted = getSorted();
                  let idx = 0;
                  const req: any = { result: null, onsuccess: null };
                  const emit = () => {
                    if (idx >= sorted.length) {
                      req.result = null;
                    } else {
                      const rec = sorted[idx];
                      req.result = {
                        primaryKey: rec[store.keyPath],
                        continue() {
                          idx += 1;
                          queueMicrotask(emit);
                        },
                      };
                    }
                    req.onsuccess?.();
                  };
                  queueMicrotask(emit);
                  return req;
                },
              };
            },
          };
        },
      };
      queueMicrotask(() => {
        setTimeout(() => tx.oncomplete?.(), 0);
      });
      return tx;
    },
  });

  const fakeIndexedDB = {
    open(_name: string, version: number) {
      openedVersion = version;
      const db = makeDb();
      const req: any = {
        result: db,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
        onblocked: null,
      };
      queueMicrotask(() => {
        req.onupgradeneeded?.();
        req.onsuccess?.();
      });
      return req;
    },
  };

  return {
    fakeIndexedDB,
    getOpenedVersion: () => openedVersion,
    getStoreRecords: (name: string) => Array.from(stores.get(name)?.records.values() ?? []),
  };
}

describe('historyStore IndexedDB v4 pinned_clipboard persistence & isolation', () => {
  const originalIndexedDB = (globalThis as any).indexedDB;

  afterEach(() => {
    resetHistoryDBForTesting();
    if (originalIndexedDB === undefined) {
      delete (globalThis as any).indexedDB;
    } else {
      (globalThis as any).indexedDB = originalIndexedDB;
    }
  });

  it('persists pinned clips across clearClipboardHistory() and replaceCachedClipboard()', async () => {
    assert.equal(HISTORY_DB_VERSION, 4);
    const mock = createMockIndexedDB();
    (globalThis as any).indexedDB = mock.fakeIndexedDB;
    resetHistoryDBForTesting();

    const clip: PinnedClipboardItem = {
      id: 'clip-1',
      kind: 'text',
      text: 'https://airbridge.local/room/8492-alpha',
      from: 'MacBook Pro',
      timestamp: 1000,
      pinnedAt: 2000,
      isUrl: true,
      isPhone: false,
    };

    await putClipboardItem(clip);
    await putPinnedClipboardItem(clip);
    assert.equal(mock.getOpenedVersion(), 4);

    // Room clear and server eviction replacement must not touch pinned_clipboard
    await clearClipboardHistory();
    await replaceCachedClipboard([]);

    assert.equal(mock.getStoreRecords('clipboard').length, 0);
    const pins = await getAllPinnedClipboardItems();
    assert.equal(pins.length, 1);
    assert.equal(pins[0].id, 'clip-1');
    assert.equal(pins[0].text, 'https://airbridge.local/room/8492-alpha');

    const hydrated = await hydrateHistory();
    assert.equal(hydrated.clipboardItems.length, 0);
    assert.equal(hydrated.pinnedClipboardItems.length, 1);
    assert.equal(hydrated.pinnedClipboardItems[0].id, 'clip-1');

    // Unpinning removes only from pinned_clipboard
    await deletePinnedClipboardItem('clip-1');
    assert.equal((await getAllPinnedClipboardItems()).length, 0);
  });

  it('caps local pinned clips at 50 entries and evicts oldest pins first', async () => {
    const mock = createMockIndexedDB();
    (globalThis as any).indexedDB = mock.fakeIndexedDB;
    resetHistoryDBForTesting();

    for (let i = 1; i <= PINNED_CLIPBOARD_LIMIT + 5; i += 1) {
      await putPinnedClipboardItem({
        id: `pin-${i}`,
        kind: 'text',
        text: `snippet ${i}`,
        from: 'Pixel 9',
        timestamp: i * 100,
        pinnedAt: i * 1000,
        isUrl: false,
        isPhone: false,
      });
    }

    const pins = await getAllPinnedClipboardItems();
    assert.equal(pins.length, PINNED_CLIPBOARD_LIMIT);
    assert.equal(pins[0].id, `pin-${PINNED_CLIPBOARD_LIMIT + 5}`);
    assert.equal(pins[pins.length - 1].id, 'pin-6');
  });

  it('falls back gracefully when IndexedDB is unavailable in private browsing', async () => {
    delete (globalThis as any).indexedDB;
    resetHistoryDBForTesting();

    await putPinnedClipboardItem({
      id: 'private-1',
      kind: 'text',
      text: 'private mode clip',
      from: 'Safari',
      timestamp: 1000,
      pinnedAt: 2000,
      isUrl: false,
      isPhone: false,
    });

    assert.deepEqual(await getAllPinnedClipboardItems(), []);
    await deletePinnedClipboardItem('private-1');

    const sanitized = sanitizePinnedClipboardItems([
      null,
      { id: '', text: 'bad' },
      { id: 'ok', text: 'good', from: 'Mac', timestamp: 500, pinnedAt: 900 },
    ]);
    assert.equal(sanitized.length, 1);
    assert.equal(sanitized[0].id, 'ok');
    assert.equal(sanitized[0].pinnedAt, 900);
  });
});
