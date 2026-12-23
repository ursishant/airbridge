import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MAX_PEER_NICKNAME_LENGTH,
  PEER_PREFERENCES_LIMIT,
  getOfflineFavorites,
  indexPeerPreferences,
  normalizePeerNickname,
  resolvePeerLabel,
  sanitizePeerNickname,
  sanitizePeerPreferences,
  sortPeersWithFavorites,
  type PeerPreference,
} from '../src/utils/peerPreferences.ts';
import {
  HISTORY_DB_VERSION,
  deletePeerPreference,
  getAllPeerPreferences,
  hydrateHistory,
  putPeerPreference,
  putPeerPreferences,
  replaceCachedDevices,
  resetHistoryDBForTesting,
} from '../src/utils/historyStore.ts';

interface MockTransactionLog {
  storeNames: string[];
  mode: string;
  committed: boolean;
}

function createMockIndexedDB(options?: { throwOnTransaction?: boolean }) {
  let openedVersion = 0;
  const stores = new Map<string, { keyPath: string; records: Map<string, any> }>();
  const transactions: MockTransactionLog[] = [];
  const countsByStore = new Map<string, number>();
  const getAllByStore = new Map<string, number>();
  const openKeyCursorByStore = new Map<string, number>();

  const bumpCounter = (map: Map<string, number>, key: string) => {
    map.set(key, (map.get(key) ?? 0) + 1);
  };

  const makeStoreHandle = (
    storeName: string,
    scheduleRequest: <T>(getResult: () => T, invokeSuccess?: boolean) => any
  ) => {
    const entry = stores.get(storeName);
    if (!entry) throw new Error(`Missing store: ${storeName}`);
    return {
      put(val: any) {
        const key = String(val[entry.keyPath]);
        entry.records.set(key, structuredClone(val));
        return scheduleRequest(() => key);
      },
      delete(key: string) {
        entry.records.delete(String(key));
        return scheduleRequest(() => undefined);
      },
      clear() {
        entry.records.clear();
        return scheduleRequest(() => undefined);
      },
      count() {
        bumpCounter(countsByStore, storeName);
        return scheduleRequest(() => entry.records.size);
      },
      index(indexName: string) {
        return {
          getAll() {
            bumpCounter(getAllByStore, storeName);
            return scheduleRequest(() =>
              Array.from(entry.records.values())
                .map((v) => structuredClone(v))
                .sort((a, b) => Number(a?.[indexName] ?? 0) - Number(b?.[indexName] ?? 0))
            );
          },
          openKeyCursor() {
            bumpCounter(openKeyCursorByStore, storeName);
            const sortedKeys = Array.from(entry.records.values())
              .sort((a, b) => Number(a?.[indexName] ?? 0) - Number(b?.[indexName] ?? 0))
              .map((v) => String(v[entry.keyPath]));
            let cursorIndex = 0;
            const req: any = { result: undefined, onsuccess: null, onerror: null };

            const advance = () => {
              scheduleRequest(() => {
                if (cursorIndex >= sortedKeys.length) {
                  req.result = null;
                } else {
                  const primaryKey = sortedKeys[cursorIndex];
                  cursorIndex += 1;
                  req.result = {
                    primaryKey,
                    continue() {
                      advance();
                    },
                  };
                }
                req.onsuccess?.();
                return req.result;
              }, false);
            };

            advance();
            return req;
          },
        };
      },
    };
  };

  const db: any = {
    objectStoreNames: {
      contains(name: string) {
        return stores.has(name);
      },
    },
    createObjectStore(name: string, opts: { keyPath: string }) {
      if (!stores.has(name)) {
        stores.set(name, { keyPath: opts.keyPath, records: new Map() });
      }
      return {
        createIndex() {
          return {};
        },
      };
    },
    transaction(storeNames: string | string[], mode = 'readonly') {
      if (options?.throwOnTransaction) {
        throw new Error('Mock transaction failure');
      }
      const names = Array.isArray(storeNames) ? storeNames : [storeNames];
      for (const n of names) {
        if (!stores.has(n)) throw new Error(`Missing store in tx: ${n}`);
      }

      const logEntry: MockTransactionLog = {
        storeNames: [...names],
        mode,
        committed: false,
      };
      transactions.push(logEntry);

      let pendingRequests = 0;
      let completeScheduled = false;

      const maybeComplete = () => {
        if (pendingRequests > 0 || completeScheduled) return;
        completeScheduled = true;
        queueMicrotask(() => {
          if (pendingRequests > 0) {
            completeScheduled = false;
            return;
          }
          logEntry.committed = true;
          tx.oncomplete?.();
        });
      };

      const scheduleRequest = <T>(getResult: () => T, invokeSuccess = true) => {
        pendingRequests += 1;
        const req: any = { result: undefined, onsuccess: null, onerror: null };
        queueMicrotask(() => {
          try {
            req.result = getResult();
            if (invokeSuccess) {
              req.onsuccess?.();
            }
          } catch (err) {
            req.error = err;
            req.onerror?.();
          } finally {
            pendingRequests -= 1;
            maybeComplete();
          }
        });
        return req;
      };

      const tx: any = {
        oncomplete: null,
        onerror: null,
        onabort: null,
        objectStore(name: string) {
          if (!names.includes(name)) {
            throw new Error(`Store ${name} not in transaction scope: ${names.join(', ')}`);
          }
          return makeStoreHandle(name, scheduleRequest);
        },
      };

      queueMicrotask(() => {
        maybeComplete();
      });
      return tx;
    },
    close() {},
  };

  const fakeIndexedDB = {
    open(_name: string, version?: number) {
      const req: any = {
        result: db,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
        onblocked: null,
      };
      queueMicrotask(() => {
        if ((version ?? 1) > openedVersion) {
          openedVersion = version ?? 1;
          req.onupgradeneeded?.();
        }
        req.onsuccess?.();
      });
      return req;
    },
  };

  return {
    fakeIndexedDB,
    getOpenedVersion: () => openedVersion,
    getStoreRecords: (name: string) => Array.from(stores.get(name)?.records.values() ?? []),
    getTransactions: () => transactions,
    getCountCalls: (name: string) => countsByStore.get(name) ?? 0,
    getGetAllCalls: (name: string) => getAllByStore.get(name) ?? 0,
    getOpenKeyCursorCalls: (name: string) => openKeyCursorByStore.get(name) ?? 0,
    resetMetrics: () => {
      transactions.length = 0;
      countsByStore.clear();
      getAllByStore.clear();
      openKeyCursorByStore.clear();
    },
  };
}

