import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  CUSTOM_SERVER_URL_STORAGE_KEY,
  DEFAULT_LOCAL_SERVER_ORIGIN,
  DISCOVERED_SERVER_URL_STORAGE_KEY,
  SERVER_MODE_STORAGE_KEY,
  getResolvedServerMode,
  normalizeServerOrigin,
  resetResolvedServerOrigin,
  resolveServerOrigin,
  type ExtensionChromeLike,
} from '../src/utils/serverUrl.ts';

describe('frontend/src/utils/serverUrl.ts', () => {
  beforeEach(() => {
    resetResolvedServerOrigin();
  });

  it('validates http/https URLs and port bounds 1..65535', () => {
    assert.deepEqual(normalizeServerOrigin('http://192.168.1.42:5151/'), {
      ok: true,
      origin: 'http://192.168.1.42:5151',
      port: 5151,
    });
    assert.deepEqual(normalizeServerOrigin('https://host.local:5443'), {
      ok: true,
      origin: 'https://host.local:5443',
      port: 5443,
    });
    assert.equal(normalizeServerOrigin('ftp://192.168.1.42:21').ok, false);
    assert.equal(normalizeServerOrigin('http://192.168.1.42:0').ok, false);
    assert.equal(normalizeServerOrigin('http://192.168.1.42:70000').ok, false);
    assert.equal(normalizeServerOrigin('').ok, false);
  });

  it('resolves saved custom LAN URL from chrome.storage.local in custom mode', async () => {
    const chromeApi: ExtensionChromeLike = {
      storage: {
        local: {
          get: async () => ({
            [SERVER_MODE_STORAGE_KEY]: 'custom',
            [CUSTOM_SERVER_URL_STORAGE_KEY]: 'http://192.168.1.42:5151',
          }),
        },
      },
    };

    const origin = await resolveServerOrigin({
      chromeApi,
      isExtensionContext: true,
    });
    assert.equal(origin, 'http://192.168.1.42:5151');
    assert.equal(getResolvedServerMode(), 'custom');
  });

  it('discovers dynamic local port from native host getStatus and caches it', async () => {
    const saved: Record<string, unknown> = {};
    const chromeApi: ExtensionChromeLike = {
      storage: {
        local: {
          get: async () => ({ [SERVER_MODE_STORAGE_KEY]: 'local' }),
          set: async (items) => {
            Object.assign(saved, items);
          },
        },
      },
      runtime: {
        sendNativeMessage: async () => ({
          ok: true,
          running: true,
          port: 5151,
          url: 'http://localhost:5151',
        }),
      },
    };

    const origin = await resolveServerOrigin({
      chromeApi,
      isExtensionContext: true,
    });
    assert.equal(origin, 'http://localhost:5151');
    assert.equal(getResolvedServerMode(), 'local');
    assert.equal(saved[DISCOVERED_SERVER_URL_STORAGE_KEY], 'http://localhost:5151');
  });

  it('falls back to cached discovered URL and then default localhost:5050 when native host is unavailable', async () => {
    const cachedOrigin = await resolveServerOrigin({
      chromeApi: {
        storage: {
          local: {
            get: async () => ({
              [SERVER_MODE_STORAGE_KEY]: 'local',
              [DISCOVERED_SERVER_URL_STORAGE_KEY]: 'http://localhost:6060',
            }),
          },
        },
      },
      isExtensionContext: true,
    });
    assert.equal(cachedOrigin, 'http://localhost:6060');

    const defaultOrigin = await resolveServerOrigin({
      chromeApi: null,
      isExtensionContext: true,
    });
    assert.equal(defaultOrigin, DEFAULT_LOCAL_SERVER_ORIGIN);
  });
});
