'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { PassThrough, Writable } = require('node:stream');

const { parseArgs, getHelpText } = require('../lib/args');
const { upsertHostProfile } = require('../lib/hostProfiles');
const {
  MAX_PICKER_DISCOVERY_MS,
  isIpv4Address,
  parseIpv4Target,
  shouldOpenSendPicker,
  resolveHostTargetsFromTo,
  resolvePeerRecipients,
  collectPickerChoices,
  runSendTargetPicker,
} = require('../lib/picker');
const { copyTextToOsClipboard } = require('../lib/qr');
const { runCli } = require('../airbridge');

const TMP_ROOT = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-cli-picker-test-'),
);

after(() => {
  try {
    fs.rmSync(TMP_ROOT, { recursive: true, force: true });
  } catch {}
});

function createCaptureStream({ isTTY = false } = {}) {
  const chunks = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.from(chunk));
      callback();
    },
  });
  stream.isTTY = isTTY;
  stream.getText = () => Buffer.concat(chunks).toString('utf8');
  return stream;
}

function createFakeStdin({ isTTY = false, data = null } = {}) {
  const stream = new PassThrough();
  stream.isTTY = isTTY;
  if (data !== null) {
    stream.end(data);
  }
  return stream;
}

function startMockUploadServer() {
  const receivedUploads = [];
  const srv = http.createServer((req, res) => {
    const reqUrl = new URL(req.url, 'http://127.0.0.1');

    if (reqUrl.pathname === '/api/info' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          hostname: 'studio-mac.local',
          primaryIp: '127.0.0.1',
          allIps: ['127.0.0.1'],
          platform: 'darwin',
          port: srv.address().port,
          url: `http://127.0.0.1:${srv.address().port}`,
          officeSecurity: { enabled: false },
          roomSettings: { roomName: 'Studio Room' },
        }),
      );
      return;
    }

    if (reqUrl.pathname === '/api/upload' && req.method === 'POST') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8');
        const recipientsMatch = rawBody.match(
          /name="recipients"\r\n\r\n([^\r\n]+)/,
        );
        let recipients = null;
        if (recipientsMatch) {
          try {
            recipients = JSON.parse(recipientsMatch[1]);
          } catch {
            recipients = recipientsMatch[1];
          }
        }
        receivedUploads.push({
          url: req.url,
          recipients,
          bodyLength: rawBody.length,
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            files: [{ name: 'report.pdf', size: 12 }],
          }),
        );
      });
      return;
    }

    if (reqUrl.pathname === '/api/share-links' && req.method === 'POST') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'lnk_copy_1',
            token: 'tok_copy_1',
            sharePath: '/s/tok_copy_1',
            expiresIn: '1h',
            requirePin: false,
          }),
        );
      });
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });

  return new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      resolve({
        port,
        baseUrl: `http://127.0.0.1:${port}`,
        receivedUploads,
        close: () =>
          new Promise((r) => {
            srv.closeAllConnections?.();
            srv.close(() => r());
          }),
      });
    });
  });
}

describe('CLI send picker & targeting argument parsing', () => {
  it('parses --no-interactive and --copy and documents them in help text', () => {
    const defaults = parseArgs(['send', 'report.pdf'], {});
    assert.equal(defaults.interactive, true);
    assert.equal(defaults.copy, false);

    const parsed = parseArgs(
      ['send', 'report.pdf', '--no-interactive', '--qr', '--copy'],
      {},
    );
    assert.equal(parsed.interactive, false);
    assert.equal(parsed.qr, true);
    assert.equal(parsed.copy, true);

    const help = getHelpText();
    assert.match(help, /--no-interactive/);
    assert.match(help, /--copy/);
    assert.match(help, /--to, --target, --device/);
  });

  it('validates IPv4 targets with and without explicit ports', () => {
    assert.equal(isIpv4Address('192.168.1.42'), true);
    assert.equal(isIpv4Address('999.1.1.1'), false);
    assert.equal(isIpv4Address('MacBook Pro'), false);

    assert.deepEqual(parseIpv4Target('192.168.1.42', 5050), {
      host: '192.168.1.42',
      port: 5050,
      baseUrl: 'http://192.168.1.42:5050',
      portExplicit: false,
    });
    assert.deepEqual(parseIpv4Target('192.168.1.42:6060', 5050), {
      host: '192.168.1.42',
      port: 6060,
      baseUrl: 'http://192.168.1.42:6060',
      portExplicit: true,
    });
    assert.equal(parseIpv4Target('studio', 5050), null);
  });
});

