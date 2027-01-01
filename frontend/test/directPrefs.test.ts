import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_DIRECT_QUICK_SAVE_MODE,
  DIRECT_PREFS_CHANGED_EVENT,
  DIRECT_QUICK_SAVE_MODES,
  DIRECT_QUICK_SAVE_MODE_STORAGE_KEY,
  evaluateDirectDropAutoAccept,
  isAutoAcceptPeer,
  loadAutoAcceptPeers,
  loadDirectQuickSaveMode,
  normalizeDirectQuickSaveMode,
  resolveDirectDropAutoAccept,
  setAutoAcceptPeer,
  setDirectQuickSaveMode,
  shouldAutoAcceptDirectDrop,
} from '../src/utils/directPrefs.ts';
import {
  deletePeerPreference,
  putPeerPreference,
  resetHistoryDBForTesting,
} from '../src/utils/historyStore.ts';
import { buildPeerPreferenceRecord } from '../src/hooks/usePeerPreferences.ts';

function createMockWindow() {
  const storage = new Map<string, string>();
  const target = new EventTarget();
  const events: string[] = [];

  const mockWindow = {
    localStorage: {
      getItem(key: string): string | null {
        return storage.has(key) ? storage.get(key)! : null;
      },
      setItem(key: string, value: string): void {
        storage.set(key, String(value));
      },
      removeItem(key: string): void {
        storage.delete(key);
      },
      clear(): void {
        storage.clear();
      },
    },
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
    dispatchEvent(event: Event): boolean {
      events.push(event.type);
      return target.dispatchEvent(event);
    },
  };

  return { mockWindow, storage, events };
}

function createMockIndexedDB() {
  const stores = new Map<string, { keyPath: string; records: Map<string, Record<string, unknown>> }>();

  const makeRequest = <T>(getResult: () => T) => {
    const req: { result: T | undefined; error?: unknown; onsuccess: (() => void) | null; onerror: (() => void) | null } = {
      result: undefined,
      onsuccess: null,
      onerror: null,
    };
    queueMicrotask(() => {
      try {
        req.result = getResult();
        req.onsuccess?.();
      } catch (err) {
        req.error = err;
        req.onerror?.();
      }
    });
    return req;
  };

  const makeStoreHandle = (storeName: string) => {
    const entry = stores.get(storeName);
    if (!entry) throw new Error(`Missing store: ${storeName}`);
    return {
      put(val: Record<string, unknown>) {
        const key = String(val[entry.keyPath]);
        entry.records.set(key, structuredClone(val));
        return makeRequest(() => key);
      },
      delete(key: string) {
        entry.records.delete(String(key));
        return makeRequest(() => undefined);
      },
      index(indexName: string) {
        return {
          getAll() {
            return makeRequest(() =>
              Array.from(entry.records.values())
                .map((v) => structuredClone(v))
                .sort((a, b) => Number(a?.[indexName] ?? 0) - Number(b?.[indexName] ?? 0))
            );
          },
        };
      },
    };
  };

  const db = {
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
          return undefined;
        },
      };
    },
    transaction(storeNames: string | string[]) {
      const names = Array.isArray(storeNames) ? storeNames : [storeNames];
      const tx: {
        oncomplete: (() => void) | null;
        onerror: (() => void) | null;
        onabort: (() => void) | null;
        objectStore: (name: string) => ReturnType<typeof makeStoreHandle>;
      } = {
        oncomplete: null,
        onerror: null,
        onabort: null,
        objectStore(name: string) {
          if (!names.includes(name)) throw new Error(`Store ${name} not in transaction`);
          return makeStoreHandle(name);
        },
      };
      setTimeout(() => tx.oncomplete?.(), 0);
      return tx;
    },
    close() {},
  };

  return {
    open() {
      const req: {
        result: typeof db;
        onupgradeneeded: (() => void) | null;
        onsuccess: (() => void) | null;
        onerror: (() => void) | null;
      } = {
        result: db,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
      };
      queueMicrotask(() => {
        if (stores.size === 0) {
          req.onupgradeneeded?.();
        }
        req.onsuccess?.();
      });
      return req;
    },
  };
}

