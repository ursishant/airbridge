import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { flushPendingInterfacePattern } from '../src/utils/networkInterfaceFilter.ts';
import {
  buildServerRedirectTarget,
  probeServerOrigin,
  verifyHostRestartTransition,
  waitForServerOrigin,
} from '../src/utils/serverLifecycleClient.ts';

describe('flushPendingInterfacePattern', () => {
  it('returns existing patterns unchanged when input is empty or whitespace', () => {
    const res = flushPendingInterfacePattern(['docker0'], '   ');
    assert.deepEqual(res, {
      ok: true,
      patterns: ['docker0'],
      flushed: false,
      added: false,
    });
  });

  it('appends a valid pending pattern and trims whitespace', () => {
    const res = flushPendingInterfacePattern(['docker0'], '  172.17.*  ');
    assert.deepEqual(res, {
      ok: true,
      patterns: ['docker0', '172.17.*'],
      flushed: true,
      added: true,
    });
  });

  it('deduplicates case-insensitively while marking input flushed', () => {
    const res = flushPendingInterfacePattern(['Docker0'], 'docker0');
    assert.deepEqual(res, {
      ok: true,
      patterns: ['Docker0'],
      flushed: true,
      added: false,
    });
  });

  it('rejects invalid patterns with the invalidPatternHint error key', () => {
    const res = flushPendingInterfacePattern(['docker0'], 'bad**pattern!');
    assert.deepEqual(res, {
      ok: false,
      errorKey: 'networkSettings.invalidPatternHint',
    });
  });
});

describe('buildServerRedirectTarget', () => {
  it('builds HTTP redirect target on port change while preserving path, query, and hash', () => {
    const target = buildServerRedirectTarget(
      { httpPort: 5060, httpsPort: 5443, httpsEnabled: true },
      {
        protocol: 'http:',
        hostname: '192.168.1.10',
        origin: 'http://192.168.1.10:5050',
        pathname: '/',
        search: '?room=1',
        hash: '#files',
      }
    );
    assert.equal(target.currentOrigin, 'http://192.168.1.10:5050');
    assert.equal(target.nextOrigin, 'http://192.168.1.10:5060');
    assert.equal(target.nextUrl, 'http://192.168.1.10:5060/?room=1#files');
    assert.equal(target.nextProtocol, 'http:');
    assert.equal(target.nextPort, 5060);
    assert.equal(target.isSameOrigin, false);
    assert.equal(target.isExtension, false);
  });

  it('keeps HTTPS when currently on HTTPS and HTTPS remains enabled', () => {
    const target = buildServerRedirectTarget(
      { httpPort: 5050, httpsPort: 5450, httpsEnabled: true },
      {
        protocol: 'https:',
        hostname: '192.168.1.10',
        origin: 'https://192.168.1.10:5443',
        pathname: '/',
        search: '',
        hash: '',
      }
    );
    assert.equal(target.nextOrigin, 'https://192.168.1.10:5450');
    assert.equal(target.nextUrl, 'https://192.168.1.10:5450/');
    assert.equal(target.nextProtocol, 'https:');
    assert.equal(target.nextPort, 5450);
  });

  it('falls back to HTTP when currently on HTTPS and HTTPS is disabled', () => {
    const target = buildServerRedirectTarget(
      { httpPort: 5050, httpsPort: null, httpsEnabled: false },
      {
        protocol: 'https:',
        hostname: '192.168.1.10',
        origin: 'https://192.168.1.10:5443',
        pathname: '/',
        search: '',
        hash: '#chat',
      }
    );
    assert.equal(target.nextOrigin, 'http://192.168.1.10:5050');
    assert.equal(target.nextUrl, 'http://192.168.1.10:5050/#chat');
    assert.equal(target.nextProtocol, 'http:');
    assert.equal(target.nextPort, 5050);
  });

  it('formats IPv6 hostnames with brackets without double-bracketing', () => {
    const unbracketed = buildServerRedirectTarget(
      { httpPort: 5070, httpsPort: null, httpsEnabled: false },
      {
        protocol: 'http:',
        hostname: '::1',
        origin: 'http://[::1]:5050',
        pathname: '/',
        search: '',
        hash: '',
      }
    );
    assert.equal(unbracketed.nextOrigin, 'http://[::1]:5070');

    const alreadyBracketed = buildServerRedirectTarget(
      { httpPort: 5070, httpsPort: null, httpsEnabled: false },
      {
        protocol: 'http:',
        hostname: '[::1]',
        origin: 'http://[::1]:5050',
        pathname: '/',
        search: '',
        hash: '',
      }
    );
    assert.equal(alreadyBracketed.nextOrigin, 'http://[::1]:5070');
  });

  it('preserves chrome-extension origin handling by resolving against localhost fallback origin', () => {
    const target = buildServerRedirectTarget(
      { httpPort: 5080, httpsPort: null, httpsEnabled: false },
      {
        protocol: 'chrome-extension:',
        hostname: 'abcdefghijklmnop',
        origin: 'chrome-extension://abcdefghijklmnop',
        pathname: '/dashboard.html',
        search: '',
        hash: '',
      },
      'http://localhost:5050'
    );
    assert.equal(target.isExtension, true);
    assert.equal(target.currentOrigin, 'http://localhost:5050');
    assert.equal(target.nextOrigin, 'http://localhost:5080');
    assert.equal(target.nextUrl, 'http://localhost:5080/');
    assert.equal(target.isSameOrigin, false);
  });
});

