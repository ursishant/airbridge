import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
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
const STANDALONE_RUNTIME_SCRIPT = path.join(
  REPO_ROOT,
  'scripts',
  'check-standalone-runtime.mjs',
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

function createValidStandaloneManifest(version = '20.20.2') {
  return {
    version,
    archives: {
      'darwin-arm64.tar.xz': {
        filename: `node-v${version}-darwin-arm64.tar.xz`,
        sha256: 'a'.repeat(64),
      },
      'darwin-x64.tar.xz': {
        filename: `node-v${version}-darwin-x64.tar.xz`,
        sha256: 'b'.repeat(64),
      },
      'linux-x64.tar.xz': {
        filename: `node-v${version}-linux-x64.tar.xz`,
        sha256: 'c'.repeat(64),
      },
      'win-x64.zip': {
        filename: `node-v${version}-win-x64.zip`,
        sha256: 'd'.repeat(64),
      },
    },
  };
}

function createStandaloneManifestFixture(content) {
  const dir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'airbridge-standalone-runtime-test-'),
  );
  const scriptsDir = path.join(dir, 'scripts');
  fs.mkdirSync(scriptsDir, { recursive: true });
  const manifestPath = path.join(scriptsDir, 'standalone-node-runtime.json');
  const serialized =
    typeof content === 'string' ? content : JSON.stringify(content, null, 2);
  fs.writeFileSync(manifestPath, serialized);
  return { dir, manifestPath };
}

function runStandaloneRuntime(args = []) {
  return spawnSync(process.execPath, [STANDALONE_RUNTIME_SCRIPT, ...args], {
    encoding: 'utf8',
  });
}

test('check-standalone-runtime passes on the repository manifest', () => {
  const result = runStandaloneRuntime();
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(
    result.stdout,
    /Standalone Node runtime manifest is valid for Node v20\.\d+\.\d+ \(4 targets\)\./,
  );
});

test('check-standalone-runtime passes on valid fixture via --root and --file', () => {
  const { dir, manifestPath } = createStandaloneManifestFixture(
    createValidStandaloneManifest('20.21.0'),
  );
  try {
    const byRoot = runStandaloneRuntime(['--root', dir]);
    assert.equal(byRoot.status, 0, byRoot.stderr || byRoot.stdout);
    assert.match(byRoot.stdout, /Node v20\.21\.0 \(4 targets\)/);

    const byFile = runStandaloneRuntime(['--file', manifestPath]);
    assert.equal(byFile.status, 0, byFile.stderr || byFile.stdout);
    assert.match(byFile.stdout, /Node v20\.21\.0 \(4 targets\)/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('check-standalone-runtime rejects non-20.x versions', () => {
  for (const badVersion of ['22.1.0', '18.20.2', 'v20.20.2', '20.20']) {
    const { dir, manifestPath } = createStandaloneManifestFixture(
      createValidStandaloneManifest(badVersion),
    );
    try {
      const result = runStandaloneRuntime(['--file', manifestPath]);
      assert.notEqual(
        result.status,
        0,
        `Expected non-zero exit for version "${badVersion}"`,
      );
      assert.match(result.stderr, /Invalid "version"/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('check-standalone-runtime rejects missing required archive keys', () => {
  const requiredKeys = [
    'darwin-arm64.tar.xz',
    'darwin-x64.tar.xz',
    'linux-x64.tar.xz',
    'win-x64.zip',
  ];

  for (const missingKey of requiredKeys) {
    const manifest = createValidStandaloneManifest();
    delete manifest.archives[missingKey];
    const { dir, manifestPath } = createStandaloneManifestFixture(manifest);
    try {
      const result = runStandaloneRuntime(['--file', manifestPath]);
      assert.notEqual(
        result.status,
        0,
        `Expected non-zero exit when "${missingKey}" is missing`,
      );
      assert.match(result.stderr, /missing archive entry/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('check-standalone-runtime rejects filename mismatch', () => {
  const manifest = createValidStandaloneManifest('20.20.2');
  manifest.archives['linux-x64.tar.xz'].filename =
    'node-v20.20.1-linux-x64.tar.xz';
  const { dir, manifestPath } = createStandaloneManifestFixture(manifest);
  try {
    const result = runStandaloneRuntime(['--file', manifestPath]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /filename mismatch for "linux-x64\.tar\.xz"/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('check-standalone-runtime rejects invalid sha256 digests', () => {
  const invalidDigests = [
    'A'.repeat(64),
    'a'.repeat(63),
    'a'.repeat(65),
    `${'a'.repeat(63)}g`,
    '',
  ];

  for (const badDigest of invalidDigests) {
    const manifest = createValidStandaloneManifest();
    manifest.archives['win-x64.zip'].sha256 = badDigest;
    const { dir, manifestPath } = createStandaloneManifestFixture(manifest);
    try {
      const result = runStandaloneRuntime(['--file', manifestPath]);
      assert.notEqual(
        result.status,
        0,
        `Expected non-zero exit for sha256 "${badDigest}"`,
      );
      assert.match(result.stderr, /invalid "sha256" for "win-x64\.zip"/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('check-standalone-runtime rejects unexpected archive keys and malformed JSON', () => {
  const extraManifest = createValidStandaloneManifest();
  extraManifest.archives['linux-arm64.tar.xz'] = {
    filename: 'node-v20.20.2-linux-arm64.tar.xz',
    sha256: 'e'.repeat(64),
  };
  const extraFixture = createStandaloneManifestFixture(extraManifest);
  try {
    const result = runStandaloneRuntime(['--file', extraFixture.manifestPath]);
    assert.notEqual(result.status, 0);
    assert.match(
      result.stderr,
      /Unexpected archive key "linux-arm64\.tar\.xz"/,
    );
  } finally {
    fs.rmSync(extraFixture.dir, { recursive: true, force: true });
  }

  const malformedFixture = createStandaloneManifestFixture('{ not valid json');
  try {
    const result = runStandaloneRuntime([
      '--file',
      malformedFixture.manifestPath,
    ]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Invalid JSON/);
  } finally {
    fs.rmSync(malformedFixture.dir, { recursive: true, force: true });
  }
});
