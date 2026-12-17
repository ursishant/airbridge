const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const multer = require('multer');
const { WebSocket } = require('ws');

const TEST_ROOT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-consent-test-'));
const UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
const DATA_DIR = path.join(TEST_ROOT_DIR, 'data');
process.env.AIRBRIDGE_UPLOADS_DIR = UPLOADS_DIR;
process.env.AIRBRIDGE_DATA_DIR = DATA_DIR;

const { server, stateStore } = require('../index');
const { StateStore } = require('../lib/stateStore');
const { createFilesRouter } = require('../routes/files');

after(async () => {
  try { await stateStore?.flush(); } catch (_) {}
  try {
    if (server.listening) {
      await new Promise((resolve) => server.close(resolve));
    }
  } catch (_) {}
  try { fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true }); } catch (_) {}
});

function connectWsPeer(port, deviceId, name) {
  return new Promise((resolve, reject) => {
    const messages = [];
    const waiters = [];
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/ws?id=${encodeURIComponent(deviceId)}&name=${encodeURIComponent(name)}`,
      { headers: { 'x-airbridge-simulated-peer': '1' } }
    );

    const pushMessage = (msg) => {
      for (let i = 0; i < waiters.length; i++) {
        const w = waiters[i];
        if (w.predicate(msg)) {
          waiters.splice(i, 1);
          clearTimeout(w.timer);
          w.resolve(msg);
          return;
        }
      }
      messages.push(msg);
    };

    ws.on('message', (raw) => {
      try {
        const parsed = JSON.parse(raw.toString());
        pushMessage(parsed);
      } catch (_) {}
    });

    const waitFor = (predicate, timeoutMs = 4000) => {
      const existingIdx = messages.findIndex(predicate);
      if (existingIdx >= 0) {
        return Promise.resolve(messages.splice(existingIdx, 1)[0]);
      }
      return new Promise((res, rej) => {
        const timer = setTimeout(() => {
          const idx = waiters.findIndex((w) => w.resolve === res);
          if (idx >= 0) waiters.splice(idx, 1);
          rej(new Error('Timed out waiting for WebSocket message'));
        }, timeoutMs);
        waiters.push({ predicate, resolve: res, timer });
      });
    };

    const close = () => new Promise((res) => {
      if (ws.readyState === WebSocket.CLOSED) return res();
      ws.once('close', res);
      ws.close();
    });

    ws.on('error', reject);
    waitFor((m) => m.type === 'init')
      .then((initMsg) => resolve({ ws, initMsg, waitFor, close, messages }))
      .catch(reject);
  });
}

function listAllVaultEntries(dir) {
  if (!fs.existsSync(dir)) return [];
  const entries = [];
  for (const name of fs.readdirSync(dir)) {
    if (name.startsWith('.airbridge_state')) continue;
    entries.push(name);
  }
  return entries;
}

describe('Staged Transfer Consent Handshake & Trusted Peers', () => {
  it('enforces consent gating, supports decline, partial accept, trust persistence, and disconnect cancellation', async () => {
    if (!server.listening) {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    }
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    const senderId = 'dev_sender_consent_1';
    const recipientId = 'dev_recipient_consent_1';
    const senderPeer = await connectWsPeer(port, senderId, 'Sender Pixel');
    const recipientPeer = await connectWsPeer(port, recipientId, 'Recipient Mac');

    try {
      // 1. Direct upload without offerId is rejected with 403 and writes zero bytes
      const unapprovedForm = new FormData();
      unapprovedForm.append('sender', 'Sender Pixel');
      unapprovedForm.append('files', new Blob(['hello world']), 'blocked.txt');
      const blockedUpload = await fetch(`${baseUrl}/api/upload`, {
        method: 'POST',
        headers: {
          'x-airbridge-device-id': senderId,
          'x-airbridge-simulated-peer': '1',
        },
        body: unapprovedForm,
      });
      assert.equal(blockedUpload.status, 403);
      assert.deepEqual(listAllVaultEntries(UPLOADS_DIR), []);

      // Direct parallel chunk upload without offerId is also rejected with 403 and writes zero .part files
      const unapprovedChunk = new FormData();
      unapprovedChunk.append('fileId', 'blocked_chunk_01');
      unapprovedChunk.append('chunkIndex', '0');
      unapprovedChunk.append('totalChunks', '1');
      unapprovedChunk.append('chunkSize', '1024');
      unapprovedChunk.append('filename', 'blocked-chunk.bin');
      unapprovedChunk.append('fileSize', '5');
      unapprovedChunk.append('chunk', new Blob(['12345']), 'blocked-chunk.bin');
      const blockedParallel = await fetch(`${baseUrl}/api/upload-parallel`, {
        method: 'POST',
        headers: {
          'x-airbridge-device-id': senderId,
          'x-airbridge-simulated-peer': '1',
        },
        body: unapprovedChunk,
      });
      assert.equal(blockedParallel.status, 403);
      assert.deepEqual(listAllVaultEntries(UPLOADS_DIR), []);

      // 2. Create offer -> recipient receives transfer_offer, sender does NOT; decline cancels cleanly
      const declineOfferRes = await fetch(`${baseUrl}/api/transfers/offer`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-device-id': senderId,
          'x-airbridge-simulated-peer': '1',
        },
        body: JSON.stringify({
          senderId,
          senderName: 'Sender Pixel',
          recipients: [recipientId],
          files: [
            { index: 0, name: 'unwanted.pdf', relativePath: 'unwanted.pdf', size: 1200 },
          ],
        }),
      });
      assert.equal(declineOfferRes.status, 201);
      const declineOfferData = await declineOfferRes.json();
      assert.equal(declineOfferData.status, 'pending');
      assert.ok(declineOfferData.offerId);

      const receivedOffer = await recipientPeer.waitFor(
        (m) => m.type === 'transfer_offer' && m.offerId === declineOfferData.offerId
      );
      assert.equal(receivedOffer.senderName, 'Sender Pixel');
      assert.equal(receivedOffer.files.length, 1);

      // Uploading while pending must fail with 403 and write zero bytes
      const pendingForm = new FormData();
      pendingForm.append('files', new Blob(['nope']), 'unwanted.pdf');
      const pendingUploadRes = await fetch(`${baseUrl}/api/upload`, {
        method: 'POST',
        headers: {
          'x-airbridge-device-id': senderId,
          'x-airbridge-simulated-peer': '1',
          'x-airbridge-offer-id': declineOfferData.offerId,
        },
        body: pendingForm,
      });
      assert.equal(pendingUploadRes.status, 403);
      assert.deepEqual(listAllVaultEntries(UPLOADS_DIR), []);

      // Recipient declines
      const declineRespondRes = await fetch(
        `${baseUrl}/api/transfers/offer/${encodeURIComponent(declineOfferData.offerId)}/respond`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-device-id': recipientId,
            'x-airbridge-simulated-peer': '1',
          },
          body: JSON.stringify({ accepted: false, responderName: 'Recipient Mac' }),
        }
      );
      assert.equal(declineRespondRes.status, 200);
      const declinedNotice = await senderPeer.waitFor(
        (m) => m.type === 'transfer_offer_resolved' && m.offerId === declineOfferData.offerId
      );
      assert.equal(declinedNotice.status, 'declined');
      assert.deepEqual(listAllVaultEntries(UPLOADS_DIR), []);

      // 3. Partial acceptance (2 of 3 files) + trustSender persistence
      const prevOfficeSec = JSON.stringify(stateStore.getState().officeSecurity);
      const prevRoomSettings = JSON.stringify(stateStore.getState().roomSettings);

      const multiOfferRes = await fetch(`${baseUrl}/api/transfers/offer`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-device-id': senderId,
          'x-airbridge-simulated-peer': '1',
        },
        body: JSON.stringify({
          senderId,
          senderName: 'Sender Pixel',
          recipients: [recipientId],
          files: [
            { index: 0, name: 'Product_Demo.mp4', relativePath: 'Product_Demo.mp4', size: 10 },
            { index: 1, name: 'raw_notes_tmp.log', relativePath: 'raw_notes_tmp.log', size: 8 },
            { index: 2, name: 'Q4_Roadmap.pdf', relativePath: 'Q4_Roadmap.pdf', size: 6 },
          ],
        }),
      });
      assert.equal(multiOfferRes.status, 201);
      const multiOffer = await multiOfferRes.json();

      await recipientPeer.waitFor((m) => m.type === 'transfer_offer' && m.offerId === multiOffer.offerId);

      // Recipient accepts indices 0 and 2 and checks "Trust this device"
      const acceptRes = await fetch(
        `${baseUrl}/api/transfers/offer/${encodeURIComponent(multiOffer.offerId)}/respond`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-device-id': recipientId,
            'x-airbridge-simulated-peer': '1',
          },
          body: JSON.stringify({
            accepted: true,
            acceptedIndices: [0, 2],
            trustSender: true,
            responderName: 'Recipient Mac',
          }),
        }
      );
      assert.equal(acceptRes.status, 200);
      const acceptData = await acceptRes.json();
      assert.deepEqual(acceptData.acceptedIndices, [0, 2]);
      assert.ok(acceptData.trustedDevices.includes(senderId));

      const senderResolved = await senderPeer.waitFor(
        (m) => m.type === 'transfer_offer_resolved' && m.offerId === multiOffer.offerId
      );
      assert.equal(senderResolved.status, 'accepted');
      assert.deepEqual(senderResolved.acceptedIndices, [0, 2]);

      // Verify officeSecurity and roomSettings are completely unchanged
      assert.equal(JSON.stringify(stateStore.getState().officeSecurity), prevOfficeSec);
      assert.equal(JSON.stringify(stateStore.getState().roomSettings), prevRoomSettings);

      // Verify trustedDevices persists across StateStore reload
      await stateStore.flush();
      const reloadedStore = new StateStore({ appDataDir: DATA_DIR });
      assert.ok(reloadedStore.getTrustedDevices(recipientId).includes(senderId));

      // Attempt to upload the unselected file (index 1: raw_notes_tmp.log) -> rejected with 403
      const rejectedForm = new FormData();
      rejectedForm.append('paths', JSON.stringify(['raw_notes_tmp.log']));
      rejectedForm.append('files', new Blob(['rejected']), 'raw_notes_tmp.log');
      const rejectedFileRes = await fetch(`${baseUrl}/api/upload`, {
        method: 'POST',
        headers: {
          'x-airbridge-device-id': senderId,
          'x-airbridge-simulated-peer': '1',
          'x-airbridge-offer-id': multiOffer.offerId,
        },
        body: rejectedForm,
      });
      assert.equal(rejectedFileRes.status, 403);
      assert.equal(fs.existsSync(path.join(UPLOADS_DIR, 'raw_notes_tmp.log')), false);

      // Upload the accepted files (index 0 via /upload-parallel, index 2 via /upload) -> succeed
      const okChunkForm = new FormData();
      okChunkForm.append('fileId', 'accepted_chunk_01');
      okChunkForm.append('chunkIndex', '0');
      okChunkForm.append('totalChunks', '1');
      okChunkForm.append('chunkSize', '1024');
      okChunkForm.append('filename', 'Product_Demo.mp4');
      okChunkForm.append('relativePath', 'Product_Demo.mp4');
      okChunkForm.append('fileSize', '10');
      okChunkForm.append('sender', 'Sender Pixel');
      okChunkForm.append('chunk', new Blob(['0123456789']), 'Product_Demo.mp4');
      const okParallelRes = await fetch(`${baseUrl}/api/upload-parallel`, {
        method: 'POST',
        headers: {
          'x-airbridge-device-id': senderId,
          'x-airbridge-simulated-peer': '1',
          'x-airbridge-offer-id': multiOffer.offerId,
          'x-airbridge-offer-file-index': '0',
        },
        body: okChunkForm,
      });
      assert.equal(okParallelRes.status, 200);
      assert.equal(fs.existsSync(path.join(UPLOADS_DIR, 'Product_Demo.mp4')), true);

      const okSmallForm = new FormData();
      okSmallForm.append('paths', JSON.stringify(['Q4_Roadmap.pdf']));
      okSmallForm.append('sender', 'Sender Pixel');
      okSmallForm.append('files', new Blob(['pdf123']), 'Q4_Roadmap.pdf');
      const okSmallRes = await fetch(`${baseUrl}/api/upload`, {
        method: 'POST',
        headers: {
          'x-airbridge-device-id': senderId,
          'x-airbridge-simulated-peer': '1',
          'x-airbridge-offer-id': multiOffer.offerId,
        },
        body: okSmallForm,
      });
      assert.equal(okSmallRes.status, 200);
      assert.equal(fs.existsSync(path.join(UPLOADS_DIR, 'Q4_Roadmap.pdf')), true);
      assert.equal(fs.existsSync(path.join(UPLOADS_DIR, 'raw_notes_tmp.log')), false);

      // 4. Closing recipient tab cancels pending offer and notifies sender
      const disconnectOfferRes = await fetch(`${baseUrl}/api/transfers/offer`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-device-id': senderId,
          'x-airbridge-simulated-peer': '1',
        },
        body: JSON.stringify({
          senderId,
          senderName: 'Sender Pixel',
          recipients: [recipientId],
          files: [{ index: 0, name: 'waiting.txt', relativePath: 'waiting.txt', size: 4 }],
        }),
      });
      assert.equal(disconnectOfferRes.status, 201);
      const disconnectOffer = await disconnectOfferRes.json();
      await recipientPeer.waitFor((m) => m.type === 'transfer_offer' && m.offerId === disconnectOffer.offerId);

      await recipientPeer.close();
      const disconnectResolved = await senderPeer.waitFor(
        (m) => m.type === 'transfer_offer_resolved' && m.offerId === disconnectOffer.offerId
      );
      assert.equal(disconnectResolved.status, 'cancelled');
      assert.equal(disconnectResolved.reason, 'recipient_disconnected');
    } finally {
      await senderPeer.close();
      await recipientPeer.close();
    }
  });

  it('expires unanswered transfer offers automatically after configurable timeout', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-expiry-test-'));
    const uploadsDir = path.join(tmpDir, 'uploads');
    const chunksDir = path.join(tmpDir, 'chunks');
    fs.mkdirSync(uploadsDir, { recursive: true });
    fs.mkdirSync(chunksDir, { recursive: true });

    const events = [];
    const miniStore = new StateStore({ appDataDir: path.join(tmpDir, 'data') });
    const miniApp = express();
    miniApp.use(express.json());
    const dummyUpload = multer({ dest: uploadsDir });
    miniApp.use(
      '/api',
      createFilesRouter({
        UPLOADS_DIR: uploadsDir,
        CHUNKS_TEMP_DIR: chunksDir,
        upload: dummyUpload,
        chunkUpload: dummyUpload,
        broadcastFilesUploaded: () => {},
        broadcast: (msg) => events.push(msg),
        isMac: false,
        isWindows: false,
        stateStore: miniStore,
        getConnectedPeerIds: (excludeId) => ['dev_a', 'dev_b'].filter((id) => id !== excludeId),
        offerTimeoutMs: 120,
      })
    );

    const miniServer = http.createServer(miniApp);
    await new Promise((resolve) => miniServer.listen(0, '127.0.0.1', resolve));
    const port = miniServer.address().port;

    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/transfers/offer`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-device-id': 'dev_a',
        },
        body: JSON.stringify({
          senderId: 'dev_a',
          senderName: 'Device A',
          files: [{ index: 0, name: 'slow.bin', relativePath: 'slow.bin', size: 100 }],
        }),
      });
      assert.equal(res.status, 201);
      const data = await res.json();
      assert.equal(data.status, 'pending');

      await new Promise((resolve) => setTimeout(resolve, 250));

      const expiredEvt = events.find(
        (e) => e.type === 'transfer_offer_resolved' && e.offerId === data.offerId
      );
      assert.ok(expiredEvt, 'Expected transfer_offer_resolved event on timeout');
      assert.equal(expiredEvt.status, 'expired');
      assert.equal(expiredEvt.reason, 'timeout');
    } finally {
      await new Promise((resolve) => miniServer.close(resolve));
      try { await miniStore.flush(); } catch (_) {}
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
    }
  });

  it('rejects prototype-polluting keys in StateStore trustedDevices and persists safely via Map', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-trusted-proto-'));
    const store = new StateStore({ appDataDir: tmpDir });
    try {
      await store.addTrustedDevice('__proto__', 'dev_attacker');
      await store.addTrustedDevice('constructor', 'dev_attacker');
      await store.addTrustedDevice('prototype', 'dev_attacker');
      await store.addTrustedDevice('dev_valid_owner', '__proto__');
      await store.addTrustedDevice('dev_valid_owner', 'dev_valid_peer');
      await store.flush();

      assert.deepEqual(store.getTrustedDevices('__proto__'), []);
      assert.deepEqual(store.getTrustedDevices('constructor'), []);
      assert.deepEqual(store.getTrustedDevices('prototype'), []);
      assert.deepEqual(store.getTrustedDevices('dev_valid_owner'), ['dev_valid_peer']);
      assert.equal(({}).dev_attacker, undefined);

      const reloaded = new StateStore({ appDataDir: tmpDir });
      assert.deepEqual(reloaded.getTrustedDevices('dev_valid_owner'), ['dev_valid_peer']);
      await reloaded.removeTrustedDevice('dev_valid_owner', 'dev_valid_peer');
      await reloaded.flush();

      const reloadedAfterRemove = new StateStore({ appDataDir: tmpDir });
      assert.deepEqual(reloadedAfterRemove.getTrustedDevices('dev_valid_owner'), []);
    } finally {
      try { await store.flush(); } catch (_) {}
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
    }
  });
});
