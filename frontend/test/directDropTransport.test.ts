import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isAbortError } from '../src/utils/abortError.ts';
import {
  attachReceiverChannelHandlers,
  DirectDropTransportRegistry,
  parseControlFrame,
  PauseGate,
  serializeControlFrame,
  streamFileOverDataChannel,
  waitForDataChannelDrain,
} from '../src/utils/directDropTransport.ts';
import type { DataChannelLike, FileLike, PeerConnectionLike } from '../src/utils/directDropTransport.ts';
import {
  DirectDropStagingStore,
  type StagingOpfsDirectoryLike,
  type StagingOpfsFileHandleLike,
  type StagingStorageManagerLike,
} from '../src/utils/directDropStaging.ts';
import { getActiveTransferCount, withTransferGuard } from '../src/utils/transferGuard.ts';

function createMockDataChannel(initialBuffered = 0): DataChannelLike & {
  sent: Array<string | ArrayBuffer | ArrayBufferView>;
  closed: boolean;
  emit: (type: string, ev?: unknown) => void;
  listenerCount: (type: string) => number;
} {
  const listeners = new Map<string, Set<EventListenerOrEventListenerObject>>();
  const dc: DataChannelLike & {
    sent: Array<string | ArrayBuffer | ArrayBufferView>;
    closed: boolean;
    emit: (type: string, ev?: unknown) => void;
    listenerCount: (type: string) => number;
  } = {
    readyState: 'open',
    bufferedAmount: initialBuffered,
    bufferedAmountLowThreshold: 0,
    binaryType: 'arraybuffer',
    sent: [],
    closed: false,
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    send(data) {
      dc.sent.push(data);
    },
    close() {
      dc.closed = true;
      dc.readyState = 'closed';
      dc.emit('close');
      dc.onclose?.(new Event('close'));
    },
    addEventListener(type, listener) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(listener);
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener);
    },
    emit(type, ev = new Event(type)) {
      for (const fn of [...(listeners.get(type) ?? [])]) {
        if (typeof fn === 'function') fn(ev as Event);
        else fn.handleEvent(ev as Event);
      }
    },
    listenerCount(type) {
      return listeners.get(type)?.size ?? 0;
    },
  };
  return dc;
}

function createMockPeerConnection(): PeerConnectionLike & { closed: boolean } {
  const pc: PeerConnectionLike & { closed: boolean } = {
    iceConnectionState: 'connected',
    sctp: { maxMessageSize: 64 * 1024 },
    closed: false,
    onicecandidate: null,
    oniceconnectionstatechange: null,
    ondatachannel: null,
    close() {
      pc.closed = true;
      pc.iceConnectionState = 'closed';
    },
  };
  return pc;
}

function createMockFile(size: number, name = 'big.bin'): FileLike {
  const bytes = new Uint8Array(size);
  return {
    name,
    size,
    type: 'application/octet-stream',
    slice(start = 0, end = size) {
      return {
        arrayBuffer: async () => bytes.slice(start, end).buffer,
      };
    },
  };
}

