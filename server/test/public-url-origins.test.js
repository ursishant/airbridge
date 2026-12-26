const { describe, it, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { WebSocket } = require('ws');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-public-url-test-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');
process.env.DISABLE_HTTPS = '1';
process.env.NODE_ENV = 'test';

const {
  parseConfiguredOrigin,
  configureOriginSettings,
  getPublicUrl,
  getPublicUrlInfo,
  getConfiguredAllowedOrigins,
  getConfiguredOriginHosts,
  isAllowedBrowserOrigin,
  isHostAddress,
  isHostRequest,
  setAllowedOriginPorts,
} = require('../middleware/auth');
const { buildCertSanList, ensureSelfSignedCert } = require('../security');
const { buildPairingOriginInfo } = require('../lib/pairingOrigin');
const { createServerInfoBuilder } = require('../routes/info');
const { createNetworkSettingsRouter } = require('../routes/networkSettings');
const { server, stateStore, BOOT_HOST_SECRET } = require('../index');

function httpRequest({
  port,
  method = 'GET',
  reqPath = '/api/info',
  headers = {},
  body = null,
}) {
  return new Promise((resolve, reject) => {
    const payload =
      body !== null && body !== undefined
        ? typeof body === 'string'
          ? body
          : JSON.stringify(body)
        : null;
    const reqHeaders = { ...headers };
    if (payload !== null) {
      if (!reqHeaders['Content-Type']) {
        reqHeaders['Content-Type'] = 'application/json';
      }
      reqHeaders['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method,
        headers: reqHeaders,
      },
      (res) => {
        let resBody = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          resBody += chunk;
        });
        res.on('end', () => {
          let json = null;
          try {
            json = JSON.parse(resBody);
          } catch {}
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: resBody,
            json,
          });
        });
      },
    );
    req.on('error', reject);
    if (payload !== null) {
      req.write(payload);
    }
    req.end();
  });
}

function attemptWsUpgrade({ port, origin }) {
  return new Promise((resolve) => {
    const headers = origin ? { Origin: origin } : {};
    const ws = new WebSocket(`ws://127.0.0.1:${port}/`, { headers });
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      try {
        ws.terminate();
      } catch {}
      resolve(result);
    };
    const timer = setTimeout(
      () => finish({ ok: false, error: 'timeout' }),
      4000,
    );
    ws.once('open', () => {
      clearTimeout(timer);
      finish({ ok: true, status: 101 });
    });
    ws.once('unexpected-response', (_req, res) => {
      clearTimeout(timer);
      finish({ ok: false, status: res.statusCode });
    });
    ws.once('error', (err) => {
      clearTimeout(timer);
      finish({ ok: false, error: err.message });
    });
  });
}

beforeEach(() => {
  configureOriginSettings({
    publicUrl: '',
    allowedOrigins: '',
    warn: () => {},
  });
});

