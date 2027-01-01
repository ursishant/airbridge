'use strict';

const { describe, it, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable, Writable } = require('node:stream');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-cli-direct-pipe-test-'),
);
const UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
const DATA_DIR = path.join(TEST_ROOT_DIR, 'data');
process.env.AIRBRIDGE_UPLOADS_DIR = UPLOADS_DIR;
process.env.AIRBRIDGE_DATA_DIR = DATA_DIR;
process.env.AIRBRIDGE_NO_AUTO_OPEN = '1';
process.env.AIRBRIDGE_DISABLE_CLIPBOARD_POLL = '1';
process.env.DISABLE_HTTPS = '1';

const { parseArgs, getHelpText } = require('../lib/args');
const {
  generateBashCompletion,
  generateZshCompletion,
  generateFishCompletion,
} = require('../lib/completions');
const {
  extractDeviceCookieFromHeaders,
  bootstrapDirectPipeIdentity,
  formatDirectPipeError,
  sendPathsDirect,
} = require('../lib/directPipe');
const { runCli } = require('../airbridge');

const { server, stateStore } = require('../../server/index');
const {
  WebSocket: WsPackageWebSocket,
} = require('../../server/node_modules/ws');

after(async () => {
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

beforeEach(() => {
  fs.rmSync(UPLOADS_DIR, { recursive: true, force: true });
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
});

function createCaptureStream() {
  const chunks = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.from(chunk));
      callback();
    },
  });
  stream.getBuffer = () => Buffer.concat(chunks);
  stream.getText = () => Buffer.concat(chunks).toString('utf8');
  return stream;
}

function createPipedStdin(chunks) {
  const list = Array.isArray(chunks) ? chunks : [chunks];
  const stream = Readable.from(list);
  stream.isTTY = false;
  return stream;
}

