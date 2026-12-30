'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Writable } = require('node:stream');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-cli-qr-wait-test-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const { parseArgs, getHelpText } = require('../lib/args');
const {
  normalizeShareLinkPollResponse,
  waitForShareLinkConsumption,
  revokeShareLink,
  deleteUploadedFiles,
} = require('../lib/qr');
const { runCli } = require('../airbridge');
const { server, stateStore } = require('../../server/index');
const { clearShareLinks } = require('../../server/security/shareLinks');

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
  stream.isTTY = false;
  stream.getText = () => Buffer.concat(chunks).toString('utf8');
  return stream;
}

function createSseStream(events, { closeAfter = true, delayMs = 5 } = {}) {
  const encoder = new TextEncoder();
  return new ReadableStream({
    async start(controller) {
      try {
        controller.enqueue(encoder.encode(': connected\n\n'));
        for (const ev of events) {
          if (delayMs > 0) {
            await new Promise((r) => setTimeout(r, delayMs));
          }
          controller.enqueue(
            encoder.encode(`event: status\ndata: ${JSON.stringify(ev)}\n\n`),
          );
        }
        if (closeAfter) {
          controller.close();
        }
      } catch {
        // Stream cancelled by consumer
      }
    },
  });
}

describe('CLI --wait, --wait-timeout, and --ephemeral argument parsing & help', () => {
  it('parses --wait, --wait-timeout (space & equals), and --ephemeral for send', () => {
    const parsedSpace = parseArgs(
      [
        'send',
        '--qr',
        '--qr-single-use',
        '--wait',
        '--wait-timeout',
        '5m',
        '--ephemeral',
        'notes.txt',
      ],
      {},
    );
    const parsedEquals = parseArgs(
      [
        'send',
        '--qr',
        '--qr-single-use',
        '--wait',
        '--wait-timeout=5m',
        '--ephemeral',
        'notes.txt',
      ],
      {},
    );

    assert.deepEqual(parsedEquals, parsedSpace);
    assert.equal(parsedSpace.qr, true);
    assert.equal(parsedSpace.qrSingleUse, true);
    assert.equal(parsedSpace.wait, true);
    assert.equal(parsedSpace.waitTimeoutMs, 5 * 60 * 1000);
    assert.equal(parsedSpace.ephemeral, true);

    const impliedWait = parseArgs(
      ['send', '--qr', '--wait-timeout', '500ms', 'notes.txt'],
      {},
    );
    assert.equal(impliedWait.wait, true);
    assert.equal(impliedWait.waitTimeoutMs, 500);
  });

  it('rejects invalid --wait-timeout durations', () => {
    for (const bad of ['0s', '-5s', 'abc', '10', '99d', '']) {
      assert.throws(
        () =>
          parseArgs(['send', '--qr', '--wait-timeout', bad, 'file.txt'], {}),
        /Invalid duration|Missing value/i,
      );
      assert.throws(
        () =>
          parseArgs(['send', '--qr', `--wait-timeout=${bad}`, 'file.txt'], {}),
        /Invalid duration|Missing value/i,
      );
    }
    assert.throws(
      () => parseArgs(['send', '--qr', '--wait-timeout'], {}),
      /Missing value for --wait-timeout/i,
    );
  });

  it('fails fast when --ephemeral is used without --wait or --qr, or --wait without --qr', () => {
    assert.throws(
      () => parseArgs(['send', 'file.txt', '--qr', '--ephemeral'], {}),
      /--ephemeral requires both --qr and --wait/i,
    );
    assert.throws(
      () => parseArgs(['send', 'file.txt', '--ephemeral'], {}),
      /--ephemeral requires both --qr and --wait/i,
    );
    assert.throws(
      () => parseArgs(['send', 'file.txt', '--wait', '--ephemeral'], {}),
      /--ephemeral requires both --qr and --wait/i,
    );
    assert.throws(
      () => parseArgs(['send', 'file.txt', '--wait'], {}),
      /--wait requires --qr/i,
    );
    assert.throws(
      () => parseArgs(['ls', '--wait'], {}),
      /Cannot use --wait with "ls"/i,
    );
    assert.throws(
      () => parseArgs(['get', 'file.txt', '--ephemeral'], {}),
      /Cannot use --ephemeral with "get"/i,
    );
  });

  it('documents --wait, --wait-timeout, --ephemeral, and transfer-start limitation in --help', () => {
    const sendHelp = getHelpText('send');
    assert.match(sendHelp, /--wait\b/);
    assert.match(sendHelp, /--wait-timeout <duration>/);
    assert.match(sendHelp, /--ephemeral\b/);
    assert.match(sendHelp, /transfer start/i);
    assert.match(sendHelp, /byte-complete/i);
  });
});

