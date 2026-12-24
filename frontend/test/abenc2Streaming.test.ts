import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { createServer, type ViteDevServer } from 'vite';

async function collectAbenc2Bytes(
  session: Awaited<ReturnType<typeof import('../src/utils/e2ee.ts').createAbenc2EncryptSession>>,
  pullSize = 4096
): Promise<Uint8Array<ArrayBuffer>> {
  const parts: Uint8Array<ArrayBuffer>[] = [];
  let total = 0;
  while (!session.isFinished()) {
    const chunkParts = await session.readNextChunkParts(pullSize);
    if (chunkParts.length === 0) break;
    for (const part of chunkParts) {
      parts.push(part);
      total += part.byteLength;
    }
  }
  session.close();
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function makePatternBytes(length: number, seed = 17): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i++) {
    bytes[i] = (i * 31 + seed) & 0xff;
  }
  return bytes;
}

function streamFromBytes(bytes: Uint8Array, sliceSize = 1024): ReadableStream<Uint8Array> {
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.byteLength) {
        controller.close();
        return;
      }
      const end = Math.min(bytes.byteLength, offset + sliceSize);
      controller.enqueue(bytes.subarray(offset, end));
      offset = end;
    },
  });
}

describe('ABENC2 chunked streaming E2EE, Web Worker protocol, and decrypt fallbacks', () => {
  let vite: ViteDevServer;
  let e2eeMod: typeof import('../src/utils/e2ee.ts');
  let uploadMod: typeof import('../src/utils/chunkedUpload.ts');
  let hookMod: typeof import('../src/hooks/useEncryptedFileDecrypt.ts');

  const originalWindow = (globalThis as any).window;
  const originalDocument = (globalThis as any).document;
  const originalNavigator = (globalThis as any).navigator;
  const originalXHR = (globalThis as any).XMLHttpRequest;
  const originalWorker = (globalThis as any).Worker;
  const originalFetch = globalThis.fetch;
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;

  before(async () => {
    vite = await createServer({
      root: process.cwd(),
      server: { middlewareMode: true },
      appType: 'custom',
      logLevel: 'error',
    });
    e2eeMod = (await vite.ssrLoadModule('/src/utils/e2ee.ts')) as typeof import('../src/utils/e2ee.ts');
    uploadMod = (await vite.ssrLoadModule(
      '/src/utils/chunkedUpload.ts'
    )) as typeof import('../src/utils/chunkedUpload.ts');
    hookMod = (await vite.ssrLoadModule(
      '/src/hooks/useEncryptedFileDecrypt.ts'
    )) as typeof import('../src/hooks/useEncryptedFileDecrypt.ts');
  });

  after(async () => {
    e2eeMod?.resetE2eeWorkerForTests();
    await vite.close();
  });

  beforeEach(() => {
    e2eeMod.resetE2eeWorkerForTests();
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36',
        platform: 'MacIntel',
        maxTouchPoints: 0,
      },
      configurable: true,
      writable: true,
    });
    (globalThis as any).window = {
      location: {
        origin: 'http://localhost:5050',
        hostname: 'localhost',
        protocol: 'http:',
        pathname: '/',
      },
      addEventListener() {},
      removeEventListener() {},
    };
    (globalThis as any).document = {
      visibilityState: 'visible',
      addEventListener() {},
      removeEventListener() {},
    };
  });

  afterEach(() => {
    e2eeMod.resetE2eeWorkerForTests();
    if (originalWindow === undefined) delete (globalThis as any).window;
    else (globalThis as any).window = originalWindow;
    if (originalDocument === undefined) delete (globalThis as any).document;
    else (globalThis as any).document = originalDocument;
    if (originalNavigator === undefined) delete (globalThis as any).navigator;
    else {
      Object.defineProperty(globalThis, 'navigator', {
        value: originalNavigator,
        configurable: true,
        writable: true,
      });
    }
    if (originalXHR === undefined) delete (globalThis as any).XMLHttpRequest;
    else (globalThis as any).XMLHttpRequest = originalXHR;
    if (originalWorker === undefined) delete (globalThis as any).Worker;
    else (globalThis as any).Worker = originalWorker;
    globalThis.fetch = originalFetch;
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
  });

  it('round-trips ABENC2 across empty, single-chunk, exact-multiple, and multi-chunk files with exact size prediction', async () => {
    const chunkSize = 4096;
    const passphrase = 'abenc2-roundtrip-passphrase';
    const sizes = [0, 137, chunkSize, chunkSize * 2, chunkSize * 3 + 519];

    for (const size of sizes) {
      const payload = makePatternBytes(size, size & 0xff);
      const file = new File([payload], `sample-${size}.bin`, { type: 'application/octet-stream' });

      const expectedSize = e2eeMod.getAbenc2EncryptedFileSize(file, chunkSize);
      const session = await e2eeMod.createAbenc2EncryptSession(file, passphrase, { chunkSize });
      assert.equal(session.encryptedSize, expectedSize);
      assert.equal(session.encryptedName, `sample-${size}.bin.abenc`);

      const encryptedBytes = await collectAbenc2Bytes(session, 1500);
      assert.equal(
        encryptedBytes.byteLength,
        expectedSize,
        `Exact ABENC2 byte length mismatch for plain size ${size}`
      );
      assert.ok(e2eeMod.hasMagicBytes(encryptedBytes, e2eeMod.ABENC2_MAGIC));

      // Streaming decrypt
      const outChunks: Uint8Array[] = [];
      let verifiedName = '';
      const streamRes = await e2eeMod.decryptAbenc2Stream(
        streamFromBytes(encryptedBytes, 977).getReader(),
        passphrase,
        {
          fallbackName: session.encryptedName,
          totalEncryptedBytes: encryptedBytes.byteLength,
          onHeaderVerified(meta) {
            verifiedName = meta.name;
          },
          onChunk(chunk) {
            outChunks.push(chunk);
          },
        }
      );

      assert.equal(verifiedName, `sample-${size}.bin`);
      assert.equal(streamRes.name, `sample-${size}.bin`);
      assert.equal(streamRes.mimeType, 'application/octet-stream');
      assert.equal(streamRes.totalPlainBytes, size);

      const merged = new Uint8Array(streamRes.totalPlainBytes);
      let off = 0;
      for (const c of outChunks) {
        merged.set(c, off);
        off += c.byteLength;
      }
      assert.deepEqual(merged, payload);

      // Buffer decrypt compatibility
      const bufRes = await e2eeMod.decryptBufferAesGcm(
        encryptedBytes,
        passphrase,
        session.encryptedName
      );
      assert.equal(bufRes.name, `sample-${size}.bin`);
      assert.deepEqual(bufRes.bytes, payload);
    }

    // Verify getEncryptedFileSize switches cleanly to ABENC2 at >= 16MB
    const largeMockFile = {
      name: 'archive.tar',
      type: 'application/x-tar',
      size: 20 * 1024 * 1024,
    } as File;
    assert.equal(
      e2eeMod.getEncryptedFileSize(largeMockFile),
      e2eeMod.getAbenc2EncryptedFileSize(largeMockFile)
    );
  });

  it('rejects tampered headers, tampered chunks, reordered chunks, truncated streams, and fails fast at Frame 0 on wrong passphrase', async () => {
    const chunkSize = 4096;
    const passphrase = 'integrity-passphrase';
    const payload = makePatternBytes(chunkSize * 3 + 123);
    const file = new File([payload], 'video.mp4', { type: 'video/mp4' });
    const session = await e2eeMod.createAbenc2EncryptSession(file, passphrase, { chunkSize });
    const encrypted = await collectAbenc2Bytes(session, chunkSize);

    const metaCipherLen = new DataView(
      encrypted.buffer,
      encrypted.byteOffset + e2eeMod.ABENC2_HEADER_BYTES,
      4
    ).getUint32(0, false);
    const dataOffset = e2eeMod.ABENC2_HEADER_BYTES + 4 + metaCipherLen;
    const frameCipherLen = chunkSize + e2eeMod.GCM_TAG_BYTES;

    // 1. Tampered header byte (chunkSize or baseNonce)
    const tamperedHeader = new Uint8Array(encrypted);
    tamperedHeader[25] ^= 0x01;
    await assert.rejects(
      () =>
        e2eeMod.decryptAbenc2Stream(streamFromBytes(tamperedHeader).getReader(), passphrase, {
          onChunk() {},
        }),
      /Incorrect passphrase or tampered encrypted file/
    );

    // 2. Tampered data chunk 2
    const tamperedChunk = new Uint8Array(encrypted);
    tamperedChunk[dataOffset + frameCipherLen + 10] ^= 0xff;
    await assert.rejects(
      () =>
        e2eeMod.decryptAbenc2Stream(streamFromBytes(tamperedChunk).getReader(), passphrase, {
          onChunk() {},
        }),
      /Incorrect passphrase or tampered encrypted file/
    );

    // 3. Reordered chunks (swap chunk 1 and chunk 2)
    const reordered = new Uint8Array(encrypted);
    const chunk1 = encrypted.slice(dataOffset, dataOffset + frameCipherLen);
    const chunk2 = encrypted.slice(dataOffset + frameCipherLen, dataOffset + 2 * frameCipherLen);
    reordered.set(chunk2, dataOffset);
    reordered.set(chunk1, dataOffset + frameCipherLen);
    await assert.rejects(
      () =>
        e2eeMod.decryptAbenc2Stream(streamFromBytes(reordered).getReader(), passphrase, {
          onChunk() {},
        }),
      /Incorrect passphrase or tampered encrypted file/
    );

    // 4. Truncated stream (drop final chunk — chunk 3 was encrypted with isFinal=false)
    const truncatedFinal = encrypted.slice(0, dataOffset + 3 * frameCipherLen);
    await assert.rejects(
      () =>
        e2eeMod.decryptAbenc2Stream(streamFromBytes(truncatedFinal).getReader(), passphrase, {
          onChunk() {},
        }),
      /Incorrect passphrase or tampered encrypted file/
    );

    // 5. Truncated mid-chunk
    const truncatedMid = encrypted.slice(0, dataOffset + 50);
    await assert.rejects(
      () =>
        e2eeMod.decryptAbenc2Stream(streamFromBytes(truncatedMid).getReader(), passphrase, {
          onChunk() {},
        }),
      /Incorrect passphrase or tampered encrypted file/
    );

    // 6. Fail fast at Frame 0 on wrong passphrase without reading remaining stream chunks
    let pulledSlices = 0;
    let streamCancelled = false;
    let offset = 0;
    const meteredStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset >= encrypted.byteLength) {
          controller.close();
          return;
        }
        pulledSlices++;
        const end = Math.min(encrypted.byteLength, offset + 512);
        controller.enqueue(encrypted.subarray(offset, end));
        offset = end;
      },
      cancel() {
        streamCancelled = true;
      },
    });

    await assert.rejects(
      () =>
        e2eeMod.decryptAbenc2Stream(meteredStream.getReader(), 'wrong-passphrase', {
          onChunk() {},
        }),
      /Incorrect passphrase or tampered encrypted file/
    );
    assert.equal(streamCancelled, true, 'Stream must be cancelled on Frame 0 wrong passphrase');
    assert.ok(
      pulledSlices <= 3,
      `Expected fail-fast at Frame 0 without downloading full stream, pulled ${pulledSlices} slices`
    );
  });

  it('uses transferable ArrayBuffers and enforces 1-in-flight backpressure across the E2EE Worker boundary', async () => {
    const transferCounts: number[] = [];
    let closedSessionIds: number[] = [];
    let activeFrameOps = 0;
    let peakFrameOps = 0;

    // Mock Worker that executes real WebCrypto ABENC2 operations and verifies transfer lists
    class MockE2eeWorker {
      private listeners = new Set<(event: { data: any }) => void>();
      private sessions = new Map<
        number,
        { key: CryptoKey; header: Uint8Array<ArrayBuffer>; baseNonce: Uint8Array<ArrayBuffer> }
      >();

      addEventListener(type: string, cb: (event: { data: any }) => void) {
        if (type === 'message') this.listeners.add(cb);
      }
      terminate() {}
      private emit(data: any) {
        for (const cb of this.listeners) cb({ data });
      }
      postMessage(msg: any, transfer?: Transferable[]) {
        if (msg.type === 'close') {
          closedSessionIds.push(msg.id);
          this.sessions.delete(msg.id);
          return;
        }
        if (msg.type === 'init-encrypt') {
          assert.equal(transfer?.length, 2, 'init-encrypt must transfer salt and baseNonce');
          transferCounts.push(transfer!.length);
          const salt = new Uint8Array(msg.salt);
          const baseNonce = new Uint8Array(msg.baseNonce);
          void e2eeMod.deriveAesGcmKey(msg.passphrase, salt, ['encrypt']).then((key) => {
            const header = e2eeMod.buildAbenc2Header(salt, baseNonce, msg.chunkSize);
            this.sessions.set(msg.id, { key, header, baseNonce });
            const headerCopy = new Uint8Array(header);
            this.emit({
              type: 'init-ok',
              id: msg.id,
              header: headerCopy.buffer,
              chunkSize: msg.chunkSize,
            });
          });
          return;
        }
        if (msg.type === 'encrypt-frame') {
          assert.equal(transfer?.length, 1, 'encrypt-frame must transfer plaintext ArrayBuffer');
          transferCounts.push(transfer!.length);
          activeFrameOps++;
          peakFrameOps = Math.max(peakFrameOps, activeFrameOps);
          const s = this.sessions.get(msg.id)!;
          const iv = e2eeMod.deriveAbenc2ChunkNonce(s.baseNonce, msg.frameIndex);
          const aad = e2eeMod.buildAbenc2ChunkAad(s.header, msg.frameIndex, msg.isFinal);
          void crypto.subtle
            .encrypt({ name: 'AES-GCM', iv, additionalData: aad, tagLength: 128 }, s.key, msg.data)
            .then((ct) => {
              activeFrameOps--;
              this.emit({ type: 'frame-ok', id: msg.id, seq: msg.seq, data: ct });
            });
          return;
        }
        if (msg.type === 'init-decrypt') {
          assert.equal(transfer?.length, 1, 'init-decrypt must transfer header ArrayBuffer');
          transferCounts.push(transfer!.length);
          const header = new Uint8Array(msg.header);
          const parsed = e2eeMod.parseAbenc2Header(header);
          void e2eeMod.deriveAesGcmKey(msg.passphrase, parsed.salt, ['decrypt']).then((key) => {
            this.sessions.set(msg.id, { key, header, baseNonce: parsed.baseNonce });
            this.emit({ type: 'init-ok', id: msg.id, chunkSize: parsed.chunkSize });
          });
          return;
        }
        if (msg.type === 'decrypt-frame') {
          assert.equal(transfer?.length, 1, 'decrypt-frame must transfer ciphertext ArrayBuffer');
          transferCounts.push(transfer!.length);
          activeFrameOps++;
          peakFrameOps = Math.max(peakFrameOps, activeFrameOps);
          const s = this.sessions.get(msg.id)!;
          const iv = e2eeMod.deriveAbenc2ChunkNonce(s.baseNonce, msg.frameIndex);
          const aad = e2eeMod.buildAbenc2ChunkAad(s.header, msg.frameIndex, msg.isFinal);
          void crypto.subtle
            .decrypt({ name: 'AES-GCM', iv, additionalData: aad, tagLength: 128 }, s.key, msg.data)
            .then((pt) => {
              activeFrameOps--;
              this.emit({ type: 'frame-ok', id: msg.id, seq: msg.seq, data: pt });
            });
        }
      }
    }

    (globalThis as any).Worker = MockE2eeWorker;
    e2eeMod.resetE2eeWorkerForTests();

    const payload = makePatternBytes(12000);
    const file = new File([payload], 'worker-test.dat', { type: 'application/octet-stream' });
    const session = await e2eeMod.createAbenc2EncryptSession(file, 'worker-pass', {
      chunkSize: 4096,
    });
    const encrypted = await collectAbenc2Bytes(session, 4096);

    const outParts: Uint8Array[] = [];
    const decrypted = await e2eeMod.decryptAbenc2Stream(
      streamFromBytes(encrypted, 2048).getReader(),
      'worker-pass',
      {
        onChunk(chunk) {
          outParts.push(chunk);
        },
      }
    );

    assert.equal(decrypted.name, 'worker-test.dat');
    assert.equal(decrypted.totalPlainBytes, payload.byteLength);
    assert.ok(transferCounts.length >= 6, 'Expected transferable postMessage calls');
    assert.equal(peakFrameOps, 1, 'Worker session must enforce 1-in-flight backpressure');
    assert.equal(closedSessionIds.length, 2, 'Both encrypt and decrypt worker sessions must close');
  });

  it('streams >=16MB encrypted uploads to /api/upload-parallel without file.arrayBuffer() or preparedFilesCache', async () => {
    const plainSize = 17 * 1024 * 1024; // 17 MiB (>= LARGE_FILE_THRESHOLD)
    const plainBytes = makePatternBytes(plainSize, 42);
    const rawFile = new File([plainBytes], 'big-archive.bin', {
      type: 'application/octet-stream',
    });

    // Guard: full-file arrayBuffer() must NEVER be invoked on the large file
    let fullArrayBufferCalled = false;
    Object.defineProperty(rawFile, 'arrayBuffer', {
      value: () => {
        fullArrayBufferCalled = true;
        throw new Error('Full-file file.arrayBuffer() must not be called for streaming ABENC2');
      },
    });

    const passphrase = 'stream-upload-passphrase';
    const expectedEncryptedSize = e2eeMod.getEncryptedFileSize(rawFile);
    const assembled = new Uint8Array(expectedEncryptedSize);
    const receivedChunks = new Set<number>();
    let observedTotalChunks = 0;
    let observedChunkSize = 0;
    let observedFileSize = 0;
    let observedExpectedSha256 = '';
    let observedFilename = '';

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/upload-preflight')) {
        return new Response(JSON.stringify({ status: 'approved' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    class MockParallelXHR {
      upload: Record<string, any> = {};
      status = 200;
      responseText = '';
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      ontimeout: (() => void) | null = null;
      addEventListener() {}
      removeEventListener() {}
      open() {}
      setRequestHeader() {}
      send(body: FormData) {
        const chunkIndex = Number(body.get('chunkIndex'));
        const totalChunks = Number(body.get('totalChunks'));
        const chunkSize = Number(body.get('chunkSize'));
        const fileSize = Number(body.get('fileSize'));
        const filename = String(body.get('filename'));
        const expectedSha256 = body.get('expectedSha256');
        const chunkBlob = body.get('chunk') as Blob;

        observedTotalChunks = totalChunks;
        observedChunkSize = chunkSize;
        observedFileSize = fileSize;
        observedFilename = filename;
        if (expectedSha256) {
          observedExpectedSha256 = String(expectedSha256);
        }

        // Validate server /api/upload-parallel constraints
        assert.equal(fileSize, expectedEncryptedSize);
        assert.equal(totalChunks, Math.max(1, Math.ceil(fileSize / chunkSize)));
        const pos = chunkIndex * chunkSize;
        const expectedThisLen = Math.min(chunkSize, fileSize - pos);

        void chunkBlob.arrayBuffer().then((ab) => {
          const bytes = new Uint8Array(ab);
          assert.equal(bytes.byteLength, expectedThisLen);
          assembled.set(bytes, pos);
          receivedChunks.add(chunkIndex);
          this.upload.onprogress?.({
            lengthComputable: true,
            loaded: bytes.byteLength,
            total: bytes.byteLength,
          });
          const completed = receivedChunks.size === totalChunks;
          this.responseText = JSON.stringify(
            completed
              ? { success: true, completed: true, file: { name: filename, size: fileSize } }
              : { success: true, completed: false }
          );
          this.onload?.();
        });
      }
      abort() {
        this.onabort?.();
      }
    }
    (globalThis as any).XMLHttpRequest = MockParallelXHR;

    const preparedFilesCache = new Map();
    const result = await uploadMod.uploadFilesSmartly(
      [{ file: rawFile, relativePath: 'backups/big-archive.bin' }],
      'TestMac',
      undefined,
      {
        preparedFilesCache,
        e2ee: { passphrase },
      }
    );

    assert.equal(result.ok, true);
    assert.equal(result.status, 'completed');
    assert.equal(fullArrayBufferCalled, false, 'Full-file arrayBuffer() must never be called');
    assert.equal(
      preparedFilesCache.size,
      0,
      'Large encrypted file must not be cached in preparedFilesCache'
    );
    assert.equal(observedFilename, 'big-archive.bin.abenc');
    assert.equal(observedFileSize, expectedEncryptedSize);
    assert.ok(observedTotalChunks >= 4, `Expected multiple parallel chunks, got ${observedTotalChunks}`);
    assert.ok(observedChunkSize > 0);
    assert.ok(observedExpectedSha256.length === 64, 'Final chunk must include SHA-256 digest');

    // Verify expectedSha256 matches actual assembled encrypted bytes
    const actualSha256 = crypto.createHash('sha256').update(assembled).digest('hex');
    assert.equal(observedExpectedSha256, actualSha256);

    // Decrypt the assembled ABENC2 payload end-to-end and verify byte equality
    const decryptedChunks: Uint8Array[] = [];
    const decryptedMeta = await e2eeMod.decryptAbenc2Stream(
      streamFromBytes(assembled, 512 * 1024).getReader(),
      passphrase,
      {
        onChunk(chunk) {
          decryptedChunks.push(chunk);
        },
      }
    );
    assert.equal(decryptedMeta.name, 'big-archive.bin');
    assert.equal(decryptedMeta.totalPlainBytes, plainSize);
    const decryptedBytes = new Uint8Array(plainSize);
    let offset = 0;
    for (const c of decryptedChunks) {
      decryptedBytes.set(c, offset);
      offset += c.byteLength;
    }
    assert.deepEqual(decryptedBytes, plainBytes);
  });

  it('streams ABENC2 directly to FileSystemWritableFileStream when showSaveFilePicker is available', async () => {
    const payload = makePatternBytes(15000, 99);
    const file = new File([payload], 'secret-movie.mkv', { type: 'video/x-matroska' });
    const passphrase = 'disk-stream-passphrase';
    const session = await e2eeMod.createAbenc2EncryptSession(file, passphrase, {
      chunkSize: 4096,
    });
    const encryptedBytes = await collectAbenc2Bytes(session, 4096);

    let suggestedName = '';
    let writableClosed = false;
    const writtenChunks: Uint8Array[] = [];

    (globalThis as any).window.showSaveFilePicker = async (opts?: { suggestedName?: string }) => {
      suggestedName = opts?.suggestedName || '';
      return {
        async createWritable() {
          return {
            async write(chunk: Uint8Array<ArrayBuffer>) {
              writtenChunks.push(new Uint8Array(chunk));
            },
            async close() {
              writableClosed = true;
            },
            async abort() {},
          };
        },
      };
    };

    let cache: any = null;
    const result = await hookMod.executeEncryptedFileDecrypt(
      {
        cacheKey: 'disk-1',
        fallbackName: 'secret-movie.mkv.abenc',
        fallbackTotalBytes: encryptedBytes.byteLength,
        passphrase,
        fetchCiphertext: async () =>
          new Response(streamFromBytes(encryptedBytes, 1024), {
            status: 200,
            headers: { 'content-length': String(encryptedBytes.byteLength) },
          }),
      },
      {
        getCache: () => cache,
        setCache: (entry) => {
          cache = entry;
        },
        setIsDecrypting() {},
        setDecryptStage() {},
        setDecryptProgress() {},
        setDecryptError() {},
        clearPassphrase() {},
      }
    );

    assert.equal(result.status, 'success');
    if (result.status === 'success') {
      assert.equal(result.savedToDisk, true);
      assert.equal(result.blobUrl, '');
      assert.equal(result.totalBytes, payload.byteLength);
      assert.equal(result.decrypted.name, 'secret-movie.mkv');
      assert.equal(result.decrypted.bytes.byteLength, 0, 'Plaintext must not be retained in RAM');
    }
    assert.equal(suggestedName, 'secret-movie.mkv');
    assert.equal(writableClosed, true);
    assert.equal(cache, null, 'ABENC2 streaming decrypt must not cache full ciphertext in RAM');

    const written = new Uint8Array(payload.byteLength);
    let off = 0;
    for (const c of writtenChunks) {
      written.set(c, off);
      off += c.byteLength;
    }
    assert.deepEqual(written, payload);
  });

  it('uses progressive Blob-chunk fallback under safe cap and enforces size_cap_exceeded warning above cap when showSaveFilePicker is absent', async () => {
    const payload = makePatternBytes(10000, 7);
    const file = new File([payload], 'report.pdf', { type: 'application/pdf' });
    const passphrase = 'blob-fallback-pass';
    const session = await e2eeMod.createAbenc2EncryptSession(file, passphrase, {
      chunkSize: 4096,
    });
    const encryptedBytes = await collectAbenc2Bytes(session, 4096);

    const createdAnchors: Array<{ download: string; href: string; clicked: boolean }> = [];
    let capturedBlob: Blob | null = null;
    (globalThis as any).document = {
      createElement() {
        const anchor = {
          href: '',
          download: '',
          style: { display: '' },
          clicked: false,
          click() {
            this.clicked = true;
          },
        };
        createdAnchors.push(anchor);
        return anchor;
      },
      body: {
        appendChild() {},
        removeChild() {},
      },
    };
    URL.createObjectURL = (blob: Blob) => {
      capturedBlob = blob;
      return 'blob:abenc2-fallback';
    };
    URL.revokeObjectURL = () => {};

    // Ensure showSaveFilePicker is NOT present (Firefox / Safari)
    delete (globalThis as any).window.showSaveFilePicker;

    // 1. Under safe RAM cap -> succeeds via progressive Blob-chunk fallback
    const okResult = await hookMod.executeEncryptedFileDecrypt(
      {
        cacheKey: 'blob-ok',
        fallbackName: 'report.pdf.abenc',
        fallbackTotalBytes: encryptedBytes.byteLength,
        safeBlobDecryptLimitBytes: 1024 * 1024,
        passphrase,
        fetchCiphertext: async () =>
          new Response(streamFromBytes(encryptedBytes, 1024), {
            status: 200,
            headers: { 'content-length': String(encryptedBytes.byteLength) },
          }),
      },
      {
        getCache: () => null,
        setCache() {},
        setIsDecrypting() {},
        setDecryptStage() {},
        setDecryptProgress() {},
        setDecryptError() {},
        clearPassphrase() {},
      }
    );

    assert.equal(okResult.status, 'success');
    if (okResult.status === 'success') {
      assert.equal(okResult.savedToDisk, false);
      assert.equal(okResult.blobUrl, 'blob:abenc2-fallback');
      assert.equal(okResult.totalBytes, payload.byteLength);
    }
    assert.equal(createdAnchors.length, 1);
    assert.equal(createdAnchors[0].download, 'report.pdf');
    assert.equal(createdAnchors[0].clicked, true);
    assert.ok(capturedBlob !== null);
    const savedBytes = new Uint8Array(await (capturedBlob as Blob).arrayBuffer());
    assert.deepEqual(savedBytes, payload);

    // 2. Above safe RAM cap -> rejects immediately before fetching with size_cap_exceeded
    let fetchCalls = 0;
    let capInfo: any = null;
    const capResult = await hookMod.executeEncryptedFileDecrypt(
      {
        cacheKey: 'blob-cap',
        fallbackName: 'huge.iso.abenc',
        fallbackTotalBytes: 2 * 1024 * 1024 * 1024,
        safeBlobDecryptLimitBytes: 256 * 1024 * 1024,
        passphrase,
        fetchCiphertext: async () => {
          fetchCalls++;
          return new Response(new Uint8Array(0));
        },
      },
      {
        getCache: () => null,
        setCache() {},
        setIsDecrypting() {},
        setDecryptStage() {},
        setDecryptProgress() {},
        setDecryptError() {},
        setSizeCapExceeded(info) {
          capInfo = info;
        },
        clearPassphrase() {},
      }
    );

    assert.equal(capResult.status, 'size_cap_exceeded');
    assert.equal(fetchCalls, 0, 'Must not download file when known size exceeds safe RAM cap');
    assert.equal(capInfo?.fileSize, 2 * 1024 * 1024 * 1024);
    assert.equal(capInfo?.limitBytes, 256 * 1024 * 1024);
  });
});
