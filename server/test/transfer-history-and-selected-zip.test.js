const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { WebSocket } = require('ws');

const TEST_ROOT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-history-zip-test-'));
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const { app, server: mainServer, stateStore, UPLOADS_DIR } = require('../index');

after(async () => {
  try { await stateStore?.writeQueue; } catch (_) {}
  try { fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true }); } catch (_) {}
});

function connectWs(port, query = '') {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws${query}`);
    const messages = [];
    ws.on('message', (raw) => {
      try {
        messages.push(JSON.parse(raw.toString()));
      } catch (_) {}
    });
    ws.once('open', () => resolve({ ws, messages }));
    ws.once('error', reject);
  });
}

async function waitForWsMessage(messages, predicate, timeoutMs = 3000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const found = messages.find(predicate);
    if (found) return found;
    await new Promise((r) => setTimeout(r, 25));
  }
  return null;
}

describe('Transfer History & Streaming Selected ZIP Integration Tests', () => {
  it('records uploads/downloads, syncs via WS, enforces targeted isolation, preserves archived entries, and clears without deleting vault files', async () => {
    await new Promise((resolve) => mainServer.listen(0, '127.0.0.1', resolve));
    const port = mainServer.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    let hostConn;
    let peerConn;
    try {
      // Connect host WS and a peer WS
      hostConn = await connectWs(port, '?id=dev_host&name=HostMac');
      const initMsg = await waitForWsMessage(hostConn.messages, (m) => m.type === 'init');
      assert.ok(initMsg, 'Host should receive init message');
      assert.ok(Array.isArray(initMsg.transferHistory));

      peerConn = await connectWs(port, '?id=dev_bob&name=BobPhone');
      await waitForWsMessage(peerConn.messages, (m) => m.type === 'init');

      // 1. Upload a public file
      const formPublic = new FormData();
      formPublic.append('sender', 'AliceLaptop');
      formPublic.append('files', new Blob(['hello public vault content\n'.repeat(100)], { type: 'text/plain' }), 'public-notes.txt');

      const uploadRes = await fetch(`${baseUrl}/api/upload`, {
        method: 'POST',
        headers: { 'x-airbridge-device-id': 'dev_alice', 'x-airbridge-simulated-peer': 'true' },
        body: formPublic,
      });
      assert.equal(uploadRes.status, 200);

      // Verify WS real-time transfer_history_added delivered
      const wsAdded = await waitForWsMessage(
        hostConn.messages,
        (m) => m.type === 'transfer_history_added' && m.entry?.name === 'public-notes.txt'
      );
      assert.ok(wsAdded, 'Host should receive real-time transfer_history_added via WS');
      assert.equal(wsAdded.entry.direction, 'upload');
      assert.equal(wsAdded.entry.peerName, 'AliceLaptop');
      assert.equal(wsAdded.entry.existsInVault, true);

      // 2. Upload a private targeted file from dev_alice to dev_bob
      const formPrivate = new FormData();
      formPrivate.append('sender', 'AliceLaptop');
      formPrivate.append('recipients', JSON.stringify(['dev_bob']));
      formPrivate.append('files', new Blob(['top secret payload'], { type: 'text/plain' }), 'private-plan.txt');

      const privateUploadRes = await fetch(`${baseUrl}/api/upload`, {
        method: 'POST',
        headers: { 'x-airbridge-device-id': 'dev_alice', 'x-airbridge-simulated-peer': 'true' },
        body: formPrivate,
      });
      assert.equal(privateUploadRes.status, 200);

      // Host, sender (dev_alice), and recipient (dev_bob) see private-plan.txt in history; dev_charlie does NOT
      const hostHistory = await (await fetch(`${baseUrl}/api/transfer-history`)).json();
      assert.ok(hostHistory.history.some((e) => e.name === 'private-plan.txt'), 'Host sees targeted history');

      const senderHistory = await (await fetch(`${baseUrl}/api/transfer-history`, {
        headers: { 'x-airbridge-device-id': 'dev_alice', 'x-airbridge-simulated-peer': 'true' },
      })).json();
      assert.ok(senderHistory.history.some((e) => e.name === 'private-plan.txt'), 'Sender sees targeted history');

      const recipientHistory = await (await fetch(`${baseUrl}/api/transfer-history`, {
        headers: { 'x-airbridge-device-id': 'dev_bob', 'x-airbridge-simulated-peer': 'true' },
      })).json();
      assert.ok(recipientHistory.history.some((e) => e.name === 'private-plan.txt'), 'Recipient sees targeted history');

      const charlieHistory = await (await fetch(`${baseUrl}/api/transfer-history`, {
        headers: { 'x-airbridge-device-id': 'dev_charlie', 'x-airbridge-simulated-peer': 'true' },
      })).json();
      assert.equal(charlieHistory.history.some((e) => e.name === 'private-plan.txt'), false, 'Unrelated peer must not see targeted history');
      assert.equal(charlieHistory.history.some((e) => e.name === 'public-notes.txt'), true, 'Unrelated peer sees public history');

      // 3. Download public file and verify download entry is recorded
      const dlRes = await fetch(`${baseUrl}/api/files/public-notes.txt`, {
        headers: {
          'x-airbridge-device-id': 'dev_bob',
          'x-airbridge-device-name': 'BobPhone',
          'x-airbridge-simulated-peer': 'true',
        },
      });
      assert.equal(dlRes.status, 200);
      await dlRes.arrayBuffer();

      const wsDlAdded = await waitForWsMessage(
        hostConn.messages,
        (m) => m.type === 'transfer_history_added' && m.entry?.direction === 'download' && m.entry?.name === 'public-notes.txt'
      );
      assert.ok(wsDlAdded, 'Download should emit transfer_history_added');
      assert.equal(wsDlAdded.entry.peerName, 'BobPhone');

      // 4. Delete public-notes.txt from vault -> history record stays visible with existsInVault: false
      const delRes = await fetch(`${baseUrl}/api/files/delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename: 'public-notes.txt' }),
      });
      assert.equal(delRes.status, 200);

      const afterVaultDel = await (await fetch(`${baseUrl}/api/transfer-history`)).json();
      const archivedEntry = afterVaultDel.history.find((e) => e.name === 'public-notes.txt' && e.direction === 'upload');
      assert.ok(archivedEntry, 'Deleted file should remain as archived history record');
      assert.equal(archivedEntry.existsInVault, false);

      // 5. Remove single history entry without affecting vault
      const removeRes = await fetch(`${baseUrl}/api/transfer-history/${encodeURIComponent(archivedEntry.id)}`, {
        method: 'DELETE',
      });
      assert.equal(removeRes.status, 200);

      // 6. Clear all transfer history without deleting remaining vault file (private-plan.txt)
      const clearRes = await fetch(`${baseUrl}/api/transfer-history/clear`, {
        method: 'POST',
      });
      assert.equal(clearRes.status, 200);
      const clearedHistory = await (await fetch(`${baseUrl}/api/transfer-history`)).json();
      assert.equal(clearedHistory.history.length, 0);
      assert.equal(fs.existsSync(path.join(UPLOADS_DIR, 'private-plan.txt')), true, 'Clearing history must not delete vault files');
    } finally {
      try { hostConn?.ws?.close(); } catch (_) {}
      try { peerConn?.ws?.close(); } catch (_) {}
      await new Promise((resolve) => mainServer.close(resolve));
    }
  });

  it('streams valid selected ZIP preserving folder structure, compresses for remote peers, and blocks traversal/unauthorized targeted files', async () => {
    const testServer = http.createServer(app);
    await new Promise((resolve) => testServer.listen(0, '127.0.0.1', resolve));
    const port = testServer.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-selected-zip-out-'));

    try {
      // Seed files and a nested folder in UPLOADS_DIR
      const docContent = 'AirBridge streaming ZIP lossless compression test.\n'.repeat(500);
      fs.writeFileSync(path.join(UPLOADS_DIR, 'report.txt'), docContent);
      fs.writeFileSync(path.join(UPLOADS_DIR, 'unselected.txt'), 'do not include me');
      fs.mkdirSync(path.join(UPLOADS_DIR, 'project', 'src'), { recursive: true });
      fs.writeFileSync(path.join(UPLOADS_DIR, 'project', 'README.md'), '# Project Readme');
      fs.writeFileSync(path.join(UPLOADS_DIR, 'project', 'src', 'index.js'), 'console.log("ok");');
      fs.writeFileSync(path.join(UPLOADS_DIR, 'secret-only-bob.txt'), 'bobs eyes only');
      stateStore.setTargetedFile('secret-only-bob.txt', {
        recipientIds: ['dev_bob'],
        senderId: 'dev_alice',
        maxDownloads: 10,
        downloadCount: 0,
        expiresAt: null,
      });

      // 1. Loopback selected ZIP (stored mode with exact Content-Length) via URL-encoded form POST
      const formBody = new URLSearchParams();
      formBody.set('filenames', JSON.stringify(['report.txt', 'project']));
      formBody.set('archiveName', 'MyBundle');

      const loopbackRes = await fetch(`${baseUrl}/api/download-selected-zip`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: formBody.toString(),
      });
      assert.equal(loopbackRes.status, 200);
      assert.match(loopbackRes.headers.get('content-type') || '', /application\/zip/);
      assert.match(loopbackRes.headers.get('content-disposition') || '', /MyBundle\.zip/);
      const contentLen = loopbackRes.headers.get('content-length');
      assert.ok(contentLen && Number(contentLen) > 0, 'Loopback stored ZIP should include exact Content-Length');

      const loopbackBuf = Buffer.from(await loopbackRes.arrayBuffer());
      assert.equal(loopbackBuf.length, Number(contentLen));

      const zipPath = path.join(tmpOut, 'selected.zip');
      fs.writeFileSync(zipPath, loopbackBuf);
      const testOut = execFileSync('/usr/bin/unzip', ['-t', zipPath], { encoding: 'utf8' });
      assert.match(testOut, /No errors detected/);

      const listOut = execFileSync('/usr/bin/unzip', ['-Z1', zipPath], { encoding: 'utf8' });
      const entries = listOut.trim().split('\n').sort();
      assert.deepEqual(entries, ['project/README.md', 'project/src/index.js', 'report.txt']);

      // 2. Simulated remote peer uses lossless DEFLATE compression (smaller than stored)
      const remoteRes = await fetch(`${baseUrl}/api/download-selected-zip`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': 'true',
          'x-airbridge-device-id': 'dev_charlie',
        },
        body: JSON.stringify({ filenames: ['report.txt', 'secret-only-bob.txt'] }),
      });
      assert.equal(remoteRes.status, 200);
      const remoteBuf = Buffer.from(await remoteRes.arrayBuffer());
      assert.ok(remoteBuf.length < docContent.length, 'Remote ZIP should compress text losslessly');

      const remoteZipPath = path.join(tmpOut, 'remote.zip');
      fs.writeFileSync(remoteZipPath, remoteBuf);
      const remoteEntries = execFileSync('/usr/bin/unzip', ['-Z1', remoteZipPath], { encoding: 'utf8' }).trim().split('\n');
      assert.deepEqual(remoteEntries, ['report.txt'], 'Unauthorized targeted file must be excluded from mixed selection');

      // 3. Requesting ONLY another recipient's targeted file returns HTTP 403
      const forbiddenTargeted = await fetch(`${baseUrl}/api/download-selected-zip`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': 'true',
          'x-airbridge-device-id': 'dev_charlie',
        },
        body: JSON.stringify({ filenames: ['secret-only-bob.txt'] }),
      });
      assert.equal(forbiddenTargeted.status, 403);

      // 4. Requesting path traversal returns HTTP 403
      const traversalRes = await fetch(`${baseUrl}/api/download-selected-zip`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filenames: ['../../etc/passwd', 'report.txt'] }),
      });
      assert.equal(traversalRes.status, 403);

      // 5. Targeted recipient (dev_bob) CAN include secret-only-bob.txt in selected ZIP
      const bobRes = await fetch(`${baseUrl}/api/download-selected-zip`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': 'true',
          'x-airbridge-device-id': 'dev_bob',
        },
        body: JSON.stringify({ filenames: ['secret-only-bob.txt'] }),
      });
      assert.equal(bobRes.status, 200);
      const bobZipPath = path.join(tmpOut, 'bob.zip');
      fs.writeFileSync(bobZipPath, Buffer.from(await bobRes.arrayBuffer()));
      const bobEntries = execFileSync('/usr/bin/unzip', ['-Z1', bobZipPath], { encoding: 'utf8' }).trim().split('\n');
      assert.deepEqual(bobEntries, ['secret-only-bob.txt']);
    } finally {
      await new Promise((resolve) => testServer.close(resolve));
      fs.rmSync(tmpOut, { recursive: true, force: true });
    }
  });
});
