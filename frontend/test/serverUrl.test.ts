import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  SERVER_BASE_URL_STORAGE_KEY,
  hydrateExtensionServerOrigin,
  isLoopbackServer,
  normalizeLoopbackOrigin,
  resetExtensionServerOriginCache,
  serverOrigin,
  serverUrl,
  setExtensionServerOrigin,
  setExtensionServerOriginFromNativeResponse,
} from '../src/utils/serverUrl.ts';

type MockWindow = {
  location: { protocol: string; origin: string };
  localStorage: {
    getItem: (key: string) => string | null;
    setItem: (key: string, value: string) => void;
    removeItem: (key: string) => void;
  };
};

type MockChrome = {
  storage: {
    local: {
      get: (key: string) => Promise<Record<string, unknown>>;
      set: (items: Record<string, unknown>) => Promise<void>;
    };
  };
};

describe('serverUrl custom port resolution', () => {
  const g = globalThis as Record<string, unknown>;
  const origWindow = g.window;
  const origChrome = g.chrome;
  let localStore: Map<string, string>;
  let chromeStore: Record<string, unknown>;
  let mockWindow: MockWindow;

  beforeEach(() => {
    resetExtensionServerOriginCache();
    localStore = new Map();
    chromeStore = {};
    mockWindow = {
      location: {
        protocol: 'chrome-extension:',
        origin: 'chrome-extension://mmcdohjcjbkehiabglfbjoppdlclnndc',
      },
      localStorage: {
        getItem: (key) => localStore.get(key) ?? null,
        setItem: (key, value) => {
          localStore.set(key, value);
        },
        removeItem: (key) => {
          localStore.delete(key);
        },
      },
    };
    g.window = mockWindow;
    const mockChrome: MockChrome = {
      storage: {
        local: {
          get: async (key) => (key in chromeStore ? { [key]: chromeStore[key] } : {}),
          set: async (items) => {
            Object.assign(chromeStore, items);
          },
        },
      },
    };
    g.chrome = mockChrome;
  });

  afterEach(() => {
    resetExtensionServerOriginCache();
    if (origWindow === undefined) {
      delete g.window;
    } else {
      g.window = origWindow;
    }
    if (origChrome === undefined) {
      delete g.chrome;
    } else {
      g.chrome = origChrome;
    }
  });

  it('validates loopback HTTP origins and rejects remote, HTTPS, or privileged ports', () => {
    assert.equal(normalizeLoopbackOrigin('http://localhost:8080/'), 'http://localhost:8080');
    assert.equal(normalizeLoopbackOrigin('http://127.0.0.1:9090'), 'http://127.0.0.1:9090');
    assert.equal(normalizeLoopbackOrigin('http://[::1]:8081'), 'http://[::1]:8081');

    assert.equal(normalizeLoopbackOrigin('http://192.168.1.50:8080'), null);
    assert.equal(normalizeLoopbackOrigin('https://localhost:8443'), null);
    assert.equal(normalizeLoopbackOrigin('http://localhost:80'), null);
    assert.equal(normalizeLoopbackOrigin('http://localhost:1023'), null);
    assert.equal(normalizeLoopbackOrigin('http://localhost:65536'), null);
    assert.equal(normalizeLoopbackOrigin('http://user:pass@localhost:8080'), null);
  });

  it('falls back to http://localhost:5050 in extension mode and updates from native host responses', () => {
    assert.equal(serverOrigin(), 'http://localhost:5050');
    assert.equal(serverUrl('/api/info'), 'http://localhost:5050/api/info');
    assert.equal(isLoopbackServer(), true);

    const updated = setExtensionServerOriginFromNativeResponse({
      ok: true,
      running: true,
      port: 8080,
      baseUrl: 'http://localhost:8080',
    });
    assert.equal(updated, 'http://localhost:8080');
    assert.equal(serverOrigin(), 'http://localhost:8080');
    assert.equal(serverUrl('/ws'), 'http://localhost:8080/ws');
    assert.equal(localStore.get(SERVER_BASE_URL_STORAGE_KEY), 'http://localhost:8080');
    assert.equal(chromeStore[SERVER_BASE_URL_STORAGE_KEY], 'http://localhost:8080');

    // Invalid origins are ignored and do not overwrite valid cached origin
    assert.equal(setExtensionServerOrigin('http://192.168.1.10:8080'), null);
    assert.equal(serverOrigin(), 'http://localhost:8080');
  });

  it('hydrates cached origin from chrome.storage.local and preserves window.location.origin outside extension', async () => {
    chromeStore[SERVER_BASE_URL_STORAGE_KEY] = 'http://127.0.0.1:9191';
    const hydrated = await hydrateExtensionServerOrigin();
    assert.equal(hydrated, 'http://127.0.0.1:9191');
    assert.equal(serverOrigin(), 'http://127.0.0.1:9191');
    assert.equal(localStore.get(SERVER_BASE_URL_STORAGE_KEY), 'http://127.0.0.1:9191');

    mockWindow.location = { protocol: 'http:', origin: 'http://192.168.1.42:8080' };
    assert.equal(serverOrigin(), 'http://192.168.1.42:8080');
    assert.equal(isLoopbackServer(), false);
  });
});
