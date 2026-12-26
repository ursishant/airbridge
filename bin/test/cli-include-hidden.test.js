'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { execFileSync } = require('node:child_process');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-cli-hidden-test-'),
);
process.env.DISABLE_HTTPS = '1';
process.env.AIRBRIDGE_NO_AUTO_OPEN = '1';
process.env.AIRBRIDGE_DISABLE_CLIPBOARD_POLL = '1';
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.NODE_ENV = 'test';

const { app, stateStore, BOOT_HOST_SECRET } = require('../../server/index');
const {
  writeHostRuntimeToken,
} = require('../../server/security/hostRuntimeToken');
const { runCli } = require('../airbridge');
const { parseArgs, getHelpText } = require('../lib/args');
const { stageLocalPaths } = require('../lib/stage');

function createCaptureStream() {
  const chunks = [];
  return {
    isTTY: false,
    write(chunk) {
      chunks.push(String(chunk));
      return true;
    },
    toString() {
      return chunks.join('');
    },
  };
}

async function withServer(fn) {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    writeHostRuntimeToken({
      appDataDir: process.env.AIRBRIDGE_DATA_DIR,
      port,
      token: BOOT_HOST_SECRET,
      pid: process.pid,
    });
    return await fn({ server, port, baseUrl });
  } finally {
    if (typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
    await new Promise((resolve) => server.close(resolve));
  }
}

