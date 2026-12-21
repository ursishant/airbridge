import assert from 'node:assert/strict';
import { describe, it, afterEach } from 'node:test';
import {
  PEER_NICKNAME_MAX_LENGTH,
  formatLastSeen,
  getOfflineFavorites,
  resolvePeerDisplayLabel,
  sanitizePeerNickname,
  sortPeersByFavorite,
  type PeerPreferenceRecord,
} from '../src/utils/peerPreferences.ts';
import {
  deletePeerPreference,
  getAllPeerPreferences,
  putPeerPreference,
  putPeerPreferences,
  replaceCachedDevices,
  resetHistoryDBForTests,
} from '../src/utils/historyStore.ts';

function createFakeIndexedDB() {
  const stores = new Map<string, { keyPath: string; rows: Map<string, any> }>();
  let dbVersion = 0;

  const makeRequest = <T,>(run: () => T) => {
    const req: any = {
      result: undefined,
      error: null,
      onsuccess: null,
      onerror: null,
      onupgradeneeded: null,
      onblocked: null,
    };
    queueMicrotask(() => {
      try {
        req.result = run();
        req.onsuccess?.({ target: req });
      } catch (err) {
        req.error = err;
        req.onerror?.({ target: req });
      }
    });
    return req;
  };

  const db: any = {
    objectStoreNames: {
      contains: (name: string) => stores.has(name),
    },
    createObjectStore: (name: string, opts: { keyPath: string }) => {
      const storeEntry = { keyPath: opts.keyPath, rows: new Map<string, any>() };
      stores.set(name, storeEntry);
      return {
        createIndex: () => ({}),
      };
    },
    transaction: (storeNames: string | string[]) => {
      const names = Array.isArray(storeNames) ? storeNames : [storeNames];
      const tx: any = {
        oncomplete: null,
        onerror: null,
        onabort: null,
        objectStore: (name: string) => {
          if (!names.includes(name) || !stores.has(name)) {
            throw new Error(`Store ${name} not in transaction`);
          }
          const entry = stores.get(name)!;
          return {
            put: (value: any) => {
              const key = value[entry.keyPath];
              entry.rows.set(key, structuredClone(value));
              return makeRequest(() => key);
            },
            delete: (key: string) => {
              entry.rows.delete(key);
              return makeRequest(() => undefined);
            },
            clear: () => {
              entry.rows.clear();
              return makeRequest(() => undefined);
            },
            getAll: () => makeRequest(() => Array.from(entry.rows.values()).map((v) => structuredClone(v))),
            count: () => makeRequest(() => entry.rows.size),
            index: () => ({
              getAll: () => makeRequest(() => Array.from(entry.rows.values()).map((v) => structuredClone(v))),
              openKeyCursor: () => makeRequest(() => null),
            }),
          };
        },
      };
      queueMicrotask(() => {
        tx.oncomplete?.();
      });
      return tx;
    },
    close: () => {},
  };

  const fakeIdb: any = {
    open: (_name: string, version: number) => {
      const req: any = {
        result: db,
        error: null,
        onsuccess: null,
        onerror: null,
        onupgradeneeded: null,
        onblocked: null,
      };
      queueMicrotask(() => {
        if (version > dbVersion) {
          dbVersion = version;
          req.onupgradeneeded?.({ target: req });
        }
        req.onsuccess?.({ target: req });
      });
      return req;
    },
  };

  return { fakeIdb, stores, getVersion: () => dbVersion };
}

