const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const clipboardClient = require('../../extension/clipboard-client.js');

describe('extension/clipboard-client.js', () => {
  it('exports expected constants and attaches to globalThis in browser/worker scopes', () => {
    assert.equal(clipboardClient.API_BASE, 'http://localhost:5050');
    assert.equal(clipboardClient.NATIVE_HOST_NAME, 'com.airbridge.host');
    assert.equal(clipboardClient.MAX_CLIPBOARD_BYTES, 256 * 1024);

    const scriptPath = path.resolve(
      __dirname,
      '../../extension/clipboard-client.js',
    );
    const code = fs.readFileSync(scriptPath, 'utf8');
    const sandbox = { TextEncoder };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(code, sandbox, { filename: 'clipboard-client.js' });

    assert.ok(sandbox.AirBridgeClipboardClient);
    assert.equal(
      sandbox.AirBridgeClipboardClient.API_BASE,
      clipboardClient.API_BASE,
    );
    assert.equal(
      sandbox.AirBridgeClipboardClient.NATIVE_HOST_NAME,
      clipboardClient.NATIVE_HOST_NAME,
    );
    assert.equal(
      sandbox.AirBridgeClipboardClient.MAX_CLIPBOARD_BYTES,
      clipboardClient.MAX_CLIPBOARD_BYTES,
    );
    assert.equal(
      typeof sandbox.AirBridgeClipboardClient.sendClipboardWithAutoStart,
      'function',
    );
  });

  it('loads clipboard-client.js before popup.js with defer in popup.html', () => {
    const popupHtmlPath = path.resolve(__dirname, '../../extension/popup.html');
    const html = fs.readFileSync(popupHtmlPath, 'utf8');
    const clientIdx = html.indexOf(
      '<script defer src="clipboard-client.js"></script>',
    );
    const popupIdx = html.indexOf('<script defer src="popup.js"></script>');

    assert.ok(clientIdx >= 0, 'popup.html should load clipboard-client.js');
    assert.ok(popupIdx >= 0, 'popup.html should load popup.js');
    assert.ok(
      clientIdx < popupIdx,
      'clipboard-client.js must load before popup.js',
    );
  });

  it('supports MV3 service-worker importScripts and browser global loading', async () => {
    const extDir = path.resolve(__dirname, '../../extension');
    const clientCode = fs.readFileSync(
      path.join(extDir, 'clipboard-client.js'),
      'utf8',
    );
    const backgroundCode = fs.readFileSync(
      path.join(extDir, 'background.js'),
      'utf8',
    );
    const popupCode = fs.readFileSync(path.join(extDir, 'popup.js'), 'utf8');

    // Simulate MV3 classic service worker scope (importScripts, no module/require)
    const importedFiles = [];
    const swSandbox = {
      TextEncoder,
      setTimeout,
      clearTimeout,
      importScripts: (...files) => {
        for (const file of files) {
          importedFiles.push(file);
          const code = fs.readFileSync(path.join(extDir, file), 'utf8');
          vm.runInContext(code, swContext, { filename: file });
        }
      },
    };
    swSandbox.globalThis = swSandbox;
    const swContext = vm.createContext(swSandbox);
    vm.runInContext(backgroundCode, swContext, { filename: 'background.js' });

    assert.deepEqual(importedFiles, ['clipboard-client.js']);
    assert.ok(swSandbox.AirBridgeClipboardClient);
    await assert.rejects(
      () => swSandbox.sendTextToAirBridge('   '),
      (err) => err.message === 'Clipboard text is required.',
    );
    await assert.rejects(
      () =>
        swSandbox.sendTextToAirBridge('hello', {
          chromeApi: {
            runtime: {
              sendNativeMessage: async () => ({
                ok: false,
                status: 500,
              }),
            },
          },
        }),
      (err) => err.message === 'Failed to send (500)' && err.status === 500,
    );

    // Simulate browser popup scope (clipboard-client.js then popup.js, no module/require)
    const browserSandbox = { TextEncoder };
    browserSandbox.globalThis = browserSandbox;
    const browserContext = vm.createContext(browserSandbox);
    vm.runInContext(clientCode, browserContext, {
      filename: 'clipboard-client.js',
    });
    vm.runInContext(popupCode, browserContext, { filename: 'popup.js' });

    assert.deepEqual(
      { ...browserSandbox.validateClipboardText('') },
      {
        valid: false,
        error: 'Enter a link or note to send.',
      },
    );
    assert.deepEqual(
      { ...browserSandbox.validateClipboardText('a'.repeat(256 * 1024 + 1)) },
      {
        valid: false,
        error: 'Text exceeds the 256 KiB limit.',
      },
    );
    await assert.rejects(
      () =>
        browserSandbox.postClipboardPayload('hello', {
          chromeApi: {
            runtime: {
              sendNativeMessage: async () => ({
                ok: false,
                status: 500,
              }),
            },
          },
        }),
      (err) => err.message === 'Could not send (500).' && err.status === 500,
    );
  });

  it('measures UTF-8 byte length and validates boundary cases', () => {
    assert.equal(clipboardClient.getUtf8ByteLength('hello'), 5);
    assert.equal(clipboardClient.getUtf8ByteLength('😀'), 4);

    assert.deepEqual(clipboardClient.validateClipboardText(''), {
      valid: false,
      error: 'Clipboard text is required.',
    });
    assert.deepEqual(clipboardClient.validateClipboardText('   \t\n '), {
      valid: false,
      error: 'Clipboard text is required.',
    });
    assert.deepEqual(clipboardClient.validateClipboardText(null), {
      valid: false,
      error: 'Clipboard text is required.',
    });

    assert.deepEqual(
      clipboardClient.validateClipboardText(
        'a'.repeat(clipboardClient.MAX_CLIPBOARD_BYTES),
      ),
      { valid: true, error: '' },
    );
    assert.deepEqual(
      clipboardClient.validateClipboardText(
        'a'.repeat(clipboardClient.MAX_CLIPBOARD_BYTES + 1),
      ),
      {
        valid: false,
        error: 'Clipboard text exceeds the 256 KiB limit.',
      },
    );

    // 64 * 1024 four-byte emoji = exact 256 KiB
    assert.deepEqual(
      clipboardClient.validateClipboardText('😀'.repeat(64 * 1024)),
      { valid: true, error: '' },
    );
    assert.deepEqual(
      clipboardClient.validateClipboardText('😀'.repeat(64 * 1024 + 1)),
      {
        valid: false,
        error: 'Clipboard text exceeds the 256 KiB limit.',
      },
    );

    assert.deepEqual(
      clipboardClient.validateClipboardText('', {
        emptyMessage: 'Custom empty',
      }),
      { valid: false, error: 'Custom empty' },
    );
    assert.deepEqual(
      clipboardClient.validateClipboardText('hello', {
        maxBytes: 4,
        tooLongMessage: 'Custom too long',
      }),
      { valid: false, error: 'Custom too long' },
    );
  });

  it('proxies clipboard and info payloads through the native host and propagates status/offline errors', async () => {
    const calls = [];
    const okResult = await clipboardClient.postClipboardText('hello', {
      chromeApi: {
        runtime: {
          sendNativeMessage: async (host, payload) => {
            calls.push({ host, payload });
            return {
              ok: true,
              port: 8080,
              url: 'http://localhost:8080',
              data: { ok: true, id: 'clip_1' },
            };
          },
        },
      },
    });
    assert.deepEqual(okResult, { ok: true, id: 'clip_1' });
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], {
      host: 'com.airbridge.host',
      payload: { action: 'postClipboard', text: 'hello' },
    });

    const infoResult = await clipboardClient.getServerInfo({
      chromeApi: {
        runtime: {
          sendNativeMessage: async (_host, payload) => {
            assert.deepEqual(payload, { action: 'getInfo' });
            return {
              ok: true,
              port: 8080,
              url: 'http://localhost:8080',
              info: { port: 8080, connectedCount: 3 },
            };
          },
        },
      },
    });
    assert.deepEqual(infoResult, { port: 8080, connectedCount: 3 });

    assert.equal(
      clipboardClient.normalizeDashboardUrl('http://localhost:8080/foo'),
      'http://localhost:8080',
    );
    assert.equal(
      clipboardClient.normalizeDashboardUrl('http://127.0.0.1:9090'),
      'http://127.0.0.1:9090',
    );
    assert.equal(
      clipboardClient.normalizeDashboardUrl('https://evil.example.com:8080'),
      'http://localhost:5050',
    );
    assert.equal(
      clipboardClient.normalizeDashboardUrl(''),
      'http://localhost:5050',
    );

    await assert.rejects(
      () =>
        clipboardClient.postClipboardText('hello', {
          chromeApi: {
            runtime: {
              sendNativeMessage: async () => ({
                ok: false,
                status: 413,
                error: 'Payload too large',
              }),
            },
          },
        }),
      (err) => err.message === 'Payload too large' && err.status === 413,
    );

    await assert.rejects(
      () =>
        clipboardClient.postClipboardText('hello', {
          chromeApi: {
            runtime: {
              sendNativeMessage: async () => ({
                ok: false,
                status: 502,
              }),
            },
          },
        }),
      (err) => err.message === 'Failed to send (502)' && err.status === 502,
    );

    await assert.rejects(
      () =>
        clipboardClient.postClipboardText('hello', {
          formatFallbackError: (status) => `Could not send (${status}).`,
          chromeApi: {
            runtime: {
              sendNativeMessage: async () => ({
                ok: false,
                status: 503,
              }),
            },
          },
        }),
      (err) => err.message === 'Could not send (503).' && err.status === 503,
    );
  });

  it('handles native-host messaging availability, transport errors, and response checks', async () => {
    await assert.rejects(
      () =>
        clipboardClient.sendNativeHostMessage('ensureServer', {
          chromeApi: null,
        }),
      /Native host unavailable\./,
    );

    await assert.rejects(
      () =>
        clipboardClient.sendNativeHostMessage('getStatus', {
          chromeApi: {},
          unavailableMessage: 'Custom unavailable',
        }),
      /Custom unavailable/,
    );

    const transportErr = new Error('Specified native messaging host not found');
    await assert.rejects(
      () =>
        clipboardClient.sendNativeHostMessage('ensureServer', {
          chromeApi: {
            runtime: {
              sendNativeMessage: async () => {
                throw transportErr;
              },
            },
          },
        }),
      (err) => err === transportErr,
    );

    await assert.rejects(
      () =>
        clipboardClient.sendNativeHostMessage('getStatus', {
          chromeApi: {
            runtime: {
              id: 'abc123',
              sendNativeMessage: async () => {
                throw transportErr;
              },
            },
          },
          formatTransportError: (_err, api) => `Setup ${api.runtime.id}`,
        }),
      (err) => err.message === 'Setup abc123',
    );

    await assert.rejects(
      () =>
        clipboardClient.sendNativeHostMessage('ensureServer', {
          chromeApi: {
            runtime: {
              sendNativeMessage: async () => ({
                ok: false,
                error: 'Port busy',
              }),
            },
          },
        }),
      /Port busy/,
    );

    await assert.rejects(
      () =>
        clipboardClient.sendNativeHostMessage('ensureServer', {
          chromeApi: {
            runtime: {
              sendNativeMessage: async () => ({ ok: false }),
            },
          },
          fallbackErrorMessage: 'Could not start AirBridge server.',
        }),
      /Could not start AirBridge server\./,
    );

    const received = [];
    const okRes = await clipboardClient.sendNativeHostMessage('ensureServer', {
      chromeApi: {
        runtime: {
          sendNativeMessage: async (host, payload) => {
            received.push({ host, payload });
            return { ok: true, running: true };
          },
        },
      },
    });
    assert.deepEqual(okRes, { ok: true, running: true });
    assert.deepEqual(received, [
      { host: 'com.airbridge.host', payload: { action: 'ensureServer' } },
    ]);
  });

  it('orchestrates validation, HTTP error passthrough, and single-retry auto-start on offline errors', async () => {
    let nativeCalls = 0;
    await assert.rejects(
      () =>
        clipboardClient.sendClipboardWithAutoStart('   ', {
          chromeApi: {
            runtime: {
              sendNativeMessage: async () => {
                nativeCalls += 1;
                return { ok: true, data: {} };
              },
            },
          },
        }),
      /Clipboard text is required\./,
    );
    assert.equal(nativeCalls, 0);

    // Immediate success
    const direct = await clipboardClient.sendClipboardWithAutoStart('note', {
      chromeApi: {
        runtime: {
          sendNativeMessage: async () => ({
            ok: true,
            data: { ok: true },
          }),
        },
      },
    });
    assert.deepEqual(direct, { data: { ok: true }, startedServer: false });

    // HTTP status error does not trigger onStartingServer or ensureServer
    let startingCalled = 0;
    let ensureCalled = 0;
    await assert.rejects(
      () =>
        clipboardClient.sendClipboardWithAutoStart('note', {
          chromeApi: {
            runtime: {
              sendNativeMessage: async () => ({
                ok: false,
                status: 400,
                error: 'Bad request',
              }),
            },
          },
          onStartingServer: () => {
            startingCalled += 1;
          },
          ensureServer: async () => {
            ensureCalled += 1;
          },
        }),
      (err) => err.message === 'Bad request' && err.status === 400,
    );
    assert.equal(startingCalled, 0);
    assert.equal(ensureCalled, 0);

    // Native host missing does not trigger ensureServer
    let missingEnsureCalls = 0;
    await assert.rejects(
      () =>
        clipboardClient.sendClipboardWithAutoStart('note', {
          chromeApi: null,
          unavailableMessage: 'Host setup required.',
          ensureServer: async () => {
            missingEnsureCalls += 1;
          },
        }),
      /Host setup required\./,
    );
    assert.equal(missingEnsureCalls, 0);

    // Offline server without ensureServer throws default offline message
    await assert.rejects(
      () =>
        clipboardClient.sendClipboardWithAutoStart('note', {
          chromeApi: {
            runtime: {
              sendNativeMessage: async () => ({
                ok: false,
                offline: true,
                error: 'AirBridge server is offline.',
              }),
            },
          },
        }),
      /AirBridge server is offline\./,
    );

    // Offline server triggers onStartingServer, ensureServer, and retries exactly once
    const events = [];
    let attempt = 0;
    const retried = await clipboardClient.sendClipboardWithAutoStart('note', {
      chromeApi: {
        runtime: {
          sendNativeMessage: async () => {
            attempt += 1;
            events.push(`post:${attempt}`);
            if (attempt === 1) {
              return {
                ok: false,
                offline: true,
                error: 'AirBridge server is offline.',
              };
            }
            return {
              ok: true,
              data: { ok: true, attempt },
            };
          },
        },
      },
      onStartingServer: () => {
        events.push('starting');
      },
      ensureServer: async () => {
        events.push('ensure');
      },
    });
    assert.deepEqual(retried, {
      data: { ok: true, attempt: 2 },
      startedServer: true,
    });
    assert.deepEqual(events, ['post:1', 'starting', 'ensure', 'post:2']);

    // Retry failure stops after 2 total post attempts
    let retryFailAttempts = 0;
    let retryEnsureCalls = 0;
    await assert.rejects(
      () =>
        clipboardClient.sendClipboardWithAutoStart('note', {
          chromeApi: {
            runtime: {
              sendNativeMessage: async () => {
                retryFailAttempts += 1;
                return {
                  ok: false,
                  offline: true,
                  error: `offline #${retryFailAttempts}`,
                };
              },
            },
          },
          ensureServer: async () => {
            retryEnsureCalls += 1;
          },
        }),
      /offline #2/,
    );
    assert.equal(retryFailAttempts, 2);
    assert.equal(retryEnsureCalls, 1);
  });
});
