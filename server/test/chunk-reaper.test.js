const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { cleanupAbandonedChunks, computeFileSha256 } = require('../lib/chunkReaper');

describe('Chunk Reaper & File Checksum Verification', () => {
  it('computes accurate SHA-256 checksum for empty, text, and multi-chunk binary contents', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-sha-'));
    try {
      const emptyFile = path.join(tempDir, 'empty.bin');
      fs.writeFileSync(emptyFile, Buffer.alloc(0));
      assert.equal(
        await computeFileSha256(emptyFile),
        'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
      );

      const textPayload = 'Hello AirBridge Secure Transfer!';
      const tempFile = path.join(tempDir, 'payload.bin');
      fs.writeFileSync(tempFile, textPayload);
      const expectedTextHash = crypto.createHash('sha256').update(textPayload).digest('hex');
      assert.equal(await computeFileSha256(tempFile), expectedTextHash);

      const binaryPayload = Buffer.alloc(256 * 1024);
      for (let i = 0; i < binaryPayload.length; i++) {
        binaryPayload[i] = (i * 29 + 7) & 0xff;
      }
      const binaryFile = path.join(tempDir, 'large.bin');
      fs.writeFileSync(binaryFile, binaryPayload);
      const expectedBinaryHash = crypto.createHash('sha256').update(binaryPayload).digest('hex');
      assert.equal(await computeFileSha256(binaryFile), expectedBinaryHash);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('cleans up abandoned chunks older than TTL while keeping recent ones', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-chunks-test-'));

    const staleChunk = path.join(tempDir, 'chunk_stale.tmp');
    const freshChunk = path.join(tempDir, 'chunk_fresh.tmp');

    fs.writeFileSync(staleChunk, 'stale-data');
    fs.writeFileSync(freshChunk, 'fresh-data');

    // Backdate staleChunk by 3 hours
    const threeHoursAgo = (Date.now() - 3 * 60 * 60 * 1000) / 1000;
    fs.utimesSync(staleChunk, threeHoursAgo, threeHoursAgo);

    const { cleaned } = cleanupAbandonedChunks(tempDir, 2 * 60 * 60 * 1000);
    assert.equal(cleaned, 1);
    assert.equal(fs.existsSync(staleChunk), false);
    assert.equal(fs.existsSync(freshChunk), true);

    fs.rmSync(tempDir, { recursive: true, force: true });
  });
});
