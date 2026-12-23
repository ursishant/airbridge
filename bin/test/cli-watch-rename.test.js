'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { PassThrough, Readable, Writable } = require('node:stream');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-cli-watch-rename-test-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const { parseArgs, getHelpText } = require('../lib/args');
const {
  buildRenamedCandidatePath,
  openOutputFileStream,
  closeOutputFileStream,
  extractZipStream,
} = require('../lib/zipExtract');
const {
  normalizeSafeRelativePath,
  resolveSafeOutputPath,
  ensureDirCached,
} = require('../lib/receive');
const { createPersistentWsClient } = require('../lib/wsClient');
const {
  compileFilterMatcher,
  runExecHook,
  createSessionDeduplicator,
} = require('../lib/watch');
const { runCli } = require('../airbridge');
const { ZipArchive } = require('../../server/node_modules/archiver');
const {
  WebSocket: WsPackageWebSocket,
  WebSocketServer,
} = require('../../server/node_modules/ws');
const { server, stateStore } = require('../../server/index');

after(async () => {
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

function buildZipBuffer(entries) {
  return new Promise((resolve, reject) => {
    const archive = new ZipArchive({ zlib: { level: 0 } });
    const chunks = [];
    archive.on('data', (chunk) => chunks.push(chunk));
    archive.on('error', reject);
    archive.on('end', () => resolve(Buffer.concat(chunks)));
    for (const entry of entries) {
      archive.append(Buffer.from(entry.content, 'utf8'), { name: entry.name });
    }
    archive.finalize();
  });
}

async function waitForCondition(checkFn, timeoutMs = 4000, intervalMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (checkFn()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe('CLI watch & --rename argument parsing', () => {
  it('parses watch, receive alias, --rename, -y/--yes, repeatable --filter, --clipboard, --exec, --exec-timeout, and --include-self', () => {
    const w = parseArgs(
      [
        'watch',
        '--yes',
        '--rename',
        '--out',
        './inbox',
        '--filter',
        '*.log',
        '--filter=*.zip',
        '--clipboard',
        '--exec',
        './process.sh',
        '--exec-timeout=5000',
        '--include-self',
        '--json',
      ],
      {},
    );
    assert.equal(w.command, 'watch');
    assert.equal(w.yes, true);
    assert.equal(w.rename, true);
    assert.equal(w.out, './inbox');
    assert.deepEqual(w.filter, ['*.log', '*.zip']);
    assert.equal(w.clipboard, true);
    assert.equal(w.exec, './process.sh');
    assert.equal(w.execTimeoutMs, 5000);
    assert.equal(w.includeSelf, true);
    assert.equal(w.json, true);

    const recvAlias = parseArgs(
      ['receive', '-y', '--exec=./hook.sh', '--exec-timeout', '2500'],
      {},
    );
    assert.equal(recvAlias.command, 'watch');
    assert.equal(recvAlias.yes, true);
    assert.equal(recvAlias.exec, './hook.sh');
    assert.equal(recvAlias.execTimeoutMs, 2500);

    const envTimeout = parseArgs(['watch', '-y'], {
      AIRBRIDGE_EXEC_TIMEOUT_MS: '4500',
    });
    assert.equal(envTimeout.execTimeoutMs, 4500);

    const getRename = parseArgs(['get', 'report.pdf', '--rename'], {});
    assert.equal(getRename.command, 'get');
    assert.equal(getRename.rename, true);
  });

  it('rejects invalid flag combinations and missing values', () => {
    assert.throws(
      () => parseArgs(['get', 'a.txt', '--rename', '--overwrite'], {}),
      /Cannot combine --rename with --overwrite/,
    );
    assert.throws(
      () => parseArgs(['get', 'a.txt', '--rename', '--resume'], {}),
      /Cannot combine --rename with --resume/,
    );
    assert.throws(
      () => parseArgs(['watch', '--rename', '--overwrite'], {}),
      /Cannot combine --rename with --overwrite/,
    );
    assert.throws(
      () => parseArgs(['watch', '--filter'], {}),
      /Missing value for --filter/,
    );
    assert.throws(
      () => parseArgs(['watch', '--filter='], {}),
      /Missing value for --filter/,
    );
    assert.throws(
      () => parseArgs(['watch', '--exec'], {}),
      /Missing value for --exec/,
    );
    assert.throws(
      () => parseArgs(['watch', '--exec='], {}),
      /Missing value for --exec/,
    );
    assert.throws(
      () => parseArgs(['watch', '--exec-timeout', '10'], {}),
      /Invalid timeout for --exec-timeout/,
    );
  });

  it('documents watch, receive, and new flags in help text', () => {
    const help = getHelpText();
    assert.match(help, /airbridge watch\|receive/);
    assert.match(help, /--rename/);
    assert.match(help, /-y, --yes/);
    assert.match(help, /--filter <glob>/);
    assert.match(help, /--clipboard/);
    assert.match(help, /--exec <command>/);
    assert.match(help, /--exec-timeout <ms>/);
    assert.match(help, /--include-self/);
  });
});

describe('Atomic --rename collision handling', () => {
  it('builds renamed candidate paths cleanly for standard, extensionless, and dotfile names', () => {
    assert.equal(
      buildRenamedCandidatePath('/tmp/inbox/report.pdf', 1),
      path.join('/tmp/inbox', 'report (1).pdf'),
    );
    assert.equal(
      buildRenamedCandidatePath('/tmp/inbox/README', 2),
      path.join('/tmp/inbox', 'README (2)'),
    );
    assert.equal(
      buildRenamedCandidatePath('/tmp/inbox/.env', 1),
      path.join('/tmp/inbox', '.env (1)'),
    );
  });

  it('atomically creates unique suffixed files under concurrent collisions and caps retries', async () => {
    const dir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'rename-atomic-'));
    const baseTarget = path.join(dir, 'report.pdf');
    fs.writeFileSync(baseTarget, 'original', 'utf8');

    // Default EEXIST error mentions both --overwrite and --rename
    await assert.rejects(
      () => openOutputFileStream(baseTarget, false, { rename: false }),
      (err) =>
        err &&
        err.code === 'EEXIST' &&
        /--overwrite/.test(err.message) &&
        /--rename/.test(err.message),
    );

    // Concurrent atomic opens with rename: true
    const opened = await Promise.all(
      [1, 2, 3, 4].map(async (idx) => {
        const res = await openOutputFileStream(baseTarget, false, {
          rename: true,
        });
        res.fileStream.write(`copy-${idx}`);
        await closeOutputFileStream(res.fileStream);
        return res.localPath;
      }),
    );

    const uniquePaths = new Set(opened);
    assert.equal(uniquePaths.size, 4);
    assert.equal(fs.readFileSync(baseTarget, 'utf8'), 'original');
    assert.ok(fs.existsSync(path.join(dir, 'report (1).pdf')));
    assert.ok(fs.existsSync(path.join(dir, 'report (2).pdf')));
    assert.ok(fs.existsSync(path.join(dir, 'report (3).pdf')));
    assert.ok(fs.existsSync(path.join(dir, 'report (4).pdf')));

    // Capped retries fail cleanly instead of looping forever
    const capDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'rename-cap-'));
    const capTarget = path.join(capDir, 'doc.txt');
    fs.writeFileSync(capTarget, 'v0');
    fs.writeFileSync(path.join(capDir, 'doc (1).txt'), 'v1');
    fs.writeFileSync(path.join(capDir, 'doc (2).txt'), 'v2');

    await assert.rejects(
      () =>
        openOutputFileStream(capTarget, false, {
          rename: true,
          maxRenameAttempts: 2,
        }),
      (err) =>
        err &&
        err.code === 'EEXIST' &&
        /after 2 rename attempts/.test(err.message),
    );
  });

  it('renames colliding files inside concurrent streamed ZIP extractions', async () => {
    const outDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'zip-rename-'));
    const existingDir = path.join(outDir, 'proj');
    fs.mkdirSync(existingDir, { recursive: true });
    fs.writeFileSync(path.join(existingDir, 'notes.txt'), 'existing-notes');

    const zipBuf1 = await buildZipBuffer([
      { name: 'proj/notes.txt', content: 'incoming-1' },
      { name: 'proj/readme.md', content: 'readme-1' },
    ]);
    const zipBuf2 = await buildZipBuffer([
      { name: 'proj/notes.txt', content: 'incoming-2' },
    ]);

    const createdDirs = new Set();
    const inFlightDirs = new Map();
    const [res1, res2] = await Promise.all([
      extractZipStream({
        stream: Readable.from([zipBuf1]),
        outDir,
        overwrite: false,
        rename: true,
        ensureDir: (d) => ensureDirCached(d, createdDirs, inFlightDirs),
        normalizeSafeRelativePath,
        resolveSafeOutputPath,
      }),
      extractZipStream({
        stream: Readable.from([zipBuf2]),
        outDir,
        overwrite: false,
        rename: true,
        ensureDir: (d) => ensureDirCached(d, createdDirs, inFlightDirs),
        normalizeSafeRelativePath,
        resolveSafeOutputPath,
      }),
    ]);

    assert.equal(
      fs.readFileSync(path.join(existingDir, 'notes.txt'), 'utf8'),
      'existing-notes',
    );
    const savedNotesPaths = [
      res1.find((r) => r.remotePath === 'proj/notes.txt').localPath,
      res2.find((r) => r.remotePath === 'proj/notes.txt').localPath,
    ].sort();
    assert.deepEqual(savedNotesPaths, [
      path.join(existingDir, 'notes (1).txt'),
      path.join(existingDir, 'notes (2).txt'),
    ]);
    const contents = savedNotesPaths
      .map((p) => fs.readFileSync(p, 'utf8'))
      .sort();
    assert.deepEqual(contents, ['incoming-1', 'incoming-2']);
  });
});

