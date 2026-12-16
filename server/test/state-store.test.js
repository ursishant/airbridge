const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { StateStore } = require('../lib/stateStore');

describe('State Persistence & Atomic Concurrency', () => {
  it('serializes concurrent state writes without corruption', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-state-test-'));
    const store = new StateStore({ appDataDir: tempDir });

    const concurrentPromises = [];
    for (let i = 0; i < 25; i++) {
      store.getState().chatHistory.push({
        id: `msg_${i}`,
        text: `Message ${i}`,
        timestamp: Date.now() + i,
      });
      concurrentPromises.push(store.save());
    }

    await Promise.all(concurrentPromises);

    const savedRaw = fs.readFileSync(store.stateFilePath, 'utf8');
    const parsed = JSON.parse(savedRaw);
    assert.equal(parsed.chatHistory.length, 25);
    assert.equal(parsed.chatHistory[24].id, 'msg_24');

    // Clean up
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('migrates legacy state file from uploads directory', async () => {
    const tempAppData = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-appdata-'));
    const tempUploads = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-uploads-'));

    // Create legacy file
    const legacyState = {
      chatHistory: [{ id: 'legacy_1', text: 'Hello from past' }],
      clipboardHistory: [],
      knownDevices: [],
      officeSecurity: { enabled: true, pin: '7788' },
    };
    fs.writeFileSync(path.join(tempUploads, '.airbridge_state.json'), JSON.stringify(legacyState), 'utf8');

    // Init store with legacyUploadsDir
    const store = new StateStore({
      appDataDir: tempAppData,
      legacyUploadsDir: tempUploads,
    });

    const state = store.getState();
    assert.equal(state.officeSecurity.enabled, true);
    assert.equal(state.officeSecurity.pin, '7788');
    assert.equal(state.chatHistory[0].text, 'Hello from past');

    // Legacy file should be migrated
    assert.equal(fs.existsSync(path.join(tempUploads, '.airbridge_state.json')), false);
    assert.equal(fs.existsSync(store.stateFilePath), true);

    fs.rmSync(tempAppData, { recursive: true, force: true });
    fs.rmSync(tempUploads, { recursive: true, force: true });
  });

  it('coalesces 25 concurrent saves into at most 2 writeFile calls while preserving final state', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-coalesce-test-'));
    const store = new StateStore({ appDataDir: tempDir });
    const origWriteFile = fs.promises.writeFile;
    let writeFileCalls = 0;

    fs.promises.writeFile = async function (...args) {
      writeFileCalls++;
      return origWriteFile.apply(this, args);
    };

    try {
      const concurrentPromises = [];
      for (let i = 0; i < 25; i++) {
        store.getState().chatHistory.push({
          id: `msg_${i}`,
          text: `Coalesced message ${i}`,
          timestamp: Date.now() + i,
        });
        concurrentPromises.push(store.save());
      }

      await Promise.all(concurrentPromises);

      assert.ok(writeFileCalls <= 2, `Expected at most 2 writeFile calls, got ${writeFileCalls}`);
      const savedRaw = fs.readFileSync(store.stateFilePath, 'utf8');
      assert.equal(savedRaw.includes('\n  '), false, 'State JSON should be compact without pretty indentation');
      const parsed = JSON.parse(savedRaw);
      assert.equal(parsed.chatHistory.length, 25);
      assert.equal(parsed.chatHistory[24].id, 'msg_24');
    } finally {
      fs.promises.writeFile = origWriteFile;
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('recovers from ENOENT if appDataDir is removed after initialization', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-enoent-test-'));
    const store = new StateStore({ appDataDir: tempDir });

    // Remove the directory after init() cached dirReady = true
    fs.rmSync(tempDir, { recursive: true, force: true });
    assert.equal(fs.existsSync(tempDir), false);

    store.getState().chatHistory.push({
      id: 'msg_after_rmdir',
      text: 'Recovered after directory deletion',
      timestamp: Date.now(),
    });

    await store.save();

    assert.equal(fs.existsSync(tempDir), true);
    assert.equal(fs.existsSync(store.stateFilePath), true);
    const parsed = JSON.parse(fs.readFileSync(store.stateFilePath, 'utf8'));
    assert.equal(parsed.chatHistory.length, 1);
    assert.equal(parsed.chatHistory[0].id, 'msg_after_rmdir');

    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('ensures callers arriving during a follow-up flush wait for a subsequent flush', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-wave-test-'));
    const store = new StateStore({ appDataDir: tempDir });
    const origWriteFile = fs.promises.writeFile;

    let writeCallIndex = 0;
    const gates = [];
    const started = [];

    fs.promises.writeFile = async function (...args) {
      const idx = writeCallIndex++;
      if (started[idx]) started[idx]();
      if (gates[idx]) {
        await gates[idx];
      }
      return origWriteFile.apply(this, args);
    };

    const makeGate = () => {
      let release;
      const promise = new Promise((resolve) => { release = resolve; });
      return { promise, release };
    };

    const gate0 = makeGate();
    const gate1 = makeGate();
    gates[0] = gate0.promise;
    gates[1] = gate1.promise;

    let flush1StartedResolve;
    const flush1Started = new Promise((resolve) => { flush1StartedResolve = resolve; });
    started[1] = flush1StartedResolve;

    try {
      // Wave 1: starts flush #0 immediately
      store.getState().chatHistory.push({ id: 'wave_1', text: 'w1' });
      const p1 = store.save();

      // Wave 2: arrives while flush #0 is active -> shares pendingSavePromise for flush #1
      store.getState().chatHistory.push({ id: 'wave_2', text: 'w2' });
      const p2 = store.save();

      // Release flush #0 so flush #1 begins
      gate0.release();
      await p1;
      await flush1Started;

      // Wave 3: arrives while flush #1 is active -> must NOT resolve with flush #1
      store.getState().chatHistory.push({ id: 'wave_3', text: 'w3' });
      let p3Resolved = false;
      const p3 = store.save().then(() => { p3Resolved = true; });

      // Release flush #1: p2 resolves, flush #2 runs for wave_3
      gate1.release();
      await p2;
      await p3;

      assert.equal(p3Resolved, true);
      assert.equal(writeCallIndex, 3);
      const parsed = JSON.parse(fs.readFileSync(store.stateFilePath, 'utf8'));
      assert.deepEqual(parsed.chatHistory.map((m) => m.id), ['wave_1', 'wave_2', 'wave_3']);
    } finally {
      gate0.release();
      gate1.release();
      fs.promises.writeFile = origWriteFile;
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