describe('peerPreferences pure utilities', () => {
  it('sanitizes and normalizes local nicknames (control chars, 40-char cap, trim, null on empty)', () => {
    assert.equal(MAX_PEER_NICKNAME_LENGTH, 40);
    assert.equal(sanitizePeerNickname('Maya\x00 iPhone\r\n\x7f'), 'Maya iPhone');
    assert.equal(sanitizePeerNickname('A'.repeat(65)), 'A'.repeat(40));
    assert.equal(normalizePeerNickname('  Maya iPhone  '), 'Maya iPhone');
    assert.equal(normalizePeerNickname('   \t\n  '), null);
    assert.equal(normalizePeerNickname(null), null);
  });

  it('resolves local nickname ahead of roomAlias and live name while preserving rawName', () => {
    const pref: PeerPreference = {
      deviceId: 'dev_maya',
      isFavorite: true,
      nickname: "Maya's iPhone",
      lastKnownName: 'iPhone',
      lastKnownOs: 'iOS',
      pinnedAt: 1000,
      lastSeenAt: 2000,
    };

    const withLocal = resolvePeerLabel(
      { id: 'dev_maya', name: 'iPhone', roomAlias: 'Shared iPhone' },
      pref
    );
    assert.deepEqual(withLocal, {
      displayName: "Maya's iPhone",
      rawName: 'iPhone',
      isOverridden: true,
      isLocalNickname: true,
    });

    const clearedLocal = resolvePeerLabel(
      { id: 'dev_maya', name: 'iPhone', roomAlias: null },
      { ...pref, nickname: null }
    );
    assert.deepEqual(clearedLocal, {
      displayName: 'iPhone',
      rawName: 'iPhone',
      isOverridden: false,
      isLocalNickname: false,
    });

    const roomAliasFallback = resolvePeerLabel(
      { id: 'dev_studio', name: 'MacBook', roomAlias: 'Studio Mac' },
      null
    );
    assert.deepEqual(roomAliasFallback, {
      displayName: 'Studio Mac',
      rawName: 'MacBook',
      isOverridden: true,
      isLocalNickname: false,
    });
  });

  it('sorts favorited peers ahead of non-favorite peers deterministically', () => {
    const prefs = indexPeerPreferences([
      {
        deviceId: 'dev_2',
        isFavorite: true,
        nickname: 'Design MacBook',
        lastKnownName: 'MacBook',
        lastKnownOs: 'macOS',
        pinnedAt: 200,
        lastSeenAt: 500,
      },
      {
        deviceId: 'dev_3',
        isFavorite: true,
        nickname: "Maya's iPhone",
        lastKnownName: 'iPhone',
        lastKnownOs: 'iOS',
        pinnedAt: 100,
        lastSeenAt: 500,
      },
    ]);

    const peers = [
      { id: 'dev_1', name: 'Android Device', isPinned: true },
      { id: 'dev_2', name: 'MacBook', isPinned: false },
      { id: 'dev_3', name: 'iPhone', isPinned: false },
      { id: 'dev_4', name: 'Windows PC', isPinned: false },
    ];

    const sorted = sortPeersWithFavorites(peers, prefs);
    assert.deepEqual(
      sorted.map((p) => p.id),
      ['dev_3', 'dev_2', 'dev_1', 'dev_4']
    );
  });

  it('computes offline favorites and removes them when the same deviceId reconnects', () => {
    const prefs = indexPeerPreferences([
      {
        deviceId: 'dev_ipad',
        isFavorite: true,
        nickname: 'Studio iPad',
        lastKnownName: 'iPad',
        lastKnownOs: 'iOS',
        pinnedAt: 100,
        lastSeenAt: 5000,
      },
      {
        deviceId: 'dev_linux',
        isFavorite: true,
        nickname: 'Home Linux PC',
        lastKnownName: 'Linux Device',
        lastKnownOs: 'Linux',
        pinnedAt: 200,
        lastSeenAt: 3000,
      },
      {
        deviceId: 'dev_nick_only',
        isFavorite: false,
        nickname: 'Visitor Phone',
        lastKnownName: 'iPhone',
        lastKnownOs: 'iOS',
        pinnedAt: null,
        lastSeenAt: 9000,
      },
    ]);

    const allOffline = getOfflineFavorites(new Set(), prefs, 'self_id');
    assert.deepEqual(
      allOffline.map((p) => p.deviceId),
      ['dev_ipad', 'dev_linux']
    );

    // Reconnecting dev_ipad moves it out of offline favorites automatically
    const afterReconnect = getOfflineFavorites(new Set(['dev_ipad']), prefs, 'self_id');
    assert.deepEqual(
      afterReconnect.map((p) => p.deviceId),
      ['dev_linux']
    );
  });

  it('drops records that are neither favorited nor nicknamed during sanitization', () => {
    const cleaned = sanitizePeerPreferences([
      {
        deviceId: 'dev_empty',
        isFavorite: false,
        nickname: '   ',
        lastKnownName: 'iPhone',
        lastKnownOs: 'iOS',
        pinnedAt: null,
        lastSeenAt: 100,
      },
      {
        deviceId: 'dev_fav',
        isFavorite: true,
        nickname: null,
        lastKnownName: 'iPhone',
        lastKnownOs: 'iOS',
        pinnedAt: 50,
        lastSeenAt: 200,
      },
    ]);
    assert.equal(cleaned.length, 1);
    assert.equal(cleaned[0].deviceId, 'dev_fav');
  });
});