describe('Node vs Go share-link polling response normalization', () => {
  it('normalizes Node HTTP 410 Gone responses accurately', () => {
    const future = Date.now() + 60_000;
    const past = Date.now() - 60_000;

    assert.deepEqual(
      normalizeShareLinkPollResponse(
        410,
        { error: 'This share link is no longer active' },
        { maxDownloads: 1, singleUse: true, expiresAt: future },
      ),
      {
        status: 'exhausted',
        terminal: true,
        downloadCount: 1,
        maxDownloads: 1,
      },
    );

    assert.deepEqual(
      normalizeShareLinkPollResponse(
        410,
        { error: 'This share link is no longer active' },
        { maxDownloads: 1, singleUse: true, expiresAt: past },
      ),
      {
        status: 'expired',
        terminal: true,
        downloadCount: null,
        maxDownloads: 1,
      },
    );

    assert.deepEqual(
      normalizeShareLinkPollResponse(
        404,
        { error: 'Share link not found' },
        { maxDownloads: 1, singleUse: true, expiresAt: future },
      ),
      {
        status: 'revoked',
        terminal: true,
        downloadCount: null,
        maxDownloads: 1,
      },
    );
  });

  it('normalizes Go HTTP 200 OK active, exhausted, revoked, and expired responses', () => {
    const now = 1_700_000_000_000;
    const future = now + 60_000;
    const past = now - 1000;

    assert.deepEqual(
      normalizeShareLinkPollResponse(
        200,
        {
          id: 'lnk_go',
          downloadCount: 0,
          maxDownloads: 1,
          singleUse: true,
          revoked: false,
          expiresAt: future,
        },
        { now },
      ),
      {
        status: 'active',
        terminal: false,
        downloadCount: 0,
        maxDownloads: 1,
      },
    );

    assert.deepEqual(
      normalizeShareLinkPollResponse(
        200,
        {
          id: 'lnk_go',
          downloadCount: 1,
          maxDownloads: 1,
          singleUse: true,
          revoked: false,
          expiresAt: future,
        },
        { now },
      ),
      {
        status: 'exhausted',
        terminal: true,
        downloadCount: 1,
        maxDownloads: 1,
      },
    );

    assert.deepEqual(
      normalizeShareLinkPollResponse(
        200,
        {
          id: 'lnk_go',
          downloadCount: 0,
          maxDownloads: 1,
          singleUse: true,
          revoked: true,
          expiresAt: future,
        },
        { now },
      ),
      {
        status: 'revoked',
        terminal: true,
        downloadCount: 0,
        maxDownloads: 1,
      },
    );

    assert.deepEqual(
      normalizeShareLinkPollResponse(
        200,
        {
          id: 'lnk_go',
          downloadCount: 0,
          maxDownloads: 2,
          singleUse: false,
          revoked: false,
          expiresAt: past,
        },
        { now },
      ),
      {
        status: 'expired',
        terminal: true,
        downloadCount: 0,
        maxDownloads: 2,
      },
    );
  });
});

