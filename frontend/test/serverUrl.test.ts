import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import {
  isExtensionProtocol,
  isLoopbackServer,
  normalizeServerOrigin,
  resolveServerOrigin,
  serverOrigin,
  serverUrl,
  setResolvedServerOrigin,
} from '../src/utils/serverUrl.ts';

const globalAny = globalThis as Record<string, unknown>;
const originalWindow = globalAny.window;
const originalBrowser = globalAny.browser;
const originalChrome = globalAny.chrome;

function restoreGlobals() {
  if (originalWindow === undefined) {
    delete globalAny.window;
  } else {
    globalAny.window = originalWindow;
  }
  if (originalBrowser === undefined) {
    delete globalAny.browser;
  } else {
    globalAny.browser = originalBrowser;
  }
  if (originalChrome === undefined) {
    delete globalAny.chrome;
  } else {
    globalAny.chrome = originalChrome;
  }
  setResolvedServerOrigin(null);
}

describe('serverUrl utilities', () => {
  afterEach(() => {
    restoreGlobals();
  });

  it('recognizes both chrome-extension: and moz-extension: protocols', () => {
    assert.equal(isExtensionProtocol('chrome-extension:'), true);
    assert.equal(isExtensionProtocol('moz-extension:'), true);
    assert.equal(isExtensionProtocol('http:'), false);
    assert.equal(isExtensionProtocol('https:'), false);
  });

  it('normalizes valid HTTP/HTTPS origins and rejects unsafe schemes or invalid ports', () => {
    assert.equal(
      normalizeServerOrigin('http://192.168.1.50:8080/path'),
      'http://192.168.1.50:8080',
    );
    assert.equal(
      normalizeServerOrigin('https://airbridge.local:5443'),
      'https://airbridge.local:5443',
    );
    assert.equal(
      normalizeServerOrigin('192.168.1.50:5151'),
      'http://192.168.1.50:5151',
    );
    assert.equal(normalizeServerOrigin('javascript:alert(1)'), null);
    assert.equal(normalizeServerOrigin('file:///etc/passwd'), null);
    assert.equal(normalizeServerOrigin('http://localhost:0'), null);
    assert.equal(normalizeServerOrigin('http://localhost:70000'), null);
    assert.equal(normalizeServerOrigin('http://user:pass@localhost:5050'), null);
  });

  it('resolves custom LAN server URL from browser.storage.local under moz-extension:', async () => {
    globalAny.window = {
      location: {
        protocol: 'moz-extension:',
        origin: 'moz-extension://12345678-1234-1234-1234-123456789abc',
      },
    };
    globalAny.browser = {
      storage: {
        local: {
          get: async (key: string) =>
            key === 'airbridge_custom_server_url'
              ? { airbridge_custom_server_url: 'http://192.168.1.50:8080' }
              : {},
        },
      },
    };

    const resolved = await resolveServerOrigin();
    assert.equal(resolved, 'http://192.168.1.50:8080');
    assert.equal(serverOrigin(), 'http://192.168.1.50:8080');
    assert.equal(serverUrl('/api/info'), 'http://192.168.1.50:8080/api/info');
    assert.equal(isLoopbackServer(), false);
  });

  it('discovers dynamic local port from native host getStatus under moz-extension:', async () => {
    globalAny.window = {
      location: {
        protocol: 'moz-extension:',
        origin: 'moz-extension://12345678-1234-1234-1234-123456789abc',
      },
    };
    globalAny.browser = {
      storage: {
        local: {
          get: async () => ({}),
        },
      },
      runtime: {
        sendNativeMessage: async (_host: string, message: { action: string }) => {
          if (message.action === 'getStatus') {
            return { ok: true, running: true, port: 5151, url: 'http://localhost:5151' };
          }
          return { ok: true };
        },
      },
    };

    const resolved = await resolveServerOrigin();
    assert.equal(resolved, 'http://localhost:5151');
    assert.equal(serverOrigin(), 'http://localhost:5151');
    assert.equal(isLoopbackServer(), true);
  });
});
