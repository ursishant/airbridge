const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const os = require('node:os');
const WebSocket = require('ws');

process.env.DISABLE_HTTPS = '1';
process.env.AUTO_OPEN = 'false';

const { server } = require('../index');
const {
  BOOT_HOST_SECRET,
  isAllowedRequestHost,
  configureOriginSettings,
  setAllowedOriginPorts,
} = require('../middleware/auth');

function rawHttpRequest({ port, method = 'GET', reqPath, headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method,
        path: reqPath,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {}
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text,
            json,
          });
        });
      },
    );
    req.on('error', reject);
    if (body !== undefined) {
      req.write(typeof body === 'string' ? body : JSON.stringify(body));
    }
    req.end();
  });
}

describe('Host header allowlist and host token bootstrap hardening', () => {
  let port;
  let originalEnv;

  before(async () => {
    originalEnv = {
      AIRBRIDGE_PUBLIC_URL: process.env.AIRBRIDGE_PUBLIC_URL,
      AIRBRIDGE_ALLOWED_ORIGINS: process.env.AIRBRIDGE_ALLOWED_ORIGINS,
    };
    if (!server.listening) {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    }
    port = server.address().port;
    setAllowedOriginPorts({ httpPort: port, httpsPort: null });
    configureOriginSettings({
      publicUrl: '',
      allowedOrigins: '',
      warn: () => {},
    });
  });

  after(() => {
    configureOriginSettings({
      publicUrl: originalEnv.AIRBRIDGE_PUBLIC_URL || '',
      allowedOrigins: originalEnv.AIRBRIDGE_ALLOWED_ORIGINS || '',
      warn: () => {},
    });
    if (server.listening) {
      server.close();
    }
  });

  describe('isAllowedRequestHost unit checks', () => {
    it('allows loopback, IPv6 loopback, and local OS hostnames on active port', () => {
      const ports = { httpPort: 5050, httpsPort: 5443 };
      assert.equal(
        isAllowedRequestHost({ headers: { host: '127.0.0.1:5050' } }, ports),
        true,
      );
      assert.equal(
        isAllowedRequestHost({ headers: { host: 'localhost:5050' } }, ports),
        true,
      );
      assert.equal(
        isAllowedRequestHost({ headers: { host: '[::1]:5050' } }, ports),
        true,
      );
      const osHost = os.hostname().toLowerCase();
      assert.equal(
        isAllowedRequestHost({ headers: { host: `${osHost}:5050` } }, ports),
        true,
      );
      assert.equal(
        isAllowedRequestHost(
          {
            headers: { host: 'localhost:5443' },
            socket: { encrypted: true },
          },
          ports,
        ),
        true,
      );
    });

    it('rejects DNS-rebinding domains, mismatched ports, and malformed/missing Host headers', () => {
      const ports = { httpPort: 5050, httpsPort: 5443 };
      assert.equal(
        isAllowedRequestHost(
          { headers: { host: 'rebind.example:5050' } },
          ports,
        ),
        false,
      );
      assert.equal(
        isAllowedRequestHost({ headers: { host: 'evil.com:5050' } }, ports),
        false,
      );
      assert.equal(
        isAllowedRequestHost({ headers: { host: '127.0.0.1:9999' } }, ports),
        false,
      );
      assert.equal(
        isAllowedRequestHost({ headers: { host: 'localhost' } }, ports),
        false,
      );
      assert.equal(isAllowedRequestHost({ headers: {} }, ports), false);
      assert.equal(
        isAllowedRequestHost({ headers: { host: '   ' } }, ports),
        false,
      );
      assert.equal(
        isAllowedRequestHost(
          { headers: { host: '127.0.0.1:5050/evil' } },
          ports,
        ),
        false,
      );
      assert.equal(
        isAllowedRequestHost(
          { headers: { host: 'user@127.0.0.1:5050' } },
          ports,
        ),
        false,
      );
    });

    it('allows configured public URL / reverse-proxy hosts with exact or default port', () => {
      const ports = { httpPort: 5050, httpsPort: null };
      configureOriginSettings({
        publicUrl: 'https://airbridge.example.com',
        allowedOrigins: 'http://192.168.1.50:5050',
        warn: () => {},
      });
      try {
        assert.equal(
          isAllowedRequestHost(
            { headers: { host: 'airbridge.example.com' } },
            ports,
          ),
          true,
        );
        assert.equal(
          isAllowedRequestHost(
            { headers: { host: 'airbridge.example.com:443' } },
            ports,
          ),
          true,
        );
        assert.equal(
          isAllowedRequestHost(
            { headers: { host: 'airbridge.example.com:9999' } },
            ports,
          ),
          false,
        );
        assert.equal(
          isAllowedRequestHost(
            { headers: { host: '192.168.1.50:5050' } },
            ports,
          ),
          true,
        );
        assert.equal(
          isAllowedRequestHost(
            { headers: { host: 'rebind.example:5050' } },
            ports,
          ),
          false,
        );
      } finally {
        configureOriginSettings({
          publicUrl: '',
          allowedOrigins: '',
          warn: () => {},
        });
      }
    });
  });

  describe('HTTP /api/* and WebSocket Host allowlist enforcement', () => {
    it('blocks DNS-rebound GET /api/info and host-only routes with HTTP 403', async () => {
      const reboundInfo = await rawHttpRequest({
        port,
        reqPath: '/api/info',
        headers: {
          Host: `rebind.example:${port}`,
          'Sec-Fetch-Site': 'same-origin',
        },
      });
      assert.equal(reboundInfo.status, 403);
      assert.equal(reboundInfo.json?.hostToken, undefined);

      const reboundAudit = await rawHttpRequest({
        port,
        reqPath: '/api/office/security-audit',
        headers: {
          Host: `rebind.example:${port}`,
          'Sec-Fetch-Site': 'same-origin',
        },
      });
      assert.equal(reboundAudit.status, 403);
    });

    it('omits hostToken from legitimate GET /api/info responses', async () => {
      const infoRes = await rawHttpRequest({
        port,
        reqPath: '/api/info',
        headers: {
          Host: `127.0.0.1:${port}`,
          Origin: `http://127.0.0.1:${port}`,
        },
      });
      assert.equal(infoRes.status, 200);
      assert.equal(infoRes.json?.isHost, true);
      assert.equal(infoRes.json?.hostToken, undefined);
      assert.equal('hostToken' in (infoRes.json || {}), false);
    });

    it('rejects WebSocket upgrades with an untrusted Host header', async () => {
      const status = await new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?id=rebind_ws`, {
          headers: {
            Host: `rebind.example:${port}`,
            Origin: `http://127.0.0.1:${port}`,
          },
        });
        ws.on('unexpected-response', (_req, res) => {
          res.resume();
          resolve(res.statusCode);
        });
        ws.on('open', () => {
          ws.close();
          reject(new Error('Expected WS upgrade with untrusted Host to fail'));
        });
        ws.on('error', () => {});
      });
      assert.equal(status, 403);
    });
  });

  describe('POST /api/host/bootstrap-token', () => {
    it('rejects missing Origin, untrusted Origin, untrusted Host, and simulated peer with HTTP 403', async () => {
      const noOrigin = await rawHttpRequest({
        port,
        method: 'POST',
        reqPath: '/api/host/bootstrap-token',
        headers: {
          Host: `127.0.0.1:${port}`,
          'Content-Type': 'application/json',
        },
        body: '{}',
      });
      assert.equal(noOrigin.status, 403);
      assert.equal(noOrigin.json?.hostToken, undefined);

      const badOrigin = await rawHttpRequest({
        port,
        method: 'POST',
        reqPath: '/api/host/bootstrap-token',
        headers: {
          Host: `127.0.0.1:${port}`,
          Origin: `http://rebind.example:${port}`,
          'Content-Type': 'application/json',
        },
        body: '{}',
      });
      assert.equal(badOrigin.status, 403);
      assert.equal(badOrigin.json?.hostToken, undefined);

      const badHost = await rawHttpRequest({
        port,
        method: 'POST',
        reqPath: '/api/host/bootstrap-token',
        headers: {
          Host: `rebind.example:${port}`,
          Origin: `http://127.0.0.1:${port}`,
          'Content-Type': 'application/json',
        },
        body: '{}',
      });
      assert.equal(badHost.status, 403);
      assert.equal(badHost.json?.hostToken, undefined);

      const simulatedPeer = await rawHttpRequest({
        port,
        method: 'POST',
        reqPath: '/api/host/bootstrap-token',
        headers: {
          Host: `127.0.0.1:${port}`,
          Origin: `http://127.0.0.1:${port}`,
          'X-AirBridge-Simulated-Peer': '1',
          'Content-Type': 'application/json',
        },
        body: '{}',
      });
      assert.equal(simulatedPeer.status, 403);
      assert.equal(simulatedPeer.json?.hostToken, undefined);
    });

    it('returns BOOT_HOST_SECRET with no-store headers for verified host POST with allowlisted Origin', async () => {
      const okRes = await rawHttpRequest({
        port,
        method: 'POST',
        reqPath: '/api/host/bootstrap-token',
        headers: {
          Host: `127.0.0.1:${port}`,
          Origin: `http://127.0.0.1:${port}`,
          'Content-Type': 'application/json',
        },
        body: '{}',
      });
      assert.equal(okRes.status, 200);
      assert.equal(okRes.json?.hostToken, BOOT_HOST_SECRET);
      assert.match(
        String(okRes.headers['cache-control'] || ''),
        /no-store/i,
        'Expected Cache-Control: no-store on bootstrap-token response',
      );
      assert.equal(okRes.headers.pragma, 'no-cache');

      // Confirm obtained token unlocks host-only security-audit endpoint
      const auditRes = await rawHttpRequest({
        port,
        reqPath: '/api/office/security-audit',
        headers: {
          Host: `127.0.0.1:${port}`,
          'X-AirBridge-Host-Token': okRes.json.hostToken,
        },
      });
      assert.equal(auditRes.status, 200);
    });
  });
});
