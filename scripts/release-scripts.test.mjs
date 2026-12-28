import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import {
  TRAY_TARGETS,
  resolveDefaultTarget,
} from '../tools/tray-helper/build.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const PARITY_SCRIPT = path.join(
  REPO_ROOT,
  'scripts',
  'check-version-parity.mjs',
);
const SMOKE_TEST_SCRIPT = path.join(
  REPO_ROOT,
  'scripts',
  'smoke-test-binary.sh',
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
  'linux-arm64.tar.xz',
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
    'Manifest archives must contain only the five required release target keys',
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

test('standalone-node-runtime.json pins a valid Node 20.x.y version and all five release archives', () => {
  const raw = fs.readFileSync(STANDALONE_RUNTIME_MANIFEST, 'utf8');
  const manifest = validateStandaloneNodeRuntimeManifest(raw);
  assert.equal(Object.keys(manifest.archives).length, 5);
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

test('tray-helper build supports linux-arm64 alongside existing targets', () => {
  assert.equal(Object.hasOwn(TRAY_TARGETS, 'linux-arm64'), true);
  assert.equal(TRAY_TARGETS['linux-arm64'].os, 'linux');
  assert.equal(TRAY_TARGETS['linux-arm64'].arch, 'arm64');
  assert.equal(TRAY_TARGETS['linux-arm64'].binName, 'airbridge-tray');
  assert.equal(resolveDefaultTarget('linux', 'arm64'), 'linux-arm64');
  assert.equal(resolveDefaultTarget('linux', 'x64'), 'linux-x64');
  assert.equal(resolveDefaultTarget('darwin', 'arm64'), 'macos-arm64');
  assert.equal(resolveDefaultTarget('darwin', 'x64'), 'macos-x64');
  assert.equal(resolveDefaultTarget('win32', 'x64'), 'windows-x64');
});

const HAS_BASH_AND_CURL =
  spawnSync('bash', ['--version'], { encoding: 'utf8' }).status === 0 &&
  spawnSync('curl', ['--version'], { encoding: 'utf8' }).status === 0;

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close((err) => {
        if (err) {
          reject(err);
          return;
        }
        resolve(port);
      });
    });
  });
}

function createMockSmokeBinary(dir, options = {}) {
  const {
    version = '2.0.0-beta.2',
    exitEarly = false,
    joinStatus = 200,
    homeHtml = '<!doctype html><title>airbridge</title>',
  } = options;

  const serverScript = path.join(dir, 'mock-server.mjs');
  const envCapturePath = path.join(dir, 'captured-env.json');
  fs.writeFileSync(
    serverScript,
    `import fs from 'node:fs';
import http from 'node:http';

const envSnapshot = {
  PORT: process.env.PORT,
  DISABLE_HTTPS: process.env.DISABLE_HTTPS,
  AUTO_OPEN: process.env.AUTO_OPEN,
  AIRBRIDGE_DISABLE_AUTO_UPDATE: process.env.AIRBRIDGE_DISABLE_AUTO_UPDATE,
  AIRBRIDGE_UPLOADS_DIR: process.env.AIRBRIDGE_UPLOADS_DIR,
  AIRBRIDGE_DATA_DIR: process.env.AIRBRIDGE_DATA_DIR,
};
fs.writeFileSync(${JSON.stringify(envCapturePath)}, JSON.stringify(envSnapshot));
console.log('mock airbridge starting on port ' + process.env.PORT);

if (${JSON.stringify(exitEarly)}) {
  console.error('fatal: simulated startup crash');
  process.exit(1);
}

const port = Number(process.env.PORT || 5059);
const server = http.createServer((req, res) => {
  if (req.url === '/api/info') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ port, name: 'AirBridge' }));
    return;
  }
  if (req.url === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(${JSON.stringify(homeHtml)});
    return;
  }
  if (req.url === '/join') {
    res.writeHead(${JSON.stringify(joinStatus)}, { 'Content-Type': 'text/html' });
    res.end('<html>join</html>');
    return;
  }
  if (req.url === '/api/update/status') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ currentVersion: ${JSON.stringify(version)} }));
    return;
  }
  res.writeHead(404);
  res.end('not found');
});

server.listen(port, '127.0.0.1', () => {
  console.log('mock airbridge ready');
});
`,
  );

  const wrapperPath = path.join(dir, 'mock-airbridge');
  fs.writeFileSync(
    wrapperPath,
    `#!/usr/bin/env bash
exec ${JSON.stringify(process.execPath)} ${JSON.stringify(serverScript)}
`,
    { mode: 0o755 },
  );
  fs.chmodSync(wrapperPath, 0o755);

  return { wrapperPath, envCapturePath };
}