describe('waitForShareLinkConsumption SSE & polling fallback', () => {
  it('consumes SSE updated and exhausted events', async () => {
    const updates = [];
    const mockFetch = async (url) => {
      if (url.endsWith('/api/share/tok_1/events')) {
        return new Response(
          createSseStream([
            { status: 'updated', downloadCount: 1, maxDownloads: 2 },
            { status: 'exhausted', downloadCount: 2, maxDownloads: 2 },
          ]),
          {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
          },
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const result = await waitForShareLinkConsumption({
      baseUrl: 'http://127.0.0.1:5050',
      id: 'lnk_1',
      token: 'tok_1',
      maxDownloads: 2,
      fetchImpl: mockFetch,
      onUpdate: (ev) => updates.push(ev),
    });

    assert.equal(result.status, 'exhausted');
    assert.equal(result.downloadCount, 2);
    assert.equal(result.maxDownloads, 2);
    assert.equal(result.source, 'sse');
    assert.equal(updates.length, 1);
    assert.equal(updates[0].downloadCount, 1);
  });

  it('falls back to polling Node HTTP 410 Gone when SSE is unavailable', async () => {
    let pollCalls = 0;
    const future = Date.now() + 60_000;

    const mockFetch = async (url) => {
      if (url.includes('/events')) {
        return new Response('SSE unavailable', { status: 503 });
      }
      if (url.endsWith('/api/share-links/lnk_node')) {
        pollCalls += 1;
        if (pollCalls === 1) {
          return new Response(
            JSON.stringify({
              id: 'lnk_node',
              downloadCount: 0,
              maxDownloads: 1,
              singleUse: true,
              revoked: false,
              expiresAt: future,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({ error: 'This share link is no longer active' }),
          { status: 410, headers: { 'Content-Type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const result = await waitForShareLinkConsumption({
      baseUrl: 'http://127.0.0.1:5050',
      id: 'lnk_node',
      token: 'tok_node',
      maxDownloads: 1,
      singleUse: true,
      expiresAt: future,
      pollIntervalMs: 15,
      fetchImpl: mockFetch,
    });

    assert.equal(pollCalls, 2);
    assert.equal(result.status, 'exhausted');
    assert.equal(result.source, 'poll');
  });

  it('falls back to polling Go HTTP 200 OK payload when SSE fails', async () => {
    let pollCalls = 0;
    const future = Date.now() + 60_000;

    const mockFetch = async (url) => {
      if (url.includes('/events')) {
        throw new Error('connection reset');
      }
      if (url.endsWith('/api/share-links/lnk_go')) {
        pollCalls += 1;
        return new Response(
          JSON.stringify({
            id: 'lnk_go',
            downloadCount: pollCalls >= 2 ? 1 : 0,
            maxDownloads: 1,
            singleUse: true,
            revoked: false,
            expiresAt: future,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const result = await waitForShareLinkConsumption({
      baseUrl: 'http://127.0.0.1:5050',
      id: 'lnk_go',
      token: 'tok_go',
      maxDownloads: 1,
      singleUse: true,
      expiresAt: future,
      pollIntervalMs: 15,
      fetchImpl: mockFetch,
    });

    assert.equal(pollCalls, 2);
    assert.equal(result.status, 'exhausted');
    assert.equal(result.downloadCount, 1);
    assert.equal(result.source, 'poll');
  });

  it('handles timeout and external abort signal cleanly', async () => {
    const hangingFetch = async (_url, init = {}) =>
      new Promise((_resolve, reject) => {
        if (init.signal) {
          init.signal.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
        }
      });

    const timedOut = await waitForShareLinkConsumption({
      baseUrl: 'http://127.0.0.1:5050',
      id: 'lnk_timeout',
      token: 'tok_timeout',
      timeoutMs: 30,
      pollIntervalMs: 10,
      fetchImpl: hangingFetch,
    });
    assert.equal(timedOut.status, 'timeout');

    const controller = new AbortController();
    setTimeout(() => controller.abort(), 25);
    const cancelled = await waitForShareLinkConsumption({
      baseUrl: 'http://127.0.0.1:5050',
      id: 'lnk_cancel',
      token: 'tok_cancel',
      signal: controller.signal,
      pollIntervalMs: 10,
      fetchImpl: hangingFetch,
    });
    assert.equal(cancelled.status, 'cancelled');
  });

  it('encodes nested paths in deleteUploadedFiles and handles revokeShareLink', async () => {
    const calls = [];
    const mockFetch = async (url, init = {}) => {
      calls.push({ method: init.method, url });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const revokeRes = await revokeShareLink({
      baseUrl: 'http://127.0.0.1:5050',
      id: 'lnk_rev',
      fetchImpl: mockFetch,
    });
    assert.equal(revokeRes.ok, true);

    const delRes = await deleteUploadedFiles({
      baseUrl: 'http://127.0.0.1:5050',
      paths: ['folder name/my file.txt', 'simple.txt'],
      fetchImpl: mockFetch,
    });
    assert.deepEqual(delRes.deleted, ['folder name/my file.txt', 'simple.txt']);
    assert.deepEqual(delRes.errors, []);
    assert.deepEqual(calls, [
      {
        method: 'DELETE',
        url: 'http://127.0.0.1:5050/api/share-links/lnk_rev',
      },
      {
        method: 'DELETE',
        url: 'http://127.0.0.1:5050/api/files/folder%20name/my%20file.txt',
      },
      { method: 'DELETE', url: 'http://127.0.0.1:5050/api/files/simple.txt' },
    ]);
  });
});

describe('runCli send --qr --wait --ephemeral end-to-end flows', () => {
  const workDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'cli-work-'));
  const sampleFile = path.join(workDir, 'notes.txt');
  fs.writeFileSync(sampleFile, 'hello ephemeral qr\n', 'utf8');

  const readyProbe = async () => ({
    status: 'ready',
    info: { hostname: 'test-host', url: 'http://127.0.0.1:5050' },
  });

  it('waits for exhaustion, deletes vault file when --ephemeral is set, and exits 0', async () => {
    const deleteCalls = [];
    const mockFetch = async (url, init = {}) => {
      if (url.endsWith('/api/upload') && init.method === 'POST') {
        return new Response(
          JSON.stringify({
            files: [{ name: 'notes.txt', relativePath: 'notes.txt', size: 19 }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/share-links') && init.method === 'POST') {
        return new Response(
          JSON.stringify({
            id: 'lnk_eph_1',
            token: 'tok_eph_1',
            sharePath: '/s/tok_eph_1',
            expiresIn: '1h',
            expiresAt: Date.now() + 3600_000,
            maxDownloads: 1,
            singleUse: true,
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/info')) {
        return new Response(JSON.stringify({ url: 'http://127.0.0.1:5050' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.endsWith('/api/share/tok_eph_1/events')) {
        return new Response(
          createSseStream([
            { status: 'exhausted', downloadCount: 1, maxDownloads: 1 },
          ]),
          {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
          },
        );
      }
      if (url.includes('/api/files/') && init.method === 'DELETE') {
        deleteCalls.push(url);
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error(`Unexpected request: ${init.method || 'GET'} ${url}`);
    };

    const stdout = createCaptureStream();
    const stderr = createCaptureStream();
    const code = await runCli(
      [
        'send',
        sampleFile,
        '--url',
        'http://127.0.0.1:5050',
        '--no-autostart',
        '--no-progress',
        '--qr',
        '--qr-single-use',
        '--wait',
        '--ephemeral',
      ],
      {
        stdout,
        stderr,
        cwd: workDir,
        disableLocalStage: true,
        probeImpl: readyProbe,
        fetchImpl: mockFetch,
        qrModule: null,
        ephemeralGraceDelayMs: 5,
      },
    );

    assert.equal(code, 0);
    assert.equal(stderr.getText(), '');
    assert.match(stdout.getText(), /Share link consumed\./);
    assert.match(
      stdout.getText(),
      /Deleted 1 ephemeral file\(s\) from vault\./,
    );
    assert.deepEqual(deleteCalls, [
      'http://127.0.0.1:5050/api/files/notes.txt',
    ]);
  });

  it('revokes share link, deletes ephemeral file, and returns 130 on SIGINT/abort without leaking listeners', async () => {
    const actions = [];
    const mockFetch = async (url, init = {}) => {
      if (url.endsWith('/api/upload') && init.method === 'POST') {
        return new Response(
          JSON.stringify({
            files: [{ name: 'notes.txt', relativePath: 'notes.txt', size: 19 }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/share-links') && init.method === 'POST') {
        return new Response(
          JSON.stringify({
            id: 'lnk_sigint',
            token: 'tok_sigint',
            sharePath: '/s/tok_sigint',
            expiresIn: '1h',
            expiresAt: Date.now() + 3600_000,
            maxDownloads: 1,
            singleUse: true,
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/info')) {
        return new Response(JSON.stringify({ url: 'http://127.0.0.1:5050' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.endsWith('/api/share/tok_sigint/events')) {
        return new Promise((_resolve, reject) => {
          init.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
        });
      }
      if (
        url.endsWith('/api/share-links/lnk_sigint') &&
        init.method === 'DELETE'
      ) {
        actions.push('revoke');
        return new Response(JSON.stringify({ success: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.endsWith('/api/files/notes.txt') && init.method === 'DELETE') {
        actions.push('delete');
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error(`Unexpected request: ${init.method || 'GET'} ${url}`);
    };

    const controller = new AbortController();
    setTimeout(() => controller.abort(), 25);
    const sigIntBefore = process.listenerCount('SIGINT');

    const stdout = createCaptureStream();
    const stderr = createCaptureStream();
    const code = await runCli(
      [
        'send',
        sampleFile,
        '--url',
        'http://127.0.0.1:5050',
        '--no-autostart',
        '--no-progress',
        '--qr',
        '--qr-single-use',
        '--wait',
        '--ephemeral',
      ],
      {
        stdout,
        stderr,
        cwd: workDir,
        disableLocalStage: true,
        probeImpl: readyProbe,
        fetchImpl: mockFetch,
        signal: controller.signal,
        qrModule: null,
      },
    );

    assert.equal(code, 130);
    assert.equal(process.listenerCount('SIGINT'), sigIntBefore);
    assert.deepEqual(actions, ['revoke', 'delete']);
    assert.match(stderr.getText(), /Cancelled\. Share link revoked\./);
  });

  it('revokes share link, deletes ephemeral file, and exits 1 on --wait-timeout expiry', async () => {
    const actions = [];
    const mockFetch = async (url, init = {}) => {
      if (url.endsWith('/api/upload') && init.method === 'POST') {
        return new Response(
          JSON.stringify({
            files: [{ name: 'notes.txt', relativePath: 'notes.txt', size: 19 }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/share-links') && init.method === 'POST') {
        return new Response(
          JSON.stringify({
            id: 'lnk_to',
            token: 'tok_to',
            sharePath: '/s/tok_to',
            expiresIn: '1h',
            expiresAt: Date.now() + 3600_000,
            maxDownloads: 1,
            singleUse: true,
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/info')) {
        return new Response(JSON.stringify({ url: 'http://127.0.0.1:5050' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.endsWith('/api/share/tok_to/events')) {
        return new Promise((_resolve, reject) => {
          init.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
        });
      }
      if (url.endsWith('/api/share-links/lnk_to') && init.method === 'DELETE') {
        actions.push('revoke');
        return new Response(JSON.stringify({ success: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.endsWith('/api/files/notes.txt') && init.method === 'DELETE') {
        actions.push('delete');
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error(`Unexpected request: ${init.method || 'GET'} ${url}`);
    };

    const stdout = createCaptureStream();
    const stderr = createCaptureStream();
    const code = await runCli(
      [
        'send',
        sampleFile,
        '--url',
        'http://127.0.0.1:5050',
        '--no-autostart',
        '--no-progress',
        '--qr',
        '--qr-single-use',
        '--wait-timeout',
        '30ms',
        '--ephemeral',
        '--json',
      ],
      {
        stdout,
        stderr,
        cwd: workDir,
        disableLocalStage: true,
        probeImpl: readyProbe,
        fetchImpl: mockFetch,
        qrModule: null,
      },
    );

    assert.equal(code, 1);
    assert.deepEqual(actions, ['revoke', 'delete']);
    const json = JSON.parse(stdout.getText());
    assert.equal(json.waitResult.status, 'timeout');
    assert.equal(json.waitResult.revoked, true);
    assert.deepEqual(json.waitResult.cleanedUpPaths, ['notes.txt']);
  });

  it('works end-to-end against the real Node server: waits for recipient download and deletes vault file', async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const stdout = createCaptureStream();
      const stderr = createCaptureStream();
      const liveFile = path.join(workDir, 'live-ephemeral.txt');
      fs.writeFileSync(liveFile, 'real server handoff payload\n', 'utf8');

      const cliPromise = runCli(
        [
          'send',
          liveFile,
          '--url',
          baseUrl,
          '--no-autostart',
          '--no-progress',
          '--qr',
          '--qr-single-use',
          '--wait',
          '--ephemeral',
        ],
        {
          stdout,
          stderr,
          cwd: workDir,
          disableLocalStage: true,
          qrModule: null,
          ephemeralGraceDelayMs: 25,
          waitPollIntervalMs: 50,
        },
      );

      // Wait until the share link is printed on stdout
      let shareUrl = null;
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const match = /Share link:\s+(https?:\/\/\S+)/.exec(stdout.getText());
        if (match) {
          shareUrl = match[1];
          break;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.ok(shareUrl, `Expected share link in output: ${stdout.getText()}`);

      const token = new URL(shareUrl).pathname.replace(/^\/s\//, '');
      const vaultFilePath = path.join(
        process.env.AIRBRIDGE_UPLOADS_DIR,
        'live-ephemeral.txt',
      );
      assert.equal(fs.existsSync(vaultFilePath), true);

      // Recipient downloads the file via the share link
      const dlRes = await fetch(
        `${baseUrl}/api/share/${encodeURIComponent(token)}/download`,
      );
      assert.equal(dlRes.status, 200);
      const body = await dlRes.text();
      assert.equal(body, 'real server handoff payload\n');

      const exitCode = await cliPromise;
      assert.equal(exitCode, 0, `Unexpected stderr: ${stderr.getText()}`);
      assert.match(stdout.getText(), /Share link consumed\./);
      assert.match(
        stdout.getText(),
        /Deleted 1 ephemeral file\(s\) from vault\./,
      );
      assert.equal(fs.existsSync(vaultFilePath), false);
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