describe('probeServerOrigin, waitForServerOrigin, and verifyHostRestartTransition', () => {
  it('checks res.ok for same-origin probes and uses no-cors for cross-origin probes', async () => {
    const modes: Array<RequestMode | undefined> = [];
    const mockFetch: typeof fetch = async (_input, init) => {
      modes.push(init?.mode);
      return new Response('{}', { status: 503 });
    };

    const sameOriginOk = await probeServerOrigin('http://localhost:5050', {
      isSameOrigin: true,
      fetchImpl: mockFetch,
    });
    assert.equal(sameOriginOk, false);
    assert.equal(modes[0], 'same-origin');

    const crossOriginOk = await probeServerOrigin('http://localhost:5060', {
      isSameOrigin: false,
      fetchImpl: mockFetch,
    });
    assert.equal(crossOriginOk, true);
    assert.equal(modes[1], 'no-cors');
  });

  it('resolves target_reachable when target origin responds within bounded retries', async () => {
    let calls = 0;
    let fakeNow = 0;
    const target = buildServerRedirectTarget(
      { httpPort: 5060, httpsPort: null, httpsEnabled: false },
      {
        protocol: 'http:',
        hostname: 'localhost',
        origin: 'http://localhost:5050',
        pathname: '/',
        search: '',
        hash: '',
      }
    );

    const result = await verifyHostRestartTransition(target, {
      initialDelayMs: 100,
      backoffMs: [100, 200],
      maxDurationMs: 2000,
      nowImpl: () => fakeNow,
      delayImpl: async (ms) => {
        fakeNow += ms;
      },
      fetchImpl: async (input) => {
        calls += 1;
        if (String(input).startsWith('http://localhost:5060') && calls >= 2) {
          return new Response('{}', { status: 200 });
        }
        throw new TypeError('ECONNREFUSED');
      },
    });

    assert.equal(result.status, 'target_reachable');
    assert.equal(calls, 2);
  });

  it('detects rolled_back when target origin times out and current origin still answers', async () => {
    let fakeNow = 0;
    const probedUrls: string[] = [];
    const target = buildServerRedirectTarget(
      { httpPort: 5060, httpsPort: null, httpsEnabled: false },
      {
        protocol: 'http:',
        hostname: 'localhost',
        origin: 'http://localhost:5050',
        pathname: '/',
        search: '',
        hash: '',
      }
    );

    const result = await verifyHostRestartTransition(target, {
      initialDelayMs: 100,
      backoffMs: [200, 300],
      maxDurationMs: 700,
      nowImpl: () => fakeNow,
      delayImpl: async (ms) => {
        fakeNow += ms;
      },
      fetchImpl: async (input) => {
        const url = String(input);
        probedUrls.push(url);
        if (url.startsWith('http://localhost:5050')) {
          return new Response('{}', { status: 200 });
        }
        throw new TypeError('ECONNREFUSED');
      },
    });

    assert.equal(result.status, 'rolled_back');
    assert.ok(probedUrls.some((u) => u.startsWith('http://localhost:5060')));
    assert.ok(probedUrls.some((u) => u.startsWith('http://localhost:5050')));
  });

  it('returns unreachable when neither target nor current origin answers', async () => {
    let fakeNow = 0;
    const target = buildServerRedirectTarget(
      { httpPort: 5060, httpsPort: null, httpsEnabled: false },
      {
        protocol: 'http:',
        hostname: 'localhost',
        origin: 'http://localhost:5050',
        pathname: '/',
        search: '',
        hash: '',
      }
    );

    const result = await verifyHostRestartTransition(target, {
      initialDelayMs: 50,
      backoffMs: [150, 200],
      maxDurationMs: 400,
      nowImpl: () => fakeNow,
      delayImpl: async (ms) => {
        fakeNow += ms;
      },
      fetchImpl: async () => {
        throw new TypeError('ECONNREFUSED');
      },
    });

    assert.equal(result.status, 'unreachable');
  });

  it('stops polling immediately when AbortSignal is aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    let fetchCount = 0;

    const result = await waitForServerOrigin('http://localhost:5060', {
      signal: controller.signal,
      fetchImpl: async () => {
        fetchCount += 1;
        return new Response('{}', { status: 200 });
      },
    });

    assert.deepEqual(result, { reachable: false, aborted: true });
    assert.equal(fetchCount, 0);
  });
});
