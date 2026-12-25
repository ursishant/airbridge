const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-cache-headers-test-'),
);
const TEST_PUBLIC_DIR = path.join(TEST_ROOT_DIR, 'public');
const TEST_ASSETS_DIR = path.join(TEST_PUBLIC_DIR, 'assets');

fs.mkdirSync(TEST_ASSETS_DIR, { recursive: true });
fs.writeFileSync(
  path.join(TEST_PUBLIC_DIR, 'index.html'),
  '<!doctype html><html><body>AirBridge</body></html>',
  'utf8',
);
fs.writeFileSync(
  path.join(TEST_PUBLIC_DIR, 'sw.js'),
  "const BUILD_HASH = '0123456789abcdef';",
  'utf8',
);
fs.writeFileSync(
  path.join(TEST_PUBLIC_DIR, 'boot.js'),
  'console.log("boot");',
  'utf8',
);
fs.writeFileSync(
  path.join(TEST_PUBLIC_DIR, 'manifest.webmanifest'),
  JSON.stringify({ name: 'AirBridge' }),
  'utf8',
);
fs.writeFileSync(
  path.join(TEST_PUBLIC_DIR, 'build-manifest.json'),
  JSON.stringify({
    buildHash: '0123456789abcdef',
    assets: ['/assets/index-abc123.js', '/assets/index-def456.css'],
  }),
  'utf8',
);
fs.writeFileSync(
  path.join(TEST_ASSETS_DIR, 'index-abc123.js'),
  'export const ok = true;',
  'utf8',
);
fs.writeFileSync(
  path.join(TEST_ASSETS_DIR, 'index-def456.css'),
  'body { color: #fff; }',
  'utf8',
);

process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');
process.env.AIRBRIDGE_PUBLIC_DIR = TEST_PUBLIC_DIR;

after(async () => {
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

const { app, stateStore } = require('../index');

describe('Express static asset Cache-Control headers', () => {
  it('emits immutable headers for /assets/* and no-cache for entrypoints and build manifest while preserving device cookie', async () => {
    const testServer = http.createServer(app);
    await new Promise((resolve) => {
      testServer.listen(0, '127.0.0.1', resolve);
    });

    const port = testServer.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      for (const assetPath of [
        '/assets/index-abc123.js',
        '/assets/index-def456.css',
      ]) {
        const res = await fetch(`${baseUrl}${assetPath}`);
        assert.equal(res.status, 200);
        assert.equal(
          res.headers.get('cache-control'),
          'public, max-age=31536000, immutable',
          `Expected immutable Cache-Control for ${assetPath}`,
        );
      }

      for (const noCachePath of [
        '/',
        '/index.html',
        '/sw.js',
        '/boot.js',
        '/manifest.webmanifest',
        '/build-manifest.json',
        '/room/some-spa-route',
      ]) {
        const res = await fetch(`${baseUrl}${noCachePath}`);
        assert.equal(res.status, 200);
        assert.equal(
          res.headers.get('cache-control'),
          'no-cache',
          `Expected no-cache Cache-Control for ${noCachePath}`,
        );
      }

      // Verify device identity cookie middleware still runs before static serving
      const rootRes = await fetch(`${baseUrl}/`);
      const setCookie = rootRes.headers.get('set-cookie') || '';
      assert.ok(
        setCookie.includes('airbridge_device='),
        `Expected device identity cookie on GET /, got: ${setCookie}`,
      );
    } finally {
      await new Promise((resolve) => testServer.close(resolve));
    }
  });
});
