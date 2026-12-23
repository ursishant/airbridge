const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { Readable } = require('stream');

const {
  TRANSFER_FORBIDDEN_ERROR,
  DIRECT_WRITE_BATCH_BYTES,
  writeBuffersFully,
  streamChunksToFileHandle,
  recordCompletedParallelTransfer,
  buildEmptyParallelStatusPayload,
  resolveOwnedParallelTransfer,
  assertTransferOwner,
  cleanupBatchUploadFiles,
} = require('../lib/parallelUploadHelpers');

const validateStrictFileId = (raw) => {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return /^[a-zA-Z0-9_-]{4,128}$/.test(trimmed) ? trimmed : null;
};

const isTransferOwner = (record, req) =>
  Boolean(record && req && record.owner === req.clientId);

describe('parallelUploadHelpers', () => {
  describe('TRANSFER_FORBIDDEN_ERROR', () => {
    it('exports the exact forbidden error message', () => {
      assert.equal(
        TRANSFER_FORBIDDEN_ERROR,
        'Forbidden: transfer belongs to another client',
      );
    });
  });

  describe('resolveOwnedParallelTransfer', () => {
    it('returns 400 for invalid fileId without querying maps', () => {
      let queried = false;
      const fakeMap = {
        get() {
          queried = true;
          return undefined;
        },
      };

      const result = resolveOwnedParallelTransfer({
        rawFileId: '../bad',
        req: { clientId: 'alice' },
        activeTransfers: fakeMap,
        inflightTransferInits: fakeMap,
        completedTransfers: fakeMap,
        validateStrictFileId,
        isTransferOwner,
      });

      assert.deepEqual(result, {
        ok: false,
        status: 400,
        error: 'Invalid fileId format',
      });
      assert.equal(queried, false);
    });

    it('returns 403 when active transfer belongs to another client', () => {
      const result = resolveOwnedParallelTransfer({
        rawFileId: 'transfer_1234',
        req: { clientId: 'alice' },
        activeTransfers: new Map([['transfer_1234', { owner: 'bob' }]]),
        inflightTransferInits: new Map(),
        completedTransfers: new Map(),
        validateStrictFileId,
        isTransferOwner,
      });

      assert.deepEqual(result, {
        ok: false,
        status: 403,
        error: TRANSFER_FORBIDDEN_ERROR,
      });
    });

    it('returns 403 when pendingInit belongs to another client', () => {
      const result = resolveOwnedParallelTransfer({
        rawFileId: 'transfer_1234',
        req: { clientId: 'alice' },
        activeTransfers: new Map(),
        inflightTransferInits: new Map([['transfer_1234', { owner: 'bob' }]]),
        completedTransfers: new Map(),
        validateStrictFileId,
        isTransferOwner,
      });

      assert.deepEqual(result, {
        ok: false,
        status: 403,
        error: TRANSFER_FORBIDDEN_ERROR,
      });
    });

    it('returns 403 when completed transfer belongs to another client', () => {
      const result = resolveOwnedParallelTransfer({
        rawFileId: 'transfer_1234',
        req: { clientId: 'alice' },
        activeTransfers: new Map(),
        inflightTransferInits: new Map(),
        completedTransfers: new Map([['transfer_1234', { owner: 'bob' }]]),
        validateStrictFileId,
        isTransferOwner,
      });

      assert.deepEqual(result, {
        ok: false,
        status: 403,
        error: TRANSFER_FORBIDDEN_ERROR,
      });
    });

    it('stops at first owned match when stopAtFirst is true without querying later maps', () => {
      const activeRecord = { owner: 'alice', id: 'active' };
      let pendingQueried = false;
      let completedQueried = false;

      const result = resolveOwnedParallelTransfer({
        rawFileId: '  transfer_1234  ',
        req: { clientId: 'alice' },
        activeTransfers: new Map([['transfer_1234', activeRecord]]),
        inflightTransferInits: {
          get() {
            pendingQueried = true;
            return { owner: 'bob' };
          },
        },
        completedTransfers: {
          get() {
            completedQueried = true;
            return { owner: 'bob' };
          },
        },
        validateStrictFileId,
        isTransferOwner,
        stopAtFirst: true,
      });

      assert.deepEqual(result, {
        ok: true,
        safeFileId: 'transfer_1234',
        active: activeRecord,
        pendingInit: null,
        completed: null,
      });
      assert.equal(pendingQueried, false);
      assert.equal(completedQueried, false);
    });

    it('stops at pendingInit when stopAtFirst is true and active is absent', () => {
      const pendingRecord = { owner: 'alice', id: 'pending' };
      let completedQueried = false;

      const result = resolveOwnedParallelTransfer({
        rawFileId: 'transfer_1234',
        req: { clientId: 'alice' },
        activeTransfers: new Map(),
        inflightTransferInits: new Map([['transfer_1234', pendingRecord]]),
        completedTransfers: {
          get() {
            completedQueried = true;
            return { owner: 'bob' };
          },
        },
        validateStrictFileId,
        isTransferOwner,
        stopAtFirst: true,
      });

      assert.deepEqual(result, {
        ok: true,
        safeFileId: 'transfer_1234',
        active: null,
        pendingInit: pendingRecord,
        completed: null,
      });
      assert.equal(completedQueried, false);
    });

    it('checks all three maps when stopAtFirst is false and rejects later map ownership mismatch', () => {
      const result = resolveOwnedParallelTransfer({
        rawFileId: 'transfer_1234',
        req: { clientId: 'alice' },
        activeTransfers: new Map([['transfer_1234', { owner: 'alice' }]]),
        inflightTransferInits: new Map([['transfer_1234', { owner: 'bob' }]]),
        completedTransfers: new Map(),
        validateStrictFileId,
        isTransferOwner,
        stopAtFirst: false,
      });

      assert.deepEqual(result, {
        ok: false,
        status: 403,
        error: TRANSFER_FORBIDDEN_ERROR,
      });
    });

    it('returns all owned records across maps when stopAtFirst is false', () => {
      const activeRecord = { owner: 'alice', stage: 'active' };
      const pendingRecord = { owner: 'alice', stage: 'pending' };
      const completedRecord = { owner: 'alice', stage: 'completed' };

      const result = resolveOwnedParallelTransfer({
        rawFileId: 'transfer_1234',
        req: { clientId: 'alice' },
        activeTransfers: new Map([['transfer_1234', activeRecord]]),
        inflightTransferInits: new Map([['transfer_1234', pendingRecord]]),
        completedTransfers: new Map([['transfer_1234', completedRecord]]),
        validateStrictFileId,
        isTransferOwner,
      });

      assert.deepEqual(result, {
        ok: true,
        safeFileId: 'transfer_1234',
        active: activeRecord,
        pendingInit: pendingRecord,
        completed: completedRecord,
      });
    });

    it('returns ok with null entries when transfer does not exist in any map', () => {
      const result = resolveOwnedParallelTransfer({
        rawFileId: 'transfer_9999',
        req: { clientId: 'alice' },
        activeTransfers: new Map(),
        inflightTransferInits: new Map(),
        completedTransfers: new Map(),
        validateStrictFileId,
        isTransferOwner,
      });

      assert.deepEqual(result, {
        ok: true,
        safeFileId: 'transfer_9999',
        active: null,
        pendingInit: null,
        completed: null,
      });
    });
  });

  describe('assertTransferOwner', () => {
    const createHttpError = (httpStatus, message) =>
      Object.assign(new Error(message), { httpStatus });

    it('does not throw when caller owns the transfer record', () => {
      assert.doesNotThrow(() => {
        assertTransferOwner(
          { owner: 'alice' },
          { clientId: 'alice' },
          isTransferOwner,
          createHttpError,
        );
      });
    });

    it('throws 403 HTTP error with TRANSFER_FORBIDDEN_ERROR when caller does not own the record', () => {
      assert.throws(
        () => {
          assertTransferOwner(
            { owner: 'bob' },
            { clientId: 'alice' },
            isTransferOwner,
            createHttpError,
          );
        },
        (err) => {
          assert.equal(err.httpStatus, 403);
          assert.equal(err.message, TRANSFER_FORBIDDEN_ERROR);
          return true;
        },
      );
    });
  });

  describe('cleanupBatchUploadFiles', () => {
    it('enforces path containment for skipped vs non-skipped files and respects uploadsRoot overrides', async () => {
      const baseDir = path.resolve('/tmp/airbridge-cleanup-unit');
      const activeUploadsDir = path.join(baseDir, 'uploads');
      const altUploadsDir = path.join(baseDir, 'alt-uploads');
      const safeChunksDir = path.join(baseDir, 'chunks');
      const siblingPrefixDir = path.join(baseDir, 'uploads-evil');

      const unlinked = [];
      const fsPromises = {
        async unlink(targetPath) {
          unlinked.push(targetPath);
        },
      };

      const validUploadPath = path.join(activeUploadsDir, 'nested', 'good.txt');
      const escapedUploadPath = path.join(siblingPrefixDir, 'escape.txt');
      const overrideUploadPath = path.join(altUploadsDir, 'custom.txt');
      const skippedInChunksPath = path.join(safeChunksDir, 'skip-temp.tmp');
      const skippedInUploadsPath = path.join(
        activeUploadsDir,
        'existing-keep.txt',
      );
      const skippedOutsideChunksPath = path.join(
        baseDir,
        'chunks-evil',
        'outside.tmp',
      );

      const metaMap = new Map([
        [path.resolve(overrideUploadPath), { uploadsRoot: altUploadsDir }],
        ['skip-in-chunks.tmp', { skipped: true }],
        ['skip-in-uploads.txt', { skipped: true }],
        ['skip-outside-chunks.tmp', { skipped: true }],
      ]);

      await cleanupBatchUploadFiles(
        [
          null,
          { filename: 'no-path.txt' },
          { filename: 'good.txt', path: validUploadPath },
          { filename: 'escape.txt', path: escapedUploadPath },
          { filename: 'custom.txt', path: overrideUploadPath },
          { filename: 'skip-in-chunks.tmp', path: skippedInChunksPath },
          { filename: 'skip-in-uploads.txt', path: skippedInUploadsPath },
          {
            filename: 'skip-outside-chunks.tmp',
            path: skippedOutsideChunksPath,
          },
        ],
        {
          metaMap,
          activeUploadsDir,
          safeChunksDir,
          fsPromises,
        },
      );

      assert.deepEqual(
        unlinked.sort(),
        [
          path.resolve(validUploadPath),
          path.resolve(overrideUploadPath),
          path.resolve(skippedInChunksPath),
        ].sort(),
      );
    });

    it('unlinks real temporary files on disk and swallows unlink errors', async () => {
      const tmpRoot = await fs.promises.mkdtemp(
        path.join(os.tmpdir(), 'airbridge-batch-cleanup-'),
      );
      const uploadsDir = path.join(tmpRoot, 'uploads');
      const chunksDir = path.join(tmpRoot, 'chunks');
      const outsideDir = path.join(tmpRoot, 'outside');
      await Promise.all([
        fs.promises.mkdir(uploadsDir, { recursive: true }),
        fs.promises.mkdir(chunksDir, { recursive: true }),
        fs.promises.mkdir(outsideDir, { recursive: true }),
      ]);

      const uploadedFile = path.join(uploadsDir, 'temp.txt');
      const skippedChunkFile = path.join(chunksDir, 'skipped.tmp');
      const preservedExistingFile = path.join(uploadsDir, 'existing.txt');
      const outsideFile = path.join(outsideDir, 'keep.txt');
      const missingFile = path.join(uploadsDir, 'already-gone.txt');

      await Promise.all([
        fs.promises.writeFile(uploadedFile, 'data'),
        fs.promises.writeFile(skippedChunkFile, 'tmp'),
        fs.promises.writeFile(preservedExistingFile, 'original'),
        fs.promises.writeFile(outsideFile, 'outside'),
      ]);

      const metaMap = new Map([
        ['skipped.tmp', { skipped: true }],
        ['existing.txt', { skipped: true }],
      ]);

      try {
        await cleanupBatchUploadFiles(
          [
            { filename: 'temp.txt', path: uploadedFile },
            { filename: 'skipped.tmp', path: skippedChunkFile },
            { filename: 'existing.txt', path: preservedExistingFile },
            { filename: 'keep.txt', path: outsideFile },
            { filename: 'already-gone.txt', path: missingFile },
          ],
          {
            metaMap,
            activeUploadsDir: uploadsDir,
            safeChunksDir: chunksDir,
          },
        );

        assert.equal(fs.existsSync(uploadedFile), false);
        assert.equal(fs.existsSync(skippedChunkFile), false);
        assert.equal(fs.existsSync(preservedExistingFile), true);
        assert.equal(fs.existsSync(outsideFile), true);
      } finally {
        await fs.promises.rm(tmpRoot, { recursive: true, force: true });
      }
    });
  });

  describe('writeBuffersFully', () => {
    it('exports DIRECT_WRITE_BATCH_BYTES as 1 MiB', () => {
      assert.equal(DIRECT_WRITE_BATCH_BYTES, 1024 * 1024);
    });

    it('writes all buffers in a single writev call when fully accepted', async () => {
      const calls = [];
      const fileHandle = {
        async writev(buffers, offset) {
          const combined = Buffer.concat(buffers);
          calls.push({ data: combined.toString('utf8'), offset });
          return { bytesWritten: combined.length };
        },
      };

      await writeBuffersFully(
        fileHandle,
        [Buffer.from('hello '), Buffer.from('world')],
        128,
      );

      assert.deepEqual(calls, [{ data: 'hello world', offset: 128 }]);
    });

    it('retries partial writev calls across buffer boundaries and mid-buffer offsets', async () => {
      const written = [];
      const stepLimits = [2, 3, 4, 10];
      let stepIdx = 0;

      const fileHandle = {
        async writev(buffers, offset) {
          const combined = Buffer.concat(buffers);
          const limit = stepLimits[stepIdx++] ?? combined.length;
          const n = Math.min(limit, combined.length);
          written.push({
            offset,
            chunk: combined.subarray(0, n).toString('utf8'),
          });
          return { bytesWritten: n };
        },
      };

      await writeBuffersFully(
        fileHandle,
        [Buffer.from('abc'), Buffer.from('defg'), Buffer.from('hij')],
        10,
      );

      assert.deepEqual(written, [
        { offset: 10, chunk: 'ab' },
        { offset: 12, chunk: 'cde' },
        { offset: 15, chunk: 'fghi' },
        { offset: 19, chunk: 'j' },
      ]);
    });

    it('throws when writev reports zero bytes written', async () => {
      const fileHandle = {
        async writev() {
          return { bytesWritten: 0 };
        },
      };

      await assert.rejects(
        () => writeBuffersFully(fileHandle, [Buffer.from('abc')], 0),
        /Short write to destination file/,
      );
    });
  });

  describe('streamChunksToFileHandle', () => {
    function createMockFileHandle() {
      const writes = [];
      return {
        writes,
        async writev(buffers, offset) {
          const data = Buffer.concat(buffers);
          writes.push({ offset, data: data.toString('utf8') });
          return { bytesWritten: data.length };
        },
      };
    }

    it('flushes batches at batchBytes and performs trailing flush with baseOffset', async () => {
      const fileHandle = createMockFileHandle();
      const stream = Readable.from([
        Buffer.from('aa'),
        Buffer.from('bbb'),
        Buffer.from('cc'),
        Buffer.from('ddd'),
        Buffer.from('e'),
      ]);

      const result = await streamChunksToFileHandle({
        stream,
        fileHandle,
        baseOffset: 100,
        maxAllowedBytes: 32,
        batchBytes: 5,
      });

      assert.deepEqual(result, { bytesWritten: 11, oversized: false });
      assert.deepEqual(fileHandle.writes, [
        { offset: 100, data: 'aabbb' },
        { offset: 105, data: 'ccddd' },
        { offset: 110, data: 'e' },
      ]);
    });

    it('handles an empty stream without calling writev', async () => {
      const fileHandle = createMockFileHandle();
      const stream = Readable.from([]);

      const result = await streamChunksToFileHandle({
        stream,
        fileHandle,
        baseOffset: 0,
        maxAllowedBytes: 16,
        batchBytes: 4,
      });

      assert.deepEqual(result, { bytesWritten: 0, oversized: false });
      assert.deepEqual(fileHandle.writes, []);
    });

    it('marks oversized, drops pending buffers, and drains remaining chunks without trailing flush', async () => {
      const fileHandle = createMockFileHandle();
      let consumed = 0;
      async function* chunks() {
        for (const buf of [
          Buffer.from('1234'),
          Buffer.from('56'),
          Buffer.from('7890'),
          Buffer.from('xy'),
        ]) {
          consumed++;
          yield buf;
        }
      }

      const result = await streamChunksToFileHandle({
        stream: chunks(),
        fileHandle,
        baseOffset: 50,
        maxAllowedBytes: 7,
        batchBytes: 4,
      });

      assert.equal(consumed, 4);
      assert.deepEqual(result, { bytesWritten: 6, oversized: true });
      assert.deepEqual(fileHandle.writes, [{ offset: 50, data: '1234' }]);
    });

    it('skips writes and trailing flush when stream is truncated', async () => {
      const fileHandle = createMockFileHandle();
      let truncated = false;
      let consumed = 0;

      async function* chunks() {
        consumed++;
        yield Buffer.from('ab');
        truncated = true;
        consumed++;
        yield Buffer.from('cd');
      }

      const result = await streamChunksToFileHandle({
        stream: chunks(),
        fileHandle,
        baseOffset: 0,
        maxAllowedBytes: 10,
        batchBytes: 10,
        isTruncated: () => truncated,
      });

      assert.equal(consumed, 2);
      assert.deepEqual(result, { bytesWritten: 2, oversized: false });
      assert.deepEqual(fileHandle.writes, []);
    });

    it('short-circuits writes and trailing flush when aborted mid-stream', async () => {
      const fileHandle = createMockFileHandle();
      let aborted = false;
      let consumed = 0;

      async function* chunks() {
        consumed++;
        yield Buffer.from('abcd');
        consumed++;
        yield Buffer.from('ef');
        aborted = true;
        consumed++;
        yield Buffer.from('gh');
      }

      const result = await streamChunksToFileHandle({
        stream: chunks(),
        fileHandle,
        baseOffset: 20,
        maxAllowedBytes: 20,
        batchBytes: 4,
        isAborted: () => aborted,
      });

      assert.equal(consumed, 3);
      assert.deepEqual(result, { bytesWritten: 6, oversized: false });
      assert.deepEqual(fileHandle.writes, [{ offset: 20, data: 'abcd' }]);
    });
  });

  describe('recordCompletedParallelTransfer', () => {
    it('stores the exact 12-field completed record and deletes the active transfer', () => {
      const completedTransfers = new Map();
      const activeTransfers = new Map([['file_1234', { placeholder: true }]]);
      const transfer = {
        clientIp: '127.0.0.1',
        ownerIp: '127.0.0.1',
        isHost: true,
        deviceId: 'dev-1',
        sessionId: 'sess-1',
        filename: 'report.pdf',
        totalChunks: 4,
        chunkSize: 1048576,
        requestedRelativePath: 'docs/report.pdf',
        fileSize: 3500000,
      };
      const file = { name: 'report.pdf', size: 3500000 };

      const record = recordCompletedParallelTransfer({
        safeFileId: 'file_1234',
        transfer,
        file,
        completedTransfers,
        activeTransfers,
        completedAt: 1700000000000,
      });

      const expected = {
        clientIp: '127.0.0.1',
        ownerIp: '127.0.0.1',
        isHost: true,
        deviceId: 'dev-1',
        sessionId: 'sess-1',
        filename: 'report.pdf',
        totalChunks: 4,
        chunkSize: 1048576,
        relativePath: 'docs/report.pdf',
        fileSize: 3500000,
        file,
        completedAt: 1700000000000,
      };

      assert.deepEqual(record, expected);
      assert.deepEqual(Object.keys(record), Object.keys(expected));
      assert.equal(completedTransfers.get('file_1234'), record);
      assert.equal(activeTransfers.has('file_1234'), false);
    });

    it('defaults completedAt to a current timestamp when omitted', () => {
      const completedTransfers = new Map();
      const activeTransfers = new Map([['file_5678', {}]]);
      const before = Date.now();

      const record = recordCompletedParallelTransfer({
        safeFileId: 'file_5678',
        transfer: {
          clientIp: '10.0.0.2',
          ownerIp: '10.0.0.2',
          isHost: false,
          deviceId: null,
          sessionId: null,
          filename: 'photo.jpg',
          totalChunks: 1,
          chunkSize: 512,
          requestedRelativePath: 'photo.jpg',
          fileSize: 512,
        },
        file: { name: 'photo.jpg', size: 512 },
        completedTransfers,
        activeTransfers,
      });

      const after = Date.now();
      assert.equal(typeof record.completedAt, 'number');
      assert.ok(record.completedAt >= before && record.completedAt <= after);
      assert.equal(activeTransfers.has('file_5678'), false);
    });
  });

  describe('buildEmptyParallelStatusPayload', () => {
    it('returns the exact 8-field payload for aborted=false by default', () => {
      const payload = buildEmptyParallelStatusPayload();
      assert.deepEqual(payload, {
        exists: false,
        completed: false,
        aborted: false,
        receivedChunks: [],
        totalChunks: 0,
        chunkSize: 0,
        fileSize: null,
        paused: false,
      });
      assert.equal(Object.keys(payload).length, 8);
    });

    it('returns aborted=true when requested and returns a fresh receivedChunks array per call', () => {
      const abortedPayload = buildEmptyParallelStatusPayload({ aborted: true });
      const missingPayload = buildEmptyParallelStatusPayload({
        aborted: false,
      });

      assert.deepEqual(abortedPayload, {
        exists: false,
        completed: false,
        aborted: true,
        receivedChunks: [],
        totalChunks: 0,
        chunkSize: 0,
        fileSize: null,
        paused: false,
      });
      assert.notEqual(
        abortedPayload.receivedChunks,
        missingPayload.receivedChunks,
      );
    });
  });
});
