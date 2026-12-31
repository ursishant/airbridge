import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clampRemoteCommandTimeoutSeconds,
  formatRemoteCommandArgsInput,
  getStarterCommandTemplates,
  parseRemoteCommandArgsInput,
} from '../src/utils/remoteCommands.ts';

test('getStarterCommandTemplates returns OS-appropriate Lock Screen and Sleep commands', () => {
  const mac = getStarterCommandTemplates('darwin');
  assert.equal(mac.length, 2);
  assert.equal(mac[0].command, 'pmset');
  assert.deepEqual(mac[0].args, ['displaysleepnow']);
  assert.equal(mac[1].command, 'pmset');
  assert.deepEqual(mac[1].args, ['sleepnow']);
  assert.equal(mac[1].confirmBeforeRun, true);

  const win = getStarterCommandTemplates('win32');
  assert.equal(win[0].command, 'rundll32.exe');
  assert.equal(win[1].command, 'rundll32.exe');

  const linux = getStarterCommandTemplates('linux');
  assert.equal(linux[0].command, 'loginctl');
  assert.equal(linux[1].command, 'systemctl');
});

test('parseRemoteCommandArgsInput handles single-line space-separated and multi-line args', () => {
  assert.deepEqual(parseRemoteCommandArgsInput(''), []);
  assert.deepEqual(parseRemoteCommandArgsInput('   '), []);
  assert.deepEqual(parseRemoteCommandArgsInput('--flag value'), ['--flag', 'value']);
  assert.deepEqual(parseRemoteCommandArgsInput('--message\nhello world\n--ok'), [
    '--message',
    'hello world',
    '--ok',
  ]);
});

test('formatRemoteCommandArgsInput preserves whitespace-containing args on separate lines', () => {
  assert.equal(formatRemoteCommandArgsInput([]), '');
  assert.equal(formatRemoteCommandArgsInput(['--a', '1']), '--a 1');
  assert.equal(formatRemoteCommandArgsInput(['--msg', 'hello world']), '--msg\nhello world');
});

test('clampRemoteCommandTimeoutSeconds bounds values to 1..60 seconds', () => {
  assert.equal(clampRemoteCommandTimeoutSeconds(0), 1);
  assert.equal(clampRemoteCommandTimeoutSeconds(-5), 1);
  assert.equal(clampRemoteCommandTimeoutSeconds(15), 15);
  assert.equal(clampRemoteCommandTimeoutSeconds(120), 60);
  assert.equal(clampRemoteCommandTimeoutSeconds(Number.NaN), 15);
});
