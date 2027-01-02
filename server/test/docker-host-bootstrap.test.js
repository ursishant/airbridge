const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const express = require('express');
const {
  BOOT_HOST_SECRET,
  isHostAddress,
  isHostRequest,
  validateHostBootstrapTokenFormat,
  configureHostBootstrap,
  getHostBootstrapStatus,
  getStartupBootstrapTokenForLogs,
  verifyAndConsumeHostBootstrapToken,
  getSecurityEvents,
  clearSecurityEvents,
} = require('../middleware/auth');
const { createInfoRouter } = require('../routes/info');

function startTestServer(routerOptions = {}) {
  const app = express();
  app.use(express.json());
  app.use(
    '/api',
    createInfoRouter({
      getNetworkIps: () => ({ primaryIp: '172.17.0.2', allIps: [] }),
      PORT: 5050,
      getSanitizedHostname: () => 'airbridge-docker',
      isWindows: false,
      isMac: false,
      isLinux: true,
      getSanitizedDownloadsDir: () => '/data/uploads',
      getUniqueDevices: () => [],
      getWsClientCount: () => 0,
      maxWsClients: 100,
      stateStore: {
        getState: () => ({
          officeSecurity: {
            enabled: true,
            pin: '654321',
            requireApproval: false,
          },
          approvedDevices: [],
          pendingApprovalRequests: [],
        }),
      },
      ...routerOptions,
    }),
  );

  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, port: addr.port });
    });
  });
}