describe('Watch filter matcher, deduplicator, and exec hook unit tests', () => {
  it('matches repeatable globs with OR semantics and linear-time safety', () => {
    const matcher = compileFilterMatcher([
      '*.log',
      '*.zip',
      'reports/**/*.csv',
    ]);
    assert.equal(matcher.matches('app.log'), true);
    assert.equal(matcher.matches('nested/dir/server.log'), true);
    assert.equal(matcher.matches('archive.zip'), true);
    assert.equal(matcher.matches('reports/2026/q1/data.csv'), true);
    assert.equal(matcher.matches('photo.png'), false);
    assert.equal(matcher.matches('other/data.csv'), false);

    assert.throws(
      () => compileFilterMatcher(['../evil.txt']),
      /filter pattern/i,
    );
  });

  it('deduplicates repeated file events within a session', () => {
    const dedup = createSessionDeduplicator({ windowMs: 10000 });
    const f1 = { name: 'a.txt', size: 12, uploadedAt: 1700000000000 };
    assert.equal(
      dedup.checkAndRecord('a.txt', f1, 'Phone', 'dev_1', 1000),
      false,
    );
    assert.equal(
      dedup.checkAndRecord('a.txt', f1, 'Phone', 'dev_1', 2000),
      true,
    );
    const f2 = { name: 'a.txt', size: 12, uploadedAt: 1700000005000 };
    assert.equal(
      dedup.checkAndRecord('a.txt', f2, 'Phone', 'dev_1', 5000),
      false,
    );
  });

  it('passes metadata strictly via env vars in --exec and enforces timeout', async () => {
    const tmpDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'hook-unit-'));
    const outFile = path.join(tmpDir, 'hook-out.json');
    const markerFile = path.join(tmpDir, 'pwned');
    const dangerousName = `a; touch ${markerFile}; $(echo hi).txt`;

    const scriptPath = path.join(tmpDir, 'hook.js');
    fs.writeFileSync(
      scriptPath,
      [
        'const fs = require("node:fs");',
        `fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({`,
        '  filePath: process.env.AIRBRIDGE_FILE_PATH,',
        '  remotePath: process.env.AIRBRIDGE_REMOTE_PATH,',
        '  fileSize: process.env.AIRBRIDGE_FILE_SIZE,',
        '  sender: process.env.AIRBRIDGE_SENDER,',
        '}));',
      ].join('\n'),
      'utf8',
    );

    const res = await runExecHook(
      `"${process.execPath}" "${scriptPath}"`,
      {
        filePath: path.join(tmpDir, dangerousName),
        remotePath: dangerousName,
        fileSize: 42,
        sender: 'Phone; echo injected',
      },
      { cwd: tmpDir, timeoutMs: 5000 },
    );

    assert.equal(res.ok, true);
    assert.equal(fs.existsSync(markerFile), false);
    const recorded = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    assert.equal(recorded.filePath, path.join(tmpDir, dangerousName));
    assert.equal(recorded.remotePath, dangerousName);
    assert.equal(recorded.fileSize, '42');
    assert.equal(recorded.sender, 'Phone; echo injected');

    // Timeout enforcement
    const slowRes = await runExecHook(
      `"${process.execPath}" -e "setTimeout(() => {}, 5000)"`,
      { filePath: '/tmp/x', remotePath: 'x', fileSize: 1, sender: 'Host' },
      { cwd: tmpDir, timeoutMs: 150 },
    );
    assert.equal(slowRes.ok, false);
    assert.equal(slowRes.timedOut, true);
  });
});

