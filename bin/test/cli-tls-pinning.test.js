'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');

const dnsPacket = require('../../server/node_modules/dns-packet');
const { WebSocketServer } = require('../../server/node_modules/ws');
const { ensureSelfSignedCert } = require('../../server/security/tlsCert');

const { parseArgs } = require('../lib/args');
const { runCli } = require('../airbridge');
const {
  normalizeTlsFingerprint,
  parseTlsFingerprint,
  formatShortFingerprint,
  fingerprintsEqual,
} = require('../lib/tlsTransport');
const { probeAirBridge } = require('../lib/serverControl');
const { loadHostProfiles, listHostProfiles } = require('../lib/hostProfiles');
const {
  AIRBRIDGE_SERVICE_TYPE,
  decodeDnsPacket,
  createDiscoveryAccumulator,
} = require('../lib/mdnsDiscovery');

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-cli-tls-'));

after(() => {
  try {
    fs.rmSync(TMP_ROOT, { recursive: true, force: true });
  } catch {}
});

function createCaptureIo(extra = {}) {
  let out = '';
  let err = '';
  return {
    stdout: {
      write: (chunk) => {
        out += String(chunk);
      },
    },
    stderr: {
      write: (chunk) => {
        err += String(chunk);
      },
    },
    stdin: { isTTY: false },
    getOut: () => out,
    getErr: () => err,
    ...extra,
  };
}

function generateTestCert(name) {
  const sslDir = path.join(TMP_ROOT, `ssl-${name}`);
  const certData = ensureSelfSignedCert(['127.0.0.1'], {
    sslDir,
    hostname: `${name}.local`,
  });
  assert.ok(
    certData && certData.key && certData.cert && certData.fingerprint256,
  );
  return certData;
}

