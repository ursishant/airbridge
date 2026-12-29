const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');
const WebSocket = require('ws');
const { StateStore } = require('../lib/stateStore');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-host-clip-sync-test-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const { server, stateStore } = require('../index');
const { BOOT_HOST_SECRET } = require('../middleware/auth');
const { createClipboardRouter } = require('../routes/clipboard');

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8cf000000040001f61738550000000049454e44ae426082',
  'hex',
);

after(async () => {
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

describe('Host clipboard sync policy API (Node)', () => {
  it('exposes hostClipboardSync in /api/info and enforces host auth on GET/PATCH /api/clipboard/host-sync', async () => {
    await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // /api/info reports default hostClipboardSync policy
      const infoRes = await fetch(`${baseUrl}/api/info`);
      assert.equal(infoRes.status, 200);
      const info = await infoRes.json();
      assert.deepEqual(info.hostClipboardSync, {
        paused: false,
        excludePasswords: true,
      });

      // Non-host peer receives 403 on GET and PATCH
      const peerGet = await fetch(`${baseUrl}/api/clipboard/host-sync`, {
        headers: { 'x-airbridge-simulated-peer': '1' },
      });
      assert.equal(peerGet.status, 403);

      const peerPatch = await fetch(`${baseUrl}/api/clipboard/host-sync`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': '1',
        },
        body: JSON.stringify({ paused: true }),
      });
      assert.equal(peerPatch.status, 403);

      // Missing host token also receives 403
      const noTokenPatch = await fetch(`${baseUrl}/api/clipboard/host-sync`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paused: true }),
      });
      assert.equal(noTokenPatch.status, 403);

      // Host with valid token can GET and PATCH
      const hostGet = await fetch(`${baseUrl}/api/clipboard/host-sync`, {
        headers: { 'x-airbridge-host-token': BOOT_HOST_SECRET },
      });
      assert.equal(hostGet.status, 200);
      const hostGetData = await hostGet.json();
      assert.equal(hostGetData.paused, false);
      assert.equal(hostGetData.excludePasswords, true);

      // Invalid payload type returns 400
      const badPatch = await fetch(`${baseUrl}/api/clipboard/host-sync`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ paused: 'yes' }),
      });
      assert.equal(badPatch.status, 400);

      // Pause host clipboard sync
      const pauseRes = await fetch(`${baseUrl}/api/clipboard/host-sync`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ paused: true }),
      });
      assert.equal(pauseRes.status, 200);
      const pauseData = await pauseRes.json();
      assert.equal(pauseData.success, true);
      assert.equal(pauseData.paused, true);
      assert.equal(pauseData.excludePasswords, true);

      // /api/info reflects paused state
      const pausedInfoRes = await fetch(`${baseUrl}/api/info`);
      const pausedInfo = await pausedInfoRes.json();
      assert.deepEqual(pausedInfo.hostClipboardSync, {
        paused: true,
        excludePasswords: true,
      });

      // Resume host clipboard sync
      const resumeRes = await fetch(`${baseUrl}/api/clipboard/host-sync`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ paused: false }),
      });
      assert.equal(resumeRes.status, 200);
      const resumeData = await resumeRes.json();
      assert.equal(resumeData.paused, false);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('skips host OS clipboard write-back for incoming peer text and images while paused', async () => {
    const policy = { paused: true, excludePasswords: true };
    const writtenTexts = [];
    const writtenImages = [];
    const recordedItems = [];
    const broadcasts = [];

    const app = express();
    app.use(express.json());
    app.use(
      '/api/clipboard',
      createClipboardRouter({
        stateStore: {
          getState: () => ({
            roomSettings: { allowClipboard: true },
            clipboardHistory: recordedItems,
          }),
          recordClipboardItem: async (item) => {
            recordedItems.unshift(item);
          },
        },
        broadcast: (msg) => broadcasts.push(msg),
        getDefaultSenderName: () => 'TestHost',
        writeOsClipboard: (text) => {
          writtenTexts.push(text);
        },
        writeOsClipboardImage: (filePath, mimeType) => {
          writtenImages.push({ filePath, mimeType });
        },
        clipboardImageStore: {
          saveImage: async () => ({
            id: 'img_1',
            imageId: 'img_1',
            imageUrl: '/api/clipboard/image/img_1',
            mimeType: 'image/png',
            size: TINY_PNG.length,
            filename: 'peer.png',
            sha256: 'abc123',
            filePath: '/tmp/peer.png',
            timestamp: Date.now(),
          }),
          pruneToItems: async () => {},
        },
        getHostClipboardSyncPolicy: () => ({ ...policy }),
        updateHostClipboardSyncPolicy: async (patch) => {
          Object.assign(policy, patch);
          return { ...policy };
        },
      }),
    );

    const testServer = http.createServer(app);
    await new Promise((resolve) => testServer.listen(0, '127.0.0.1', resolve));
    const port = testServer.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // Peer sends text while host sync is paused -> updates history, NO OS write-back
      const textRes = await fetch(`${baseUrl}/api/clipboard`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': '1',
        },
        body: JSON.stringify({ text: 'from peer while paused', from: 'Phone' }),
      });
      assert.equal(textRes.status, 201);
      assert.equal(recordedItems.length, 1);
      assert.equal(writtenTexts.length, 0);

      // Peer sends image while host sync is paused -> updates history, NO OS write-back
      const imgRes = await fetch(`${baseUrl}/api/clipboard/image`, {
        method: 'POST',
        headers: {
          'Content-Type': 'image/png',
          'x-airbridge-simulated-peer': '1',
        },
        body: TINY_PNG,
      });
      assert.equal(imgRes.status, 201);
      assert.equal(recordedItems.length, 2);
      assert.equal(writtenImages.length, 0);

      // Resume host sync -> subsequent peer writes DO write to host OS clipboard
      const resumeRes = await fetch(`${baseUrl}/api/clipboard/host-sync`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ paused: false }),
      });
      assert.equal(resumeRes.status, 200);

      const textRes2 = await fetch(`${baseUrl}/api/clipboard`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': '1',
        },
        body: JSON.stringify({ text: 'from peer after resume', from: 'Phone' }),
      });
      assert.equal(textRes2.status, 201);
      assert.deepEqual(writtenTexts, ['from peer after resume']);

      const imgRes2 = await fetch(`${baseUrl}/api/clipboard/image`, {
        method: 'POST',
        headers: {
          'Content-Type': 'image/png',
          'x-airbridge-simulated-peer': '1',
        },
        body: TINY_PNG,
      });
      assert.equal(imgRes2.status, 201);
      assert.equal(writtenImages.length, 1);
    } finally {
      await new Promise((resolve) => testServer.close(resolve));
    }
  });

  it('persists hostClipboardSync to disk and broadcasts host_clipboard_sync_updated strictly to host WebSocket clients', async () => {
    await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const wsBase = `ws://127.0.0.1:${port}/ws`;

    const waitForWsMessage = (ws, predicate, timeoutMs = 5000) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          ws.off('message', onMsg);
          reject(new Error('Timed out waiting for WebSocket message'));
        }, timeoutMs);
        const onMsg = (raw) => {
          try {
            const parsed = JSON.parse(raw.toString());
            if (predicate(parsed)) {
              clearTimeout(timer);
              ws.off('message', onMsg);
              resolve(parsed);
            }
          } catch {}
        };
        ws.on('message', onMsg);
      });

    let hostWs;
    let peerWs;
    const peerMessages = [];
    try {
      hostWs = new WebSocket(`${wsBase}?id=host-ws-sync`);
      const hostInit = waitForWsMessage(hostWs, (m) => m.type === 'init');
      await new Promise((resolve, reject) => {
        hostWs.once('open', resolve);
        hostWs.once('error', reject);
      });
      await hostInit;

      peerWs = new WebSocket(`${wsBase}?id=peer-ws-sync`, {
        headers: { 'x-airbridge-simulated-peer': '1' },
      });
      peerWs.on('message', (raw) => {
        try {
          peerMessages.push(JSON.parse(raw.toString()));
        } catch {}
      });
      const peerInit = waitForWsMessage(peerWs, (m) => m.type === 'init');
      await new Promise((resolve, reject) => {
        peerWs.once('open', resolve);
        peerWs.once('error', reject);
      });
      await peerInit;

      const hostUpdatePromise = waitForWsMessage(
        hostWs,
        (m) => m.type === 'host_clipboard_sync_updated',
      );
      const patchRes = await fetch(`${baseUrl}/api/clipboard/host-sync`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ paused: true, excludePasswords: false }),
      });
      assert.equal(patchRes.status, 200);

      const hostUpdate = await hostUpdatePromise;
      assert.deepEqual(hostUpdate.hostClipboardSync, {
        paused: true,
        excludePasswords: false,
      });

      // Verify sentinel clipboard event arrives at peer without any host_clipboard_sync_updated event
      const peerSentinel = waitForWsMessage(
        peerWs,
        (m) => m.type === 'clipboard_sync',
      );
      const clipRes = await fetch(`${baseUrl}/api/clipboard`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'node-sentinel-check', from: 'Host' }),
      });
      assert.equal(clipRes.status, 201);
      await peerSentinel;

      assert.equal(
        peerMessages.some((m) => m.type === 'host_clipboard_sync_updated'),
        false,
        'Guest peer WebSocket must never receive host_clipboard_sync_updated',
      );

      // Verify policy persisted on disk by loading a fresh StateStore instance
      await stateStore.writeQueue;
      const reloaded = new StateStore({
        appDataDir: process.env.AIRBRIDGE_DATA_DIR,
      });
      assert.deepEqual(reloaded.getState().hostClipboardSync, {
        paused: true,
        excludePasswords: false,
      });
    } finally {
      try {
        hostWs?.close();
      } catch {}
      try {
        peerWs?.close();
      } catch {}
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
