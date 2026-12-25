const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const express = require('express');
const { WebSocket } = require('ws');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-origin-proxy-test-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');
process.env.DISABLE_HTTPS = '1';
process.env.AIRBRIDGE_NO_AUTO_OPEN = '1';
process.env.AIRBRIDGE_DISABLE_CLIPBOARD_POLL = '1';
process.env.NODE_ENV = 'test';

const {
  isHostRequest,
  isHostAddress,
  isPrivateOrLinkLocalIp,
  getEffectiveRequestOrigin,
  isAllowedBrowserOrigin,
} = require('../security/networkOrigin');
const {
  buildCertSanList,
  ensureSelfSignedCert,
} = require('../security/tlsCert');
const { createInfoRouter } = require('../routes/info');
const { server, stateStore } = require('../index');

after(async () => {
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

function withEnv(vars, fn) {
  const previous = {};
  for (const [key, val] of Object.entries(vars)) {
    previous[key] = process.env[key];
    if (val === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = val;
    }
  }
  const restore = () => {
    for (const [key, val] of Object.entries(previous)) {
      if (val === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = val;
      }
    }
  };
  try {
    const result = fn();
    if (result && typeof result.then === 'function') {
      return result.finally(restore);
    }
    restore();
    return result;
  } catch (err) {
    restore();
    throw err;
  }
}

function sendRawHttpRequest({ port, method = 'GET', path: reqPath, headers }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: reqPath,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode, headers: res.headers, body });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

describe('Network Origin & Trusted Proxy Derivation', () => {
  describe('isPrivateOrLinkLocalIp', () => {
    it('classifies RFC1918, link-local, and IPv6 ULA addresses accurately', () => {
      assert.equal(isPrivateOrLinkLocalIp('10.0.0.1'), true);
      assert.equal(isPrivateOrLinkLocalIp('10.255.255.254'), true);
      assert.equal(isPrivateOrLinkLocalIp('172.16.0.1'), true);
      assert.equal(isPrivateOrLinkLocalIp('172.31.255.254'), true);
      assert.equal(isPrivateOrLinkLocalIp('192.168.1.50'), true);
      assert.equal(isPrivateOrLinkLocalIp('169.254.10.20'), true);
      assert.equal(isPrivateOrLinkLocalIp('[fe80::1]'), true);
      assert.equal(isPrivateOrLinkLocalIp('fe80::1234:5678'), true);
      assert.equal(isPrivateOrLinkLocalIp('[fd12:3456::1]'), true);

      assert.equal(isPrivateOrLinkLocalIp('8.8.8.8'), false);
      assert.equal(isPrivateOrLinkLocalIp('172.15.255.255'), false);
      assert.equal(isPrivateOrLinkLocalIp('172.32.0.1'), false);
      assert.equal(isPrivateOrLinkLocalIp('192.169.1.50'), false);
      assert.equal(isPrivateOrLinkLocalIp('evil.example.com'), false);
      assert.equal(isPrivateOrLinkLocalIp('999.168.1.1'), false);
    });
  });

  describe('getEffectiveRequestOrigin', () => {
    it('derives origin from socket scheme and Host header when trust proxy is unset', () => {
      withEnv({ AIRBRIDGE_TRUST_PROXY: undefined }, () => {
        const httpOrigin = getEffectiveRequestOrigin({
          headers: {
            host: '192.168.1.50:5050',
            'x-forwarded-host': 'evil.example.com',
            'x-forwarded-proto': 'https',
          },
          socket: { encrypted: false },
        });
        assert.equal(httpOrigin.origin, 'http://192.168.1.50:5050');
        assert.equal(httpOrigin.protocol, 'http:');
        assert.equal(httpOrigin.hostname, '192.168.1.50');
        assert.equal(httpOrigin.isProxied, false);

        const httpsOrigin = getEffectiveRequestOrigin({
          headers: { host: '192.168.1.50:5443' },
          socket: { encrypted: true },
        });
        assert.equal(httpsOrigin.origin, 'https://192.168.1.50:5443');
        assert.equal(httpsOrigin.isProxied, false);
      });
    });

    it('derives origin from X-Forwarded-Proto and X-Forwarded-Host when AIRBRIDGE_TRUST_PROXY=1', () => {
      withEnv({ AIRBRIDGE_TRUST_PROXY: '1' }, () => {
        const proxied = getEffectiveRequestOrigin({
          headers: {
            host: 'airbridge:5050',
            'x-forwarded-proto': 'https',
            'x-forwarded-host': 'airbridge.example.com',
          },
          socket: { encrypted: false },
        });
        assert.equal(proxied.origin, 'https://airbridge.example.com');
        assert.equal(proxied.protocol, 'https:');
        assert.equal(proxied.hostname, 'airbridge.example.com');
        assert.equal(proxied.effectivePort, '443');
        assert.equal(proxied.isProxied, true);

        const proxiedCustomPort = getEffectiveRequestOrigin({
          headers: {
            host: '127.0.0.1:5050',
            'x-forwarded-proto': 'https',
            'x-forwarded-host': 'airbridge.example.com:8443',
          },
          socket: { encrypted: false },
        });
        assert.equal(
          proxiedCustomPort.origin,
          'https://airbridge.example.com:8443',
        );
        assert.equal(proxiedCustomPort.isProxied, true);
      });
    });

    it('rejects malformed, multi-value, and duplicate Host / X-Forwarded-* headers', () => {
      withEnv({ AIRBRIDGE_TRUST_PROXY: '1' }, () => {
        const invalidCases = [
          { headers: { host: '192.168.1.50:5050, evil.example.com' } },
          { headers: { host: 'user@192.168.1.50:5050' } },
          { headers: { host: '192.168.1.50:5050/path' } },
          { headers: { host: '192.168.1.50:99999' } },
          { headers: { host: '192.168.1.50:abc' } },
          { headers: { host: '192.168.1.50:' } },
          { headers: { host: ['a.local:5050', 'b.local:5050'] } },
          {
            headers: {
              host: 'airbridge:5050',
              'x-forwarded-host': 'a.example.com, b.example.com',
              'x-forwarded-proto': 'https',
            },
          },
          {
            headers: {
              host: 'airbridge:5050',
              'x-forwarded-host': 'airbridge.example.com',
              'x-forwarded-proto': 'https, http',
            },
          },
          {
            headers: {
              host: 'airbridge:5050',
              'x-forwarded-host': 'airbridge.example.com',
              'x-forwarded-proto': 'javascript',
            },
          },
          {
            headers: {
              host: '192.168.1.50:5050',
            },
            rawHeaders: [
              'Host',
              '192.168.1.50:5050',
              'Host',
              'evil.example.com',
            ],
          },
          {
            headers: {
              host: 'airbridge:5050',
              'x-forwarded-host': 'airbridge.example.com',
            },
            rawHeaders: [
              'Host',
              'airbridge:5050',
              'X-Forwarded-Host',
              'airbridge.example.com',
              'X-Forwarded-Host',
              'evil.example.com',
            ],
          },
        ];

        for (const reqCase of invalidCases) {
          const result = getEffectiveRequestOrigin(reqCase);
          assert.deepEqual(
            result,
            { invalid: true },
            `Expected invalid for ${JSON.stringify(reqCase)}`,
          );
        }
      });
    });
  });

  describe('isAllowedBrowserOrigin', () => {
    it('allows matching private LAN IP Host/Origin without extra env vars', () => {
      withEnv({ AIRBRIDGE_TRUST_PROXY: undefined }, () => {
        assert.equal(
          isAllowedBrowserOrigin({
            headers: {
              host: '192.168.1.50:5050',
              origin: 'http://192.168.1.50:5050',
            },
            socket: { encrypted: false, remoteAddress: '192.168.1.99' },
          }),
          true,
        );
        assert.equal(
          isAllowedBrowserOrigin({
            headers: {
              host: '10.0.0.15:8080',
              origin: 'http://10.0.0.15:8080',
            },
            socket: { encrypted: false, remoteAddress: '10.0.0.20' },
          }),
          true,
        );
        assert.equal(
          isAllowedBrowserOrigin({
            headers: {
              host: '192.168.1.50:5443',
              origin: 'https://192.168.1.50:5443',
            },
            socket: { encrypted: true, remoteAddress: '192.168.1.99' },
          }),
          true,
        );
      });
    });

    it('allows trusted proxy Origin when AIRBRIDGE_TRUST_PROXY=1 and DISABLE_HTTPS=1', () => {
      withEnv({ AIRBRIDGE_TRUST_PROXY: '1' }, () => {
        assert.equal(
          isAllowedBrowserOrigin(
            {
              headers: {
                host: 'airbridge:5050',
                'x-forwarded-proto': 'https',
                'x-forwarded-host': 'airbridge.example.com',
                origin: 'https://airbridge.example.com',
              },
              socket: { encrypted: false, remoteAddress: '172.18.0.2' },
            },
            { httpPort: 5050, httpsPort: null },
          ),
          true,
        );

        // Mismatched origin behind proxy must still be rejected
        assert.equal(
          isAllowedBrowserOrigin(
            {
              headers: {
                host: 'airbridge:5050',
                'x-forwarded-proto': 'https',
                'x-forwarded-host': 'airbridge.example.com',
                origin: 'http://localhost:5050',
              },
              socket: { encrypted: false, remoteAddress: '172.18.0.2' },
            },
            { httpPort: 5050, httpsPort: null },
          ),
          false,
        );
      });
    });

    it('rejects spoofed X-Forwarded-Host, public Host without trust proxy, cross-port, and cross-site requests', () => {
      withEnv({ AIRBRIDGE_TRUST_PROXY: undefined }, () => {
        // Spoofed X-Forwarded-Host when trust proxy is unset
        assert.equal(
          isAllowedBrowserOrigin({
            headers: {
              host: '192.168.1.50:5050',
              'x-forwarded-proto': 'https',
              'x-forwarded-host': 'airbridge.example.com',
              origin: 'https://airbridge.example.com',
            },
            socket: { encrypted: false, remoteAddress: '192.168.1.99' },
          }),
          false,
        );

        // Public Host matching Origin must be rejected when trust proxy is unset
        assert.equal(
          isAllowedBrowserOrigin({
            headers: {
              host: 'evil.example.com:5050',
              origin: 'http://evil.example.com:5050',
            },
            socket: { encrypted: false, remoteAddress: '203.0.113.10' },
          }),
          false,
        );

        // Cross-port localhost attack
        assert.equal(
          isAllowedBrowserOrigin(
            {
              headers: {
                host: 'localhost:5050',
                origin: 'http://localhost:3000',
              },
              socket: { encrypted: false, remoteAddress: '127.0.0.1' },
            },
            { httpPort: 5050, httpsPort: null },
          ),
          false,
        );

        // Sec-Fetch-Site: cross-site rejected even with matching Host/Origin
        assert.equal(
          isAllowedBrowserOrigin({
            headers: {
              host: '192.168.1.50:5050',
              origin: 'http://192.168.1.50:5050',
              'sec-fetch-site': 'cross-site',
            },
            socket: { encrypted: false, remoteAddress: '192.168.1.99' },
          }),
          false,
        );
      });
    });

    it('never relaxes isHostRequest or isHostAddress via Host or forwarded headers', () => {
      withEnv({ AIRBRIDGE_TRUST_PROXY: '1' }, () => {
        const spoofedReq = {
          socket: { remoteAddress: '192.168.1.99' },
          headers: {
            host: 'localhost:5050',
            'x-forwarded-host': 'localhost:5050',
            'x-forwarded-for': '127.0.0.1',
          },
        };
        assert.equal(isHostRequest(spoofedReq), false);
        assert.equal(isHostAddress('192.168.1.99'), false);
      });
    });
  });

  describe('End-to-end HTTP CORS & WebSocket upgrade', () => {
    it('accepts LAN Host/Origin and trusted proxy Origin while rejecting spoofed/evil origins with 403', async () => {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = server.address().port;
      const sockets = [];

      try {
        // 1. Default Docker bridge LAN Host/Origin succeeds with zero extra env vars
        await withEnv({ AIRBRIDGE_TRUST_PROXY: undefined }, async () => {
          const lanRes = await sendRawHttpRequest({
            port,
            method: 'GET',
            path: '/api/info',
            headers: {
              Host: '192.168.1.50:5050',
              Origin: 'http://192.168.1.50:5050',
            },
          });
          assert.equal(lanRes.status, 200);
          assert.equal(
            lanRes.headers['access-control-allow-origin'],
            'http://192.168.1.50:5050',
          );
          const lanInfo = JSON.parse(lanRes.body);
          assert.equal(lanInfo.url, 'http://192.168.1.50:5050');

          const lanWs = await new Promise((resolve, reject) => {
            const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?id=dev_lan`, {
              headers: {
                Host: '192.168.1.50:5050',
                Origin: 'http://192.168.1.50:5050',
              },
            });
            ws.once('open', () => resolve(ws));
            ws.once('unexpected-response', (_req, res) => {
              res.resume();
              reject(new Error(`Unexpected HTTP ${res.statusCode}`));
            });
            ws.once('error', reject);
          });
          sockets.push(lanWs);

          // Spoofed X-Forwarded-Host must fail with 403 when AIRBRIDGE_TRUST_PROXY is unset
          const spoofRes = await sendRawHttpRequest({
            port,
            method: 'GET',
            path: '/api/info',
            headers: {
              Host: `127.0.0.1:${port}`,
              'X-Forwarded-Proto': 'https',
              'X-Forwarded-Host': 'airbridge.example.com',
              Origin: 'https://airbridge.example.com',
            },
          });
          assert.equal(spoofRes.status, 403);

          // Cross-port localhost origin fails with 403
          const crossPortRes = await sendRawHttpRequest({
            port,
            method: 'GET',
            path: '/api/info',
            headers: {
              Host: `localhost:${port}`,
              Origin: 'http://localhost:3000',
            },
          });
          assert.equal(crossPortRes.status, 403);

          // Evil origin fails with 403
          const evilRes = await sendRawHttpRequest({
            port,
            method: 'GET',
            path: '/api/info',
            headers: {
              Host: `localhost:${port}`,
              Origin: 'https://evil.example.com',
            },
          });
          assert.equal(evilRes.status, 403);
        });

        // 2. Trusted reverse proxy with DISABLE_HTTPS=1 succeeds on HTTP & WS
        await withEnv({ AIRBRIDGE_TRUST_PROXY: '1' }, async () => {
          const proxyRes = await sendRawHttpRequest({
            port,
            method: 'GET',
            path: '/api/info',
            headers: {
              Host: `airbridge:${port}`,
              'X-Forwarded-Proto': 'https',
              'X-Forwarded-Host': 'airbridge.example.com',
              Origin: 'https://airbridge.example.com',
            },
          });
          assert.equal(proxyRes.status, 200);
          assert.equal(
            proxyRes.headers['access-control-allow-origin'],
            'https://airbridge.example.com',
          );
          const proxyInfo = JSON.parse(proxyRes.body);
          assert.equal(proxyInfo.url, 'https://airbridge.example.com');
          assert.equal(proxyInfo.httpsUrl, 'https://airbridge.example.com');

          const proxyWs = await new Promise((resolve, reject) => {
            const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?id=dev_proxy`, {
              headers: {
                Host: `airbridge:${port}`,
                'X-Forwarded-Proto': 'https',
                'X-Forwarded-Host': 'airbridge.example.com',
                Origin: 'https://airbridge.example.com',
              },
            });
            ws.once('open', () => resolve(ws));
            ws.once('unexpected-response', (_req, res) => {
              res.resume();
              reject(new Error(`Unexpected HTTP ${res.statusCode}`));
            });
            ws.once('error', reject);
          });
          sockets.push(proxyWs);

          // Malformed multi-value X-Forwarded-Host rejected with 403 on WS upgrade
          const badWsStatus = await new Promise((resolve) => {
            const ws = new WebSocket(
              `ws://127.0.0.1:${port}/ws?id=dev_bad_fwd`,
              {
                headers: {
                  Host: `airbridge:${port}`,
                  'X-Forwarded-Proto': 'https',
                  'X-Forwarded-Host': 'airbridge.example.com, evil.example.com',
                  Origin: 'https://airbridge.example.com',
                },
              },
            );
            ws.once('unexpected-response', (_req, res) => {
              res.resume();
              resolve(res.statusCode);
            });
            ws.once('error', () => {});
          });
          assert.equal(badWsStatus, 403);
        });
      } finally {
        for (const ws of sockets) {
          try {
            ws.terminate();
          } catch {}
        }
        server.closeAllConnections?.();
        await new Promise((resolve) => server.close(resolve));
      }
    });
  });

  describe('/api/info pairing URL derivation', () => {
    it('returns effective LAN/proxy URLs and preserves primaryIp for loopback requests', async () => {
      const app = express();
      app.use(
        '/api',
        createInfoRouter({
          stateStore: {
            getState: () => ({
              officeSecurity: { enabled: false },
              roomSettings: {},
            }),
          },
          getNetworkIps: () => ({
            primaryIp: '172.18.0.5',
            allIps: [{ address: '172.18.0.5', interface: 'eth0' }],
          }),
          PORT: 5050,
          getHttpPort: () => 5050,
          getHttpsPort: () => 5443,
          getCertInfo: () => null,
          getTlsStatus: () => ({ status: 'ready', generator: 'openssl' }),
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
          getDiskSpace: async () => null,
          getHostBattery: async () => null,
        }),
      );

      const testServer = http.createServer(app);
      await new Promise((resolve) =>
        testServer.listen(0, '127.0.0.1', resolve),
      );
      const port = testServer.address().port;

      try {
        await withEnv({ AIRBRIDGE_TRUST_PROXY: undefined }, async () => {
          // Loopback Host preserves container/host primaryIp
          const loopbackRes = await sendRawHttpRequest({
            port,
            path: '/api/info',
            headers: { Host: `127.0.0.1:${port}` },
          });
          assert.equal(loopbackRes.status, 200);
          const loopbackBody = JSON.parse(loopbackRes.body);
          assert.equal(loopbackBody.url, `http://172.18.0.5:${port}`);
          assert.equal(loopbackBody.httpsUrl, 'https://172.18.0.5:5443');

          // Non-loopback LAN IP Host updates url and httpsUrl
          const lanRes = await sendRawHttpRequest({
            port,
            path: '/api/info',
            headers: { Host: '192.168.1.50:5050' },
          });
          assert.equal(lanRes.status, 200);
          const lanBody = JSON.parse(lanRes.body);
          assert.equal(lanBody.url, 'http://192.168.1.50:5050');
          assert.equal(lanBody.httpsUrl, 'https://192.168.1.50:5443');

          // Spoofed X-Forwarded-Host ignored when AIRBRIDGE_TRUST_PROXY is unset
          const spoofRes = await sendRawHttpRequest({
            port,
            path: '/api/info',
            headers: {
              Host: `127.0.0.1:${port}`,
              'X-Forwarded-Proto': 'https',
              'X-Forwarded-Host': 'spoofed.example.com',
            },
          });
          assert.equal(spoofRes.status, 200);
          const spoofBody = JSON.parse(spoofRes.body);
          assert.equal(spoofBody.url, `http://172.18.0.5:${port}`);
        });

        await withEnv({ AIRBRIDGE_TRUST_PROXY: '1' }, async () => {
          // Proxied HTTP request sets url and clears httpsUrl
          const httpProxyRes = await sendRawHttpRequest({
            port,
            path: '/api/info',
            headers: {
              Host: `airbridge:${port}`,
              'X-Forwarded-Proto': 'http',
              'X-Forwarded-Host': 'airbridge.internal:8080',
            },
          });
          assert.equal(httpProxyRes.status, 200);
          const httpProxyBody = JSON.parse(httpProxyRes.body);
          assert.equal(httpProxyBody.url, 'http://airbridge.internal:8080');
          assert.equal(httpProxyBody.httpsUrl, undefined);
        });
      } finally {
        testServer.closeAllConnections?.();
        await new Promise((resolve) => testServer.close(resolve));
      }
    });
  });

  describe('AIRBRIDGE_TLS_SANS override', () => {
    it('adds validated IPv4 and DNS entries from AIRBRIDGE_TLS_SANS and ignores invalid entries', () => {
      withEnv(
        {
          AIRBRIDGE_TLS_SANS:
            '192.168.1.50, IP:10.0.0.12, airbridge.lan, DNS:NAS.Home.Arpa., 999.1.1.1, URI:https://evil.com, bad host name',
        },
        () => {
          const sanList = buildCertSanList(['172.18.0.5'], 'airbridge');
          assert.ok(sanList.includes('IP:172.18.0.5'));
          assert.ok(sanList.includes('IP:192.168.1.50'));
          assert.ok(sanList.includes('IP:10.0.0.12'));
          assert.ok(sanList.includes('DNS:airbridge.lan'));
          assert.ok(sanList.includes('DNS:nas.home.arpa'));
          assert.ok(!sanList.includes('IP:999.1.1.1'));
          assert.ok(!sanList.includes('DNS:999.1.1.1'));
          assert.ok(!sanList.includes('URI:https://evil.com'));
          assert.ok(!sanList.includes('DNS:evil.com'));
          assert.ok(!sanList.includes('DNS:bad host name'));
          assert.ok(
            sanList.every(
              (entry) => entry.startsWith('IP:') || entry.startsWith('DNS:'),
            ),
          );

          const tempSslDir = fs.mkdtempSync(
            path.join(TEST_ROOT_DIR, 'ssl-sans-'),
          );
          const creds = ensureSelfSignedCert(['172.18.0.5'], {
            sslDir: tempSslDir,
            hostname: 'airbridge',
          });
          assert.ok(creds && creds.cert);
          const x509 = new crypto.X509Certificate(creds.cert);
          const san = x509.subjectAltName || '';
          assert.ok(
            san.includes('IP Address:192.168.1.50'),
            `Expected IP:192.168.1.50 in SAN: ${san}`,
          );
          assert.ok(
            san.includes('DNS:airbridge.lan'),
            `Expected DNS:airbridge.lan in SAN: ${san}`,
          );
        },
      );
    });
  });
});
