'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-files-stat-test-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const { app, stateStore } = require('../index');
const { issueDeviceToken } = require('../middleware/auth');

const uploadsDir = process.env.AIRBRIDGE_UPLOADS_DIR;
const outsideDir = path.join(TEST_ROOT_DIR, 'outside');
fs.mkdirSync(uploadsDir, { recursive: true });
fs.mkdirSync(outsideDir, { recursive: true });

after(async () => {
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

function peerHeaders(deviceId, extra = {}) {
  return {
    'X-AirBridge-Simulated-Peer': '1',
    'X-AirBridge-Device-Token': issueDeviceToken(deviceId),
    'Content-Type': 'application/json',
    ...extra,
  };
}

describe('POST /api/files/stat batch metadata endpoint', () => {
  it('returns metadata for files, nested files, directories (without scanning children), and missing paths', async () => {
    fs.mkdirSync(path.join(uploadsDir, 'docs', 'sub'), { recursive: true });
    fs.writeFileSync(path.join(uploadsDir, 'notes.txt'), 'hello world', 'utf8');
    fs.writeFileSync(
      path.join(uploadsDir, 'docs', 'readme.md'),
      '# readme\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(uploadsDir, 'docs', 'sub', 'deep.txt'),
      'deep content',
      'utf8',
    );

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    const origReaddir = fs.promises.readdir;
    let readdirCalls = 0;
    fs.promises.readdir = async (...args) => {
      readdirCalls += 1;
      return origReaddir.apply(fs.promises, args);
    };

    try {
      const res = await fetch(`${baseUrl}/api/files/stat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          paths: ['notes.txt', 'docs', 'docs/sub/deep.txt', 'missing.bin'],
        }),
      });
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.deepEqual(data.entries, [
        { path: 'notes.txt', exists: true, isDirectory: false, size: 11 },
        { path: 'docs', exists: true, isDirectory: true, size: 0 },
        {
          path: 'docs/sub/deep.txt',
          exists: true,
          isDirectory: false,
          size: 12,
        },
        { path: 'missing.bin', exists: false, isDirectory: false, size: 0 },
      ]);
      assert.equal(
        readdirCalls,
        0,
        'POST /api/files/stat must not scan the vault or directory children',
      );
    } finally {
      fs.promises.readdir = origReaddir;
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('validates request payload shape, non-empty strings, and max paths cap', async () => {
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    try {
      const emptyRes = await fetch(`${baseUrl}/api/files/stat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paths: [] }),
      });
      assert.equal(emptyRes.status, 400);

      const nonArrayRes = await fetch(`${baseUrl}/api/files/stat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paths: 'notes.txt' }),
      });
      assert.equal(nonArrayRes.status, 400);

      const badItemRes = await fetch(`${baseUrl}/api/files/stat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paths: ['notes.txt', '   '] }),
      });
      assert.equal(badItemRes.status, 400);

      const tooManyPaths = Array.from(
        { length: 501 },
        (_, i) => `file_${i}.txt`,
      );
      const overCapRes = await fetch(`${baseUrl}/api/files/stat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paths: tooManyPaths }),
      });
      assert.equal(overCapRes.status, 400);
      const overCapJson = await overCapRes.json();
      assert.match(overCapJson.error, /maximum/i);
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('rejects path traversal, hidden files, symlink escapes, unauthorized targeted files, and missing PIN', async () => {
    fs.writeFileSync(
      path.join(outsideDir, 'secret.txt'),
      'outside secret',
      'utf8',
    );
    fs.writeFileSync(path.join(uploadsDir, 'secret.txt'), 'vault file', 'utf8');
    fs.writeFileSync(path.join(uploadsDir, '.env'), 'SECRET=1', 'utf8');
    fs.writeFileSync(path.join(uploadsDir, 'public.txt'), 'public', 'utf8');
    fs.writeFileSync(
      path.join(uploadsDir, 'private-for-a.txt'),
      'only for peer a',
      'utf8',
    );

    const escapeLink = path.join(uploadsDir, 'escape-link.txt');
    try {
      fs.unlinkSync(escapeLink);
    } catch {}
    fs.symlinkSync(path.join(outsideDir, 'secret.txt'), escapeLink);

    stateStore.setTargetedFile('private-for-a.txt', {
      recipientIds: ['dev_peer_a'],
      senderDeviceId: 'dev_sender',
    });

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    try {
      // Path traversal (even when basename exists in vault)
      for (const badPath of [
        '../secret.txt',
        'docs/../../secret.txt',
        '/etc/passwd',
        'notes\0.txt',
        '.env',
        'escape-link.txt',
      ]) {
        const res = await fetch(`${baseUrl}/api/files/stat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ paths: ['public.txt', badPath] }),
        });
        assert.equal(
          res.status,
          403,
          `Expected 403 for "${badPath}", got ${res.status}`,
        );
      }

      // Unauthorized peer blocked from statting targeted file
      const unauthPeerRes = await fetch(`${baseUrl}/api/files/stat`, {
        method: 'POST',
        headers: peerHeaders('dev_peer_b'),
        body: JSON.stringify({ paths: ['public.txt', 'private-for-a.txt'] }),
      });
      assert.equal(unauthPeerRes.status, 403);

      // Authorized recipient peer permitted
      const authPeerRes = await fetch(`${baseUrl}/api/files/stat`, {
        method: 'POST',
        headers: peerHeaders('dev_peer_a'),
        body: JSON.stringify({ paths: ['public.txt', 'private-for-a.txt'] }),
      });
      assert.equal(authPeerRes.status, 200);
      const authPeerJson = await authPeerRes.json();
      assert.equal(authPeerJson.entries.length, 2);
      assert.equal(authPeerJson.entries[1].size, 15);

      // Office security PIN enforcement for peers
      const state = stateStore.getState();
      const prevSec = { ...state.officeSecurity };
      state.officeSecurity.enabled = true;
      state.officeSecurity.pin = '7391';
      state.officeSecurity.requireApproval = false;
      try {
        const noPinRes = await fetch(`${baseUrl}/api/files/stat`, {
          method: 'POST',
          headers: peerHeaders('dev_peer_a'),
          body: JSON.stringify({ paths: ['public.txt'] }),
        });
        assert.equal(noPinRes.status, 401);

        const withPinRes = await fetch(`${baseUrl}/api/files/stat`, {
          method: 'POST',
          headers: peerHeaders('dev_peer_a', { 'X-AirBridge-Pin': '7391' }),
          body: JSON.stringify({ paths: ['public.txt'] }),
        });
        assert.equal(withPinRes.status, 200);
      } finally {
        state.officeSecurity = prevSec;
      }
    } finally {
      stateStore.removeTargetedFile('private-for-a.txt');
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('deduplicates normalized paths and caches ancestor dirs and vault root across nested batch stat requests', async () => {
    const nestedDir = path.join(
      uploadsDir,
      'batch-nested',
      'lvl1',
      'lvl2',
      'lvl3',
    );
    fs.mkdirSync(nestedDir, { recursive: true });

    const uniquePaths = [];
    const expectedSizeByNormalized = new Map();
    for (let i = 0; i < 20; i++) {
      const name = `item_${String(i).padStart(2, '0')}.txt`;
      const content = `payload-${i}-${'x'.repeat(i)}`;
      fs.writeFileSync(path.join(nestedDir, name), content, 'utf8');
      const rel = `batch-nested/lvl1/lvl2/lvl3/${name}`;
      uniquePaths.push(rel);
      expectedSizeByNormalized.set(rel, Buffer.byteLength(content, 'utf8'));
    }

    const requestPaths = [
      ...uniquePaths,
      uniquePaths[3],
      uniquePaths[7].replace(/\//g, '\\'),
      `  ${uniquePaths[11]}  `,
      `  ${uniquePaths[15].replace(/\//g, '\\')}\t`,
      'batch-nested/lvl1/lvl2/lvl3/missing.txt',
      'batch-nested\\lvl1\\lvl2\\lvl3\\missing.txt',
    ];

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    const origLstat = fs.promises.lstat;
    const origRealpath = fs.promises.realpath;
    const origRealpathNative = fs.realpath.native;
    let lstatCount = 0;
    let realpathCount = 0;

    fs.promises.lstat = async (...args) => {
      lstatCount += 1;
      return origLstat.apply(fs.promises, args);
    };
    fs.promises.realpath = async (...args) => {
      realpathCount += 1;
      return origRealpath.apply(fs.promises, args);
    };
    fs.realpath.native = (...args) => {
      realpathCount += 1;
      return origRealpathNative.apply(fs.realpath, args);
    };

    try {
      const res = await fetch(`${baseUrl}/api/files/stat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paths: requestPaths }),
      });
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.entries.length, requestPaths.length);

      for (let i = 0; i < requestPaths.length; i++) {
        const raw = requestPaths[i];
        const normalized = raw.trim().replace(/\\/g, '/');
        const expectedSize = expectedSizeByNormalized.get(normalized);
        if (expectedSize !== undefined) {
          assert.deepEqual(data.entries[i], {
            path: raw,
            exists: true,
            isDirectory: false,
            size: expectedSize,
          });
        } else {
          assert.deepEqual(data.entries[i], {
            path: raw,
            exists: false,
            isDirectory: false,
            size: 0,
          });
        }
      }

      // 4 shared ancestor dirs + 20 unique existing leaf files + 1 unique missing leaf = 25 lstats (vs 130 unoptimized)
      assert.equal(
        lstatCount,
        25,
        `Expected 25 deduplicated lstat calls, got ${lstatCount}`,
      );
      // 1 hoisted root realpath + 20 unique existing leaf realpaths + 1 ancestor realpath for missing leaf = 22 (vs 52 unoptimized)
      assert.equal(
        realpathCount,
        22,
        `Expected 22 deduplicated realpath calls, got ${realpathCount}`,
      );
    } finally {
      fs.promises.lstat = origLstat;
      fs.promises.realpath = origRealpath;
      fs.realpath.native = origRealpathNative;
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('keeps 403 status for nested symlink escapes, hidden segments, and unauthorized targeted files in deduplicated batches', async () => {
    const secSubDir = path.join(uploadsDir, 'sec-nested', 'sub');
    const secHiddenDir = path.join(uploadsDir, 'sec-nested', '.hidden');
    fs.mkdirSync(secSubDir, { recursive: true });
    fs.mkdirSync(secHiddenDir, { recursive: true });
    fs.writeFileSync(path.join(secSubDir, 'ok.txt'), 'ok', 'utf8');
    fs.writeFileSync(path.join(secHiddenDir, 'secret.txt'), 'hidden', 'utf8');
    fs.writeFileSync(
      path.join(secSubDir, 'targeted.txt'),
      'peer-a-only',
      'utf8',
    );
    fs.writeFileSync(
      path.join(outsideDir, 'nested-outside.txt'),
      'outside',
      'utf8',
    );

    const dirLink = path.join(uploadsDir, 'sec-nested', 'link-out');
    try {
      fs.unlinkSync(dirLink);
    } catch {}
    fs.symlinkSync(outsideDir, dirLink);

    stateStore.setTargetedFile('sec-nested/sub/targeted.txt', {
      recipientIds: ['dev_peer_a'],
      senderDeviceId: 'dev_sender',
    });

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    try {
      const symlinkRes = await fetch(`${baseUrl}/api/files/stat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          paths: [
            'sec-nested/sub/ok.txt',
            'sec-nested/link-out/nested-outside.txt',
            'sec-nested\\link-out\\nested-outside.txt',
          ],
        }),
      });
      assert.equal(symlinkRes.status, 403);

      const hiddenRes = await fetch(`${baseUrl}/api/files/stat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          paths: ['sec-nested/sub/ok.txt', 'sec-nested/.hidden/secret.txt'],
        }),
      });
      assert.equal(hiddenRes.status, 403);

      const unauthPeerRes = await fetch(`${baseUrl}/api/files/stat`, {
        method: 'POST',
        headers: peerHeaders('dev_peer_b'),
        body: JSON.stringify({
          paths: [
            'sec-nested/sub/ok.txt',
            'sec-nested/sub/targeted.txt',
            '  sec-nested\\sub\\targeted.txt  ',
          ],
        }),
      });
      assert.equal(unauthPeerRes.status, 403);

      const authPeerRes = await fetch(`${baseUrl}/api/files/stat`, {
        method: 'POST',
        headers: peerHeaders('dev_peer_a'),
        body: JSON.stringify({
          paths: [
            'sec-nested/sub/ok.txt',
            'sec-nested/sub/targeted.txt',
            '  sec-nested\\sub\\targeted.txt  ',
          ],
        }),
      });
      assert.equal(authPeerRes.status, 200);
      const authData = await authPeerRes.json();
      assert.deepEqual(authData.entries, [
        {
          path: 'sec-nested/sub/ok.txt',
          exists: true,
          isDirectory: false,
          size: 2,
        },
        {
          path: 'sec-nested/sub/targeted.txt',
          exists: true,
          isDirectory: false,
          size: 11,
        },
        {
          path: '  sec-nested\\sub\\targeted.txt  ',
          exists: true,
          isDirectory: false,
          size: 11,
        },
      ]);
    } finally {
      stateStore.removeTargetedFile('sec-nested/sub/targeted.txt');
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('handles missing vault root cleanly while preserving status codes for hidden and traversal paths', async () => {
    const backupUploadsDir = path.join(TEST_ROOT_DIR, 'uploads-backup');
    fs.renameSync(uploadsDir, backupUploadsDir);

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    try {
      const missingRes = await fetch(`${baseUrl}/api/files/stat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          paths: ['notes.txt', 'docs/missing.txt', 'docs\\missing.txt'],
        }),
      });
      assert.equal(missingRes.status, 200);
      const missingData = await missingRes.json();
      assert.deepEqual(missingData.entries, [
        { path: 'notes.txt', exists: false, isDirectory: false, size: 0 },
        {
          path: 'docs/missing.txt',
          exists: false,
          isDirectory: false,
          size: 0,
        },
        {
          path: 'docs\\missing.txt',
          exists: false,
          isDirectory: false,
          size: 0,
        },
      ]);

      const hiddenRes = await fetch(`${baseUrl}/api/files/stat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paths: ['.env'] }),
      });
      assert.equal(hiddenRes.status, 403);

      const traversalRes = await fetch(`${baseUrl}/api/files/stat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paths: ['../secret.txt'] }),
      });
      assert.equal(traversalRes.status, 403);
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      fs.renameSync(backupUploadsDir, uploadsDir);
    }
  });
});