describe('directDropTransport backpressure and teardown', () => {
  it('settles bufferedamountlow wait on AbortController abort and returns getActiveTransferCount() to 0', async () => {
    const dc = createMockDataChannel(8 * 1024 * 1024);
    const pc = createMockPeerConnection();
    const ac = new AbortController();
    const file = createMockFile(256 * 1024);

    assert.equal(getActiveTransferCount(), 0);

    const transferPromise = withTransferGuard(() =>
      streamFileOverDataChannel({
        pc,
        dc,
        file,
        signal: ac.signal,
        highWaterBytes: 1024,
        lowWaterBytes: 512,
      })
    );

    // Wait a microtask so streamFileOverDataChannel enters waitForDataChannelDrain
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(getActiveTransferCount(), 1);
    assert.equal(dc.listenerCount('bufferedamountlow'), 1);

    ac.abort();

    await assert.rejects(() => transferPromise, (err: unknown) => isAbortError(err));
    assert.equal(getActiveTransferCount(), 0);
    assert.equal(dc.listenerCount('bufferedamountlow'), 0);
    assert.equal(dc.listenerCount('close'), 0);
    assert.equal(dc.listenerCount('error'), 0);
  });

  it('settles waitForDataChannelDrain on dc close and dc error events', async () => {
    const dcClose = createMockDataChannel(10_000);
    const p1 = waitForDataChannelDrain(dcClose, 1000);
    dcClose.close();
    await assert.rejects(() => p1, /P2P channel closed/);
    assert.equal(dcClose.listenerCount('bufferedamountlow'), 0);

    const dcErr = createMockDataChannel(10_000);
    const p2 = waitForDataChannelDrain(dcErr, 1000);
    dcErr.emit('error');
    await assert.rejects(() => p2, /P2P channel error/);
    assert.equal(dcErr.listenerCount('bufferedamountlow'), 0);
  });

  it('attaches receiver dc.onclose, dc.onerror, and pc.oniceconnectionstatechange to fail and free recvChunksRef', () => {
    // 1. dc.onclose mid-transfer
    const dc1 = createMockDataChannel();
    const pc1 = createMockPeerConnection();
    const ac1 = new AbortController();
    const chunks1 = { current: [] as ArrayBuffer[] };
    const errors1: string[] = [];

    attachReceiverChannelHandlers({
      dc: dc1,
      pc: pc1,
      signal: ac1.signal,
      recvChunksRef: chunks1,
      onOpen: () => {},
      onMeta: () => {},
      onProgress: () => {},
      onComplete: () => {},
      onTransportError: (err) => errors1.push(err),
    });

    dc1.onmessage?.({ data: new ArrayBuffer(1024) } as MessageEvent);
    assert.equal(chunks1.current.length, 1);

    dc1.close();
    assert.equal(chunks1.current.length, 0);
    assert.equal(errors1.length, 1);
    assert.match(errors1[0], /closed/i);

    // 2. pc.oniceconnectionstatechange -> disconnected/failed
    const dc2 = createMockDataChannel();
    const pc2 = createMockPeerConnection();
    const ac2 = new AbortController();
    const chunks2 = { current: [] as ArrayBuffer[] };
    const errors2: string[] = [];

    attachReceiverChannelHandlers({
      dc: dc2,
      pc: pc2,
      signal: ac2.signal,
      recvChunksRef: chunks2,
      onOpen: () => {},
      onMeta: () => {},
      onProgress: () => {},
      onComplete: () => {},
      onTransportError: (err) => errors2.push(err),
    });

    dc2.onmessage?.({ data: new ArrayBuffer(2048) } as MessageEvent);
    assert.equal(chunks2.current.length, 1);

    pc2.iceConnectionState = 'failed';
    pc2.oniceconnectionstatechange?.(new Event('iceconnectionstatechange'));
    assert.equal(chunks2.current.length, 0);
    assert.equal(errors2.length, 1);
    assert.match(errors2[0], /disconnected/i);
  });

  it('tears down all transport resources keyed by transferId and clears recvChunksRef', () => {
    const chunksRef = { current: [new ArrayBuffer(512)] };
    const registry = new DirectDropTransportRegistry(chunksRef);
    const handle = registry.getOrCreate('tx_99');
    const dc = createMockDataChannel();
    const pc = createMockPeerConnection();
    let xhrAborted = false;
    let inviteTimerFired = false;

    handle.dc = dc;
    handle.pc = pc;
    handle.inviteTimer = setTimeout(() => {
      inviteTimerFired = true;
    }, 50);
    handle.xhr = {
      abort() {
        xhrAborted = true;
      },
    } as unknown as XMLHttpRequest;

    registry.teardown('tx_99');

    assert.equal(handle.signal.aborted, true);
    assert.equal(handle.inviteTimer, null);
    assert.equal(inviteTimerFired, false);
    assert.equal(dc.closed, true);
    assert.equal(pc.closed, true);
    assert.equal(xhrAborted, true);
    assert.equal(chunksRef.current.length, 0);
    assert.equal(registry.get('tx_99'), undefined);
  });

  it('clears inviteTimer via clearInviteTimer without aborting the transfer', () => {
    const chunksRef = { current: [] as ArrayBuffer[] };
    const registry = new DirectDropTransportRegistry(chunksRef);
    const handle = registry.getOrCreate('tx_100');
    let fired = false;
    handle.inviteTimer = setTimeout(() => {
      fired = true;
    }, 50);

    registry.clearInviteTimer('tx_100');

    assert.equal(handle.inviteTimer, null);
    assert.equal(handle.signal.aborted, false);
    assert.equal(fired, false);
    registry.teardown('tx_100');
  });

  it('teardownP2P clears fallbackTimer, detaches all seven WebRTC handlers, closes dc/pc, and resets recvChunksRef without aborting transfer', () => {
    const chunksRef = { current: [new ArrayBuffer(256)] };
    const registry = new DirectDropTransportRegistry(chunksRef);
    const handle = registry.getOrCreate('tx_101');
    const dc = createMockDataChannel();
    const pc = createMockPeerConnection();
    let fallbackTimerFired = false;
    let inviteTimerFired = false;
    let xhrAborted = false;
    let dcOnCloseCalled = false;

    dc.onopen = () => {};
    dc.onmessage = () => {};
    dc.onclose = () => {
      dcOnCloseCalled = true;
    };
    dc.onerror = () => {};
    pc.onicecandidate = () => {};
    pc.oniceconnectionstatechange = () => {};
    pc.ondatachannel = () => {};

    handle.dc = dc;
    handle.pc = pc;
    handle.fallbackTimer = setTimeout(() => {
      fallbackTimerFired = true;
    }, 50);
    handle.inviteTimer = setTimeout(() => {
      inviteTimerFired = true;
    }, 50);
    handle.xhr = {
      abort() {
        xhrAborted = true;
      },
    } as unknown as XMLHttpRequest;

    registry.teardownP2P('tx_101');

    assert.equal(handle.fallbackTimer, null);
    assert.equal(fallbackTimerFired, false);
    assert.equal(dc.onopen, null);
    assert.equal(dc.onmessage, null);
    assert.equal(dc.onclose, null);
    assert.equal(dc.onerror, null);
    assert.equal(dcOnCloseCalled, false);
    assert.equal(dc.closed, true);
    assert.equal(handle.dc, null);
    assert.equal(pc.onicecandidate, null);
    assert.equal(pc.oniceconnectionstatechange, null);
    assert.equal(pc.ondatachannel, null);
    assert.equal(pc.closed, true);
    assert.equal(handle.pc, null);
    assert.equal(chunksRef.current.length, 0);

    // Non-P2P state remains intact for relay/pipe fallback
    assert.equal(registry.get('tx_101'), handle);
    assert.equal(handle.signal.aborted, false);
    assert.notEqual(handle.inviteTimer, null);
    assert.equal(xhrAborted, false);
    assert.equal(inviteTimerFired, false);

    // Clean up remaining timer/handle
    registry.teardown('tx_101');
  });

  it('teardown aborts controller before closing dc, detaches all seven WebRTC handlers, and continues cleanup if close throws', async () => {
    const chunksRef = { current: [new ArrayBuffer(128)] };
    const registry = new DirectDropTransportRegistry(chunksRef);
    const handle = registry.getOrCreate('tx_102');
    const dc = createMockDataChannel(10_000);
    const pc = createMockPeerConnection();
    const order: string[] = [];
    let fallbackTimerFired = false;
    let xhrAborted = false;

    handle.signal.addEventListener('abort', () => {
      order.push('abort');
    });

    dc.onopen = () => {};
    dc.onmessage = () => {};
    dc.onclose = () => {};
    dc.onerror = () => {};
    pc.onicecandidate = () => {};
    pc.oniceconnectionstatechange = () => {};
    pc.ondatachannel = () => {};

    const origDcClose = dc.close.bind(dc);
    dc.close = () => {
      order.push('dc.close');
      origDcClose();
      throw new Error('dc close failure');
    };
    const origPcClose = pc.close.bind(pc);
    pc.close = () => {
      order.push('pc.close');
      origPcClose();
      throw new Error('pc close failure');
    };

    handle.dc = dc;
    handle.pc = pc;
    handle.fallbackTimer = setTimeout(() => {
      fallbackTimerFired = true;
    }, 50);
    handle.xhr = {
      abort() {
        order.push('xhr.abort');
        xhrAborted = true;
      },
    } as unknown as XMLHttpRequest;

    // Drain promise races signal abort against dc close; abort-before-close ensures AbortError
    const drainPromise = waitForDataChannelDrain(dc, 1000, handle.signal);

    registry.teardown('tx_102');

    await assert.rejects(() => drainPromise, (err: unknown) => isAbortError(err));
    assert.deepEqual(order, ['abort', 'dc.close', 'pc.close', 'xhr.abort']);
    assert.equal(handle.fallbackTimer, null);
    assert.equal(fallbackTimerFired, false);
    assert.equal(dc.onopen, null);
    assert.equal(dc.onmessage, null);
    assert.equal(dc.onclose, null);
    assert.equal(dc.onerror, null);
    assert.equal(pc.onicecandidate, null);
    assert.equal(pc.oniceconnectionstatechange, null);
    assert.equal(pc.ondatachannel, null);
    assert.equal(dc.closed, true);
    assert.equal(pc.closed, true);
    assert.equal(handle.dc, null);
    assert.equal(handle.pc, null);
    assert.equal(handle.xhr, null);
    assert.equal(xhrAborted, true);
    assert.equal(chunksRef.current.length, 0);
    assert.equal(registry.get('tx_102'), undefined);
  });

  it('slices file from startOffset and reports cumulative transferred bytes in streamFileOverDataChannel', async () => {
    const totalSize = 200 * 1024;
    const rawBytes = new Uint8Array(totalSize);
    for (let i = 0; i < totalSize; i += 1) {
      rawBytes[i] = i % 251;
    }
    const file: FileLike = {
      name: 'resume.bin',
      size: totalSize,
      type: 'application/octet-stream',
      slice(start = 0, end = totalSize) {
        return { arrayBuffer: async () => rawBytes.slice(start, end).buffer };
      },
    };

    const startOffset = 64 * 1024;
    const dc = createMockDataChannel();
    const pc = createMockPeerConnection();
    const ac = new AbortController();
    const progressValues: number[] = [];

    const res = await streamFileOverDataChannel({
      pc,
      dc,
      file,
      signal: ac.signal,
      fileId: 'f_resume',
      startOffset,
      onProgress: ({ transferred }) => progressValues.push(transferred),
    });

    assert.equal(res.bytesSent, totalSize);
    const metaFrame = JSON.parse(dc.sent[0] as string) as { kind: string; startOffset?: number; size: number };
    assert.equal(metaFrame.kind, 'meta');
    assert.equal(metaFrame.startOffset, startOffset);
    assert.equal(metaFrame.size, totalSize);

    const eofFrame = JSON.parse(dc.sent[dc.sent.length - 1] as string) as { kind: string; fileId?: string };
    assert.equal(eofFrame.kind, 'eof');
    assert.equal(eofFrame.fileId, 'f_resume');

    const binaryChunks = dc.sent.slice(1, -1) as Uint8Array[];
    const sentByteLen = binaryChunks.reduce((sum, c) => sum + c.byteLength, 0);
    assert.equal(sentByteLen, totalSize - startOffset);

    const reassembled = new Uint8Array(totalSize);
    reassembled.set(rawBytes.slice(0, startOffset), 0);
    let cursor = startOffset;
    for (const chunk of binaryChunks) {
      reassembled.set(chunk, cursor);
      cursor += chunk.byteLength;
    }
    assert.deepEqual(reassembled, rawBytes);
    assert.equal(progressValues[progressValues.length - 1], totalSize);
  });

  it('pauses and resumes streamFileOverDataChannel via PauseGate without losing bytes', async () => {
    const totalSize = 256 * 1024;
    const rawBytes = new Uint8Array(totalSize);
    for (let i = 0; i < totalSize; i += 1) {
      rawBytes[i] = (i * 7) % 256;
    }
    const file: FileLike = {
      name: 'gated.bin',
      size: totalSize,
      type: 'application/octet-stream',
      slice(start = 0, end = totalSize) {
        return { arrayBuffer: async () => rawBytes.slice(start, end).buffer };
      },
    };

    const dc = createMockDataChannel();
    const pc = createMockPeerConnection();
    const ac = new AbortController();
    const gate = new PauseGate();

    let binaryCount = 0;
    const origSend = dc.send.bind(dc);
    dc.send = ((data: string | ArrayBufferView<ArrayBuffer>) => {
      origSend(data as string);
      if (typeof data !== 'string') {
        binaryCount += 1;
        if (binaryCount === 1) {
          gate.pause();
        }
      }
    }) as DataChannelLike['send'];

    const streamPromise = streamFileOverDataChannel({
      pc,
      dc,
      file,
      signal: ac.signal,
      pauseGate: gate,
    });

    await new Promise((r) => setTimeout(r, 20));
    assert.equal(gate.isPaused, true);
    assert.equal(binaryCount, 1);

    gate.resume();
    await streamPromise;

    const binaryChunks = dc.sent.slice(1, -1) as Uint8Array[];
    const merged = new Uint8Array(binaryChunks.reduce((s, c) => s + c.byteLength, 0));
    let off = 0;
    for (const chunk of binaryChunks) {
      merged.set(chunk, off);
      off += chunk.byteLength;
    }
    assert.deepEqual(merged, rawBytes);
  });

  it('parses and serializes pause, resume, and resume_ack control frames and preserves staged bytes across DataChannel drop', async () => {
    assert.deepEqual(
      parseControlFrame(JSON.parse(serializeControlFrame({ kind: 'pause', fileId: 'f1', reason: 'offline' }))),
      { kind: 'pause', fileId: 'f1', reason: 'offline' }
    );
    assert.deepEqual(
      parseControlFrame(JSON.parse(serializeControlFrame({ kind: 'resume', fileId: 'f1', reconnect: true }))),
      { kind: 'resume', fileId: 'f1', reconnect: true }
    );
    assert.deepEqual(
      parseControlFrame(JSON.parse(serializeControlFrame({ kind: 'resume_ack', fileId: 'f1', receivedBytes: 65536 }))),
      { kind: 'resume_ack', fileId: 'f1', receivedBytes: 65536 }
    );

    // Mock OPFS storage to test persistent staging across a mid-transfer DataChannel drop
    const files = new Map<string, Uint8Array>();
    const makeDir = (): StagingOpfsDirectoryLike => ({
      async getDirectoryHandle() {
        return makeDir();
      },
      async getFileHandle(name: string): Promise<StagingOpfsFileHandleLike> {
        if (!files.has(name)) files.set(name, new Uint8Array(0));
        return {
          async createWritable(opts) {
            if (!opts?.keepExistingData) files.set(name, new Uint8Array(0));
            return {
              async write(payload) {
                const cur = files.get(name) ?? new Uint8Array(0);
                const data =
                  payload instanceof Uint8Array
                    ? payload
                    : payload instanceof ArrayBuffer
                      ? new Uint8Array(payload)
                      : payload.data;
                const pos =
                  !(payload instanceof Uint8Array) && !(payload instanceof ArrayBuffer)
                    ? payload.position
                    : cur.byteLength;
                const next = new Uint8Array(Math.max(cur.byteLength, pos + data.byteLength));
                next.set(cur);
                next.set(data, pos);
                files.set(name, next);
              },
              async close() {},
            };
          },
          async getFile() {
            return new Blob([new Uint8Array(files.get(name) ?? new Uint8Array(0))]);
          },
        };
      },
      async removeEntry(name: string) {
        files.delete(name);
      },
    });
    const storage: StagingStorageManagerLike = {
      async estimate() {
        return { quota: 512 * 1024 * 1024, usage: 0 };
      },
      async getDirectory() {
        return makeDir();
      },
    };

    const store = new DirectDropStagingStore({ storage, indexedDB: null });
    const recvChunksRef = { current: [] as ArrayBuffer[] };
    const staging = await store.getOrCreate({
      transferId: 'tx_drop_resume',
      fileId: 'f_drop',
      expectedSize: 8,
      recvChunksRef,
    });

    // Connection 1: receives first 4 bytes, then DataChannel drops
    const dc1 = createMockDataChannel();
    const ac1 = new AbortController();
    let droppedBytes = -1;
    attachReceiverChannelHandlers({
      dc: dc1,
      signal: ac1.signal,
      recvChunksRef,
      staging,
      onOpen: () => {},
      onMeta: () => {},
      onProgress: () => {},
      onComplete: () => {},
      onTransportError: (err) => {
        throw new Error(`Unexpected transport error: ${err}`);
      },
      onChannelDrop: ({ receivedBytes }) => {
        droppedBytes = receivedBytes;
      },
    });

    dc1.onmessage?.({
      data: JSON.stringify({ kind: 'meta', name: 'doc.bin', size: 8, mime: 'application/octet-stream', fileId: 'f_drop' }),
    } as MessageEvent);
    dc1.onmessage?.({ data: new Uint8Array([10, 20, 30, 40]).buffer } as MessageEvent);
    dc1.close();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(droppedBytes, 4);

    // Connection 2: sender probes resume, receiver replies resume_ack(4), sender streams remaining 4 bytes
    const dc2 = createMockDataChannel();
    const ac2 = new AbortController();
    let completedBytes: Uint8Array | null = null;
    attachReceiverChannelHandlers({
      dc: dc2,
      signal: ac2.signal,
      recvChunksRef,
      staging,
      onOpen: () => {},
      onMeta: () => {},
      onProgress: () => {},
      onComplete: ({ staging: finished }) => {
        void finished?.readChunks().then((chunks) => {
          const merged = new Uint8Array(chunks.reduce((s, c) => s + c.byteLength, 0));
          let off = 0;
          for (const c of chunks) {
            merged.set(new Uint8Array(c), off);
            off += c.byteLength;
          }
          completedBytes = merged;
        });
      },
      onTransportError: (err) => {
        throw new Error(`Unexpected transport error on reconnect: ${err}`);
      },
    });

    dc2.onmessage?.({ data: JSON.stringify({ kind: 'resume', fileId: 'f_drop' }) } as MessageEvent);
    await new Promise((r) => setTimeout(r, 10));
    const ack = JSON.parse(dc2.sent[0] as string) as { kind: string; fileId: string; receivedBytes: number };
    assert.deepEqual(ack, { kind: 'resume_ack', fileId: 'f_drop', receivedBytes: 4 });

    dc2.onmessage?.({
      data: JSON.stringify({
        kind: 'meta',
        name: 'doc.bin',
        size: 8,
        mime: 'application/octet-stream',
        fileId: 'f_drop',
        startOffset: 4,
      }),
    } as MessageEvent);
    dc2.onmessage?.({ data: new Uint8Array([50, 60, 70, 80]).buffer } as MessageEvent);
    dc2.onmessage?.({ data: JSON.stringify({ kind: 'eof', fileId: 'f_drop' }) } as MessageEvent);
    await new Promise((r) => setTimeout(r, 20));

    assert.ok(completedBytes);
    assert.deepEqual(Array.from(completedBytes as Uint8Array), [10, 20, 30, 40, 50, 60, 70, 80]);
    await store.deleteEntry('tx_drop_resume', 'f_drop');
    assert.equal(files.size, 0);
  });
});