describe('Persistent WebSocket client reconnect & fatal handling', () => {
  it('stops reconnecting on fatal frames (auth_required, room_full, device_id_conflict) and close code 4003', async () => {
    for (const scenario of [
      {
        type: 'frame',
        payload: { type: 'auth_required', requiresApproval: false },
        expected: /PIN is required/,
      },
      {
        type: 'frame',
        payload: { type: 'room_full', message: 'Room capacity reached' },
        expected: /Room capacity reached/,
      },
      {
        type: 'frame',
        payload: { type: 'device_id_conflict', error: 'Duplicate device ID' },
        expected: /Duplicate device ID/,
      },
      { type: 'close', code: 4003, expected: /Room is full/ },
    ]) {
      let connections = 0;
      class MockWs extends EventEmitter {
        constructor() {
          super();
          connections += 1;
          this.readyState = 1;
          queueMicrotask(() => {
            if (scenario.type === 'frame') {
              this.emit('message', JSON.stringify(scenario.payload));
            } else {
              this.emit('close', { code: scenario.code, reason: 'Room full' });
            }
          });
        }
        close() {
          this.readyState = 3;
        }
        terminate() {
          this.readyState = 3;
        }
      }

      const err = await new Promise((resolve) => {
        const client = createPersistentWsClient({
          baseUrl: 'http://127.0.0.1:5050',
          WebSocketImpl: MockWs,
          reconnectBaseDelayMs: 20,
          reconnectMaxDelayMs: 40,
          onFatalError: (e) => resolve(e),
        });
        client.start();
      });

      assert.match(err.message, scenario.expected);
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(connections, 1);
    }
  });
});

