'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { collectUploadItems, uploadItems } = require('../lib/upload');
const { compileExcludeMatcher } = require('../../server/lib/excludePatterns');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-cli-upload-concurrency-'),
);

after(() => {
  fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
});

async function serialWalkReference(
  dirPath,
  prefixPosix,
  items,
  skippedHidden,
  excludeMatcher,
  withinRootPrefix,
  stats,
) {
  const entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    if (entry.name.startsWith('.')) {
      skippedHidden.push(`${prefixPosix}/${entry.name}`);
      continue;
    }
    if (entry.isSymbolicLink()) {
      continue;
    }

    const fullPath = path.join(dirPath, entry.name);
    const relPosix = `${prefixPosix}/${entry.name}`;
    const relWithinRoot = withinRootPrefix
      ? `${withinRootPrefix}/${entry.name}`
      : entry.name;

    if (
      excludeMatcher &&
      !excludeMatcher.isEmpty &&
      excludeMatcher.isExcluded(
        relPosix,
        entry.name,
        entry.isDirectory(),
        relWithinRoot,
      )
    ) {
      stats.excludedCount += 1;
      continue;
    }

    if (entry.isDirectory()) {
      await serialWalkReference(
        fullPath,
        relPosix,
        items,
        skippedHidden,
        excludeMatcher,
        relWithinRoot,
        stats,
      );
    } else if (entry.isFile()) {
      const stat = await fs.promises.stat(fullPath);
      items.push({
        fullPath,
        relativePath: relPosix,
        filename: entry.name,
        size: stat.size,
      });
    }
  }
}

