'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { parseJsonResponse, readJsonResponse } = require('../lib/httpJson');

function createMockResponse({ ok, status, jsonImpl }) {
  return {
    ok,
    status,
    json: jsonImpl,
  };
}

describe('bin/lib/httpJson helpers', () => {
  describe('parseJsonResponse', () => {
    it('returns parsed JSON payload when response.json() succeeds', async () => {
      const response = createMockResponse({
        ok: true,
        status: 200,
        jsonImpl: async () => ({ ok: true, count: 3 }),
      });

      const payload = await parseJsonResponse(response);
      assert.deepEqual(payload, { ok: true, count: 3 });
    });

    it('returns null when response.json() throws', async () => {
      const response = createMockResponse({
        ok: true,
        status: 200,
        jsonImpl: async () => {
          throw new SyntaxError('Unexpected token');
        },
      });

      const payload = await parseJsonResponse(response);
      assert.equal(payload, null);
    });
  });

  describe('readJsonResponse', () => {
    it('returns parsed payload on ok response', async () => {
      const response = createMockResponse({
        ok: true,
        status: 200,
        jsonImpl: async () => ({ items: [{ text: 'hello' }] }),
      });

      const payload = await readJsonResponse(
        response,
        'Clipboard fetch failed with HTTP',
      );
      assert.deepEqual(payload, { items: [{ text: 'hello' }] });
    });

    it('returns null on ok response when JSON parsing fails', async () => {
      const response = createMockResponse({
        ok: true,
        status: 204,
        jsonImpl: async () => {
          throw new SyntaxError('Unexpected end of JSON input');
        },
      });

      const payload = await readJsonResponse(
        response,
        'Upload failed with HTTP',
      );
      assert.equal(payload, null);
    });

    it('throws error with server payload.error and statusCode on non-ok response', async () => {
      const response = createMockResponse({
        ok: false,
        status: 403,
        jsonImpl: async () => ({ error: 'Invalid PIN' }),
      });

      await assert.rejects(
        () => readJsonResponse(response, 'Clipboard sync failed with HTTP'),
        (err) => {
          assert.equal(err.message, 'Invalid PIN');
          assert.equal(err.statusCode, 403);
          return true;
        },
      );
    });

    it('falls back to prefix and status when non-ok response has non-JSON body', async () => {
      const response = createMockResponse({
        ok: false,
        status: 502,
        jsonImpl: async () => {
          throw new SyntaxError('Bad Gateway');
        },
      });

      await assert.rejects(
        () => readJsonResponse(response, 'Local staging failed with HTTP'),
        (err) => {
          assert.equal(err.message, 'Local staging failed with HTTP 502');
          assert.equal(err.statusCode, 502);
          return true;
        },
      );
    });

    it('falls back to prefix and status when non-ok JSON payload lacks error field', async () => {
      const response = createMockResponse({
        ok: false,
        status: 500,
        jsonImpl: async () => ({ detail: 'something else' }),
      });

      await assert.rejects(
        () => readJsonResponse(response, 'Upload failed with HTTP'),
        (err) => {
          assert.equal(err.message, 'Upload failed with HTTP 500');
          assert.equal(err.statusCode, 500);
          return true;
        },
      );
    });
  });
});
