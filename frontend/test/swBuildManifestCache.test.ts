import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  BUILD_MANIFEST_FILENAME,
  SW_BUILD_HASH_PLACEHOLDER,
  createBuildManifest,
  injectSwBuildHash,
  updateSwFileWithBuildHash,
} from '../buildManifestPlugin.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '../../server/public');
const ASSETS_DIR = path.join(PUBLIC_DIR, 'assets');
const BUILT_MANIFEST_PATH = path.join(PUBLIC_DIR, BUILD_MANIFEST_FILENAME);
const BUILT_SW_PATH = path.join(PUBLIC_DIR, 'sw.js');
const SOURCE_SW_PATH = path.resolve(__dirname, '../public/sw.js');

interface MockResponse {
  ok: boolean;
  status: number;
  type: string;
  body: string;
  headers: Headers;
  clone: () => MockResponse;
  json: () => Promise<unknown>;
  text: () => Promise<string>;
}

function makeMockResponse(
  body: string,
  options: { status?: number; type?: string; headers?: Record<string, string> } = {}
): MockResponse {
  const status = options.status ?? 200;
  const type = options.type ?? 'basic';
  const headers = new Headers(options.headers);
  const res: MockResponse = {
    ok: status >= 200 && status < 300,
    status,
    type,
    body,
    headers,
    clone: () => makeMockResponse(body, { status, type, headers: options.headers }),
    json: async () => JSON.parse(body) as unknown,
    text: async () => body,
  };
  return res;
}

function createSwHarness(
  swCode: string,
  options: {
    origin?: string;
    initialCaches?: Record<string, Record<string, MockResponse>>;
    fetchImpl?: (input: unknown, init?: unknown) => Promise<MockResponse>;
  } = {}
) {
  const origin = options.origin ?? 'http://127.0.0.1:5050';
  const listeners = new Map<string, Array<(event: any) => void>>();
  const store = new Map<string, Map<string, MockResponse>>();

  for (const [cacheName, entries] of Object.entries(options.initialCaches ?? {})) {
    const bucket = new Map<string, MockResponse>();
    for (const [url, res] of Object.entries(entries)) {
      bucket.set(url.startsWith('http') ? url : `${origin}${url}`, res);
    }
    store.set(cacheName, bucket);
  }

  let putCount = 0;
  let deleteCount = 0;
  let fetchCount = 0;
  const fetchedUrls: string[] = [];

  const toKey = (req: unknown): string => {
    if (typeof req === 'string') {
      return req.startsWith('http') ? req : `${origin}${req}`;
    }
    if (req && typeof req === 'object' && 'url' in req && typeof (req as { url: unknown }).url === 'string') {
      const raw = (req as { url: string }).url;
      return raw.startsWith('http') ? raw : `${origin}${raw}`;
    }
    throw new Error(`Unsupported cache key: ${String(req)}`);
  };

  const makeCacheObj = (name: string) => {
    let bucket = store.get(name);
    if (!bucket) {
      bucket = new Map();
      store.set(name, bucket);
    }
    return {
      async match(req: unknown) {
        return bucket.get(toKey(req));
      },
      async put(req: unknown, res: MockResponse) {
        putCount++;
        bucket.set(toKey(req), res);
      },
      async delete(req: unknown) {
        deleteCount++;
        return bucket.delete(toKey(req));
      },
      async keys() {
        return [...bucket.keys()].map((url) => ({ url }));
      },
    };
  };

  const cachesMock = {
    async open(name: string) {
      return makeCacheObj(name);
    },
    async match(req: unknown) {
      const key = toKey(req);
      for (const bucket of store.values()) {
        if (bucket.has(key)) {
          return bucket.get(key);
        }
      }
      return undefined;
    },
    async keys() {
      return [...store.keys()];
    },
    async delete(name: string) {
      return store.delete(name);
    },
  };

  const fetchMock = async (input: unknown, init?: unknown): Promise<MockResponse> => {
    fetchCount++;
    const url = toKey(input);
    fetchedUrls.push(url);
    if (options.fetchImpl) {
      return options.fetchImpl(input, init);
    }
    return makeMockResponse(`network:${url}`);
  };

  const selfObj = {
    location: { origin },
    skipWaiting: async () => {},
    clients: {
      claim: async () => {},
    },
    addEventListener(type: string, cb: (event: any) => void) {
      const existing = listeners.get(type) ?? [];
      existing.push(cb);
      listeners.set(type, existing);
    },
  };

  const sandbox = {
    self: selfObj,
    caches: cachesMock,
    fetch: fetchMock,
    URL,
    Headers,
    Response,
    ReadableStream,
    setTimeout,
    clearTimeout,
    Promise,
    Map,
    Set,
  };

  vm.runInNewContext(swCode, sandbox, { filename: 'sw.js' });

  async function dispatchActivate() {
    const handlers = listeners.get('activate') ?? [];
    const waitPromises: Array<Promise<unknown>> = [];
    for (const handler of handlers) {
      handler({
        waitUntil(p: Promise<unknown>) {
          waitPromises.push(p);
        },
      });
    }
    await Promise.all(waitPromises);
  }

  async function dispatchFetch(
    pathname: string,
    opts: { method?: string; mode?: string } = {}
  ): Promise<{ intercepted: boolean; response?: MockResponse | Response }> {
    const handlers = listeners.get('fetch') ?? [];
    let responsePromise: Promise<MockResponse | Response> | undefined;
    const request = {
      url: pathname.startsWith('http') ? pathname : `${origin}${pathname}`,
      method: opts.method ?? 'GET',
      mode: opts.mode ?? 'cors',
    };
    for (const handler of handlers) {
      handler({
        request,
        respondWith(p: Promise<MockResponse | Response> | MockResponse | Response) {
          responsePromise = Promise.resolve(p);
        },
      });
    }
    if (!responsePromise) {
      return { intercepted: false };
    }
    const response = await responsePromise;
    return { intercepted: true, response };
  }

  return {
    store,
    fetchedUrls,
    getPutCount: () => putCount,
    getDeleteCount: () => deleteCount,
    getFetchCount: () => fetchCount,
    resetCounts: () => {
      putCount = 0;
      deleteCount = 0;
      fetchCount = 0;
      fetchedUrls.length = 0;
    },
    dispatchActivate,
    dispatchFetch,
  };
}

