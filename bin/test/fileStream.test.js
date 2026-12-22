'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  writeChunkWithBackpressure,
  openOutputFileStream,
  closeOutputFileStream,
  cleanupOutputFileStream,
} = require('../lib/fileStream');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-file-stream-test-'),
);

after(() => {
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

describe('bin/lib/fileStream helpers', () => {
  describe('writeChunkWithBackpressure', () => {
    it('ignores null, undefined, and empty chunks without calling write', async () => {
      let writeCalls = 0;
      const fakeStream = {
        write() {
          writeCalls += 1;
          return true;
        },
      };

      await writeChunkWithBackpressure(fakeStream, null);
      await writeChunkWithBackpressure(fakeStream, undefined);
      await writeChunkWithBackpressure(fakeStream, Buffer.alloc(0));
      assert.equal(writeCalls, 0);
    });

    it('resolves immediately when stream.write returns true', async () => {
      const written = [];
      const fakeStream = new EventEmitter();
      fakeStream.write = (chunk) => {
        written.push(chunk);
        return true;
      };

      const payload = Buffer.from('hello');
      await writeChunkWithBackpressure(fakeStream, payload);
      assert.deepEqual(written, [payload]);
      assert.equal(fakeStream.listenerCount('drain'), 0);
      assert.equal(fakeStream.listenerCount('error'), 0);
    });

    it('waits for drain when stream.write returns false and cleans up listeners', async () => {
      const fakeStream = new EventEmitter();
      fakeStream.write = () => false;

      let settled = false;
      const pending = writeChunkWithBackpressure(
        fakeStream,
        Buffer.from('backpressure'),
      ).then(() => {
        settled = true;
      });

      await Promise.resolve();
      assert.equal(settled, false);
      assert.equal(fakeStream.listenerCount('drain'), 1);
      assert.equal(fakeStream.listenerCount('error'), 1);

      fakeStream.emit('drain');
      await pending;

      assert.equal(settled, true);
      assert.equal(fakeStream.listenerCount('drain'), 0);
      assert.equal(fakeStream.listenerCount('error'), 0);
    });

    it('rejects on stream error while waiting for drain and cleans up listeners', async () => {
      const fakeStream = new EventEmitter();
      fakeStream.write = () => false;

      const pending = writeChunkWithBackpressure(
        fakeStream,
        Buffer.from('boom'),
      );
      const expectedErr = new Error('disk full');
      fakeStream.emit('error', expectedErr);

      await assert.rejects(() => pending, expectedErr);
      assert.equal(fakeStream.listenerCount('drain'), 0);
      assert.equal(fakeStream.listenerCount('error'), 0);
    });
  });

  describe('openOutputFileStream and closeOutputFileStream', () => {
    it('creates a new file, writes data, and closes cleanly', async () => {
      const destPath = path.join(TEST_ROOT_DIR, 'created.txt');
      const { fileStream, createdFile } = await openOutputFileStream(
        destPath,
        false,
      );
      assert.equal(createdFile, true);

      await writeChunkWithBackpressure(fileStream, Buffer.from('airbridge'));
      await closeOutputFileStream(fileStream);

      assert.equal(fileStream.listenerCount('finish'), 0);
      assert.equal(fileStream.listenerCount('error'), 0);
      assert.equal(fs.readFileSync(destPath, 'utf8'), 'airbridge');
    });

    it('throws formatted EEXIST error without unlinking existing file when overwrite is false', async () => {
      const destPath = path.join(TEST_ROOT_DIR, 'existing.txt');
      fs.writeFileSync(destPath, 'keep me', 'utf8');

      await assert.rejects(
        () => openOutputFileStream(destPath, false),
        (err) => {
          assert.equal(err.code, 'EEXIST');
          assert.equal(
            err.message,
            `Destination file already exists: ${destPath}. Pass --overwrite to replace it.`,
          );
          return true;
        },
      );

      assert.equal(fs.readFileSync(destPath, 'utf8'), 'keep me');
    });

    it('overwrites existing file when overwrite is true', async () => {
      const destPath = path.join(TEST_ROOT_DIR, 'overwrite.txt');
      fs.writeFileSync(destPath, 'old content', 'utf8');

      const { fileStream, createdFile } = await openOutputFileStream(
        destPath,
        true,
      );
      assert.equal(createdFile, true);

      await writeChunkWithBackpressure(fileStream, Buffer.from('new content'));
      await closeOutputFileStream(fileStream);

      assert.equal(fs.readFileSync(destPath, 'utf8'), 'new content');
    });

    it('propagates non-EEXIST open errors', async () => {
      const destPath = path.join(TEST_ROOT_DIR, 'missing-dir', 'file.txt');

      await assert.rejects(
        () => openOutputFileStream(destPath, false),
        (err) => err && err.code === 'ENOENT',
      );
    });

    it('rejects closeOutputFileStream on error and cleans up listeners', async () => {
      const fakeStream = new EventEmitter();
      const expectedErr = new Error('close failed');
      fakeStream.end = () => {
        fakeStream.emit('error', expectedErr);
      };

      await assert.rejects(
        () => closeOutputFileStream(fakeStream),
        expectedErr,
      );
      assert.equal(fakeStream.listenerCount('finish'), 0);
      assert.equal(fakeStream.listenerCount('error'), 0);
    });
  });

  describe('cleanupOutputFileStream', () => {
    it('destroys the stream and unlinks partial file when createdFile is true and overwrite is false', async () => {
      const destPath = path.join(TEST_ROOT_DIR, 'partial.txt');
      const { fileStream, createdFile } = await openOutputFileStream(
        destPath,
        false,
      );
      await new Promise((resolve, reject) => {
        fileStream.write(Buffer.from('partial'), (err) => {
          if (err) reject(err);
          else resolve();
        });
      });

      const closed = new Promise((resolve) =>
        fileStream.once('close', resolve),
      );
      await cleanupOutputFileStream(fileStream, destPath, {
        createdFile,
        overwrite: false,
      });
      await closed;

      assert.equal(fileStream.destroyed, true);
      assert.equal(fs.existsSync(destPath), false);
    });

    it('destroys the stream without unlinking when overwrite is true', async () => {
      const destPath = path.join(TEST_ROOT_DIR, 'preserve-overwrite.txt');
      const { fileStream, createdFile } = await openOutputFileStream(
        destPath,
        true,
      );
      await new Promise((resolve, reject) => {
        fileStream.write(Buffer.from('keep'), (err) => {
          if (err) reject(err);
          else resolve();
        });
      });

      const closed = new Promise((resolve) =>
        fileStream.once('close', resolve),
      );
      await cleanupOutputFileStream(fileStream, destPath, {
        createdFile,
        overwrite: true,
      });
      await closed;

      assert.equal(fileStream.destroyed, true);
      assert.equal(fs.existsSync(destPath), true);
    });

    it('does not unlink when createdFile is false and ignores missing files', async () => {
      const destPath = path.join(TEST_ROOT_DIR, 'not-created.txt');
      fs.writeFileSync(destPath, 'untouched', 'utf8');

      await cleanupOutputFileStream(null, destPath, {
        createdFile: false,
        overwrite: false,
      });
      assert.equal(fs.readFileSync(destPath, 'utf8'), 'untouched');

      const missingPath = path.join(TEST_ROOT_DIR, 'already-gone.txt');
      await cleanupOutputFileStream(null, missingPath, {
        createdFile: true,
        overwrite: false,
      });
      assert.equal(fs.existsSync(missingPath), false);
    });
  });
});
