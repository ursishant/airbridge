const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-chat-cleanup-test-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const { app, stateStore, UPLOADS_DIR } = require('../index');
const { issueDeviceToken } = require('../security');

after(async () => {
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

describe('Eager Chat Attachment Vault Cleanup', () => {
  it('allows uploading peer to delete their own targeted DM attachment before sending while blocking other peers', async () => {
    const testServer = http.createServer(app);
    await new Promise((resolve) => {
      testServer.listen(0, '127.0.0.1', resolve);
    });
    const port = testServer.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    const senderToken = issueDeviceToken('peer-sender');
    const bystanderToken = issueDeviceToken('peer-bystander');

    try {
      const form = new FormData();
      form.append('sender', 'Sender Phone');
      form.append('recipients', JSON.stringify(['peer-recipient']));
      form.append('paths', JSON.stringify(['draft-note.txt']));
      form.append(
        'files',
        new Blob(['eager draft content'], { type: 'text/plain' }),
        'draft-note.txt',
      );

      const uploadRes = await fetch(`${baseUrl}/api/upload`, {
        method: 'POST',
        headers: {
          'x-airbridge-simulated-peer': '1',
          'x-airbridge-device-token': senderToken,
        },
        body: form,
      });
      assert.equal(uploadRes.status, 200);
      const uploadJson = await uploadRes.json();
      assert.equal(uploadJson.files.length, 1);
      const uploadedRel = uploadJson.files[0].relativePath;
      const diskPath = path.join(UPLOADS_DIR, uploadedRel);
      assert.equal(fs.existsSync(diskPath), true);

      // Unrelated peer cannot delete another user's targeted chat attachment
      const forbiddenRes = await fetch(
        `${baseUrl}/api/files/${encodeURIComponent(uploadedRel)}`,
        {
          method: 'DELETE',
          headers: {
            'x-airbridge-simulated-peer': '1',
            'x-airbridge-device-token': bystanderToken,
          },
        },
      );
      assert.equal(forbiddenRes.status, 403);
      assert.equal(fs.existsSync(diskPath), true);

      // Uploading sender CAN clean up their own abandoned DM attachment before sending
      const deleteRes = await fetch(
        `${baseUrl}/api/files/${encodeURIComponent(uploadedRel)}`,
        {
          method: 'DELETE',
          headers: {
            'x-airbridge-simulated-peer': '1',
            'x-airbridge-device-token': senderToken,
          },
        },
      );
      assert.equal(deleteRes.status, 200);
      assert.equal(fs.existsSync(diskPath), false);
    } finally {
      testServer.closeAllConnections?.();
      await new Promise((resolve) => testServer.close(resolve));
    }
  });
});