describe('Direct Drop Quick Save policy (directPrefs)', () => {
  const originalWindow = globalThis.window;
  const originalIndexedDB = globalThis.indexedDB;

  beforeEach(() => {
    const { mockWindow } = createMockWindow();
    Object.defineProperty(globalThis, 'window', {
      value: mockWindow,
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    resetHistoryDBForTesting();
    Object.defineProperty(globalThis, 'window', {
      value: originalWindow,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'indexedDB', {
      value: originalIndexedDB,
      configurable: true,
      writable: true,
    });
  });

  it('defaults DirectQuickSaveMode to favorites, normalizes invalid values, and persists changes with event dispatch', () => {
    assert.deepEqual([...DIRECT_QUICK_SAVE_MODES], ['off', 'favorites', 'all']);
    assert.equal(DEFAULT_DIRECT_QUICK_SAVE_MODE, 'favorites');
    assert.equal(loadDirectQuickSaveMode(), 'favorites');

    assert.equal(normalizeDirectQuickSaveMode('off'), 'off');
    assert.equal(normalizeDirectQuickSaveMode('favorites'), 'favorites');
    assert.equal(normalizeDirectQuickSaveMode('all'), 'all');
    assert.equal(normalizeDirectQuickSaveMode('invalid'), 'favorites');
    assert.equal(normalizeDirectQuickSaveMode(null), 'favorites');

    let changedCount = 0;
    window.addEventListener(DIRECT_PREFS_CHANGED_EVENT, () => {
      changedCount += 1;
    });

    setDirectQuickSaveMode('all');
    assert.equal(loadDirectQuickSaveMode(), 'all');
    assert.equal(window.localStorage.getItem(DIRECT_QUICK_SAVE_MODE_STORAGE_KEY), 'all');
    assert.equal(changedCount, 1);

    setDirectQuickSaveMode('off');
    assert.equal(loadDirectQuickSaveMode(), 'off');
    assert.equal(changedCount, 2);

    // Corrupted localStorage value falls back safely to favorites
    window.localStorage.setItem(DIRECT_QUICK_SAVE_MODE_STORAGE_KEY, 'corrupted');
    assert.equal(loadDirectQuickSaveMode(), 'favorites');
  });

  it('evaluates favorites, off, and all modes accurately with Favorites and legacy per-peer overrides', () => {
    const peerPreferences = {
      fav_peer: { isFavorite: true },
      both_peer: { isFavorite: true },
      non_fav_peer: { isFavorite: false },
    };

    // Legacy airbridge_direct_auto_accept_v1 entries
    setAutoAcceptPeer('legacy_peer', 'Studio iPad', true);
    setAutoAcceptPeer('both_peer', 'Work MacBook', true);
    assert.equal(isAutoAcceptPeer('legacy_peer'), true);
    assert.equal(loadAutoAcceptPeers().legacy_peer.label, 'Studio iPad');

    // Mode: favorites (default)
    setDirectQuickSaveMode('favorites');
    assert.deepEqual(
      evaluateDirectDropAutoAccept({ peerId: 'fav_peer', peerPreferences }),
      {
        shouldAutoAccept: true,
        mode: 'favorites',
        source: 'favorite',
        isFavorite: true,
        hasPeerOverride: false,
      }
    );
    assert.deepEqual(
      evaluateDirectDropAutoAccept({ peerId: 'legacy_peer', peerPreferences }),
      {
        shouldAutoAccept: true,
        mode: 'favorites',
        source: 'peer_override',
        isFavorite: false,
        hasPeerOverride: true,
      }
    );
    assert.deepEqual(
      evaluateDirectDropAutoAccept({ peerId: 'both_peer', peerPreferences }),
      {
        shouldAutoAccept: true,
        mode: 'favorites',
        source: 'favorite',
        isFavorite: true,
        hasPeerOverride: true,
      }
    );
    assert.deepEqual(
      evaluateDirectDropAutoAccept({ peerId: 'stranger_peer', peerPreferences }),
      {
        shouldAutoAccept: false,
        mode: 'favorites',
        source: 'none',
        isFavorite: false,
        hasPeerOverride: false,
      }
    );
    assert.equal(shouldAutoAcceptDirectDrop('non_fav_peer', { peerPreferences }), false);

    // Mode: off -> forces manual prompts for EVERY sender, even favorites and legacy overrides
    setDirectQuickSaveMode('off');
    assert.equal(shouldAutoAcceptDirectDrop('fav_peer', { peerPreferences }), false);
    assert.equal(shouldAutoAcceptDirectDrop('legacy_peer', { peerPreferences }), false);
    assert.equal(shouldAutoAcceptDirectDrop('both_peer', { peerPreferences }), false);
    assert.equal(shouldAutoAcceptDirectDrop('stranger_peer', { peerPreferences }), false);
    assert.deepEqual(
      evaluateDirectDropAutoAccept({ peerId: 'both_peer', peerPreferences }),
      {
        shouldAutoAccept: false,
        mode: 'off',
        source: 'none',
        isFavorite: true,
        hasPeerOverride: true,
      }
    );

    // Mode: all -> auto-accepts any valid online room peer, rejects empty peerId
    setDirectQuickSaveMode('all');
    assert.deepEqual(
      evaluateDirectDropAutoAccept({ peerId: 'stranger_peer', peerPreferences }),
      {
        shouldAutoAccept: true,
        mode: 'all',
        source: 'all',
        isFavorite: false,
        hasPeerOverride: false,
      }
    );
    assert.equal(shouldAutoAcceptDirectDrop('', { peerPreferences }), false);
  });

  it('preserves legacy airbridge_direct_auto_accept_v1 entries when toggling overrides', () => {
    window.localStorage.setItem(
      'airbridge_direct_auto_accept_v1',
      JSON.stringify([{ id: 'peer_legacy_1', label: 'Office Laptop', addedAt: 1700000000000 }])
    );

    assert.equal(isAutoAcceptPeer('peer_legacy_1'), true);
    assert.equal(shouldAutoAcceptDirectDrop('peer_legacy_1', { peerPreferences: {} }), true);

    setAutoAcceptPeer('peer_legacy_1', 'Office Laptop', false);
    assert.equal(isAutoAcceptPeer('peer_legacy_1'), false);
    assert.equal(shouldAutoAcceptDirectDrop('peer_legacy_1', { peerPreferences: {} }), false);
  });

  it('resolves Favorites from IndexedDB via resolveDirectDropAutoAccept', async () => {
    Object.defineProperty(globalThis, 'indexedDB', {
      value: createMockIndexedDB(),
      configurable: true,
      writable: true,
    });
    resetHistoryDBForTesting();

    const favRecord = buildPeerPreferenceRecord({
      deviceId: 'dev_fav_idb',
      peer: { deviceId: 'dev_fav_idb', name: 'Pixel 9 Pro', os: 'Android', lastSeenAt: 1700000000000 },
      isFavorite: true,
      nickname: null,
    });
    assert.ok(favRecord);
    await putPeerPreference(favRecord);

    const nicknameOnlyRecord = buildPeerPreferenceRecord({
      deviceId: 'dev_nick_only',
      peer: { deviceId: 'dev_nick_only', name: 'Guest Laptop', os: 'macOS', lastSeenAt: 1700000000000 },
      isFavorite: false,
      nickname: 'Coworker',
    });
    assert.ok(nicknameOnlyRecord);
    await putPeerPreference(nicknameOnlyRecord);

    // Default mode is favorites: IndexedDB favorite auto-accepts, nickname-only does not
    const favEval = await resolveDirectDropAutoAccept('dev_fav_idb');
    assert.equal(favEval.shouldAutoAccept, true);
    assert.equal(favEval.source, 'favorite');
    assert.equal(favEval.isFavorite, true);

    const nickEval = await resolveDirectDropAutoAccept('dev_nick_only');
    assert.equal(nickEval.shouldAutoAccept, false);
    assert.equal(nickEval.source, 'none');
    assert.equal(nickEval.isFavorite, false);

    // Mode off overrides IndexedDB favorite
    setDirectQuickSaveMode('off');
    const offEval = await resolveDirectDropAutoAccept('dev_fav_idb');
    assert.equal(offEval.shouldAutoAccept, false);
    assert.equal(offEval.source, 'none');

    // Mode back to favorites and remove favorite from IndexedDB
    setDirectQuickSaveMode('favorites');
    await deletePeerPreference('dev_fav_idb');
    const afterDeleteEval = await resolveDirectDropAutoAccept('dev_fav_idb');
    assert.equal(afterDeleteEval.shouldAutoAccept, false);
    assert.equal(afterDeleteEval.source, 'none');
  });
});
