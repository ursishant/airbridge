'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const argsModule = require('../lib/args');
const { parseArgs } = argsModule;

const VALID_SHA256 = 'a'.repeat(64);
const EXPECTED_SHA256 = `${'AA:'.repeat(31)}AA`;

describe('bin/lib/args.js consolidated option parsing and action validation', () => {
  it('preserves public module exports', () => {
    assert.deepEqual(Object.keys(argsModule).sort(), [
      'CLI_SPEC',
      'SUPPORTED_COMPLETION_SHELLS',
      'getHelpText',
      'parseArgs',
    ]);
  });

  it('parses space-separated and equals-syntax forms identically for standard value options', () => {
    const spaceArgs = parseArgs(
      [
        'send',
        '--passphrase',
        '  secret pass  ',
        '--qr-pin',
        '1234',
        '--qr-expire',
        '24h',
        '--qr-max-downloads',
        '5',
        '--name',
        '  report.txt  ',
        '--exclude',
        '*.tmp',
        '--exclude-file',
        '  /tmp/.ignore  ',
        '--concurrency',
        '8',
        '--throttle',
        '2m',
        '--to',
        'dev-a,dev-b',
        '--target',
        'dev-c',
        '--device',
        'dev-d',
        '--host',
        '192.168.1.10',
        '--port',
        '8080',
        '--pin',
        '9999',
        '--ca-cert',
        '  /tmp/ca.pem  ',
        '--fingerprint',
        VALID_SHA256,
        '--host-alias',
        '  office  ',
        '--remember-as',
        '  studio  ',
        '--timeout',
        '4500',
        '--hostname',
        '  my-host.local  ',
        '--sender',
        'Alice',
        '--platform',
        'linux',
        '-',
      ],
      {},
    );

    const equalsArgs = parseArgs(
      [
        'send',
        '--passphrase=  secret pass  ',
        '--qr-pin=1234',
        '--qr-expire=24h',
        '--qr-max-downloads=5',
        '--name=  report.txt  ',
        '--exclude=*.tmp',
        '--exclude-file=  /tmp/.ignore  ',
        '--concurrency=8',
        '--throttle=2m',
        '--to=dev-a,dev-b',
        '--target=dev-c',
        '--device=dev-d',
        '--host=192.168.1.10',
        '--port=8080',
        '--pin=9999',
        '--ca-cert=  /tmp/ca.pem  ',
        `--fingerprint=${VALID_SHA256}`,
        '--host-alias=  office  ',
        '--remember-as=  studio  ',
        '--timeout=4500',
        '--hostname=  my-host.local  ',
        '--sender=Alice',
        '--platform=linux',
        '-',
      ],
      {},
    );

    assert.deepEqual(equalsArgs, spaceArgs);
    assert.equal(spaceArgs.passphrase, '  secret pass  ');
    assert.equal(spaceArgs.qr, true);
    assert.equal(spaceArgs.qrPin, '1234');
    assert.equal(spaceArgs.qrExpire, '24h');
    assert.equal(spaceArgs.qrMaxDownloads, 5);
    assert.equal(spaceArgs.name, 'report.txt');
    assert.deepEqual(spaceArgs.exclude, ['*.tmp']);
    assert.deepEqual(spaceArgs.excludeFiles, ['  /tmp/.ignore  ']);
    assert.equal(spaceArgs.concurrency, 8);
    assert.equal(spaceArgs.throttleBytesPerSec, 2 * 1024 * 1024);
    assert.deepEqual(spaceArgs.recipients, [
      'dev-a',
      'dev-b',
      'dev-c',
      'dev-d',
    ]);
    assert.equal(spaceArgs.host, '192.168.1.10');
    assert.equal(spaceArgs.port, 8080);
    assert.equal(spaceArgs.portExplicit, true);
    assert.equal(spaceArgs.pin, '9999');
    assert.equal(spaceArgs.caCert, '/tmp/ca.pem');
    assert.equal(spaceArgs.fingerprint, EXPECTED_SHA256);
    assert.equal(spaceArgs.hostAlias, 'office');
    assert.equal(spaceArgs.hostAliasExplicit, true);
    assert.equal(spaceArgs.remember, 'studio');
    assert.equal(spaceArgs.timeout, 4500);
    assert.equal(spaceArgs.hostname, 'my-host.local');
    assert.equal(spaceArgs.sender, 'Alice');
    assert.equal(spaceArgs.platform, 'linux');
  });

  it('parses --passphrase-env, --passphrase-file, --url, and --out in both forms', () => {
    const envSpace = parseArgs(
      ['get', '--passphrase-env', '  MY_PASS  ', 'file.abenc'],
      {},
    );
    const envEquals = parseArgs(
      ['get', '--passphrase-env=  MY_PASS  ', 'file.abenc'],
      {},
    );
    assert.equal(envSpace.passphraseEnv, 'MY_PASS');
    assert.deepEqual(envEquals, envSpace);

    const fileSpace = parseArgs(
      ['get', '--passphrase-file', '  /tmp/pass.txt  ', 'file.abenc'],
      {},
    );
    const fileEquals = parseArgs(
      ['get', '--passphrase-file=  /tmp/pass.txt  ', 'file.abenc'],
      {},
    );
    assert.equal(fileSpace.passphraseFile, '  /tmp/pass.txt  ');
    assert.deepEqual(fileEquals, fileSpace);

    const urlSpace = parseArgs(
      ['ls', '--url', 'https://files.example.com:8443'],
      {},
    );
    const urlEquals = parseArgs(
      ['ls', '--url=https://files.example.com:8443'],
      {},
    );
    assert.equal(urlSpace.baseUrl, 'https://files.example.com:8443');
    assert.equal(urlSpace.port, 8443);
    assert.equal(urlSpace.portExplicit, true);
    assert.deepEqual(urlEquals, urlSpace);

    const outSpace = parseArgs(['get', '--out', '/tmp/downloads', 'a.txt'], {});
    const outEquals = parseArgs(['get', '--out=/tmp/downloads', 'a.txt'], {});
    const outShort = parseArgs(['get', '-o', '/tmp/downloads', 'a.txt'], {});
    assert.equal(outSpace.out, '/tmp/downloads');
    assert.deepEqual(outEquals, outSpace);
    assert.deepEqual(outShort, outSpace);

    const outStdoutShort = parseArgs(['get', '-o', '-', 'a.txt'], {});
    const outStdoutEquals = parseArgs(['get', '--out=-', 'a.txt'], {});
    assert.equal(outStdoutShort.stdout, true);
    assert.equal(outStdoutShort.out, null);
    assert.deepEqual(outStdoutEquals, outStdoutShort);
  });

  it('preserves per-flag empty and whitespace-only value rules', () => {
    // --passphrase does not trim; whitespace-only is allowed, empty string is rejected
    const wsPass = parseArgs(['get', '--passphrase', '   ', 'a.abenc'], {});
    assert.equal(wsPass.passphrase, '   ');
    const wsPassEq = parseArgs(['get', '--passphrase=   ', 'a.abenc'], {});
    assert.equal(wsPassEq.passphrase, '   ');

    assert.throws(() => parseArgs(['get', '--passphrase', '', 'a.abenc'], {}), {
      message: 'Missing value for --passphrase',
    });
    assert.throws(() => parseArgs(['get', '--passphrase=', 'a.abenc'], {}), {
      message: 'Missing value for --passphrase',
    });

    // Blank values rejected for trimmed and non-blank-raw options
    const rejectBlankFlags = [
      '--passphrase-env',
      '--passphrase-file',
      '--name',
      '--exclude-file',
      '--ca-cert',
      '--host-alias',
      '--remember-as',
      '--hostname',
    ];
    for (const flag of rejectBlankFlags) {
      assert.throws(() => parseArgs(['send', flag, '   ', '-'], {}), {
        message: `Missing value for ${flag}`,
      });
      assert.throws(() => parseArgs(['send', `${flag}=   `, '-'], {}), {
        message: `Missing value for ${flag}`,
      });
      assert.throws(() => parseArgs(['send', `${flag}=`, '-'], {}), {
        message: `Missing value for ${flag}`,
      });
    }

    // --out= rejects empty string
    assert.throws(() => parseArgs(['get', '--out=', 'a.txt'], {}), {
      message: 'Missing value for --out',
    });
  });

  it('preserves exact alias names in errors and rejects equals syntax on short flags -o and -p', () => {
    assert.throws(() => parseArgs(['get', '-o'], {}), {
      message: 'Missing value for -o',
    });
    assert.throws(() => parseArgs(['get', '--out'], {}), {
      message: 'Missing value for --out',
    });
    assert.throws(() => parseArgs(['get', '-o=/tmp/out', 'a.txt'], {}), {
      message: 'Unknown option: -o=/tmp/out',
    });

    assert.throws(() => parseArgs(['ls', '-p'], {}), {
      message: 'Missing value for -p',
    });
    assert.throws(() => parseArgs(['ls', '--port'], {}), {
      message: 'Missing value for --port',
    });
    assert.throws(() => parseArgs(['ls', '-p', 'notaport'], {}), {
      message: 'Invalid port for -p: notaport',
    });
    assert.throws(() => parseArgs(['ls', '--port', 'notaport'], {}), {
      message: 'Invalid port for --port: notaport',
    });
    assert.throws(() => parseArgs(['ls', '--port=notaport'], {}), {
      message: 'Invalid port for --port: notaport',
    });
    assert.throws(() => parseArgs(['ls', '-p=8080'], {}), {
      message: 'Unknown option: -p=8080',
    });

    for (const alias of ['--to', '--target', '--device']) {
      assert.throws(() => parseArgs(['send', alias], {}), {
        message: `Missing value for ${alias}`,
      });
    }
  });

  it('preserves special lookahead behavior for -t/--text and --remember', () => {
    const bareText = parseArgs(['-t'], {});
    assert.equal(bareText.command, 'clipboard');
    assert.equal(bareText.readStdin, true);

    const textEq = parseArgs(['--text=hello world'], {});
    assert.equal(textEq.command, 'clipboard');
    assert.equal(textEq.text, 'hello world');

    const rememberBare = parseArgs(['ls', '--remember'], {});
    assert.equal(rememberBare.remember, true);

    const rememberLookahead = parseArgs(['ls', '--remember', 'desk'], {});
    assert.equal(rememberLookahead.remember, 'desk');

    const rememberEq = parseArgs(['ls', '--remember=desk'], {});
    assert.equal(rememberEq.remember, 'desk');

    assert.throws(() => parseArgs(['ls', '--remember='], {}), {
      message: 'Missing value for --remember',
    });
  });

  it('validates all 7 toggle actions and error messages for context-menu and autostart', () => {
    const validActions = [
      'on',
      'enable',
      'install',
      'off',
      'disable',
      'uninstall',
      'status',
    ];

    for (const action of validActions) {
      const upperPadded = `  ${action.toUpperCase()}  `;
      const cm = parseArgs(['context-menu', upperPadded], {});
      assert.equal(cm.command, 'context-menu');
      assert.equal(cm.contextMenuAction, action);

      const auto = parseArgs(['autostart', upperPadded], {});
      assert.equal(auto.command, 'autostart');
      assert.equal(auto.autostartAction, action);
    }

    assert.throws(() => parseArgs(['context-menu', 'bogus'], {}), {
      message:
        'Invalid context-menu action "bogus". Expected one of: on, off, status.',
    });

    assert.throws(() => parseArgs(['autostart', 'bogus'], {}), {
      message:
        'Invalid autostart action "bogus". Expected one of: on, off, status.',
    });
  });
});