test(
  'smoke-test-binary.sh passes in presence-only mode, cleans stale state, and sets expected env vars',
  { skip: !HAS_BASH_AND_CURL && 'bash or curl is not available' },
  async () => {
    const tmpRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), 'airbridge-smoke-test-'),
    );
    try {
      const workDir = path.join(tmpRoot, 'work');
      fs.mkdirSync(path.join(workDir, 'uploads'), { recursive: true });
      fs.mkdirSync(path.join(workDir, 'data'), { recursive: true });
      fs.writeFileSync(path.join(workDir, 'uploads', 'stale.txt'), 'old');
      fs.writeFileSync(path.join(workDir, 'data', 'stale.json'), '{}');

      const { wrapperPath, envCapturePath } = createMockSmokeBinary(tmpRoot, {
        version: '1.2.3',
      });
      const port = await getFreePort();

      const result = spawnSync(
        'bash',
        [
          SMOKE_TEST_SCRIPT,
          '--bin',
          wrapperPath,
          '--label',
          'linux-x64',
          '--port',
          String(port),
          '--work-dir',
          workDir,
        ],
        { encoding: 'utf8' },
      );

      assert.equal(result.status, 0, result.stderr || result.stdout);
      assert.match(result.stdout, /Smoke test passed for linux-x64/);
      assert.equal(
        fs.existsSync(path.join(workDir, 'uploads', 'stale.txt')),
        false,
      );
      assert.equal(
        fs.existsSync(path.join(workDir, 'data', 'stale.json')),
        false,
      );

      const capturedEnv = JSON.parse(fs.readFileSync(envCapturePath, 'utf8'));
      assert.equal(capturedEnv.PORT, String(port));
      assert.equal(capturedEnv.DISABLE_HTTPS, '1');
      assert.equal(capturedEnv.AUTO_OPEN, 'false');
      assert.equal(capturedEnv.AIRBRIDGE_DISABLE_AUTO_UPDATE, '1');
      assert.equal(
        capturedEnv.AIRBRIDGE_UPLOADS_DIR,
        path.join(workDir, 'uploads'),
      );
      assert.equal(capturedEnv.AIRBRIDGE_DATA_DIR, path.join(workDir, 'data'));
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  },
);

test(
  'smoke-test-binary.sh verifies exact --expected-version match and dumps server.log to stderr on mismatch',
  { skip: !HAS_BASH_AND_CURL && 'bash or curl is not available' },
  async () => {
    const tmpRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), 'airbridge-smoke-version-'),
    );
    try {
      const workDir = path.join(tmpRoot, 'work');
      const { wrapperPath } = createMockSmokeBinary(tmpRoot, {
        version: '2.0.0-beta.2',
      });

      const matchPort = await getFreePort();
      const passResult = spawnSync(
        'bash',
        [
          SMOKE_TEST_SCRIPT,
          '--bin',
          wrapperPath,
          '--expected-version',
          '2.0.0-beta.2',
          '--label',
          'linux-x64',
          '--port',
          String(matchPort),
          '--work-dir',
          workDir,
        ],
        { encoding: 'utf8' },
      );
      assert.equal(
        passResult.status,
        0,
        passResult.stderr || passResult.stdout,
      );
      assert.match(
        passResult.stdout,
        /Smoke test passed for linux-x64 \(version 2\.0\.0-beta\.2\)/,
      );

      const mismatchPort = await getFreePort();
      const failResult = spawnSync(
        'bash',
        [
          SMOKE_TEST_SCRIPT,
          '--bin',
          wrapperPath,
          '--expected-version',
          '2.0.0-beta.3',
          '--label',
          'linux-x64',
          '--port',
          String(mismatchPort),
          '--work-dir',
          workDir,
        ],
        { encoding: 'utf8' },
      );
      assert.notEqual(failResult.status, 0);
      assert.match(
        failResult.stderr,
        /did not contain "currentVersion":"2\.0\.0-beta\.3"/,
      );
      assert.match(failResult.stderr, /=== SERVER LOG ===/);
      assert.match(failResult.stderr, /mock airbridge ready/);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  },
);

test(
  'smoke-test-binary.sh writes early-exit errors and server.log to stderr',
  { skip: !HAS_BASH_AND_CURL && 'bash or curl is not available' },
  async () => {
    const tmpRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), 'airbridge-smoke-crash-'),
    );
    try {
      const workDir = path.join(tmpRoot, 'work');
      const { wrapperPath } = createMockSmokeBinary(tmpRoot, {
        exitEarly: true,
      });
      const port = await getFreePort();

      const result = spawnSync(
        'bash',
        [
          SMOKE_TEST_SCRIPT,
          '--bin',
          wrapperPath,
          '--label',
          'crash-target',
          '--port',
          String(port),
          '--work-dir',
          workDir,
        ],
        { encoding: 'utf8' },
      );

      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /crash-target binary exited early!/);
      assert.match(result.stderr, /=== SERVER LOG ===/);
      assert.match(result.stderr, /simulated startup crash/);
      assert.equal(result.stdout, '');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  },
);

test('release workflows delegate binary smoke testing to scripts/smoke-test-binary.sh', () => {
  const workflowFiles = [
    path.join(
      REPO_ROOT,
      '.github',
      'workflows',
      'reusable-build-standalone.yml',
    ),
    path.join(REPO_ROOT, '.github', 'workflows', 'release-go.yml'),
  ];

  for (const file of workflowFiles) {
    const content = fs.readFileSync(file, 'utf8');
    assert.match(
      content,
      /bash scripts\/smoke-test-binary\.sh/,
      `${path.basename(file)} must invoke scripts/smoke-test-binary.sh`,
    );
    assert.doesNotMatch(
      content,
      /http:\/\/127\.0\.0\.1:5059/,
      `${path.basename(file)} must not contain inline smoke-test curl assertions`,
    );
  }
});
