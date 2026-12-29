'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { CLI_SPEC, getHelpText } = require('../lib/args');
const {
  COMMAND_HELP,
  GLOBAL_HELP,
  HELP_COMMAND_ALIASES,
  resolveHelpCommand,
} = require('../lib/help');
const {
  generateZshCompletion,
  generateFishCompletion,
} = require('../lib/completions');
const { resolveWebSocketCtor } = require('../lib/wsPeers');
const { runCli } = require('../airbridge');

function createCaptureIo() {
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
  };
}

describe('bin/lib/help.js static per-command help templates', () => {
  it('provides a dedicated help template for every command and alias in CLI_SPEC.commands', () => {
    for (const cmd of CLI_SPEC.commands) {
      const canonical = resolveHelpCommand(cmd.name);
      assert.ok(
        canonical,
        `CLI_SPEC command "${cmd.name}" does not resolve to a help template`,
      );
      assert.ok(
        Object.hasOwn(COMMAND_HELP, canonical),
        `Missing COMMAND_HELP template for "${canonical}"`,
      );

      const text = getHelpText(cmd.name);
      assert.notEqual(
        text,
        GLOBAL_HELP,
        `Expected dedicated help template for "${cmd.name}", got global help`,
      );
      assert.match(text, /Usage:/);
      assert.match(text, /Examples:/);

      for (const alias of cmd.aliases || []) {
        assert.equal(
          resolveHelpCommand(alias),
          canonical,
          `Alias "${alias}" should resolve to "${canonical}"`,
        );
        assert.equal(
          getHelpText(alias),
          text,
          `Alias "${alias}" should return the same template as "${cmd.name}"`,
        );
      }
    }
  });

  it('normalizes known aliases and falls back to global help for empty or unknown commands', () => {
    assert.deepEqual(Object.entries(HELP_COMMAND_ALIASES).sort(), [
      ['devices', 'peers'],
      ['paste', 'clipboard'],
      ['pull', 'get'],
      ['receive', 'watch'],
      ['scan', 'discover'],
    ]);

    assert.equal(getHelpText('pull'), getHelpText('get'));
    assert.equal(getHelpText('receive'), getHelpText('watch'));
    assert.equal(getHelpText('devices'), getHelpText('peers'));
    assert.equal(getHelpText('scan'), getHelpText('discover'));
    assert.equal(getHelpText('paste'), getHelpText('clipboard'));

    assert.equal(getHelpText(' SEND '), getHelpText('send'));
    assert.equal(getHelpText('PULL'), getHelpText('get'));
    assert.equal(getHelpText('Paste'), getHelpText('clipboard'));

    assert.equal(getHelpText(), GLOBAL_HELP);
    assert.equal(getHelpText(null), GLOBAL_HELP);
    assert.equal(getHelpText(''), GLOBAL_HELP);
    assert.equal(getHelpText('   '), GLOBAL_HELP);
    assert.equal(getHelpText('unknown-subcommand'), GLOBAL_HELP);
  });

  it('prints grouped command and option sections in global help and points to per-command help', () => {
    const globalHelp = getHelpText();
    assert.match(globalHelp, /File Transfer:/);
    assert.match(globalHelp, /Discovery & Hosts:/);
    assert.match(globalHelp, /Clipboard:/);
    assert.match(globalHelp, /Server & System:/);

    assert.match(globalHelp, /Transfer & Download:/);
    assert.match(globalHelp, /Encryption \(E2EE\):/);
    assert.match(globalHelp, /Share Links & QR:/);
    assert.match(globalHelp, /Discovery & Host Profiles:/);
    assert.match(globalHelp, /Connection & TLS:/);
    assert.match(globalHelp, /Output, Server & System:/);

    assert.match(globalHelp, /airbridge <command> --help/);
  });

  it('documents full positional syntax for hosts in both hosts template and global help', () => {
    const hostsHelp = getHelpText('hosts');
    const globalHelp = getHelpText();

    for (const text of [hostsHelp, globalHelp]) {
      assert.match(text, /airbridge hosts list/);
      assert.match(text, /airbridge hosts add <alias> <url\|--url <url>>/);
      assert.match(text, /airbridge hosts remove <alias>/);
      assert.match(text, /airbridge hosts default <alias\|--clear>/);
    }
  });

  it('routes airbridge <command> --help to per-command templates in runCli', async () => {
    const globalIo = createCaptureIo();
    assert.equal(await runCli(['--help'], globalIo), 0);
    assert.equal(globalIo.getErr(), '');
    assert.equal(globalIo.getOut(), `${GLOBAL_HELP}\n`);

    for (const cmd of CLI_SPEC.commands) {
      const names = [cmd.name, ...(cmd.aliases || [])];
      for (const name of names) {
        const io = createCaptureIo();
        const code = await runCli([name, '--help'], io);
        assert.equal(code, 0, `${name} --help should exit 0`);
        assert.equal(io.getErr(), '', `${name} --help should write no stderr`);
        assert.equal(
          io.getOut(),
          `${getHelpText(name)}\n`,
          `${name} --help should print its command-specific template`,
        );
      }
    }
  });

  it('uses accurate descriptions for status, --concurrency, and --platform in CLI_SPEC, completions, and help', () => {
    const statusCmd = CLI_SPEC.commands.find((cmd) => cmd.name === 'status');
    const concurrencyOpt = CLI_SPEC.options.find((opt) =>
      opt.flags.includes('--concurrency'),
    );
    const platformOpt = CLI_SPEC.options.find((opt) =>
      opt.flags.includes('--platform'),
    );

    assert.match(statusCmd.description, /local or remote/i);
    assert.match(concurrencyOpt.description, /send/i);
    assert.match(concurrencyOpt.description, /get/i);
    assert.match(concurrencyOpt.description, /watch/i);
    assert.match(platformOpt.description, /service/i);
    assert.match(platformOpt.description, /autostart/i);
    assert.match(platformOpt.description, /context-menu/i);

    const zsh = generateZshCompletion();
    const fish = generateFishCompletion();
    for (const script of [zsh, fish]) {
      assert.match(script, /local or remote AirBridge server status/i);
      assert.match(script, /chunk uploads.*downloads/i);
      assert.match(script, /service, autostart, and context-menu/i);
    }

    assert.match(getHelpText('status'), /local or remote/i);
    assert.match(getHelpText('status'), /--host-alias/);
    assert.match(getHelpText('status'), /--url/);
    assert.match(getHelpText('send'), /--concurrency/);
    assert.match(getHelpText('watch'), /--concurrency/);
    assert.match(getHelpText('service'), /--platform/);
    assert.match(getHelpText('autostart'), /--platform/);
    assert.match(getHelpText('context-menu'), /--platform/);
  });

  it('excludes repo-local paths from all help templates and wsPeers errors', () => {
    const allTemplates = [GLOBAL_HELP, ...Object.values(COMMAND_HELP)];
    for (const text of allTemplates) {
      assert.doesNotMatch(text, /server\/node_modules\/ws/);
      assert.doesNotMatch(text, /cd server && npm install/);
    }

    const failingRequire = () => {
      throw new Error('Cannot find module ws');
    };

    assert.throws(
      () =>
        resolveWebSocketCtor({
          globalWebSocket: undefined,
          requireFn: failingRequire,
        }),
      (err) => {
        assert.match(err.message, /Node\.js 22\+/);
        assert.match(err.message, /"ws" package in the CLI environment/);
        assert.doesNotMatch(err.message, /server\/node_modules\/ws/);
        assert.doesNotMatch(err.message, /cd server && npm install/);
        return true;
      },
    );

    assert.throws(
      () =>
        resolveWebSocketCtor({
          preferWsPackage: true,
          globalWebSocket: class FakeWs {},
          requireFn: failingRequire,
        }),
      (err) => {
        assert.match(
          err.message,
          /Custom TLS options.*require the "ws" package/,
        );
        assert.match(err.message, /CLI environment/);
        assert.doesNotMatch(err.message, /server\/node_modules\/ws/);
        assert.doesNotMatch(err.message, /cd server && npm install/);
        return true;
      },
    );
  });
});