describe('historyStore IndexedDB v2 peerPreferences persistence & isolation', () => {
  const originalIndexedDB = (globalThis as any).indexedDB;

  afterEach(() => {
    resetHistoryDBForTesting();
    if (originalIndexedDB === undefined) {
      delete (globalThis as any).indexedDB;
    } else {
      (globalThis as any).indexedDB = originalIndexedDB;
    }
  });

  it('opens airbridge_history at version 3 and preserves peerPreferences across replaceCachedDevices()', async () => {
    assert.equal(HISTORY_DB_VERSION, 3);
    const mock = createMockIndexedDB();
    (globalThis as any).indexedDB = mock.fakeIndexedDB;
    resetHistoryDBForTesting();

    await putPeerPreference({
      deviceId: 'dev_maya',
      isFavorite: true,
      nickname: "Maya's iPhone",
      lastKnownName: 'iPhone',
      lastKnownOs: 'iOS',
      pinnedAt: 1000,
      lastSeenAt: 2000,
    });

    assert.equal(mock.getOpenedVersion(), 3);

    // Populate and then clear/replace cached online devices
    await replaceCachedDevices([
      {
        id: 'dev_maya',
        name: 'iPhone',
        os: 'iOS',
        ip: '192.168.1.20',
        connectedAt: 1500,
        battery: { level: 84, charging: false },
      },
    ]);
    await replaceCachedDevices([]);

    // Cached devices store is now empty, but peerPreferences must remain intact
    assert.equal(mock.getStoreRecords('devices').length, 0);
    const saved = await getAllPeerPreferences();
    assert.equal(saved.length, 1);
    assert.equal(saved[0].deviceId, 'dev_maya');
    assert.equal(saved[0].isFavorite, true);
    assert.equal(saved[0].nickname, "Maya's iPhone");

    const hydrated = await hydrateHistory();
    assert.equal(hydrated.devices.length, 0);
    assert.equal(hydrated.peerPreferences.length, 1);
    assert.equal(hydrated.peerPreferences[0].nickname, "Maya's iPhone");

    // Clearing nickname while keeping favorite status persists isFavorite: true
    await putPeerPreference({
      ...saved[0],
      nickname: null,
    });
    const afterClearNickname = await getAllPeerPreferences();
    assert.equal(afterClearNickname.length, 1);
    assert.equal(afterClearNickname[0].isFavorite, true);
    assert.equal(afterClearNickname[0].nickname, null);

    // Deleting removes the record cleanly
    await deletePeerPreference('dev_maya');
    const afterDelete = await getAllPeerPreferences();
    assert.equal(afterDelete.length, 0);
  });

  it('batches 10, 50, and 200 peer preference writes into 1 readwrite transaction and 1 count check', async () => {
    const mock = createMockIndexedDB();
    (globalThis as any).indexedDB = mock.fakeIndexedDB;
    resetHistoryDBForTesting();

    const makeBatch = (size: number, offset = 0): PeerPreference[] =>
      Array.from({ length: size }, (_, i) => ({
        deviceId: `dev_${offset + i}`,
        isFavorite: true,
        nickname: `Peer ${offset + i}`,
        lastKnownName: `Device ${offset + i}`,
        lastKnownOs: 'macOS',
        pinnedAt: 1000 + offset + i,
        lastSeenAt: 10_000 + offset + i,
      }));

    for (const batchSize of [10, 50, 200]) {
      mock.resetMetrics();
      const batch = makeBatch(batchSize);
      await putPeerPreferences(batch);

      const txs = mock.getTransactions();
      assert.equal(txs.length, 1);
      assert.deepEqual(txs[0].storeNames, ['peerPreferences']);
      assert.equal(txs[0].mode, 'readwrite');
      assert.equal(txs[0].committed, true);
      assert.equal(mock.getCountCalls('peerPreferences'), 1);
      assert.equal(mock.getStoreRecords('peerPreferences').length, batchSize);
    }
  });

  it('deletes cleared records and writes valid records in the same batched transaction, and skips empty batches', async () => {
    const mock = createMockIndexedDB();
    (globalThis as any).indexedDB = mock.fakeIndexedDB;
    resetHistoryDBForTesting();

    await putPeerPreferences([
      {
        deviceId: 'dev_keep',
        isFavorite: true,
        nickname: 'Keep Me',
        lastKnownName: 'MacBook',
        lastKnownOs: 'macOS',
        pinnedAt: 100,
        lastSeenAt: 1000,
      },
      {
        deviceId: 'dev_remove',
        isFavorite: false,
        nickname: 'Temporary',
        lastKnownName: 'iPhone',
        lastKnownOs: 'iOS',
        pinnedAt: null,
        lastSeenAt: 2000,
      },
    ]);

    mock.resetMetrics();
    await putPeerPreferences([]);
    assert.equal(mock.getTransactions().length, 0);

    await putPeerPreferences([
      {
        deviceId: 'dev_keep',
        isFavorite: true,
        nickname: 'Keep Updated',
        lastKnownName: 'MacBook Pro',
        lastKnownOs: 'macOS',
        pinnedAt: 100,
        lastSeenAt: 3000,
      },
      {
        deviceId: 'dev_remove',
        isFavorite: false,
        nickname: '   ',
        lastKnownName: 'iPhone',
        lastKnownOs: 'iOS',
        pinnedAt: null,
        lastSeenAt: 3500,
      },
    ]);

    const txs = mock.getTransactions();
    assert.equal(txs.length, 1);
    assert.equal(txs[0].mode, 'readwrite');
    const saved = await getAllPeerPreferences();
    assert.equal(saved.length, 1);
    assert.equal(saved[0].deviceId, 'dev_keep');
    assert.equal(saved[0].nickname, 'Keep Updated');
  });

  it('runs 1 openKeyCursor prune pass when inserting 10 records above the 200-record cap', async () => {
    const mock = createMockIndexedDB();
    (globalThis as any).indexedDB = mock.fakeIndexedDB;
    resetHistoryDBForTesting();

    const initial200: PeerPreference[] = Array.from({ length: PEER_PREFERENCES_LIMIT }, (_, i) => ({
      deviceId: `dev_${String(i).padStart(3, '0')}`,
      isFavorite: true,
      nickname: `Peer ${i}`,
      lastKnownName: `Device ${i}`,
      lastKnownOs: 'Linux',
      pinnedAt: i,
      lastSeenAt: 1000 + i,
    }));
    await putPeerPreferences(initial200);
    assert.equal(mock.getStoreRecords('peerPreferences').length, PEER_PREFERENCES_LIMIT);

    mock.resetMetrics();
    const extra10: PeerPreference[] = Array.from({ length: 10 }, (_, i) => ({
      deviceId: `dev_new_${i}`,
      isFavorite: true,
      nickname: `New Peer ${i}`,
      lastKnownName: `New Device ${i}`,
      lastKnownOs: 'iOS',
      pinnedAt: 5000 + i,
      lastSeenAt: 20_000 + i,
    }));
    await putPeerPreferences(extra10);

    assert.equal(mock.getTransactions().length, 1);
    assert.equal(mock.getCountCalls('peerPreferences'), 1);
    assert.equal(mock.getOpenKeyCursorCalls('peerPreferences'), 1);

    const remaining = await getAllPeerPreferences();
    assert.equal(remaining.length, PEER_PREFERENCES_LIMIT);
    // The 10 oldest records (lastSeenAt 1000..1009) must be pruned
    assert.equal(remaining.some((p) => p.lastSeenAt < 1010), false);
    // All 10 new records must be present and ordered newest-first by sanitizePeerPreferences
    assert.equal(remaining[0].deviceId, 'dev_new_9');
    assert.equal(remaining[9].deviceId, 'dev_new_0');
    assert.equal(remaining[remaining.length - 1].deviceId, 'dev_010');
  });

  it('increments peerPreferences store generation on batched writes', async () => {
    const mock = createMockIndexedDB();
    (globalThis as any).indexedDB = mock.fakeIndexedDB;
    resetHistoryDBForTesting();

    await putPeerPreference({
      deviceId: 'dev_initial',
      isFavorite: true,
      nickname: 'Initial',
      lastKnownName: 'MacBook',
      lastKnownOs: 'macOS',
      pinnedAt: 100,
      lastSeenAt: 1000,
    });

    // Start hydrateHistory() and concurrently run putPeerPreferences() before it resolves
    const hydratePromise = hydrateHistory();
    const batchPromise = putPeerPreferences([
      {
        deviceId: 'dev_initial',
        isFavorite: true,
        nickname: 'Updated',
        lastKnownName: 'MacBook',
        lastKnownOs: 'macOS',
        pinnedAt: 100,
        lastSeenAt: 2000,
      },
    ]);

    const [hydrated] = await Promise.all([hydratePromise, batchPromise]);
    assert.deepEqual(hydrated.peerPreferences, []);

    const latest = await getAllPeerPreferences();
    assert.equal(latest.length, 1);
    assert.equal(latest[0].nickname, 'Updated');
  });

  it('swallows IndexedDB failures in putPeerPreferences without throwing', async () => {
    const mock = createMockIndexedDB({ throwOnTransaction: true });
    (globalThis as any).indexedDB = mock.fakeIndexedDB;
    resetHistoryDBForTesting();

    await assert.doesNotReject(() =>
      putPeerPreferences([
        {
          deviceId: 'dev_err',
          isFavorite: true,
          nickname: 'Error Safe',
          lastKnownName: 'iPhone',
          lastKnownOs: 'iOS',
          pinnedAt: 100,
          lastSeenAt: 200,
        },
      ])
    );
  });

  it('skips peerPreferences store when hydrateHistory({ includePeerPreferences: false }) is called', async () => {
    const mock = createMockIndexedDB();
    (globalThis as any).indexedDB = mock.fakeIndexedDB;
    resetHistoryDBForTesting();

    await putPeerPreference({
      deviceId: 'dev_maya',
      isFavorite: true,
      nickname: "Maya's iPhone",
      lastKnownName: 'iPhone',
      lastKnownOs: 'iOS',
      pinnedAt: 1000,
      lastSeenAt: 2000,
    });
    await replaceCachedDevices([
      {
        id: 'dev_maya',
        name: 'iPhone',
        os: 'iOS',
        ip: '192.168.1.20',
        connectedAt: 1500,
        battery: null,
      },
    ]);

    mock.resetMetrics();
    const withoutPrefs = await hydrateHistory({ includePeerPreferences: false });
    assert.deepEqual(withoutPrefs.peerPreferences, []);
    assert.equal(withoutPrefs.devices.length, 1);
    const readonlyWithoutPrefs = mock.getTransactions().filter((tx) => tx.mode === 'readonly');
    assert.equal(readonlyWithoutPrefs.length, 1);
    assert.equal(readonlyWithoutPrefs[0].storeNames.includes('peerPreferences'), false);
    assert.equal(mock.getGetAllCalls('peerPreferences'), 0);

    mock.resetMetrics();
    const withPrefs = await hydrateHistory();
    assert.equal(withPrefs.peerPreferences.length, 1);
    assert.equal(withPrefs.peerPreferences[0].deviceId, 'dev_maya');
    const readonlyWithPrefs = mock.getTransactions().filter((tx) => tx.mode === 'readonly');
    assert.equal(readonlyWithPrefs.length, 1);
    assert.equal(readonlyWithPrefs[0].storeNames.includes('peerPreferences'), true);
    assert.equal(mock.getGetAllCalls('peerPreferences'), 1);
  });

  it('keeps usePeerPreferences batched and useWebSocket mount hydration free of peerPreferences reads', () => {
    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const usePeerPrefsSrc = fs.readFileSync(
      path.resolve(testDir, '../src/hooks/usePeerPreferences.ts'),
      'utf8'
    );
    const useWebSocketSrc = fs.readFileSync(
      path.resolve(testDir, '../src/hooks/useWebSocket.ts'),
      'utf8'
    );

    assert.match(usePeerPrefsSrc, /\bawait\s+putPeerPreferences\(updates\)/);
    assert.doesNotMatch(usePeerPrefsSrc, /Promise\.all\(\s*updates\.map\(\s*\([^)]*\)\s*=>\s*putPeerPreference\(/);
    assert.match(useWebSocketSrc, /\bhydrateHistory\(\{\s*includePeerPreferences:\s*false\s*\}\)/);
    assert.doesNotMatch(useWebSocketSrc, /\bhydrateHistory\(\s*\)/);
  });
});