function startSelfSignedAirBridgeServer({
  certData,
  requiredPin = null,
  hostname = 'studio-https.local',
} = {}) {
  const sharedFiles = new Map([
    [
      'hello.txt',
      {
        name: 'hello.txt',
        content: Buffer.from('Hello over verified HTTPS!\n', 'utf8'),
      },
    ],
  ]);
  const clipboardItems = [{ text: 'initial secure clipboard', ts: Date.now() }];
  let httpRequestCount = 0;
  let wsConnectionCount = 0;

  const srv = https.createServer(
    {
      key: certData.key,
      cert: certData.cert,
    },
    (req, res) => {
      httpRequestCount += 1;
      const reqUrl = new URL(req.url, 'https://127.0.0.1');
      const pinHeader = req.headers['x-airbridge-pin'] || '';

      if (reqUrl.pathname === '/api/info') {
        const port = srv.address().port;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            hostname,
            primaryIp: '127.0.0.1',
            allIps: ['127.0.0.1'],
            platform: 'linux',
            port: 5050,
            httpsPort: port,
            httpsUrl: `https://127.0.0.1:${port}`,
            tlsFingerprint: certData.fingerprint256,
            officeSecurity: { enabled: Boolean(requiredPin) },
            roomSettings: { roomName: 'Secure Studio' },
          }),
        );
        return;
      }

      if (reqUrl.pathname === '/api/update/status') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({ currentVersion: '1.1.0', status: 'up_to_date' }),
        );
        return;
      }

      if (requiredPin && pinHeader !== requiredPin) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid room PIN' }));
        return;
      }

      if (reqUrl.pathname === '/api/files' && req.method === 'GET') {
        const files = Array.from(sharedFiles.values()).map((entry) => ({
          name: entry.name,
          size: entry.content.length,
          isDirectory: false,
        }));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ files }));
        return;
      }

      if (reqUrl.pathname.startsWith('/api/files/') && req.method === 'GET') {
        const fileName = decodeURIComponent(
          reqUrl.pathname.slice('/api/files/'.length),
        );
        const entry = sharedFiles.get(fileName);
        if (!entry) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'File not found' }));
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(entry.content.length),
        });
        res.end(entry.content);
        return;
      }

      if (reqUrl.pathname === '/api/upload' && req.method === 'POST') {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          const raw = Buffer.concat(chunks);
          const nameMatch = /filename="([^"]+)"/.exec(raw.toString('latin1'));
          const uploadedName = nameMatch ? nameMatch[1] : 'uploaded.bin';
          sharedFiles.set(uploadedName, { name: uploadedName, content: raw });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              ok: true,
              files: [
                {
                  name: uploadedName,
                  relativePath: uploadedName,
                  size: raw.length,
                },
              ],
            }),
          );
        });
        return;
      }

      if (reqUrl.pathname === '/api/upload-parallel' && req.method === 'POST') {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          const raw = Buffer.concat(chunks);
          const text = raw.toString('latin1');
          const nameMatch = /name="filename"\r\n\r\n([^\r\n]+)/.exec(text);
          const sizeMatch = /name="fileSize"\r\n\r\n(\d+)/.exec(text);
          const idxMatch = /name="chunkIndex"\r\n\r\n(\d+)/.exec(text);
          const totalMatch = /name="totalChunks"\r\n\r\n(\d+)/.exec(text);
          const uploadedName = nameMatch ? nameMatch[1] : 'parallel.bin';
          const fileSize = sizeMatch ? Number(sizeMatch[1]) : raw.length;
          const chunkIndex = idxMatch ? Number(idxMatch[1]) : 0;
          const totalChunks = totalMatch ? Number(totalMatch[1]) : 1;
          const completed = chunkIndex + 1 >= totalChunks;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              ok: true,
              completed,
              ...(completed
                ? {
                    file: {
                      name: uploadedName,
                      relativePath: uploadedName,
                      size: fileSize,
                    },
                  }
                : {}),
            }),
          );
        });
        return;
      }

      if (reqUrl.pathname === '/api/clipboard' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ items: clipboardItems }));
        return;
      }

      if (reqUrl.pathname === '/api/clipboard' && req.method === 'POST') {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          clipboardItems.unshift({ text: body.text, ts: Date.now() });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, item: clipboardItems[0] }));
        });
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found' }));
    },
  );

  const wss = new WebSocketServer({ server: srv, path: '/ws' });
  wss.on('connection', (ws, req) => {
    wsConnectionCount += 1;
    const reqUrl = new URL(req.url, 'https://127.0.0.1');
    const pin = reqUrl.searchParams.get('pin');
    if (requiredPin && pin !== requiredPin) {
      ws.send(
        JSON.stringify({ type: 'auth_required', requiresApproval: false }),
      );
      ws.close();
      return;
    }
    ws.send(
      JSON.stringify({
        type: 'init',
        clientId: 'cli-self',
        devices: [
          { id: 'cli-self', name: 'AirBridge CLI', os: 'Linux' },
          {
            id: 'peer-pixel',
            name: 'Pixel 9',
            os: 'Android',
            ip: '192.168.1.45',
          },
        ],
      }),
    );
  });

  return new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      resolve({
        port,
        baseUrl: `https://127.0.0.1:${port}`,
        fingerprint: certData.fingerprint256,
        getHttpRequestCount: () => httpRequestCount,
        getWsConnectionCount: () => wsConnectionCount,
        resetCounters: () => {
          httpRequestCount = 0;
          wsConnectionCount = 0;
        },
        close: () =>
          new Promise((r) => {
            wss.close(() => {
              srv.closeAllConnections?.();
              srv.close(() => r());
            });
          }),
      });
    });
  });
}

