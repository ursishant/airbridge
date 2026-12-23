import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CHECK_SCRIPT = path.join(__dirname, 'check-exports.mjs');

function writeFile(rootDir, relPath, content) {
  const fullPath = path.join(rootDir, relPath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content, 'utf8');
}

function createFixture() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-exports-'));
  writeFile(
    tmpDir,
    'server/lib/math.js',
    [
      'const PI = 3.14;',
      'function add(a, b) { return a + b; }',
      'function multiply(a, b) { return a * b; }',
      'module.exports = {',
      '  PI,',
      '  add,',
      '  multiply,',
      '};',
      '',
    ].join('\n'),
  );
  writeFile(
    tmpDir,
    'server/routes/calc.js',
    [
      "const { add, PI: circlePi } = require('../lib/math');",
      'function createCalcRouter() {',
      '  return add(circlePi, 1);',
      '}',
      'module.exports = {',
      '  createCalcRouter,',
      '};',
      '',
    ].join('\n'),
  );
  writeFile(
    tmpDir,
    'server/index.js',
    [
      "const { createCalcRouter } = require('./routes/calc');",
      'createCalcRouter();',
      '',
    ].join('\n'),
  );
  writeFile(
    tmpDir,
    'bin/cli.js',
    [
      "const { multiply } = require('../server/lib/math');",
      'multiply(2, 3);',
      '',
    ].join('\n'),
  );
  return tmpDir;
}

function runCheck(rootDir, extraArgs = []) {
  return execFileSync(
    process.execPath,
    [CHECK_SCRIPT, '--root', rootDir, ...extraArgs],
    {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
}

test('passes when all module.exports keys are referenced externally', (t) => {
  const tmpDir = createFixture();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const output = runCheck(tmpDir);
  assert.match(
    output,
    /Export check passed: 4 export\(s\) across 2 module\(s\)/,
  );
});

test('recognizes namespace require property accesses and Object.entries', (t) => {
  const tmpDir = createFixture();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  writeFile(
    tmpDir,
    'server/lib/battery.js',
    [
      'function createHostBatteryProvider() { return {}; }',
      'const DEFAULT_TIMEOUT = 1000;',
      'const EXTRA = 2000;',
      'module.exports = {',
      '  createHostBatteryProvider,',
      '  DEFAULT_TIMEOUT,',
      '  EXTRA,',
      '};',
      '',
    ].join('\n'),
  );
  writeFile(
    tmpDir,
    'server/test/battery.test.js',
    [
      "const hostBatteryModule = require('../lib/battery');",
      'const fn = hostBatteryModule.createHostBatteryProvider;',
      "const timeout = hostBatteryModule['DEFAULT_TIMEOUT'];",
      'const { EXTRA } = hostBatteryModule;',
      'console.log(fn, timeout, EXTRA);',
      '',
    ].join('\n'),
  );
  writeFile(
    tmpDir,
    'server/lib/facade.js',
    ['const a = 1;', 'const b = 2;', 'module.exports = { a, b };', ''].join(
      '\n',
    ),
  );
  writeFile(
    tmpDir,
    'server/test/facade.test.js',
    [
      "const facade = require('../lib/facade');",
      'for (const [k, v] of Object.entries(facade)) { console.log(k, v); }',
      '',
    ].join('\n'),
  );

  const output = runCheck(tmpDir);
  assert.match(
    output,
    /Export check passed: 9 export\(s\) across 4 module\(s\)/,
  );
});

test('recognizes direct require member access and callers in scripts/', (t) => {
  const tmpDir = createFixture();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  writeFile(
    tmpDir,
    'server/lib/helper.js',
    'module.exports = { runHelper: () => 1 };\n',
  );
  writeFile(
    tmpDir,
    'scripts/use-helper.cjs',
    "require('../server/lib/helper').runHelper();\n",
  );

  const output = runCheck(tmpDir);
  assert.match(
    output,
    /Export check passed: 5 export\(s\) across 3 module\(s\)/,
  );
});

test('fails when an exported symbol has zero external references', (t) => {
  const tmpDir = createFixture();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  writeFile(
    tmpDir,
    'server/lib/unused.js',
    [
      'function internalOnly() { return 42; }',
      'function usedHelper() { return internalOnly(); }',
      'module.exports = {',
      '  internalOnly,',
      '  usedHelper,',
      '};',
      '',
    ].join('\n'),
  );
  writeFile(
    tmpDir,
    'server/index.js',
    [
      "const { createCalcRouter } = require('./routes/calc');",
      "const { usedHelper } = require('./lib/unused');",
      'createCalcRouter();',
      'usedHelper();',
      '',
    ].join('\n'),
  );

  assert.throws(
    () => runCheck(tmpDir),
    (error) =>
      error.status === 1 &&
      error.stderr.includes('server/lib/unused.js: internalOnly') &&
      !error.stderr.includes('usedHelper'),
  );
});

test('fails when an unrelated file declares the same symbol without requiring the module', (t) => {
  const tmpDir = createFixture();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  writeFile(
    tmpDir,
    'server/lib/constants.js',
    'const SHARED_NAME = 1;\nmodule.exports = { SHARED_NAME };\n',
  );
  writeFile(
    tmpDir,
    'server/test/unrelated.test.js',
    'const SHARED_NAME = 2;\nconsole.log(SHARED_NAME);\n',
  );

  assert.throws(
    () => runCheck(tmpDir),
    (error) =>
      error.status === 1 &&
      error.stderr.includes('server/lib/constants.js: SHARED_NAME'),
  );
});

test('ignores commented-out requires and nested object literal keys inside module.exports', (t) => {
  const tmpDir = createFixture();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  writeFile(
    tmpDir,
    'server/lib/nested.js',
    [
      'module.exports = {',
      '  config: {',
      '    nestedKey: 1,',
      '  },',
      '  // commentedExport,',
      '  deadExport: 2,',
      '};',
      '',
    ].join('\n'),
  );
  writeFile(
    tmpDir,
    'server/test/nested.test.js',
    [
      "const { config } = require('../lib/nested');",
      "// const { deadExport } = require('../lib/nested');",
      'console.log(config.nestedKey);',
      '',
    ].join('\n'),
  );

  assert.throws(
    () => runCheck(tmpDir),
    (error) =>
      error.status === 1 &&
      error.stderr.includes('server/lib/nested.js: deadExport') &&
      !error.stderr.includes('nestedKey') &&
      !error.stderr.includes('commentedExport'),
  );
});
