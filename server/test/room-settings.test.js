const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { WebSocket } = require('ws');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-room-test-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');
after(async () => {
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

const { server, stateStore, BOOT_HOST_SECRET } = require('../index');

describe('Customizable Room Settings & Member Limit Enforcement', () => {
  it('enforces host-only /api/office/room-settings and WebSocket maxParticipants cap', async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    const state = stateStore.getState();
    const prevSettings = { ...state.roomSettings };
    const prevSec = state.officeSecurity.enabled;

    let ws1 = null;
    let ws2 = null;
    let ws3 = null;

    try {
      state.officeSecurity.enabled = false;

      // 1. Non-host peer cannot change room settings
      const peerSettingsRes = await fetch(
        `${baseUrl}/api/office/room-settings`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-simulated-peer': 'true',
          },
          body: JSON.stringify({ roomName: 'Hacked Room', maxParticipants: 1 }),
        },
      );
      assert.equal(peerSettingsRes.status, 403);

      // 2. Host customizes room name, limit = 1, and permissions
      const hostRes = await fetch(`${baseUrl}/api/office/room-settings`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({
          roomName: 'Design Studio',
          maxParticipants: 1,
          allowUploads: true,
          allowChat: true,
          allowClipboard: true,
        }),
      });
      assert.equal(hostRes.status, 200);
      const hostData = await hostRes.json();
      assert.equal(hostData.roomSettings.roomName, 'Design Studio');
      assert.equal(hostData.roomSettings.maxParticipants, 1);

      // 3. First device joins successfully
      ws1 = await new Promise((resolve, reject) => {
        const sock = new WebSocket(
          `ws://127.0.0.1:${port}/ws?id=dev_room_p1&name=Peer1`,
          {
            headers: { 'x-airbridge-simulated-peer': 'true' },
          },
        );
        sock.on('message', (raw) => {
          const msg = JSON.parse(raw.toString());
          if (msg.type === 'init') resolve(sock);
        });
        sock.on('error', reject);
      });

      // 4. Second device is rejected with room_full and close code 4003
      const rejected = await new Promise((resolve) => {
        let gotRoomFullMsg = false;
        ws2 = new WebSocket(
          `ws://127.0.0.1:${port}/ws?id=dev_room_p2&name=Peer2`,
          {
            headers: { 'x-airbridge-simulated-peer': 'true' },
          },
        );
        ws2.on('message', (raw) => {
          const msg = JSON.parse(raw.toString());
          if (msg.type === 'room_full') {
            gotRoomFullMsg = true;
            assert.equal(msg.maxParticipants, 1);
          }
        });
        ws2.on('close', (code) => {
          resolve({ gotRoomFullMsg, code });
        });
      });
      assert.equal(rejected.gotRoomFullMsg, true);
      assert.equal(rejected.code, 4003);

      // 5. Host raises limit to 2; second device can now join
      const raiseRes = await fetch(`${baseUrl}/api/office/room-settings`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ maxParticipants: 2 }),
      });
      assert.equal(raiseRes.status, 200);

      ws3 = await new Promise((resolve, reject) => {
        const sock = new WebSocket(
          `ws://127.0.0.1:${port}/ws?id=dev_room_p2&name=Peer2`,
          {
            headers: { 'x-airbridge-simulated-peer': 'true' },
          },
        );
        sock.on('message', (raw) => {
          const msg = JSON.parse(raw.toString());
          if (msg.type === 'init') resolve(sock);
        });
        sock.on('error', reject);
      });
      assert.ok(ws3);
    } finally {
      try {
        ws1?.close();
      } catch {}
      try {
        ws2?.close();
      } catch {}
      try {
        ws3?.close();
      } catch {}
      state.officeSecurity.enabled = prevSec;
      state.roomSettings = {
        roomName: prevSettings.roomName || 'AirBridge Room',
        maxParticipants: prevSettings.maxParticipants || 0,
        allowUploads: prevSettings.allowUploads !== false,
        allowChat: prevSettings.allowChat !== false,
        allowClipboard: prevSettings.allowClipboard !== false,
        hostClipboardPaused: Boolean(prevSettings.hostClipboardPaused),
        allowPasswordClips: Boolean(prevSettings.allowPasswordClips),
      };
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('supports PATCH /api/room/settings for hostClipboardPaused & allowPasswordClips and persists across reload', async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const state = stateStore.getState();
    const prevSettings = { ...state.roomSettings };

    try {
      // Non-host caller is rejected with 403
      const peerRes = await fetch(`${baseUrl}/api/room/settings`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': 'true',
        },
        body: JSON.stringify({ hostClipboardPaused: true }),
      });
      assert.equal(peerRes.status, 403);

      // Host updates hostClipboardPaused and allowPasswordClips
      const hostRes = await fetch(`${baseUrl}/api/room/settings`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({
          hostClipboardPaused: true,
          allowPasswordClips: true,
        }),
      });
      assert.equal(hostRes.status, 200);
      const data = await hostRes.json();
      assert.equal(data.roomSettings.hostClipboardPaused, true);
      assert.equal(data.roomSettings.allowPasswordClips, true);

      // Persisted state survives a fresh StateStore reload
      await stateStore.writeQueue;
      const { StateStore } = require('../lib/stateStore');
      const reloaded = new StateStore(process.env.AIRBRIDGE_DATA_DIR);
      assert.equal(reloaded.getState().roomSettings.hostClipboardPaused, true);
      assert.equal(reloaded.getState().roomSettings.allowPasswordClips, true);
    } finally {
      state.roomSettings = { ...prevSettings };
      await stateStore.save();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