describe('build-manifest cache versioning and service worker caching', () => {
  it('generates a deterministic build manifest and injects the build hash into sw.js', () => {
    const bundleA = {
      'assets/vendor-react-aaa.js': { type: 'chunk' as const, code: 'export const react = 1;' },
      'assets/index-bbb.js': { type: 'chunk' as const, code: 'export const app = 2;' },
      'assets/index-ccc.css': { type: 'asset' as const, source: 'body{margin:0}' },
      'assets/index-bbb.js.map': { type: 'asset' as const, source: '{}' },
      'index.html': { type: 'asset' as const, source: '<html></html>' },
    };
    const bundleAReordered = {
      'index.html': bundleA['index.html'],
      'assets/index-ccc.css': bundleA['assets/index-ccc.css'],
      'assets/index-bbb.js': bundleA['assets/index-bbb.js'],
      'assets/vendor-react-aaa.js': bundleA['assets/vendor-react-aaa.js'],
    };

    const manifest1 = createBuildManifest(bundleA);
    const manifest2 = createBuildManifest(bundleAReordered);

    assert.equal(manifest1.buildHash, manifest2.buildHash);
    assert.match(manifest1.buildHash, /^[a-f0-9]{16}$/);
    assert.deepEqual(manifest1.assets, [
      '/assets/index-bbb.js',
      '/assets/index-ccc.css',
      '/assets/vendor-react-aaa.js',
    ]);

    const bundleB = {
      ...bundleA,
      'assets/index-ddd.js': { type: 'chunk' as const, code: 'export const app = 3;' },
    };
    const manifestB = createBuildManifest(bundleB);
    assert.notEqual(manifestB.buildHash, manifest1.buildHash);

    const injected = injectSwBuildHash(
      `const BUILD_HASH = '${SW_BUILD_HASH_PLACEHOLDER}';`,
      manifest1.buildHash
    );
    assert.equal(injected, `const BUILD_HASH = '${manifest1.buildHash}';`);

    assert.throws(
      () => injectSwBuildHash('const BUILD_HASH = "static";', manifest1.buildHash),
      /missing placeholder/
    );
  });

  it('updates sw.js in place via file descriptor without leaving trailing bytes and handles ENOENT cleanly', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-sw-update-'));
    try {
      const missingPath = path.join(tmpDir, 'missing-sw.js');
      assert.equal(updateSwFileWithBuildHash(missingPath, '0123456789abcdef'), false);

      const swPath = path.join(tmpDir, 'sw.js');
      const initialContent = `const BUILD_HASH = '${SW_BUILD_HASH_PLACEHOLDER}';\nconsole.log(BUILD_HASH);\n`;
      fs.writeFileSync(swPath, initialContent, 'utf8');

      assert.equal(updateSwFileWithBuildHash(swPath, '0123456789abcdef'), true);
      const updatedContent = fs.readFileSync(swPath, 'utf8');
      assert.equal(
        updatedContent,
        `const BUILD_HASH = '0123456789abcdef';\nconsole.log(BUILD_HASH);\n`
      );
      assert.ok(!updatedContent.includes(SW_BUILD_HASH_PLACEHOLDER));

      // Second call without placeholder throws and leaves existing file intact
      assert.throws(
        () => updateSwFileWithBuildHash(swPath, 'fedcba9876543210'),
        /missing placeholder/
      );
      assert.equal(fs.readFileSync(swPath, 'utf8'), updatedContent);

      // Non-ENOENT errors (e.g. EISDIR) are rethrown
      assert.throws(() => updateSwFileWithBuildHash(tmpDir, '0123456789abcdef'));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('emits build-manifest.json and injects the build hash into server/public/sw.js during npm run build', () => {
    assert.ok(
      fs.existsSync(BUILT_MANIFEST_PATH),
      `Missing ${BUILT_MANIFEST_PATH}. Run "npm run build" in frontend/ before running tests.`
    );
    assert.ok(
      fs.existsSync(BUILT_SW_PATH),
      `Missing ${BUILT_SW_PATH}. Run "npm run build" in frontend/ before running tests.`
    );

    const manifest = JSON.parse(fs.readFileSync(BUILT_MANIFEST_PATH, 'utf8')) as {
      buildHash: string;
      assets: string[];
    };
    assert.match(manifest.buildHash, /^[a-f0-9]{16}$/);
    assert.ok(Array.isArray(manifest.assets) && manifest.assets.length > 0);

    const diskAssets = fs
      .readdirSync(ASSETS_DIR)
      .filter((name) => !name.endsWith('.map'))
      .map((name) => `/assets/${name}`)
      .sort();
    assert.deepEqual(manifest.assets, diskAssets);

    const builtSw = fs.readFileSync(BUILT_SW_PATH, 'utf8');
    assert.ok(
      builtSw.includes(`const BUILD_HASH = '${manifest.buildHash}';`),
      'Expected built sw.js to contain the emitted buildHash'
    );
    assert.ok(
      !builtSw.includes(SW_BUILD_HASH_PLACEHOLDER),
      'Built sw.js must not contain unreplaced build hash placeholder'
    );
  });

  it('serves 52 cached dashboard /assets/* bundles with 52 cache hits, 0 network fetches, and 0 cache.put calls', async () => {
    const builtSw = fs.readFileSync(BUILT_SW_PATH, 'utf8');
    const manifest = JSON.parse(fs.readFileSync(BUILT_MANIFEST_PATH, 'utf8')) as {
      buildHash: string;
      assets: string[];
    };
    const dashboardBundles = manifest.assets.slice(0, 52);
    assert.equal(dashboardBundles.length, 52);

    const warmEntries: Record<string, MockResponse> = {};
    for (const assetPath of dashboardBundles) {
      warmEntries[assetPath] = makeMockResponse(`cached:${assetPath}`);
    }

    const harness = createSwHarness(builtSw, {
      initialCaches: {
        'airbridge-cache-v6': warmEntries,
      },
    });

    let hits = 0;
    for (const assetPath of dashboardBundles) {
      const result = await harness.dispatchFetch(assetPath);
      assert.equal(result.intercepted, true);
      assert.equal(await result.response?.text(), `cached:${assetPath}`);
      hits++;
    }

    assert.equal(hits, 52);
    assert.equal(harness.getFetchCount(), 0);
    assert.equal(harness.getPutCount(), 0);
  });

  it('fetches and caches /assets/* on a cold cache miss, then serves cache-first on repeat load', async () => {
    const builtSw = fs.readFileSync(BUILT_SW_PATH, 'utf8');
    const harness = createSwHarness(builtSw);

    const first = await harness.dispatchFetch('/assets/RoomDashboardApp-abc123.js');
    assert.equal(first.intercepted, true);
    assert.equal(harness.getFetchCount(), 1);
    assert.equal(harness.getPutCount(), 1);

    const second = await harness.dispatchFetch('/assets/RoomDashboardApp-abc123.js');
    assert.equal(second.intercepted, true);
    assert.equal(harness.getFetchCount(), 1);
    assert.equal(harness.getPutCount(), 1);
  });

  it('prunes orphaned /assets/* entries from older builds on activation while preserving current assets and non-hashed entries', async () => {
    const builtSw = fs.readFileSync(BUILT_SW_PATH, 'utf8');
    const nextManifest = {
      buildHash: 'fedcba9876543210',
      assets: ['/assets/index-new222.js', '/assets/vendor-react-shared.js'],
    };

    const harness = createSwHarness(builtSw, {
      initialCaches: {
        'airbridge-cache-v5': {
          '/assets/legacy-000.js': makeMockResponse('legacy'),
        },
        'airbridge-cache-v6': {
          '/assets/index-old111.js': makeMockResponse('old-index'),
          '/assets/RoomDashboardApp-old999.js': makeMockResponse('old-dashboard'),
          '/assets/vendor-react-shared.js': makeMockResponse('shared-vendor'),
          '/assets/index-new222.js': makeMockResponse('new-index'),
          '/': makeMockResponse('<html>index</html>'),
          '/boot.js': makeMockResponse('boot'),
          '/manifest.webmanifest': makeMockResponse('{}'),
        },
      },
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith('/build-manifest.json')) {
          return makeMockResponse(JSON.stringify(nextManifest));
        }
        return makeMockResponse('unexpected', { status: 404 });
      },
    });

    await harness.dispatchActivate();

    assert.equal(harness.store.has('airbridge-cache-v5'), false);
    const activeBucket = harness.store.get('airbridge-cache-v6');
    assert.ok(activeBucket);
    const remainingKeys = [...activeBucket.keys()].map((u) => new URL(u).pathname).sort();
    assert.deepEqual(remainingKeys, [
      '/',
      '/assets/index-new222.js',
      '/assets/vendor-react-shared.js',
      '/boot.js',
      '/manifest.webmanifest',
    ]);
  });

  it('aborts pruning safely without deleting active cache entries when manifest fetch fails or is invalid', async () => {
    const builtSw = fs.readFileSync(BUILT_SW_PATH, 'utf8');
    const initialEntries = {
      '/assets/index-old111.js': makeMockResponse('old-index'),
      '/assets/vendor-react-shared.js': makeMockResponse('shared-vendor'),
      '/boot.js': makeMockResponse('boot'),
    };

    for (const fetchImpl of [
      async () => {
        throw new Error('Offline');
      },
      async () => makeMockResponse('Server Error', { status: 500 }),
      async () => makeMockResponse('not-json'),
      async () => makeMockResponse(JSON.stringify({ buildHash: 'abc', assets: [] })),
    ]) {
      const harness = createSwHarness(builtSw, {
        initialCaches: {
          'airbridge-cache-v6': initialEntries,
        },
        fetchImpl,
      });

      await harness.dispatchActivate();

      const activeBucket = harness.store.get('airbridge-cache-v6');
      assert.ok(activeBucket);
      assert.equal(activeBucket.size, 3);
      assert.equal(harness.getDeleteCount(), 0);
    }
  });

  it('keeps network-first navigation, stale-while-revalidate non-hashed assets, and existing bypasses/handlers', async () => {
    const builtSw = fs.readFileSync(BUILT_SW_PATH, 'utf8');
    const harness = createSwHarness(builtSw, {
      initialCaches: {
        'airbridge-cache-v6': {
          '/': makeMockResponse('cached-html'),
          '/boot.js': makeMockResponse('cached-boot'),
        },
      },
      fetchImpl: async (input) => {
        const url = typeof input === 'string' ? input : (input as { url: string }).url;
        if (url.endsWith('/')) {
          return makeMockResponse('fresh-html');
        }
        if (url.endsWith('/boot.js')) {
          return makeMockResponse('fresh-boot');
        }
        return makeMockResponse('ok');
      },
    });

    // Network-first navigation
    const navRes = await harness.dispatchFetch('/', { mode: 'navigate' });
    assert.equal(navRes.intercepted, true);
    assert.equal(await navRes.response?.text(), 'fresh-html');

    // Stale-while-revalidate for non-hashed /boot.js
    const bootRes = await harness.dispatchFetch('/boot.js');
    assert.equal(bootRes.intercepted, true);
    assert.equal(await bootRes.response?.text(), 'cached-boot');
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(
      harness.fetchedUrls.some((u) => u.endsWith('/boot.js')),
      'Expected background revalidation fetch for non-hashed /boot.js'
    );

    // Bypasses
    assert.equal((await harness.dispatchFetch('/api/info')).intercepted, false);
    assert.equal((await harness.dispatchFetch('/ws')).intercepted, false);
    assert.equal((await harness.dispatchFetch('/build-manifest.json')).intercepted, false);

    // /sw-download/ handler preserved
    const swDownloadRes = await harness.dispatchFetch('/sw-download/missing-stream');
    assert.equal(swDownloadRes.intercepted, true);
    assert.equal(swDownloadRes.response?.status, 404);
  });

  it('activates cleanly in vite dev mode without fetching a prebuilt manifest', async () => {
    const sourceSw = fs.readFileSync(SOURCE_SW_PATH, 'utf8');
    const harness = createSwHarness(sourceSw, {
      initialCaches: {
        'airbridge-cache-v6': {
          '/assets/dev-entry.js': makeMockResponse('dev'),
        },
      },
    });

    await harness.dispatchActivate();
    assert.equal(harness.getFetchCount(), 0);
    assert.equal(harness.store.get('airbridge-cache-v6')?.size, 1);
  });
});
