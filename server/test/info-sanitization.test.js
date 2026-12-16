const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createInfoRouter } = require('../routes/info');

const TEST_ROOT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-info-test-'));
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

after(async () => {
  try { await stateStore?.writeQueue; } catch (_) {}
  try { fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true }); } catch (_) {}
});

const { app: serverApp, stateStore } = require('../index');

function createMockInfoApp(overrides = {}) {
  const testApp = express();
  const state = {
    officeSecurity: { enabled: false },
    roomSettings: {
      roomName: 'AirBridge Room',
      maxParticipants: 0,
      allowUploads: true,
      allowChat: true,
      allowClipboard: true,
    },
    pendingApprovalRequests: [],
    approvedDevices: [],
  };

  if (overrides.remoteAddress) {
    testApp.use((req, _res, next) => {
      Object.defineProperty(req, 'socket', {
        value: { remoteAddress: overrides.remoteAddress },
        configurable: true,
      });
      next();
    });
  }

  testApp.use('/api', createInfoRouter({
    getNetworkIps: () => ({ primaryIp: '192.168.1.10', allIps: [] }),
    PORT: 5050,
    getHttpsPort: () => null,
    getSanitizedHostname: () => 'Test-Host',
    isWindows: Boolean(overrides.isWindows),
    isMac: Boolean(overrides.isMac),
    isLinux: Boolean(overrides.isLinux),
    getSanitizedDownloadsDir: () => overrides.sanitizedDir || '~/Downloads/AirBridge',
    getUniqueDevices: () => [],
    stateStore: { getState: () => state },
    getHostBattery: async () => null,
  }));

  return testApp;
}

async function fetchInfo(testApp) {
  const srv = http.createServer(testApp);
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/info`);
    assert.equal(res.status, 200);
    return await res.json();
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
}

describe('Host Metadata Sanitization (/api/info)', () => {
  it('returns clean OS names without raw kernel strings on Linux and macOS', async () => {
    const linuxData = await fetchInfo(createMockInfoApp({ isLinux: true }));
    assert.equal(linuxData.os, 'Linux');
    assert.equal(linuxData.isLinux, true);
    assert.ok(!linuxData.os.includes(os.release()), 'Linux os field must not leak os.release()');

    const macData = await fetchInfo(createMockInfoApp({ isMac: true }));
    assert.equal(macData.os, 'macOS');
    assert.equal(macData.isMac, true);
    assert.ok(!macData.os.includes(os.release()), 'macOS os field must not leak os.release()');

    const winData = await fetchInfo(createMockInfoApp({ isWindows: true }));
    assert.match(winData.os, /^Windows (10|11)$/);
  });

  it('hides server downloadsDir from non-host peers while preserving the property name', async () => {
    const peerData = await fetchInfo(createMockInfoApp({
      isLinux: true,
      remoteAddress: '192.168.1.42',
      sanitizedDir: '~/Downloads/AirBridge',
    }));
    assert.equal(peerData.isHost, false);
    assert.equal(peerData.downloadsDir, 'Shared Folder');
    assert.ok(!peerData.downloadsDir.includes('/'));
    assert.ok(!peerData.downloadsDir.includes('~'));

    const hostData = await fetchInfo(createMockInfoApp({
      isLinux: true,
      sanitizedDir: '~/Downloads/AirBridge',
    }));
    assert.equal(hostData.isHost, true);
    assert.equal(hostData.downloadsDir, '~/Downloads/AirBridge');
  });

  it('never leaks raw system directories outside homedir in host /api/info', async () => {
    const data = await fetchInfo(serverApp);
    assert.equal(data.isHost, true);
    assert.equal(typeof data.downloadsDir, 'string');
    assert.equal(data.downloadsDir, 'uploads');
    assert.ok(!data.downloadsDir.includes(os.tmpdir()), 'downloadsDir must not leak tmpdir path');
    assert.ok(!data.downloadsDir.startsWith('/'), 'non-home downloadsDir must not be an absolute path');
    if (process.platform === 'linux') {
      assert.equal(data.os, 'Linux');
    }
  });
});