describe('shouldOpenSendPicker gating rules', () => {
  it('triggers only in interactive TTY without --json, --no-interactive, stdin mode, or explicit target flags', () => {
    const ttyIn = { isTTY: true };
    const ttyOut = { isTTY: true };
    const nonTty = { isTTY: false };

    const plain = parseArgs(['send', 'report.pdf'], {});
    assert.equal(
      shouldOpenSendPicker(plain, {
        stdin: ttyIn,
        stderr: ttyOut,
        isStdinMode: false,
      }),
      true,
    );

    // Non-TTY stdin or stderr
    assert.equal(
      shouldOpenSendPicker(plain, {
        stdin: nonTty,
        stderr: ttyOut,
        isStdinMode: false,
      }),
      false,
    );
    assert.equal(
      shouldOpenSendPicker(plain, {
        stdin: ttyIn,
        stderr: nonTty,
        isStdinMode: false,
      }),
      false,
    );

    // Stdin pipe mode
    assert.equal(
      shouldOpenSendPicker(plain, {
        stdin: ttyIn,
        stderr: ttyOut,
        isStdinMode: true,
      }),
      false,
    );

    // --json and --no-interactive
    assert.equal(
      shouldOpenSendPicker(parseArgs(['send', 'report.pdf', '--json'], {}), {
        stdin: ttyIn,
        stderr: ttyOut,
      }),
      false,
    );
    assert.equal(
      shouldOpenSendPicker(
        parseArgs(['send', 'report.pdf', '--no-interactive'], {}),
        { stdin: ttyIn, stderr: ttyOut },
      ),
      false,
    );

    // Explicit host / url / host-alias / port / to flags
    for (const argv of [
      ['send', 'report.pdf', '--host', '192.168.1.20'],
      ['send', 'report.pdf', '--url', 'http://192.168.1.20:5050'],
      ['send', 'report.pdf', '--host-alias', 'studio'],
      ['send', 'report.pdf', '--port', '5051'],
      ['send', 'report.pdf', '--to', 'MacBook Pro'],
      ['send', 'report.pdf', '--target', '192.168.1.42'],
      ['send', 'report.pdf', '--device', 'dev_1'],
    ]) {
      assert.equal(
        shouldOpenSendPicker(parseArgs(argv, {}), {
          stdin: ttyIn,
          stderr: ttyOut,
        }),
        false,
        `Expected picker disabled for: ${argv.join(' ')}`,
      );
    }

    // Explicit env host overrides
    for (const env of [
      { AIRBRIDGE_URL: 'http://192.168.1.20:5050' },
      { AIRBRIDGE_HOST: '192.168.1.20' },
      { AIRBRIDGE_HOST_ALIAS: 'studio' },
    ]) {
      assert.equal(
        shouldOpenSendPicker(parseArgs(['send', 'report.pdf'], env), {
          stdin: ttyIn,
          stderr: ttyOut,
        }),
        false,
      );
    }
  });
});

