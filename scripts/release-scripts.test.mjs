import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const PARITY_SCRIPT = path.join(
  REPO_ROOT,
  'scripts',
  'check-version-parity.mjs',
);

function createFixtureRepo(versions) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-release-test-'));
  fs.mkdirSync(path.join(dir, 'server'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'frontend'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'AirBridge.app', 'Contents'), {
    recursive: true,
  });

  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'airbridge', version: versions.root }, null, 2),
  );
  fs.writeFileSync(
    path.join(dir, 'server', 'package.json'),
    JSON.stringify({ name: 'server', version: versions.server }, null, 2),
  );
  fs.writeFileSync(
    path.join(dir, 'frontend', 'package.json'),
    JSON.stringify({ name: 'frontend', version: versions.frontend }, null, 2),
  );
  fs.writeFileSync(
    path.join(dir, 'AirBridge.app', 'Contents', 'Info.plist'),
    `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
    <key>CFBundleShortVersionString</key>
    <string>${versions.plist}</string>
</dict>
</plist>
`,
  );

  return dir;
}

function runParity(args, envOverrides = {}) {
  const env = { ...process.env };
  delete env.GITHUB_REF_NAME;
  Object.assign(env, envOverrides);
  return spawnSync(process.execPath, [PARITY_SCRIPT, ...args], {
    encoding: 'utf8',
    env,
  });
}