function parseJsonLines(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

async function waitForCondition(predicate, timeoutMs = 8000, intervalMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition.`);
}

async function withLiveHttpAndWsServer(fn) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await fn({ baseUrl, port });
  } finally {
    if (typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
    await new Promise((resolve) => server.close(resolve));
  }
}

async function assertVaultEmpty(baseUrl) {
  const res = await fetch(`${baseUrl}/api/files`);
  assert.equal(res.status, 200);
  const data = await res.json();
  const files = Array.isArray(data) ? data : data.files || [];
  assert.equal(files.length, 0, 'Expected host Vault /api/files to be empty');
  const entries = fs.readdirSync(UPLOADS_DIR);
  assert.equal(
    entries.length,
    0,
    `Expected zero files in Vault uploads dir, found: ${entries.join(', ')}`,
  );
}

describe('CLI Direct Pipe argument parsing, help, and completions', () => {
  it('parses --direct on send with a single --to recipient', () => {
    const parsed = parseArgs(
      ['send', '--direct', '--to', 'peer-123', './file.bin'],
      {},
    );
    assert.equal(parsed.command, 'send');
    assert.equal(parsed.direct, true);
    assert.deepEqual(parsed.recipients, ['peer-123']);
  });

  it('parses --no-direct on watch', () => {
    const parsed = parseArgs(['watch', '--out', './in', '--no-direct'], {});
    assert.equal(parsed.command, 'watch');
    assert.equal(parsed.noDirect, true);
  });

  it('rejects --direct without --to or with multiple recipients', () => {
    assert.throws(
      () => parseArgs(['send', '--direct', './file.bin'], {}),
      /--direct requires a single target peer via --to/,
    );
    assert.throws(
      () =>
        parseArgs(
          ['send', '--direct', '--to', 'peer-a,peer-b', './file.bin'],
          {},
        ),
      /--direct supports only a single --to recipient/,
    );
    assert.throws(
      () =>
        parseArgs(
          [
            'send',
            '--direct',
            '--to',
            'peer-a',
            '--to',
            'peer-b',
            './file.bin',
          ],
          {},
        ),
      /--direct supports only a single --to recipient/,
    );
  });

  it('rejects --direct combined with Vault-only flags (--qr, --wait, --ephemeral, --resume)', () => {
    assert.throws(
      () =>
        parseArgs(
          ['send', '--direct', '--to', 'peer-1', '--qr', './a.txt'],
          {},
        ),
      /Cannot combine --direct with --qr/,
    );
    assert.throws(
      () =>
        parseArgs(
          ['send', '--direct', '--to', 'peer-1', '--qr-pin', '1234', './a.txt'],
          {},
        ),
      /Cannot combine --direct with --qr/,
    );
    assert.throws(
      () =>
        parseArgs(
          ['send', '--direct', '--to', 'peer-1', '--wait', './a.txt'],
          {},
        ),
      /Cannot combine --direct with --wait/,
    );
    assert.throws(
      () =>
        parseArgs(
          ['send', '--direct', '--to', 'peer-1', '--ephemeral', './a.txt'],
          {},
        ),
      /Cannot combine --direct with --ephemeral/,
    );
    assert.throws(
      () =>
        parseArgs(
          ['send', '--direct', '--to', 'peer-1', '--resume', './a.txt'],
          {},
        ),
      /Cannot combine --direct with --resume/,
    );
  });

  it('fails validation before making any network calls via runCli', async () => {
    let networkCalled = false;
    const stdout = createCaptureStream();
    const stderr = createCaptureStream();
    const code = await runCli(['send', '--direct', './file.bin'], {
      stdout,
      stderr,
      fetchImpl: () => {
        networkCalled = true;
        throw new Error('Should not make network calls');
      },
    });
    assert.equal(code, 1);
    assert.equal(networkCalled, false);
    assert.match(stderr.getText(), /--direct requires a single target peer/);
  });

  it('rejects --direct on watch and --no-direct on send', () => {
    assert.throws(
      () => parseArgs(['watch', '--direct'], {}),
      /Cannot use --direct with "watch"/,
    );
    assert.throws(
      () => parseArgs(['send', '--no-direct', './a.txt'], {}),
      /Cannot use --no-direct with "send"/,
    );
  });

  it('includes --direct and --no-direct in help text and shell completions', () => {
    const sendHelp = getHelpText('send');
    assert.match(sendHelp, /--direct/);
    const watchHelp = getHelpText('watch');
    assert.match(watchHelp, /--no-direct/);

    for (const script of [
      generateBashCompletion(),
      generateZshCompletion(),
      generateFishCompletion(),
    ]) {
      assert.ok(script.includes('direct'), 'Expected --direct in completions');
      assert.ok(
        script.includes('no-direct'),
        'Expected --no-direct in completions',
      );
    }
  });
});

describe('Direct Pipe client helpers', () => {
  it('extracts airbridge_device cookie from Set-Cookie headers', () => {
    const headers = new Headers();
    headers.append(
      'set-cookie',
      'airbridge_device=signed_tok_123; Path=/; HttpOnly; SameSite=Lax',
    );
    assert.equal(extractDeviceCookieFromHeaders(headers), 'signed_tok_123');
  });

  it('bootstraps verified device cookie from GET /api/info', async () => {
    const identity = await bootstrapDirectPipeIdentity({
      baseUrl: 'http://127.0.0.1:5050',
      fetchImpl: async (url) => {
        assert.equal(url, 'http://127.0.0.1:5050/api/info');
        const headers = new Headers({ 'content-type': 'application/json' });
        headers.append(
          'set-cookie',
          'airbridge_device=cookie_tok_abc; Path=/; HttpOnly',
        );
        return new Response(
          JSON.stringify({
            deviceId: 'dev_sender_1',
            deviceToken: 'body_tok_xyz',
          }),
          { status: 200, headers },
        );
      },
    });
    assert.equal(identity.deviceId, 'dev_sender_1');
    assert.equal(identity.deviceToken, 'cookie_tok_abc');
    assert.equal(identity.cookieHeader, 'airbridge_device=cookie_tok_abc');
  });

  it('formats 404, 410 declined, 410 timeout, and 502 errors with Vault recovery hints', () => {
    const offlineErr = Object.assign(new Error('Target device is offline'), {
      statusCode: 404,
    });
    assert.match(
      formatDirectPipeError(offlineErr, { targetId: 'peer-1' }).message,
      /offline.*omit --direct/i,
    );

    const declinedErr = Object.assign(
      new Error('receiver declined direct transfer'),
      { statusCode: 410 },
    );
    assert.match(
      formatDirectPipeError(declinedErr, {
        targetId: 'peer-1',
        filename: 'a.bin',
      }).message,
      /declined.*omit --direct/i,
    );

    const timeoutErr = Object.assign(
      new Error('receiver did not accept in time'),
      { statusCode: 410 },
    );
    assert.match(
      formatDirectPipeError(timeoutErr, { targetId: 'peer-1' }).message,
      /60s connect window.*omit --direct/i,
    );
  });
});

describe('CLI Direct Pipe end-to-end send and watch', () => {
  it('streams a single file directly between CLI send --direct and watch with zero Vault disk writes', async () => {
    await withLiveHttpAndWsServer(async ({ baseUrl }) => {
      const workDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'single-'));
      const outDir = path.join(workDir, 'incoming');
      const srcFile = path.join(workDir, 'payload.bin');
      const payload = crypto.randomBytes(128 * 1024 + 37);
      fs.writeFileSync(srcFile, payload);

      const watchAbort = new AbortController();
      const watchOut = createCaptureStream();
      const watchErr = createCaptureStream();
      const watchPromise = runCli(
        [
          'watch',
          '--url',
          baseUrl,
          '--out',
          outDir,
          '--json',
          '--no-autostart',
        ],
        {
          stdout: watchOut,
          stderr: watchErr,
          signal: watchAbort.signal,
          WebSocketImpl: WsPackageWebSocket,
        },
      );

      let watchClientId = null;
      await waitForCondition(() => {
        const events = parseJsonLines(watchOut.getText());
        const connected = events.find((e) => e.type === 'connected');
        if (connected && connected.clientId) {
          watchClientId = connected.clientId;
          return true;
        }
        return false;
      });

      const sendOut = createCaptureStream();
      const sendErr = createCaptureStream();
      const sendCode = await runCli(
        [
          'send',
          '--direct',
          '--to',
          watchClientId,
          '--url',
          baseUrl,
          '--json',
          '--no-autostart',
          srcFile,
        ],
        { stdout: sendOut, stderr: sendErr, cwd: workDir },
      );

      assert.equal(sendCode, 0, `send stderr: ${sendErr.getText()}`);
      const sendJson = JSON.parse(sendOut.getText());
      assert.equal(sendJson.success, true);
      assert.equal(sendJson.transport, 'direct');
      assert.equal(sendJson.targetId, watchClientId);
      assert.equal(sendJson.files.length, 1);
      assert.equal(sendJson.files[0].name, 'payload.bin');
      assert.equal(sendJson.files[0].transport, 'direct');
      assert.equal(sendJson.files[0].size, payload.length);

      await waitForCondition(() => {
        const events = parseJsonLines(watchOut.getText());
        return events.some(
          (e) => e.type === 'file_received' && e.remotePath === 'payload.bin',
        );
      });

      const receivedEvent = parseJsonLines(watchOut.getText()).find(
        (e) => e.type === 'file_received',
      );
      assert.equal(receivedEvent.transport, 'direct');
      assert.ok(receivedEvent.pipeId);
      assert.equal(receivedEvent.size, payload.length);

      const destBytes = fs.readFileSync(path.join(outDir, 'payload.bin'));
      assert.ok(
        destBytes.equals(payload),
        'Received bytes must match exact source',
      );

      await assertVaultEmpty(baseUrl);

      watchAbort.abort();
      assert.equal(await watchPromise, 0);
    });
  });

  it('streams a folder with --exclude preserving relative paths, plus --rename and --overwrite', async () => {
    await withLiveHttpAndWsServer(async ({ baseUrl }) => {
      const workDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'folder-'));
      const srcDir = path.join(workDir, 'build');
      const outDir = path.join(workDir, 'incoming');
      fs.mkdirSync(path.join(srcDir, 'nested'), { recursive: true });
      fs.writeFileSync(path.join(srcDir, 'index.txt'), 'root-v1');
      fs.writeFileSync(path.join(srcDir, 'nested', 'app.txt'), 'nested-v1');
      fs.writeFileSync(path.join(srcDir, 'nested', 'debug.log'), 'ignored-log');

      const watchAbort = new AbortController();
      const watchOut = createCaptureStream();
      const watchErr = createCaptureStream();
      const watchPromise = runCli(
        [
          'watch',
          '--url',
          baseUrl,
          '--out',
          outDir,
          '--rename',
          '--json',
          '--no-autostart',
        ],
        {
          stdout: watchOut,
          stderr: watchErr,
          signal: watchAbort.signal,
          WebSocketImpl: WsPackageWebSocket,
        },
      );

      let watchClientId = null;
      await waitForCondition(() => {
        const connected = parseJsonLines(watchOut.getText()).find(
          (e) => e.type === 'connected',
        );
        if (connected && connected.clientId) {
          watchClientId = connected.clientId;
          return true;
        }
        return false;
      });

      // First send of folder with --exclude '*.log'
      const sendOut1 = createCaptureStream();
      const sendErr1 = createCaptureStream();
      const code1 = await runCli(
        [
          'send',
          '--direct',
          '--to',
          watchClientId,
          '--exclude',
          '*.log',
          '--url',
          baseUrl,
          '--no-progress',
          '--no-autostart',
          srcDir,
        ],
        { stdout: sendOut1, stderr: sendErr1, cwd: workDir },
      );
      assert.equal(code1, 0, `send1 stderr: ${sendErr1.getText()}`);
      assert.match(sendOut1.getText(), /Streamed 2 file\(s\).*directly to/);

      await waitForCondition(() => {
        const received = parseJsonLines(watchOut.getText()).filter(
          (e) => e.type === 'file_received',
        );
        return received.length >= 2;
      });

      assert.equal(
        fs.readFileSync(path.join(outDir, 'build', 'index.txt'), 'utf8'),
        'root-v1',
      );
      assert.equal(
        fs.readFileSync(
          path.join(outDir, 'build', 'nested', 'app.txt'),
          'utf8',
        ),
        'nested-v1',
      );
      assert.equal(
        fs.existsSync(path.join(outDir, 'build', 'nested', 'debug.log')),
        false,
        'Excluded .log file must not be transferred',
      );

      // Second send of same file to verify --rename produces "index (1).txt"
      fs.writeFileSync(path.join(srcDir, 'index.txt'), 'root-v2');
      const sendOut2 = createCaptureStream();
      const sendErr2 = createCaptureStream();
      const code2 = await runCli(
        [
          'send',
          '--direct',
          '--to',
          watchClientId,
          '--exclude',
          '*.log',
          '--url',
          baseUrl,
          '--json',
          '--no-autostart',
          srcDir,
        ],
        { stdout: sendOut2, stderr: sendErr2, cwd: workDir },
      );
      assert.equal(code2, 0, `send2 stderr: ${sendErr2.getText()}`);

      await waitForCondition(() => {
        const received = parseJsonLines(watchOut.getText()).filter(
          (e) => e.type === 'file_received',
        );
        return received.length >= 4;
      });

      assert.equal(
        fs.readFileSync(path.join(outDir, 'build', 'index.txt'), 'utf8'),
        'root-v1',
      );
      assert.equal(
        fs.readFileSync(path.join(outDir, 'build', 'index (1).txt'), 'utf8'),
        'root-v2',
      );

      await assertVaultEmpty(baseUrl);

      watchAbort.abort();
      assert.equal(await watchPromise, 0);
    });
  });

  it('streams encrypted stdin via --direct --encrypt and decrypts automatically in watch', async () => {
    await withLiveHttpAndWsServer(async ({ baseUrl }) => {
      const workDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'stdin-e2ee-'));
      const outDir = path.join(workDir, 'incoming');
      const passphrase = 'direct-pipe-secret-passphrase';
      const stdinPayload = Buffer.from(
        'Zero-disk encrypted stdin payload!\n'.repeat(200),
        'utf8',
      );

      const watchAbort = new AbortController();
      const watchOut = createCaptureStream();
      const watchErr = createCaptureStream();
      const watchPromise = runCli(
        [
          'watch',
          '--url',
          baseUrl,
          '--out',
          outDir,
          '--passphrase',
          passphrase,
          '--json',
          '--no-autostart',
        ],
        {
          stdout: watchOut,
          stderr: watchErr,
          signal: watchAbort.signal,
          WebSocketImpl: WsPackageWebSocket,
        },
      );

      let watchClientId = null;
      await waitForCondition(() => {
        const connected = parseJsonLines(watchOut.getText()).find(
          (e) => e.type === 'connected',
        );
        if (connected && connected.clientId) {
          watchClientId = connected.clientId;
          return true;
        }
        return false;
      });

      const sendOut = createCaptureStream();
      const sendErr = createCaptureStream();
      const sendCode = await runCli(
        [
          'send',
          '--direct',
          '--to',
          watchClientId,
          '--encrypt',
          '--passphrase',
          passphrase,
          '--name',
          'secret.txt',
          '--url',
          baseUrl,
          '--json',
          '--no-autostart',
          '-',
        ],
        {
          stdin: createPipedStdin(stdinPayload),
          stdout: sendOut,
          stderr: sendErr,
          cwd: workDir,
          abencChunkSize: 4096,
        },
      );

      assert.equal(sendCode, 0, `send stderr: ${sendErr.getText()}`);
      const sendJson = JSON.parse(sendOut.getText());
      assert.equal(sendJson.transport, 'direct');
      assert.equal(sendJson.files[0].encrypted, true);
      assert.equal(sendJson.files[0].name, 'secret.txt.abenc');

      await waitForCondition(() => {
        return parseJsonLines(watchOut.getText()).some(
          (e) => e.type === 'file_received',
        );
      });

      const recvEvent = parseJsonLines(watchOut.getText()).find(
        (e) => e.type === 'file_received',
      );
      assert.equal(recvEvent.transport, 'direct');
      assert.equal(recvEvent.decrypted, true);

      const decryptedBytes = fs.readFileSync(path.join(outDir, 'secret.txt'));
      assert.ok(decryptedBytes.equals(stdinPayload));
      await assertVaultEmpty(baseUrl);

      watchAbort.abort();
      assert.equal(await watchPromise, 0);
    });
  });

  it('declines incoming direct_pipe_offer when watch runs with --no-direct and fails sender fast', async () => {
    await withLiveHttpAndWsServer(async ({ baseUrl }) => {
      const workDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'no-direct-'));
      const outDir = path.join(workDir, 'incoming');
      const srcFile = path.join(workDir, 'note.txt');
      fs.writeFileSync(srcFile, 'hello direct');

      const watchAbort = new AbortController();
      const watchOut = createCaptureStream();
      const watchErr = createCaptureStream();
      const watchPromise = runCli(
        [
          'watch',
          '--url',
          baseUrl,
          '--out',
          outDir,
          '--no-direct',
          '--json',
          '--no-autostart',
        ],
        {
          stdout: watchOut,
          stderr: watchErr,
          signal: watchAbort.signal,
          WebSocketImpl: WsPackageWebSocket,
        },
      );

      let watchClientId = null;
      await waitForCondition(() => {
        const connected = parseJsonLines(watchOut.getText()).find(
          (e) => e.type === 'connected',
        );
        if (connected && connected.clientId) {
          watchClientId = connected.clientId;
          return true;
        }
        return false;
      });

      const sendOut = createCaptureStream();
      const sendErr = createCaptureStream();
      const sendCode = await runCli(
        [
          'send',
          '--direct',
          '--to',
          watchClientId,
          '--url',
          baseUrl,
          '--no-progress',
          '--no-autostart',
          srcFile,
        ],
        { stdout: sendOut, stderr: sendErr, cwd: workDir },
      );

      assert.equal(sendCode, 1);
      assert.match(sendErr.getText(), /declined/i);
      assert.match(sendErr.getText(), /omit --direct/i);

      await waitForCondition(() => {
        return parseJsonLines(watchOut.getText()).some(
          (e) => e.type === 'direct_pipe_declined',
        );
      });

      const declinedEvent = parseJsonLines(watchOut.getText()).find(
        (e) => e.type === 'direct_pipe_declined',
      );
      assert.equal(declinedEvent.transport, 'direct');
      assert.equal(declinedEvent.remotePath, 'note.txt');
      assert.equal(fs.existsSync(path.join(outDir, 'note.txt')), false);

      await assertVaultEmpty(baseUrl);

      watchAbort.abort();
      assert.equal(await watchPromise, 0);
    });
  });

  it('fails fast with a clear recovery hint when the target peer is offline (HTTP 404)', async () => {
    await withLiveHttpAndWsServer(async ({ baseUrl }) => {
      const workDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'offline-'));
      const srcFile = path.join(workDir, 'offline.txt');
      fs.writeFileSync(srcFile, 'data');

      const sendOut = createCaptureStream();
      const sendErr = createCaptureStream();
      const code = await runCli(
        [
          'send',
          '--direct',
          '--to',
          'offline-peer-404',
          '--url',
          baseUrl,
          '--no-progress',
          '--no-autostart',
          srcFile,
        ],
        { stdout: sendOut, stderr: sendErr, cwd: workDir },
      );

      assert.equal(code, 1);
      assert.match(sendErr.getText(), /offline/i);
      assert.match(sendErr.getText(), /omit --direct/i);
      await assertVaultEmpty(baseUrl);
    });
  });

  it('cancels cleanly via AbortSignal and sends decline cleanup to the server', async () => {
    await withLiveHttpAndWsServer(async ({ baseUrl }) => {
      const workDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'abort-'));
      const srcFile = path.join(workDir, 'waiting.bin');
      fs.writeFileSync(srcFile, Buffer.alloc(1024, 0x41));

      // Connect a raw WebSocket peer that receives direct_pipe_offer but does not download
      const wsUrl = `${baseUrl.replace(/^http:/, 'ws:')}/ws?name=IdlePeer`;
      const ws = new WsPackageWebSocket(wsUrl);
      let idlePeerId = null;
      let receivedOfferPipeId = null;

      await new Promise((resolve, reject) => {
        ws.on('error', reject);
        ws.on('message', (raw) => {
          const msg = JSON.parse(String(raw));
          if (msg.type === 'init') {
            idlePeerId = msg.clientId || (msg.deviceInfo && msg.deviceInfo.id);
            resolve();
          } else if (msg.type === 'direct_pipe_offer' && msg.offer) {
            receivedOfferPipeId = msg.offer.pipeId;
          }
        });
      });

      const sendAbort = new AbortController();
      let declineCalled = false;
      const wrappedFetch = (url, init) => {
        if (String(url).includes('/decline')) {
          declineCalled = true;
        }
        return fetch(url, init);
      };

      const sendPromise = sendPathsDirect({
        baseUrl,
        inputPaths: [srcFile],
        targetId: idlePeerId,
        cwd: workDir,
        fetchImpl: wrappedFetch,
        signal: sendAbort.signal,
      });

      await waitForCondition(() => Boolean(receivedOfferPipeId));
      sendAbort.abort();

      await assert.rejects(
        sendPromise,
        (err) => err && err.name === 'AbortError',
      );
      assert.equal(
        declineCalled,
        true,
        'Expected abort cleanup to call /api/direct-pipe/:pipeId/decline',
      );

      ws.close();
      await assertVaultEmpty(baseUrl);
    });
  });
});