describe('Picker discovery, choice building, and prompt interaction', () => {
  it('bounds discovery wait time to <= 1500 ms and lists discovered hosts, saved profiles, connected peers, and local loopback', async () => {
    const configPath = path.join(TMP_ROOT, 'picker-hosts.json');
    upsertHostProfile(
      {
        alias: 'office',
        baseUrl: 'http://192.168.1.30:5050',
        hostname: 'office.local',
      },
      { configPath },
    );

    let seenTimeoutMs = null;
    const choices = await collectPickerChoices({
      parsed: parseArgs(['send', 'report.pdf'], {}),
      profileOptions: { configPath },
      defaultPort: 5050,
      discoveryTimeoutMs: 5000, // Should be clamped to <= 1500
      discoverHostsImpl: async (opts) => {
        seenTimeoutMs = opts.timeoutMs;
        return {
          hosts: [
            {
              displayName: 'Studio Mac',
              roomName: 'Design Room',
              hostname: 'studio-mac.local',
              ip: '192.168.1.20',
              port: 5050,
              baseUrl: 'http://192.168.1.20:5050',
              reachable: true,
            },
          ],
        };
      },
      probeImpl: async () => ({ status: 'unreachable' }),
      fetchPeersImpl: async ({ baseUrl }) => {
        if (baseUrl === 'http://192.168.1.20:5050') {
          return {
            peers: [
              {
                id: 'dev_mbp',
                name: 'MacBook Pro',
                os: 'macOS',
                ip: '192.168.1.42',
              },
            ],
          };
        }
        return { peers: [] };
      },
    });

    assert.ok(seenTimeoutMs <= MAX_PICKER_DISCOVERY_MS);
    assert.equal(choices.length, 4);
    assert.equal(choices[0].kind, 'discovered');
    assert.match(choices[0].label, /Studio Mac.*Design Room.*192\.168\.1\.20/);
    assert.equal(choices[1].kind, 'saved');
    assert.match(choices[1].label, /office.*192\.168\.1\.30/);
    assert.equal(choices[2].kind, 'peer');
    assert.match(choices[2].label, /MacBook Pro.*macOS.*192\.168\.1\.42/);
    assert.deepEqual(choices[2].recipients, ['dev_mbp']);
    assert.equal(choices[3].kind, 'local');
    assert.match(choices[3].label, /127\.0\.0\.1:5050/);
  });

  it('auto-skips prompting when only local loopback is available', async () => {
    const configPath = path.join(TMP_ROOT, 'empty-hosts.json');
    let prompted = false;
    const result = await runSendTargetPicker({
      parsed: parseArgs(['send', 'report.pdf'], {}),
      profileOptions: { configPath },
      defaultPort: 5050,
      discoverHostsImpl: async () => ({ hosts: [] }),
      probeImpl: async () => ({ status: 'unreachable' }),
      fetchPeersImpl: async () => ({ peers: [] }),
      promptLineImpl: async () => {
        prompted = true;
        return '1';
      },
    });
    assert.equal(prompted, false);
    assert.equal(result.skipped, true);
    assert.equal(result.choice.kind, 'local');
  });

  it('retries on invalid selection and supports cancelling with q', async () => {
    const configPath = path.join(TMP_ROOT, 'cancel-hosts.json');
    upsertHostProfile(
      { alias: 'studio', baseUrl: 'http://192.168.1.20:5050' },
      { configPath },
    );

    const stderr = createCaptureStream({ isTTY: true });
    const answers = ['99', 'q'];
    const result = await runSendTargetPicker({
      parsed: parseArgs(['send', 'report.pdf'], {}),
      profileOptions: { configPath },
      defaultPort: 5050,
      stderr,
      discoverHostsImpl: async () => ({ hosts: [] }),
      probeImpl: async () => ({ status: 'unreachable' }),
      fetchPeersImpl: async () => ({ peers: [] }),
      promptLineImpl: async () => answers.shift(),
    });
    assert.equal(result.cancelled, true);
    assert.match(stderr.getText(), /Invalid selection "99"/);
  });
});