after(async () => {
  configureOriginSettings({
    publicUrl: '',
    allowedOrigins: '',
    warn: () => {},
  });
  try {
    if (server.listening) {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  } catch {}
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

describe('Public URL and Allowed-Origin Configuration', () => {
  describe('parseConfiguredOrigin & configureOriginSettings', () => {
    it('parses valid canonical HTTP and HTTPS origins including default ports and trailing slashes', () => {
      const httpIp = parseConfiguredOrigin('http://192.168.1.50:5050');
      assert.equal(httpIp.ok, true);
      assert.deepEqual(httpIp.value, {
        origin: 'http://192.168.1.50:5050',
        protocol: 'http:',
        hostname: '192.168.1.50',
        port: '5050',
      });

      const httpsDomain = parseConfiguredOrigin(
        'HTTPS://AirBridge.Example.COM:443/',
      );
      assert.equal(httpsDomain.ok, true);
      assert.deepEqual(httpsDomain.value, {
        origin: 'https://airbridge.example.com',
        protocol: 'https:',
        hostname: 'airbridge.example.com',
        port: '443',
      });

      const httpDefault = parseConfiguredOrigin('http://lan.example.com:80/');
      assert.equal(httpDefault.ok, true);
      assert.deepEqual(httpDefault.value, {
        origin: 'http://lan.example.com',
        protocol: 'http:',
        hostname: 'lan.example.com',
        port: '80',
      });
    });

    it('rejects malformed origins, non-http/https schemes, paths/queries/credentials, and wildcards with warnings', () => {
      const warnings = [];
      const result = configureOriginSettings({
        publicUrl: 'https://airbridge.example.com/subpath',
        allowedOrigins: [
          '*',
          'https://*.example.com',
          'http://*',
          'not-a-url',
          'ftp://192.168.1.50:5050',
          'https://user:pass@airbridge.example.com',
          'https://airbridge.example.com?foo=1',
          'https://airbridge.example.com#frag',
          'https://192.168.1.50:5443',
          '  ',
          'https://192.168.1.50:5443',
        ].join(','),
        warn: (msg) => warnings.push(msg),
      });

      assert.equal(result.publicUrl, null);
      assert.deepEqual(result.allowedOrigins, ['https://192.168.1.50:5443']);
      assert.equal(getPublicUrl(), null);
      assert.equal(getPublicUrlInfo(), null);
      assert.deepEqual(getConfiguredAllowedOrigins(), [
        'https://192.168.1.50:5443',
      ]);
      assert.equal(warnings.length, 9);
      assert.ok(
        warnings.some((w) => w.includes('AIRBRIDGE_PUBLIC_URL')),
        'Expected warning for invalid AIRBRIDGE_PUBLIC_URL',
      );
      assert.ok(
        warnings.some((w) => w.includes('wildcard')),
        'Expected warning mentioning wildcard rejection',
      );
    });

    it('emits startup warnings when loaded with invalid or wildcard environment variables', () => {
      const networkOriginPath = path.join(
        __dirname,
        '..',
        'security',
        'networkOrigin.js',
      );
      const proc = spawnSync(
        process.execPath,
        [
          '-e',
          `const m = require(${JSON.stringify(networkOriginPath)}); console.log(JSON.stringify({ publicUrl: m.getPublicUrl(), allowed: m.getConfiguredAllowedOrigins() }));`,
        ],
        {
          env: {
            ...process.env,
            AIRBRIDGE_PUBLIC_URL: 'not-a-valid-origin',
            AIRBRIDGE_ALLOWED_ORIGINS: '*, https://airbridge.example.com',
          },
          encoding: 'utf8',
        },
      );
      assert.equal(proc.status, 0);
      const parsed = JSON.parse(proc.stdout.trim());
      assert.equal(parsed.publicUrl, null);
      assert.deepEqual(parsed.allowed, ['https://airbridge.example.com']);
      assert.ok(
        proc.stderr.includes('AIRBRIDGE_PUBLIC_URL'),
        `Expected startup warning for AIRBRIDGE_PUBLIC_URL in stderr: ${proc.stderr}`,
      );
      assert.ok(
        proc.stderr.includes('AIRBRIDGE_ALLOWED_ORIGINS') &&
          proc.stderr.includes('wildcard'),
        `Expected startup warning for wildcard in AIRBRIDGE_ALLOWED_ORIGINS in stderr: ${proc.stderr}`,
      );
    });
  });

  describe('isAllowedBrowserOrigin with configured origins', () => {
    it('allows exact configured HTTP LAN IP origin and rejects mismatched schemes/ports/third-party origins', () => {
      configureOriginSettings({
        publicUrl: 'http://192.168.1.50:5050',
        allowedOrigins: 'https://192.168.1.50:5443',
        warn: () => {},
      });

      const ports = { httpPort: 5050, httpsPort: 5443 };
      assert.equal(
        isAllowedBrowserOrigin(
          { headers: { origin: 'http://192.168.1.50:5050' } },
          ports,
        ),
        true,
      );
      assert.equal(
        isAllowedBrowserOrigin(
          { headers: { origin: 'https://192.168.1.50:5443' } },
          ports,
        ),
        true,
      );
      assert.equal(
        isAllowedBrowserOrigin(
          { headers: { origin: 'https://192.168.1.50:5050' } },
          ports,
        ),
        false,
      );
      assert.equal(
        isAllowedBrowserOrigin(
          { headers: { origin: 'http://192.168.1.50:5443' } },
          ports,
        ),
        false,
      );
      assert.equal(
        isAllowedBrowserOrigin(
          { headers: { origin: 'https://evil.example.com' } },
          ports,
        ),
        false,
      );
      assert.equal(
        isAllowedBrowserOrigin(
          { headers: { origin: 'http://localhost:3000' } },
          ports,
        ),
        false,
      );
    });

    it('allows configured HTTPS reverse-proxy origin even when DISABLE_HTTPS=1 (httpsPort: null)', () => {
      configureOriginSettings({
        publicUrl: 'https://airbridge.example.com',
        warn: () => {},
      });

      const ports = { httpPort: 5050, httpsPort: null };
      assert.equal(
        isAllowedBrowserOrigin(
          { headers: { origin: 'https://airbridge.example.com' } },
          ports,
        ),
        true,
      );
      assert.equal(
        isAllowedBrowserOrigin(
          { headers: { origin: 'https://airbridge.example.com:443' } },
          ports,
        ),
        true,
      );
      assert.equal(
        isAllowedBrowserOrigin(
          { headers: { origin: 'http://airbridge.example.com' } },
          ports,
        ),
        false,
      );
      assert.equal(
        isAllowedBrowserOrigin(
          { headers: { origin: 'https://airbridge.example.com:8443' } },
          ports,
        ),
        false,
      );
    });

    it('does not trust unvalidated Host/X-Forwarded-* headers and does not broaden isHostAddress/isHostRequest', () => {
      configureOriginSettings({
        publicUrl: 'http://192.168.1.50:5050',
        warn: () => {},
      });

      assert.equal(
        isAllowedBrowserOrigin(
          {
            headers: {
              origin: 'https://spoofed.example.com',
              host: 'spoofed.example.com',
              'x-forwarded-host': 'spoofed.example.com',
              'x-forwarded-proto': 'https',
            },
          },
          { httpPort: 5050, httpsPort: null },
        ),
        false,
      );

      assert.equal(isHostAddress('192.168.1.50'), false);
      assert.equal(
        isHostRequest({
          socket: { remoteAddress: '192.168.1.50' },
          headers: { origin: 'http://192.168.1.50:5050' },
        }),
        false,
      );
    });
  });

  describe('/api/info URL population', () => {
    function makeBuilder({ httpsPort = 5443 } = {}) {
      return createServerInfoBuilder({
        getNetworkIps: () => ({
          primaryIp: '172.17.0.2',
          allIps: [{ address: '172.17.0.2', interface: 'eth0' }],
        }),
        PORT: 5050,
        getHttpPort: () => 5050,
        getHttpsPort: () => httpsPort,
        getCertInfo: () => null,
        getTlsStatus: () => ({ status: 'ready' }),
        getMdnsInfo: () => ({
          localHostname: 'airbridge.local',
          active: false,
        }),
        getSanitizedHostname: () => 'airbridge',
        isWindows: false,
        isMac: false,
        isLinux: true,
        getSanitizedDownloadsDir: () => '/data/uploads',
        getUniqueDevices: () => [],
      });
    }

    it('falls back to net.primaryIp when AIRBRIDGE_PUBLIC_URL is unset', () => {
      const info = makeBuilder({ httpsPort: 5443 })({
        req: { headers: {}, socket: { localPort: 5050 } },
        state: {},
      });
      assert.equal(info.url, 'http://172.17.0.2:5050');
      assert.equal(info.httpsUrl, 'https://172.17.0.2:5443');
    });

    it('populates url and httpsUrl from HTTP AIRBRIDGE_PUBLIC_URL in Docker bridge mode', () => {
      configureOriginSettings({
        publicUrl: 'http://192.168.1.50:5050',
        warn: () => {},
      });
      const info = makeBuilder({ httpsPort: 5443 })({
        req: { headers: {}, socket: { localPort: 5050 } },
        state: {},
      });
      assert.equal(info.url, 'http://192.168.1.50:5050');
      assert.equal(info.httpsUrl, 'https://192.168.1.50:5443');

      const infoNoHttps = makeBuilder({ httpsPort: null })({
        req: { headers: {}, socket: { localPort: 5050 } },
        state: {},
      });
      assert.equal(infoNoHttps.url, 'http://192.168.1.50:5050');
      assert.equal(infoNoHttps.httpsUrl, undefined);
    });

    it('populates url and httpsUrl from HTTPS AIRBRIDGE_PUBLIC_URL even with DISABLE_HTTPS=1', () => {
      configureOriginSettings({
        publicUrl: 'https://airbridge.example.com',
        warn: () => {},
      });
      const info = makeBuilder({ httpsPort: null })({
        req: { headers: {}, socket: { localPort: 5050 } },
        state: {},
      });
      assert.equal(info.url, 'https://airbridge.example.com');
      assert.equal(info.httpsUrl, 'https://airbridge.example.com');
    });
  });

  describe('TLS Certificate SANs (buildCertSanList & ensureSelfSignedCert)', () => {
    it('includes IPv4 and DNS SANs from AIRBRIDGE_PUBLIC_URL and AIRBRIDGE_ALLOWED_ORIGINS and ignores invalid/wildcard inputs', () => {
      configureOriginSettings({
        publicUrl: 'http://192.168.1.50:5050',
        allowedOrigins:
          'https://airbridge.example.com, *, https://*.wild.example.com, bad-url',
        warn: () => {},
      });

      assert.deepEqual(getConfiguredOriginHosts(), [
        '192.168.1.50',
        'airbridge.example.com',
      ]);

      const sanList = buildCertSanList(['172.17.0.2'], 'airbridge');
      assert.ok(sanList.includes('IP:172.17.0.2'));
      assert.ok(sanList.includes('IP:192.168.1.50'));
      assert.ok(sanList.includes('DNS:airbridge.example.com'));
      assert.ok(!sanList.some((entry) => entry.includes('*')));

      // Direct extraHosts validation rejects invalid IPs, wildcards, and malformed DNS names
      const directSans = buildCertSanList(['172.17.0.2'], 'airbridge', [
        '10.20.30.40',
        'lan.example.org.',
        '999.999.999.999',
        '*.example.com',
        '*',
        'bad host!',
      ]);
      assert.ok(directSans.includes('IP:10.20.30.40'));
      assert.ok(directSans.includes('DNS:lan.example.org'));
      assert.ok(!directSans.some((s) => s.includes('999.999.999.999')));
      assert.ok(!directSans.some((s) => s.includes('*')));
      assert.ok(!directSans.some((s) => s.includes('bad host')));
    });

    it('embeds configured SANs in generated cert.pem and regenerates when configured SANs change', () => {
      const tempSslDir = fs.mkdtempSync(
        path.join(TEST_ROOT_DIR, 'ssl-public-'),
      );
      configureOriginSettings({
        publicUrl: 'http://192.168.1.50:5050',
        allowedOrigins: 'https://airbridge.example.com',
        warn: () => {},
      });

      const first = ensureSelfSignedCert(['172.17.0.2'], {
        sslDir: tempSslDir,
        hostname: 'airbridge',
      });
      assert.ok(first && first.cert && first.key);
      const firstX509 = new crypto.X509Certificate(first.cert);
      assert.ok(
        firstX509.subjectAltName.includes('IP Address:192.168.1.50'),
        `Expected IP Address:192.168.1.50 in ${firstX509.subjectAltName}`,
      );
      assert.ok(
        firstX509.subjectAltName.includes('DNS:airbridge.example.com'),
        `Expected DNS:airbridge.example.com in ${firstX509.subjectAltName}`,
      );

      // Reuses cached certificate when configured SANs are unchanged
      const cached = ensureSelfSignedCert(['172.17.0.2'], {
        sslDir: tempSslDir,
        hostname: 'airbridge',
      });
      assert.equal(cached.fingerprint256, first.fingerprint256);

      // Regenerates certificate when configured SANs change
      configureOriginSettings({
        publicUrl: 'http://192.168.1.99:5050',
        allowedOrigins: 'https://files.example.com',
        warn: () => {},
      });
      const regenerated = ensureSelfSignedCert(['172.17.0.2'], {
        sslDir: tempSslDir,
        hostname: 'airbridge',
      });
      assert.ok(regenerated && regenerated.cert);
      assert.notEqual(regenerated.fingerprint256, first.fingerprint256);
      const secondX509 = new crypto.X509Certificate(regenerated.cert);
      assert.ok(secondX509.subjectAltName.includes('IP Address:192.168.1.99'));
      assert.ok(secondX509.subjectAltName.includes('DNS:files.example.com'));
      assert.ok(!secondX509.subjectAltName.includes('192.168.1.50'));
    });
  });

  describe('End-to-end CORS, /api/info, Sec-Fetch-Site, and WebSocket upgrade', () => {
    it('allows configured bridge LAN and reverse-proxy origins while rejecting unconfigured and cross-site requests', async () => {
      if (!server.listening) {
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      }
      const { port } = server.address();
      setAllowedOriginPorts({ httpPort: port, httpsPort: null });

      // 1. Docker bridge LAN scenario: AIRBRIDGE_PUBLIC_URL=http://192.168.1.50:5050
      configureOriginSettings({
        publicUrl: 'http://192.168.1.50:5050',
        warn: () => {},
      });

      const bridgeInfoRes = await httpRequest({
        port,
        reqPath: '/api/info',
        headers: { Origin: 'http://192.168.1.50:5050' },
      });
      assert.equal(bridgeInfoRes.status, 200);
      assert.equal(
        bridgeInfoRes.headers['access-control-allow-origin'],
        'http://192.168.1.50:5050',
      );
      assert.equal(bridgeInfoRes.json.url, 'http://192.168.1.50:5050');
      assert.deepEqual(bridgeInfoRes.json.pairingOrigin, {
        origin: 'http://192.168.1.50:5050',
        source: 'public_url',
      });
      assert.ok(
        typeof bridgeInfoRes.json.deviceToken === 'string' &&
          bridgeInfoRes.json.deviceToken.length > 0,
        'Expected /api/info to issue deviceToken for configured origin',
      );

      const bridgeWs = await attemptWsUpgrade({
        port,
        origin: 'http://192.168.1.50:5050',
      });
      assert.equal(bridgeWs.ok, true);

      // HTTP POST mutation passes CORS middleware for configured origin
      const bridgePostRes = await httpRequest({
        port,
        method: 'POST',
        reqPath: '/api/clipboard',
        headers: { Origin: 'http://192.168.1.50:5050' },
        body: { text: 'hello from bridge lan' },
      });
      assert.equal(bridgePostRes.status, 201);
      assert.equal(
        bridgePostRes.headers['access-control-allow-origin'],
        'http://192.168.1.50:5050',
      );

      // HTTP POST mutation fails with 403 for unconfigured origin
      const evilPostRes = await httpRequest({
        port,
        method: 'POST',
        reqPath: '/api/clipboard',
        headers: { Origin: 'https://evil.example.com' },
        body: { text: 'should be blocked' },
      });
      assert.equal(evilPostRes.status, 403);

      // Sec-Fetch-Site: cross-site remains blocked as defense in depth
      const crossSiteRes = await httpRequest({
        port,
        reqPath: '/api/info',
        headers: {
          Origin: 'http://192.168.1.50:5050',
          'Sec-Fetch-Site': 'cross-site',
        },
      });
      assert.equal(crossSiteRes.status, 403);

      // Unconfigured third-party origin and mismatched local port still fail with 403
      const evilHttp = await httpRequest({
        port,
        reqPath: '/api/info',
        headers: { Origin: 'https://evil.example.com' },
      });
      assert.equal(evilHttp.status, 403);

      const badPortHttp = await httpRequest({
        port,
        reqPath: '/api/info',
        headers: { Origin: 'http://localhost:3000' },
      });
      assert.equal(badPortHttp.status, 403);

      const evilWs = await attemptWsUpgrade({
        port,
        origin: 'https://evil.example.com',
      });
      assert.equal(evilWs.ok, false);
      assert.equal(evilWs.status, 403);

      const badPortWs = await attemptWsUpgrade({
        port,
        origin: 'http://localhost:3000',
      });
      assert.equal(badPortWs.ok, false);
      assert.equal(badPortWs.status, 403);

      // 2. Reverse proxy scenario: AIRBRIDGE_PUBLIC_URL=https://airbridge.example.com with DISABLE_HTTPS=1
      configureOriginSettings({
        publicUrl: 'https://airbridge.example.com',
        warn: () => {},
      });

      const proxyInfoRes = await httpRequest({
        port,
        reqPath: '/api/info',
        headers: { Origin: 'https://airbridge.example.com' },
      });
      assert.equal(proxyInfoRes.status, 200);
      assert.equal(
        proxyInfoRes.headers['access-control-allow-origin'],
        'https://airbridge.example.com',
      );
      assert.equal(proxyInfoRes.json.url, 'https://airbridge.example.com');
      assert.equal(proxyInfoRes.json.httpsUrl, 'https://airbridge.example.com');
      assert.deepEqual(proxyInfoRes.json.pairingOrigin, {
        origin: 'https://airbridge.example.com',
        httpsOrigin: 'https://airbridge.example.com',
        source: 'public_url',
      });
      assert.ok(proxyInfoRes.json.deviceToken);

      const proxyWs = await attemptWsUpgrade({
        port,
        origin: 'https://airbridge.example.com',
      });
      assert.equal(proxyWs.ok, true);

      // 3. Unset AIRBRIDGE_PUBLIC_URL emits source: 'lan_ip'
      configureOriginSettings({
        publicUrl: '',
        warn: () => {},
      });
      const lanInfoRes = await httpRequest({
        port,
        reqPath: '/api/info',
      });
      assert.equal(lanInfoRes.status, 200);
      assert.equal(lanInfoRes.json.pairingOrigin.source, 'lan_ip');
      assert.equal(lanInfoRes.json.pairingOrigin.origin, lanInfoRes.json.url);
    });
  });

  describe('buildPairingOriginInfo & network_settings_updated pairingOrigin contract', () => {
    it('builds canonical pairingOrigin for public_url (HTTPS, HTTP-only, HTTP+HTTPS) and lan_ip', () => {
      const httpsProxy = buildPairingOriginInfo({
        publicUrlInfo: parseConfiguredOrigin('https://share.example.com').value,
        primaryIp: '172.17.0.2',
        httpPort: 5050,
        httpsPort: null,
      });
      assert.deepEqual(httpsProxy, {
        url: 'https://share.example.com',
        httpsUrl: 'https://share.example.com',
        pairingOrigin: {
          origin: 'https://share.example.com',
          httpsOrigin: 'https://share.example.com',
          source: 'public_url',
        },
      });

      const httpBridgeOnly = buildPairingOriginInfo({
        publicUrlInfo: parseConfiguredOrigin('http://192.168.1.50:5050').value,
        primaryIp: '172.17.0.2',
        httpPort: 5050,
        httpsPort: null,
      });
      assert.deepEqual(httpBridgeOnly, {
        url: 'http://192.168.1.50:5050',
        httpsUrl: undefined,
        pairingOrigin: {
          origin: 'http://192.168.1.50:5050',
          source: 'public_url',
        },
      });

      const httpBridgeWithHttps = buildPairingOriginInfo({
        publicUrlInfo: parseConfiguredOrigin('http://192.168.1.50:5050').value,
        primaryIp: '172.17.0.2',
        httpPort: 5050,
        httpsPort: 5443,
      });
      assert.deepEqual(httpBridgeWithHttps, {
        url: 'http://192.168.1.50:5050',
        httpsUrl: 'https://192.168.1.50:5443',
        pairingOrigin: {
          origin: 'http://192.168.1.50:5050',
          httpsOrigin: 'https://192.168.1.50:5443',
          source: 'public_url',
        },
      });

      const lanDual = buildPairingOriginInfo({
        publicUrlInfo: null,
        primaryIp: '192.168.1.42',
        httpPort: 5050,
        httpsPort: 5443,
      });
      assert.deepEqual(lanDual, {
        url: 'http://192.168.1.42:5050',
        httpsUrl: 'https://192.168.1.42:5443',
        pairingOrigin: {
          origin: 'http://192.168.1.42:5050',
          httpsOrigin: 'https://192.168.1.42:5443',
          source: 'lan_ip',
        },
      });

      const lanHttpOnly = buildPairingOriginInfo({
        publicUrlInfo: null,
        primaryIp: '192.168.1.42',
        httpPort: 5050,
        httpsPort: null,
      });
      assert.deepEqual(lanHttpOnly, {
        url: 'http://192.168.1.42:5050',
        httpsUrl: undefined,
        pairingOrigin: {
          origin: 'http://192.168.1.42:5050',
          source: 'lan_ip',
        },
      });
    });

    it('emits pairingOrigin in createServerInfoBuilder and network_settings_updated broadcasts', async () => {
      const express = require('express');
      const netStub = {
        primaryIp: '172.17.0.2',
        allIps: [{ interface: 'eth0', address: '172.17.0.2', isWifi: false }],
      };

      let currentPublicUrlInfo = parseConfiguredOrigin(
        'https://share.example.com',
      ).value;

      const buildInfo = createServerInfoBuilder({
        getNetworkIps: () => netStub,
        PORT: 5050,
        getHttpPort: () => 5050,
        getHttpsPort: () => null,
        getMdnsInfo: () => ({ localHostname: 'airbridge.local', active: true }),
        getSanitizedHostname: () => 'airbridge-host',
        isWindows: false,
        isMac: false,
        isLinux: true,
        getSanitizedDownloadsDir: () => '/downloads',
        getUniqueDevices: () => [],
        getPublicUrlInfo: () => currentPublicUrlInfo,
      });

      const infoWithPublicUrl = buildInfo({ req: {}, state: {} });
      assert.deepEqual(infoWithPublicUrl.pairingOrigin, {
        origin: 'https://share.example.com',
        httpsOrigin: 'https://share.example.com',
        source: 'public_url',
      });
      assert.equal(infoWithPublicUrl.primaryIp, '172.17.0.2');

      const broadcasts = [];
      const mockState = { networkSettings: {} };
      const router = createNetworkSettingsRouter({
        stateStore: {
          getState: () => mockState,
          save: async () => {},
        },
        getNetworkIps: () => netStub,
        getHttpPort: () => 5050,
        getHttpsPort: () => null,
        broadcast: (msg) => broadcasts.push(msg),
        getPublicUrlInfo: () => currentPublicUrlInfo,
      });

      const app = express();
      app.use(express.json());
      app.use('/api', router);
      const tempServer = await new Promise((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
      });
      const tempPort = tempServer.address().port;

      try {
        const resPublic = await httpRequest({
          port: tempPort,
          method: 'POST',
          reqPath: '/api/network-settings',
          headers: { 'x-airbridge-host-token': BOOT_HOST_SECRET },
          body: { httpPort: 5050, httpsEnabled: false },
        });
        assert.equal(resPublic.status, 200);
        assert.equal(broadcasts.length, 1);
        assert.equal(broadcasts[0].type, 'network_settings_updated');
        assert.equal(broadcasts[0].url, 'https://share.example.com');
        assert.equal(broadcasts[0].httpsUrl, 'https://share.example.com');
        assert.deepEqual(broadcasts[0].pairingOrigin, {
          origin: 'https://share.example.com',
          httpsOrigin: 'https://share.example.com',
          source: 'public_url',
        });

        currentPublicUrlInfo = null;
        const resLan = await httpRequest({
          port: tempPort,
          method: 'POST',
          reqPath: '/api/network-settings',
          headers: { 'x-airbridge-host-token': BOOT_HOST_SECRET },
          body: { httpPort: 5050, httpsEnabled: false },
        });
        assert.equal(resLan.status, 200);
        assert.equal(broadcasts.length, 2);
        assert.equal(broadcasts[1].url, `http://172.17.0.2:${tempPort}`);
        assert.equal(broadcasts[1].httpsUrl, undefined);
        assert.deepEqual(broadcasts[1].pairingOrigin, {
          origin: `http://172.17.0.2:${tempPort}`,
          source: 'lan_ip',
        });
      } finally {
        await new Promise((resolve) => tempServer.close(resolve));
      }
    });
  });
});
