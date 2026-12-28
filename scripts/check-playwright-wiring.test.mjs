import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const CHECK_SCRIPT = path.join(__dirname, 'check-playwright-wiring.mjs');

function writeFile(rootDir, relPath, content) {
  const fullPath = path.join(rootDir, relPath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content, 'utf8');
}

function createFixture({
  suites = ['contrast.audit.mjs', 'undo.test.mjs'],
  helpers = ['liveRegionHelpers.mjs'],
  unitTests = ['toastQueue.test.ts'],
  scripts = {
    test: 'node --test test/*.test.ts',
    'test:contrast': 'node test/contrast.audit.mjs',
    'test:undo-flows': 'node test/undo.test.mjs',
  },
  matrixYaml = 'audit: [contrast, undo-flows]',
} = {}) {
  const tmpDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'airbridge-playwright-wiring-'),
  );

  for (const file of [...suites, ...helpers, ...unitTests]) {
    writeFile(tmpDir, `frontend/test/${file}`, '// fixture\n');
  }

  writeFile(
    tmpDir,
    'frontend/package.json',
    JSON.stringify({ name: 'frontend', scripts }, null, 2),
  );

  writeFile(
    tmpDir,
    '.github/workflows/ci.yml',
    [
      'name: CI',
      'jobs:',
      '  frontend:',
      '    runs-on: ubuntu-latest',
      '    strategy:',
      '      matrix:',
      '        node-version: [20, 22]',
      '  contrast:',
      '    runs-on: ubuntu-latest',
      '    strategy:',
      '      fail-fast: false',
      '      matrix:',
      `        ${matrixYaml}`,
      '    steps:',
      '      - run: npm run "test:${{ matrix.audit }}"',
      '',
    ].join('\n'),
  );

  return tmpDir;
}

function runCheck(rootDir) {
  return execFileSync(process.execPath, [CHECK_SCRIPT, '--root', rootDir], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

test('passes when all .test.mjs and .audit.mjs suites are wired and helper modules are ignored', (t) => {
  const tmpDir = createFixture();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const output = runCheck(tmpDir);
  assert.match(
    output,
    /Playwright wiring check passed: 2 suite\(s\) wired across 2 frontend script\(s\) and 2 CI contrast matrix leg\(s\)\./,
  );
});

test('supports multi-line YAML sequences for contrast matrix.audit', (t) => {
  const tmpDir = createFixture({
    matrixYaml: [
      'audit:',
      '          - contrast',
      '          - undo-flows',
    ].join('\n'),
  });
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const output = runCheck(tmpDir);
  assert.match(output, /Playwright wiring check passed: 2 suite\(s\)/);
});

test('fails when a .test.mjs file is not wired in frontend/package.json', (t) => {
  const tmpDir = createFixture({
    suites: ['contrast.audit.mjs', 'undo.test.mjs', 'orphanFlow.test.mjs'],
  });
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  assert.throws(
    () => runCheck(tmpDir),
    (error) =>
      error.status === 1 &&
      error.stderr.includes('frontend/test/orphanFlow.test.mjs'),
  );
});

test('fails when a .audit.mjs file is not wired in frontend/package.json', (t) => {
  const tmpDir = createFixture({
    suites: ['contrast.audit.mjs', 'undo.test.mjs', 'orphan.audit.mjs'],
  });
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  assert.throws(
    () => runCheck(tmpDir),
    (error) =>
      error.status === 1 &&
      error.stderr.includes('frontend/test/orphan.audit.mjs'),
  );
});

test('fails when a Playwright test:* script is missing from jobs.contrast.strategy.matrix.audit', (t) => {
  const tmpDir = createFixture({
    matrixYaml: 'audit: [contrast]',
  });
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  assert.throws(
    () => runCheck(tmpDir),
    (error) =>
      error.status === 1 &&
      error.stderr.includes('test:undo-flows') &&
      error.stderr.includes('undo-flows'),
  );
});

test('fails when jobs.contrast.strategy.matrix.audit references a missing frontend script', (t) => {
  const tmpDir = createFixture({
    matrixYaml: 'audit: [contrast, undo-flows, stale-leg]',
  });
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  assert.throws(
    () => runCheck(tmpDir),
    (error) => error.status === 1 && error.stderr.includes('stale-leg'),
  );
});

test('fails when a frontend test:* script references a missing suite file', (t) => {
  const tmpDir = createFixture({
    scripts: {
      'test:contrast': 'node test/contrast.audit.mjs',
      'test:undo-flows':
        'node test/undo.test.mjs && node test/doesNotExist.test.mjs',
    },
  });
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  assert.throws(
    () => runCheck(tmpDir),
    (error) =>
      error.status === 1 &&
      error.stderr.includes('frontend/test/doesNotExist.test.mjs'),
  );
});

test('passes against the repository root', () => {
  const output = runCheck(REPO_ROOT);
  assert.match(output, /Playwright wiring check passed:/);
});