describe('CLI get --rename and watch end-to-end tests', () => {
  it('supports airbridge get --rename for single files and folders against the live AirBridge server', async () => {
    const uploadsDir = process.env.AIRBRIDGE_UPLOADS_DIR;
    fs.mkdirSync(path.join(uploadsDir, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(uploadsDir, 'report.txt'), 'server-report-v2');
    fs.writeFileSync(path.join(uploadsDir, 'docs', 'a.txt'), 'server-folder-a');

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    try {
      const outDir = fs.mkdtempSync(
        path.join(TEST_ROOT_DIR, 'get-rename-out-'),
      );
      fs.writeFileSync(path.join(outDir, 'report.txt'), 'local-report-v1');
      fs.mkdirSync(path.join(outDir, 'docs'), { recursive: true });
      fs.writeFileSync(path.join(outDir, 'docs', 'a.txt'), 'local-folder-a');

      const out1 = createCaptureStream();
      const err1 = createCaptureStream();
      const code1 = await runCli(
        [
          'get',
          'report.txt',
          '--rename',
          '--out',
          outDir,
          '--port',
          String(port),
          '--no-autostart',
          '--no-progress',
          '--json',
        ],
        { stdout: out1, stderr: err1 },
      );
      assert.equal(code1, 0, err1.getText());
      const json1 = JSON.parse(out1.getText());
      assert.equal(
        json1.files[0].localPath,
        path.join(outDir, 'report (1).txt'),
      );
      assert.equal(
        fs.readFileSync(path.join(outDir, 'report.txt'), 'utf8'),
        'local-report-v1',
      );
      assert.equal(
        fs.readFileSync(path.join(outDir, 'report (1).txt'), 'utf8'),
        'server-report-v2',
      );

      // Folder pull with --rename (streamed ZIP extraction)
      const out2 = createCaptureStream();
      const err2 = createCaptureStream();
      const code2 = await runCli(
        [
          'get',
          'docs',
          '--rename',
          '--out',
          outDir,
          '--port',
          String(port),
          '--no-autostart',
          '--no-progress',
          '--json',
        ],
        { stdout: out2, stderr: err2 },
      );
      assert.equal(code2, 0, err2.getText());
      assert.equal(
        fs.readFileSync(path.join(outDir, 'docs', 'a.txt'), 'utf8'),
        'local-folder-a',
      );
      assert.equal(
        fs.readFileSync(path.join(outDir, 'docs', 'a (1).txt'), 'utf8'),
        'server-folder-a',
      );
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('supports watch --yes --rename --filter --exec, deduplication, clipboard NDJSON, interactive TTY, and reconnects', async () => {
    const httpFiles = new Map([
      ['notes.txt', 'hello-notes'],
      ['image.png', 'png-bytes'],
      ['second.txt', 'hello-second'],
    ]);

    let wsClients = new Set();
    let httpServer = null;
    let wss = null;
    let serverPort = 0;

    function startMockServer(listenPort = 0) {
      return new Promise((resolve) => {
        httpServer = http.createServer((req, res) => {
          if (req.url === '/api/info') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                hostname: 'mock-host',
                primaryIp: '127.0.0.1',
                allIps: ['127.0.0.1'],
                platform: 'linux',
                officeSecurity: { enabled: false },
                roomSettings: { roomName: 'Test Room' },
              }),
            );
            return;
          }
          if (req.url && req.url.startsWith('/api/files/')) {
            const rel = decodeURIComponent(req.url.slice('/api/files/'.length));
            if (httpFiles.has(rel)) {
              const body = Buffer.from(httpFiles.get(rel), 'utf8');
              res.writeHead(200, {
                'Content-Type': 'application/octet-stream',
                'Content-Length': String(body.length),
              });
              res.end(body);
              return;
            }
          }
          res.writeHead(404);
          res.end('Not found');
        });
        wss = new WebSocketServer({ server: httpServer, path: '/ws' });
        wsClients = new Set();
        wss.on('connection', (ws) => {
          wsClients.add(ws);
          ws.on('close', () => wsClients.delete(ws));
          ws.send(
            JSON.stringify({
              type: 'init',
              clientId: 'cli_watch_1',
              devices: [{ id: 'cli_watch_1', name: 'CLI' }],
            }),
          );
        });
        httpServer.listen(listenPort, '127.0.0.1', () => {
          serverPort = httpServer.address().port;
          resolve(serverPort);
        });
      });
    }

    async function stopMockServer() {
      for (const client of wsClients) {
        try {
          client.terminate();
        } catch {}
      }
      wsClients.clear();
      if (wss) {
        await new Promise((r) => wss.close(r));
        wss = null;
      }
      if (httpServer) {
        httpServer.closeAllConnections?.();
        await new Promise((r) => httpServer.close(r));
        httpServer = null;
      }
    }

    await startMockServer(0);

    try {
      // 1. Fail fast when stdin is non-TTY and --yes is not passed
      const nonTtyIn = new PassThrough();
      nonTtyIn.isTTY = false;
      const failOut = createCaptureStream();
      const failErr = createCaptureStream();
      const failCode = await runCli(
        ['watch', '--port', String(serverPort), '--no-autostart'],
        { stdout: failOut, stderr: failErr, stdin: nonTtyIn },
      );
      assert.equal(failCode, 1);
      assert.match(failErr.getText(), /--yes/);

      // 2. Unattended watch with --yes --rename --filter --exec --clipboard --json + reconnect
      const outDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'watch-out-'));
      fs.writeFileSync(path.join(outDir, 'notes.txt'), 'existing-notes');

      const hookLogPath = path.join(outDir, 'hook-log.jsonl');
      const hookScript = path.join(outDir, 'hook.js');
      fs.writeFileSync(
        hookScript,
        [
          'const fs = require("node:fs");',
          `fs.appendFileSync(${JSON.stringify(hookLogPath)}, JSON.stringify({`,
          '  filePath: process.env.AIRBRIDGE_FILE_PATH,',
          '  remotePath: process.env.AIRBRIDGE_REMOTE_PATH,',
          '  fileSize: process.env.AIRBRIDGE_FILE_SIZE,',
          '  sender: process.env.AIRBRIDGE_SENDER,',
          '}) + "\\n");',
          'if (process.env.AIRBRIDGE_REMOTE_PATH === "second.txt") process.exit(2);',
        ].join('\n'),
        'utf8',
      );

      const watchOut = createCaptureStream();
      const watchErr = createCaptureStream();
      const abortCtrl = new AbortController();

      const watchPromise = runCli(
        [
          'watch',
          '--yes',
          '--rename',
          '--out',
          outDir,
          '--filter',
          '*.txt',
          '--clipboard',
          '--exec',
          `"${process.execPath}" "${hookScript}"`,
          '--json',
          '--port',
          String(serverPort),
          '--no-autostart',
        ],
        {
          stdout: watchOut,
          stderr: watchErr,
          stdin: nonTtyIn,
          signal: abortCtrl.signal,
          WebSocketImpl: WsPackageWebSocket,
          reconnectBaseDelayMs: 40,
          reconnectMaxDelayMs: 120,
        },
      );

      await waitForCondition(() => wsClients.size === 1);
      const [client1] = [...wsClients];

      // Self-upload should be ignored by default
      client1.send(
        JSON.stringify({
          type: 'files_uploaded',
          sender: 'Self',
          senderDeviceId: 'cli_watch_1',
          isSelfUpload: true,
          files: [
            {
              name: 'notes.txt',
              relativePath: 'notes.txt',
              size: 11,
              uploadedAt: 100,
            },
          ],
        }),
      );

      // Multi-file upload: notes.txt matches *.txt, image.png is filtered out
      const uploadFrame = JSON.stringify({
        type: 'files_uploaded',
        sender: 'Laptop',
        senderDeviceId: 'dev_laptop',
        isSelfUpload: false,
        files: [
          {
            name: 'notes.txt',
            relativePath: 'notes.txt',
            size: 11,
            uploadedAt: 200,
          },
          {
            name: 'image.png',
            relativePath: 'image.png',
            size: 9,
            uploadedAt: 200,
          },
        ],
      });
      client1.send(uploadFrame);

      // Clipboard sync frame
      client1.send(
        JSON.stringify({
          type: 'clipboard_sync',
          payload: {
            id: 'clip_1',
            text: 'copied snippet',
            from: 'Phone',
            timestamp: 300,
          },
        }),
      );

      await waitForCondition(
        () =>
          fs.existsSync(path.join(outDir, 'notes (1).txt')) &&
          fs.existsSync(hookLogPath),
      );

      assert.equal(
        fs.readFileSync(path.join(outDir, 'notes.txt'), 'utf8'),
        'existing-notes',
      );
      assert.equal(
        fs.readFileSync(path.join(outDir, 'notes (1).txt'), 'utf8'),
        'hello-notes',
      );
      assert.equal(fs.existsSync(path.join(outDir, 'image.png')), false);

      // Restart server on the same port to test reconnect + deduplication + hook failure resilience
      await stopMockServer();
      await startMockServer(serverPort);
      await waitForCondition(() => wsClients.size === 1);

      const [client2] = [...wsClients];
      // Re-sending the same uploadFrame should be deduplicated (no notes (2).txt)
      client2.send(uploadFrame);
      // Sending a new file whose hook exits non-zero should still succeed and keep watcher alive
      client2.send(
        JSON.stringify({
          type: 'files_uploaded',
          sender: 'Laptop',
          senderDeviceId: 'dev_laptop',
          isSelfUpload: false,
          files: [
            {
              name: 'second.txt',
              relativePath: 'second.txt',
              size: 12,
              uploadedAt: 400,
            },
          ],
        }),
      );

      await waitForCondition(
        () =>
          fs.existsSync(path.join(outDir, 'second.txt')) &&
          watchOut.getText().includes('"type":"hook_error"'),
      );

      assert.equal(fs.existsSync(path.join(outDir, 'notes (2).txt')), false);

      abortCtrl.abort();
      const exitCode = await watchPromise;
      assert.equal(exitCode, 0);
      await waitForCondition(() => wsClients.size === 0);

      // Verify NDJSON lines are all valid JSON objects
      const lines = watchOut
        .getText()
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      assert.ok(lines.some((l) => l.type === 'connected'));
      assert.ok(lines.some((l) => l.type === 'reconnected'));
      assert.ok(
        lines.some(
          (l) =>
            l.type === 'file_saved' &&
            l.localPath === path.join(outDir, 'notes (1).txt'),
        ),
      );
      assert.ok(
        lines.some(
          (l) => l.type === 'clipboard_sync' && l.text === 'copied snippet',
        ),
      );
      assert.ok(lines.some((l) => l.type === 'hook_error' && l.code === 2));

      const hookEntries = fs
        .readFileSync(hookLogPath, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l));
      assert.equal(hookEntries.length, 2);
      assert.equal(hookEntries[0].filePath, path.join(outDir, 'notes (1).txt'));
      assert.equal(hookEntries[0].remotePath, 'notes.txt');
      assert.equal(hookEntries[0].sender, 'Laptop');

      // 3. Interactive TTY prompt: accept first batch, skip second batch
      const ttyDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'watch-tty-'));
      const ttyIn = new PassThrough();
      ttyIn.isTTY = true;
      const ttyOut = createCaptureStream();
      const ttyErr = createCaptureStream();
      const ttyAbort = new AbortController();

      const ttyWatchPromise = runCli(
        [
          'watch',
          '--out',
          ttyDir,
          '--port',
          String(serverPort),
          '--no-autostart',
        ],
        {
          stdout: ttyOut,
          stderr: ttyErr,
          stdin: ttyIn,
          signal: ttyAbort.signal,
          WebSocketImpl: WsPackageWebSocket,
        },
      );

      try {
        await waitForCondition(() => wsClients.size === 1);
        const [ttyClient] = [...wsClients];

        ttyClient.send(
          JSON.stringify({
            type: 'files_uploaded',
            sender: 'Phone',
            isSelfUpload: false,
            files: [
              {
                name: 'notes.txt',
                relativePath: 'notes.txt',
                size: 11,
                uploadedAt: 500,
              },
            ],
          }),
        );
        await waitForCondition(() =>
          ttyErr.getText().includes('Download? [y/N]'),
        );
        ttyIn.write('y\n');
        await waitForCondition(() =>
          fs.existsSync(path.join(ttyDir, 'notes.txt')),
        );

        ttyClient.send(
          JSON.stringify({
            type: 'files_uploaded',
            sender: 'Phone',
            isSelfUpload: false,
            files: [
              {
                name: 'second.txt',
                relativePath: 'second.txt',
                size: 12,
                uploadedAt: 600,
              },
            ],
          }),
        );
        await waitForCondition(() => ttyErr.getText().includes('second.txt'));
        ttyIn.write('n\n');
        await waitForCondition(() =>
          ttyErr.getText().includes('Skipped 1 file(s)'),
        );
        assert.equal(fs.existsSync(path.join(ttyDir, 'second.txt')), false);
      } finally {
        ttyAbort.abort();
      }
      const ttyCode = await ttyWatchPromise;
      assert.equal(ttyCode, 0);
    } finally {
      await stopMockServer();
    }
  });
});