describe('Target resolution for --to (IPv4, saved host alias, peer name, ambiguity)', () => {
  it('resolves LAN IPv4 address and saved host alias without requiring --host', () => {
    const configPath = path.join(TMP_ROOT, 'to-alias-hosts.json');
    upsertHostProfile(
      {
        alias: 'studio',
        baseUrl: 'http://192.168.1.20:5050',
        pin: '4242',
      },
      { configPath },
    );

    const ipParsed = parseArgs(['send', 'app.zip', '--to', '192.168.1.42'], {});
    const ipRes = resolveHostTargetsFromTo(ipParsed.recipients, {
      parsed: ipParsed,
      profileOptions: { configPath },
    });
    assert.equal(ipRes.hostTarget.baseUrl, 'http://192.168.1.42:5050');
    assert.equal(ipRes.hostTarget.disableAutoStart, true);
    assert.deepEqual(ipRes.remainingRecipients, []);

    const aliasParsed = parseArgs(['send', 'app.zip', '--to', 'STUDIO'], {});
    const aliasRes = resolveHostTargetsFromTo(aliasParsed.recipients, {
      parsed: aliasParsed,
      profileOptions: { configPath },
    });
    assert.equal(aliasRes.hostTarget.baseUrl, 'http://192.168.1.20:5050');
    assert.equal(aliasRes.hostTarget.pin, '4242');
    assert.equal(aliasRes.hostTarget.hostAlias, 'studio');
    assert.deepEqual(aliasRes.remainingRecipients, []);

    const conflictParsed = parseArgs(
      ['send', 'app.zip', '--to', '192.168.1.42', '--to', 'studio'],
      {},
    );
    assert.throws(
      () =>
        resolveHostTargetsFromTo(conflictParsed.recipients, {
          parsed: conflictParsed,
          profileOptions: { configPath },
        }),
      /Cannot target multiple hosts/i,
    );
  });

  it('resolves peer display names case-insensitively and handles ambiguous matches in TTY and non-TTY modes', async () => {
    const peers = [
      { id: 'dev_111', name: 'MacBook Pro', os: 'macOS', ip: '192.168.1.41' },
      { id: 'dev_222', name: 'MacBook Pro', os: 'macOS', ip: '192.168.1.42' },
      { id: 'dev_333', name: 'Pixel 8', os: 'Android', ip: '192.168.1.43' },
    ];

    // Unique case-insensitive peer name
    const uniqueRes = await resolvePeerRecipients(['pixel 8'], {
      peers,
      interactive: false,
    });
    assert.equal(uniqueRes.cancelled, false);
    assert.deepEqual(uniqueRes.recipients, ['dev_333']);

    // Exact device ID
    const idRes = await resolvePeerRecipients(['dev_111'], {
      peers,
      interactive: false,
    });
    assert.deepEqual(idRes.recipients, ['dev_111']);

    // Ambiguous peer name in non-TTY -> throws descriptive error listing names, IPs, and IDs
    await assert.rejects(
      () =>
        resolvePeerRecipients(['macbook pro'], {
          peers,
          interactive: false,
        }),
      (err) => {
        assert.match(err.message, /Ambiguous target "macbook pro"/i);
        assert.match(err.message, /192\.168\.1\.41.*dev_111/);
        assert.match(err.message, /192\.168\.1\.42.*dev_222/);
        return true;
      },
    );

    // Ambiguous peer name in TTY -> prompts and resolves chosen peer ID
    const stderr = createCaptureStream({ isTTY: true });
    const ttyRes = await resolvePeerRecipients(['macbook pro'], {
      peers,
      interactive: true,
      stderr,
      promptLineImpl: async () => '2',
    });
    assert.equal(ttyRes.cancelled, false);
    assert.deepEqual(ttyRes.recipients, ['dev_222']);
    assert.match(stderr.getText(), /Multiple connected peers match/);
    assert.match(stderr.getText(), /dev_111/);
    assert.match(stderr.getText(), /dev_222/);
  });
});

describe('OS clipboard copy helper for --qr --copy', () => {
  it('invokes platform clipboard tools and falls back cleanly when unavailable', () => {
    const calls = [];
    const mockSpawn = (cmd, args, opts) => {
      calls.push({ cmd, args, input: opts.input });
      if (cmd === 'pbcopy' || cmd === 'clip' || cmd === 'wl-copy') {
        return { status: 0, error: null };
      }
      if (cmd === 'xclip') {
        const err = new Error('not found');
        err.code = 'ENOENT';
        return { status: null, error: err };
      }
      if (cmd === 'xsel') {
        return { status: 0, error: null };
      }
      return { status: 1, stderr: 'failed' };
    };

    const mac = copyTextToOsClipboard('http://192.168.1.20:5050/s/abc', {
      platform: 'darwin',
      spawnSyncImpl: mockSpawn,
    });
    assert.deepEqual(mac, { copied: true, tool: 'pbcopy', error: null });

    const win = copyTextToOsClipboard('http://192.168.1.20:5050/s/abc', {
      platform: 'win32',
      spawnSyncImpl: mockSpawn,
    });
    assert.deepEqual(win, { copied: true, tool: 'clip', error: null });

    const linuxX11 = copyTextToOsClipboard('http://192.168.1.20:5050/s/abc', {
      platform: 'linux',
      env: {},
      spawnSyncImpl: mockSpawn,
    });
    assert.deepEqual(linuxX11, { copied: true, tool: 'xsel', error: null });

    const linuxWayland = copyTextToOsClipboard(
      'http://192.168.1.20:5050/s/abc',
      {
        platform: 'linux',
        env: { WAYLAND_DISPLAY: 'wayland-0' },
        spawnSyncImpl: mockSpawn,
      },
    );
    assert.deepEqual(linuxWayland, {
      copied: true,
      tool: 'wl-copy',
      error: null,
    });

    const missing = copyTextToOsClipboard('http://192.168.1.20:5050/s/abc', {
      platform: 'linux',
      env: {},
      spawnSyncImpl: () => {
        const err = new Error('not found');
        err.code = 'ENOENT';
        return { status: null, error: err };
      },
    });
    assert.equal(missing.copied, false);
    assert.equal(missing.tool, null);
    assert.ok(missing.error);
  });
});

