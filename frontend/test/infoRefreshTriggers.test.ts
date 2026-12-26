import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createServer, type ViteDevServer } from 'vite';
import type {
  InfoRefreshDocumentTarget,
  InfoRefreshNavigatorTarget,
  InfoRefreshWindowTarget,
  NetworkInformationLike,
} from '../src/hooks/useWebSocket.ts';

class FakeWindowTarget extends EventTarget implements InfoRefreshWindowTarget {
  focusListenerCount = 0;

  override addEventListener(type: 'focus', listener: () => void): void {
    this.focusListenerCount += 1;
    super.addEventListener(type, listener);
  }

  override removeEventListener(type: 'focus', listener: () => void): void {
    this.focusListenerCount -= 1;
    super.removeEventListener(type, listener);
  }

  emitFocus(): void {
    this.dispatchEvent(new Event('focus'));
  }
}

class FakeDocumentTarget extends EventTarget implements InfoRefreshDocumentTarget {
  visibilityState: DocumentVisibilityState;
  visibilityListenerCount = 0;

  constructor(initialState: DocumentVisibilityState = 'visible') {
    super();
    this.visibilityState = initialState;
  }

  override addEventListener(type: 'visibilitychange', listener: () => void): void {
    this.visibilityListenerCount += 1;
    super.addEventListener(type, listener);
  }

  override removeEventListener(type: 'visibilitychange', listener: () => void): void {
    this.visibilityListenerCount -= 1;
    super.removeEventListener(type, listener);
  }

  setVisibility(nextState: DocumentVisibilityState): void {
    this.visibilityState = nextState;
    this.dispatchEvent(new Event('visibilitychange'));
  }
}

class FakeConnectionTarget extends EventTarget implements NetworkInformationLike {
  changeListenerCount = 0;

  override addEventListener(type: 'change', listener: () => void): void {
    this.changeListenerCount += 1;
    super.addEventListener(type, listener);
  }

  override removeEventListener(type: 'change', listener: () => void): void {
    this.changeListenerCount -= 1;
    super.removeEventListener(type, listener);
  }

  emitChange(): void {
    this.dispatchEvent(new Event('change'));
  }
}

function createFakeIntervalScheduler() {
  let nextId = 1;
  const intervals = new Map<number, { callback: () => void; ms: number }>();
  const registeredDelays: number[] = [];

  return {
    registeredDelays,
    setIntervalFn: (callback: () => void, ms: number) => {
      const id = nextId++;
      intervals.set(id, { callback, ms });
      registeredDelays.push(ms);
      return id as unknown as ReturnType<typeof setInterval>;
    },
    clearIntervalFn: (id: ReturnType<typeof setInterval>) => {
      intervals.delete(id as unknown as number);
    },
    activeCount: () => intervals.size,
    tickAll: () => {
      for (const entry of intervals.values()) {
        entry.callback();
      }
    },
  };
}

