const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-folder-mgmt-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const { app, stateStore, UPLOADS_DIR } = require('../index');

after(async () => {
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

describe('FolderBrowser Backend Management (mkdir, manifest directories, nested delete)', () => {
  it('supports POST /api/files/mkdir, empty-subfolder manifest entries, and nested DELETE /api/files/*', async () => {
    const testServer = http.createServer(app);
    await new Promise((resolve) => testServer.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${testServer.address().port}`;

    try {
      fs.mkdirSync(path.join(UPLOADS_DIR, 'Photos'), { recursive: true });
      fs.writeFileSync(
        path.join(UPLOADS_DIR, 'Photos', 'sunset 1.jpg'),
        'image-bytes',
      );

      // 1. POST /api/files/mkdir creates a nested subfolder
      const mkdirRes = await fetch(`${baseUrl}/api/files/mkdir`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ parentPath: 'Photos', name: 'Raw Shots' }),
      });
      assert.equal(mkdirRes.status, 201);
      const mkdirData = await mkdirRes.json();
      assert.equal(mkdirData.success, true);
      assert.equal(mkdirData.path, 'Photos/Raw Shots');
      assert.equal(mkdirData.name, 'Raw Shots');
      assert.equal(mkdirData.isDirectory, true);
      assert.equal(
        fs
          .statSync(path.join(UPLOADS_DIR, 'Photos', 'Raw Shots'))
          .isDirectory(),
        true,
      );

      // 2. Duplicate folder name returns 409
      const dupRes = await fetch(`${baseUrl}/api/files/mkdir`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ parentPath: 'Photos', name: 'Raw Shots' }),
      });
      assert.equal(dupRes.status, 409);

      // 3. Invalid names (.., leading dot, slashes, empty) return 400
      for (const badName of ['..', '.hidden', 'a/b', '   ', 'CON']) {
        const badRes = await fetch(`${baseUrl}/api/files/mkdir`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ parentPath: 'Photos', name: badName }),
        });
        assert.equal(
          badRes.status,
          400,
          `Expected 400 for invalid folder name "${badName}", got ${badRes.status}`,
        );
      }

      // 4. Folder manifest includes the newly created empty subfolder in directories[]
      const manifestRes = await fetch(`${baseUrl}/api/folder-manifest/Photos`);
      assert.equal(manifestRes.status, 200);
      const manifest = await manifestRes.json();
      assert.equal(manifest.folderName, 'Photos');
      assert.equal(manifest.files.length, 1);
      assert.equal(manifest.files[0].relativePath, 'sunset 1.jpg');
      assert.ok(Array.isArray(manifest.directories));
      assert.deepEqual(
        manifest.directories.map((d) => d.relativePath),
        ['Raw Shots'],
      );

      // 5. Nested DELETE /api/files/{encoded_path} deletes a single nested file
      const delFileRes = await fetch(
        `${baseUrl}/api/files/Photos/${encodeURIComponent('sunset 1.jpg')}`,
        { method: 'DELETE' },
      );
      assert.equal(delFileRes.status, 200);
      assert.equal(
        fs.existsSync(path.join(UPLOADS_DIR, 'Photos', 'sunset 1.jpg')),
        false,
      );
      assert.equal(
        fs.existsSync(path.join(UPLOADS_DIR, 'Photos', 'Raw Shots')),
        true,
      );

      // 6. Nested DELETE /api/files/{encoded_path} deletes an empty subfolder
      const delSubRes = await fetch(
        `${baseUrl}/api/files/Photos/${encodeURIComponent('Raw Shots')}`,
        { method: 'DELETE' },
      );
      assert.equal(delSubRes.status, 200);
      assert.equal(
        fs.existsSync(path.join(UPLOADS_DIR, 'Photos', 'Raw Shots')),
        false,
      );
      assert.equal(fs.existsSync(path.join(UPLOADS_DIR, 'Photos')), true);
    } finally {
      testServer.closeAllConnections?.();
      await new Promise((resolve) => testServer.close(resolve));
    }
  });

  it('enforces allowUploads=false and targeted visibility on mkdir and manifest directories', async () => {
    const testServer = http.createServer(app);
    await new Promise((resolve) => testServer.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${testServer.address().port}`;
    const prevAllowUploads = stateStore.getState().roomSettings.allowUploads;

    try {
      fs.mkdirSync(path.join(UPLOADS_DIR, 'Shared', 'public-sub'), {
        recursive: true,
      });
      fs.mkdirSync(path.join(UPLOADS_DIR, 'Shared', 'secret-sub'), {
        recursive: true,
      });
      fs.writeFileSync(
        path.join(UPLOADS_DIR, 'Shared', 'public-sub', 'open.txt'),
        'open',
      );
      fs.writeFileSync(
        path.join(UPLOADS_DIR, 'Shared', 'secret-sub', 'vip.txt'),
        'secret',
      );
      stateStore.setTargetedFile('Shared/secret-sub/vip.txt', {
        recipientIds: ['alice-device'],
      });

      // Non-host simulated peer should not see secret-sub in manifest directories
      const peerManifestRes = await fetch(
        `${baseUrl}/api/folder-manifest/Shared`,
        {
          headers: {
            'x-airbridge-simulated-peer': '1',
            'x-device-id': 'bob-device',
          },
        },
      );
      assert.equal(peerManifestRes.status, 200);
      const peerManifest = await peerManifestRes.json();
      assert.deepEqual(
        peerManifest.directories.map((d) => d.relativePath),
        ['public-sub'],
      );

      // Non-host peer cannot delete another recipient's targeted nested file
      const peerDelRes = await fetch(
        `${baseUrl}/api/files/Shared/secret-sub/vip.txt`,
        {
          method: 'DELETE',
          headers: {
            'x-airbridge-simulated-peer': '1',
            'x-device-id': 'bob-device',
          },
        },
      );
      assert.equal(peerDelRes.status, 403);
      assert.equal(
        fs.existsSync(
          path.join(UPLOADS_DIR, 'Shared', 'secret-sub', 'vip.txt'),
        ),
        true,
      );

      // When allowUploads is false, non-host peer is blocked from POST /api/files/mkdir
      stateStore.getState().roomSettings.allowUploads = false;
      const blockedMkdirRes = await fetch(`${baseUrl}/api/files/mkdir`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': '1',
          'x-device-id': 'bob-device',
        },
        body: JSON.stringify({ parentPath: 'Shared', name: 'Blocked' }),
      });
      assert.equal(blockedMkdirRes.status, 403);
    } finally {
      stateStore.getState().roomSettings.allowUploads = prevAllowUploads;
      stateStore.removeTargetedFile('Shared/secret-sub/vip.txt');
      testServer.closeAllConnections?.();
      await new Promise((resolve) => testServer.close(resolve));
    }
  });
});
