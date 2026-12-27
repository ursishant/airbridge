import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createAbortError, isAbortError } from '../src/utils/abortError.ts';
import {
  attachReceiverChannelHandlers,
  attachReceiverIceDisconnectHandler,
  createReceiverSessionLifecycle,
  DIRECT_HIGH_WATER_BYTES,
  shouldTriggerPipeFallback,
  streamFileOverDataChannelCore,
  waitForDataChannelDrain,
  type DirectDataChannelLike,
  type DirectFileLike,
  type DirectPeerConnectionLike,
} from '../src/utils/directDropTransport.ts';
import { getActiveTransferCount, withTransferGuard } from '../src/utils/transferGuard.ts';

type EventHandler = (ev: any) => void;

class MockDataChannel implements DirectDataChannelLike {
  readyState: RTCDataChannelState = 'open';
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  binaryType: BinaryType = 'arraybuffer';
  onopen: ((ev: Event) => unknown) | null = null;
  onmessage: ((ev: MessageEvent) => unknown) | null = null;
  onclose: ((ev: Event) => unknown) | null = null;
  onerror: ((ev: Event) => unknown) | null = null;
  sent: Array<string | ArrayBuffer | ArrayBufferView> = [];
  private listeners = new Map<string, Set<EventHandler>>();

  send(data: string | ArrayBuffer | ArrayBufferView): void {
    if (this.readyState !== 'open') {
      throw new Error('DataChannel is not open');
    }
    this.sent.push(data);
    if (typeof data !== 'string') {
      this.bufferedAmount += data.byteLength;
    }
  }

  close(): void {
    if (this.readyState === 'closed') return;
    this.readyState = 'closed';
    this.emit('close', {});
    this.onclose?.({} as Event);
  }

  triggerError(): void {
    this.emit('error', {});
    this.onerror?.({} as Event);
  }

  drain(newBufferedAmount = 0): void {
    this.bufferedAmount = newBufferedAmount;
    this.emit('bufferedamountlow', {});
  }

  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void {
    const fn = typeof listener === 'function' ? listener : listener.handleEvent.bind(listener);
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
  }

  removeEventListener(type: string, listener: EventListenerOrEventListenerObject): void {
    const fn = typeof listener === 'function' ? listener : listener.handleEvent.bind(listener);
    this.listeners.get(type)?.delete(fn);
  }

  listenerCount(type: string): number {
    return this.listeners.get(type)?.size ?? 0;
  }

  private emit(type: string, event: unknown): void {
    for (const fn of [...(this.listeners.get(type) ?? [])]) {
      fn(event);
    }
  }
}

class MockPeerConnection implements DirectPeerConnectionLike {
  iceConnectionState: RTCIceConnectionState = 'connected';
  sctp: { maxMessageSize?: number } | null = { maxMessageSize: 64 * 1024 };
  oniceconnectionstatechange: ((ev: Event) => unknown) | null = null;

  setIceConnectionState(next: RTCIceConnectionState): void {
    this.iceConnectionState = next;
    this.oniceconnectionstatechange?.({} as Event);
  }
}

function createMockFile(sizeBytes: number, name = 'sample.bin'): DirectFileLike {
  const bytes = new Uint8Array(sizeBytes);
  bytes.fill(0x41);
  return {
    name,
    size: sizeBytes,
    type: 'application/octet-stream',
    slice(start = 0, end = sizeBytes) {
      const sub = bytes.slice(start, end);
      return {
        arrayBuffer: async () => sub.buffer,
      };
    },
  };
}