describe('TLS fingerprint normalization and CLI argument parsing', () => {
  it('normalizes colon-separated, raw hex, and sha256:-prefixed fingerprints', () => {
    const rawHex = '0123456789abcdef'.repeat(4);
    const expected =
      '01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF';

    assert.equal(normalizeTlsFingerprint(rawHex), expected);
    assert.equal(normalizeTlsFingerprint(`sha256:${rawHex}`), expected);
    assert.equal(
      normalizeTlsFingerprint(`SHA-256: ${expected.toLowerCase()}`),
      expected,
    );
    assert.equal(normalizeTlsFingerprint('not-a-hash'), null);
    assert.equal(normalizeTlsFingerprint(''), null);
    assert.equal(fingerprintsEqual(rawHex, expected), true);
    assert.equal(formatShortFingerprint(expected), '01:23:45:67...CD:EF');

    assert.throws(
      () => parseTlsFingerprint('abc123', '--fingerprint'),
      /Invalid SHA-256 certificate fingerprint/,
    );
  });

  it('parses --fingerprint, --tofu, --trust-on-first-use, --insecure, and AIRBRIDGE_TLS_FINGERPRINT', () => {
    const rawHex = 'ab'.repeat(32);
    const expected = normalizeTlsFingerprint(rawHex);

    const parsedFlag = parseArgs(
      ['ls', '--url', 'https://192.168.1.20:5443', '--fingerprint', rawHex],
      {},
    );
    assert.equal(parsedFlag.tlsFingerprint, expected);
    assert.equal(parsedFlag.cliFlags.tlsFingerprint, expected);

    const parsedEnv = parseArgs(['ls', '--url', 'https://192.168.1.20:5443'], {
      AIRBRIDGE_TLS_FINGERPRINT: `sha256:${rawHex}`,
    });
    assert.equal(parsedEnv.tlsFingerprint, expected);
    assert.equal(parsedEnv.envConfig.tlsFingerprint, expected);

    const parsedTofu = parseArgs(['ls', '--tofu'], {});
    assert.equal(parsedTofu.trustOnFirstUse, true);

    const parsedTofuLong = parseArgs(['ls', '--trust-on-first-use'], {});
    assert.equal(parsedTofuLong.trustOnFirstUse, true);

    const parsedInsecure = parseArgs(['ls', '--insecure'], {});
    assert.equal(parsedInsecure.insecure, true);

    assert.throws(
      () => parseArgs(['ls', '--fingerprint', rawHex, '--insecure'], {}),
      /Cannot combine --insecure with --fingerprint/,
    );
  });
});

