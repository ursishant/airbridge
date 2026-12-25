'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const { parseArgs, getHelpText } = require('../lib/args');
const {
  normalizeSha256Fingerprint,
  loadCaCertPem,
  isTlsCertificateError,
  createTlsClient,
} = require('../lib/tlsClient');
const { probeAirBridge } = require('../lib/serverControl');
const { fetchPeers, resolveWebSocketCtor } = require('../lib/wsPeers');
const { runCli } = require('../airbridge');

const WebSocketServer = require('../../server/node_modules/ws').WebSocketServer;

function createCaptureIo(extra = {}) {
  let out = '';
  let err = '';
  return {
    stdout: {
      isTTY: false,
      write: (chunk) => {
        out += String(chunk);
      },
    },
    stderr: {
      isTTY: false,
      write: (chunk) => {
        err += String(chunk);
      },
    },
    stdin: {
      isTTY: true,
    },
    getOut: () => out,
    getErr: () => err,
    ...extra,
  };
}

function generateSelfSignedCert(dir, san = 'IP:127.0.0.1,DNS:localhost') {
  const keyPath = path.join(dir, 'key.pem');
  const certPath = path.join(dir, 'cert.pem');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-keyout',
      keyPath,
      '-out',
      certPath,
      '-days',
      '1',
      '-nodes',
      '-subj',
      '/CN=AirBridge Test',
      '-addext',
      `subjectAltName=${san}`,
    ],
    { stdio: 'ignore' },
  );
  const keyPem = fs.readFileSync(keyPath, 'utf8');
  const certPem = fs.readFileSync(certPath, 'utf8');
  const x509 = new crypto.X509Certificate(certPem);
  return {
    keyPath,
    certPath,
    keyPem,
    certPem,
    fingerprint256: x509.fingerprint256,
  };
}

function createMockHttpsAirBridgeServer(certBundle) {
  const storedFiles = new Map();
  const clipboardItems = [];
  let requestCount = 0;

  const server = https.createServer(
    {
      key: certBundle.keyPem,
      cert: certBundle.certPem,
    },
    (req, res) => {
      requestCount += 1;
      const urlObj = new URL(req.url, 'https://127.0.0.1');

      if (req.method === 'GET' && urlObj.pathname === '/api/info') {
        const port = server.address().port;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            hostname: 'tls-test-host',
            primaryIp: '127.0.0.1',
            allIps: ['127.0.0.1'],
            platform: process.platform === 'win32' ? 'win32' : 'linux',
            port,
            httpsPort: port,
            url: `http://127.0.0.1:${port}`,
            httpsUrl: `https://127.0.0.1:${port}`,
            tlsFingerprint: certBundle.fingerprint256,
            officeSecurity: { enabled: false },
            roomSettings: { roomName: 'TLS Test Room' },
          }),
        );
        return;
      }

      if (req.method === 'GET' && urlObj.pathname === '/api/update/status') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'up_to_date',
            currentVersion: '1.1.0',
          }),
        );
        return;
      }

      if (req.method === 'GET' && urlObj.pathname === '/api/tls-cert') {
        res.writeHead(200, {
          'Content-Type': 'application/x-pem-file; charset=utf-8',
          'X-Certificate-SHA256': certBundle.fingerprint256,
        });
        res.end(certBundle.certPem);
        return;
      }

      if (req.method === 'GET' && urlObj.pathname === '/api/files') {
        const files = [];
        for (const [name, buf] of storedFiles.entries()) {
          files.push({
            name,
            size: buf.length,
            isDirectory: false,
            mtime: new Date().toISOString(),
          });
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ files }));
        return;
      }

      if (req.method === 'POST' && urlObj.pathname === '/api/upload') {
        const chunks = [];
        req.on('data', (chunk) => chunks.push(chunk));
        req.on('end', () => {
          const raw = Buffer.concat(chunks);
          const text = raw.toString('latin1');
          const filenameMatch = text.match(/filename="([^"]+)"/);
          const filename = filenameMatch ? filenameMatch[1] : 'uploaded.txt';
          const filePartIdx = filenameMatch
            ? raw.indexOf(Buffer.from(filenameMatch[0], 'latin1'))
            : 0;
          const headerEnd = raw.indexOf(
            Buffer.from('\r\n\r\n'),
            Math.max(0, filePartIdx),
          );
          const boundaryMatch = String(req.headers['content-type'] || '').match(
            /boundary=([^\s;]+)/i,
          );
          let fileContent = Buffer.from('');
          if (headerEnd !== -1 && boundaryMatch) {
            const closing = Buffer.from(`\r\n--${boundaryMatch[1]}`);
            const contentStart = headerEnd + 4;
            const contentEnd = raw.indexOf(closing, contentStart);
            if (contentEnd !== -1) {
              fileContent = raw.subarray(contentStart, contentEnd);
            }
          }
          storedFiles.set(filename, Buffer.from(fileContent));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              files: [
                {
                  name: filename,
                  relativePath: filename,
                  size: fileContent.length,
                },
              ],
            }),
          );
        });
        return;
      }

      if (req.method === 'GET' && urlObj.pathname.startsWith('/api/files/')) {
        const name = decodeURIComponent(
          urlObj.pathname.slice('/api/files/'.length),
        );
        const buf = storedFiles.get(name);
        if (!buf) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'File not found' }));
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(buf.length),
        });
        res.end(buf);
        return;
      }

      if (req.method === 'POST' && urlObj.pathname === '/api/clipboard') {
        const chunks = [];
        req.on('data', (chunk) => chunks.push(chunk));
        req.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          const item = {
            id: `clip_${clipboardItems.length + 1}`,
            kind: 'text',
            text: body.text,
            from: body.from || 'CLI',
            timestamp: Date.now(),
          };
          clipboardItems.unshift(item);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, item }));
        });
        return;
      }

      if (req.method === 'GET' && urlObj.pathname === '/api/clipboard') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ items: clipboardItems }));
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found' }));
    },
  );

  const wss = new WebSocketServer({ server, path: '/ws' });
  wss.on('connection', (ws) => {
    ws.send(
      JSON.stringify({
        type: 'init',
        clientId: 'cli_self_1',
        devices: [
          {
            id: 'cli_self_1',
            name: 'AirBridge CLI',
            os: 'Linux',
            ip: '127.0.0.1',
          },
          {
            id: 'peer_phone_1',
            name: 'Pixel 9',
            os: 'Android',
            ip: '192.168.1.42',
          },
        ],
      }),
    );
  });

  return {
    server,
    wss,
    storedFiles,
    clipboardItems,
    getRequestCount: () => requestCount,
    resetRequestCount: () => {
      requestCount = 0;
    },
  };
}

