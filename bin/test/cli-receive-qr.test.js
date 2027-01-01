'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Writable } = require('node:stream');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-cli-receive-qr-test-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const { parseArgs, getHelpText } = require('../lib/args');
const { createReceiveShareLink } = require('../lib/qr');
const { watchFiles } = require('../lib/watch');
const { runCli } = require('../airbridge');
const { server, stateStore } = require('../../server/index');
const {
  clearShareLinks,
  getShareLinkById,
} = require('../../server/security/shareLinks');

after(async () => {
  try {
    clearShareLinks();
  } catch {}
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

function createCaptureStream() {
  const chunks = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.from(chunk));
      callback();
    },
  });
  stream.getText = () => Buffer.concat(chunks).toString('utf8');
  return stream;
}

function createFakeResponse(status, body, headers = {}) {
  const normalizedHeaders = new Map(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]),
  );
  const buf = Buffer.isBuffer(body)
    ? body
    : Buffer.from(
        typeof body === 'string' ? body : JSON.stringify(body),
        'utf8',
      );

  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(name) {
        return normalizedHeaders.get(String(name).toLowerCase()) || null;
      },
    },
    body: {
      async *[Symbol.asyncIterator]() {
        yield buf;
      },
    },
    async json() {
      return JSON.parse(buf.toString('utf8'));
    },
    async text() {
      return buf.toString('utf8');
    },
  };
}

