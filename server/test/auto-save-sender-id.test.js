const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const WebSocket = require('ws');

const TEST_ROOT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-autosave-id-test-'));
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const { server, stateStore, broadcastFilesUploaded } = require('../index');

after(async () => {
  try { await stateStore?.writeQueue; } catch (_) {}
  try {
    if (server.listening) {
      await new Promise((resolve) => server.close(resolve));
    }
  } catch (_) {}
  try { fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true }); } catch (_) {}
});

function waitForWsMessages(ws, predicate, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const collected = [];
    const timer = setTimeout(() => {
      ws.off('message', onMessage);
      reject(new Error(`Timed out waiting for WebSocket message. Collected: ${JSON.stringify(collected)}`));
    }, timeoutMs);

    const onMessage = (raw) => {
      try {
        const msg = JSON.parse(String(raw));
        if (msg.type === 'files_uploaded') {
          collected.push(msg);
          if (predicate(collected)) {
            clearTimeout(timer);
            ws.off('message', onMessage);
            resolve(collected);
          }
        }
      } catch (_) {}
    };

    ws.on('message', onMessage);
  });
}

async function connectClient(port, { deviceId, name }) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  ws.send(JSON.stringify({
    type: 'identify',
    deviceId,
    name,
    os: 'macOS',
  }));
  await new Promise((resolve) => setTimeout(resolve, 40));
  return ws;
}

