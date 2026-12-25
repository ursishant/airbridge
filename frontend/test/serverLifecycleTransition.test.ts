import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SUPPORTED_LOCALES, loadLocaleCatalog, translate } from '../src/i18n/locale.ts';
import {
  WS_CLOSE_SERVER_RESTARTING,
  WS_CLOSE_SERVER_STOPPING,
  createRestartMigrationCoordinator,
  getRestartRedirectToastSpec,
  probeTargetOriginReachable,
  resolveRestartTarget,
  type RestartRedirectToastSpec,
  type ServerRestartState,
} from '../src/utils/serverLifecycleTransition.ts';

describe('serverLifecycleTransition', () => {
  it('exports explicit lifecycle WebSocket close codes 4005 and 4006', () => {
    assert.equal(WS_CLOSE_SERVER_RESTARTING, 4005);
    assert.equal(WS_CLOSE_SERVER_STOPPING, 4006);
  });

  it('resolves HTTP target origin and preserves pathname, search, and hash', () => {
    const target = resolveRestartTarget(
      {
        protocol: 'http:',
        hostname: '192.168.1.42',
        origin: 'http://192.168.1.42:5050',
        pathname: '/room',
        search: '?tab=chat',
        hash: '#bottom',
      },
      { httpPort: 5055, httpsEnabled: true, httpsPort: 5444 }
    );

    assert.equal(target.isHttpsTarget, false);
    assert.equal(target.isSameOrigin, false);
    assert.equal(target.targetOrigin, 'http://192.168.1.42:5055');
    assert.equal(target.targetUrl, 'http://192.168.1.42:5055/room?tab=chat#bottom');
    assert.equal(target.fallbackHttpUrl, 'http://192.168.1.42:5055/room?tab=chat#bottom');
  });

  it('resolves HTTPS target origin when peer is on HTTPS and target HTTPS is enabled', () => {
    const target = resolveRestartTarget(
      {
        protocol: 'https:',
        hostname: '192.168.1.42',
        origin: 'https://192.168.1.42:5443',
        pathname: '/',
        search: '',
        hash: '',
      },
      { httpPort: 5055, httpsEnabled: true, httpsPort: 5444 }
    );

    assert.equal(target.isHttpsTarget, true);
    assert.equal(target.isSameOrigin, false);
    assert.equal(target.targetOrigin, 'https://192.168.1.42:5444');
    assert.equal(target.targetUrl, 'https://192.168.1.42:5444/');
    assert.equal(target.fallbackHttpOrigin, 'http://192.168.1.42:5055');
    assert.equal(target.fallbackHttpUrl, 'http://192.168.1.42:5055/');
  });

  it('falls back to HTTP target when peer is on HTTPS and host disables HTTPS', () => {
    const target = resolveRestartTarget(
      {
        protocol: 'https:',
        hostname: 'localhost',
        origin: 'https://localhost:5443',
        pathname: '/',
        search: '',
        hash: '',
      },
      { httpPort: 5055, httpsEnabled: false, httpsPort: null }
    );

    assert.equal(target.isHttpsTarget, false);
    assert.equal(target.targetOrigin, 'http://localhost:5055');
    assert.equal(target.targetUrl, 'http://localhost:5055/');
  });

  it('detects same-origin restarts and brackets bare IPv6 hostnames', () => {
    const same = resolveRestartTarget(
      {
        protocol: 'http:',
        hostname: 'localhost',
        origin: 'http://localhost:5050',
        pathname: '/',
        search: '',
        hash: '',
      },
      { httpPort: 5050, httpsEnabled: true, httpsPort: 5443 }
    );
    assert.equal(same.isSameOrigin, true);

    const ipv6 = resolveRestartTarget(
      {
        protocol: 'http:',
        hostname: '::1',
        origin: 'http://[::1]:5050',
        pathname: '/',
        search: '',
        hash: '',
      },
      { httpPort: 5051, httpsEnabled: false, httpsPort: null }
    );
    assert.equal(ipv6.targetOrigin, 'http://[::1]:5051');
  });

  it('probes target origin reachability without blind redirect on failure', async () => {
    let attempts = 0;
    const ok = await probeTargetOriginReachable('http://127.0.0.1:5055', {
      timeoutMs: 500,
      intervalMs: 20,
      fetchImpl: (async () => {
        attempts += 1;
        if (attempts < 2) {
          throw new Error('ECONNREFUSED');
        }
        return new Response('', { status: 200 });
      }) as typeof fetch,
    });
    assert.equal(ok, true);
    assert.equal(attempts, 2);

    const unreachable = await probeTargetOriginReachable('https://127.0.0.1:5444', {
      timeoutMs: 120,
      intervalMs: 30,
      fetchImpl: (async () => {
        throw new TypeError('Failed to fetch');
      }) as typeof fetch,
    });
    assert.equal(unreachable, false);
  });

  it('selects protocol-aware redirect toast copy across all 8 locales', async () => {
    await Promise.all(SUPPORTED_LOCALES.map((locale) => loadLocaleCatalog(locale)));

    const httpsSpec = getRestartRedirectToastSpec({
      isHttpsTarget: true,
      httpPort: 5055,
      httpsPort: 5444,
    });
    assert.equal(httpsSpec.key, 'networkSettings.restartRedirectingHttps');
    assert.deepEqual(httpsSpec.params, { httpsPort: 5444, httpPort: 5055 });

    const httpSpec = getRestartRedirectToastSpec({
      isHttpsTarget: false,
      httpPort: 5055,
      httpsPort: 5444,
    });
    assert.equal(httpSpec.key, 'networkSettings.restartRedirecting');
    assert.deepEqual(httpSpec.params, { httpPort: 5055 });

    for (const locale of SUPPORTED_LOCALES) {
      const httpsText = translate(locale, httpsSpec.key, httpsSpec.params);
      assert.ok(httpsText.includes('HTTPS 5444'), `${locale} should include HTTPS 5444`);
      assert.ok(httpsText.includes('HTTP 5055'), `${locale} should include HTTP 5055`);
      const httpText = translate(locale, httpSpec.key, httpSpec.params);
      assert.ok(httpText.includes('HTTP 5055'), `${locale} should include HTTP 5055`);
    }
  });

  it('keeps staged HTTP-only rebinds fast by redirecting immediately without probing', async () => {
    let probeCalls = 0;
    const navigated: string[] = [];
    const redirectToasts: RestartRedirectToastSpec[] = [];
    const stateUpdates: Array<ServerRestartState | null> = [];

    const coordinator = createRestartMigrationCoordinator({
      getLocation: () => ({
        protocol: 'http:',
        hostname: '192.168.1.42',
        origin: 'http://192.168.1.42:5050',
        pathname: '/',
        search: '',
        hash: '',
      }),
      navigate: (url) => navigated.push(url),
      probeReachable: async () => {
        probeCalls += 1;
        return true;
      },
      onRestartStateChange: (info) => stateUpdates.push(info),
      onRedirectToast: (spec) => redirectToasts.push(spec),
    });

    const result = await coordinator.migrate(
      { httpPort: 5055, httpsEnabled: true, httpsPort: 5444 },
      { source: 'http', bound: true }
    );

    assert.equal(result?.outcome, 'redirecting');
    assert.equal(probeCalls, 0);
    assert.deepEqual(navigated, ['http://192.168.1.42:5055/']);
    assert.equal(redirectToasts.length, 1);
    assert.equal(redirectToasts[0].key, 'networkSettings.restartRedirecting');
    assert.equal(stateUpdates.length, 1);
  });

  it('probes staged and non-staged HTTPS targets and shows HTTPS toast when reachable', async () => {
    for (const bound of [true, false]) {
      let probeCalls = 0;
      const navigated: string[] = [];
      const redirectToasts: RestartRedirectToastSpec[] = [];

      const coordinator = createRestartMigrationCoordinator({
        getLocation: () => ({
          protocol: 'https:',
          hostname: 'localhost',
          origin: 'https://localhost:5443',
          pathname: '/',
          search: '',
          hash: '',
        }),
        navigate: (url) => navigated.push(url),
        probeReachable: async () => {
          probeCalls += 1;
          return true;
        },
        onRestartStateChange: () => {},
        onRedirectToast: (spec) => redirectToasts.push(spec),
      });

      const result = await coordinator.migrate(
        { httpPort: 5055, httpsEnabled: true, httpsPort: 5444 },
        { source: 'http', bound }
      );

      assert.equal(result?.outcome, 'redirecting');
      assert.equal(probeCalls, 1);
      assert.deepEqual(navigated, ['https://localhost:5444/']);
      assert.equal(redirectToasts.length, 1);
      assert.equal(redirectToasts[0].key, 'networkSettings.restartRedirectingHttps');
      assert.deepEqual(redirectToasts[0].params, { httpsPort: 5444, httpPort: 5055 });
    }
  });

  it('sets manualFallback without navigating when staged or non-staged HTTPS probe fails', async () => {
    for (const bound of [true, false]) {
      let probeCalls = 0;
      const navigated: string[] = [];
      const redirectToasts: RestartRedirectToastSpec[] = [];
      const states: Array<ServerRestartState | null> = [];

      const coordinator = createRestartMigrationCoordinator({
        getLocation: () => ({
          protocol: 'https:',
          hostname: '192.168.1.42',
          origin: 'https://192.168.1.42:5443',
          pathname: '/room',
          search: '',
          hash: '',
        }),
        navigate: (url) => navigated.push(url),
        probeReachable: async () => {
          probeCalls += 1;
          return false;
        },
        onRestartStateChange: (info) => states.push(info),
        onRedirectToast: (spec) => redirectToasts.push(spec),
      });

      const result = await coordinator.migrate(
        { httpPort: 5055, httpsEnabled: true, httpsPort: 5444 },
        { source: 'http', bound }
      );

      assert.equal(result?.outcome, 'manual_fallback');
      assert.equal(probeCalls, 1);
      assert.equal(navigated.length, 0);
      assert.equal(redirectToasts.length, 0);
      const lastState = states[states.length - 1];
      assert.ok(lastState);
      assert.equal(lastState.manualFallback, true);
      assert.equal(lastState.targetUrl, 'https://192.168.1.42:5444/room');
      assert.equal(lastState.fallbackHttpUrl, 'http://192.168.1.42:5055/room');
    }
  });

  it('deduplicates concurrent HTTP restart response and WebSocket server_restarting events', async () => {
    for (const httpFirst of [true, false]) {
      let probeCalls = 0;
      let resolveProbe: ((ok: boolean) => void) | null = null;
      const navigated: string[] = [];
      const fallbackStates: ServerRestartState[] = [];

      const coordinator = createRestartMigrationCoordinator({
        getLocation: () => ({
          protocol: 'https:',
          hostname: 'localhost',
          origin: 'https://localhost:5443',
          pathname: '/',
          search: '',
          hash: '',
        }),
        navigate: (url) => navigated.push(url),
        probeReachable: () => {
          probeCalls += 1;
          return new Promise<boolean>((resolve) => {
            resolveProbe = resolve;
          });
        },
        onRestartStateChange: (info) => {
          if (info?.manualFallback) {
            fallbackStates.push(info);
          }
        },
        onRedirectToast: () => {},
      });

      const payload = { httpPort: 5055, httpsEnabled: true, httpsPort: 5444 };
      const firstPromise = httpFirst
        ? coordinator.migrate(payload, { source: 'http', bound: true })
        : coordinator.migrate(payload, { source: 'ws' });
      const secondPromise = httpFirst
        ? coordinator.migrate(payload, { source: 'ws' })
        : coordinator.migrate(payload, { source: 'http', bound: true });
      const closePromise = coordinator.migrate(payload, { source: 'ws_close' });

      assert.equal(probeCalls, 1);
      assert.ok(resolveProbe);
      (resolveProbe as (ok: boolean) => void)(false);

      const [first, second, third] = await Promise.all([firstPromise, secondPromise, closePromise]);
      assert.equal(first?.outcome, 'manual_fallback');
      assert.equal(second?.outcome, 'manual_fallback');
      assert.equal(third?.outcome, 'manual_fallback');
      assert.equal(probeCalls, 1);
      assert.equal(navigated.length, 0);
      assert.equal(fallbackStates.length, 1);

      // Late duplicate event after manualFallback stays in manualFallback without re-probing
      const late = await coordinator.migrate(payload, { source: 'ws' });
      assert.equal(late?.outcome, 'manual_fallback');
      assert.equal(probeCalls, 1);
      assert.equal(fallbackStates.length, 1);
    }
  });
});
