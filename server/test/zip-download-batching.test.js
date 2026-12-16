const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TEST_ROOT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-zip-batch-test-'));
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

after(async () => {
  try { await stateStore?.writeQueue; } catch (_) {}
  try { fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true }); } catch (_) {}
});

const { app, stateStore } = require('../index');

describe('Batched Targeted Download Saves in streamZipFiltered', () => {
  it('increments downloadCount for all permitted targeted files with a single stateStore.save() call per ZIP request', async () => {
    const testServer = http.createServer(app);
    await new Promise((resolve) => {
      testServer.listen(0, '127.0.0.1', resolve);
    });

    const port = testServer.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    const origSave = stateStore.save.bind(stateStore);
    let saveCalls = 0;

    try {
      const state = stateStore.getState();
      state.officeSecurity.enabled = false;
      state.officeSecurity.requireApproval = false;

      const folderDir = path.join(process.env.AIRBRIDGE_UPLOADS_DIR, 'batch-folder');
      fs.mkdirSync(folderDir, { recursive: true });

      for (let i = 0; i < 5; i++) {
        const relPath = `batch-folder/file_${i}.txt`;
        fs.writeFileSync(path.join(process.env.AIRBRIDGE_UPLOADS_DIR, relPath), `Content for file ${i}\n`);
        stateStore.setTargetedFile(relPath, {
          recipientIds: ['dev_batch_peer'],
          maxDownloads: 3,
          downloadCount: 0,
          expiresAt: Date.now() + 60 * 60 * 1000,
        });
      }

      // Add one already-exhausted targeted file (should be excluded and not incremented)
      const exhaustedRel = 'batch-folder/exhausted.txt';
      fs.writeFileSync(path.join(process.env.AIRBRIDGE_UPLOADS_DIR, exhaustedRel), 'Exhausted file\n');
      stateStore.setTargetedFile(exhaustedRel, {
        recipientIds: ['dev_batch_peer'],
        maxDownloads: 1,
        downloadCount: 1,
        expiresAt: Date.now() + 60 * 60 * 1000,
      });

      // Add one file targeted to a different recipient (should be excluded)
      const otherRel = 'batch-folder/other_peer.txt';
      fs.writeFileSync(path.join(process.env.AIRBRIDGE_UPLOADS_DIR, otherRel), 'Other peer file\n');
      stateStore.setTargetedFile(otherRel, {
        recipientIds: ['dev_someone_else'],
        maxDownloads: 3,
        downloadCount: 0,
        expiresAt: Date.now() + 60 * 60 * 1000,
      });

      stateStore.save = function (...args) {
        saveCalls++;
        return origSave(...args);
      };

      const res = await fetch(`${baseUrl}/api/download-folder/batch-folder`, {
        headers: {
          'x-airbridge-simulated-peer': 'true',
          'x-airbridge-device-id': 'dev_batch_peer',
        },
      });

      assert.equal(res.status, 200);
      const buf = Buffer.from(await res.arrayBuffer());
      // ZIP local file header magic: PK\x03\x04
      assert.equal(buf[0], 0x50);
      assert.equal(buf[1], 0x4b);

      assert.equal(saveCalls, 1, `Expected 1 stateStore.save() call per ZIP request, got ${saveCalls}`);

      for (let i = 0; i < 5; i++) {
        const meta = stateStore.getTargetedFile(`batch-folder/file_${i}.txt`);
        assert.equal(meta.downloadCount, 1, `Expected file_${i}.txt downloadCount to be 1`);
      }
      assert.equal(stateStore.getTargetedFile(exhaustedRel).downloadCount, 1);
      assert.equal(stateStore.getTargetedFile(otherRel).downloadCount, 0);

      // Verify state was persisted to disk with all 5 incremented counts
      const persisted = JSON.parse(fs.readFileSync(stateStore.stateFilePath, 'utf8'));
      const persistedMap = new Map(persisted.targetedFiles);
      for (let i = 0; i < 5; i++) {
        assert.equal(persistedMap.get(`batch-folder/file_${i}.txt`).downloadCount, 1);
      }
    } finally {
      stateStore.save = origSave;
      await new Promise((resolve) => testServer.close(resolve));
    }
  });
});