async function waitForCondition(predicate, timeoutMs = 4000, intervalMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition.`);
}

async function uploadToReceiveShareLink({
  baseUrl,
  token,
  files,
  pin = null,
  sender = 'Mobile Phone',
}) {
  let cookieHeader = null;
  if (pin) {
    const unlockRes = await fetch(
      `${baseUrl}/api/share/${encodeURIComponent(token)}/verify`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ pin }),
      },
    );
    assert.equal(unlockRes.status, 200, 'Expected share PIN verify to succeed');
    const setCookie = unlockRes.headers.get('set-cookie');
    if (setCookie) {
      cookieHeader = setCookie.split(';')[0];
    }
  }

  const form = new FormData();
  if (sender) {
    form.append('sender', sender);
  }
  for (const file of files) {
    const blob = new Blob([Buffer.from(file.content)], {
      type: file.type || 'application/octet-stream',
    });
    form.append('files', blob, file.name);
  }

  const headers = { Accept: 'application/json' };
  if (cookieHeader) {
    headers.Cookie = cookieHeader;
  }

  const res = await fetch(
    `${baseUrl}/api/share/${encodeURIComponent(token)}/upload`,
    {
      method: 'POST',
      headers,
      body: form,
    },
  );
  const body = await res.json();
  return { status: res.status, body };
}

describe('CLI receive/watch --qr argument parsing and help', () => {
  it('parses --qr, --qr-pin, --qr-expire, --qr-single-use, and --qr-max-downloads on receive and watch', () => {
    const parsedReceive = parseArgs(
      [
        'receive',
        '--qr',
        '--out',
        './incoming',
        '--qr-pin',
        '4821',
        '--qr-expire',
        '15m',
        '--qr-single-use',
      ],
      {},
    );
    assert.equal(parsedReceive.command, 'watch');
    assert.equal(parsedReceive.qr, true);
    assert.equal(parsedReceive.out, './incoming');
    assert.equal(parsedReceive.qrPin, '4821');
    assert.equal(parsedReceive.qrExpire, '15m');
    assert.equal(parsedReceive.qrSingleUse, true);
    assert.equal(parsedReceive.qrMaxDownloads, null);

    const parsedWatch = parseArgs(
      ['watch', '--qr-max-downloads', '3', '--qr-expire=24h'],
      {},
    );
    assert.equal(parsedWatch.command, 'watch');
    assert.equal(parsedWatch.qr, true);
    assert.equal(parsedWatch.qrMaxDownloads, 3);
    assert.equal(parsedWatch.qrExpire, '24h');
    assert.equal(parsedWatch.qrSingleUse, false);

    const parsedSingleWithOne = parseArgs(
      ['receive', '--qr-single-use', '--qr-max-downloads', '1'],
      {},
    );
    assert.equal(parsedSingleWithOne.qr, true);
    assert.equal(parsedSingleWithOne.qrSingleUse, true);
    assert.equal(parsedSingleWithOne.qrMaxDownloads, 1);

    assert.throws(
      () =>
        parseArgs(['receive', '--qr-single-use', '--qr-max-downloads', '3']),
      /Cannot combine --qr-single-use with --qr-max-downloads 3/i,
    );
    assert.throws(() => parseArgs(['receive', '--qr-pin', '12']), /4 digits/i);
    assert.throws(
      () => parseArgs(['receive', '--qr-expire', '99h']),
      /15m, 1h, 24h, 3d, 7d/i,
    );
    assert.throws(
      () => parseArgs(['receive', '--qr-max-downloads', '0']),
      /Invalid download limit for --qr-max-downloads/i,
    );
    assert.throws(() => parseArgs(['receive', '--qr', '--wait']), /--wait/i);
    assert.throws(
      () => parseArgs(['receive', '--qr', '--ephemeral']),
      /--ephemeral/i,
    );

    const help = getHelpText('receive');
    assert.match(help, /--qr\b/);
    assert.match(help, /--qr-pin\b/);
    assert.match(help, /--qr-expire\b/);
    assert.match(help, /--qr-single-use\b/);
    assert.match(help, /--qr-max-downloads\b/);
  });
});

describe('createReceiveShareLink unit tests', () => {
  it('posts mode=receive, resolves LAN origin, returns dropFolder and rendered QR', async () => {
    const requests = [];
    const fakeFetch = async (url, init = {}) => {
      requests.push({
        url,
        method: init.method || 'GET',
        headers: init.headers || {},
        body: init.body ? JSON.parse(init.body) : null,
      });
      if (url.endsWith('/api/share-links')) {
        return createFakeResponse(201, {
          id: 'link_rx_1',
          token: 'tok_rx_1',
          mode: 'receive',
          sharePath: '/s/tok_rx_1',
          dropFolder: 'Guest_Drop_link_rx_1',
          expiresIn: '15m',
          expiresAt: Date.now() + 15 * 60 * 1000,
          requirePin: true,
          pin: '4821',
          maxDownloads: 1,
          singleUse: true,
          autoAccept: true,
        });
      }
      if (url.endsWith('/api/info')) {
        return createFakeResponse(200, {
          url: 'http://192.168.1.42:5050',
        });
      }
      return createFakeResponse(404, { error: 'Not found' });
    };

    const link = await createReceiveShareLink({
      baseUrl: 'http://127.0.0.1:5050',
      pin: '9999',
      qrPin: '4821',
      qrExpire: '15m',
      qrSingleUse: true,
      fetchImpl: fakeFetch,
      qrModule: {
        generate(text, _opts, cb) {
          cb(`[QR:${text}]`);
        },
      },
    });

    assert.equal(requests.length, 2);
    assert.equal(requests[0].method, 'POST');
    assert.deepEqual(requests[0].body, {
      mode: 'receive',
      expiresIn: '15m',
      requirePin: true,
      pin: '4821',
      singleUse: true,
    });
    assert.equal(requests[0].headers['X-AirBridge-Pin'], '9999');

    assert.equal(link.id, 'link_rx_1');
    assert.equal(link.token, 'tok_rx_1');
    assert.equal(link.mode, 'receive');
    assert.equal(link.dropFolder, 'Guest_Drop_link_rx_1');
    assert.equal(link.shareUrl, 'http://192.168.1.42:5050/s/tok_rx_1');
    assert.equal(link.qrText, '[QR:http://192.168.1.42:5050/s/tok_rx_1]');
    assert.equal(link.requirePin, true);
    assert.equal(link.pin, '4821');
    assert.equal(link.singleUse, true);
    assert.equal(link.maxDownloads, 1);
  });

  it('falls back cleanly when qrcode-terminal is unavailable and surfaces server errors', async () => {
    const link = await createReceiveShareLink({
      baseUrl: 'http://127.0.0.1:5050',
      fetchImpl: async (url) => {
        if (url.endsWith('/api/share-links')) {
          return createFakeResponse(201, {
            id: 'link_rx_2',
            token: 'tok_rx_2',
            mode: 'receive',
            sharePath: '/s/tok_rx_2',
            dropFolder: 'Guest_Drop_link_rx_2',
            expiresIn: '1h',
            requirePin: false,
            pin: null,
            maxDownloads: null,
            singleUse: false,
          });
        }
        return createFakeResponse(200, { url: 'http://10.0.0.5:5050' });
      },
      qrModule: null,
    });
    assert.equal(link.qrText, null);
    assert.equal(link.shareUrl, 'http://10.0.0.5:5050/s/tok_rx_2');

    await assert.rejects(
      () =>
        createReceiveShareLink({
          baseUrl: 'http://127.0.0.1:5050',
          fetchImpl: async () =>
            createFakeResponse(403, {
              error: 'File uploads are disabled by the room host',
              errorCode: 'SHARE_UPLOADS_DISABLED',
            }),
        }),
      /File uploads are disabled by the room host/,
    );

    await assert.rejects(
      () =>
        createReceiveShareLink({
          baseUrl: 'http://127.0.0.1:5050',
          fetchImpl: async () =>
            createFakeResponse(201, {
              id: 'link_bad',
              token: 'tok_bad',
              sharePath: '/s/tok_bad',
            }),
        }),
      /did not include a dropFolder/i,
    );
  });
});

describe('watchFiles dropFolder scoping and link lifecycle', () => {
  it('filters to dropFolder, strips prefix, rejects traversal, and finishes final batch on exhaustion', async () => {
    const outDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'watch-drop-'));
    fs.writeFileSync(path.join(outDir, 'existing.txt'), 'keep-me', 'utf8');

    const sockets = [];
    class FakeWebSocket extends EventEmitter {
      constructor(url) {
        super();
        this.url = url;
        this.readyState = 1;
        sockets.push(this);
      }
      close(code, reason) {
        this.readyState = 3;
        this.closedWith = { code, reason };
      }
    }

    const fileContents = new Map([
      ['/api/files/Guest_Drop_abc/photo.jpg', 'jpeg-bytes'],
      ['/api/files/Guest_Drop_abc/nested/notes.txt', 'nested-notes'],
      ['/api/files/Guest_Drop_abc/existing.txt', 'new-version'],
      ['/api/files/other_folder/ignored.txt', 'should-not-download'],
    ]);
    const fetchedUrls = [];
    const received = [];
    const errors = [];
    let endedEvent = null;

    const watchPromise = watchFiles({
      baseUrl: 'http://127.0.0.1:5050',
      outDir,
      concurrency: 1,
      verify: false,
      dropFolder: 'Guest_Drop_abc',
      shareLinkId: 'link_abc',
      shareLinkMaxUploads: 1,
      WebSocketImpl: FakeWebSocket,
      fetchImpl: async (url) => {
        fetchedUrls.push(url);
        const pathname = new URL(url).pathname;
        await new Promise((r) => setTimeout(r, 15));
        if (fileContents.has(pathname)) {
          return createFakeResponse(200, fileContents.get(pathname));
        }
        return createFakeResponse(404, 'not found');
      },
      onFileReceived: (evt) => received.push(evt),
      onFileError: (evt) => errors.push(evt),
      onShareLinkEnded: (evt) => {
        endedEvent = evt;
      },
    });

    await waitForCondition(() => sockets.length === 1);
    sockets[0].emit(
      'message',
      JSON.stringify({ type: 'init', clientId: 'c1' }),
    );

    // Unrelated upload and traversal attempt
    sockets[0].emit(
      'message',
      JSON.stringify({
        type: 'files_uploaded',
        files: [
          { relativePath: 'other_folder/ignored.txt' },
          { relativePath: 'root-unrelated.txt' },
          { relativePath: 'Guest_Drop_abc/../../escape.txt' },
        ],
        sender: 'Other Peer',
      }),
    );

    // Guest dropbox upload batch followed immediately by exhaustion event
    sockets[0].emit(
      'message',
      JSON.stringify({
        type: 'files_uploaded',
        files: [
          { relativePath: 'Guest_Drop_abc/photo.jpg' },
          { relativePath: 'Guest_Drop_abc/nested/notes.txt' },
          { relativePath: 'Guest_Drop_abc/existing.txt' },
        ],
        sender: 'Guest (iPhone)',
      }),
    );
    sockets[0].emit(
      'message',
      JSON.stringify({
        type: 'share_links_updated',
        action: 'consumed',
        id: 'link_abc',
        uploadCount: 1,
      }),
    );

    const summary = await watchPromise;
    assert.equal(summary.stopped, true);
    assert.equal(summary.reason, 'exhausted');
    assert.equal(summary.downloadsCompleted, 2);
    assert.deepEqual(endedEvent, {
      reason: 'exhausted',
      downloadsCompleted: 2,
    });

    // Unrelated files were never fetched
    assert.ok(
      !fetchedUrls.some((u) => u.includes('ignored.txt')),
      'Unrelated folder file should not be fetched',
    );
    assert.ok(
      !fetchedUrls.some((u) => u.includes('root-unrelated.txt')),
      'Unrelated root file should not be fetched',
    );

    // Files landed directly inside outDir without Guest_Drop_abc wrapper
    assert.equal(
      fs.readFileSync(path.join(outDir, 'photo.jpg'), 'utf8'),
      'jpeg-bytes',
    );
    assert.equal(
      fs.readFileSync(path.join(outDir, 'nested', 'notes.txt'), 'utf8'),
      'nested-notes',
    );
    assert.equal(
      fs.existsSync(path.join(outDir, 'Guest_Drop_abc')),
      false,
      'dropFolder wrapper must not be created inside outDir',
    );

    // Existing file was not overwritten by default
    assert.equal(
      fs.readFileSync(path.join(outDir, 'existing.txt'), 'utf8'),
      'keep-me',
    );

    // Traversal and existing-file collision both surfaced via onFileError
    assert.ok(
      errors.some((e) => /Unsafe path traversal/i.test(e.error.message)),
      'Expected path traversal error',
    );
    assert.ok(
      errors.some((e) => /already exists/i.test(e.error.message)),
      'Expected existing file collision error',
    );

    assert.equal(received.length, 2);
    assert.equal(received[0].localRelPath, 'photo.jpg');
    assert.equal(received[1].localRelPath, 'nested/notes.txt');
  });

  it('exits cleanly when shareLinkExpiresAt elapses and drains active downloads on drainSignal', async () => {
    const outDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'watch-expire-'));
    const sockets = [];
    class FakeWebSocket extends EventEmitter {
      constructor() {
        super();
        this.readyState = 1;
        sockets.push(this);
      }
      close() {
        this.readyState = 3;
      }
    }

    const expireResult = await watchFiles({
      baseUrl: 'http://127.0.0.1:5050',
      outDir,
      dropFolder: 'Guest_Drop_exp',
      shareLinkId: 'link_exp',
      shareLinkExpiresAt: Date.now() + 30,
      WebSocketImpl: FakeWebSocket,
      fetchImpl: async () => createFakeResponse(200, 'ok'),
    });
    assert.equal(expireResult.stopped, true);
    assert.equal(expireResult.reason, 'expired');

    // Graceful drainSignal waits for active download before resolving
    const drainController = new AbortController();
    let releaseDownload;
    const downloadStarted = new Promise((resolve) => {
      releaseDownload = resolve;
    });
    let resolveFetch;
    const fetchBarrier = new Promise((resolve) => {
      resolveFetch = resolve;
    });

    const drainPromise = watchFiles({
      baseUrl: 'http://127.0.0.1:5050',
      outDir,
      verify: false,
      dropFolder: 'Guest_Drop_drain',
      shareLinkId: 'link_drain',
      drainSignal: drainController.signal,
      WebSocketImpl: FakeWebSocket,
      fetchImpl: async () => {
        releaseDownload();
        await fetchBarrier;
        return createFakeResponse(200, 'drained-content');
      },
    });

    await waitForCondition(() => sockets.length === 2);
    sockets[1].emit(
      'message',
      JSON.stringify({ type: 'init', clientId: 'c2' }),
    );
    sockets[1].emit(
      'message',
      JSON.stringify({
        type: 'files_uploaded',
        files: [{ relativePath: 'Guest_Drop_drain/in-flight.txt' }],
      }),
    );

    await downloadStarted;
    drainController.abort();

    let resolvedEarly = false;
    drainPromise.then(() => {
      resolvedEarly = true;
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(
      resolvedEarly,
      false,
      'drainSignal must wait for active download to finish',
    );

    resolveFetch();
    const drainResult = await drainPromise;
    assert.equal(drainResult.stopped, true);
    assert.equal(drainResult.reason, 'signal');
    assert.equal(drainResult.downloadsCompleted, 1);
    assert.equal(
      fs.readFileSync(path.join(outDir, 'in-flight.txt'), 'utf8'),
      'drained-content',
    );
  });
});

describe('CLI receive --qr end-to-end integration against live AirBridge server', () => {
  it('supports human QR dropbox, PIN + single-use auto-exit, JSON NDJSON events, QR fallback, and shutdown revocation', async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // 1. Human mode: airbridge receive --qr --out <dir>, guest upload, unrelated upload ignored, abort revokes link
      {
        clearShareLinks();
        const outDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'e2e-human-'));
        const stdout = createCaptureStream();
        const stderr = createCaptureStream();
        const controller = new AbortController();

        const cliPromise = runCli(
          [
            'receive',
            '--qr',
            '--url',
            baseUrl,
            '--no-autostart',
            '--out',
            outDir,
          ],
          {
            stdout,
            stderr,
            signal: controller.signal,
            qrModule: {
              generate(url, _opts, cb) {
                cb(`MOCK_QR(${url})`);
              },
            },
          },
        );

        await waitForCondition(() =>
          stdout.getText().includes('Waiting for uploads ->'),
        );
        const initialOut = stdout.getText();
        const urlMatch = initialOut.match(/Receive link:\s+(\S+)/);
        assert.ok(urlMatch, `Expected Receive link in output:\n${initialOut}`);
        assert.match(initialOut, /MOCK_QR\(/);
        const tokenMatch = urlMatch[1].match(/\/s\/([^/\s]+)/);
        assert.ok(tokenMatch, 'Expected /s/<token> in Receive link URL');
        const token = tokenMatch[1];

        // Find created link ID on server
        const listRes = await fetch(`${baseUrl}/api/share-links`, {
          headers: { Accept: 'application/json' },
        });
        const listJson = await listRes.json();
        const createdLink = listJson.links.find((l) => l.token === token);
        assert.ok(createdLink, 'Expected receive link to exist on server');
        assert.equal(createdLink.mode, 'receive');

        // Upload an unrelated file to the main vault; CLI must ignore it
        const unrelatedForm = new FormData();
        unrelatedForm.append(
          'files',
          new Blob(['unrelated-vault-file']),
          'unrelated.txt',
        );
        const unrelatedRes = await fetch(`${baseUrl}/api/upload`, {
          method: 'POST',
          body: unrelatedForm,
        });
        assert.equal(unrelatedRes.status, 200);

        // Upload a file as a mobile guest via the receive share link
        const guestUpload = await uploadToReceiveShareLink({
          baseUrl,
          token,
          files: [{ name: 'vacation.txt', content: 'hello-from-phone' }],
        });
        assert.equal(guestUpload.status, 201);

        await waitForCondition(() =>
          fs.existsSync(path.join(outDir, 'vacation.txt')),
        );
        assert.equal(
          fs.readFileSync(path.join(outDir, 'vacation.txt'), 'utf8'),
          'hello-from-phone',
        );
        assert.equal(
          fs.existsSync(path.join(outDir, 'unrelated.txt')),
          false,
          'Unrelated vault upload must be ignored',
        );
        assert.equal(
          fs.existsSync(path.join(outDir, createdLink.dropFolder)),
          false,
          'dropFolder wrapper must be stripped',
        );

        // Abort session -> must revoke link and exit 0
        controller.abort();
        const exitCode = await cliPromise;
        assert.equal(exitCode, 0);
        assert.equal(stderr.getText(), '');

        const afterRevoke = getShareLinkById(createdLink.id);
        assert.ok(
          !afterRevoke || afterRevoke.revoked === true,
          'Expected receive share link to be revoked on shutdown',
        );
      }

      // 2. Single-use + PIN + 15m expiry: exits automatically after downloading final batch
      {
        clearShareLinks();
        const outDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'e2e-pin-'));
        const stdout = createCaptureStream();
        const stderr = createCaptureStream();

        const cliPromise = runCli(
          [
            'receive',
            '--qr',
            '--url',
            baseUrl,
            '--no-autostart',
            '--out',
            outDir,
            '--qr-pin',
            '1234',
            '--qr-expire',
            '15m',
            '--qr-single-use',
          ],
          {
            stdout,
            stderr,
            qrModule: null, // Verify plain-URL fallback without qrcode-terminal
          },
        );

        await waitForCondition(() =>
          stdout.getText().includes('Waiting for uploads ->'),
        );
        const outText = stdout.getText();
        assert.match(outText, /Receive link:\s+http/);
        assert.match(outText, /Expires in:\s+15m/);
        assert.match(outText, /Uploads:\s+1 \(single-use\)/);
        assert.match(outText, /Share PIN:\s+1234/);

        const token = outText.match(/\/s\/([^/\s]+)/)[1];

        const guestUpload = await uploadToReceiveShareLink({
          baseUrl,
          token,
          pin: '1234',
          files: [
            { name: 'doc1.txt', content: 'first-file' },
            { name: 'doc2.txt', content: 'second-file' },
          ],
        });
        assert.equal(guestUpload.status, 201);

        // Single-use link exhaustion should download BOTH files and exit 0 automatically
        const exitCode = await cliPromise;
        assert.equal(exitCode, 0);
        assert.equal(stderr.getText(), '');
        assert.equal(
          fs.readFileSync(path.join(outDir, 'doc1.txt'), 'utf8'),
          'first-file',
        );
        assert.equal(
          fs.readFileSync(path.join(outDir, 'doc2.txt'), 'utf8'),
          'second-file',
        );
      }

      // 3. --json NDJSON mode emits share_link_created, connected, and file_received
      {
        clearShareLinks();
        const outDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'e2e-json-'));
        const stdout = createCaptureStream();
        const stderr = createCaptureStream();
        const controller = new AbortController();

        const cliPromise = runCli(
          [
            'receive',
            '--qr',
            '--json',
            '--url',
            baseUrl,
            '--no-autostart',
            '--out',
            outDir,
          ],
          {
            stdout,
            stderr,
            signal: controller.signal,
          },
        );

        const parseEvents = () =>
          stdout
            .getText()
            .trim()
            .split('\n')
            .filter(Boolean)
            .map((line) => JSON.parse(line));

        await waitForCondition(() => {
          const events = parseEvents();
          return (
            events.some((e) => e.type === 'share_link_created') &&
            events.some((e) => e.type === 'connected')
          );
        });

        const createdEvent = parseEvents().find(
          (e) => e.type === 'share_link_created',
        );
        assert.equal(createdEvent.shareLink.mode, 'receive');
        assert.ok(createdEvent.shareLink.id);
        assert.ok(createdEvent.shareLink.token);
        assert.ok(createdEvent.shareLink.dropFolder);
        assert.match(createdEvent.shareLink.url, /\/s\//);

        const guestUpload = await uploadToReceiveShareLink({
          baseUrl,
          token: createdEvent.shareLink.token,
          files: [{ name: 'payload.json', content: '{"ok":true}' }],
        });
        assert.equal(guestUpload.status, 201);

        await waitForCondition(() =>
          parseEvents().some((e) => e.type === 'file_received'),
        );
        const receivedEvent = parseEvents().find(
          (e) => e.type === 'file_received',
        );
        assert.equal(
          receivedEvent.localPath,
          path.join(outDir, 'payload.json'),
        );
        assert.equal(
          fs.readFileSync(path.join(outDir, 'payload.json'), 'utf8'),
          '{"ok":true}',
        );

        controller.abort();
        const exitCode = await cliPromise;
        assert.equal(exitCode, 0);
        assert.equal(stderr.getText(), '');

        const afterRevoke = getShareLinkById(createdEvent.shareLink.id);
        assert.ok(
          !afterRevoke || afterRevoke.revoked === true,
          'Expected JSON session receive link to be revoked on shutdown',
        );
      }

      // 4. Real subprocess SIGINT and SIGTERM revoke the share link and exit with code 0
      for (const sig of ['SIGINT', 'SIGTERM']) {
        clearShareLinks();
        const outDir = fs.mkdtempSync(
          path.join(TEST_ROOT_DIR, `e2e-${sig.toLowerCase()}-`),
        );
        const child = spawn(
          process.execPath,
          [
            path.resolve(__dirname, '../airbridge.js'),
            'receive',
            '--qr',
            '--json',
            '--url',
            baseUrl,
            '--no-autostart',
            '--out',
            outDir,
          ],
          {
            stdio: ['ignore', 'pipe', 'pipe'],
            env: {
              ...process.env,
              AIRBRIDGE_DISABLE_AUTO_UPDATE: '1',
            },
          },
        );
        let stdoutText = '';
        let stderrText = '';
        child.stdout.on('data', (chunk) => {
          stdoutText += chunk.toString('utf8');
        });
        child.stderr.on('data', (chunk) => {
          stderrText += chunk.toString('utf8');
        });

        await waitForCondition(() => {
          const lines = stdoutText.trim().split('\n').filter(Boolean);
          return (
            lines.some((l) => l.includes('"share_link_created"')) &&
            lines.some((l) => l.includes('"connected"'))
          );
        });

        const createdEvt = stdoutText
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l))
          .find((e) => e.type === 'share_link_created');
        assert.ok(createdEvt?.shareLink?.id);

        child.kill(sig);

        const exitResult = await new Promise((resolve) => {
          const timer = setTimeout(() => {
            child.kill('SIGKILL');
            resolve({ code: null, signal: 'TIMEOUT' });
          }, 5000);
          child.once('exit', (code, signal) => {
            clearTimeout(timer);
            resolve({ code, signal });
          });
        });

        assert.equal(
          exitResult.code,
          0,
          `Expected exit 0 on ${sig}, got code=${exitResult.code} signal=${exitResult.signal} stderr=${stderrText}`,
        );
        const afterRevoke = getShareLinkById(createdEvt.shareLink.id);
        assert.ok(
          !afterRevoke || afterRevoke.revoked === true,
          `Expected receive share link to be revoked on ${sig}`,
        );
      }
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
