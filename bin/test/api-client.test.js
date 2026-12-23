'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');

const { requestRaw, requestJson } = require('../lib/apiClient');

function createMockResponse({
  ok = true,
  status = 200,
  headers = {},
  json,
  text,
  body = null,
} = {}) {
  const normalized = new Map(
    Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]),
  );
  return {
    ok,
    status,
    headers: {
      get(name) {
        return normalized.get(String(name).toLowerCase()) ?? null;
      },
    },
    body,
    json:
      json ||
      (async () => {
        throw new Error('Unexpected json() call');
      }),
    text:
      text ||
      (async () => {
        return '';
      }),
  };
}

describe('CLI shared HTTP wrapper (bin/lib/apiClient.js)', () => {
  it('requestJson injects X-AirBridge-Pin when truthy, preserves custom headers, and returns parsed JSON', async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, init });
      return createMockResponse({
        ok: true,
        status: 200,
        headers: { 'content-type': 'application/json' },
        json: async () => ({ success: true, items: ['a.txt'] }),
      });
    };

    const customHeaders = {
      Accept: 'application/json',
      'X-AirBridge-Host-Token': 'deadbeef',
    };
    const data = await requestJson({
      url: 'http://127.0.0.1:3000/api/files',
      method: 'POST',
      pin: '1234',
      headers: customHeaders,
      body: JSON.stringify({ hello: 'world' }),
      fetchImpl,
    });

    assert.deepEqual(data, { success: true, items: ['a.txt'] });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'http://127.0.0.1:3000/api/files');
    assert.equal(calls[0].init.method, 'POST');
    assert.equal(calls[0].init.headers['X-AirBridge-Pin'], '1234');
    assert.equal(calls[0].init.headers['X-AirBridge-Host-Token'], 'deadbeef');
    assert.equal(calls[0].init.headers.Accept, 'application/json');
    assert.equal(calls[0].init.body, JSON.stringify({ hello: 'world' }));
    assert.equal(
      Object.prototype.hasOwnProperty.call(calls[0].init, 'signal'),
      false,
    );
    // Ensure caller headers object was not mutated
    assert.equal(
      Object.prototype.hasOwnProperty.call(customHeaders, 'X-AirBridge-Pin'),
      false,
    );
  });

  it('omits X-AirBridge-Pin when pin is falsy and omits body on GET', async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, init });
      return createMockResponse({
        ok: true,
        status: 200,
        headers: { 'content-type': 'application/json' },
        json: async () => ({ ok: true }),
      });
    };

    await requestJson({
      url: 'http://127.0.0.1:3000/api/clipboard',
      pin: '',
      headers: { Accept: 'application/json' },
      fetchImpl,
    });

    assert.equal(calls[0].init.method, 'GET');
    assert.equal(
      Object.prototype.hasOwnProperty.call(
        calls[0].init.headers,
        'X-AirBridge-Pin',
      ),
      false,
    );
    assert.equal(
      Object.prototype.hasOwnProperty.call(calls[0].init, 'body'),
      false,
    );
  });

  it('decodes JSON error payloads, sets err.statusCode, and invokes decorateError before throwing', async () => {
    let decoratedStatus = null;
    const fetchImpl = async () =>
      createMockResponse({
        ok: false,
        status: 403,
        headers: { 'content-type': 'application/json; charset=utf-8' },
        json: async () => ({ error: 'Invalid PIN' }),
      });

    await assert.rejects(
      () =>
        requestJson({
          url: 'http://127.0.0.1:3000/api/files',
          fetchImpl,
          fallbackMessage: 'Failed to list files',
          decorateError: (err, response) => {
            decoratedStatus = response.status;
            err.customTag = 'pin-denied';
          },
        }),
      (err) => {
        assert.equal(err.message, 'Invalid PIN');
        assert.equal(err.statusCode, 403);
        assert.equal(err.customTag, 'pin-denied');
        return true;
      },
    );
    assert.equal(decoratedStatus, 403);
  });

  it('falls back to trimmed plain-text error bodies capped at 200 characters', async () => {
    const longBody = `   ${'x'.repeat(250)}   `;
    const fetchImpl = async () =>
      createMockResponse({
        ok: false,
        status: 502,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
        text: async () => longBody,
      });

    await assert.rejects(
      () =>
        requestJson({
          url: 'http://127.0.0.1:3000/api/upload',
          fetchImpl,
          fallbackMessage: 'Upload failed',
        }),
      (err) => {
        assert.equal(err.statusCode, 502);
        assert.equal(err.message.length, 200);
        assert.equal(err.message, 'x'.repeat(200));
        return true;
      },
    );
  });

  it('uses fallbackMessage with HTTP status when error body is empty or whitespace', async () => {
    const fetchImpl = async () =>
      createMockResponse({
        ok: false,
        status: 503,
        headers: { 'content-type': 'text/plain' },
        text: async () => '   \n\t  ',
      });

    await assert.rejects(
      () =>
        requestRaw({
          url: 'http://127.0.0.1:3000/api/files/report.pdf',
          fetchImpl,
          fallbackMessage: 'Download failed',
        }),
      (err) => {
        assert.equal(err.statusCode, 503);
        assert.equal(err.message, 'Download failed (HTTP 503)');
        return true;
      },
    );
  });

  it('requestRaw returns streaming responses directly and supports Range headers and allowedStatuses', async () => {
    const calls = [];
    const streamBody = Readable.from([
      Buffer.from('chunk-1'),
      Buffer.from('chunk-2'),
    ]);
    const fetchImpl = async (url, init) => {
      calls.push({ url, init });
      if (url.endsWith('/complete')) {
        return createMockResponse({
          ok: false,
          status: 416,
          headers: { 'content-range': 'bytes */14' },
        });
      }
      return createMockResponse({
        ok: true,
        status: 206,
        headers: {
          'content-type': 'application/octet-stream',
          'content-range': 'bytes 7-13/14',
        },
        body: streamBody,
      });
    };

    const partialRes = await requestRaw({
      url: 'http://127.0.0.1:3000/api/files/data.bin',
      pin: '4321',
      headers: { Range: 'bytes=7-' },
      fetchImpl,
    });
    assert.equal(partialRes.status, 206);
    assert.equal(partialRes.body, streamBody);
    assert.equal(calls[0].init.headers['X-AirBridge-Pin'], '4321');
    assert.equal(calls[0].init.headers.Range, 'bytes=7-');

    const rangeRes = await requestRaw({
      url: 'http://127.0.0.1:3000/api/files/complete',
      headers: { Range: 'bytes=14-' },
      allowedStatuses: [416],
      fetchImpl,
    });
    assert.equal(rangeRes.status, 416);
    assert.equal(rangeRes.headers.get('content-range'), 'bytes */14');
  });

  it('propagates AbortSignal to fetchImpl and surfaces AbortError rejections', async () => {
    const controller = new AbortController();
    let seenSignal = null;
    const fetchImpl = async (_url, init) => {
      seenSignal = init.signal;
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          const abortErr = new Error('The operation was aborted.');
          abortErr.name = 'AbortError';
          reject(abortErr);
        });
      });
    };

    const reqPromise = requestJson({
      url: 'http://127.0.0.1:3000/api/upload',
      method: 'POST',
      signal: controller.signal,
      fetchImpl,
    });

    controller.abort();

    await assert.rejects(
      () => reqPromise,
      (err) => err && err.name === 'AbortError',
    );
    assert.equal(seenSignal, controller.signal);
  });

  it('requestJson returns null on unparseable OK JSON unless invalidJsonMessage is set', async () => {
    const fetchImpl = async () =>
      createMockResponse({
        ok: true,
        status: 200,
        headers: { 'content-type': 'application/json' },
        json: async () => {
          throw new SyntaxError('Unexpected end of JSON input');
        },
      });

    const nullableResult = await requestJson({
      url: 'http://127.0.0.1:3000/api/upload',
      fetchImpl,
    });
    assert.equal(nullableResult, null);

    await assert.rejects(
      () =>
        requestJson({
          url: 'http://127.0.0.1:3000/api/files',
          fetchImpl,
          invalidJsonMessage: 'Server returned invalid JSON for file listing.',
        }),
      /Server returned invalid JSON for file listing\./,
    );
  });
});
