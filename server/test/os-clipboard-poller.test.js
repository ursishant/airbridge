const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createOsClipboardPoller } = require('../lib/osClipboardPoller');

function createFakeTimers() {
  let now = 0;
  let nextId = 1;
  const tasks = new Map();
  const clearedIds = [];
  let unrefCount = 0;

  function setTimeoutFn(fn, delay) {
    const id = nextId++;
    const handle = {
      id,
      unref() {
        unrefCount++;
      },
    };
    tasks.set(id, { id, runAt: now + delay, fn, delay });
    return handle;
  }

  function clearTimeoutFn(handle) {
    if (handle && tasks.has(handle.id)) {
      tasks.delete(handle.id);
      clearedIds.push(handle.id);
    }
  }

  async function flushMicrotasks(turns = 10) {
    for (let i = 0; i < turns; i++) {
      await Promise.resolve();
    }
  }

  async function advanceBy(ms) {
    const target = now + ms;
    while (true) {
      let nextTask = null;
      for (const task of tasks.values()) {
        if (task.runAt <= target && (!nextTask || task.runAt < nextTask.runAt)) {
          nextTask = task;
        }
      }
      if (!nextTask) break;
      now = nextTask.runAt;
      tasks.delete(nextTask.id);
      nextTask.fn();
      await flushMicrotasks();
    }
    now = target;
    await flushMicrotasks();
  }

  return {
    setTimeoutFn,
    clearTimeoutFn,
    advanceBy,
    flushMicrotasks,
    getNow: () => now,
    getPendingCount: () => tasks.size,
    getClearedIds: () => clearedIds,
    getUnrefCount: () => unrefCount,
  };
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('OS Clipboard Poller', () => {
  it('serializes slow 1200ms reads over 4600ms with 2 spawns and 0 overlaps', async () => {
    const timers = createFakeTimers();
    let inFlight = 0;
    let maxConcurrent = 0;
    let spawns = 0;
    let overlaps = 0;
    const recorded = [];
    const broadcasts = [];

    const poller = createOsClipboardPoller({
      readOsClipboard: () => new Promise((resolve) => {
        spawns++;
        inFlight++;
        if (inFlight > 1) overlaps++;
        if (inFlight > maxConcurrent) maxConcurrent = inFlight;
        timers.setTimeoutFn(() => {
          inFlight--;
          resolve(`clip-${spawns}`);
        }, 1200);
      }),
      stateStore: {
        getState: () => ({ roomSettings: { allowClipboard: true } }),
        recordClipboardItem: async (item) => {
          recorded.push(item);
        },
      },
      connectedClients: new Set(['client-1']),
      broadcast: (msg) => broadcasts.push(msg),
      getHostName: () => 'TestHost',
      pollIntervalMs: 900,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      seedOnStart: false,
    });

    await poller.start();
    // Run for 4600 ms:
    // t=900: spawn 1 (900..2100), schedules next for 3000
    // t=3000: spawn 2 (3000..4200), schedules next for 5100
    // t=4600: stop
    await timers.advanceBy(4600);
    poller.stop();

    assert.equal(spawns, 2);
    assert.equal(overlaps, 0);
    assert.equal(maxConcurrent, 1);
    assert.equal(recorded.length, 2);
    assert.equal(broadcasts.length, 2);
    assert.equal(timers.getPendingCount(), 0);
  });

  it('waits for startup seed to settle before scheduling the first 900ms poll and calls unref()', async () => {
    const timers = createFakeTimers();
    const seedDeferred = createDeferred();
    let readCalls = 0;
    let lastSyncedOsClip = '';
    const broadcasts = [];

    const poller = createOsClipboardPoller({
      readOsClipboard: () => {
        readCalls++;
        if (readCalls === 1) return seedDeferred.promise;
        return Promise.resolve('initial-host-clip');
      },
      stateStore: {
        getState: () => ({ roomSettings: { allowClipboard: true } }),
        recordClipboardItem: async () => {},
      },
      connectedClients: new Set(['client-1']),
      broadcast: (msg) => broadcasts.push(msg),
      getLastSyncedOsClip: () => lastSyncedOsClip,
      setLastSyncedOsClip: (t) => { lastSyncedOsClip = t; },
      pollIntervalMs: 900,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
    });

    const startPromise = poller.start();
    await timers.flushMicrotasks();

    // Seed is still in flight: no timer should be scheduled yet
    assert.equal(readCalls, 1);
    assert.equal(timers.getPendingCount(), 0);

    // Advance 2000ms while seed is still pending: still no overlapping poll
    await timers.advanceBy(2000);
    assert.equal(readCalls, 1);
    assert.equal(timers.getPendingCount(), 0);

    // Resolve seed
    seedDeferred.resolve('initial-host-clip');
    await startPromise;

    assert.equal(lastSyncedOsClip, 'initial-host-clip');
    assert.equal(timers.getPendingCount(), 1);
    assert.ok(timers.getUnrefCount() >= 1);

    // First poll fires 900ms after seed settled, reads same text, does not broadcast
    await timers.advanceBy(900);
    assert.equal(readCalls, 2);
    assert.equal(broadcasts.length, 0);

    poller.stop();
    assert.equal(timers.getPendingCount(), 0);
  });

  it('produces 0 spawns over 4600ms when allowClipboard is false', async () => {
    const timers = createFakeTimers();
    let spawns = 0;

    const poller = createOsClipboardPoller({
      readOsClipboard: async () => {
        spawns++;
        return 'secret';
      },
      stateStore: {
        getState: () => ({ roomSettings: { allowClipboard: false } }),
        recordClipboardItem: async () => {},
      },
      connectedClients: new Set(['client-1']),
      broadcast: () => {},
      pollIntervalMs: 900,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
    });

    await poller.start();
    await timers.advanceBy(4600);
    poller.stop();

    assert.equal(spawns, 0);
    assert.equal(timers.getPendingCount(), 0);
  });

  it('skips spawning when connectedClients.size is 0 and resumes when a client connects', async () => {
    const timers = createFakeTimers();
    const clients = new Set();
    let spawns = 0;
    const broadcasts = [];

    const poller = createOsClipboardPoller({
      readOsClipboard: async () => {
        spawns++;
        return 'hello-client';
      },
      stateStore: {
        getState: () => ({ roomSettings: { allowClipboard: true } }),
        recordClipboardItem: async () => {},
      },
      connectedClients: clients,
      broadcast: (msg) => broadcasts.push(msg),
      pollIntervalMs: 900,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      seedOnStart: false,
    });

    await poller.start();
    await timers.advanceBy(3600);
    assert.equal(spawns, 0);
    assert.equal(broadcasts.length, 0);

    clients.add('client-1');
    await timers.advanceBy(900);
    assert.equal(spawns, 1);
    assert.equal(broadcasts.length, 1);
    assert.equal(broadcasts[0].payload.text, 'hello-client');

    poller.stop();
  });

  it('skips updating lastSyncedOsClip, recording, and broadcasting if allowClipboard is disabled mid-read', async () => {
    const timers = createFakeTimers();
    let allowClipboard = true;
    let lastSyncedOsClip = 'old';
    const readDeferred = createDeferred();
    const recorded = [];
    const broadcasts = [];

    const poller = createOsClipboardPoller({
      readOsClipboard: () => readDeferred.promise,
      stateStore: {
        getState: () => ({ roomSettings: { allowClipboard } }),
        recordClipboardItem: async (item) => recorded.push(item),
      },
      connectedClients: new Set(['client-1']),
      broadcast: (msg) => broadcasts.push(msg),
      getLastSyncedOsClip: () => lastSyncedOsClip,
      setLastSyncedOsClip: (t) => { lastSyncedOsClip = t; },
      pollIntervalMs: 900,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      seedOnStart: false,
    });

    await poller.start();
    await timers.advanceBy(900);

    // Disable clipboard sync while readOsClipboard() is still pending
    allowClipboard = false;
    readDeferred.resolve('sensitive-clipboard-text');
    await timers.flushMicrotasks();

    assert.equal(lastSyncedOsClip, 'old');
    assert.equal(recorded.length, 0);
    assert.equal(broadcasts.length, 0);
    // Poller remains active and schedules next check
    assert.equal(timers.getPendingCount(), 1);

    poller.stop();
  });

  it('prevents updates, broadcasts, and timer rescheduling when stopped mid-read', async () => {
    const timers = createFakeTimers();
    let lastSyncedOsClip = 'old';
    const readDeferred = createDeferred();
    const recorded = [];
    const broadcasts = [];

    const poller = createOsClipboardPoller({
      readOsClipboard: () => readDeferred.promise,
      stateStore: {
        getState: () => ({ roomSettings: { allowClipboard: true } }),
        recordClipboardItem: async (item) => recorded.push(item),
      },
      connectedClients: new Set(['client-1']),
      broadcast: (msg) => broadcasts.push(msg),
      getLastSyncedOsClip: () => lastSyncedOsClip,
      setLastSyncedOsClip: (t) => { lastSyncedOsClip = t; },
      pollIntervalMs: 900,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      seedOnStart: false,
    });

    await poller.start();
    await timers.advanceBy(900);

    poller.stop();
    readDeferred.resolve('after-shutdown');
    await timers.flushMicrotasks();

    assert.equal(lastSyncedOsClip, 'old');
    assert.equal(recorded.length, 0);
    assert.equal(broadcasts.length, 0);
    assert.equal(timers.getPendingCount(), 0);
  });

  it('prevents broadcast and timer rescheduling when stopped while recordClipboardItem is pending', async () => {
    const timers = createFakeTimers();
    const recordDeferred = createDeferred();
    const broadcasts = [];

    const poller = createOsClipboardPoller({
      readOsClipboard: async () => 'https://example.com',
      stateStore: {
        getState: () => ({ roomSettings: { allowClipboard: true } }),
        recordClipboardItem: () => recordDeferred.promise,
      },
      connectedClients: new Set(['client-1']),
      broadcast: (msg) => broadcasts.push(msg),
      pollIntervalMs: 900,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      seedOnStart: false,
    });

    await poller.start();
    await timers.advanceBy(900);

    poller.stop();
    recordDeferred.resolve();
    await timers.flushMicrotasks();

    assert.equal(broadcasts.length, 0);
    assert.equal(timers.getPendingCount(), 0);
  });

  it('clears pending timer on stop() when idle and preserves payload format and echo suppression', async () => {
    const timers = createFakeTimers();
    let lastSyncedOsClip = '';
    let currentOsClip = 'https://airbridge.local/test';
    const recorded = [];
    const broadcasts = [];

    const poller = createOsClipboardPoller({
      readOsClipboard: async () => currentOsClip,
      stateStore: {
        getState: () => ({ roomSettings: { allowClipboard: true } }),
        recordClipboardItem: async (item) => recorded.push(item),
      },
      connectedClients: new Set(['client-1']),
      broadcast: (msg) => broadcasts.push(msg),
      getLastSyncedOsClip: () => lastSyncedOsClip,
      setLastSyncedOsClip: (t) => { lastSyncedOsClip = t; },
      getHostName: () => 'MacBookPro',
      pollIntervalMs: 900,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      seedOnStart: false,
    });

    await poller.start();
    await timers.advanceBy(900);

    assert.equal(recorded.length, 1);
    assert.equal(broadcasts.length, 1);
    assert.equal(broadcasts[0].type, 'clipboard_sync');
    assert.equal(broadcasts[0].payload.text, 'https://airbridge.local/test');
    assert.equal(broadcasts[0].payload.from, 'MacBookPro');
    assert.equal(broadcasts[0].payload.isUrl, true);
    assert.equal(broadcasts[0].payload.isPhone, false);
    assert.ok(broadcasts[0].payload.id.startsWith('clip_'));
    assert.equal(typeof broadcasts[0].payload.timestamp, 'number');

    // Simulate incoming remote client clipboard_sync updating lastSyncedOsClip
    currentOsClip = '+1 555-123-4567';
    lastSyncedOsClip = '+1 555-123-4567';
    await timers.advanceBy(900);
    assert.equal(broadcasts.length, 1);

    // Stop while idle timer is pending
    assert.equal(timers.getPendingCount(), 1);
    poller.stop();
    assert.equal(timers.getPendingCount(), 0);
    assert.equal(timers.getClearedIds().length, 1);
  });

  it('uses combined pollOsClipboardSnapshot with adaptive idle backoff up to 5000ms (12 spawns/min steady state)', async () => {
    const timers = createFakeTimers();
    const spawnTimes = [];

    const poller = createOsClipboardPoller({
      pollOsClipboardSnapshot: async () => {
        spawnTimes.push(timers.getNow());
        return { text: '', imageSignature: '', imageDescriptor: null };
      },
      readOsClipboard: async () => {
        throw new Error('readOsClipboard should not be called when pollOsClipboardSnapshot is provided');
      },
      getOsClipboardImageSignature: async () => {
        throw new Error('getOsClipboardImageSignature should not be called when pollOsClipboardSnapshot is provided');
      },
      stateStore: {
        getState: () => ({ roomSettings: { allowClipboard: true } }),
        recordClipboardItem: async () => {},
      },
      connectedClients: new Set(['client-1']),
      broadcast: () => {},
      pollIntervalMs: 900,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      seedOnStart: false,
    });

    await poller.start();
    assert.equal(poller.getCurrentPollIntervalMs(), 900);

    // Ramp-up ticks: 900 -> +1800 (2700) -> +3000 (5700) -> +5000 (10700)
    await timers.advanceBy(11000);
    assert.deepEqual(spawnTimes, [900, 2700, 5700, 10700]);
    assert.equal(poller.getCurrentPollIntervalMs(), 5000);

    // Measure 60 seconds of steady-state idle ticks at the 5000ms cap
    const countBeforeSteady = spawnTimes.length;
    await timers.advanceBy(60000);
    const steadyStateSpawns = spawnTimes.length - countBeforeSteady;
    assert.equal(steadyStateSpawns, 12);

    poller.stop();
    assert.equal(timers.getPendingCount(), 0);
  });

  it('resets backoff immediately to 900ms on text change and on resetBackoff()', async () => {
    const timers = createFakeTimers();
    let currentText = 'initial';
    let lastSynced = 'initial';
    const spawnTimes = [];
    const broadcasts = [];

    const poller = createOsClipboardPoller({
      pollOsClipboardSnapshot: async () => {
        spawnTimes.push(timers.getNow());
        return { text: currentText, imageSignature: '', imageDescriptor: null };
      },
      stateStore: {
        getState: () => ({ roomSettings: { allowClipboard: true } }),
        recordClipboardItem: async () => {},
      },
      connectedClients: new Set(['client-1']),
      broadcast: (msg) => broadcasts.push(msg),
      getLastSyncedOsClip: () => lastSynced,
      setLastSyncedOsClip: (t) => { lastSynced = t; },
      pollIntervalMs: 900,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      seedOnStart: false,
    });

    await poller.start();
    // Reach 5000ms idle cap: ticks at 900, 2700, 5700, 10700
    await timers.advanceBy(10700);
    assert.equal(poller.getCurrentPollIntervalMs(), 5000);

    // Next tick is scheduled for 15700. Trigger resetBackoff() at t=11000 (300ms later).
    await timers.advanceBy(300);
    poller.resetBackoff();
    assert.equal(poller.getCurrentPollIntervalMs(), 900);

    // Should poll 900ms after resetBackoff() (at t=11900), NOT wait until 15700
    currentText = 'rapid-copy-1';
    await timers.advanceBy(900);
    assert.equal(spawnTimes[spawnTimes.length - 1], 11900);
    assert.equal(broadcasts.length, 1);
    assert.equal(poller.getCurrentPollIntervalMs(), 900);

    // Subsequent consecutive copy syncs within 900ms (t=12800)
    currentText = 'rapid-copy-2';
    await timers.advanceBy(900);
    assert.equal(spawnTimes[spawnTimes.length - 1], 12800);
    assert.equal(broadcasts.length, 2);
    assert.equal(poller.getCurrentPollIntervalMs(), 900);

    poller.stop();
  });

  it('keeps 900ms interval when resetBackoff() is called while a poll is in flight', async () => {
    const timers = createFakeTimers();
    const readDeferred = createDeferred();

    const poller = createOsClipboardPoller({
      pollOsClipboardSnapshot: () => readDeferred.promise,
      stateStore: {
        getState: () => ({ roomSettings: { allowClipboard: true } }),
        recordClipboardItem: async () => {},
      },
      connectedClients: new Set(['client-1']),
      broadcast: () => {},
      pollIntervalMs: 900,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      seedOnStart: false,
    });

    await poller.start();
    await timers.advanceBy(900);

    // Remote client activity arrives while unchanged poll is in flight
    poller.resetBackoff();
    readDeferred.resolve({ text: '', imageSignature: '', imageDescriptor: null });
    await timers.flushMicrotasks();

    assert.equal(poller.getCurrentPollIntervalMs(), 900);
    poller.stop();
  });

  it('allows disabling adaptive backoff via adaptiveBackoff: false', async () => {
    const timers = createFakeTimers();
    const spawnTimes = [];

    const poller = createOsClipboardPoller({
      pollOsClipboardSnapshot: async () => {
        spawnTimes.push(timers.getNow());
        return { text: '', imageSignature: '', imageDescriptor: null };
      },
      stateStore: {
        getState: () => ({ roomSettings: { allowClipboard: true } }),
        recordClipboardItem: async () => {},
      },
      connectedClients: new Set(['client-1']),
      broadcast: () => {},
      pollIntervalMs: 900,
      adaptiveBackoff: false,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      seedOnStart: false,
    });

    await poller.start();
    await timers.advanceBy(3600);
    assert.deepEqual(spawnTimes, [900, 1800, 2700, 3600]);
    assert.equal(poller.getCurrentPollIntervalMs(), 900);
    poller.stop();
  });

  it('forwards macOS imageDescriptor from snapshot probe into readOsClipboardImage and resets backoff on image sync', async () => {
    const timers = createFakeTimers();
    const descriptor = {
      appleClass: 'PNGf',
      ext: 'png',
      mimeType: 'image/png',
      size: 14230,
      signature: 'PNGf:14230',
    };
    const readArgs = [];
    const broadcasts = [];
    let hasImage = false;

    const poller = createOsClipboardPoller({
      pollOsClipboardSnapshot: async () => (
        hasImage
          ? { text: '', imageSignature: descriptor.signature, imageDescriptor: descriptor }
          : { text: '', imageSignature: '', imageDescriptor: null }
      ),
      readOsClipboardImage: async (opts) => {
        readArgs.push(opts);
        return {
          buffer: Buffer.from([1, 2, 3]),
          mimeType: 'image/png',
          ext: 'png',
          size: 3,
          sha256: 'hash-mac-png',
          signature: descriptor.signature,
        };
      },
      clipboardImageStore: {
        saveImage: async () => ({
          id: 'clipimg_1',
          imageId: 'clipimg_1',
          imageUrl: '/api/clipboard/image/clipimg_1',
          mimeType: 'image/png',
          size: 3,
          filename: 'clipboard.png',
          sha256: 'hash-mac-png',
          timestamp: 1000,
        }),
        pruneToItems: async () => {},
      },
      stateStore: {
        getState: () => ({ roomSettings: { allowClipboard: true }, clipboardHistory: [] }),
        recordClipboardItem: async () => {},
      },
      connectedClients: new Set(['client-1']),
      broadcast: (msg) => broadcasts.push(msg),
      pollIntervalMs: 900,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      seedOnStart: false,
    });

    await poller.start();
    // Back off to 1800ms on first idle tick
    await timers.advanceBy(900);
    assert.equal(poller.getCurrentPollIntervalMs(), 1800);

    // New macOS image appears on next tick
    hasImage = true;
    await timers.advanceBy(1800);
    assert.equal(readArgs.length, 1);
    assert.deepEqual(readArgs[0], { imageDescriptor: descriptor });
    assert.equal(broadcasts.length, 1);
    assert.equal(poller.getCurrentPollIntervalMs(), 900);

    // Next idle tick sees same PNGf signature and does not re-read image
    await timers.advanceBy(900);
    assert.equal(readArgs.length, 1);
    poller.stop();
  });

  it('retains Windows WIN: probe signature instead of overwriting with SHA: hash so next idle tick performs 0 redundant image reads', async () => {
    const timers = createFakeTimers();
    const winSig = 'WIN:1920x1080:b96b3caa-0728-11d3-9d7b-0000f81ef32e';
    let imageReads = 0;
    const broadcasts = [];

    const poller = createOsClipboardPoller({
      pollOsClipboardSnapshot: async () => ({
        text: '',
        imageSignature: winSig,
        imageDescriptor: null,
      }),
      readOsClipboardImage: async () => {
        imageReads++;
        return {
          buffer: Buffer.from([1, 2, 3, 4]),
          mimeType: 'image/png',
          ext: 'png',
          size: 4,
          sha256: 'win-image-sha256',
          signature: 'SHA:win-image-sha256',
        };
      },
      clipboardImageStore: {
        saveImage: async () => ({
          id: 'clipimg_win_1',
          imageId: 'clipimg_win_1',
          imageUrl: '/api/clipboard/image/clipimg_win_1',
          mimeType: 'image/png',
          size: 4,
          filename: 'clipboard.png',
          sha256: 'win-image-sha256',
          timestamp: 2000,
        }),
        pruneToItems: async () => {},
      },
      stateStore: {
        getState: () => ({ roomSettings: { allowClipboard: true }, clipboardHistory: [] }),
        recordClipboardItem: async () => {},
      },
      connectedClients: new Set(['client-1']),
      broadcast: (msg) => broadcasts.push(msg),
      pollIntervalMs: 900,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      seedOnStart: false,
    });

    await poller.start();
    // Tick 1: detects new Windows image and reads it once
    await timers.advanceBy(900);
    assert.equal(imageReads, 1);
    assert.equal(broadcasts.length, 1);

    // Tick 2, 3, 4: same WIN: signature -> 0 redundant readOsClipboardImage() calls
    await timers.advanceBy(10000);
    assert.equal(imageReads, 1);
    assert.equal(broadcasts.length, 1);

    poller.stop();
  });
});
