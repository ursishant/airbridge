const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const dgram = require('node:dgram');
const fs = require('node:fs');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const tls = require('node:tls');
const { afterEach, describe, it } = require('node:test');
const express = require('express');
const {
  isPrivateLanIpv4,
  encodeIpLabel,
  decodeIpLabel,
  parseLanDnsQuery,
  buildDnsQueryPacket,
  createLanDnsAcmeService,
} = require('../security/lanDnsAcmeService');
const {
  generateCsrInProcess,
  buildTrustedLanHostname,
  buildTrustedLanUrl,
  createAcmeLanCertManager,
} = require('../security/acmeLanCert');
const { ensureSelfSignedCert } = require('../security/tlsCert');
const {
  isAllowedBrowserOrigin,
  setTrustedLanDomainSuffix,
} = require('../security/networkOrigin');
const { createInfoRouter } = require('../routes/info');

// Minimal ASN.1 DER helpers to sign a real X.509 v3 cert for a CSR's public key in tests
function derLength(length) {
  if (length < 0x80) return Buffer.from([length]);
  const bytes = [];
  let remaining = length;
  while (remaining > 0) {
    bytes.unshift(remaining & 0xff);
    remaining >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
function derTag(tag, content) {
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(content);
  return Buffer.concat([Buffer.from([tag]), derLength(buf.length), buf]);
}
function derSequence(items) {
  return derTag(0x30, Buffer.concat(items));
}
function derSet(items) {
  return derTag(0x31, Buffer.concat(items));
}
function derNull() {
  return Buffer.from([0x05, 0x00]);
}
function derInteger(bufOrNum) {
  let buf =
    typeof bufOrNum === 'number'
      ? Buffer.from([bufOrNum])
      : Buffer.from(bufOrNum);
  if (buf[0] & 0x80) buf = Buffer.concat([Buffer.from([0x00]), buf]);
  return derTag(0x02, buf);
}
function derBitString(bytes) {
  return derTag(0x03, Buffer.concat([Buffer.from([0x00]), bytes]));
}
function derOctetString(bytes) {
  return derTag(0x04, bytes);
}
function derUtf8String(str) {
  return derTag(0x0c, Buffer.from(str, 'utf8'));
}
function derOid(oid) {
  const parts = oid.split('.').map(Number);
  const bytes = [40 * parts[0] + parts[1]];
  for (let i = 2; i < parts.length; i += 1) {
    let val = parts[i];
    const encoded = [val & 0x7f];
    val = Math.floor(val / 128);
    while (val > 0) {
      encoded.unshift((val & 0x7f) | 0x80);
      val = Math.floor(val / 128);
    }
    bytes.push(...encoded);
  }
  return derTag(0x06, Buffer.from(bytes));
}
function derTime(date) {
  const pad = (n) => String(n).padStart(2, '0');
  const yy = pad(date.getUTCFullYear() % 100);
  const s = `${yy}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
  return derTag(0x17, Buffer.from(s, 'ascii'));
}
function formatPem(label, derBuffer) {
  const b64 = derBuffer.toString('base64');
  const lines = b64.match(/.{1,64}/g) || [];
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

// Extracts the SubjectPublicKeyInfo DER from our generated PKCS#10 CSR
function readDerElement(buf, offset) {
  const tag = buf[offset];
  let lenByte = buf[offset + 1];
  let len = 0;
  let headerLen = 2;
  if ((lenByte & 0x80) === 0) {
    len = lenByte;
  } else {
    const count = lenByte & 0x7f;
    for (let i = 0; i < count; i += 1) {
      len = (len << 8) | buf[offset + 2 + i];
    }
    headerLen = 2 + count;
  }
  return {
    tag,
    start: offset,
    valueStart: offset + headerLen,
    end: offset + headerLen + len,
  };
}

function extractSpkiFromCsrDer(csrDer) {
  const outer = readDerElement(csrDer, 0);
  const cri = readDerElement(csrDer, outer.valueStart);
  const version = readDerElement(csrDer, cri.valueStart);
  const subject = readDerElement(csrDer, version.end);
  const spki = readDerElement(csrDer, subject.end);
  return csrDer.subarray(spki.start, spki.end);
}

function createTestCa() {
  const { publicKey: caSpkiDer, privateKey: caKeyPem } =
    crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'der' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });

  const sigAlgDer = derSequence([derOid('1.2.840.113549.1.1.11'), derNull()]);
  const caNameDer = derSequence([
    derSet([
      derSequence([
        derOid('2.5.4.3'),
        derUtf8String('AirBridge Test Public CA'),
      ]),
    ]),
  ]);

  const caNow = new Date(Date.now() - 60 * 1000);
  const caNotAfter = new Date(caNow.getTime() + 365 * 86400 * 1000);
  const caSerial = crypto.randomBytes(12);
  caSerial[0] &= 0x7f;
  if (caSerial[0] === 0) caSerial[0] = 0x01;
  const basicConstraintsExt = derSequence([
    derOid('2.5.29.19'),
    derTag(0x01, Buffer.from([0xff])),
    derOctetString(derSequence([derTag(0x01, Buffer.from([0xff]))])),
  ]);
  const caTbsDer = derSequence([
    derTag(0xa0, derInteger(2)),
    derInteger(caSerial),
    sigAlgDer,
    caNameDer,
    derSequence([derTime(caNow), derTime(caNotAfter)]),
    caNameDer,
    caSpkiDer,
    derTag(0xa3, derSequence([basicConstraintsExt])),
  ]);
  const caSigner = crypto.createSign('sha256');
  caSigner.update(caTbsDer);
  caSigner.end();
  const caCertDer = derSequence([
    caTbsDer,
    sigAlgDer,
    derBitString(caSigner.sign(caKeyPem)),
  ]);
  const caCertPem = formatPem('CERTIFICATE', caCertDer);

  function signWildcardCert(csrDer, wildcardDomain, validityDays = 90) {
    const spkiDer = extractSpkiFromCsrDer(csrDer);
    const serialBytes = crypto.randomBytes(12);
    serialBytes[0] &= 0x7f;
    if (serialBytes[0] === 0) serialBytes[0] = 0x01;

    const subjectDer = derSequence([
      derSet([derSequence([derOid('2.5.4.3'), derUtf8String(wildcardDomain)])]),
    ]);
    const now = new Date(Date.now() - 60 * 1000);
    const notAfter = new Date(now.getTime() + validityDays * 86400 * 1000);
    const validityDer = derSequence([derTime(now), derTime(notAfter)]);
    const sanExt = derSequence([
      derOid('2.5.29.17'),
      derOctetString(
        derSequence([derTag(0x82, Buffer.from(wildcardDomain, 'ascii'))]),
      ),
    ]);
    const extensionsDer = derTag(0xa3, derSequence([sanExt]));
    const tbsDer = derSequence([
      derTag(0xa0, derInteger(2)),
      derInteger(serialBytes),
      sigAlgDer,
      caNameDer,
      validityDer,
      subjectDer,
      spkiDer,
      extensionsDer,
    ]);
    const signer = crypto.createSign('sha256');
    signer.update(tbsDer);
    signer.end();
    const sig = signer.sign(caKeyPem);
    const certDer = derSequence([tbsDer, sigAlgDer, derBitString(sig)]);
    return {
      certPem: formatPem('CERTIFICATE', certDer),
      issuer: 'AirBridge Test Public CA',
      validTo: notAfter.toISOString(),
    };
  }

  return { caCertPem, signWildcardCert };
}

function sendUdpDnsQuery(port, host, qname, qtype = 1) {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket('udp4');
    const query = buildDnsQueryPacket(qname, qtype, 0x4242);
    const timer = setTimeout(() => {
      sock.close();
      reject(new Error('UDP DNS query timed out'));
    }, 3000);

    sock.once('message', (msg) => {
      clearTimeout(timer);
      sock.close();
      const flags = msg.readUInt16BE(2);
      const rcode = flags & 0x0f;
      const ancount = msg.readUInt16BE(6);
      resolve({ msg, rcode, ancount });
    });
    sock.once('error', (err) => {
      clearTimeout(timer);
      sock.close();
      reject(err);
    });
    sock.send(query, port, host);
  });
}

describe('Trusted LAN HTTPS via ACME DNS-01 and Dynamic DNS', () => {
  const tempDirs = [];
  const activeCleanups = [];

  afterEach(async () => {
    setTrustedLanDomainSuffix(null);
    while (activeCleanups.length > 0) {
      const fn = activeCleanups.pop();
      try {
        await fn();
      } catch {}
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
  });

  function makeTempDir() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-acme-test-'));
    tempDirs.push(dir);
    return dir;
  }

  it('validates and encodes only RFC-1918 private LAN IPv4 addresses', () => {
    assert.equal(isPrivateLanIpv4('192.168.1.42'), true);
    assert.equal(isPrivateLanIpv4('10.0.0.15'), true);
    assert.equal(isPrivateLanIpv4('172.16.0.1'), true);
    assert.equal(isPrivateLanIpv4('172.31.255.254'), true);

    assert.equal(isPrivateLanIpv4('8.8.8.8'), false);
    assert.equal(isPrivateLanIpv4('127.0.0.1'), false);
    assert.equal(isPrivateLanIpv4('169.254.1.10'), false);
    assert.equal(isPrivateLanIpv4('172.32.0.1'), false);
    assert.equal(isPrivateLanIpv4('192.168.01.1'), false);

    assert.equal(encodeIpLabel('192.168.1.42'), '192-168-1-42');
    assert.equal(encodeIpLabel('8.8.8.8'), null);
    assert.equal(decodeIpLabel('192-168-1-42'), '192.168.1.42');
    assert.equal(decodeIpLabel('8-8-8-8'), null);

    const parsed = parseLanDnsQuery(
      '192-168-1-42.a1b2c3d4e5f67890.lan.airbridge',
    );
    assert.deepEqual(parsed, {
      kind: 'lan_host',
      hostId: 'a1b2c3d4e5f67890',
      ip: '192.168.1.42',
      ipLabel: '192-168-1-42',
      fqdn: '192-168-1-42.a1b2c3d4e5f67890.lan.airbridge',
    });

    assert.equal(
      parseLanDnsQuery('8-8-8-8.a1b2c3d4e5f67890.lan.airbridge'),
      null,
    );
    assert.equal(
      buildTrustedLanHostname('192.168.1.42', 'a1b2c3d4e5f67890'),
      '192-168-1-42.a1b2c3d4e5f67890.lan.airbridge',
    );
    assert.equal(
      buildTrustedLanUrl('192.168.1.42', 5443, 'a1b2c3d4e5f67890'),
      'https://192-168-1-42.a1b2c3d4e5f67890.lan.airbridge:5443',
    );
  });

  it('serves UDP DNS A and ephemeral _acme-challenge TXT records and enforces rate limits & CSR checks', async () => {
    const testCa = createTestCa();
    const observedChallenges = [];
    const service = createLanDnsAcmeService({
      baseDomain: 'lan.airbridge',
      maxRequestsPerIp: 2,
      maxRequestsPerHost: 2,
      issueCertificateWithDns01: async ({
        csrDer,
        wildcardDomain,
        challengeFqdn,
        challengeToken,
      }) => {
        // Verify ephemeral TXT record is live in DNS during issuance
        const liveTxt = service.getChallengeTxt(challengeFqdn);
        assert.equal(liveTxt, challengeToken);
        observedChallenges.push(challengeFqdn);
        return testCa.signWildcardCert(csrDer, wildcardDomain);
      },
    });

    const info = await service.start();
    activeCleanups.push(() => service.stop());

    const hostId = 'a1b2c3d4e5f67890';
    // 1. UDP A query for valid private LAN IP label
    const aRes = await sendUdpDnsQuery(
      info.dnsPort,
      info.dnsHost,
      `192-168-1-42.${hostId}.lan.airbridge`,
      1,
    );
    assert.equal(aRes.rcode, 0);
    assert.equal(aRes.ancount, 1);
    const ipBytes = aRes.msg.subarray(aRes.msg.length - 4);
    assert.deepEqual([...ipBytes], [192, 168, 1, 42]);

    // 2. UDP A query for public IP label -> NXDOMAIN (3)
    const pubRes = await sendUdpDnsQuery(
      info.dnsPort,
      info.dnsHost,
      `8-8-8-8.${hostId}.lan.airbridge`,
      1,
    );
    assert.equal(pubRes.rcode, 3);
    assert.equal(pubRes.ancount, 0);

    // 3. Rejects any payload containing a private key
    const { csrPem, keyPem } = generateCsrInProcess(
      `*.${hostId}.lan.airbridge`,
    );
    const keyReject = await fetch(`${info.httpUrl}/v1/certificates/issue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hostId, csrPem, privateKey: keyPem }),
    });
    assert.equal(keyReject.status, 400);

    // 4. Rejects CSR for mismatched hostId
    const mismatchRes = await fetch(`${info.httpUrl}/v1/certificates/issue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hostId: 'ffffffffffffffff', csrPem }),
    });
    assert.equal(mismatchRes.status, 400);

    // 5. Issues certificate via DNS-01 and cleans up ephemeral TXT record afterward
    const issue1 = await fetch(`${info.httpUrl}/v1/certificates/issue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hostId, csrPem }),
    });
    assert.equal(issue1.status, 200);
    const body1 = await issue1.json();
    assert.equal(body1.ok, true);
    assert.equal(body1.wildcardDomain, `*.${hostId}.lan.airbridge`);
    assert.ok(body1.certPem.includes('BEGIN CERTIFICATE'));
    assert.equal(observedChallenges.length, 1);
    assert.equal(service.getChallengeTxt(observedChallenges[0]), null);

    // 6. Rate limits after maxRequestsPerIp (2)
    const issue2 = await fetch(`${info.httpUrl}/v1/certificates/issue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hostId, csrPem }),
    });
    assert.equal(issue2.status, 200);

    const issue3 = await fetch(`${info.httpUrl}/v1/certificates/issue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hostId, csrPem }),
    });
    assert.equal(issue3.status, 429);
    assert.ok(issue3.headers.get('retry-after'));
  });

  it('provisions, caches, serves via SNI, and reloads public-CA cert without sending private key', async () => {
    const sslDir = makeTempDir();
    const testCa = createTestCa();
    let issueCalls = 0;

    const service = createLanDnsAcmeService({
      baseDomain: 'lan.airbridge',
      issueCertificateWithDns01: async ({ csrDer, wildcardDomain }) => {
        issueCalls += 1;
        return testCa.signWildcardCert(csrDer, wildcardDomain, 90);
      },
    });
    const serviceInfo = await service.start();
    activeCleanups.push(() => service.stop());

    const manager = createAcmeLanCertManager({
      sslDir,
      baseDomain: 'lan.airbridge',
      serviceUrl: serviceInfo.httpUrl,
      resolve4: async (hostname) => {
        if (hostname.startsWith('192-168-1-42.')) return ['192.168.1.42'];
        throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
      },
    });
    activeCleanups.push(() => manager.stop());

    const status = await manager.provisionInBackground('192.168.1.42');
    assert.equal(status.status, 'active');
    assert.equal(status.active, true);
    assert.equal(status.dnsReachable, true);
    assert.equal(status.dnsRebindingBlocked, false);
    assert.equal(issueCalls, 1);
    assert.match(
      status.hostname,
      /^192-168-1-42\.[a-f0-9]{16}\.lan\.airbridge$/,
    );

    // Verify private key exists locally with strict permissions
    const keyPath = path.join(sslDir, 'acme-key.pem');
    assert.equal(fs.existsSync(keyPath), true);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(keyPath).mode & 0o777, 0o600);
    }

    // Verify SNICallback serves public-CA wildcard cert for trusted hostname
    // and self-signed cert for raw IP / fallback
    const selfSignedCreds = ensureSelfSignedCert(['192.168.1.42'], {
      sslDir,
      hostname: 'test-host',
    });
    const httpsSrv = https.createServer(
      {
        ...selfSignedCreds,
        SNICallback: manager.createSniCallback(selfSignedCreds),
      },
      (_req, res) => {
        res.writeHead(200);
        res.end('ok');
      },
    );
    await new Promise((resolve) => httpsSrv.listen(0, '127.0.0.1', resolve));
    activeCleanups.push(
      () =>
        new Promise((resolve) => {
          httpsSrv.closeAllConnections?.();
          httpsSrv.close(resolve);
        }),
    );
    const httpsPort = httpsSrv.address().port;

    const trustedCertSubject = await new Promise((resolve, reject) => {
      const sock = tls.connect(
        {
          host: '127.0.0.1',
          port: httpsPort,
          servername: status.hostname,
          ca: testCa.caCertPem,
        },
        () => {
          const peerCert = sock.getPeerCertificate();
          sock.end();
          resolve(peerCert.subject?.CN || '');
        },
      );
      sock.once('error', reject);
    });
    assert.equal(trustedCertSubject, status.wildcardDomain);

    const fallbackCertSubject = await new Promise((resolve, reject) => {
      const sock = tls.connect(
        {
          host: '127.0.0.1',
          port: httpsPort,
          servername: 'localhost',
          ca: selfSignedCreds.cert,
        },
        () => {
          const peerCert = sock.getPeerCertificate();
          sock.end();
          resolve(peerCert.subject?.CN || '');
        },
      );
      sock.once('error', reject);
    });
    assert.equal(fallbackCertSubject, 'AirBridge Local');

    // Reloading a second manager from the same sslDir reuses cached cert without re-issuing
    const manager2 = createAcmeLanCertManager({
      sslDir,
      baseDomain: 'lan.airbridge',
      serviceUrl: serviceInfo.httpUrl,
      resolve4: async () => ['192.168.1.42'],
    });
    activeCleanups.push(() => manager2.stop());
    const status2 = await manager2.provisionInBackground('192.168.1.42');
    assert.equal(status2.active, true);
    assert.equal(issueCalls, 1);
  });

  it('detects offline ACME service and router DNS rebinding protection and falls back cleanly', async () => {
    const sslDir1 = makeTempDir();
    const offlineManager = createAcmeLanCertManager({
      sslDir: sslDir1,
      baseDomain: 'lan.airbridge',
      serviceUrl: 'http://127.0.0.1:1',
      fetchImpl: async () => {
        throw new Error('ECONNREFUSED');
      },
      resolve4: async () => {
        throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
      },
    });
    activeCleanups.push(() => offlineManager.stop());

    const offlineStatus =
      await offlineManager.provisionInBackground('192.168.1.42');
    assert.equal(offlineStatus.active, false);
    assert.equal(offlineStatus.status, 'fallback');
    assert.equal(offlineStatus.fallbackReason, 'acme_unreachable');

    // Router DNS rebinding protection: ACME succeeds, but DNS resolves to 0.0.0.0 or ENODATA
    const sslDir2 = makeTempDir();
    const testCa = createTestCa();
    const service = createLanDnsAcmeService({
      baseDomain: 'lan.airbridge',
      issueCertificateWithDns01: async ({ csrDer, wildcardDomain }) =>
        testCa.signWildcardCert(csrDer, wildcardDomain, 90),
    });
    const serviceInfo = await service.start();
    activeCleanups.push(() => service.stop());

    const rebindManager = createAcmeLanCertManager({
      sslDir: sslDir2,
      baseDomain: 'lan.airbridge',
      serviceUrl: serviceInfo.httpUrl,
      resolve4: async () => ['0.0.0.0'], // Typical router DNS rebinding rewrite
    });
    activeCleanups.push(() => rebindManager.stop());

    const rebindStatus =
      await rebindManager.provisionInBackground('192.168.1.42');
    assert.equal(rebindStatus.active, false);
    assert.equal(rebindStatus.status, 'fallback');
    assert.equal(rebindStatus.dnsRebindingBlocked, true);
    assert.equal(rebindStatus.fallbackReason, 'dns_rebinding_blocked');
  });

  it('allows valid trusted LAN HTTPS origins and exposes trusted HTTPS metadata in /api/info', async () => {
    const hostId = 'a1b2c3d4e5f67890';
    setTrustedLanDomainSuffix(`.${hostId}.lan.airbridge`);

    assert.equal(
      isAllowedBrowserOrigin(
        {
          headers: {
            origin: `https://192-168-1-42.${hostId}.lan.airbridge:5443`,
          },
        },
        { httpPort: 5050, httpsPort: 5443 },
      ),
      true,
    );
    // Reject HTTP on trusted domain
    assert.equal(
      isAllowedBrowserOrigin(
        {
          headers: {
            origin: `http://192-168-1-42.${hostId}.lan.airbridge:5050`,
          },
        },
        { httpPort: 5050, httpsPort: 5443 },
      ),
      false,
    );
    // Reject public IP label
    assert.equal(
      isAllowedBrowserOrigin(
        {
          headers: {
            origin: `https://8-8-8-8.${hostId}.lan.airbridge:5443`,
          },
        },
        { httpPort: 5050, httpsPort: 5443 },
      ),
      false,
    );

    const app = express();
    app.use(
      '/api',
      createInfoRouter({
        getNetworkIps: () => ({
          primaryIp: '192.168.1.42',
          allIps: [{ interface: 'en0', address: '192.168.1.42', isWifi: true }],
        }),
        PORT: 5050,
        getHttpPort: () => 5050,
        getHttpsPort: () => 5443,
        getCertInfo: () => ({ fingerprint256: 'AA:BB:CC' }),
        getTlsStatus: () => ({ status: 'ready', generator: 'openssl' }),
        getTrustedTlsInfo: (ip) => ({
          status: 'active',
          active: true,
          hostname: buildTrustedLanHostname(ip, hostId, 'lan.airbridge'),
          wildcardDomain: `*.${hostId}.lan.airbridge`,
          issuer: 'ACME Public CA',
          validTo: '2027-01-01T00:00:00.000Z',
          dnsReachable: true,
          dnsRebindingBlocked: false,
          fallbackReason: null,
        }),
        getSanitizedHostname: () => 'MacBook-Pro',
        isWindows: false,
        isMac: true,
        isLinux: false,
        getSanitizedDownloadsDir: () => '~/Downloads',
        getUniqueDevices: () => [],
        stateStore: {
          getState: () => ({ officeSecurity: { enabled: false } }),
        },
      }),
    );

    const srv = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => srv.once('listening', resolve));
    activeCleanups.push(
      () =>
        new Promise((resolve) => {
          srv.closeAllConnections?.();
          srv.close(resolve);
        }),
    );
    const port = srv.address().port;

    const res = await fetch(`http://127.0.0.1:${port}/api/info`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.trustedHttpsActive, true);
    assert.equal(body.trustedHostname, `192-168-1-42.${hostId}.lan.airbridge`);
    assert.equal(
      body.trustedHttpsUrl,
      `https://192-168-1-42.${hostId}.lan.airbridge:5443`,
    );
    assert.equal(body.tls.trustedHttps.status, 'active');
    assert.equal(body.tls.trustedHttps.active, true);
    assert.equal(body.tls.trustedHttps.issuer, 'ACME Public CA');
  });
});
