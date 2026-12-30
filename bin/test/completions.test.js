'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');

const {
  CLI_SPEC,
  SUPPORTED_COMPLETION_SHELLS,
  parseArgs,
  getHelpText,
} = require('../lib/args');
const {
  generateBashCompletion,
  generateZshCompletion,
  generateFishCompletion,
  generateCompletionScript,
} = require('../lib/completions');
const { runCli } = require('../airbridge');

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
    getOut: () => out,
    getErr: () => err,
    ...extra,
  };
}

describe('CLI completions argument parsing', () => {
  it('parses bash, zsh, and fish shells (case-insensitively)', () => {
    for (const shell of ['bash', 'zsh', 'fish']) {
      const parsed = parseArgs(['completions', shell], {});
      assert.equal(parsed.command, 'completions');
      assert.equal(parsed.completionShell, shell);
    }

    const upper = parseArgs(['completions', 'ZSH'], {});
    assert.equal(upper.command, 'completions');
    assert.equal(upper.completionShell, 'zsh');
  });

  it('allows --help and --version with completions without requiring a shell', () => {
    const helpParsed = parseArgs(['completions', '--help'], {});
    assert.equal(helpParsed.command, 'completions');
    assert.equal(helpParsed.help, true);

    const versionParsed = parseArgs(['completions', '--version'], {});
    assert.equal(versionParsed.command, 'completions');
    assert.equal(versionParsed.version, true);
  });

  it('throws on missing, unsupported, or extra arguments', () => {
    assert.throws(
      () => parseArgs(['completions'], {}),
      /Missing shell name for completions.*bash, zsh, fish/,
    );
    assert.throws(
      () => parseArgs(['completions', 'powershell'], {}),
      /Unsupported shell "powershell" for completions.*bash, zsh, fish/,
    );
    assert.throws(
      () => parseArgs(['completions', 'bash', 'extra'], {}),
      /Unexpected argument "extra" for completions/,
    );
  });

  it('documents completions subcommand in help text', () => {
    assert.match(getHelpText(), /airbridge completions <bash\|zsh\|fish>/);
  });
});

describe('CLI completions execution (runCli)', () => {
  it('writes generated scripts to stdout and exits 0 offline for all supported shells', async () => {
    const failFetch = () => {
      throw new Error('completions must not perform network calls');
    };

    for (const shell of SUPPORTED_COMPLETION_SHELLS) {
      const io = createCaptureIo({
        fetchImpl: failFetch,
        env: { PORT: '1' },
      });
      const code = await runCli(['completions', shell], io);
      assert.equal(code, 0);
      assert.equal(io.getErr(), '');
      assert.equal(io.getOut(), generateCompletionScript(shell));
      assert.ok(io.getOut().length > 100);
    }
  });

  it('returns exit code 1 with allowed shells on stderr when shell is missing or unsupported', async () => {
    const missingIo = createCaptureIo();
    const missingCode = await runCli(['completions'], missingIo);
    assert.equal(missingCode, 1);
    assert.equal(missingIo.getOut(), '');
    assert.match(missingIo.getErr(), /bash, zsh, fish/);

    const invalidIo = createCaptureIo();
    const invalidCode = await runCli(['completions', 'tcsh'], invalidIo);
    assert.equal(invalidCode, 1);
    assert.equal(invalidIo.getOut(), '');
    assert.match(invalidIo.getErr(), /Unsupported shell "tcsh"/);
    assert.match(invalidIo.getErr(), /bash, zsh, fish/);
  });

  it('throws from generateCompletionScript when called directly with an invalid shell', () => {
    assert.throws(
      () => generateCompletionScript('nushell'),
      /Unsupported shell "nushell".*bash, zsh, fish/,
    );
    assert.throws(
      () => generateCompletionScript(''),
      /Unsupported shell "".*bash, zsh, fish/,
    );
  });
});