function sendJsonRequest(port, method, reqPath, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === null ? null : JSON.stringify(body);
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method,
        headers: {
          Host: `localhost:${port}`,
          ...(payload
            ? {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(payload),
              }
            : {}),
          ...headers,
        },
      },
      (res) => {
        let raw = '';
        res.on('data', (chunk) => {
          raw += chunk;
        });
        res.on('end', () => {
          let json = null;
          try {
            json = JSON.parse(raw);
          } catch {}
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: raw,
            json,
          });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe('Docker Gateway Trust Removal & Operator Host Bootstrap Token', () => {
  afterEach(() => {
    configureHostBootstrap({ envToken: '' });
    clearSecurityEvents();
  });

  describe('isHostAddress', () => {
    it('does not trust Docker bridge gateway IPs even when container subnet is present', () => {
      const origIfaces = os.networkInterfaces;
      const origAccessSync = fs.accessSync;
      try {
        os.networkInterfaces = () => ({
          lo: [
            {
              address: '127.0.0.1',
              netmask: '255.0.0.0',
              family: 'IPv4',
              internal: true,
            },
          ],
          eth0: [
            {
              address: '172.17.0.2',
              netmask: '255.255.0.0',
              family: 'IPv4',
              internal: false,
            },
          ],
        });
        fs.accessSync = (targetPath, ...rest) => {
          if (targetPath === '/.dockerenv') return undefined;
          return origAccessSync.call(fs, targetPath, ...rest);
        };

        assert.equal(isHostAddress('172.17.0.1'), false);
        assert.equal(isHostAddress('::ffff:172.17.0.1'), false);
        assert.equal(
          isHostRequest({
            socket: { remoteAddress: '::ffff:172.17.0.1' },
            headers: { host: 'localhost:5050' },
          }),
          false,
        );
        assert.equal(isHostAddress('127.0.0.1'), true);
      } finally {
        os.networkInterfaces = origIfaces;
        fs.accessSync = origAccessSync;
      }
    });
  });

  describe('validateHostBootstrapTokenFormat & configureHostBootstrap', () => {
    it('accepts >= 32-byte hex and base64url tokens', () => {
      const hex32 = crypto.randomBytes(32).toString('hex');
      const hex48 = crypto.randomBytes(48).toString('hex');
      const b64u32 = crypto.randomBytes(32).toString('base64url');
      const b64u48 = crypto.randomBytes(48).toString('base64url');

      assert.equal(validateHostBootstrapTokenFormat(hex32).ok, true);
      assert.equal(validateHostBootstrapTokenFormat(hex48).ok, true);
      assert.equal(validateHostBootstrapTokenFormat(b64u32).ok, true);
      assert.equal(validateHostBootstrapTokenFormat(b64u48).ok, true);
    });

    it('rejects low-entropy, malformed, or short tokens', () => {
      const shortHex = crypto.randomBytes(16).toString('hex');
      const mediumHex = crypto.randomBytes(24).toString('hex'); // 48 pure-hex chars < 64
      const shortB64u = crypto.randomBytes(24).toString('base64url');

      assert.equal(validateHostBootstrapTokenFormat('').ok, false);
      assert.equal(validateHostBootstrapTokenFormat(shortHex).ok, false);
      assert.equal(validateHostBootstrapTokenFormat(mediumHex).ok, false);
      assert.equal(validateHostBootstrapTokenFormat(shortB64u).ok, false);
      assert.equal(
        validateHostBootstrapTokenFormat(
          'not a valid token with spaces!'.repeat(3),
        ).ok,
        false,
      );
      assert.equal(validateHostBootstrapTokenFormat('a'.repeat(513)).ok, false);
    });

    it('fails closed and warns when AIRBRIDGE_HOST_TOKEN is weak', () => {
      const warnings = [];
      const status = configureHostBootstrap({
        envToken: 'too-short-secret',
        warn: (msg) => warnings.push(msg),
      });

      assert.equal(status.mode, 'disabled_invalid_env');
      assert.equal(status.enabled, false);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /AIRBRIDGE_HOST_TOKEN/);
      assert.equal(getStartupBootstrapTokenForLogs(), null);
      assert.equal(
        verifyAndConsumeHostBootstrapToken('too-short-secret').ok,
        false,
      );
    });

    it('never exposes AIRBRIDGE_HOST_TOKEN via getStartupBootstrapTokenForLogs', () => {
      const staticToken = crypto.randomBytes(32).toString('hex');
      const status = configureHostBootstrap({ envToken: staticToken });

      assert.equal(status.mode, 'configured');
      assert.equal(status.enabled, true);
      assert.equal(getStartupBootstrapTokenForLogs(), null);
      assert.equal(verifyAndConsumeHostBootstrapToken(staticToken).ok, true);
      // Configured static operator token remains reusable across sessions
      assert.equal(verifyAndConsumeHostBootstrapToken(staticToken).ok, true);
    });
  });

  describe('POST /api/host/claim', () => {
    it('claims host cookie with single-use startup token, rejects replay, and records audit logs', async () => {
      const startupToken = crypto.randomBytes(32).toString('hex');
      configureHostBootstrap({ envToken: '', bootstrapToken: startupToken });
      assert.equal(getStartupBootstrapTokenForLogs(), startupToken);

      const { server, port } = await startTestServer({
        hostClaimRateLimitMax: 10,
      });
      try {
        const claimRes = await sendJsonRequest(
          port,
          'POST',
          '/api/host/claim',
          {
            token: startupToken,
          },
        );
        assert.equal(claimRes.status, 200);
        assert.deepEqual(claimRes.json, { success: true, isHost: true });

        const setCookies = claimRes.headers['set-cookie'] || [];
        const hostCookie = setCookies.find((c) =>
          c.startsWith('airbridge_host='),
        );
        assert.ok(hostCookie, 'airbridge_host cookie must be set');
        assert.match(hostCookie, /HttpOnly/i);
        assert.match(hostCookie, /SameSite=Strict/i);
        assert.ok(
          hostCookie.includes(`airbridge_host=${BOOT_HOST_SECRET}`),
          'airbridge_host cookie must contain BOOT_HOST_SECRET',
        );

        // Single-use token is now invalidated and removed from log accessor
        assert.equal(getStartupBootstrapTokenForLogs(), null);
        assert.equal(getHostBootstrapStatus().singleUseConsumed, true);

        // Replay must fail closed with HTTP 403
        const replayRes = await sendJsonRequest(
          port,
          'POST',
          '/api/host/claim',
          {
            token: startupToken,
          },
        );
        assert.equal(replayRes.status, 403);
        assert.equal(replayRes.headers['set-cookie'], undefined);

        // Audit events recorded without leaking any secret
        const events = getSecurityEvents(10);
        assert.ok(events.some((e) => e.type === 'host_claim_succeeded'));
        assert.ok(events.some((e) => e.type === 'host_claim_failed'));
        for (const ev of events) {
          assert.equal(ev.detail.includes(startupToken), false);
          assert.equal(ev.detail.includes(BOOT_HOST_SECRET), false);
        }
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    });

    it('enforces strict rate limiting and records host_claim_rate_limited', async () => {
      const staticToken = crypto.randomBytes(32).toString('base64url');
      configureHostBootstrap({ envToken: staticToken });

      const { server, port } = await startTestServer({
        hostClaimRateLimitMax: 2,
        hostClaimRateLimitWindowMs: 60 * 1000,
      });
      try {
        const res1 = await sendJsonRequest(port, 'POST', '/api/host/claim', {
          token: 'wrong-token-1',
        });
        const res2 = await sendJsonRequest(port, 'POST', '/api/host/claim', {
          token: 'wrong-token-2',
        });
        const res3 = await sendJsonRequest(port, 'POST', '/api/host/claim', {
          token: staticToken,
        });

        assert.equal(res1.status, 403);
        assert.equal(res2.status, 403);
        assert.equal(res3.status, 429);

        const events = getSecurityEvents(10);
        assert.ok(events.some((e) => e.type === 'host_claim_rate_limited'));
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    });

    it('keeps isHostRequest(req, true) strictly bound to BOOT_HOST_SECRET', () => {
      const staticToken = crypto.randomBytes(32).toString('hex');
      configureHostBootstrap({ envToken: staticToken });

      assert.equal(
        isHostRequest(
          {
            socket: { remoteAddress: '172.17.0.1' },
            headers: { 'x-airbridge-host-token': staticToken },
          },
          true,
        ),
        false,
      );
      assert.equal(
        isHostRequest(
          {
            socket: { remoteAddress: '172.17.0.1' },
            headers: { cookie: `airbridge_host=${BOOT_HOST_SECRET}` },
          },
          true,
        ),
        true,
      );
    });
  });

  describe('End-to-end Docker bridge runtime simulation', () => {
    it('blocks unauthenticated 172.17.0.1 gateway requests and allows operator claim flow', () => {
      const tmpRoot = fs.mkdtempSync(
        path.join(os.tmpdir(), 'airbridge-docker-bridge-test-'),
      );
      const dataDir = path.join(tmpRoot, 'config');
      const uploadsDir = path.join(tmpRoot, 'uploads');
      const sslDir = path.join(tmpRoot, 'ssl');
      const hostToken = crypto.randomBytes(32).toString('base64url');
      const serverIndexPath = path.join(__dirname, '..', 'index.js');

      const script = `
        const assert = require('node:assert/strict');
        const fs = require('fs');
        const http = require('http');
        const net = require('net');
        const os = require('os');

        const origAccessSync = fs.accessSync;
        fs.accessSync = function patchedAccessSync(p, ...args) {
          if (p === '/.dockerenv') return undefined;
          return origAccessSync.call(fs, p, ...args);
        };

        const origIfaces = os.networkInterfaces;
        os.networkInterfaces = function patchedIfaces() {
          return {
            lo: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', internal: true }],
            eth0: [{ address: '172.17.0.2', netmask: '255.255.0.0', family: 'IPv4', internal: false }],
          };
        };

        const { app } = require(${JSON.stringify(serverIndexPath)});

        // Simulate Docker bridge peer arriving from gateway ::ffff:172.17.0.1
        const server = http.createServer((req, res) => {
          Object.defineProperty(req.socket, 'remoteAddress', {
            value: '::ffff:172.17.0.1',
            configurable: true,
          });
          return app(req, res);
        });

        function request(port, method, reqPath, body = null, headers = {}) {
          return new Promise((resolve, reject) => {
            const payload = body === null ? null : JSON.stringify(body);
            const req = http.request(
              {
                hostname: '127.0.0.1',
                port,
                path: reqPath,
                method,
                headers: {
                  Host: 'localhost:' + port,
                  ...(payload
                    ? {
                        'Content-Type': 'application/json',
                        'Content-Length': Buffer.byteLength(payload),
                      }
                    : {}),
                  ...headers,
                },
              },
              (res) => {
                let raw = '';
                res.on('data', (c) => { raw += c; });
                res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: raw }));
              },
            );
            req.on('error', reject);
            if (payload) req.write(payload);
            req.end();
          });
        }

        server.listen(0, '127.0.0.1', async () => {
          const { port } = server.address();
          try {
            // 1. Unauthenticated Docker bridge gateway request with Host: localhost:<port>
            const infoRes = await request(port, 'GET', '/api/info');
            assert.equal(infoRes.status, 200);
            const info = JSON.parse(infoRes.body);
            assert.equal(info.isHost, false);
            assert.equal(info.hostToken, undefined);
            assert.equal(info.officeSecurity.pin, undefined);
            const infoCookies = infoRes.headers['set-cookie'] || [];
            assert.equal(infoCookies.some((c) => c.startsWith('airbridge_host=')), false);

            const filesRes = await request(port, 'GET', '/api/files');
            assert.equal(filesRes.status, 401);

            const netSettingsUnauthed = await request(port, 'GET', '/api/network-settings');
            assert.equal(netSettingsUnauthed.status, 403);

            // 2. Operator claims host cookie via POST /api/host/claim with AIRBRIDGE_HOST_TOKEN
            const claimRes = await request(port, 'POST', '/api/host/claim', {
              token: process.env.AIRBRIDGE_HOST_TOKEN,
            });
            assert.equal(claimRes.status, 200);
            const claimCookies = claimRes.headers['set-cookie'] || [];
            const hostCookie = claimCookies.find((c) => c.startsWith('airbridge_host='));
            assert.ok(hostCookie);
            assert.match(hostCookie, /HttpOnly/i);
            assert.match(hostCookie, /SameSite=Strict/i);
            const cookiePair = hostCookie.split(';')[0];

            // 3. Claimed operator can access host-only endpoints and host info
            const netSettingsAuthed = await request(port, 'GET', '/api/network-settings', null, {
              Cookie: cookiePair,
            });
            assert.equal(netSettingsAuthed.status, 200);

            const infoAuthedRes = await request(port, 'GET', '/api/info', null, {
              Cookie: cookiePair,
            });
            assert.equal(infoAuthedRes.status, 200);
            const infoAuthed = JSON.parse(infoAuthedRes.body);
            assert.equal(infoAuthed.isHost, true);
            assert.ok(typeof infoAuthed.officeSecurity.pin === 'string' && infoAuthed.officeSecurity.pin.length === 6);

            server.close(() => process.exit(0));
          } catch (err) {
            console.error(err);
            server.close(() => process.exit(1));
          }
        });
      `;

      const childEnv = {
        ...process.env,
        AIRBRIDGE_DATA_DIR: dataDir,
        AIRBRIDGE_UPLOADS_DIR: uploadsDir,
        AIRBRIDGE_SSL_DIR: sslDir,
        AIRBRIDGE_HOST_TOKEN: hostToken,
        DISABLE_HTTPS: '1',
        AUTO_OPEN: 'false',
      };
      delete childEnv.NODE_TEST_CONTEXT;
      delete childEnv.NODE_ENV;

      try {
        execFileSync(process.execPath, ['-e', script], {
          env: childEnv,
          stdio: 'pipe',
          timeout: 15000,
        });
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    });
  });
});
