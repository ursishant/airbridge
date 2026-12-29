import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeHostClipboardSyncPolicy,
  patchHostClipboardSyncPolicy,
  resolveHostClipboardSyncView,
} from '../src/utils/hostClipboardSync.ts';

describe('patchHostClipboardSyncPolicy', () => {
  const originalWindow = globalThis.window;

  beforeEach(() => {
    (globalThis as unknown as { window: { location: { protocol: string; origin: string } } }).window = {
      location: { protocol: 'http:', origin: 'http://192.168.1.42:5050' },
    };
  });

  afterEach(() => {
    if (originalWindow === undefined) {
      delete (globalThis as unknown as { window?: unknown }).window;
    } else {
      globalThis.window = originalWindow;
    }
  });

  it('resolves /api/clipboard/host-sync via serverUrl() and sends paused/excludePasswords payload with auth headers', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return new Response(
        JSON.stringify({
          success: true,
          paused: true,
          excludePasswords: false,
          hostClipboardSync: { paused: true, excludePasswords: false },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    const result = await patchHostClipboardSyncPolicy(
      { paused: true, excludePasswords: false },
      {
        fetchImpl: mockFetch,
        headers: { 'x-airbridge-host-token': 'secret-token' },
      },
    );

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'http://192.168.1.42:5050/api/clipboard/host-sync');
    assert.equal(calls[0].init?.method, 'PATCH');
    assert.deepEqual(JSON.parse(String(calls[0].init?.body)), {
      paused: true,
      excludePasswords: false,
    });
    const headers = calls[0].init?.headers as Record<string, string> | undefined;
    assert.equal(headers?.['x-airbridge-host-token'], 'secret-token');
    assert.deepEqual(result, {
      ok: true,
      policy: { paused: true, excludePasswords: false },
    });
  });

  it('normalizes missing/partial policy fields and overlays transient optimistic state without sticking', () => {
    assert.deepEqual(normalizeHostClipboardSyncPolicy(undefined), {
      paused: false,
      excludePasswords: true,
    });
    assert.deepEqual(normalizeHostClipboardSyncPolicy({ paused: true }), {
      paused: true,
      excludePasswords: true,
    });
    assert.deepEqual(normalizeHostClipboardSyncPolicy({ excludePasswords: false }), {
      paused: false,
      excludePasswords: false,
    });

    // In-flight optimistic toggle overrides only the field being updated
    assert.deepEqual(
      resolveHostClipboardSyncView(
        { paused: false, excludePasswords: true },
        { paused: true },
      ),
      { paused: true, excludePasswords: true },
    );

    // Once pending state clears, server-confirmed policy (e.g. from tray WS event) is reflected immediately
    assert.deepEqual(
      resolveHostClipboardSyncView({ paused: true, excludePasswords: false }, null),
      { paused: true, excludePasswords: false },
    );
  });

  it('returns an error result when server rejects with 403 or network fails', async () => {
    const forbiddenFetch = (async () =>
      new Response(
        JSON.stringify({ error: 'Only the host machine can update host clipboard sync policy' }),
        { status: 403, headers: { 'Content-Type': 'application/json' } },
      )) as unknown as typeof fetch;

    const forbiddenResult = await patchHostClipboardSyncPolicy(
      { paused: true },
      { fetchImpl: forbiddenFetch },
    );
    assert.deepEqual(forbiddenResult, {
      ok: false,
      error: 'Only the host machine can update host clipboard sync policy',
    });

    const failingFetch = (async () => {
      throw new Error('Network disconnected');
    }) as unknown as typeof fetch;

    const networkResult = await patchHostClipboardSyncPolicy(
      { paused: false },
      { fetchImpl: failingFetch },
    );
    assert.deepEqual(networkResult, {
      ok: false,
      error: 'Network disconnected',
    });
  });
});