describe('Positional argument guards and unsupported flag warnings', () => {
  const fs = require('node:fs');
  const http = require('node:http');
  const os = require('node:os');
  const path = require('node:path');
  const { runCli } = require('../airbridge');

  function createCaptureIo(extra = {}) {
    let out = '';
    let err = '';
    return {
      stdout: {
        write(chunk) {
          out += String(chunk);
        },
      },
      stderr: {
        write(chunk) {
          err += String(chunk);
        },
      },
      getOut: () => out,
      getErr: () => err,
      ...extra,
    };
  }

  it('rejects unexpected positional arguments on zero-argument commands with recovery hints', () => {
    for (const cmd of ['start', 'stop', 'restart', 'status']) {
      assert.throws(
        () => parseArgs([cmd, 'studio'], {}),
        new RegExp(
          `Unexpected positional argument\\(s\\) for "${cmd}": studio.*--host-alias studio`,
        ),
      );
    }

    assert.throws(
      () => parseArgs(['ls', 'subfolder'], {}),
      /Unexpected positional argument\(s\) for "ls": subfolder/,
    );
    assert.throws(
      () => parseArgs(['peers', 'extra'], {}),
      /Unexpected positional argument\(s\) for "peers": extra/,
    );
    assert.throws(
      () => parseArgs(['discover', 'extra'], {}),
      /Unexpected positional argument\(s\) for "discover": extra/,
    );
    assert.throws(
      () => parseArgs(['paste', 'extra'], {}),
      /Cannot combine clipboard read mode/,
    );
    assert.throws(
      () => parseArgs(['install-context-menu', 'extra'], {}),
      /Unexpected positional argument\(s\) for "install-context-menu": extra/,
    );
    assert.throws(
      () => parseArgs(['uninstall-context-menu', 'extra'], {}),
      /Unexpected positional argument\(s\) for "uninstall-context-menu": extra/,
    );
  });

  it('rejects extra positional arguments on bounded-arity commands while allowing valid forms', () => {
    assert.throws(
      () => parseArgs(['clipboard', 'hello', 'world'], {}),
      /Unexpected positional argument\(s\) for "clipboard": world.*quote multi-word text.*stdin/i,
    );
    assert.throws(
      () => parseArgs(['-t', 'hello', 'world'], {}),
      /Unexpected positional argument\(s\) for "clipboard": world.*quote multi-word text.*stdin/i,
    );
    assert.throws(
      () => parseArgs(['clipboard', '-', 'extra'], {}),
      /Unexpected positional argument\(s\) for "clipboard": extra/,
    );

    assert.throws(
      () => parseArgs(['autostart', 'on', 'extra'], {}),
      /Unexpected positional argument\(s\) for "autostart": extra/,
    );
    assert.throws(
      () => parseArgs(['context-menu', 'off', 'extra'], {}),
      /Unexpected positional argument\(s\) for "context-menu": extra/,
    );
    assert.throws(
      () => parseArgs(['hosts', 'list', 'extra'], {}),
      /Unexpected positional argument\(s\) for "hosts list": extra/,
    );
    assert.throws(
      () =>
        parseArgs(
          ['hosts', 'add', 'studio', 'http://192.168.1.20:5050', 'extra'],
          {},
        ),
      /Unexpected positional argument\(s\) for "hosts add": extra/,
    );
    assert.throws(
      () =>
        parseArgs(
          [
            'hosts',
            'add',
            'studio',
            '--url',
            'http://192.168.1.20:5050',
            'extra',
          ],
          {},
        ),
      /Unexpected positional argument\(s\) for "hosts add": extra/,
    );
    assert.throws(
      () => parseArgs(['hosts', 'remove', 'studio', 'extra'], {}),
      /Unexpected positional argument\(s\) for "hosts remove": extra/,
    );
    assert.throws(
      () => parseArgs(['hosts', 'default', 'studio', 'extra'], {}),
      /Unexpected positional argument\(s\) for "hosts default": extra/,
    );

    // Valid multi-argument forms remain accepted
    const hostsAdd = parseArgs(
      ['hosts', 'add', 'studio', 'http://192.168.1.20:5050'],
      {},
    );
    assert.equal(hostsAdd.command, 'hosts');
    assert.equal(hostsAdd.hostsAction, 'add');
    assert.deepEqual(hostsAdd.paths, ['studio', 'http://192.168.1.20:5050']);
    assert.deepEqual(hostsAdd.warnings, []);

    const sendMulti = parseArgs(['send', 'file1.txt', 'file2.txt'], {});
    assert.equal(sendMulti.command, 'send');
    assert.deepEqual(sendMulti.paths, ['file1.txt', 'file2.txt']);
    assert.deepEqual(sendMulti.warnings, []);

    const getMulti = parseArgs(['get', 'path1.txt', 'path2.txt'], {});
    assert.equal(getMulti.command, 'get');
    assert.deepEqual(getMulti.paths, ['path1.txt', 'path2.txt']);
    assert.deepEqual(getMulti.warnings, []);

    const quotedClipboard = parseArgs(['clipboard', 'hello world'], {});
    assert.equal(quotedClipboard.command, 'clipboard');
    assert.equal(quotedClipboard.text, 'hello world');
    assert.deepEqual(quotedClipboard.warnings, []);

    // --help and --version bypass positional guards and warnings
    const helpStop = parseArgs(['stop', 'studio', '--help', '--zip'], {});
    assert.equal(helpStop.help, true);
    assert.deepEqual(helpStop.warnings, []);

    const versionClip = parseArgs(
      ['clipboard', 'hello', 'world', '--version', '--zip'],
      {},
    );
    assert.equal(versionClip.version, true);
    assert.deepEqual(versionClip.warnings, []);
  });

  it('populates parsed.warnings for unsupported explicit flags and never warns for env vars or supported flags', () => {
    const getWithExclude = parseArgs(
      ['get', '--exclude', '*.tmp', '--all'],
      {},
    );
    assert.equal(getWithExclude.warnings.length, 1);
    assert.match(getWithExclude.warnings[0], /"get".*--exclude/);

    const sendWithZip = parseArgs(['send', '--zip', 'file.txt'], {});
    assert.equal(sendWithZip.warnings.length, 1);
    assert.match(sendWithZip.warnings[0], /"send".*--zip/);

    const lsNoProgress = parseArgs(['ls', '--no-progress'], {});
    assert.equal(lsNoProgress.warnings.length, 1);
    assert.match(lsNoProgress.warnings[0], /"ls".*--no-progress/);

    const completionsJson = parseArgs(['completions', 'bash', '--json'], {});
    assert.equal(completionsJson.warnings.length, 1);
    assert.match(completionsJson.warnings[0], /"completions".*--json/);

    const hostsTimeout = parseArgs(['hosts', 'list', '--timeout', '1000'], {});
    assert.equal(hostsTimeout.warnings.length, 1);
    assert.match(hostsTimeout.warnings[0], /"hosts list".*--timeout/);

    // Supported watch --remember and --remember-as produce no warnings
    const watchRemember = parseArgs(
      ['watch', '--url', 'http://192.168.1.20:5050', '--remember', 'studio'],
      {},
    );
    assert.equal(watchRemember.remember, 'studio');
    assert.deepEqual(watchRemember.warnings, []);

    const watchRememberAs = parseArgs(
      ['watch', '--url', 'http://192.168.1.20:5050', '--remember-as', 'studio'],
      {},
    );
    assert.equal(watchRememberAs.remember, 'studio');
    assert.deepEqual(watchRememberAs.warnings, []);

    // Environment variables must never produce unsupported-flag warnings
    const fullEnv = {
      AIRBRIDGE_HOST: '192.168.1.20',
      AIRBRIDGE_PORT: '5055',
      AIRBRIDGE_URL: 'http://192.168.1.20:5055',
      AIRBRIDGE_PIN: '1234',
      AIRBRIDGE_HOST_ALIAS: 'studio',
      AIRBRIDGE_CA_CERT: '/tmp/ca.pem',
      AIRBRIDGE_TLS_FINGERPRINT: VALID_SHA256,
    };
    for (const argv of [
      ['completions', 'bash'],
      ['hosts', 'list'],
      ['discover'],
      ['status'],
      ['ls'],
      ['get', '--all'],
      ['send', 'file.txt'],
    ]) {
      const parsed = parseArgs(argv, fullEnv);
      assert.deepEqual(
        parsed.warnings,
        [],
        `Expected no env-var warnings for ${argv.join(' ')}`,
      );
    }

    // Existing hard errors remain hard errors
    assert.throws(
      () => parseArgs(['get', '--encrypt', 'file.txt'], {}),
      /--encrypt is only supported with "send"/,
    );
    assert.throws(
      () => parseArgs(['watch', '--stdout'], {}),
      /Cannot use --stdout with "watch"/,
    );
    assert.throws(
      () => parseArgs(['get', '--resume', '--zip', 'folder'], {}),
      /Cannot combine --resume with --zip/,
    );
  });

  it('runCli fails fast on extra positional args and writes unsupported-flag warnings to stderr only', async () => {
    for (const [argv, pattern] of [
      [['clipboard', 'hello', 'world'], /quote multi-word text/i],
      [['stop', 'studio'], /--host-alias studio/],
      [['restart', 'studio'], /--host-alias studio/],
      [['ls', 'subfolder'], /Unexpected positional argument\(s\) for "ls"/],
    ]) {
      const io = createCaptureIo({ env: {} });
      const code = await runCli(argv, io);
      assert.equal(code, 1, `Expected exit 1 for ${argv.join(' ')}`);
      assert.equal(io.getOut(), '');
      assert.match(io.getErr(), pattern);
    }

    // --help and --version suppress warnings
    const helpIo = createCaptureIo({ env: {} });
    assert.equal(await runCli(['ls', '--help', '--zip'], helpIo), 0);
    assert.equal(helpIo.getErr(), '');

    const verIo = createCaptureIo({ env: {} });
    assert.equal(await runCli(['ls', '--version', '--zip'], verIo), 0);
    assert.equal(verIo.getErr(), '');

    // Warnings go to stderr while stdout stays clean JSON
    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'airbridge-args-cli-'),
    );
    const srv = http.createServer((req, res) => {
      if (req.url === '/api/info') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            hostname: 'mock.local',
            primaryIp: '127.0.0.1',
            allIps: ['127.0.0.1'],
            platform: 'linux',
            port: srv.address().port,
            officeSecurity: { enabled: false },
            roomSettings: { roomName: 'Mock Room' },
          }),
        );
        return;
      }
      if (req.url === '/api/files' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ files: [] }));
        return;
      }
      if (req.url.startsWith('/api/upload') && req.method === 'POST') {
        req.resume();
        req.on('end', () => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              ok: true,
              files: [
                { name: 'sample.txt', relativePath: 'sample.txt', size: 5 },
              ],
            }),
          );
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
      const baseUrl = `http://127.0.0.1:${srv.address().port}`;
      const sampleFile = path.join(tmpDir, 'sample.txt');
      fs.writeFileSync(sampleFile, 'hello', 'utf8');

      const getIo = createCaptureIo({ env: {}, cwd: tmpDir });
      const getCode = await runCli(
        ['get', '--exclude', '*.tmp', '--all', '--json', '--url', baseUrl],
        getIo,
      );
      assert.equal(getCode, 0);
      assert.match(
        getIo.getErr(),
        /Warning: "get" ignores unsupported option --exclude\./,
      );
      const getJson = JSON.parse(getIo.getOut());
      assert.deepEqual(getJson.files, []);

      const sendIo = createCaptureIo({
        env: {},
        cwd: tmpDir,
        disableLocalStage: true,
      });
      const sendCode = await runCli(
        ['send', '--zip', '--json', '--url', baseUrl, sampleFile],
        sendIo,
      );
      assert.equal(sendCode, 0);
      assert.match(
        sendIo.getErr(),
        /Warning: "send" ignores unsupported option --zip\./,
      );
      const sendJson = JSON.parse(sendIo.getOut());
      assert.equal(sendJson.files.length, 1);
    } finally {
      srv.closeAllConnections?.();
      await new Promise((resolve) => srv.close(resolve));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