describe('CLI_SPEC parity with generated completion scripts', () => {
  const bashScript = generateBashCompletion(CLI_SPEC);
  const zshScript = generateZshCompletion(CLI_SPEC);
  const fishScript = generateFishCompletion(CLI_SPEC);

  const allCommandNames = CLI_SPEC.commands.flatMap((cmd) => [
    cmd.name,
    ...(cmd.aliases || []),
  ]);
  const allOptionFlags = CLI_SPEC.options.flatMap((opt) => opt.flags);

  it('includes every command and alias from CLI_SPEC in Bash, Zsh, and Fish scripts', () => {
    for (const cmdName of allCommandNames) {
      assert.ok(
        bashScript.includes(cmdName),
        `Bash completion missing command: ${cmdName}`,
      );
      assert.ok(
        zshScript.includes(`'${cmdName}:`),
        `Zsh completion missing command: ${cmdName}`,
      );
      assert.ok(
        fishScript.includes(`-a '${cmdName}'`),
        `Fish completion missing command: ${cmdName}`,
      );
    }
  });

  it('includes every short and long flag from CLI_SPEC in Bash, Zsh, and Fish scripts', () => {
    for (const flag of allOptionFlags) {
      assert.ok(
        bashScript.includes(flag),
        `Bash completion missing flag: ${flag}`,
      );
      assert.ok(
        zshScript.includes(flag),
        `Zsh completion missing flag: ${flag}`,
      );

      if (flag.startsWith('--')) {
        const longName = flag.slice(2);
        assert.ok(
          fishScript.includes(`-l ${longName}`),
          `Fish completion missing long flag: ${flag}`,
        );
      } else {
        const shortName = flag.slice(1);
        assert.ok(
          fishScript.includes(`-s ${shortName}`),
          `Fish completion missing short flag: ${flag}`,
        );
      }
    }
  });

  it('matches every documented command and option flag in getHelpText()', () => {
    const helpText = getHelpText();
    const lines = helpText.split('\n');

    const usageStart = lines.indexOf('Usage:');
    const optionsStart = lines.indexOf('Options:');
    const envStart = lines.indexOf('Environment:');
    assert.ok(usageStart >= 0 && optionsStart > usageStart);
    assert.ok(envStart > optionsStart);

    const helpCommands = new Set();
    for (const line of lines.slice(usageStart + 1, optionsStart)) {
      const match = line.match(/^\s{2}airbridge\s+([^\s]+)/);
      if (!match) continue;
      const token = match[1];
      if (token.startsWith('-') || token.startsWith('[')) {
        const bracketMatch = token.match(/^\[([a-z0-9|-]+)\]$/);
        if (bracketMatch) {
          for (const part of bracketMatch[1].split('|')) {
            helpCommands.add(part);
          }
        }
        continue;
      }
      for (const part of token.split('|')) {
        helpCommands.add(part);
      }
    }

    assert.deepEqual([...helpCommands].sort(), [...allCommandNames].sort());

    const helpFlags = new Set();
    for (const line of lines.slice(optionsStart + 1, envStart)) {
      const match = line.match(
        /^\s{2}(-{1,2}[a-z0-9-]+(?:,\s*-{1,2}[a-z0-9-]+)*)/i,
      );
      if (!match) continue;
      for (const flag of match[1].split(',').map((item) => item.trim())) {
        helpFlags.add(flag);
      }
    }

    assert.deepEqual([...helpFlags].sort(), [...allOptionFlags].sort());

    const rememberOpt = CLI_SPEC.options.find((opt) =>
      opt.flags.includes('--remember'),
    );
    assert.ok(rememberOpt, 'CLI_SPEC.options missing --remember');
    assert.equal(rememberOpt.valueType, 'boolean');
  });

  it('includes enum presets and subcommand actions in all three shells', () => {
    const enumGroups = [
      ['15m', '1h', '24h', '3d', '7d'],
      ['darwin', 'win32', 'linux'],
      ['list', 'add', 'remove', 'default'],
      ['install', 'uninstall', 'port'],
      ['on', 'off', 'status'],
      ['bash', 'zsh', 'fish'],
    ];

    for (const values of enumGroups) {
      const joined = values.join(' ');
      assert.ok(
        bashScript.includes(joined),
        `Bash completion missing enum values: ${joined}`,
      );
      assert.ok(
        zshScript.includes(joined),
        `Zsh completion missing enum values: ${joined}`,
      );
      assert.ok(
        fishScript.includes(joined),
        `Fish completion missing enum values: ${joined}`,
      );
    }
  });

  it('wires file and directory completion hooks for send, implicit sends, --out, and --exclude-file', () => {
    assert.match(bashScript, /compgen -d/);
    assert.match(bashScript, /compgen -f/);
    assert.match(
      bashScript,
      /complete -o bashdefault -o default -F _airbridge_completions airbridge/,
    );

    assert.match(zshScript, /^#compdef airbridge/m);
    assert.match(zshScript, /_files -\//);
    assert.match(zshScript, /_files/);
    assert.match(zshScript, /\*--exclude=/);
    assert.match(zshScript, /\*--exclude-file=/);
    assert.match(zshScript, /\*--device=/);

    assert.match(fishScript, /__fish_complete_directories/);
    assert.match(fishScript, /-l exclude-file -r -F/);
    assert.match(fishScript, /__fish_seen_subcommand_from send' -F/);
    assert.ok(
      fishScript.includes(
        `complete -c airbridge -n 'not __fish_seen_subcommand_from ${allCommandNames.join(' ')}' -F`,
      ),
      'Fish completion missing implicit-send -F rule',
    );
    assert.doesNotMatch(fishScript, /-l remember -r\b/);
  });

  it('generates valid Bash syntax and resolves completions when bash is available', (t) => {
    const check = spawnSync('bash', ['-n'], {
      input: bashScript,
      encoding: 'utf8',
    });
    if (check.error && check.error.code === 'ENOENT') {
      t.skip('bash not installed in environment');
      return;
    }
    assert.equal(
      check.status,
      0,
      `bash -n failed:\n${check.stderr || check.stdout}`,
    );

    const probe = spawnSync(
      'bash',
      [
        '-c',
        [
          bashScript,
          'COMP_WORDS=(airbridge comp)',
          'COMP_CWORD=1',
          '_airbridge_completions',
          'printf "CMD:%s\\n" "${COMPREPLY[*]}"',
          'COMP_WORDS=(airbridge completions "")',
          'COMP_CWORD=2',
          '_airbridge_completions',
          'printf "SHELLS:%s\\n" "${COMPREPLY[*]}"',
          'COMP_WORDS=(airbridge send --qr-expire "")',
          'COMP_CWORD=3',
          '_airbridge_completions',
          'printf "EXPIRE:%s\\n" "${COMPREPLY[*]}"',
          'COMP_WORDS=(airbridge autostart "")',
          'COMP_CWORD=2',
          '_airbridge_completions',
          'printf "AUTO:%s\\n" "${COMPREPLY[*]}"',
          'COMP_WORDS=(airbridge service "")',
          'COMP_CWORD=2',
          '_airbridge_completions',
          'printf "SERVICE:%s\\n" "${COMPREPLY[*]}"',
          'COMP_WORDS=(airbridge hosts "")',
          'COMP_CWORD=2',
          '_airbridge_completions',
          'printf "HOSTS:%s\\n" "${COMPREPLY[*]}"',
          'COMP_WORDS=(airbridge disc)',
          'COMP_CWORD=1',
          '_airbridge_completions',
          'printf "DISC:%s\\n" "${COMPREPLY[*]}"',
          'COMP_WORDS=(airbridge --remember hosts "")',
          'COMP_CWORD=3',
          '_airbridge_completions',
          'printf "REMEMBER_HOSTS:%s\\n" "${COMPREPLY[*]}"',
        ].join('\n'),
      ],
      { encoding: 'utf8' },
    );
    assert.equal(probe.status, 0, probe.stderr);
    assert.match(probe.stdout, /CMD:completions/);
    assert.match(probe.stdout, /SHELLS:bash zsh fish/);
    assert.match(probe.stdout, /EXPIRE:15m 1h 24h 3d 7d/);
    assert.match(probe.stdout, /AUTO:on off status/);
    assert.match(probe.stdout, /SERVICE:install uninstall port/);
    assert.match(probe.stdout, /HOSTS:list add remove default/);
    assert.match(probe.stdout, /DISC:discover/);
    assert.match(probe.stdout, /REMEMBER_HOSTS:list add remove default/);
  });

  it('scopes Bash flag completions per command, alias, subaction, and implicit send, and validates every suggested flag with parseArgs', (t) => {
    const check = spawnSync('bash', ['-n'], {
      input: bashScript,
      encoding: 'utf8',
    });
    if (check.error && check.error.code === 'ENOENT') {
      t.skip('bash not installed in environment');
      return;
    }
    assert.equal(check.status, 0);

    function expectedFlagsFor(commandName, subaction = null) {
      return CLI_SPEC.options
        .filter((opt) => {
          if (opt.commands.includes('*')) return true;
          if (!opt.commands.includes(commandName)) return false;
          if (
            subaction &&
            opt.subactions &&
            Object.hasOwn(opt.subactions, commandName)
          ) {
            return opt.subactions[commandName].includes(subaction);
          }
          return true;
        })
        .flatMap((opt) => opt.flags)
        .sort();
    }

    const scenarios = [
      {
        label: 'TOP_LEVEL',
        words: ['airbridge', '-'],
        expected: expectedFlagsFor('send'),
        baseArgs: ['file.txt'],
      },
      {
        label: 'IMPLICIT_SEND',
        words: ['airbridge', 'report.pdf', '-'],
        expected: expectedFlagsFor('send'),
        baseArgs: ['report.pdf'],
      },
      {
        label: 'LS',
        words: ['airbridge', 'ls', '-'],
        expected: expectedFlagsFor('ls'),
        baseArgs: ['ls'],
      },
      {
        label: 'GET',
        words: ['airbridge', 'get', '-'],
        expected: expectedFlagsFor('get'),
        baseArgs: ['get', 'file.txt'],
      },
      {
        label: 'PULL_ALIAS',
        words: ['airbridge', 'pull', '-'],
        expected: expectedFlagsFor('get'),
        baseArgs: ['pull', 'file.txt'],
      },
      {
        label: 'RECEIVE_ALIAS',
        words: ['airbridge', 'receive', '-'],
        expected: expectedFlagsFor('watch'),
        baseArgs: ['receive'],
      },
      {
        label: 'DEVICES_ALIAS',
        words: ['airbridge', 'devices', '-'],
        expected: expectedFlagsFor('peers'),
        baseArgs: ['devices'],
      },
      {
        label: 'SCAN_ALIAS',
        words: ['airbridge', 'scan', '-'],
        expected: expectedFlagsFor('discover'),
        baseArgs: ['scan'],
      },
      {
        label: 'PASTE',
        words: ['airbridge', 'paste', '-'],
        expected: expectedFlagsFor('paste'),
        baseArgs: ['paste'],
      },
      {
        label: 'HOSTS_LIST',
        words: ['airbridge', 'hosts', 'list', '-'],
        expected: expectedFlagsFor('hosts', 'list'),
        baseArgs: ['hosts', 'list'],
      },
      {
        label: 'HOSTS_LS_ALIAS',
        words: ['airbridge', 'hosts', 'ls', '-'],
        expected: expectedFlagsFor('hosts', 'list'),
        baseArgs: ['hosts', 'ls'],
      },
      {
        label: 'HOSTS_ADD',
        words: ['airbridge', 'hosts', 'add', '-'],
        expected: expectedFlagsFor('hosts', 'add'),
        baseArgs: ['hosts', 'add', 'studio', 'http://127.0.0.1:5050'],
      },
      {
        label: 'HOSTS_REMOVE',
        words: ['airbridge', 'hosts', 'remove', '-'],
        expected: expectedFlagsFor('hosts', 'remove'),
        baseArgs: ['hosts', 'remove', 'studio'],
      },
      {
        label: 'HOSTS_DEFAULT',
        words: ['airbridge', 'hosts', 'default', '-'],
        expected: expectedFlagsFor('hosts', 'default'),
        baseArgs: ['hosts', 'default'],
      },
      {
        label: 'SERVICE_INSTALL',
        words: ['airbridge', 'service', 'install', '-'],
        expected: expectedFlagsFor('service', 'install'),
        baseArgs: ['service', 'install'],
      },
      {
        label: 'SERVICE_UNINSTALL',
        words: ['airbridge', 'service', 'uninstall', '-'],
        expected: expectedFlagsFor('service', 'uninstall'),
        baseArgs: ['service', 'uninstall'],
      },
      {
        label: 'SERVICE_PORT',
        words: ['airbridge', 'service', 'port', '-'],
        expected: expectedFlagsFor('service', 'port'),
        baseArgs: ['service', 'port'],
      },
      {
        label: 'AUTOSTART_ENABLE',
        words: ['airbridge', 'autostart', 'enable', '-'],
        expected: expectedFlagsFor('autostart', 'on'),
        baseArgs: ['autostart', 'enable'],
      },
      {
        label: 'COMPLETIONS_BASH',
        words: ['airbridge', 'completions', 'bash', '-'],
        expected: expectedFlagsFor('completions', 'bash'),
        baseArgs: ['completions', 'bash'],
      },
    ];

    const bashLines = [bashScript];
    for (const s of scenarios) {
      bashLines.push(
        `COMP_WORDS=(${s.words.map((w) => `'${w}'`).join(' ')})`,
        `COMP_CWORD=${s.words.length - 1}`,
        '_airbridge_completions',
        `printf "${s.label}:%s\\n" "\${COMPREPLY[*]}"`,
      );
    }

    const probe = spawnSync('bash', ['-c', bashLines.join('\n')], {
      encoding: 'utf8',
    });
    assert.equal(probe.status, 0, probe.stderr);

    const sampleValueByFlag = new Map([
      ['-t', 'hello'],
      ['--text', 'hello'],
      ['-o', '/tmp'],
      ['--out', '/tmp'],
      ['--concurrency', '4'],
      ['--throttle', '1m'],
      ['--passphrase', 'secret'],
      ['--passphrase-env', 'AB_PASS'],
      ['--passphrase-file', '/tmp/pass.txt'],
      ['--to', 'dev1'],
      ['--target', 'dev1'],
      ['--device', 'dev1'],
      ['--name', 'stdin.txt'],
      ['--exclude', '*.tmp'],
      ['--exclude-file', '/tmp/.ignore'],
      ['--qr-pin', '1234'],
      ['--qr-expire', '1h'],
      ['--qr-max-downloads', '5'],
      ['--timeout', '2000'],
      ['--host-alias', 'studio'],
      ['--remember-as', 'studio'],
      ['--hostname', 'studio.local'],
      ['--host', '127.0.0.1'],
      ['-p', '5050'],
      ['--port', '5050'],
      ['--url', 'http://127.0.0.1:5050'],
      ['--pin', '1234'],
      ['--ca-cert', '/tmp/ca.pem'],
      ['--fingerprint', 'a'.repeat(64)],
      ['--sender', 'Alice'],
      ['--platform', 'linux'],
    ]);

    for (const s of scenarios) {
      const match = probe.stdout.match(new RegExp(`^${s.label}:(.*)$`, 'm'));
      assert.ok(match, `Missing bash probe output for ${s.label}`);
      const actual = match[1].trim().split(/\s+/).filter(Boolean).sort();
      assert.deepEqual(
        actual,
        s.expected,
        `Bash flags mismatch for ${s.label}`,
      );

      for (const flag of actual) {
        if (flag === '--name') continue; // --name requires '-' stdin target
        const extra = sampleValueByFlag.has(flag)
          ? [flag, sampleValueByFlag.get(flag)]
          : [flag];
        assert.doesNotThrow(
          () => parseArgs([...s.baseArgs, ...extra], {}),
          `Suggested flag ${flag} failed parseArgs for ${s.label}`,
        );
      }
    }
  });

  it('scopes Zsh option specs per command and subaction', () => {
    // Top-level _arguments should include send + global flags and exclude command-specific flags like --zip, --no-context-menu, --clear
    const topLevelSection = zshScript.slice(
      zshScript.indexOf('_arguments -s -S'),
      zshScript.indexOf('case "$state" in'),
    );
    assert.ok(topLevelSection.includes('--qr['));
    assert.ok(topLevelSection.includes('--help['));
    assert.ok(!topLevelSection.includes('--zip['));
    assert.ok(!topLevelSection.includes('--no-context-menu['));
    assert.ok(!topLevelSection.includes('--clear['));
    assert.ok(!topLevelSection.includes('--default['));

    // hosts subaction blocks
    const hostsSection = zshScript.slice(
      zshScript.indexOf('        hosts)'),
      zshScript.indexOf('        clipboard)'),
    );
    const hostsListSection = hostsSection.slice(
      hostsSection.indexOf('                list|ls)'),
      hostsSection.indexOf('                add)'),
    );
    assert.ok(hostsListSection.includes('--json['));
    assert.ok(!hostsListSection.includes('--default['));
    assert.ok(!hostsListSection.includes('--clear['));
    assert.ok(!hostsListSection.includes('--url='));
    assert.ok(!hostsListSection.includes('--ca-cert='));

    const hostsAddSection = hostsSection.slice(
      hostsSection.indexOf('                add)'),
      hostsSection.indexOf('                remove|rm|delete)'),
    );
    assert.ok(hostsAddSection.includes('--default['));
    assert.ok(hostsAddSection.includes('--hostname='));
    assert.ok(hostsAddSection.includes('--url='));
    assert.ok(!hostsAddSection.includes('--clear['));

    // service subaction blocks
    const serviceSection = zshScript.slice(
      zshScript.indexOf('        service)'),
      zshScript.indexOf('        autostart)'),
    );
    const servicePortSection = serviceSection.slice(
      serviceSection.indexOf('                port)'),
      serviceSection.indexOf('              esac'),
    );
    assert.ok(servicePortSection.includes('--port='));
    assert.ok(servicePortSection.includes('--platform='));
    assert.ok(!servicePortSection.includes('--no-context-menu['));

    const serviceInstallSection = serviceSection.slice(
      serviceSection.indexOf('                install)'),
      serviceSection.indexOf('                uninstall)'),
    );
    assert.ok(serviceInstallSection.includes('--no-context-menu['));

    // Alias parity in Zsh dispatch
    assert.ok(zshScript.includes('        get|pull)'));
    assert.ok(zshScript.includes('        watch|receive)'));
    assert.ok(zshScript.includes('        peers|devices)'));
    assert.ok(zshScript.includes('        discover|scan)'));
    assert.ok(zshScript.includes('        paste)'));
    assert.ok(zshScript.includes('                on|enable|install)'));
  });

  it('generates valid Zsh syntax when zsh is available', (t) => {
    const zshCheck = spawnSync('zsh', ['-n'], {
      input: zshScript,
      encoding: 'utf8',
    });
    if (zshCheck.error && zshCheck.error.code === 'ENOENT') {
      t.skip('zsh not installed in environment');
      return;
    }
    assert.equal(
      zshCheck.status,
      0,
      `zsh -n failed:\n${zshCheck.stderr || zshCheck.stdout}`,
    );
  });

  it('scopes Fish option completions with __fish_seen_subcommand_from guards', () => {
    const optionLines = fishScript
      .split('\n')
      .filter(
        (line) =>
          line.startsWith('complete -c airbridge ') &&
          (line.includes(' -l ') || line.includes(' -s ')),
      );

    function evalFishCondition(cond, tokens) {
      if (!cond) return true;
      const tokenSet = new Set(tokens);
      const clauses = cond.split(/;\s*/);
      let acc = true;
      for (let i = 0; i < clauses.length; i += 1) {
        let clause = clauses[i].trim();
        let op = null;
        if (i > 0) {
          if (clause.startsWith('and ')) {
            op = 'and';
            clause = clause.slice(4).trim();
          } else if (clause.startsWith('or ')) {
            op = 'or';
            clause = clause.slice(3).trim();
          }
        }
        let negated = false;
        if (clause.startsWith('not ')) {
          negated = true;
          clause = clause.slice(4).trim();
        }
        assert.ok(
          clause.startsWith('__fish_seen_subcommand_from '),
          `Unexpected Fish condition clause: ${clause}`,
        );
        const candidates = clause
          .slice('__fish_seen_subcommand_from '.length)
          .trim()
          .split(/\s+/);
        let result = candidates.some((c) => tokenSet.has(c));
        if (negated) result = !result;
        if (op === 'and') {
          acc = acc && result;
        } else if (op === 'or') {
          acc = acc || result;
        } else {
          acc = result;
        }
      }
      return acc;
    }

    function fishFlagsForTokens(tokens) {
      const flags = new Set();
      for (const line of optionLines) {
        const condMatch = line.match(/ -n '([^']+)'/);
        const cond = condMatch ? condMatch[1] : null;
        if (!evalFishCondition(cond, tokens)) continue;
        const shortMatch = line.match(/ -s ([^\s]+)/);
        const longMatch = line.match(/ -l ([^\s]+)/);
        if (shortMatch) flags.add(`-${shortMatch[1]}`);
        if (longMatch) flags.add(`--${longMatch[1]}`);
      }
      return [...flags].sort();
    }

    function expectedFlagsFor(commandName, subaction = null) {
      return CLI_SPEC.options
        .filter((opt) => {
          if (opt.commands.includes('*')) return true;
          if (!opt.commands.includes(commandName)) return false;
          if (
            subaction &&
            opt.subactions &&
            Object.hasOwn(opt.subactions, commandName)
          ) {
            return opt.subactions[commandName].includes(subaction);
          }
          return true;
        })
        .flatMap((opt) => opt.flags)
        .sort();
    }

    const fishScenarios = [
      { tokens: [], expected: expectedFlagsFor('send') },
      { tokens: ['report.pdf'], expected: expectedFlagsFor('send') },
      { tokens: ['ls'], expected: expectedFlagsFor('ls') },
      { tokens: ['get'], expected: expectedFlagsFor('get') },
      { tokens: ['pull'], expected: expectedFlagsFor('get') },
      { tokens: ['watch'], expected: expectedFlagsFor('watch') },
      { tokens: ['receive'], expected: expectedFlagsFor('watch') },
      { tokens: ['peers'], expected: expectedFlagsFor('peers') },
      { tokens: ['devices'], expected: expectedFlagsFor('peers') },
      { tokens: ['discover'], expected: expectedFlagsFor('discover') },
      { tokens: ['scan'], expected: expectedFlagsFor('discover') },
      { tokens: ['paste'], expected: expectedFlagsFor('paste') },
      {
        tokens: ['hosts', 'list'],
        expected: expectedFlagsFor('hosts', 'list'),
      },
      { tokens: ['hosts', 'ls'], expected: expectedFlagsFor('hosts', 'list') },
      { tokens: ['hosts', 'add'], expected: expectedFlagsFor('hosts', 'add') },
      {
        tokens: ['hosts', 'remove'],
        expected: expectedFlagsFor('hosts', 'remove'),
      },
      {
        tokens: ['hosts', 'default'],
        expected: expectedFlagsFor('hosts', 'default'),
      },
      {
        tokens: ['service', 'install'],
        expected: expectedFlagsFor('service', 'install'),
      },
      {
        tokens: ['service', 'uninstall'],
        expected: expectedFlagsFor('service', 'uninstall'),
      },
      {
        tokens: ['service', 'port'],
        expected: expectedFlagsFor('service', 'port'),
      },
      {
        tokens: ['autostart', 'enable'],
        expected: expectedFlagsFor('autostart', 'on'),
      },
      {
        tokens: ['autostart', 'status'],
        expected: expectedFlagsFor('autostart', 'status'),
      },
      {
        tokens: ['context-menu', 'status'],
        expected: expectedFlagsFor('context-menu', 'status'),
      },
      {
        tokens: ['completions', 'fish'],
        expected: expectedFlagsFor('completions', 'fish'),
      },
    ];

    for (const { tokens, expected } of fishScenarios) {
      assert.deepEqual(
        fishFlagsForTokens(tokens),
        expected,
        `Fish flags mismatch for: airbridge ${tokens.join(' ')}`,
      );
    }
  });

  it('generates valid Fish syntax when fish is available', (t) => {
    const fishCheck = spawnSync('fish', ['-n'], {
      input: fishScript,
      encoding: 'utf8',
    });
    if (fishCheck.error && fishCheck.error.code === 'ENOENT') {
      t.skip('fish not installed in environment');
      return;
    }
    assert.equal(
      fishCheck.status,
      0,
      `fish -n failed:\n${fishCheck.stderr || fishCheck.stdout}`,
    );
  });
});