describe('CLI TLS option parsing and validation', () => {
  const sampleHex =
    'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
  const sampleColon =
    'A1:B2:C3:D4:E5:F6:07:18:29:3A:4B:5C:6D:7E:8F:90:A1:B2:C3:D4:E5:F6:07:18:29:3A:4B:5C:6D:7E:8F:90';

  it('parses --ca-cert, --fingerprint, and --insecure in both space and equals syntax', () => {
    const p1 = parseArgs(
      [
        'status',
        '--ca-cert',
        './cert.pem',
        '--fingerprint',
        sampleHex,
        '--insecure',
      ],
      {},
    );
    assert.equal(p1.caCert, './cert.pem');
    assert.equal(p1.fingerprint, sampleColon);
    assert.equal(p1.insecure, true);

    const p2 = parseArgs(
      [
        'ls',
        '--ca-cert=/tmp/my.pem',
        `--fingerprint=sha256:${sampleColon.toLowerCase()}`,
      ],
      {},
    );
    assert.equal(p2.caCert, '/tmp/my.pem');
    assert.equal(p2.fingerprint, sampleColon);
    assert.equal(p2.insecure, false);
  });

  it('uses AIRBRIDGE_CA_CERT and AIRBRIDGE_TLS_FINGERPRINT env fallbacks and lets CLI flags override them', () => {
    const fromEnv = parseArgs(['status'], {
      AIRBRIDGE_CA_CERT: '/env/cert.pem',
      AIRBRIDGE_TLS_FINGERPRINT: sampleHex,
    });
    assert.equal(fromEnv.caCert, '/env/cert.pem');
    assert.equal(fromEnv.fingerprint, sampleColon);

    const otherHex = '00'.repeat(32);
    const otherColon = Array(32).fill('00').join(':');
    const overridden = parseArgs(
      ['status', '--ca-cert', '/cli/cert.pem', '--fingerprint', otherHex],
      {
        AIRBRIDGE_CA_CERT: '/env/cert.pem',
        AIRBRIDGE_TLS_FINGERPRINT: sampleHex,
      },
    );
    assert.equal(overridden.caCert, '/cli/cert.pem');
    assert.equal(overridden.fingerprint, otherColon);
  });

  it('rejects missing or malformed --fingerprint and AIRBRIDGE_TLS_FINGERPRINT values', () => {
    assert.throws(
      () => parseArgs(['status', '--fingerprint'], {}),
      /Missing value for --fingerprint/,
    );
    assert.throws(
      () => parseArgs(['status', '--fingerprint', 'not-a-sha256'], {}),
      /Invalid SHA-256 fingerprint for --fingerprint/,
    );
    assert.throws(
      () => parseArgs(['status', '--fingerprint=AA:BB:CC'], {}),
      /Invalid SHA-256 fingerprint for --fingerprint/,
    );
    assert.throws(
      () => parseArgs(['status'], { AIRBRIDGE_TLS_FINGERPRINT: 'zzzz' }),
      /Invalid SHA-256 fingerprint for AIRBRIDGE_TLS_FINGERPRINT/,
    );
    assert.throws(
      () => parseArgs(['status', '--ca-cert'], {}),
      /Missing value for --ca-cert/,
    );
    assert.throws(
      () => parseArgs(['status', '--ca-cert='], {}),
      /Missing value for --ca-cert/,
    );
  });

  it('documents TLS flags and environment variables in help text', () => {
    const help = getHelpText();
    assert.match(help, /--ca-cert <path>/);
    assert.match(help, /--fingerprint <sha256>/);
    assert.match(help, /--insecure/);
    assert.match(help, /AIRBRIDGE_CA_CERT/);
    assert.match(help, /AIRBRIDGE_TLS_FINGERPRINT/);
  });

  it('validates PEM files strictly and rejects missing, directory, or non-PEM paths before any network call', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-tls-pem-'));
    try {
      const notPemPath = path.join(tmpDir, 'plain.txt');
      fs.writeFileSync(notPemPath, 'hello world not a cert\n', 'utf8');

      const badPemPath = path.join(tmpDir, 'bad.pem');
      fs.writeFileSync(
        badPemPath,
        '-----BEGIN CERTIFICATE-----\nINVALIDBASE64!!!\n-----END CERTIFICATE-----\n',
        'utf8',
      );

      assert.throws(
        () => loadCaCertPem(path.join(tmpDir, 'missing.pem')),
        /file not found/,
      );
      assert.throws(
        () => loadCaCertPem(tmpDir),
        /expected a readable PEM certificate file/,
      );
      assert.throws(
        () => loadCaCertPem(notPemPath),
        /no valid X\.509 CERTIFICATE PEM block found/,
      );
      assert.throws(() => loadCaCertPem(badPemPath), /Invalid PEM certificate/);

      let probeCalled = false;
      const io = createCaptureIo({
        cwd: tmpDir,
        probeImpl: async () => {
          probeCalled = true;
          return { status: 'ready' };
        },
      });
      const exitMissing = await runCli(
        [
          'status',
          '--url',
          'https://127.0.0.1:5443',
          '--ca-cert',
          './missing.pem',
        ],
        io,
      );
      assert.equal(exitMissing, 1);
      assert.equal(probeCalled, false);
      assert.match(io.getErr(), /Cannot read --ca-cert file/);

      const ioBad = createCaptureIo({
        cwd: tmpDir,
        probeImpl: async () => {
          probeCalled = true;
          return { status: 'ready' };
        },
      });
      const exitNonPem = await runCli(
        ['ls', '--url', 'https://127.0.0.1:5443', '--ca-cert', './plain.txt'],
        ioBad,
      );
      assert.equal(exitNonPem, 1);
      assert.equal(probeCalled, false);
      assert.match(ioBad.getErr(), /Invalid PEM certificate/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('normalizes SHA-256 fingerprints and classifies TLS error codes', () => {
    assert.equal(normalizeSha256Fingerprint(sampleHex), sampleColon);
    assert.equal(
      normalizeSha256Fingerprint(`SHA256:${sampleColon.toLowerCase()}`),
      sampleColon,
    );
    assert.equal(
      isTlsCertificateError({ code: 'DEPTH_ZERO_SELF_SIGNED_CERT' }),
      true,
    );
    assert.equal(
      isTlsCertificateError({ code: 'SELF_SIGNED_CERT_IN_CHAIN' }),
      true,
    );
    assert.equal(
      isTlsCertificateError({ code: 'ERR_TLS_CERT_ALTNAME_INVALID' }),
      true,
    );
    assert.equal(
      isTlsCertificateError({ code: 'ERR_TLS_FINGERPRINT_MISMATCH' }),
      true,
    );
    assert.equal(isTlsCertificateError({ code: 'ECONNREFUSED' }), false);
  });
});

describe('wsPeers TLS routing', () => {
  it('routes wss:// with custom TLS options through ws package and forwards options', async () => {
    let capturedUrl = null;
    let capturedOptions = null;

    class FakeWs {
      constructor(url, opts) {
        capturedUrl = url;
        capturedOptions = opts;
        this.readyState = 1;
        this.handlers = new Map();
        setImmediate(() => {
          const msgHandler = this.handlers.get('message');
          if (msgHandler) {
            msgHandler(
              JSON.stringify({
                type: 'init',
                clientId: 'self_1',
                devices: [
                  { id: 'self_1', name: 'CLI', os: 'Linux' },
                  { id: 'peer_1', name: 'Phone', os: 'iOS' },
                ],
              }),
            );
          }
        });
      }
      on(evt, fn) {
        this.handlers.set(evt, fn);
      }
      off(evt) {
        this.handlers.delete(evt);
      }
      close() {
        this.readyState = 3;
      }
    }

    const tlsOptions = { rejectUnauthorized: true, ca: 'FAKE_CA' };
    const result = await fetchPeers({
      baseUrl: 'https://192.168.1.20:5443',
      WebSocketImpl: FakeWs,
      tlsOptions,
    });
    assert.equal(capturedUrl, 'wss://192.168.1.20:5443/ws?name=AirBridge+CLI');
    assert.deepEqual(capturedOptions, tlsOptions);
    assert.equal(result.peers.length, 1);
    assert.equal(result.peers[0].id, 'peer_1');

    // Plain ws:// should not pass TLS options
    capturedOptions = 'UNSET';
    await fetchPeers({
      baseUrl: 'http://192.168.1.20:5050',
      WebSocketImpl: FakeWs,
      tlsOptions,
    });
    assert.equal(capturedOptions, undefined);
  });

  it('skips global WebSocket and loads server/node_modules/ws when preferWsPackage is true', () => {
    class GlobalStub {}
    class WsPkgStub {}
    const ctor = resolveWebSocketCtor({
      preferWsPackage: true,
      globalWebSocket: GlobalStub,
      requireFn: () => WsPkgStub,
    });
    assert.equal(ctor, WsPkgStub);

    assert.throws(
      () =>
        resolveWebSocketCtor({
          preferWsPackage: true,
          globalWebSocket: GlobalStub,
          requireFn: () => {
            throw new Error('MODULE_NOT_FOUND');
          },
        }),
      /Custom TLS options.*require the "ws" package/,
    );
  });
});

describe('End-to-end self-signed HTTPS and WSS CLI workflows', () => {
  let tmpDir;
  let certBundle;
  let wrongCertBundle;
  let mockServer;
  let httpsBaseUrl;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-tls-e2e-'));
    const certDir = path.join(tmpDir, 'cert');
    const wrongDir = path.join(tmpDir, 'wrong-cert');
    fs.mkdirSync(certDir);
    fs.mkdirSync(wrongDir);

    certBundle = generateSelfSignedCert(certDir, 'IP:127.0.0.1,DNS:localhost');
    wrongCertBundle = generateSelfSignedCert(wrongDir, 'DNS:other.local');

    mockServer = createMockHttpsAirBridgeServer(certBundle);
    await new Promise((resolve) => {
      mockServer.server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = mockServer.server.address();
    httpsBaseUrl = `https://127.0.0.1:${port}`;
  });

  after(async () => {
    if (mockServer) {
      await new Promise((resolve) => mockServer.wss.close(resolve));
      await new Promise((resolve) => mockServer.server.close(resolve));
    }
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('classifies self-signed HTTPS failure as tls_error with actionable flag guidance in probeAirBridge and airbridge status', async () => {
    const probe = await probeAirBridge(httpsBaseUrl, 1500);
    assert.equal(probe.status, 'tls_error');
    assert.equal(probe.code, 'DEPTH_ZERO_SELF_SIGNED_CERT');
    assert.match(probe.hint, /--ca-cert/);
    assert.match(probe.hint, /--fingerprint/);
    assert.match(probe.hint, /--insecure/);

    const ioText = createCaptureIo({ env: {} });
    const statusCode = await runCli(['status', '--url', httpsBaseUrl], ioText);
    assert.equal(statusCode, 0);
    assert.match(ioText.getOut(), /TLS verification failed/);
    assert.match(ioText.getOut(), /DEPTH_ZERO_SELF_SIGNED_CERT/);
    assert.match(ioText.getOut(), /--ca-cert/);
    assert.match(ioText.getOut(), /--fingerprint/);
    assert.match(ioText.getOut(), /--insecure/);
    assert.doesNotMatch(ioText.getOut(), /AirBridge server: unreachable/);

    const ioJson = createCaptureIo({ env: {} });
    const jsonCode = await runCli(
      ['status', '--url', httpsBaseUrl, '--json'],
      ioJson,
    );
    assert.equal(jsonCode, 0);
    const parsedJson = JSON.parse(ioJson.getOut());
    assert.equal(parsedJson.running, false);
    assert.equal(parsedJson.status, 'tls_error');
    assert.equal(parsedJson.errorCode, 'DEPTH_ZERO_SELF_SIGNED_CERT');
    assert.match(parsedJson.hint, /--ca-cert/);
  });

  it('succeeds across status, send, ls, get, peers, clipboard, and paste with --ca-cert matching GET /api/tls-cert', async () => {
    // Download PEM via /api/tls-cert using insecure client to mirror user scenario
    const downloader = createTlsClient({ insecure: true });
    const certRes = await downloader.fetchImpl(`${httpsBaseUrl}/api/tls-cert`);
    assert.equal(certRes.ok, true);
    assert.equal(
      certRes.headers.get('x-certificate-sha256'),
      certBundle.fingerprint256,
    );
    const downloadedPemPath = path.join(tmpDir, 'airbridge-local-cert.pem');
    fs.writeFileSync(downloadedPemPath, await certRes.text(), 'utf8');

    const sampleFile = path.join(tmpDir, 'report.txt');
    fs.writeFileSync(sampleFile, 'Confidential HTTPS payload\n', 'utf8');
    const outDir = path.join(tmpDir, 'out-ca');
    fs.mkdirSync(outDir);

    // status
    const statusIo = createCaptureIo({ env: {}, disableLocalStage: true });
    assert.equal(
      await runCli(
        ['status', '--url', httpsBaseUrl, '--ca-cert', downloadedPemPath],
        statusIo,
      ),
      0,
    );
    assert.match(statusIo.getOut(), /AirBridge server: running/);
    assert.equal(statusIo.getErr(), '');

    // send
    const sendIo = createCaptureIo({ env: {}, disableLocalStage: true });
    assert.equal(
      await runCli(
        [
          'send',
          sampleFile,
          '--url',
          httpsBaseUrl,
          '--ca-cert',
          downloadedPemPath,
          '--no-progress',
        ],
        sendIo,
      ),
      0,
    );
    assert.match(sendIo.getOut(), /Uploaded 1 file/);

    // ls (using AIRBRIDGE_CA_CERT env var)
    const lsIo = createCaptureIo({
      env: { AIRBRIDGE_CA_CERT: downloadedPemPath },
    });
    assert.equal(await runCli(['ls', '--url', httpsBaseUrl], lsIo), 0);
    assert.match(lsIo.getOut(), /report\.txt/);

    // get
    const getIo = createCaptureIo({ env: {} });
    assert.equal(
      await runCli(
        [
          'get',
          'report.txt',
          '--out',
          outDir,
          '--url',
          httpsBaseUrl,
          '--ca-cert',
          downloadedPemPath,
          '--no-progress',
        ],
        getIo,
      ),
      0,
    );
    assert.equal(
      fs.readFileSync(path.join(outDir, 'report.txt'), 'utf8'),
      'Confidential HTTPS payload\n',
    );

    // peers (over wss://)
    const peersIo = createCaptureIo({ env: {} });
    assert.equal(
      await runCli(
        ['peers', '--url', httpsBaseUrl, '--ca-cert', downloadedPemPath],
        peersIo,
      ),
      0,
    );
    assert.match(peersIo.getOut(), /peer_phone_1\tPixel 9\tAndroid/);

    // clipboard push + paste
    const clipPushIo = createCaptureIo({ env: {} });
    assert.equal(
      await runCli(
        [
          'clipboard',
          'hello-https-ca',
          '--url',
          httpsBaseUrl,
          '--ca-cert',
          downloadedPemPath,
        ],
        clipPushIo,
      ),
      0,
    );
    const pasteIo = createCaptureIo({ env: {} });
    assert.equal(
      await runCli(
        ['paste', '--url', httpsBaseUrl, '--ca-cert', downloadedPemPath],
        pasteIo,
      ),
      0,
    );
    assert.equal(pasteIo.getOut(), 'hello-https-ca');
  });

  it('succeeds with matching --fingerprint / AIRBRIDGE_TLS_FINGERPRINT and fails closed on mismatch', async () => {
    const fp = certBundle.fingerprint256;
    const wrongFp = wrongCertBundle.fingerprint256;
    const sampleFile = path.join(tmpDir, 'fp-file.txt');
    fs.writeFileSync(sampleFile, 'Pinned fingerprint data\n', 'utf8');
    const outDir = path.join(tmpDir, 'out-fp');
    fs.mkdirSync(outDir);

    // Matching --fingerprint across commands
    const statusIo = createCaptureIo({ env: {} });
    assert.equal(
      await runCli(
        ['status', '--url', httpsBaseUrl, '--fingerprint', fp],
        statusIo,
      ),
      0,
    );
    assert.match(statusIo.getOut(), /AirBridge server: running/);

    const sendIo = createCaptureIo({ env: {}, disableLocalStage: true });
    assert.equal(
      await runCli(
        [
          'send',
          sampleFile,
          '--url',
          httpsBaseUrl,
          '--fingerprint',
          fp,
          '--no-progress',
        ],
        sendIo,
      ),
      0,
      `send with --fingerprint failed: ${sendIo.getErr()}`,
    );
    assert.match(sendIo.getOut(), /Uploaded 1 file/);

    const lsIo = createCaptureIo({
      env: { AIRBRIDGE_TLS_FINGERPRINT: fp },
    });
    assert.equal(await runCli(['ls', '--url', httpsBaseUrl], lsIo), 0);
    assert.match(lsIo.getOut(), /fp-file\.txt/);

    const getIo = createCaptureIo({
      env: { AIRBRIDGE_TLS_FINGERPRINT: fp },
    });
    assert.equal(
      await runCli(
        [
          'get',
          'fp-file.txt',
          '--out',
          outDir,
          '--url',
          httpsBaseUrl,
          '--no-progress',
        ],
        getIo,
      ),
      0,
    );
    assert.equal(
      fs.readFileSync(path.join(outDir, 'fp-file.txt'), 'utf8'),
      'Pinned fingerprint data\n',
    );

    const peersIo = createCaptureIo({ env: {} });
    assert.equal(
      await runCli(
        ['peers', '--url', httpsBaseUrl, '--fingerprint', fp],
        peersIo,
      ),
      0,
    );
    assert.match(peersIo.getOut(), /peer_phone_1\tPixel 9/);

    const clipIo = createCaptureIo({ env: {} });
    assert.equal(
      await runCli(
        [
          'clipboard',
          'hello-https-fp',
          '--url',
          httpsBaseUrl,
          '--fingerprint',
          fp,
        ],
        clipIo,
      ),
      0,
    );
    const pasteIo = createCaptureIo({ env: { AIRBRIDGE_TLS_FINGERPRINT: fp } });
    assert.equal(await runCli(['paste', '--url', httpsBaseUrl], pasteIo), 0);
    assert.equal(pasteIo.getOut(), 'hello-https-fp');

    // Mismatched fingerprint MUST fail closed before sending HTTP payload
    mockServer.resetRequestCount();
    const mismatchIo = createCaptureIo({ env: {} });
    const mismatchCode = await runCli(
      [
        'clipboard',
        'secret-should-not-send',
        '--url',
        httpsBaseUrl,
        '--fingerprint',
        wrongFp,
      ],
      mismatchIo,
    );
    assert.equal(mismatchCode, 1);
    assert.match(mismatchIo.getErr(), /fingerprint mismatch/i);
    assert.equal(mockServer.getRequestCount(), 0);
  });

  it('warns on stderr with --insecure, works over HTTPS and WSS, and never mutates NODE_TLS_REJECT_UNAUTHORIZED', async () => {
    const prevEnvVal = process.env.NODE_TLS_REJECT_UNAUTHORIZED;

    const statusIo = createCaptureIo({ env: {} });
    assert.equal(
      await runCli(['status', '--url', httpsBaseUrl, '--insecure'], statusIo),
      0,
    );
    assert.match(statusIo.getOut(), /AirBridge server: running/);
    assert.match(
      statusIo.getErr(),
      /Warning: TLS certificate verification is disabled/,
    );

    const peersIo = createCaptureIo({ env: {} });
    assert.equal(
      await runCli(['peers', '--url', httpsBaseUrl, '--insecure'], peersIo),
      0,
    );
    assert.match(peersIo.getOut(), /peer_phone_1\tPixel 9/);
    assert.match(
      peersIo.getErr(),
      /Warning: TLS certificate verification is disabled/,
    );

    assert.equal(process.env.NODE_TLS_REJECT_UNAUTHORIZED, prevEnvVal);
  });
});

describe('createTlsFetch streaming FormData and Blob bodies', () => {
  let tmpDir;
  let certBundle;
  let server;
  let httpsBaseUrl;
  let requestHandler = null;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-tls-stream-'));
    certBundle = generateSelfSignedCert(tmpDir, 'IP:127.0.0.1,DNS:localhost');
    server = https.createServer(
      {
        key: certBundle.keyPem,
        cert: certBundle.certPem,
      },
      (req, res) => {
        if (typeof requestHandler === 'function') {
          requestHandler(req, res);
          return;
        }
        res.writeHead(404);
        res.end();
      },
    );
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    httpsBaseUrl = `https://127.0.0.1:${port}`;
  });

  after(async () => {
    requestHandler = null;
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  function createDeferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function createGatedReadableStream(chunk1, chunk2, releaseChunk2, onCancel) {
    let isCancelled = false;
    return new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(chunk1));
        releaseChunk2.then(() => {
          if (isCancelled) return;
          if (chunk2) {
            controller.enqueue(new Uint8Array(chunk2));
          }
          controller.close();
        });
      },
      cancel(reason) {
        isCancelled = true;
        if (typeof onCancel === 'function') {
          onCancel(reason);
        }
      },
    });
  }

  it('streams FormData bodies incrementally without buffering and preserves multipart boundary', async () => {
    const chunk1 = Buffer.from('form-part-chunk-1-'.repeat(64), 'utf8');
    const chunk2 = Buffer.from('form-part-chunk-2-'.repeat(64), 'utf8');
    const releaseChunk2 = createDeferred();
    let streamCalled = false;
    let arrayBufferCalled = false;
    let sawChunk1BeforeRelease = false;
    let capturedHeaders = null;

    class LazyFile extends File {
      get size() {
        return chunk1.length + chunk2.length;
      }
      arrayBuffer() {
        arrayBufferCalled = true;
        throw new Error(
          'arrayBuffer() must not be called for streamed FormData',
        );
      }
      stream() {
        streamCalled = true;
        return createGatedReadableStream(chunk1, chunk2, releaseChunk2.promise);
      }
    }

    requestHandler = (req, res) => {
      capturedHeaders = { ...req.headers };
      const chunks = [];
      let received = '';
      req.on('data', (buf) => {
        chunks.push(buf);
        received += buf.toString('utf8');
        if (
          !sawChunk1BeforeRelease &&
          received.includes('form-part-chunk-1-')
        ) {
          sawChunk1BeforeRelease = true;
          releaseChunk2.resolve();
        }
      });
      req.on('end', () => {
        const bodyText = Buffer.concat(chunks).toString('utf8');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            hasChunk1: bodyText.includes(chunk1.toString('utf8')),
            hasChunk2: bodyText.includes(chunk2.toString('utf8')),
            hasField: bodyText.includes('meta-value'),
          }),
        );
      });
    };

    const tlsClient = createTlsClient({ caCert: certBundle.certPath });
    const form = new FormData();
    form.append('meta', 'meta-value');
    form.append(
      'files',
      new LazyFile([], 'streamed.txt', { type: 'text/plain' }),
    );

    const response = await tlsClient.fetchImpl(`${httpsBaseUrl}/stream-form`, {
      method: 'POST',
      body: form,
    });
    assert.equal(response.status, 200);
    const payload = await response.json();

    assert.equal(streamCalled, true);
    assert.equal(arrayBufferCalled, false);
    assert.equal(sawChunk1BeforeRelease, true);
    assert.match(
      capturedHeaders['content-type'] || '',
      /^multipart\/form-data;\s*boundary=/i,
    );
    assert.equal(capturedHeaders['transfer-encoding'], 'chunked');
    assert.equal(capturedHeaders['content-length'], undefined);
    assert.deepEqual(payload, {
      hasChunk1: true,
      hasChunk2: true,
      hasField: true,
    });
  });

  it('streams Blob bodies incrementally, sets Content-Type and Content-Length, and respects caller headers', async () => {
    const chunk1 = Buffer.from('blob-chunk-1-'.repeat(64), 'utf8');
    const chunk2 = Buffer.from('blob-chunk-2-'.repeat(64), 'utf8');
    const totalLength = chunk1.length + chunk2.length;
    const releaseChunk2 = createDeferred();
    let streamCalled = false;
    let arrayBufferCalled = false;
    let sawChunk1BeforeRelease = false;
    let capturedHeaders = null;

    class LazyBlob extends Blob {
      get size() {
        return totalLength;
      }
      get type() {
        return 'application/octet-stream';
      }
      arrayBuffer() {
        arrayBufferCalled = true;
        throw new Error('arrayBuffer() must not be called for streamed Blob');
      }
      stream() {
        streamCalled = true;
        return createGatedReadableStream(chunk1, chunk2, releaseChunk2.promise);
      }
    }

    requestHandler = (req, res) => {
      capturedHeaders = { ...req.headers };
      const chunks = [];
      let received = '';
      req.on('data', (buf) => {
        chunks.push(buf);
        received += buf.toString('utf8');
        if (!sawChunk1BeforeRelease && received.includes('blob-chunk-1-')) {
          sawChunk1BeforeRelease = true;
          releaseChunk2.resolve();
        }
      });
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            byteLength: body.length,
            matches: body.equals(Buffer.concat([chunk1, chunk2])),
          }),
        );
      });
    };

    const tlsClient = createTlsClient({ caCert: certBundle.certPath });
    const res1 = await tlsClient.fetchImpl(`${httpsBaseUrl}/stream-blob`, {
      method: 'POST',
      body: new LazyBlob([]),
    });
    assert.equal(res1.status, 200);
    const json1 = await res1.json();

    assert.equal(streamCalled, true);
    assert.equal(arrayBufferCalled, false);
    assert.equal(sawChunk1BeforeRelease, true);
    assert.equal(capturedHeaders['content-type'], 'application/octet-stream');
    assert.equal(capturedHeaders['content-length'], String(totalLength));
    assert.deepEqual(json1, { byteLength: totalLength, matches: true });

    // Caller-supplied Content-Type and Content-Length are preserved
    const smallBlob = new Blob(['abc'], { type: 'text/plain' });
    const res2 = await tlsClient.fetchImpl(`${httpsBaseUrl}/stream-blob-hdrs`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-custom',
        'content-length': '3',
      },
      body: smallBlob,
    });
    assert.equal(res2.status, 200);
    assert.equal(capturedHeaders['content-type'], 'application/x-custom');
    assert.equal(capturedHeaders['content-length'], '3');

    // Fallback to arrayBuffer() when blob.stream() returns null
    class FallbackBlob extends Blob {
      get size() {
        return 4;
      }
      stream() {
        return null;
      }
      async arrayBuffer() {
        return Buffer.from('fall').buffer.slice(0, 4);
      }
    }
    const res3 = await tlsClient.fetchImpl(`${httpsBaseUrl}/fallback-blob`, {
      method: 'POST',
      body: new FallbackBlob([]),
    });
    assert.equal(res3.status, 200);
    const json3 = await res3.json();
    assert.equal(json3.byteLength, 4);
  });

  function createPeriodicReadableStream(chunk, onCancel, intervalMs = 15) {
    let timer = null;
    let isCancelled = false;
    return new ReadableStream({
      pull(controller) {
        return new Promise((resolve) => {
          timer = setTimeout(() => {
            timer = null;
            if (isCancelled) {
              resolve();
              return;
            }
            controller.enqueue(new Uint8Array(chunk));
            resolve();
          }, intervalMs);
        });
      },
      cancel(reason) {
        isCancelled = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (typeof onCancel === 'function') {
          onCancel(reason);
        }
      },
    });
  }

  it('destroys streamed FormData and Blob bodies on AbortSignal cancellation', async () => {
    const tlsClient = createTlsClient({ caCert: certBundle.certPath });

    for (const kind of ['FormData', 'Blob']) {
      const neverRelease = createDeferred();
      const cancelled = createDeferred();
      const serverGotFirstChunk = createDeferred();
      const chunk1 = Buffer.from(`${kind}-abort-chunk-`.repeat(64), 'utf8');

      requestHandler = (req, res) => {
        req.on('data', () => {
          serverGotFirstChunk.resolve();
        });
        req.on('error', () => {});
        res.on('error', () => {});
      };

      let body;
      if (kind === 'FormData') {
        class AbortableFile extends File {
          get size() {
            return chunk1.length * 100;
          }
          stream() {
            return createPeriodicReadableStream(chunk1, () =>
              cancelled.resolve(true),
            );
          }
        }
        const form = new FormData();
        form.append('files', new AbortableFile([], 'abort.bin'));
        body = form;
      } else {
        class AbortableBlob extends Blob {
          get size() {
            return chunk1.length * 2;
          }
          stream() {
            return createGatedReadableStream(
              chunk1,
              chunk1,
              neverRelease.promise,
              () => cancelled.resolve(true),
            );
          }
        }
        body = new AbortableBlob([]);
      }

      const controller = new AbortController();
      const fetchPromise = tlsClient.fetchImpl(
        `${httpsBaseUrl}/abort-${kind}`,
        {
          method: 'POST',
          body,
          signal: controller.signal,
        },
      );

      await serverGotFirstChunk.promise;
      controller.abort();

      await assert.rejects(fetchPromise, (err) => {
        assert.equal(err.name, 'AbortError');
        assert.equal(err.code, 'ABORT_ERR');
        return true;
      });
      assert.equal(await cancelled.promise, true);
    }
  });

  it('destroys streamed body on server disconnect and early HTTP error response', async () => {
    const tlsClient = createTlsClient({ caCert: certBundle.certPath });

    // Case 1: Server resets connection mid-stream
    {
      const neverRelease = createDeferred();
      const cancelled = createDeferred();
      const chunk1 = Buffer.from('reset-chunk-'.repeat(64), 'utf8');

      requestHandler = (req) => {
        req.once('data', () => {
          req.socket.destroy();
        });
      };

      class ResetBlob extends Blob {
        get size() {
          return chunk1.length * 2;
        }
        stream() {
          return createGatedReadableStream(
            chunk1,
            chunk1,
            neverRelease.promise,
            () => cancelled.resolve(true),
          );
        }
      }

      await assert.rejects(
        tlsClient.fetchImpl(`${httpsBaseUrl}/server-reset`, {
          method: 'POST',
          body: new ResetBlob([]),
        }),
      );
      assert.equal(await cancelled.promise, true);
    }

    // Case 2: Server returns early HTTP 413 and closes connection mid-stream
    {
      const cancelled = createDeferred();
      const chunk1 = Buffer.from('early-413-chunk-'.repeat(64), 'utf8');

      requestHandler = (req, res) => {
        req.once('data', () => {
          res.writeHead(413, {
            'Content-Type': 'application/json',
            Connection: 'close',
          });
          res.end(JSON.stringify({ error: 'Payload too large' }));
        });
      };

      class EarlyErrorFile extends File {
        get size() {
          return chunk1.length * 100;
        }
        stream() {
          return createPeriodicReadableStream(chunk1, () =>
            cancelled.resolve(true),
          );
        }
      }

      const form = new FormData();
      form.append('files', new EarlyErrorFile([], 'large.bin'));

      const response = await tlsClient.fetchImpl(`${httpsBaseUrl}/early-413`, {
        method: 'POST',
        body: form,
      });
      assert.equal(response.status, 413);
      assert.equal(await cancelled.promise, true);
    }
  });
});