describe('Auto-Save senderDeviceId Propagation & Coalescing', () => {
  it('propagates x-airbridge-device-id across /api/upload, /api/upload-parallel, /api/upload-snap, and coalesced sender groups', async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    const senderWs = await connectClient(port, { deviceId: 'dev_mac_sender', name: 'MacBook' });
    const peerWs = await connectClient(port, { deviceId: 'dev_mac_peer', name: 'MacBook' });

    try {
      // 1. Multi-file /api/upload with x-airbridge-device-id
      const uploadPromiseSender = waitForWsMessages(senderWs, (msgs) => msgs.length >= 1);
      const uploadPromisePeer = waitForWsMessages(peerWs, (msgs) => msgs.length >= 1);

      const batchForm = new FormData();
      batchForm.append('sender', 'MacBook');
      batchForm.append('files', new Blob(['alpha']), 'alpha.txt');
      batchForm.append('files', new Blob(['beta']), 'beta.txt');
      batchForm.append('files', new Blob(['gamma']), 'gamma.txt');

      const uploadRes = await fetch(`${baseUrl}/api/upload`, {
        method: 'POST',
        headers: { 'x-airbridge-device-id': 'dev_mac_sender' },
        body: batchForm,
      });
      assert.equal(uploadRes.status, 200);

      const [senderMsgs, peerMsgs] = await Promise.all([uploadPromiseSender, uploadPromisePeer]);
      // Uploader still receives files_uploaded so Shared Vault refreshes immediately
      assert.equal(senderMsgs[0].sender, 'MacBook');
      assert.equal(senderMsgs[0].senderDeviceId, 'dev_mac_sender');
      assert.equal(senderMsgs[0].files.length, 3);

      // Peer with same default name receives all 3 files with senderDeviceId
      assert.equal(peerMsgs[0].sender, 'MacBook');
      assert.equal(peerMsgs[0].senderDeviceId, 'dev_mac_sender');
      assert.equal(peerMsgs[0].files.length, 3);
      assert.deepEqual(
        peerMsgs[0].files.map((f) => f.originalName),
        ['alpha.txt', 'beta.txt', 'gamma.txt']
      );
      for (const f of peerMsgs[0].files) {
        assert.equal(f.senderDeviceId, 'dev_mac_sender');
      }

      // 2. /api/upload-parallel with x-airbridge-device-id
      const parallelPromise = waitForWsMessages(peerWs, (msgs) => msgs.length >= 1);
      const chunkPayload = Buffer.from('parallel-chunk-content');
      const parallelForm = new FormData();
      parallelForm.append('fileId', 'parallel_sender_test_1');
      parallelForm.append('chunkIndex', '0');
      parallelForm.append('totalChunks', '1');
      parallelForm.append('chunkSize', String(chunkPayload.length));
      parallelForm.append('filename', 'parallel.bin');
      parallelForm.append('relativePath', 'parallel.bin');
      parallelForm.append('sender', 'MacBook');
      parallelForm.append('fileSize', String(chunkPayload.length));
      parallelForm.append('chunk', new Blob([chunkPayload]), 'parallel.bin');

      const parallelRes = await fetch(`${baseUrl}/api/upload-parallel`, {
        method: 'POST',
        headers: { 'x-airbridge-device-id': 'dev_mac_sender' },
        body: parallelForm,
      });
      assert.equal(parallelRes.status, 200);
      const [parallelMsg] = await parallelPromise;
      assert.equal(parallelMsg.sender, 'MacBook');
      assert.equal(parallelMsg.senderDeviceId, 'dev_mac_sender');
      assert.equal(parallelMsg.files.length, 1);
      assert.equal(parallelMsg.files[0].originalName, 'parallel.bin');

      // 3. /api/upload-snap with x-airbridge-device-id
      const snapPromise = waitForWsMessages(peerWs, (msgs) => msgs.length >= 1);
      const snapForm = new FormData();
      snapForm.append('sender', 'iPhone');
      snapForm.append('file', new Blob(['fake-jpeg-bytes'], { type: 'image/jpeg' }), 'snap1.jpg');

      const snapRes = await fetch(`${baseUrl}/api/upload-snap`, {
        method: 'POST',
        headers: { 'x-airbridge-device-id': 'dev_iphone_snap' },
        body: snapForm,
      });
      assert.equal(snapRes.status, 200);
      const [snapMsg] = await snapPromise;
      assert.equal(snapMsg.sender, 'iPhone');
      assert.equal(snapMsg.senderDeviceId, 'dev_iphone_snap');
      assert.equal(snapMsg.files.length, 1);

      // 4. External/curl upload omitting x-airbridge-device-id
      const curlPromise = waitForWsMessages(peerWs, (msgs) => msgs.length >= 1);
      const curlForm = new FormData();
      curlForm.append('sender', 'CurlScript');
      curlForm.append('files', new Blob(['hello-curl']), 'curl.txt');

      const curlRes = await fetch(`${baseUrl}/api/upload`, {
        method: 'POST',
        body: curlForm,
      });
      assert.equal(curlRes.status, 200);
      const [curlMsg] = await curlPromise;
      assert.equal(curlMsg.sender, 'CurlScript');
      assert.equal(curlMsg.senderDeviceId, undefined);

      // 5. Two same-named ("MacBook") senders uploading within the 150ms coalescing window
      const coalescedPromise = waitForWsMessages(peerWs, (msgs) => msgs.length >= 2);
      broadcastFilesUploaded(
        [{ name: 'from_a.txt', relativePath: 'from_a.txt', path: '/api/files/from_a.txt', size: 10, uploadedAt: Date.now() }],
        'MacBook',
        'dev_mac_a'
      );
      broadcastFilesUploaded(
        [{ name: 'from_b.txt', relativePath: 'from_b.txt', path: '/api/files/from_b.txt', size: 12, uploadedAt: Date.now() }],
        'MacBook',
        'dev_mac_b'
      );
      broadcastFilesUploaded(
        [{ name: 'from_a_2.txt', relativePath: 'from_a_2.txt', path: '/api/files/from_a_2.txt', size: 14, uploadedAt: Date.now() }],
        'MacBook',
        'dev_mac_a'
      );

      const coalescedMsgs = await coalescedPromise;
      assert.equal(coalescedMsgs.length, 2);
      const groupA = coalescedMsgs.find((m) => m.senderDeviceId === 'dev_mac_a');
      const groupB = coalescedMsgs.find((m) => m.senderDeviceId === 'dev_mac_b');
      assert.ok(groupA, 'Expected sender group for dev_mac_a');
      assert.ok(groupB, 'Expected sender group for dev_mac_b');
      assert.deepEqual(groupA.files.map((f) => f.name), ['from_a.txt', 'from_a_2.txt']);
      assert.deepEqual(groupB.files.map((f) => f.name), ['from_b.txt']);
    } finally {
      senderWs.close();
      peerWs.close();
    }
  });
});