after(() => {
  try {
    stateStore.flush();
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

describe('CLI --include-hidden flag and explicit dotfile transfers', () => {
  it('parses --include-hidden for send, documents it in help, and rejects it on non-send commands', () => {
    const parsedSend = parseArgs(['send', '--include-hidden', './project']);
    assert.equal(parsedSend.command, 'send');
    assert.equal(parsedSend.includeHidden, true);

    const parsedDefault = parseArgs(['send', './project']);
    assert.equal(parsedDefault.includeHidden, false);

    assert.throws(
      () => parseArgs(['get', '--include-hidden', 'file.txt']),
      /--include-hidden is only supported with "send"/,
    );
    assert.throws(
      () => parseArgs(['watch', '--include-hidden']),
      /--include-hidden is only supported with "send"/,
    );

    assert.match(getHelpText(), /--include-hidden/);
  });

  it('sends explicit dotfiles (.env, .github) and --name .env.local without extra flags', async () => {
    const uploadsDir = process.env.AIRBRIDGE_UPLOADS_DIR;
    const workDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'explicit-'));
    fs.writeFileSync(path.join(workDir, '.env'), 'API_KEY=demo\n');
    fs.mkdirSync(path.join(workDir, '.github', 'workflows'), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(workDir, '.github', 'workflows', 'ci.yml'),
      'name: CI\n',
    );

    await withServer(async ({ baseUrl }) => {
      // 1. Explicit .env via HTTP streaming upload (disableLocalStage: true)
      const out1 = createCaptureStream();
      const err1 = createCaptureStream();
      const code1 = await runCli(
        ['send', '.env', '--url', baseUrl, '--no-progress'],
        {
          cwd: workDir,
          stdout: out1,
          stderr: err1,
          disableLocalStage: true,
        },
      );
      assert.equal(code1, 0, err1.toString());
      assert.equal(
        fs.readFileSync(path.join(uploadsDir, '.env'), 'utf8'),
        'API_KEY=demo\n',
      );

      // 2. Explicit .github directory via local host staging
      const out2 = createCaptureStream();
      const err2 = createCaptureStream();
      const code2 = await runCli(
        ['send', '.github', '--url', baseUrl, '--no-progress'],
        {
          cwd: workDir,
          stdout: out2,
          stderr: err2,
        },
      );
      assert.equal(code2, 0, err2.toString());
      assert.equal(
        fs.readFileSync(
          path.join(uploadsDir, '.github', 'workflows', 'ci.yml'),
          'utf8',
        ),
        'name: CI\n',
      );

      // 3. Piped stdin with --name .env.local
      const out3 = createCaptureStream();
      const err3 = createCaptureStream();
      const stdinStream = Readable.from([Buffer.from('LOCAL_PORT=3000\n')]);
      stdinStream.isTTY = false;
      const code3 = await runCli(
        [
          'send',
          '--name',
          '.env.local',
          '-',
          '--url',
          baseUrl,
          '--no-progress',
        ],
        {
          cwd: workDir,
          stdin: stdinStream,
          stdout: out3,
          stderr: err3,
        },
      );
      assert.equal(code3, 0, err3.toString());
      assert.equal(
        fs.readFileSync(path.join(uploadsDir, '.env.local'), 'utf8'),
        'LOCAL_PORT=3000\n',
      );

      // Verify catalog lists .env, .env.local, and .github
      const listRes = await fetch(`${baseUrl}/api/files`);
      assert.equal(listRes.status, 200);
      const listData = await listRes.json();
      const names = listData.files.map((f) => f.name);
      assert.equal(names.includes('.env'), true);
      assert.equal(names.includes('.env.local'), true);
      assert.equal(names.includes('.github'), true);
    });
  });

  it('skips dotfiles by default with --include-hidden hint, and uploads non-blocked dotfiles intact with --include-hidden across catalog and ZIP download', async () => {
    const uploadsDir = process.env.AIRBRIDGE_UPLOADS_DIR;
    const workDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'project-'));
    const projDefault = path.join(workDir, 'proj-default');
    const projHidden = path.join(workDir, 'proj-hidden');

    for (const dir of [projDefault, projHidden]) {
      fs.mkdirSync(path.join(dir, '.github', 'workflows'), { recursive: true });
      fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
      fs.mkdirSync(path.join(dir, '.ssh'), { recursive: true });
      fs.mkdirSync(path.join(dir, '.GNUPG'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'index.js'), 'console.log("hi");\n');
      fs.writeFileSync(path.join(dir, '.env'), 'SECRET=ok\n');
      fs.writeFileSync(
        path.join(dir, '.github', 'workflows', 'ci.yml'),
        'on: push\n',
      );
      fs.writeFileSync(path.join(dir, '.git', 'config'), '[core]\n');
      fs.writeFileSync(path.join(dir, '.DS_Store'), 'junk');
      fs.writeFileSync(path.join(dir, '.airbridge_state.json'), '{}');
      fs.writeFileSync(path.join(dir, '.ssh', 'id_rsa'), 'PRIVATE');
      fs.writeFileSync(path.join(dir, '.GNUPG', 'secring.gpg'), 'GPG_KEY');
    }

    await withServer(async ({ baseUrl }) => {
      // 1. Default folder walk skips dotfiles and prints hint naming --include-hidden
      const outDefault = createCaptureStream();
      const errDefault = createCaptureStream();
      const codeDefault = await runCli(
        ['send', 'proj-default', '--url', baseUrl, '--no-progress'],
        {
          cwd: workDir,
          stdout: outDefault,
          stderr: errDefault,
          disableLocalStage: true,
        },
      );
      assert.equal(codeDefault, 0, errDefault.toString());
      assert.match(outDefault.toString(), /Skipped \d+ hidden dot-prefixed/);
      assert.match(outDefault.toString(), /--include-hidden/);
      assert.equal(
        fs.existsSync(path.join(uploadsDir, 'proj-default', 'index.js')),
        true,
      );
      assert.equal(
        fs.existsSync(path.join(uploadsDir, 'proj-default', '.env')),
        false,
      );

      // 2. --include-hidden folder walk uploads .env, .github/workflows/ci.yml, .git/config and skips .DS_Store, .ssh, .GNUPG, .airbridge_*
      const outHidden = createCaptureStream();
      const errHidden = createCaptureStream();
      const codeHidden = await runCli(
        [
          'send',
          '--include-hidden',
          'proj-hidden',
          '--url',
          baseUrl,
          '--no-progress',
        ],
        {
          cwd: workDir,
          stdout: outHidden,
          stderr: errHidden,
        },
      );
      assert.equal(codeHidden, 0, errHidden.toString());
      assert.equal(
        fs.readFileSync(path.join(uploadsDir, 'proj-hidden', '.env'), 'utf8'),
        'SECRET=ok\n',
      );
      assert.equal(
        fs.readFileSync(
          path.join(
            uploadsDir,
            'proj-hidden',
            '.github',
            'workflows',
            'ci.yml',
          ),
          'utf8',
        ),
        'on: push\n',
      );
      assert.equal(
        fs.readFileSync(
          path.join(uploadsDir, 'proj-hidden', '.git', 'config'),
          'utf8',
        ),
        '[core]\n',
      );
      assert.equal(
        fs.existsSync(path.join(uploadsDir, 'proj-hidden', '.DS_Store')),
        false,
      );
      assert.equal(
        fs.existsSync(
          path.join(uploadsDir, 'proj-hidden', '.airbridge_state.json'),
        ),
        false,
      );
      assert.equal(
        fs.existsSync(path.join(uploadsDir, 'proj-hidden', '.ssh')),
        false,
      );
      assert.equal(
        fs.existsSync(path.join(uploadsDir, 'proj-hidden', '.GNUPG')),
        false,
      );

      // 3. Folder manifest and ZIP archive preserve .env, .github/workflows/ci.yml, and .git/config
      const manifestRes = await fetch(
        `${baseUrl}/api/folder-manifest/proj-hidden`,
      );
      assert.equal(manifestRes.status, 200);
      const manifestData = await manifestRes.json();
      const manifestPaths = manifestData.files
        .map((f) => f.relativePath)
        .sort();
      assert.deepEqual(manifestPaths, [
        '.env',
        '.git/config',
        '.github/workflows/ci.yml',
        'index.js',
      ]);

      const zipRes = await fetch(`${baseUrl}/api/download-folder/proj-hidden`);
      assert.equal(zipRes.status, 200);
      const zipPath = path.join(workDir, 'proj-hidden.zip');
      fs.writeFileSync(zipPath, Buffer.from(await zipRes.arrayBuffer()));

      const extractDir = path.join(workDir, 'extracted');
      fs.mkdirSync(extractDir, { recursive: true });
      execFileSync('unzip', ['-q', zipPath, '-d', extractDir]);
      assert.equal(
        fs.readFileSync(path.join(extractDir, 'proj-hidden', '.env'), 'utf8'),
        'SECRET=ok\n',
      );
      assert.equal(
        fs.readFileSync(
          path.join(
            extractDir,
            'proj-hidden',
            '.github',
            'workflows',
            'ci.yml',
          ),
          'utf8',
        ),
        'on: push\n',
      );
      assert.equal(
        fs.readFileSync(
          path.join(extractDir, 'proj-hidden', '.git', 'config'),
          'utf8',
        ),
        '[core]\n',
      );
    });
  });

  it('rejects sensitive/internal targets (.ssh, .gnupg, .airbridge_*) even when --include-hidden is passed', async () => {
    const workDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'blocked-'));
    fs.mkdirSync(path.join(workDir, '.ssh'), { recursive: true });
    fs.writeFileSync(path.join(workDir, '.ssh', 'id_rsa'), 'KEY');
    fs.mkdirSync(path.join(workDir, '.GnuPG'), { recursive: true });
    fs.writeFileSync(path.join(workDir, '.GnuPG', 'secring.gpg'), 'KEY');
    fs.writeFileSync(path.join(workDir, '.airbridge_state.json'), '{}');

    await withServer(async ({ baseUrl }) => {
      for (const target of ['.ssh', '.GnuPG', '.airbridge_state.json']) {
        for (const disableLocalStage of [false, true]) {
          const out = createCaptureStream();
          const err = createCaptureStream();
          const code = await runCli(
            [
              'send',
              '--include-hidden',
              target,
              '--url',
              baseUrl,
              '--no-progress',
            ],
            {
              cwd: workDir,
              stdout: out,
              stderr: err,
              disableLocalStage,
            },
          );
          assert.equal(
            code,
            1,
            `Expected rejection for ${target} (disableLocalStage=${disableLocalStage})`,
          );
        }
      }
    });
  });

  it('falls back from local host staging to HTTP streaming when an older server does not acknowledge includeHidden', async () => {
    const uploadsDir = process.env.AIRBRIDGE_UPLOADS_DIR;
    const workDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'fallback-'));
    const fallbackDir = path.join(workDir, 'fallback-app');
    fs.mkdirSync(fallbackDir, { recursive: true });
    fs.writeFileSync(path.join(fallbackDir, 'app.txt'), 'hello');
    fs.writeFileSync(path.join(fallbackDir, '.env'), 'FALLBACK=1');

    // Unit test stageLocalPaths setting includeHiddenUnsupported
    await assert.rejects(
      () =>
        stageLocalPaths({
          baseUrl: 'http://127.0.0.1:5050',
          paths: [fallbackDir],
          hostToken: BOOT_HOST_SECRET,
          includeHidden: true,
          fetchImpl: async () =>
            new Response(
              JSON.stringify({
                success: true,
                staged: true,
                files: [],
              }),
              {
                status: 200,
                headers: { 'content-type': 'application/json' },
              },
            ),
        }),
      (err) => err && err.includeHiddenUnsupported === true,
    );

    // End-to-end CLI fallback: simulate older /api/host/stage returning 200 without includeHiddenApplied
    await withServer(async ({ baseUrl }) => {
      let stageCalled = false;
      let uploadCalled = false;
      const wrappedFetch = async (url, init) => {
        const urlStr = String(url);
        if (urlStr.endsWith('/api/host/stage')) {
          stageCalled = true;
          return new Response(
            JSON.stringify({
              success: true,
              staged: true,
              files: [{ name: 'app.txt', size: 5 }],
              skippedHidden: ['fallback-app/.env'],
            }),
            {
              status: 200,
              headers: { 'content-type': 'application/json' },
            },
          );
        }
        if (urlStr.endsWith('/api/upload')) {
          uploadCalled = true;
        }
        return fetch(url, init);
      };

      const out = createCaptureStream();
      const err = createCaptureStream();
      const code = await runCli(
        [
          'send',
          '--include-hidden',
          'fallback-app',
          '--url',
          baseUrl,
          '--no-progress',
        ],
        {
          cwd: workDir,
          stdout: out,
          stderr: err,
          fetchImpl: wrappedFetch,
        },
      );
      assert.equal(code, 0, err.toString());
      assert.equal(stageCalled, true);
      assert.equal(uploadCalled, true);
      assert.equal(
        fs.readFileSync(path.join(uploadsDir, 'fallback-app', '.env'), 'utf8'),
        'FALLBACK=1',
      );
    });
  });
});