describe('CLI upload bounded concurrency', () => {
  it('matches serial traversal ordering, hidden tracking, symlink skipping, and exclude counting', async () => {
    const root = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'parity-'));
    const project = path.join(root, 'workspace');
    fs.mkdirSync(path.join(project, 'alpha', 'nested'), { recursive: true });
    fs.mkdirSync(path.join(project, 'beta'), { recursive: true });
    fs.mkdirSync(path.join(project, 'gamma', 'deep'), { recursive: true });
    fs.mkdirSync(path.join(project, 'node_modules', 'pkg'), {
      recursive: true,
    });
    fs.mkdirSync(path.join(project, '.git'), { recursive: true });

    fs.writeFileSync(path.join(project, '.DS_Store'), 'mac');
    fs.writeFileSync(path.join(project, '.git', 'HEAD'), 'ref');
    fs.writeFileSync(path.join(project, 'root.txt'), 'root-content');
    fs.writeFileSync(path.join(project, 'scratch.tmp'), 'ignored-tmp');
    fs.writeFileSync(path.join(project, 'alpha', '.hidden'), 'hidden-alpha');
    fs.writeFileSync(path.join(project, 'alpha', 'b.txt'), 'alpha-b');
    fs.writeFileSync(path.join(project, 'alpha', 'a.txt'), 'alpha-a');
    fs.writeFileSync(
      path.join(project, 'alpha', 'nested', 'z.txt'),
      'nested-z',
    );
    fs.writeFileSync(
      path.join(project, 'alpha', 'nested', 'skip.log'),
      'log-entry',
    );
    fs.writeFileSync(path.join(project, 'beta', 'file1.txt'), 'beta-1');
    fs.writeFileSync(path.join(project, 'beta', '.env'), 'secret');
    fs.writeFileSync(
      path.join(project, 'gamma', 'deep', 'item.txt'),
      'gamma-deep',
    );
    fs.writeFileSync(
      path.join(project, 'node_modules', 'pkg', 'index.js'),
      'module.exports = 1;',
    );

    // Create file and directory symlinks to verify symlink skipping
    fs.symlinkSync(
      path.join(project, 'root.txt'),
      path.join(project, 'link-to-root.txt'),
    );
    fs.symlinkSync(
      path.join(project, 'beta'),
      path.join(project, 'alpha', 'link-to-beta'),
    );

    const excludePatterns = ['node_modules', '*.tmp', '*.log'];
    const excludeMatcher = compileExcludeMatcher(excludePatterns);

    const expectedItems = [];
    const expectedHidden = [];
    const expectedStats = { excludedCount: 0 };
    await serialWalkReference(
      project,
      'workspace',
      expectedItems,
      expectedHidden,
      excludeMatcher,
      '',
      expectedStats,
    );

    const actual = await collectUploadItems([project], root, {
      excludePatterns,
    });

    assert.deepEqual(actual.items, expectedItems);
    assert.deepEqual(actual.skippedHidden, expectedHidden);
    assert.equal(actual.excludedCount, expectedStats.excludedCount);
  });

  it('caps concurrent fs operations at 16 during directory walk', async () => {
    const root = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'cap-'));
    const tree = path.join(root, 'many');
    for (let d = 0; d < 6; d += 1) {
      const sub = path.join(tree, `dir-${String(d).padStart(2, '0')}`);
      fs.mkdirSync(sub, { recursive: true });
      for (let f = 0; f < 10; f += 1) {
        fs.writeFileSync(
          path.join(sub, `file-${String(f).padStart(2, '0')}.txt`),
          `d${d}-f${f}`,
        );
      }
    }

    const origStat = fs.promises.stat;
    const origReaddir = fs.promises.readdir;
    let inFlight = 0;
    let maxInFlight = 0;

    fs.promises.stat = async (...args) => {
      inFlight += 1;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      try {
        await new Promise((resolve) => setTimeout(resolve, 4));
        return await origStat.apply(fs.promises, args);
      } finally {
        inFlight -= 1;
      }
    };
    fs.promises.readdir = async (...args) => {
      inFlight += 1;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      try {
        await new Promise((resolve) => setTimeout(resolve, 4));
        return await origReaddir.apply(fs.promises, args);
      } finally {
        inFlight -= 1;
      }
    };

    try {
      const { items } = await collectUploadItems([tree], root);
      assert.equal(items.length, 60);
      assert.ok(
        maxInFlight > 1,
        `expected concurrent fs calls (>1), observed ${maxInFlight}`,
      );
      assert.ok(
        maxInFlight <= 16,
        `expected bounded concurrency <= 16, observed ${maxInFlight}`,
      );
    } finally {
      fs.promises.stat = origStat;
      fs.promises.readdir = origReaddir;
    }
  });

  it('preserves FormData files order matching paths even when openAsBlob finishes out of order', async () => {
    const root = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'batch-order-'));
    const folder = path.join(root, 'ordered');
    fs.mkdirSync(folder, { recursive: true });

    const fileCount = 24;
    for (let i = 0; i < fileCount; i += 1) {
      const name = `item-${String(i).padStart(2, '0')}.txt`;
      fs.writeFileSync(path.join(folder, name), `payload-for-${name}`);
    }

    const { items } = await collectUploadItems([folder], root);
    assert.equal(items.length, fileCount);

    const origOpenAsBlob = fs.openAsBlob;
    let inFlight = 0;
    let maxInFlight = 0;
    fs.openAsBlob = async (filePath, ...rest) => {
      inFlight += 1;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      try {
        // Reverse delay so later files resolve before earlier files
        const match = /item-(\d+)\.txt$/.exec(filePath);
        const idx = match ? Number(match[1]) : 0;
        const delayMs = Math.max(1, (fileCount - idx) * 2);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        return await origOpenAsBlob.call(fs, filePath, ...rest);
      } finally {
        inFlight -= 1;
      }
    };

    let capturedForm = null;
    const mockFetch = async (_url, init) => {
      capturedForm = init.body;
      return new Response(JSON.stringify({ success: true, files: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    try {
      await uploadItems({
        baseUrl: 'http://127.0.0.1:1',
        items,
        fetchImpl: mockFetch,
      });

      assert.ok(capturedForm instanceof FormData);
      const sentPaths = JSON.parse(capturedForm.get('paths'));
      const sentBlobs = capturedForm.getAll('files');
      assert.equal(sentPaths.length, fileCount);
      assert.equal(sentBlobs.length, fileCount);

      for (let i = 0; i < fileCount; i += 1) {
        const expectedName = `item-${String(i).padStart(2, '0')}.txt`;
        assert.equal(sentPaths[i], `ordered/${expectedName}`);
        assert.equal(sentBlobs[i].name, expectedName);
        assert.equal(await sentBlobs[i].text(), `payload-for-${expectedName}`);
      }

      assert.ok(
        maxInFlight > 1,
        `expected concurrent openAsBlob (>1), observed ${maxInFlight}`,
      );
      assert.ok(
        maxInFlight <= 16,
        `expected bounded openAsBlob concurrency <= 16, observed ${maxInFlight}`,
      );
    } finally {
      fs.openAsBlob = origOpenAsBlob;
    }
  });

  it('propagates readdir, stat, and openAsBlob errors cleanly without unhandled rejections', async () => {
    const unhandled = [];
    const onUnhandled = (reason) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    const root = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'errors-'));
    const tree = path.join(root, 'errtree');
    fs.mkdirSync(path.join(tree, 'sub-a'), { recursive: true });
    fs.mkdirSync(path.join(tree, 'sub-b'), { recursive: true });
    for (let i = 0; i < 10; i += 1) {
      fs.writeFileSync(path.join(tree, 'sub-a', `a-${i}.txt`), `a${i}`);
      fs.writeFileSync(path.join(tree, 'sub-b', `b-${i}.txt`), `b${i}`);
    }

    const origReaddir = fs.promises.readdir;
    const origStat = fs.promises.stat;
    const origOpenAsBlob = fs.openAsBlob;

    try {
      // 1. readdir failure on a subdirectory
      fs.promises.readdir = async (dirPath, ...rest) => {
        if (String(dirPath).endsWith(`${path.sep}sub-b`)) {
          const err = new Error('Simulated EACCES on sub-b');
          err.code = 'EACCES';
          throw err;
        }
        return origReaddir.call(fs.promises, dirPath, ...rest);
      };
      await assert.rejects(
        () => collectUploadItems([tree], root),
        /Simulated EACCES on sub-b/,
      );
      fs.promises.readdir = origReaddir;

      // 2. stat failure mid-walk
      fs.promises.stat = async (targetPath, ...rest) => {
        if (String(targetPath).endsWith(`${path.sep}b-3.txt`)) {
          const err = new Error('Simulated EIO on b-3.txt');
          err.code = 'EIO';
          throw err;
        }
        return origStat.call(fs.promises, targetPath, ...rest);
      };
      await assert.rejects(
        () => collectUploadItems([tree], root),
        /Simulated EIO on b-3\.txt/,
      );
      fs.promises.stat = origStat;

      // 3. openAsBlob failure mid-batch
      const { items } = await collectUploadItems([tree], root);
      fs.openAsBlob = async (filePath, ...rest) => {
        if (String(filePath).endsWith(`${path.sep}a-5.txt`)) {
          const err = new Error('Simulated ENOENT on a-5.txt');
          err.code = 'ENOENT';
          throw err;
        }
        await new Promise((resolve) => setTimeout(resolve, 2));
        return origOpenAsBlob.call(fs, filePath, ...rest);
      };
      await assert.rejects(
        () =>
          uploadItems({
            baseUrl: 'http://127.0.0.1:1',
            items,
            fetchImpl: async () => {
              throw new Error('fetch should not be called on blob error');
            },
          }),
        /Simulated ENOENT on a-5\.txt/,
      );
      fs.openAsBlob = origOpenAsBlob;

      // Allow microtasks/timers to drain before checking unhandled rejections
      await new Promise((resolve) => setTimeout(resolve, 25));
      assert.deepEqual(unhandled, []);
    } finally {
      fs.promises.readdir = origReaddir;
      fs.promises.stat = origStat;
      fs.openAsBlob = origOpenAsBlob;
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
