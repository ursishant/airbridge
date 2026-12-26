import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import {
  parseDockerfileEnv,
  verifyQuickstartParity,
} from './check-quickstart-parity.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const SCRIPT_PATH = path.join(
  REPO_ROOT,
  'scripts',
  'check-quickstart-parity.mjs',
);

function createFixtureRepo(overrides = {}) {
  const dir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'airbridge-quickstart-test-'),
  );
  fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });

  const pkgContent =
    overrides.packageJson ??
    fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8');
  const dockerfileContent =
    overrides.dockerfile ??
    fs.readFileSync(path.join(REPO_ROOT, 'Dockerfile'), 'utf8');
  const composeContent =
    overrides.dockerCompose ??
    fs.readFileSync(path.join(REPO_ROOT, 'docker-compose.yml'), 'utf8');
  const readmeContent =
    overrides.readme ??
    fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');
  const quickstartContent =
    overrides.quickstartJs ??
    fs.readFileSync(
      path.join(REPO_ROOT, 'docs', 'quickstart-commands.js'),
      'utf8',
    );

  fs.writeFileSync(path.join(dir, 'package.json'), pkgContent);
  fs.writeFileSync(path.join(dir, 'Dockerfile'), dockerfileContent);
  fs.writeFileSync(path.join(dir, 'docker-compose.yml'), composeContent);
  fs.writeFileSync(path.join(dir, 'README.md'), readmeContent);
  fs.writeFileSync(
    path.join(dir, 'docs', 'quickstart-commands.js'),
    quickstartContent,
  );

  return dir;
}

function runCli(args) {
  return spawnSync(process.execPath, [SCRIPT_PATH, ...args], {
    encoding: 'utf8',
  });
}

test('parseDockerfileEnv extracts AIRBRIDGE_UPLOADS_DIR from multiline ENV', () => {
  const sample = `
ENV NODE_ENV=production \\
    AIRBRIDGE_DATA_DIR=/data/config \\
    AIRBRIDGE_UPLOADS_DIR=/data/uploads \\
    AIRBRIDGE_SSL_DIR=/data/ssl
`;
  assert.equal(
    parseDockerfileEnv(sample, 'AIRBRIDGE_UPLOADS_DIR'),
    '/data/uploads',
  );
  assert.equal(parseDockerfileEnv(sample, 'MISSING_VAR'), null);
});

test('check-quickstart-parity passes on the repository codebase', () => {
  const result = runCli(['--root', REPO_ROOT]);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /quickstart parity checks passed/);
});

test('check-quickstart-parity fails when /app/uploads is substituted for /data/uploads', () => {
  const original = fs.readFileSync(
    path.join(REPO_ROOT, 'docs', 'quickstart-commands.js'),
    'utf8',
  );
  const drifted = original.replace(':/data/uploads', ':/app/uploads');
  const fixture = createFixtureRepo({ quickstartJs: drifted });
  try {
    const result = runCli(['--root', fixture]);
    assert.notEqual(result.status, 0);
    assert.match(result.stdout, /\[FAIL\] docker launcher/);
    assert.match(result.stderr, /Quickstart parity check failed/);
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

test('check-quickstart-parity fails when npm run setup is removed from source launcher', () => {
  const original = fs.readFileSync(
    path.join(REPO_ROOT, 'docs', 'quickstart-commands.js'),
    'utf8',
  );
  const drifted = original.replace("  '  && npm run setup \\\\',\n", '');
  const fixture = createFixtureRepo({ quickstartJs: drifted });
  try {
    const result = runCli(['--root', fixture]);
    assert.notEqual(result.status, 0);
    assert.match(result.stdout, /\[FAIL\] source launcher setup \+ start/);
    assert.match(result.stderr, /Quickstart parity check failed/);
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

test('check-quickstart-parity fails when standalone version drifts from package.json', () => {
  const pkg = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'),
  );
  pkg.version = '9.9.9';
  const fixture = createFixtureRepo({
    packageJson: JSON.stringify(pkg, null, 2),
  });
  try {
    const report = verifyQuickstartParity(fixture);
    assert.equal(report.ok, false);
    assert.ok(
      report.failures.some((f) => f.name === 'quickstart version parity'),
    );
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

test('check-quickstart-parity fails when standalone mixes OS commands or omits linux chmod +x', () => {
  const original = fs.readFileSync(
    path.join(REPO_ROOT, 'docs', 'quickstart-commands.js'),
    'utf8',
  );
  const mixed = original.replace(
    "          '  && chmod +x AirBridge-linux-x64 \\\\',\n          `  && ${this.binary}`,",
    '          `  && ${this.binary}\\n\\n# macOS\\n./AirBridge-macos-arm64`,',
  );
  const fixture = createFixtureRepo({ quickstartJs: mixed });
  try {
    const report = verifyQuickstartParity(fixture);
    assert.equal(report.ok, false);
    assert.ok(
      report.failures.some(
        (f) => f.name === 'standalone (linux-x64) single-OS archive',
      ),
    );
    assert.ok(
      report.failures.some((f) => f.name === 'standalone (linux-x64) chmod +x'),
    );
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

test('check-quickstart-parity fails when CLI omits install prerequisite', () => {
  const original = fs.readFileSync(
    path.join(REPO_ROOT, 'docs', 'quickstart-commands.js'),
    'utf8',
  );
  const drifted = original.replace("          '  && npm link \\\\',\n", '');
  const fixture = createFixtureRepo({ quickstartJs: drifted });
  try {
    const report = verifyQuickstartParity(fixture);
    assert.equal(report.ok, false);
    assert.ok(
      report.failures.some(
        (f) => f.name === 'cli launcher install prerequisite',
      ),
    );
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

test('check-quickstart-parity fails when Dockerfile AIRBRIDGE_UPLOADS_DIR changes without updating quickstart', () => {
  const dockerfile = fs
    .readFileSync(path.join(REPO_ROOT, 'Dockerfile'), 'utf8')
    .replace(
      'AIRBRIDGE_UPLOADS_DIR=/data/uploads',
      'AIRBRIDGE_UPLOADS_DIR=/var/uploads',
    );
  const fixture = createFixtureRepo({ dockerfile });
  try {
    const report = verifyQuickstartParity(fixture);
    assert.equal(report.ok, false);
    assert.ok(
      report.failures.some((f) =>
        f.name.startsWith('docker launcher uploads volume'),
      ),
    );
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});