describe('directDropTransport cancellation and disconnect recovery', () => {
  let windowListeners: Map<string, Set<EventHandler>>;
  let documentListeners: Map<string, Set<EventHandler>>;
  let wakeLockReleased = false;
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  beforeEach(() => {
    windowListeners = new Map();
    documentListeners = new Map();
    wakeLockReleased = false;

    (globalThis as any).window = {
      addEventListener(type: string, listener: EventHandler) {
        if (!windowListeners.has(type)) windowListeners.set(type, new Set());
        windowListeners.get(type)!.add(listener);
      },
      removeEventListener(type: string, listener: EventHandler) {
        windowListeners.get(type)?.delete(listener);
      },
    };

    (globalThis as any).document = {
      visibilityState: 'visible',
      addEventListener(type: string, listener: EventHandler) {
        if (!documentListeners.has(type)) documentListeners.set(type, new Set());
        documentListeners.get(type)!.add(listener);
      },
      removeEventListener(type: string, listener: EventHandler) {
        documentListeners.get(type)?.delete(listener);
      },
    };

    Object.defineProperty(globalThis, 'navigator', {
      value: {
        wakeLock: {
          request: async () => ({
            released: false,
            release: async () => {
              wakeLockReleased = true;
            },
            addEventListener: () => {},
          }),
        },
      },
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    assert.equal(getActiveTransferCount(), 0);
    (globalThis as any).window = originalWindow;
    (globalThis as any).document = originalDocument;
    if (originalNavigator) {
      Object.defineProperty(globalThis, 'navigator', originalNavigator);
    }
  });

  it('prevents Live Relay fallback resurrection when signal is aborted or error is AbortError', () => {
    const ac = new AbortController();
    assert.equal(shouldTriggerPipeFallback(ac.signal, new Error('ICE failed')), true);
    assert.equal(shouldTriggerPipeFallback(ac.signal, createAbortError('Transfer canceled')), false);

    ac.abort();
    assert.equal(shouldTriggerPipeFallback(ac.signal, new Error('P2P channel closed during transfer')), false);
    assert.equal(shouldTriggerPipeFallback(ac.signal), false);
  });

  it('rejects backpressure wait on dc close, cleans up all listeners, and releases withTransferGuard without fallback', async () => {
    const pc = new MockPeerConnection();
    const dc = new MockDataChannel();
    const ac = new AbortController();
    const file = createMockFile(256 * 1024);

    // Pre-fill bufferedAmount above HIGH_WATER_BYTES so streamFileOverDataChannelCore enters backpressure wait.
    dc.bufferedAmount = DIRECT_HIGH_WATER_BYTES + 1024;
    let fallbackInvoked = false;

    const transferPromise = withTransferGuard(() =>
      streamFileOverDataChannelCore({
        pc,
        dc,
        file,
        signal: ac.signal,
        defaultChunkBytes: 64 * 1024,
        highWaterBytes: DIRECT_HIGH_WATER_BYTES,
      })
    ).catch((err) => {
      if (shouldTriggerPipeFallback(ac.signal, err)) {
        fallbackInvoked = true;
      }
      return err;
    });

    // Yield until streamFileOverDataChannelCore has read the first slab and attached backpressure listeners.
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(getActiveTransferCount(), 1);
    assert.equal(windowListeners.get('beforeunload')?.size, 1);
    assert.equal(dc.listenerCount('bufferedamountlow'), 1);
    assert.equal(dc.listenerCount('close'), 1);
    assert.equal(dc.listenerCount('error'), 1);

    // User clicks Cancel: abort transfer controller first, then close dc.
    ac.abort();
    dc.close();

    const err = await transferPromise;
    assert.equal(isAbortError(err), true);
    assert.equal(fallbackInvoked, false);
    assert.equal(getActiveTransferCount(), 0);
    assert.equal(windowListeners.get('beforeunload')?.size, 0);
    assert.equal(documentListeners.get('visibilitychange')?.size, 0);
    assert.equal(wakeLockReleased, true);
    assert.equal(dc.listenerCount('bufferedamountlow'), 0);
    assert.equal(dc.listenerCount('close'), 0);
    assert.equal(dc.listenerCount('error'), 0);
    // Must not have sent eof frame.
    assert.equal(
      dc.sent.some((frame) => typeof frame === 'string' && frame.includes('"eof"')),
      false
    );
  });

  it('rejects waitForDataChannelDrain on unexpected dc close or error while bufferedAmount > HIGH_WATER_BYTES and releases transferGuard', async () => {
    const dcClose = new MockDataChannel();
    dcClose.bufferedAmount = DIRECT_HIGH_WATER_BYTES + 4096;

    const pClose = withTransferGuard(() => waitForDataChannelDrain(dcClose, undefined, DIRECT_HIGH_WATER_BYTES));
    await Promise.resolve();
    assert.equal(getActiveTransferCount(), 1);
    dcClose.close();

    await assert.rejects(() => pClose, /P2P channel closed during transfer/);
    assert.equal(getActiveTransferCount(), 0);
    assert.equal(dcClose.listenerCount('bufferedamountlow'), 0);
    assert.equal(dcClose.listenerCount('close'), 0);
    assert.equal(dcClose.listenerCount('error'), 0);

    const dcErr = new MockDataChannel();
    dcErr.bufferedAmount = DIRECT_HIGH_WATER_BYTES + 4096;

    const pErr = withTransferGuard(() => waitForDataChannelDrain(dcErr, undefined, DIRECT_HIGH_WATER_BYTES));
    await Promise.resolve();
    assert.equal(getActiveTransferCount(), 1);
    dcErr.triggerError();

    await assert.rejects(() => pErr, /P2P channel error during transfer/);
    assert.equal(getActiveTransferCount(), 0);
    assert.equal(dcErr.listenerCount('bufferedamountlow'), 0);
    assert.equal(dcErr.listenerCount('close'), 0);
    assert.equal(dcErr.listenerCount('error'), 0);
  });

  it('handles receiver dc.onclose, dc.onerror, and pc.oniceconnectionstatechange disconnects idempotently and clears chunks', () => {
    const pc = new MockPeerConnection();
    const dc = new MockDataChannel();
    const ac = new AbortController();
    let recvChunks: ArrayBuffer[] = [];
    const disconnects: string[] = [];

    const lifecycle = createReceiverSessionLifecycle({
      sessionId: 'sess-1',
      signal: ac.signal,
      getActiveSessionId: () => 'sess-1',
      onDisconnect: (reason) => {
        recvChunks = [];
        disconnects.push(reason);
      },
    });

    attachReceiverIceDisconnectHandler(pc, lifecycle);
    attachReceiverChannelHandlers({
      dc,
      lifecycle,
      signal: ac.signal,
      onOpen: () => {},
      onMeta: () => {},
      onChunk: (chunk) => recvChunks.push(chunk),
      onEof: () => {},
    });

    dc.onopen?.({} as Event);
    dc.onmessage?.({ data: new ArrayBuffer(1024) } as MessageEvent);
    assert.equal(recvChunks.length, 1);

    // Unexpected close + error + ICE failed should clear chunks and report disconnect exactly once.
    dc.close();
    dc.triggerError();
    pc.setIceConnectionState('failed');

    assert.equal(recvChunks.length, 0);
    assert.equal(disconnects.length, 1);
    assert.match(disconnects[0], /peer disconnected/i);
  });

  it('handles receiver ICE failure even when dc.onclose does not fire', () => {
    const pc = new MockPeerConnection();
    const dc = new MockDataChannel();
    const ac = new AbortController();
    let recvChunks: ArrayBuffer[] = [new ArrayBuffer(512)];
    const disconnects: string[] = [];

    const lifecycle = createReceiverSessionLifecycle({
      sessionId: 'sess-2',
      signal: ac.signal,
      getActiveSessionId: () => 'sess-2',
      onDisconnect: (reason) => {
        recvChunks = [];
        disconnects.push(reason);
      },
    });

    attachReceiverIceDisconnectHandler(pc, lifecycle);
    attachReceiverChannelHandlers({
      dc,
      lifecycle,
      signal: ac.signal,
      onOpen: () => {},
      onMeta: () => {},
      onChunk: (chunk) => recvChunks.push(chunk),
      onEof: () => {},
    });

    pc.setIceConnectionState('disconnected');
    assert.equal(recvChunks.length, 0);
    assert.equal(disconnects.length, 1);
    assert.match(disconnects[0], /Connection lost/);
  });

  it('does not trigger receiver disconnect after eof completion or local/remote cancel abort', () => {
    // Case 1: Normal eof followed by dc.close() and ICE closed
    const pc1 = new MockPeerConnection();
    const dc1 = new MockDataChannel();
    const ac1 = new AbortController();
    let eofCount = 0;
    let disconnectCount1 = 0;

    const lifecycle1 = createReceiverSessionLifecycle({
      sessionId: 'sess-eof',
      signal: ac1.signal,
      getActiveSessionId: () => 'sess-eof',
      onDisconnect: () => {
        disconnectCount1 += 1;
      },
    });
    attachReceiverIceDisconnectHandler(pc1, lifecycle1);
    attachReceiverChannelHandlers({
      dc: dc1,
      lifecycle: lifecycle1,
      signal: ac1.signal,
      onOpen: () => {},
      onMeta: () => {},
      onChunk: () => {},
      onEof: () => {
        eofCount += 1;
        dc1.close();
        pc1.setIceConnectionState('closed');
      },
    });

    dc1.onmessage?.({ data: JSON.stringify({ kind: 'eof' }) } as MessageEvent);
    assert.equal(eofCount, 1);
    assert.equal(disconnectCount1, 0);

    // Case 2: Cancel abort followed by dc.close()
    const pc2 = new MockPeerConnection();
    const dc2 = new MockDataChannel();
    const ac2 = new AbortController();
    let disconnectCount2 = 0;

    const lifecycle2 = createReceiverSessionLifecycle({
      sessionId: 'sess-cancel',
      signal: ac2.signal,
      getActiveSessionId: () => 'sess-cancel',
      onDisconnect: () => {
        disconnectCount2 += 1;
      },
    });
    attachReceiverIceDisconnectHandler(pc2, lifecycle2);
    attachReceiverChannelHandlers({
      dc: dc2,
      lifecycle: lifecycle2,
      signal: ac2.signal,
      onOpen: () => {},
      onMeta: () => {},
      onChunk: () => {},
      onEof: () => {},
    });

    ac2.abort();
    dc2.close();
    pc2.setIceConnectionState('failed');
    assert.equal(disconnectCount2, 0);
  });
});