describe('useWebSocket info refresh triggers', () => {
  let vite: ViteDevServer;
  let wsMod: typeof import('../src/hooks/useWebSocket.ts');

  before(async () => {
    vite = await createServer({
      root: process.cwd(),
      server: { middlewareMode: true },
      appType: 'custom',
      logLevel: 'error',
    });
    wsMod = (await vite.ssrLoadModule(
      '/src/hooks/useWebSocket.ts'
    )) as typeof import('../src/hooks/useWebSocket.ts');
  });

  after(async () => {
    await vite.close();
  });

  it('triggers refreshInfo on focus, visibilitychange (visible), navigator.connection change, and 10s poll even while WebSocket is open', () => {
    const win = new FakeWindowTarget();
    const doc = new FakeDocumentTarget('visible');
    const conn = new FakeConnectionTarget();
    const nav: InfoRefreshNavigatorTarget = { onLine: true, connection: conn };
    const scheduler = createFakeIntervalScheduler();
    let refreshCalls = 0;

    const detach = wsMod.attachInfoRefreshTriggers({
      refreshInfo: () => {
        refreshCalls += 1;
      },
      isLockedOut: () => false,
      isPendingRestart: () => false,
      windowTarget: win,
      documentTarget: doc,
      navigatorTarget: nav,
      setIntervalFn: scheduler.setIntervalFn,
      clearIntervalFn: scheduler.clearIntervalFn,
    });

    assert.deepEqual(scheduler.registeredDelays, [wsMod.INFO_POLL_INTERVAL_MS]);
    assert.equal(wsMod.INFO_POLL_INTERVAL_MS, 10000);
    assert.equal(win.focusListenerCount, 1);
    assert.equal(doc.visibilityListenerCount, 1);
    assert.equal(conn.changeListenerCount, 1);
    assert.equal(scheduler.activeCount(), 1);

    // Focus triggers refreshInfo immediately
    win.emitFocus();
    assert.equal(refreshCalls, 1);

    // navigator.connection change triggers refreshInfo immediately
    conn.emitChange();
    assert.equal(refreshCalls, 2);

    // 10s periodic poll fires when visible
    scheduler.tickAll();
    assert.equal(refreshCalls, 3);

    // Switching to hidden does NOT trigger refreshInfo, and poll skips while hidden
    doc.setVisibility('hidden');
    assert.equal(refreshCalls, 3);
    scheduler.tickAll();
    assert.equal(refreshCalls, 3);

    // Returning to visible triggers refreshInfo immediately
    doc.setVisibility('visible');
    assert.equal(refreshCalls, 4);

    // Cleanup removes all listeners and clears the poll interval
    detach();
    assert.equal(win.focusListenerCount, 0);
    assert.equal(doc.visibilityListenerCount, 0);
    assert.equal(conn.changeListenerCount, 0);
    assert.equal(scheduler.activeCount(), 0);

    win.emitFocus();
    conn.emitChange();
    doc.setVisibility('visible');
    assert.equal(refreshCalls, 4);
  });

  it('safely handles browsers without navigator.connection (Safari/Firefox)', () => {
    const win = new FakeWindowTarget();
    const doc = new FakeDocumentTarget('visible');
    const nav: InfoRefreshNavigatorTarget = { onLine: true, connection: undefined };
    const scheduler = createFakeIntervalScheduler();
    let refreshCalls = 0;

    const detach = wsMod.attachInfoRefreshTriggers({
      refreshInfo: () => {
        refreshCalls += 1;
      },
      isLockedOut: () => false,
      isPendingRestart: () => false,
      windowTarget: win,
      documentTarget: doc,
      navigatorTarget: nav,
      setIntervalFn: scheduler.setIntervalFn,
      clearIntervalFn: scheduler.clearIntervalFn,
    });

    win.emitFocus();
    scheduler.tickAll();
    assert.equal(refreshCalls, 2);

    assert.doesNotThrow(() => detach());
    assert.equal(scheduler.activeCount(), 0);
  });

  it('respects lockout, pending restart, and offline guards', () => {
    const win = new FakeWindowTarget();
    const doc = new FakeDocumentTarget('visible');
    const conn = new FakeConnectionTarget();
    let isOnline = true;
    let lockedOut = false;
    let pendingRestart = false;
    const nav: InfoRefreshNavigatorTarget = {
      get onLine() {
        return isOnline;
      },
      connection: conn,
    };
    const scheduler = createFakeIntervalScheduler();
    let refreshCalls = 0;

    const detach = wsMod.attachInfoRefreshTriggers({
      refreshInfo: () => {
        refreshCalls += 1;
      },
      isLockedOut: () => lockedOut,
      isPendingRestart: () => pendingRestart,
      windowTarget: win,
      documentTarget: doc,
      navigatorTarget: nav,
      setIntervalFn: scheduler.setIntervalFn,
      clearIntervalFn: scheduler.clearIntervalFn,
    });

    lockedOut = true;
    win.emitFocus();
    conn.emitChange();
    doc.setVisibility('visible');
    scheduler.tickAll();
    assert.equal(refreshCalls, 0);

    lockedOut = false;
    pendingRestart = true;
    win.emitFocus();
    conn.emitChange();
    doc.setVisibility('visible');
    scheduler.tickAll();
    assert.equal(refreshCalls, 0);

    pendingRestart = false;
    isOnline = false;
    win.emitFocus();
    conn.emitChange();
    doc.setVisibility('visible');
    scheduler.tickAll();
    assert.equal(refreshCalls, 0);

    isOnline = true;
    conn.emitChange();
    assert.equal(refreshCalls, 1);

    detach();
  });
});
