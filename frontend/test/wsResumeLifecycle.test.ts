import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  bindWsResumeLifecycle,
  type NetworkConnectionTarget,
  type WsResumeDocumentTarget,
  type WsResumeNavigatorTarget,
  type WsResumeWindowTarget,
} from '../src/utils/wsResumeLifecycle.ts';

type Listener = () => void;

function createMockEventTarget() {
  const listeners = new Map<string, Set<Listener>>();
  return {
    listeners,
    addEventListener(type: string, listener: Listener) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(listener);
    },
    removeEventListener(type: string, listener: Listener) {
      listeners.get(type)?.delete(listener);
    },
    dispatch(type: string) {
      for (const fn of [...(listeners.get(type) ?? [])]) {
        fn();
      }
    },
  };
}

function createHarness(opts?: {
  onLine?: boolean;
  withConnection?: boolean;
  visibilityState?: 'visible' | 'hidden';
  lockedOut?: boolean;
  pendingRestart?: boolean;
  wsActive?: boolean;
}) {
  const windowTarget = createMockEventTarget();
  const documentBase = createMockEventTarget();
  const connectionTarget = opts?.withConnection === false ? undefined : createMockEventTarget();

  let visibilityState: 'visible' | 'hidden' = opts?.visibilityState ?? 'visible';
  let onLine = opts?.onLine ?? true;
  let lockedOut = opts?.lockedOut ?? false;
  let pendingRestart = opts?.pendingRestart ?? false;
  let wsActive = opts?.wsActive ?? false;

  const calls: string[] = [];

  const documentTarget: WsResumeDocumentTarget = {
    get visibilityState() {
      return visibilityState;
    },
    addEventListener: documentBase.addEventListener,
    removeEventListener: documentBase.removeEventListener,
  };

  const navigatorTarget: WsResumeNavigatorTarget = {
    get onLine() {
      return onLine;
    },
    connection: connectionTarget as NetworkConnectionTarget | undefined,
  };

  const binding = bindWsResumeLifecycle({
    windowTarget: windowTarget as unknown as WsResumeWindowTarget,
    documentTarget,
    navigatorTarget,
    isLockedOut: () => lockedOut,
    isPendingRestart: () => pendingRestart,
    isWsActive: () => wsActive,
    clearReconnectTimeout: () => {
      calls.push('clearReconnectTimeout');
    },
    resetReconnectAttempt: () => {
      calls.push('resetReconnectAttempt');
    },
    refreshInfo: () => {
      calls.push('refreshInfo');
    },
    connect: () => {
      calls.push('connect');
    },
  });

  return {
    windowTarget,
    documentBase,
    connectionTarget,
    calls,
    binding,
    setVisibilityState: (state: 'visible' | 'hidden') => {
      visibilityState = state;
      documentBase.dispatch('visibilitychange');
    },
    setOnLine: (value: boolean) => {
      onLine = value;
    },
    setLockedOut: (value: boolean) => {
      lockedOut = value;
    },
    setPendingRestart: (value: boolean) => {
      pendingRestart = value;
    },
    setWsActive: (value: boolean) => {
      wsActive = value;
    },
  };
}

describe('bindWsResumeLifecycle', () => {
  it('reconnects immediately on visibilitychange to visible and ignores hidden transitions', () => {
    const h = createHarness({ visibilityState: 'hidden', wsActive: false });

    h.setVisibilityState('hidden');
    assert.deepEqual(h.calls, []);

    h.setVisibilityState('visible');
    assert.deepEqual(h.calls, [
      'clearReconnectTimeout',
      'resetReconnectAttempt',
      'refreshInfo',
      'connect',
    ]);

    h.binding.cleanup();
  });

  it('reconnects immediately on navigator.connection change events', () => {
    const h = createHarness({ wsActive: false });

    h.connectionTarget!.dispatch('change');
    assert.deepEqual(h.calls, [
      'clearReconnectTimeout',
      'resetReconnectAttempt',
      'refreshInfo',
      'connect',
    ]);

    h.binding.cleanup();
  });

  it('routes window focus through reconnectIfNeeded', () => {
    const h = createHarness({ wsActive: false });

    h.windowTarget.dispatch('focus');
    assert.deepEqual(h.calls, [
      'clearReconnectTimeout',
      'resetReconnectAttempt',
      'refreshInfo',
      'connect',
    ]);

    h.binding.cleanup();
  });

  it('respects lockout, pendingRestart, offline, and active WebSocket guards', () => {
    const h = createHarness({ wsActive: false });

    h.setLockedOut(true);
    h.setVisibilityState('visible');
    h.connectionTarget!.dispatch('change');
    h.windowTarget.dispatch('focus');
    assert.deepEqual(h.calls, []);

    h.setLockedOut(false);
    h.setPendingRestart(true);
    h.setVisibilityState('visible');
    assert.deepEqual(h.calls, []);

    h.setPendingRestart(false);
    h.setOnLine(false);
    h.setVisibilityState('visible');
    assert.deepEqual(h.calls, []);

    h.setOnLine(true);
    h.setWsActive(true);
    h.setVisibilityState('visible');
    h.connectionTarget!.dispatch('change');
    assert.deepEqual(h.calls, []);

    // Once disconnected and all guards clear, reconnect runs
    h.setWsActive(false);
    h.setVisibilityState('visible');
    assert.deepEqual(h.calls, [
      'clearReconnectTimeout',
      'resetReconnectAttempt',
      'refreshInfo',
      'connect',
    ]);

    h.binding.cleanup();
  });

  it('does not throw when navigator.connection is absent', () => {
    const h = createHarness({ withConnection: false, wsActive: false });

    h.setVisibilityState('visible');
    assert.deepEqual(h.calls, [
      'clearReconnectTimeout',
      'resetReconnectAttempt',
      'refreshInfo',
      'connect',
    ]);

    h.binding.cleanup();
    assert.equal(h.windowTarget.listeners.get('focus')?.size ?? 0, 0);
    assert.equal(h.documentBase.listeners.get('visibilitychange')?.size ?? 0, 0);
  });

  it('removes focus, visibilitychange, and navigator.connection listeners on cleanup', () => {
    const h = createHarness({ wsActive: false });

    assert.equal(h.windowTarget.listeners.get('focus')?.size, 1);
    assert.equal(h.documentBase.listeners.get('visibilitychange')?.size, 1);
    assert.equal(h.connectionTarget!.listeners.get('change')?.size, 1);

    h.binding.cleanup();

    assert.equal(h.windowTarget.listeners.get('focus')?.size ?? 0, 0);
    assert.equal(h.documentBase.listeners.get('visibilitychange')?.size ?? 0, 0);
    assert.equal(h.connectionTarget!.listeners.get('change')?.size ?? 0, 0);

    h.windowTarget.dispatch('focus');
    h.setVisibilityState('visible');
    h.connectionTarget!.dispatch('change');
    assert.deepEqual(h.calls, []);
  });
});