test('check-version-parity passes when all four manifests match the tag version', () => {
  const fixture = createFixtureRepo({
    root: '1.2.3',
    server: '1.2.3',
    frontend: '1.2.3',
    plist: '1.2.3',
  });
  try {
    const result = runParity(['--tag', 'v1.2.3', '--root', fixture]);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /All 4 manifests match version 1\.2\.3/);
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

test('check-version-parity fails with non-zero exit when any single manifest diverges', () => {
  const keys = ['root', 'server', 'frontend', 'plist'];
  for (const divergentKey of keys) {
    const versions = {
      root: '1.2.3',
      server: '1.2.3',
      frontend: '1.2.3',
      plist: '1.2.3',
    };
    versions[divergentKey] = '1.2.4';

    const fixture = createFixtureRepo(versions);
    try {
      const result = runParity(['--tag', 'v1.2.3', '--root', fixture]);
      assert.notEqual(
        result.status,
        0,
        `Expected failure when ${divergentKey} diverges, got exit 0`,
      );
      assert.match(result.stderr, /Version parity check failed/);
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  }
});

test('check-version-parity supports GITHUB_REF_NAME env var and rejects invalid tags', () => {
  const fixture = createFixtureRepo({
    root: '2.0.0',
    server: '2.0.0',
    frontend: '2.0.0',
    plist: '2.0.0',
  });
  try {
    const okResult = runParity(['--root', fixture], {
      GITHUB_REF_NAME: 'v2.0.0',
    });
    assert.equal(okResult.status, 0, okResult.stderr || okResult.stdout);

    const badTagResult = runParity(['--root', fixture], {
      GITHUB_REF_NAME: '2.0.0',
    });
    assert.notEqual(badTagResult.status, 0);
    assert.match(badTagResult.stderr, /must start with "v"/);
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

const STANDALONE_RUNTIME_MANIFEST = path.join(
  REPO_ROOT,
  'scripts',
  'standalone-node-runtime.json',
);

const REQUIRED_STANDALONE_ARCHIVES = [
  'darwin-arm64.tar.xz',
  'darwin-x64.tar.xz',
  'linux-x64.tar.xz',
  'win-x64.zip',
];

function validateStandaloneNodeRuntimeManifest(rawJson) {
  const manifest = JSON.parse(rawJson);

  assert.equal(
    typeof manifest === 'object' &&
      manifest !== null &&
      !Array.isArray(manifest),
    true,
    'Manifest root must be a JSON object',
  );
  assert.equal(
    typeof manifest.version,
    'string',
    'Manifest version must be a string',
  );
  assert.match(
    manifest.version,
    /^20\.\d+\.\d+$/,
    `Manifest version must be a Node 20.x.y string, got ${manifest.version}`,
  );

  assert.equal(
    typeof manifest.archives === 'object' &&
      manifest.archives !== null &&
      !Array.isArray(manifest.archives),
    true,
    'Manifest archives must be a JSON object',
  );

  for (const key of REQUIRED_STANDALONE_ARCHIVES) {
    assert.equal(
      Object.hasOwn(manifest.archives, key),
      true,
      `Missing required archive key: ${key}`,
    );
  }
  assert.deepEqual(
    Object.keys(manifest.archives).sort(),
    [...REQUIRED_STANDALONE_ARCHIVES].sort(),
    'Manifest archives must contain only the four required release target keys',
  );

  for (const key of REQUIRED_STANDALONE_ARCHIVES) {
    const entry = manifest.archives[key];
    assert.equal(
      typeof entry === 'object' && entry !== null && !Array.isArray(entry),
      true,
      `Archive entry for ${key} must be an object`,
    );

    const expectedFilename = `node-v${manifest.version}-${key}`;
    assert.equal(
      entry.filename,
      expectedFilename,
      `Archive filename for ${key} must be ${expectedFilename}, got ${entry.filename}`,
    );
    assert.equal(
      typeof entry.sha256,
      'string',
      `Archive sha256 for ${key} must be a string`,
    );
    assert.match(
      entry.sha256,
      /^[0-9a-f]{64}$/,
      `Archive sha256 for ${key} must be a 64-character lowercase hex digest`,
    );
  }

  return manifest;
}

test('standalone-node-runtime.json pins a valid Node 20.x.y version and all four release archives', () => {
  const raw = fs.readFileSync(STANDALONE_RUNTIME_MANIFEST, 'utf8');
  const manifest = validateStandaloneNodeRuntimeManifest(raw);
  assert.equal(Object.keys(manifest.archives).length, 4);
});

test('standalone-node-runtime manifest validation rejects malformed JSON, wrong Node major versions, missing keys, mismatched filenames, and invalid SHA-256 digests', () => {
  const validManifest = JSON.parse(
    fs.readFileSync(STANDALONE_RUNTIME_MANIFEST, 'utf8'),
  );

  assert.throws(
    () => validateStandaloneNodeRuntimeManifest('{not valid json'),
    SyntaxError,
  );

  const wrongMajor = structuredClone(validManifest);
  wrongMajor.version = '22.1.0';
  assert.throws(
    () => validateStandaloneNodeRuntimeManifest(JSON.stringify(wrongMajor)),
    /Node 20\.x\.y/,
  );

  const missingKey = structuredClone(validManifest);
  delete missingKey.archives['win-x64.zip'];
  assert.throws(
    () => validateStandaloneNodeRuntimeManifest(JSON.stringify(missingKey)),
    /Missing required archive key: win-x64\.zip/,
  );

  const mismatchedFilename = structuredClone(validManifest);
  mismatchedFilename.archives['linux-x64.tar.xz'].filename =
    'node-v20.0.0-linux-x64.tar.xz';
  assert.throws(
    () =>
      validateStandaloneNodeRuntimeManifest(JSON.stringify(mismatchedFilename)),
    /Archive filename for linux-x64\.tar\.xz/,
  );

  const truncatedSha = structuredClone(validManifest);
  truncatedSha.archives['darwin-arm64.tar.xz'].sha256 = 'a'.repeat(63);
  assert.throws(
    () => validateStandaloneNodeRuntimeManifest(JSON.stringify(truncatedSha)),
    /64-character lowercase hex digest/,
  );

  const uppercaseSha = structuredClone(validManifest);
  uppercaseSha.archives['darwin-x64.tar.xz'].sha256 = 'A'.repeat(64);
  assert.throws(
    () => validateStandaloneNodeRuntimeManifest(JSON.stringify(uppercaseSha)),
    /64-character lowercase hex digest/,
  );

  const nonHexSha = structuredClone(validManifest);
  nonHexSha.archives['win-x64.zip'].sha256 = `${'a'.repeat(63)}g`;
  assert.throws(
    () => validateStandaloneNodeRuntimeManifest(JSON.stringify(nonHexSha)),
    /64-character lowercase hex digest/,
  );
});

const INSTALL_SH = path.join(REPO_ROOT, 'scripts', 'install.sh');
const INSTALL_PS1 = path.join(REPO_ROOT, 'scripts', 'install.ps1');

async function startFixtureReleaseServer(files) {
  const server = http.createServer((req, res) => {
    const reqPath = (req.url || '/').replace(/^\/+/, '');
    if (Object.hasOwn(files, reqPath)) {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(files[reqPath]);
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function createFakeStandaloneTarXz(dir, target, scriptBody) {
  const binName = `AirBridge-${target}`;
  const binPath = path.join(dir, binName);
  fs.writeFileSync(binPath, scriptBody, { mode: 0o755 });
  const archiveName = `AirBridge-v1.1.0-${target}.tar.xz`;
  const archivePath = path.join(dir, archiveName);
  const tarResult = spawnSync(
    'tar',
    ['-cJf', archivePath, '-C', dir, binName],
    {
      encoding: 'utf8',
    },
  );
  assert.equal(
    tarResult.status,
    0,
    `tar failed: ${tarResult.stderr || tarResult.stdout}`,
  );
  const archiveBytes = fs.readFileSync(archivePath);
  const sha256 = crypto.createHash('sha256').update(archiveBytes).digest('hex');
  return { archiveName, archiveBytes, sha256 };
}

function runCommandAsync(cmd, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      ...options,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (status) => {
      resolve({ status, stdout, stderr });
    });
  });
}

test('install.sh downloads, verifies SHA-256, and installs a runnable binary on matching checksum', async () => {
  const workDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'airbridge-install-ok-'),
  );
  const installDir = path.join(workDir, 'bin');
  const fixtureDir = path.join(workDir, 'fixture');
  fs.mkdirSync(fixtureDir, { recursive: true });

  const { archiveName, archiveBytes, sha256 } = createFakeStandaloneTarXz(
    fixtureDir,
    'linux-x64',
    '#!/usr/bin/env sh\necho "airbridge-standalone-ok"\n',
  );
  const sumsContent = Buffer.from(`${sha256}  ${archiveName}\n`, 'utf8');

  const server = await startFixtureReleaseServer({
    'SHA256SUMS.txt': sumsContent,
    [archiveName]: archiveBytes,
  });

  try {
    const result = await runCommandAsync('bash', [INSTALL_SH], {
      env: {
        ...process.env,
        AIRBRIDGE_OS: 'Linux',
        AIRBRIDGE_ARCH: 'x86_64',
        AIRBRIDGE_INSTALL_DIR: installDir,
        AIRBRIDGE_RELEASE_BASE_URL: server.baseUrl,
      },
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /Checksum verified/);

    const installedBin = path.join(installDir, 'airbridge');
    assert.equal(fs.existsSync(installedBin), true);

    const runBin = spawnSync(installedBin, [], { encoding: 'utf8' });
    assert.equal(runBin.status, 0, runBin.stderr);
    assert.equal(runBin.stdout.trim(), 'airbridge-standalone-ok');
  } finally {
    await server.close();
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('install.sh aborts without placing a binary on disk when SHA-256 checksum mismatches', async () => {
  const workDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'airbridge-install-bad-'),
  );
  const installDir = path.join(workDir, 'bin');
  const fixtureDir = path.join(workDir, 'fixture');
  fs.mkdirSync(fixtureDir, { recursive: true });

  const { archiveName, archiveBytes } = createFakeStandaloneTarXz(
    fixtureDir,
    'linux-x64',
    '#!/usr/bin/env sh\necho "should-never-install"\n',
  );
  const wrongSha = '0'.repeat(64);
  const sumsContent = Buffer.from(`${wrongSha}  ${archiveName}\n`, 'utf8');

  const server = await startFixtureReleaseServer({
    'SHA256SUMS.txt': sumsContent,
    [archiveName]: archiveBytes,
  });

  try {
    const result = await runCommandAsync('bash', [INSTALL_SH], {
      env: {
        ...process.env,
        AIRBRIDGE_OS: 'Linux',
        AIRBRIDGE_ARCH: 'x86_64',
        AIRBRIDGE_INSTALL_DIR: installDir,
        AIRBRIDGE_RELEASE_BASE_URL: server.baseUrl,
      },
    });
    assert.notEqual(result.status, 0, 'Expected non-zero exit on SHA mismatch');
    assert.match(result.stderr, /SHA-256 checksum mismatch/);
    assert.equal(
      fs.existsSync(path.join(installDir, 'airbridge')),
      false,
      'Binary must not be placed on disk after checksum mismatch',
    );
  } finally {
    await server.close();
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('install.ps1 verifies SHA256SUMS.txt before extracting to user-local LOCALAPPDATA', () => {
  const ps1 = fs.readFileSync(INSTALL_PS1, 'utf8');
  assert.match(ps1, /SHA256SUMS\.txt/);
  assert.match(
    ps1,
    /Get-FileHash\s+-LiteralPath\s+\$ArchivePath\s+-Algorithm\s+SHA256/,
  );
  assert.match(ps1, /LOCALAPPDATA/);
  assert.match(
    ps1,
    /SetEnvironmentVariable\('Path',\s*\$NewUserPath,\s*'User'\)/,
  );

  const hashIdx = ps1.indexOf('Get-FileHash');
  const extractIdx = ps1.indexOf('Expand-Archive');
  assert.ok(
    hashIdx > 0 && extractIdx > hashIdx,
    'install.ps1 must verify SHA-256 hash before calling Expand-Archive',
  );
});

test('package.json and release.yml configure npm publishing and standalone installer assets', () => {
  const pkg = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'),
  );
  assert.equal(Array.isArray(pkg.files), true);
  assert.ok(pkg.files.includes('bin/airbridge.js'));
  assert.ok(pkg.files.includes('bin/lib/'));
  assert.ok(pkg.files.includes('server/'));
  assert.ok(pkg.files.includes('server/public/'));
  assert.equal(typeof pkg.scripts.prepublishOnly, 'string');
  assert.match(pkg.scripts.prepublishOnly, /npm run build/);
  assert.equal(typeof pkg.dependencies.express, 'string');
  assert.equal(typeof pkg.dependencies.ws, 'string');

  const releaseYml = fs.readFileSync(
    path.join(REPO_ROOT, '.github', 'workflows', 'release.yml'),
    'utf8',
  );
  assert.match(releaseYml, /publish-npm:/);
  assert.match(releaseYml, /npm publish --provenance --access public/);
  assert.match(releaseYml, /scripts\/install\.sh/);
  assert.match(releaseYml, /scripts\/install\.ps1/);
});
