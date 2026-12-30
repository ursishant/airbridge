import { describe, it, beforeEach, before, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  bootstrapHostToken,
  getHostToken,
  setHostToken,
} from '../src/utils/device.ts';

describe('bootstrapHostToken', () => {
  const originalWindow = globalThis.window;

  before(() => {
    Object.defineProperty(globalThis, 'window', {
      value: { location: { origin: 'http://127.0.0.1:5050' } },
      configurable: true,
      writable: true,
    });
  });

  after(() => {
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      Object.defineProperty(globalThis, 'window', {
        value: originalWindow,
        configurable: true,
        writable: true,
      });
    }
  });

  beforeEach(() => {
    setHostToken('');
  });

  it('calls POST /api/host/bootstrap-token and stores the returned hostToken', async () => {
    const calls: Array<{ url: string; method?: string }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), method: init?.method });
      return new Response(JSON.stringify({ hostToken: 'host_secret_123' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const token = await bootstrapHostToken(mockFetch);
    assert.equal(token, 'host_secret_123');
    assert.equal(getHostToken(), 'host_secret_123');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, 'POST');
    assert.ok(calls[0].url.endsWith('/api/host/bootstrap-token'));
  });

  it('returns empty string and leaves hostToken unset on 403 rejection', async () => {
    const mockFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ error: 'Forbidden' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' },
      });

    const token = await bootstrapHostToken(mockFetch);
    assert.equal(token, '');
    assert.equal(getHostToken(), '');
  });

  it('deduplicates concurrent in-flight bootstrap requests', async () => {
    let fetchCount = 0;
    const mockFetch: typeof fetch = async () => {
      fetchCount += 1;
      await new Promise((resolve) => setTimeout(resolve, 15));
      return new Response(JSON.stringify({ hostToken: 'dedup_secret_456' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const [first, second] = await Promise.all([
      bootstrapHostToken(mockFetch),
      bootstrapHostToken(mockFetch),
    ]);
    assert.equal(first, 'dedup_secret_456');
    assert.equal(second, 'dedup_secret_456');
    assert.equal(fetchCount, 1);
  });
});
