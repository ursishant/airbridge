const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  getUploadSession,
  createUploadSession,
} = require('../lib/uploadSession');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-upload-session-'),
);

after(() => {
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

function createCountingFs(overrides = {}) {
  const counts = {
    lstat: 0,
    stat: 0,
    access: 0,
    mkdir: 0,
    realpath: 0,
    realpathByPath: new Map(),
    mkdirDirs: [],
  };

  const trackRealpath = (targetPath) => {
    counts.realpath++;
    const resolved = path.resolve(String(targetPath));
    counts.realpathByPath.set(
      resolved,
      (counts.realpathByPath.get(resolved) || 0) + 1,
    );
  };

  const realpathFn = async (targetPath, ...rest) => {
    trackRealpath(targetPath);
    if (overrides.realpath) {
      return overrides.realpath(targetPath, ...rest);
    }
    if (
      fs.promises.realpath &&
      typeof fs.promises.realpath.native === 'function'
    ) {
      return fs.promises.realpath.native(targetPath, ...rest);
    }
    return fs.promises.realpath(targetPath, ...rest);
  };

  const fsImpl = {
    promises: {
      lstat: async (targetPath, ...rest) => {
        counts.lstat++;
        if (overrides.lstat) {
          return overrides.lstat(targetPath, ...rest);
        }
        return fs.promises.lstat(targetPath, ...rest);
      },
      stat: async (targetPath, ...rest) => {
        counts.stat++;
        if (overrides.stat) {
          return overrides.stat(targetPath, ...rest);
        }
        return fs.promises.stat(targetPath, ...rest);
      },
      access: async (targetPath, ...rest) => {
        counts.access++;
        if (overrides.access) {
          return overrides.access(targetPath, ...rest);
        }
        return fs.promises.access(targetPath, ...rest);
      },
      mkdir: async (targetPath, ...rest) => {
        counts.mkdir++;
        counts.mkdirDirs.push(path.resolve(String(targetPath)));
        if (overrides.mkdir) {
          return overrides.mkdir(targetPath, ...rest);
        }
        return fs.promises.mkdir(targetPath, ...rest);
      },
      realpath: realpathFn,
    },
  };

  return { fsImpl, counts };
}

describe('server/lib/uploadSession', () => {
  it('scopes sessions per request via WeakMap and never leaks verifiedDirs across requests', async () => {
    const uploadsRoot = path.join(TEST_ROOT_DIR, 'weakmap-scope-root');
    const outsideDir = path.join(TEST_ROOT_DIR, 'weakmap-outside');
    const dirA = path.join(uploadsRoot, 'shared');
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    const req1 = {};
    const req2 = {};
    const deps = {
      getUploadsDir: () => uploadsRoot,
      chunksTempDir: path.join(TEST_ROOT_DIR, 'chunks-scope'),
    };

    const session1a = getUploadSession(req1, deps);
    const session1b = getUploadSession(req1);
    const session2 = getUploadSession(req2, deps);

    assert.strictEqual(session1a, session1b);
    assert.notStrictEqual(session1a, session2);

    // Request 1 verifies 'shared' as a real directory
    const targetDir1 = await session1a.prepareDestination(
      0,
      { originalname: 'a.txt' },
      { ok: true, policy: 'auto_suffix', rawRel: 'shared/a.txt' },
    );
    assert.equal(targetDir1, dirA);
    assert.equal(
      session1a.getRootContext(uploadsRoot).verifiedDirs.has(dirA),
      true,
    );

    // Replace 'shared' with a symlink before Request 2
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.symlinkSync(outsideDir, dirA);

    // Request 2 must NOT reuse Request 1's verifiedDirs and must reject with 403
    await assert.rejects(
      () =>
        session2.prepareDestination(
          0,
          { originalname: 'b.txt' },
          { ok: true, policy: 'auto_suffix', rawRel: 'shared/b.txt' },
        ),
      (err) =>
        err.status === 403 &&
        err.message === 'Access denied: symbolic links are not allowed',
    );
  });

  it('deduplicates fs.promises.mkdir calls across sequential and concurrent files in shared directories', async () => {
    const uploadsRoot = path.join(TEST_ROOT_DIR, 'mkdir-dedup-root');
    fs.mkdirSync(uploadsRoot, { recursive: true });
    const { fsImpl, counts } = createCountingFs();

    const req = {};
    const session = getUploadSession(req, {
      getUploadsDir: () => uploadsRoot,
      chunksTempDir: path.join(TEST_ROOT_DIR, 'chunks-mkdir'),
      fsImpl,
    });

    const dirCount = 4;
    const filesPerDir = 5;
    const tasks = [];
    for (let i = 0; i < dirCount * filesPerDir; i++) {
      const d = i % dirCount;
      const file = { originalname: `file_${i}.txt` };
      tasks.push(
        session.prepareDestination(i, file, {
          ok: true,
          policy: 'auto_suffix',
          rawRel: `batch/sub_${d}/file_${i}.txt`,
        }),
      );
    }

    const dirs = await Promise.all(tasks);
    assert.equal(dirs.length, dirCount * filesPerDir);
    assert.equal(counts.mkdir, dirCount);
    assert.equal(
      session.getRootContext(uploadsRoot).createdDirs.size,
      dirCount,
    );
  });

  it('caches ancestor lstat calls, skips redundant access in resolveFilename, and reuses canonical.stat in finalizeUploadedFile', async () => {
    const uploadsRoot = path.join(TEST_ROOT_DIR, 'lifecycle-cache-root');
    const dirCount = 4;
    const filesPerDir = 5;
    for (let d = 0; d < dirCount; d++) {
      fs.mkdirSync(path.join(uploadsRoot, 'nested', 'deep', `dir_${d}`), {
        recursive: true,
      });
    }

    const { fsImpl, counts } = createCountingFs();
    const req = {};
    const session = getUploadSession(req, {
      getUploadsDir: () => uploadsRoot,
      chunksTempDir: path.join(TEST_ROOT_DIR, 'chunks-lifecycle'),
      fsImpl,
      isClientPermittedForFile: () => ({ permitted: true }),
    });

    const totalFiles = dirCount * filesPerDir;
    const uploadedFiles = [];

    for (let i = 0; i < totalFiles; i++) {
      const d = i % dirCount;
      const rawRel = `nested/deep/dir_${d}/item_${i}.txt`;
      const file = { originalname: `item_${i}.txt` };

      const targetDir = await session.prepareDestination(i, file, {
        ok: true,
        policy: 'auto_suffix',
        rawRel,
      });
      const finalName = await session.resolveFilename(file, req);
      const fullPath = path.join(targetDir, finalName);
      const payload = `payload-${i}`;
      fs.writeFileSync(fullPath, payload);

      file.path = fullPath;
      file.filename = finalName;
      uploadedFiles.push({
        file,
        expectedRel: rawRel,
        expectedSize: payload.length,
      });
    }

    // Access called exactly once per file (in prepareDestination), zero times in resolveFilename
    assert.equal(counts.access, totalFiles);
    // mkdir deduplicated to 1 per unique target dir
    assert.equal(counts.mkdir, dirCount);

    const lstatBeforeFinalize = counts.lstat;
    // 2 shared ancestors ('nested', 'nested/deep') + 4 leaf dirs + 20 file lstats = 26
    assert.equal(lstatBeforeFinalize, 2 + dirCount + totalFiles);

    for (const { file, expectedRel, expectedSize } of uploadedFiles) {
      const finalized = await session.finalizeUploadedFile(file, uploadsRoot);
      assert.equal(finalized.canonical.ok, true);
      assert.equal(finalized.relFromUploads, expectedRel);
      assert.ok(finalized.stat);
      assert.equal(finalized.stat.isFile(), true);
      assert.equal(finalized.stat.size, expectedSize);
    }

    // Zero fs.promises.stat calls (canonical.stat reused from lstat)
    assert.equal(counts.stat, 0);
    // Root realpath resolved exactly once across the entire session
    assert.equal(counts.realpathByPath.get(path.resolve(uploadsRoot)), 1);
    // Finalize performs exactly 1 lstat per file (zero ancestor re-lstats because verifiedDirs was shared)
    assert.equal(counts.lstat - lstatBeforeFinalize, totalFiles);
  });

  it('handles duplicate paths within one request for auto_suffix, skip, and overwrite policies', async () => {
    const uploadsRoot = path.join(TEST_ROOT_DIR, 'dup-paths-root');
    const chunksDir = path.join(TEST_ROOT_DIR, 'dup-chunks');
    fs.mkdirSync(uploadsRoot, { recursive: true });

    // 1. auto_suffix duplicates inside one request
    {
      const { fsImpl, counts } = createCountingFs();
      const req = {};
      const session = getUploadSession(req, {
        getUploadsDir: () => uploadsRoot,
        chunksTempDir: chunksDir,
        fsImpl,
        isClientPermittedForFile: () => ({ permitted: true }),
      });

      const f0 = { originalname: 'report.txt' };
      const dir0 = await session.prepareDestination(0, f0, {
        ok: true,
        policy: 'auto_suffix',
        rawRel: 'docs/report.txt',
      });
      const name0 = await session.resolveFilename(f0, req);
      assert.equal(name0, 'report.txt');
      fs.writeFileSync(path.join(dir0, name0), 'first');

      // Second file with same path in the same request: seenDestPaths avoids redundant access
      const f1 = { originalname: 'report.txt' };
      const dir1 = await session.prepareDestination(1, f1, {
        ok: true,
        policy: 'auto_suffix',
        rawRel: 'docs/report.txt',
      });
      const name1 = await session.resolveFilename(f1, req);
      assert.equal(dir1, dir0);
      assert.equal(name1, 'report (2).txt');
      assert.equal(session.metaMap.get(f1).suffixed, true);
      assert.equal(counts.access, 1);

      // Third file explicitly named 'report (2).txt' also collides with reservation
      const f2 = { originalname: 'report (2).txt' };
      await session.prepareDestination(2, f2, {
        ok: true,
        policy: 'auto_suffix',
        rawRel: 'docs/report (2).txt',
      });
      const name2 = await session.resolveFilename(f2, req);
      assert.equal(name2, 'report (2) (2).txt');
      assert.equal(counts.access, 1);

      // Fourth file with original name 'report.txt' increments to 'report (3).txt'
      const f3 = { originalname: 'report.txt' };
      await session.prepareDestination(3, f3, {
        ok: true,
        policy: 'auto_suffix',
        rawRel: 'docs/report.txt',
      });
      const name3 = await session.resolveFilename(f3, req);
      assert.equal(name3, 'report (3).txt');
      assert.equal(counts.access, 1);
    }

    // 2. skip policy skips second duplicate in the same request and routes to chunksTempDir
    {
      const { fsImpl, counts } = createCountingFs();
      const req = {};
      const session = getUploadSession(req, {
        getUploadsDir: () => uploadsRoot,
        chunksTempDir: chunksDir,
        fsImpl,
      });

      const f0 = { originalname: 'unique.txt' };
      const dir0 = await session.prepareDestination(0, f0, {
        ok: true,
        policy: 'skip',
        rawRel: 'skipdir/unique.txt',
      });
      const name0 = await session.resolveFilename(f0, req);
      assert.equal(dir0, path.join(uploadsRoot, 'skipdir'));
      assert.equal(name0, 'unique.txt');
      assert.equal(session.getSkipEntry(f0), null);

      const f1 = { originalname: 'unique.txt' };
      const dir1 = await session.prepareDestination(1, f1, {
        ok: true,
        policy: 'skip',
        rawRel: 'skipdir/unique.txt',
      });
      const name1 = await session.resolveFilename(f1, req);
      assert.equal(dir1, chunksDir);
      assert.match(name1, /^\.skip_\d+_[0-9a-f]{12}\.tmp$/);
      assert.equal(session.getSkipEntry(f1)?.skipped, true);
      assert.equal(session.metaMap.get(name1)?.skipped, true);
      // Only 1 access call (for f0); f1 hit seenDestPaths
      assert.equal(counts.access, 1);
    }

    // 3. overwrite policy enforces isClientPermittedForFile using cached realRoot and verifiedDirs
    {
      const existingFile = path.join(uploadsRoot, 'priv', 'secret.txt');
      fs.mkdirSync(path.dirname(existingFile), { recursive: true });
      fs.writeFileSync(existingFile, 'protected');

      const deniedSession = createUploadSession({
        getUploadsDir: () => uploadsRoot,
        chunksTempDir: chunksDir,
        isClientPermittedForFile: () => ({
          permitted: false,
          reason:
            "Forbidden: cannot overwrite another recipient's targeted file",
        }),
      });
      const fDenied = { originalname: 'secret.txt' };
      await deniedSession.prepareDestination(0, fDenied, {
        ok: true,
        policy: 'overwrite',
        rawRel: 'priv/secret.txt',
      });
      await assert.rejects(
        () => deniedSession.resolveFilename(fDenied, {}),
        (err) =>
          err.status === 403 &&
          err.message ===
            "Forbidden: cannot overwrite another recipient's targeted file",
      );
    }
  });

  it('rejects hidden segments, symlinks, failed preflight, and forwards non-ENOENT access errors', async () => {
    const uploadsRoot = path.join(TEST_ROOT_DIR, 'security-root');
    const outsideDir = path.join(TEST_ROOT_DIR, 'security-outside');
    const overrideRoot = path.join(TEST_ROOT_DIR, 'override-root');
    fs.mkdirSync(uploadsRoot, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.mkdirSync(overrideRoot, { recursive: true });

    const linkDir = path.join(uploadsRoot, 'escape-link');
    fs.symlinkSync(outsideDir, linkDir);

    const session = createUploadSession({
      getUploadsDir: () => uploadsRoot,
      chunksTempDir: path.join(TEST_ROOT_DIR, 'security-chunks'),
    });

    // Hidden dotfile -> 403
    await assert.rejects(
      () =>
        session.prepareDestination(
          0,
          { originalname: '.env' },
          { ok: true, policy: 'auto_suffix', rawRel: 'safe/.env' },
        ),
      (err) =>
        err.status === 403 &&
        err.message ===
          'Access denied: hidden dot-prefixed paths are not allowed',
    );

    // Symlink directory -> 403
    await assert.rejects(
      () =>
        session.prepareDestination(
          1,
          { originalname: 'pwn.txt' },
          { ok: true, policy: 'auto_suffix', rawRel: 'escape-link/pwn.txt' },
        ),
      (err) =>
        err.status === 403 &&
        err.message === 'Access denied: symbolic links are not allowed',
    );

    // Failed preflight -> forwards status & message
    await assert.rejects(
      () =>
        session.prepareDestination(
          2,
          { originalname: 'a.txt' },
          { ok: false, status: 409, error: 'Preflight expired' },
        ),
      (err) => err.status === 409 && err.message === 'Preflight expired',
    );

    // Preflight root override uses isolated root context
    const overrideFile = { originalname: 'doc.txt' };
    const overrideDir = await session.prepareDestination(3, overrideFile, {
      ok: true,
      policy: 'overwrite',
      approvedFile: {
        uploadsRoot: overrideRoot,
        relativePath: 'approved/doc.txt',
      },
    });
    assert.equal(overrideDir, path.join(overrideRoot, 'approved'));
    const overrideName = await session.resolveFilename(overrideFile, {});
    assert.equal(overrideName, 'doc.txt');
    const fullOverridePath = path.join(overrideDir, overrideName);
    fs.writeFileSync(fullOverridePath, 'override-data');
    overrideFile.path = fullOverridePath;
    overrideFile.filename = overrideName;
    const finalizedOverride = await session.finalizeUploadedFile(
      overrideFile,
      uploadsRoot,
    );
    assert.equal(finalizedOverride.fileUploadsRoot, path.resolve(overrideRoot));
    assert.equal(finalizedOverride.relFromUploads, 'approved/doc.txt');
    assert.equal(finalizedOverride.stat.size, 'override-data'.length);

    // Non-ENOENT fs.promises.access error is forwarded
    const { fsImpl: failingFs } = createCountingFs({
      access: async () => {
        const err = new Error('Simulated EIO');
        err.code = 'EIO';
        throw err;
      },
    });
    const failingSession = createUploadSession({
      getUploadsDir: () => uploadsRoot,
      chunksTempDir: path.join(TEST_ROOT_DIR, 'security-chunks'),
      fsImpl: failingFs,
    });
    await assert.rejects(
      () =>
        failingSession.prepareDestination(
          0,
          { originalname: 'fail.txt' },
          { ok: true, policy: 'auto_suffix', rawRel: 'fail.txt' },
        ),
      (err) => err.code === 'EIO',
    );
  });
});