describe('Self-signed HTTPS CLI end-to-end pinning, TOFU, mismatch, and WSS peers', () => {
  it('classifies untrusted and mismatched certificates in probeAirBridge with zero data sent on mismatch', async () => {
    const certA = generateTestCert('probe-a');
    const certB = generateTestCert('probe-b');
    const server = await startSelfSignedAirBridgeServer({ certData: certA });

    try {
      const untrusted = await probeAirBridge(server.baseUrl, 2000);
      assert.equal(untrusted.status, 'tls_untrusted');
      assert.equal(untrusted.observedFingerprint, certA.fingerprint256);

      server.resetCounters();
      const mismatch = await probeAirBridge(server.baseUrl, 2000, {
        tlsFingerprint: certB.fingerprint256,
      });
      assert.equal(mismatch.status, 'tls_fingerprint_mismatch');
      assert.equal(mismatch.expectedFingerprint, certB.fingerprint256);
      assert.equal(mismatch.observedFingerprint, certA.fingerprint256);
      assert.equal(
        server.getHttpRequestCount(),
        0,
        'Mismatched TLS handshake must abort before sending any HTTP request',
      );

      const verified = await probeAirBridge(server.baseUrl, 2000, {
        tlsFingerprint: certA.fingerprint256,
      });
      assert.equal(verified.status, 'ready');
      assert.equal(verified.tlsFingerprint, certA.fingerprint256);
      assert.equal(verified.info.tlsFingerprint, certA.fingerprint256);
    } finally {
      await server.close();
    }
  });

  it('runs status, ls, send, get, peers, clipboard, and paste over self-signed HTTPS with --fingerprint', async () => {
    const cert = generateTestCert('e2e-main');
    const server = await startSelfSignedAirBridgeServer({
      certData: cert,
      requiredPin: '4321',
    });
    const cfgPath = path.join(TMP_ROOT, 'e2e-hosts.json');
    const workDir = path.join(TMP_ROOT, 'e2e-work');
    const outDir = path.join(TMP_ROOT, 'e2e-out');
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(outDir, { recursive: true });

    const sampleFile = path.join(workDir, 'note.txt');
    fs.writeFileSync(sampleFile, 'Encrypted LAN file payload\n', 'utf8');

    try {
      // 1. status without trust options reports tls_untrusted with fingerprint (not unreachable)
      const untrustedStatusIo = createCaptureIo({ hostsConfigPath: cfgPath });
      const untrustedCode = await runCli(
        ['status', '--url', server.baseUrl],
        untrustedStatusIo,
      );
      assert.equal(untrustedCode, 1);
      assert.match(untrustedStatusIo.getErr(), /not trusted/i);
      assert.ok(untrustedStatusIo.getErr().includes(cert.fingerprint256));
      assert.doesNotMatch(untrustedStatusIo.getOut(), /unreachable/i);

      // 2. status with --fingerprint succeeds
      const statusIo = createCaptureIo({ hostsConfigPath: cfgPath });
      const statusCode = await runCli(
        [
          'status',
          '--url',
          server.baseUrl,
          '--fingerprint',
          cert.fingerprint256,
        ],
        statusIo,
      );
      assert.equal(statusCode, 0, statusIo.getErr());
      assert.match(statusIo.getOut(), /AirBridge server: running/);
      assert.ok(statusIo.getOut().includes(cert.fingerprint256));

      // 3. ls with --fingerprint
      const lsIo = createCaptureIo({ hostsConfigPath: cfgPath });
      const lsCode = await runCli(
        [
          'ls',
          '--url',
          server.baseUrl,
          '--pin',
          '4321',
          '--fingerprint',
          cert.fingerprint256,
          '--json',
        ],
        lsIo,
      );
      assert.equal(lsCode, 0, lsIo.getErr());
      const lsPayload = JSON.parse(lsIo.getOut());
      assert.equal(lsPayload.files[0].name, 'hello.txt');

      // 4. send (streaming multipart upload) with --fingerprint
      const sendIo = createCaptureIo({
        hostsConfigPath: cfgPath,
        cwd: workDir,
        disableLocalStage: true,
      });
      const sendCode = await runCli(
        [
          'send',
          'note.txt',
          '--url',
          server.baseUrl,
          '--pin',
          '4321',
          '--fingerprint',
          cert.fingerprint256,
          '--no-progress',
          '--json',
        ],
        sendIo,
      );
      assert.equal(sendCode, 0, sendIo.getErr());
      const sendPayload = JSON.parse(sendIo.getOut());
      assert.equal(sendPayload.files[0].name, 'note.txt');

      // 4b. send (parallel FormData chunk upload) with AIRBRIDGE_TLS_FINGERPRINT env
      const parallelFile = path.join(workDir, 'chunked.bin');
      fs.writeFileSync(parallelFile, Buffer.alloc(4096, 0x41));
      const parallelIo = createCaptureIo({
        hostsConfigPath: cfgPath,
        cwd: workDir,
        env: { AIRBRIDGE_TLS_FINGERPRINT: cert.fingerprint256 },
        disableLocalStage: true,
        parallelThresholdBytes: 512,
        chunkSizeBytes: 2048,
      });
      const parallelCode = await runCli(
        [
          'send',
          'chunked.bin',
          '--url',
          server.baseUrl,
          '--pin',
          '4321',
          '--no-progress',
          '--json',
        ],
        parallelIo,
      );
      assert.equal(parallelCode, 0, parallelIo.getErr());
      const parallelPayload = JSON.parse(parallelIo.getOut());
      assert.equal(parallelPayload.files[0].name, 'chunked.bin');

      // 5. get with --fingerprint
      const getIo = createCaptureIo({ hostsConfigPath: cfgPath, cwd: outDir });
      const getCode = await runCli(
        [
          'get',
          'hello.txt',
          '--url',
          server.baseUrl,
          '--pin',
          '4321',
          '--fingerprint',
          cert.fingerprint256,
          '--no-progress',
        ],
        getIo,
      );
      assert.equal(getCode, 0, getIo.getErr());
      assert.equal(
        fs.readFileSync(path.join(outDir, 'hello.txt'), 'utf8'),
        'Hello over verified HTTPS!\n',
      );

      // 6. peers over wss:// with --fingerprint
      const peersIo = createCaptureIo({ hostsConfigPath: cfgPath });
      const peersCode = await runCli(
        [
          'peers',
          '--url',
          server.baseUrl,
          '--pin',
          '4321',
          '--fingerprint',
          cert.fingerprint256,
          '--json',
        ],
        peersIo,
      );
      assert.equal(peersCode, 0, peersIo.getErr());
      const peersPayload = JSON.parse(peersIo.getOut());
      assert.equal(peersPayload.peers.length, 1);
      assert.equal(peersPayload.peers[0].id, 'peer-pixel');

      // 7. clipboard push & paste with --fingerprint
      const clipPushIo = createCaptureIo({ hostsConfigPath: cfgPath });
      const clipPushCode = await runCli(
        [
          'clipboard',
          'pinned-secret-note',
          '--url',
          server.baseUrl,
          '--pin',
          '4321',
          '--fingerprint',
          cert.fingerprint256,
        ],
        clipPushIo,
      );
      assert.equal(clipPushCode, 0, clipPushIo.getErr());

      const pasteIo = createCaptureIo({ hostsConfigPath: cfgPath });
      const pasteCode = await runCli(
        [
          'paste',
          '--url',
          server.baseUrl,
          '--pin',
          '4321',
          '--fingerprint',
          cert.fingerprint256,
        ],
        pasteIo,
      );
      assert.equal(pasteCode, 0, pasteIo.getErr());
      assert.equal(pasteIo.getOut(), 'pinned-secret-note');
    } finally {
      await server.close();
    }
  });

  it('persists tlsFingerprint in hosts.json, displays it in hosts list, and fails closed on certificate change', async () => {
    const certA = generateTestCert('pin-a');
    const certB = generateTestCert('pin-b');
    const serverA = await startSelfSignedAirBridgeServer({
      certData: certA,
      requiredPin: '8888',
    });
    const serverB = await startSelfSignedAirBridgeServer({
      certData: certB,
      requiredPin: '8888',
    });
    const cfgPath = path.join(TMP_ROOT, 'pinned-hosts.json');

    try {
      // Save profile with --fingerprint
      const addIo = createCaptureIo({ hostsConfigPath: cfgPath });
      const addCode = await runCli(
        [
          'hosts',
          'add',
          'studio-https',
          '--url',
          serverA.baseUrl,
          '--pin',
          '8888',
          '--fingerprint',
          certA.fingerprint256,
        ],
        addIo,
      );
      assert.equal(addCode, 0, addIo.getErr());
      assert.ok(addIo.getOut().includes(certA.fingerprint256));

      // Verify hosts list displays fingerprint indicator and JSON preserves schema v1
      const listIo = createCaptureIo({ hostsConfigPath: cfgPath });
      assert.equal(await runCli(['hosts', 'list'], listIo), 0);
      assert.ok(
        listIo.getOut().includes(formatShortFingerprint(certA.fingerprint256)),
      );

      const rawStore = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      assert.equal(rawStore.version, 1);
      assert.equal(
        rawStore.hosts['studio-https'].tlsFingerprint,
        certA.fingerprint256,
      );

      // Subsequent commands reuse pinned fingerprint automatically
      const lsIo = createCaptureIo({ hostsConfigPath: cfgPath });
      const lsCode = await runCli(
        ['ls', '--host-alias', 'studio-https', '--json'],
        lsIo,
      );
      assert.equal(lsCode, 0, lsIo.getErr());
      assert.equal(JSON.parse(lsIo.getOut()).files[0].name, 'hello.txt');

      // Certificate change / MITM: point pinned certA fingerprint at serverB (certB)
      serverB.resetCounters();
      const mismatchIo = createCaptureIo({ hostsConfigPath: cfgPath });
      const mismatchCode = await runCli(
        [
          'ls',
          '--url',
          serverB.baseUrl,
          '--pin',
          '8888',
          '--fingerprint',
          certA.fingerprint256,
        ],
        mismatchIo,
      );
      assert.equal(mismatchCode, 1);
      assert.equal(
        serverB.getHttpRequestCount(),
        0,
        'No HTTP request or PIN header may be transmitted on fingerprint mismatch',
      );
      assert.ok(mismatchIo.getErr().includes(certA.fingerprint256));
      assert.ok(mismatchIo.getErr().includes(certB.fingerprint256));
      assert.doesNotMatch(mismatchIo.getErr(), /8888/);

      // Peers over wss:// also fails closed with zero WS connections on mismatch
      const peersMismatchIo = createCaptureIo({ hostsConfigPath: cfgPath });
      const peersMismatchCode = await runCli(
        [
          'peers',
          '--url',
          serverB.baseUrl,
          '--pin',
          '8888',
          '--fingerprint',
          certA.fingerprint256,
        ],
        peersMismatchIo,
      );
      assert.equal(peersMismatchCode, 1);
      assert.equal(serverB.getWsConnectionCount(), 0);
      assert.ok(peersMismatchIo.getErr().includes(certA.fingerprint256));
      assert.ok(peersMismatchIo.getErr().includes(certB.fingerprint256));
    } finally {
      await serverA.close();
      await serverB.close();
    }
  });

  it('enforces interactive TOFU confirmation, persists fingerprint on --remember, and rejects non-interactive TOFU', async () => {
    const cert = generateTestCert('tofu');
    const server = await startSelfSignedAirBridgeServer({ certData: cert });
    const cfgPath = path.join(TMP_ROOT, 'tofu-hosts.json');

    try {
      // Non-interactive shell (!stdin.isTTY) fails closed
      const nonTtyIo = createCaptureIo({
        hostsConfigPath: cfgPath,
        stdin: { isTTY: false },
      });
      const nonTtyCode = await runCli(
        ['ls', '--url', server.baseUrl, '--tofu'],
        nonTtyIo,
      );
      assert.equal(nonTtyCode, 1);
      assert.match(nonTtyIo.getErr(), /non-interactive/i);
      assert.ok(nonTtyIo.getErr().includes(cert.fingerprint256));

      // Interactive TOFU declined aborts before sending HTTP request
      server.resetCounters();
      const declinedIo = createCaptureIo({
        hostsConfigPath: cfgPath,
        confirmTlsFingerprint: async ({ observedFingerprint }) => {
          assert.equal(observedFingerprint, cert.fingerprint256);
          return false;
        },
      });
      const declinedCode = await runCli(
        ['ls', '--url', server.baseUrl, '--remember=declined-host'],
        declinedIo,
      );
      assert.equal(declinedCode, 1);
      assert.equal(server.getHttpRequestCount(), 0);
      assert.equal(
        loadHostProfiles({ configPath: cfgPath }).hosts['declined-host'],
        undefined,
      );

      // Interactive TOFU accepted with --remember persists tlsFingerprint to hosts.json
      const acceptedIo = createCaptureIo({
        hostsConfigPath: cfgPath,
        confirmTlsFingerprint: async ({ observedFingerprint }) => {
          assert.equal(observedFingerprint, cert.fingerprint256);
          return true;
        },
      });
      const acceptedCode = await runCli(
        ['ls', '--url', server.baseUrl, '--remember=tofu-studio', '--json'],
        acceptedIo,
      );
      assert.equal(acceptedCode, 0, acceptedIo.getErr());
      const listed = listHostProfiles({ configPath: cfgPath });
      const saved = listed.hosts.find((h) => h.alias === 'tofu-studio');
      assert.ok(saved);
      assert.equal(saved.tlsFingerprint, cert.fingerprint256);
    } finally {
      await server.close();
    }
  });

  it('scopes --insecure with a stderr warning and never mutates NODE_TLS_REJECT_UNAUTHORIZED', async () => {
    const cert = generateTestCert('insecure');
    const server = await startSelfSignedAirBridgeServer({ certData: cert });
    const prevEnv = process.env.NODE_TLS_REJECT_UNAUTHORIZED;

    try {
      const io = createCaptureIo({
        hostsConfigPath: path.join(TMP_ROOT, 'insecure-hosts.json'),
      });
      const code = await runCli(
        ['ls', '--url', server.baseUrl, '--insecure', '--json'],
        io,
      );
      assert.equal(code, 0, io.getErr());
      assert.match(
        io.getErr(),
        /Warning: TLS certificate verification is disabled/i,
      );
      assert.equal(process.env.NODE_TLS_REJECT_UNAUTHORIZED, prevEnv);
    } finally {
      await server.close();
    }
  });

  it('parses fp= TXT records in mDNS discovery and exposes tlsFingerprint in discover --json', async () => {
    const cert = generateTestCert('mdns-fp');
    const serviceInstance = `Secure Mac.${AIRBRIDGE_SERVICE_TYPE}`;
    const encoded = dnsPacket.encode({
      type: 'response',
      id: 0,
      flags: dnsPacket.AUTHORITATIVE_ANSWER,
      answers: [
        {
          name: AIRBRIDGE_SERVICE_TYPE,
          type: 'PTR',
          ttl: 120,
          data: serviceInstance,
        },
      ],
      additionals: [
        {
          name: serviceInstance,
          type: 'SRV',
          ttl: 120,
          flush: true,
          data: {
            priority: 0,
            weight: 0,
            port: 5050,
            target: 'secure-mac.local',
          },
        },
        {
          name: serviceInstance,
          type: 'TXT',
          ttl: 120,
          flush: true,
          data: [
            Buffer.from('path=/', 'utf8'),
            Buffer.from('http=5050', 'utf8'),
            Buffer.from('https=5443', 'utf8'),
            Buffer.from(`fp=${cert.fingerprint256}`, 'utf8'),
          ],
        },
        {
          name: 'secure-mac.local',
          type: 'A',
          ttl: 120,
          flush: true,
          data: '192.168.1.77',
        },
      ],
    });

    const packet = decodeDnsPacket(encoded);
    const acc = createDiscoveryAccumulator();
    acc.ingestPacket(packet, '192.168.1.77');
    const hosts = acc.getHosts();
    assert.equal(hosts.length, 1);
    assert.equal(hosts[0].httpsUrl, 'https://192.168.1.77:5443');
    assert.equal(hosts[0].tlsFingerprint, cert.fingerprint256);

    const discoverIo = createCaptureIo({
      hostsConfigPath: path.join(TMP_ROOT, 'discover-fp-hosts.json'),
      discoverHostsImpl: async () => ({ hosts, timeoutMs: 200 }),
    });
    assert.equal(await runCli(['discover', '--json'], discoverIo), 0);
    const discoverPayload = JSON.parse(discoverIo.getOut());
    assert.equal(discoverPayload.hosts[0].tlsFingerprint, cert.fingerprint256);
  });
});