describe('peerPreferences utilities', () => {
  it('sanitizes control characters, trims whitespace, and enforces 40-char limit', () => {
    assert.equal(sanitizePeerNickname('   '), null);
    assert.equal(sanitizePeerNickname(null), null);
    assert.equal(sanitizePeerNickname(undefined), null);
    assert.equal(sanitizePeerNickname('  Maya\u0000\u0007 iPhone\n\r\t  '), 'Maya iPhone');
    assert.equal(sanitizePeerNickname('Desk\u007f\u0085Mac'), 'DeskMac');

    const longName = 'A'.repeat(55);
    const sanitized = sanitizePeerNickname(longName);
    assert.equal(sanitized?.length, PEER_NICKNAME_MAX_LENGTH);

    // Unicode code-point safe slicing (emoji are 2 UTF-16 code units each)
    const emojiName = '📱'.repeat(45);
    const limitedEmoji = sanitizePeerNickname(emojiName);
    assert.equal(Array.from(limitedEmoji ?? '').length, PEER_NICKNAME_MAX_LENGTH);
  });

  it('resolves peer display labels with local nickname override and raw secondary text', () => {
    const dev = { id: 'peer-1', name: 'iPhone', os: 'iOS' };
    const pref: PeerPreferenceRecord = {
      deviceId: 'peer-1',
      isFavorite: true,
      nickname: "Maya's iPhone",
      lastKnownName: 'iPhone',
      lastKnownOs: 'iOS',
      pinnedAt: 1000,
      lastSeenAt: 2000,
    };

    const withNick = resolvePeerDisplayLabel(dev, pref);
    assert.equal(withNick.primaryName, "Maya's iPhone");
    assert.equal(withNick.rawName, 'iPhone');
    assert.equal(withNick.hasCustomNickname, true);
    assert.equal(withNick.secondaryLabel, 'iPhone · iOS');
    assert.equal(withNick.isFavorite, true);

    // Clearing nickname restores live name without removing favorite status
    const clearedPref: PeerPreferenceRecord = { ...pref, nickname: null };
    const withoutNick = resolvePeerDisplayLabel(dev, clearedPref);
    assert.equal(withoutNick.primaryName, 'iPhone');
    assert.equal(withoutNick.hasCustomNickname, false);
    assert.equal(withoutNick.secondaryLabel, 'iOS');
    assert.equal(withoutNick.isFavorite, true);
  });

  it('pins favorited peers ahead of non-favorite peers in deterministic order', () => {
    const devices = [
      { id: 'd1', name: 'Android Device', os: 'Android' },
      { id: 'd2', name: 'MacBook', os: 'macOS' },
      { id: 'd3', name: 'iPhone', os: 'iOS' },
      { id: 'd4', name: 'Linux Device', os: 'Linux' },
    ];
    const prefs: Record<string, PeerPreferenceRecord> = {
      d2: {
        deviceId: 'd2',
        isFavorite: true,
        nickname: 'Design MacBook',
        lastKnownName: 'MacBook',
        lastKnownOs: 'macOS',
        pinnedAt: 100,
        lastSeenAt: 500,
      },
      d3: {
        deviceId: 'd3',
        isFavorite: true,
        nickname: "Maya's iPhone",
        lastKnownName: 'iPhone',
        lastKnownOs: 'iOS',
        pinnedAt: 200,
        lastSeenAt: 500,
      },
    };

    const sorted = sortPeersByFavorite(devices, prefs);
    assert.deepEqual(
      sorted.map((d) => d.id),
      ['d3', 'd2', 'd1', 'd4'],
    );
  });

  it('tracks offline favorites and restores them automatically on reconnect', () => {
    const prefs: Record<string, PeerPreferenceRecord> = {
      'peer-a': {
        deviceId: 'peer-a',
        isFavorite: true,
        nickname: 'Studio iPad',
        lastKnownName: 'iPad',
        lastKnownOs: 'iOS',
        pinnedAt: 300,
        lastSeenAt: 1000,
      },
      'peer-b': {
        deviceId: 'peer-b',
        isFavorite: true,
        nickname: 'Home Linux PC',
        lastKnownName: 'Linux Device',
        lastKnownOs: 'Linux',
        pinnedAt: 200,
        lastSeenAt: 900,
      },
      'peer-c': {
        deviceId: 'peer-c',
        isFavorite: false,
        nickname: 'Temp Nick',
        lastKnownName: 'Android Device',
        lastKnownOs: 'Android',
        pinnedAt: null,
        lastSeenAt: 800,
      },
    };

    // When zero remote peers are online, both favorites appear offline
    const allOffline = getOfflineFavorites([{ id: 'self', name: 'My Mac', os: 'macOS' }], prefs, 'self');
    assert.deepEqual(
      allOffline.map((p) => p.deviceId),
      ['peer-a', 'peer-b'],
    );

    // When peer-a reconnects with the same deviceId, it leaves Offline Favorites
    const afterReconnect = getOfflineFavorites(
      [
        { id: 'self', name: 'My Mac', os: 'macOS' },
        { id: 'peer-a', name: 'iPad', os: 'iOS' },
      ],
      prefs,
      'self',
    );
    assert.deepEqual(
      afterReconnect.map((p) => p.deviceId),
      ['peer-b'],
    );
  });

  it('formats relative last-seen timestamps cleanly', () => {
    const now = 1_700_000_000_000;
    assert.equal(formatLastSeen(now - 20_000, now), 'just now');
    assert.equal(formatLastSeen(now - 5 * 60_000, now), '5m ago');
    assert.equal(formatLastSeen(now - 2 * 3_600_000, now), '2h ago');
    assert.equal(formatLastSeen(now - 25 * 3_600_000, now), 'yesterday');
    assert.equal(formatLastSeen(now - 4 * 86_400_000, now), '4d ago');
  });
});

describe('historyStore peerPreferences IndexedDB persistence', () => {
  const originalIndexedDB = globalThis.indexedDB;

  afterEach(() => {
    resetHistoryDBForTests();
    if (originalIndexedDB === undefined) {
      delete (globalThis as any).indexedDB;
    } else {
      (globalThis as any).indexedDB = originalIndexedDB;
    }
  });

  it('upgrades to DB_VERSION 2, persists peerPreferences, and survives replaceCachedDevices()', async () => {
    const { fakeIdb, stores, getVersion } = createFakeIndexedDB();
    (globalThis as any).indexedDB = fakeIdb;
    resetHistoryDBForTests();

    const favRecord: PeerPreferenceRecord = {
      deviceId: 'device-maya-123',
      isFavorite: true,
      nickname: "Maya's iPhone",
      lastKnownName: 'iPhone',
      lastKnownOs: 'iOS',
      pinnedAt: 1_700_000_000_000,
      lastSeenAt: 1_700_000_000_500,
    };

    await putPeerPreference(favRecord);
    assert.equal(getVersion(), 2);
    assert.equal(stores.has('peerPreferences'), true);

    // Calling replaceCachedDevices() clears the `devices` store but must never touch `peerPreferences`
    await replaceCachedDevices([
      {
        id: 'device-other-999',
        name: 'Android Device',
        os: 'Android',
        ip: '192.168.1.50',
        connectedAt: 1_700_000_001_000,
        battery: null,
      },
    ]);
    await replaceCachedDevices([]);

    const saved = await getAllPeerPreferences();
    assert.equal(saved.length, 1);
    assert.deepEqual(saved[0], favRecord);

    // Batch update + delete
    await putPeerPreferences([
      { ...favRecord, nickname: null, lastKnownName: 'iPhone 16' },
    ]);
    const updated = await getAllPeerPreferences();
    assert.equal(updated.length, 1);
    assert.equal(updated[0].isFavorite, true);
    assert.equal(updated[0].nickname, null);
    assert.equal(updated[0].lastKnownName, 'iPhone 16');

    await deletePeerPreference('device-maya-123');
    const afterDelete = await getAllPeerPreferences();
    assert.equal(afterDelete.length, 0);
  });
});