describe('End-to-end CLI send picker, --to targeting, and --qr --copy integration', () => {
  it('opens interactive picker in TTY, lets user pick a connected peer, and uploads with resolved peer ID', async () => {
    const srv = await startMockUploadServer();
    const filePath = path.join(TMP_ROOT, 'report.pdf');
    fs.writeFileSync(filePath, 'hello report');
    const configPath = path.join(TMP_ROOT, 'e2e-picker-hosts.json');

    try {
      const stdout = createCaptureStream({ isTTY: true });
      const stderr = createCaptureStream({ isTTY: true });
      const stdin = createFakeStdin({ isTTY: true });

      const exitCode = await runCli(['send', filePath], {
        stdout,
        stderr,
        stdin,
        env: {},
        hostsConfigPath: configPath,
        disableLocalStage: true,
        pickerDiscoveryTimeoutMs: 100,
        discoverHostsImpl: async () => ({
          hosts: [
            {
              displayName: 'Studio Mac',
              roomName: 'Studio Room',
              hostname: 'studio-mac.local',
              ip: '127.0.0.1',
              port: srv.port,
              baseUrl: srv.baseUrl,
              reachable: true,
            },
          ],
        }),
        fetchPeersImpl: async () => ({
          peers: [
            {
              id: 'dev_mbp_99',
              name: 'MacBook Pro',
              os: 'macOS',
              ip: '192.168.1.42',
            },
          ],
        }),
        // Choice 1 = Studio Mac [LAN], Choice 2 = MacBook Pro (peer), Choice 3 = Local
        promptLineImpl: async () => '2',
      });

      assert.equal(exitCode, 0, stderr.getText());
      assert.match(stderr.getText(), /Select a target to send to:/);
      assert.match(stderr.getText(), /Studio Mac.*Studio Room/);
      assert.match(stderr.getText(), /MacBook Pro/);
      assert.match(stderr.getText(), /127\.0\.0\.1:5050/);
      assert.equal(srv.receivedUploads.length, 1);
      assert.deepEqual(srv.receivedUploads[0].recipients, ['dev_mbp_99']);
    } finally {
      await srv.close();
    }
  });

  it('resolves --to "<peer-name>" via fetchPeers and restricts upload to that peer', async () => {
    const srv = await startMockUploadServer();
    const filePath = path.join(TMP_ROOT, 'report-peer.pdf');
    fs.writeFileSync(filePath, 'hello peer');
    const configPath = path.join(TMP_ROOT, 'e2e-peer-hosts.json');

    try {
      const stdout = createCaptureStream();
      const stderr = createCaptureStream();

      const exitCode = await runCli(
        ['send', filePath, '--url', srv.baseUrl, '--to', 'macbook pro'],
        {
          stdout,
          stderr,
          stdin: createFakeStdin({ isTTY: false }),
          env: {},
          hostsConfigPath: configPath,
          disableLocalStage: true,
          fetchPeersImpl: async () => ({
            peers: [
              {
                id: 'dev_mac_42',
                name: 'MacBook Pro',
                os: 'macOS',
                ip: '192.168.1.42',
              },
            ],
          }),
        },
      );

      assert.equal(exitCode, 0, stderr.getText());
      assert.equal(srv.receivedUploads.length, 1);
      assert.deepEqual(srv.receivedUploads[0].recipients, ['dev_mac_42']);
    } finally {
      await srv.close();
    }
  });

  it('targets http://192.168.1.42:5050 directly when running send --to 192.168.1.42', async () => {
    const filePath = path.join(TMP_ROOT, 'report-ip.pdf');
    fs.writeFileSync(filePath, 'hello lan ip');
    const configPath = path.join(TMP_ROOT, 'e2e-ip-hosts.json');

    const probedUrls = [];
    const fetchedUrls = [];
    const stdout = createCaptureStream();
    const stderr = createCaptureStream();

    const exitCode = await runCli(
      ['send', filePath, '--to', '192.168.1.42', '--no-autostart'],
      {
        stdout,
        stderr,
        stdin: createFakeStdin({ isTTY: false }),
        env: {},
        hostsConfigPath: configPath,
        disableLocalStage: true,
        probeImpl: async (url) => {
          probedUrls.push(url);
          return {
            status: 'ready',
            info: { hostname: 'lan-host.local', port: 5050 },
          };
        },
        fetchImpl: async (url) => {
          fetchedUrls.push(url);
          return new Response(
            JSON.stringify({
              ok: true,
              files: [{ name: 'report-ip.pdf', size: 12 }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        },
      },
    );

    assert.equal(exitCode, 0, stderr.getText());
    assert.ok(probedUrls.includes('http://192.168.1.42:5050'));
    assert.ok(
      fetchedUrls.some((u) =>
        u.startsWith('http://192.168.1.42:5050/api/upload'),
      ),
    );
  });

  it('never opens picker with --no-interactive or piped stdin and preserves fallback', async () => {
    const srv = await startMockUploadServer();
    const filePath = path.join(TMP_ROOT, 'report-nonint.pdf');
    fs.writeFileSync(filePath, 'hello fallback');
    const configPath = path.join(TMP_ROOT, 'e2e-nonint-hosts.json');
    upsertHostProfile(
      { alias: 'default-srv', baseUrl: srv.baseUrl, setDefault: true },
      { configPath },
    );

    try {
      let discoverCalled = false;
      const stdout1 = createCaptureStream({ isTTY: true });
      const stderr1 = createCaptureStream({ isTTY: true });

      const code1 = await runCli(['send', filePath, '--no-interactive'], {
        stdout: stdout1,
        stderr: stderr1,
        stdin: createFakeStdin({ isTTY: true }),
        env: {},
        hostsConfigPath: configPath,
        disableLocalStage: true,
        discoverHostsImpl: async () => {
          discoverCalled = true;
          return { hosts: [] };
        },
      });

      assert.equal(code1, 0, stderr1.getText());
      assert.equal(discoverCalled, false);
      assert.equal(srv.receivedUploads.length, 1);

      // Piped stdin
      const stdout2 = createCaptureStream();
      const stderr2 = createCaptureStream();
      const code2 = await runCli(['send', '-', '--name', 'pipe.txt'], {
        stdout: stdout2,
        stderr: stderr2,
        stdin: createFakeStdin({ isTTY: false, data: 'piped data' }),
        env: {},
        hostsConfigPath: configPath,
        disableLocalStage: true,
        discoverHostsImpl: async () => {
          discoverCalled = true;
          return { hosts: [] };
        },
      });

      assert.equal(code2, 0, stderr2.getText());
      assert.equal(discoverCalled, false);
      assert.equal(srv.receivedUploads.length, 2);
    } finally {
      await srv.close();
    }
  });

  it('copies share URL on send --qr --copy and falls back cleanly if clipboard utility is missing', async () => {
    const srv = await startMockUploadServer();
    const filePath = path.join(TMP_ROOT, 'report-qr.pdf');
    fs.writeFileSync(filePath, 'hello qr copy');
    const configPath = path.join(TMP_ROOT, 'e2e-qr-hosts.json');

    try {
      let copiedText = null;
      const stdoutOk = createCaptureStream();
      const stderrOk = createCaptureStream();
      const codeOk = await runCli(
        ['send', filePath, '--url', srv.baseUrl, '--qr', '--copy'],
        {
          stdout: stdoutOk,
          stderr: stderrOk,
          stdin: createFakeStdin({ isTTY: false }),
          env: {},
          hostsConfigPath: configPath,
          disableLocalStage: true,
          qrModule: null,
          platform: 'darwin',
          spawnSyncImpl: (_cmd, _args, opts) => {
            copiedText = opts.input;
            return { status: 0, error: null };
          },
        },
      );

      assert.equal(codeOk, 0, stderrOk.getText());
      assert.equal(copiedText, `${srv.baseUrl}/s/tok_copy_1`);
      assert.match(stdoutOk.getText(), /Copied share link to clipboard\./);

      // Missing clipboard tool -> exits 0 with warning on stderr
      const stdoutWarn = createCaptureStream();
      const stderrWarn = createCaptureStream();
      const codeWarn = await runCli(
        ['send', filePath, '--url', srv.baseUrl, '--qr', '--copy'],
        {
          stdout: stdoutWarn,
          stderr: stderrWarn,
          stdin: createFakeStdin({ isTTY: false }),
          env: {},
          hostsConfigPath: configPath,
          disableLocalStage: true,
          qrModule: null,
          platform: 'linux',
          spawnSyncImpl: () => {
            const err = new Error('not found');
            err.code = 'ENOENT';
            return { status: null, error: err };
          },
        },
      );

      assert.equal(codeWarn, 0);
      assert.match(stdoutWarn.getText(), /Share link:/);
      assert.match(
        stderrWarn.getText(),
        /Warning: Could not copy share link to clipboard/,
      );
    } finally {
      await srv.close();
    }
  });

  it('disambiguates ambiguous --to peer alias in TTY mode and fails clearly in non-TTY mode', async () => {
    const srv = await startMockUploadServer();
    const filePath = path.join(TMP_ROOT, 'report-ambig.pdf');
    fs.writeFileSync(filePath, 'hello ambig');
    const configPath = path.join(TMP_ROOT, 'e2e-ambig-hosts.json');
    const duplicatePeers = [
      { id: 'dev_a1', name: 'MacBook Pro', os: 'macOS', ip: '192.168.1.41' },
      { id: 'dev_a2', name: 'MacBook Pro', os: 'macOS', ip: '192.168.1.42' },
    ];

    try {
      // Non-TTY fails with clear disambiguation error
      const stdoutNonTty = createCaptureStream();
      const stderrNonTty = createCaptureStream();
      const codeNonTty = await runCli(
        ['send', filePath, '--url', srv.baseUrl, '--to', 'MacBook Pro'],
        {
          stdout: stdoutNonTty,
          stderr: stderrNonTty,
          stdin: createFakeStdin({ isTTY: false }),
          env: {},
          hostsConfigPath: configPath,
          disableLocalStage: true,
          fetchPeersImpl: async () => ({ peers: duplicatePeers }),
        },
      );
      assert.equal(codeNonTty, 1);
      assert.match(stderrNonTty.getText(), /Ambiguous target "MacBook Pro"/);
      assert.match(stderrNonTty.getText(), /dev_a1/);
      assert.match(stderrNonTty.getText(), /dev_a2/);
      assert.equal(srv.receivedUploads.length, 0);

      // TTY prompts and sends to selected peer
      const stdoutTty = createCaptureStream({ isTTY: true });
      const stderrTty = createCaptureStream({ isTTY: true });
      const codeTty = await runCli(
        ['send', filePath, '--url', srv.baseUrl, '--to', 'MacBook Pro'],
        {
          stdout: stdoutTty,
          stderr: stderrTty,
          stdin: createFakeStdin({ isTTY: true }),
          env: {},
          hostsConfigPath: configPath,
          disableLocalStage: true,
          fetchPeersImpl: async () => ({ peers: duplicatePeers }),
          promptLineImpl: async () => '2',
        },
      );
      assert.equal(codeTty, 0, stderrTty.getText());
      assert.match(
        stderrTty.getText(),
        /Multiple connected peers match "MacBook Pro"/,
      );
      assert.equal(srv.receivedUploads.length, 1);
      assert.deepEqual(srv.receivedUploads[0].recipients, ['dev_a2']);
    } finally {
      await srv.close();
    }
  });
});
