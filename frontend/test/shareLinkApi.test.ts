import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  decideShareRequestApi,
  decideShareRequestWithToast,
  getShareRequestDecisionSuccessMessage,
  revokeShareLinkApi,
} from '../src/utils/shareLinkApi.ts';
import type { ShareLinkRecord } from '../src/utils/shareApprovalQueue.ts';

const originalFetch = globalThis.fetch;
const originalWindow = (globalThis as { window?: unknown }).window;

function stubWindowOrigin(origin = 'http://127.0.0.1:5050') {
  Object.defineProperty(globalThis, 'window', {
    value: {
      location: {
        origin,
        protocol: 'http:',
      },
    },
    configurable: true,
    writable: true,
  });
}

describe('shareLinkApi helpers', () => {
  beforeEach(() => {
    stubWindowOrigin();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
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

  it('revokeShareLinkApi sends DELETE and handles success, server errors, and network failures', async () => {
    const calls: Array<{ url: string; method?: string }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), method: init?.method });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const okResult = await revokeShareLinkApi('link/1');
    assert.deepEqual(okResult, { ok: true });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, 'DELETE');
    assert.equal(calls[0].url, 'http://127.0.0.1:5050/api/share-links/link%2F1');

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: 'Link already revoked' }), { status: 404 })) as typeof fetch;
    const errResult = await revokeShareLinkApi('link-2');
    assert.deepEqual(errResult, { ok: false, error: 'Link already revoked' });

    globalThis.fetch = (async () => {
      throw new Error('Network down');
    }) as typeof fetch;
    const networkResult = await revokeShareLinkApi('link-3');
    assert.deepEqual(networkResult, { ok: false, error: 'Network down' });
  });

  it('decideShareRequestApi sends POST and returns updated link or structured error', async () => {
    const mockLink = { id: 'link-1', pendingRequests: [] } as unknown as ShareLinkRecord;
    const captured: Array<{ url: string; method?: string; body?: string }> = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      captured.push({
        url: String(input),
        method: init?.method,
        body: typeof init?.body === 'string' ? init.body : undefined,
      });
      return new Response(JSON.stringify({ link: mockLink }), { status: 200 });
    }) as typeof fetch;

    const okResult = await decideShareRequestApi('link-1', 'req-9', 'accept');
    assert.equal(okResult.ok, true);
    assert.deepEqual(okResult.link, mockLink);
    assert.equal(captured[0].method, 'POST');
    assert.equal(
      captured[0].url,
      'http://127.0.0.1:5050/api/share-links/link-1/requests/req-9/decision'
    );
    assert.equal(captured[0].body, JSON.stringify({ decision: 'accept' }));

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: 'Request expired' }), { status: 410 })) as typeof fetch;
    const errResult = await decideShareRequestApi('link-1', 'req-9', 'decline');
    assert.deepEqual(errResult, { ok: false, error: 'Request expired' });

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({}), { status: 200 })) as typeof fetch;
    const noLinkResult = await decideShareRequestApi('link-1', 'req-10', 'decline');
    assert.deepEqual(noLinkResult, { ok: true });
  });

  it('decideShareRequestWithToast emits consistent success and error toasts', async () => {
    const toasts: Array<{ msg: string; type?: string }> = [];
    const showToast = (msg: string, type?: 'error') => {
      toasts.push({ msg, type });
    };

    assert.equal(getShareRequestDecisionSuccessMessage('accept'), 'Guest request accepted');
    assert.equal(getShareRequestDecisionSuccessMessage('decline'), 'Guest request declined');

    const accepted = await decideShareRequestWithToast(
      async () => ({ ok: true }),
      'link-1',
      'req-1',
      'accept',
      showToast
    );
    assert.equal(accepted.ok, true);
    assert.deepEqual(toasts[0], { msg: 'Guest request accepted', type: undefined });

    const declined = await decideShareRequestWithToast(
      async () => ({ ok: true }),
      'link-1',
      'req-2',
      'decline',
      showToast
    );
    assert.equal(declined.ok, true);
    assert.deepEqual(toasts[1], { msg: 'Guest request declined', type: undefined });

    const failed = await decideShareRequestWithToast(
      async () => ({ ok: false, error: 'Request expired' }),
      'link-1',
      'req-3',
      'accept',
      showToast
    );
    assert.equal(failed.ok, false);
    assert.deepEqual(toasts[2], { msg: 'Request expired', type: 'error' });

    const fallbackFailed = await decideShareRequestWithToast(
      async () => ({ ok: false }),
      'link-1',
      'req-4',
      'decline',
      showToast
    );
    assert.equal(fallbackFailed.ok, false);
    assert.deepEqual(toasts[3], { msg: 'Could not process guest request', type: 'error' });
  });
});
