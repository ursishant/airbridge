import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildStoredZipBlob,
  crc32Update,
  DEFAULT_BATCH_ZIP_NAME,
  DirectDropBatchCollector,
  resolveBatchZipFilename,
  shouldBundleDirectBatch,
} from '../src/utils/directDropZip.ts';

interface ParsedZipEntry {
  filename: string;
  method: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  data: Uint8Array;
}

/**
 * Minimal ZIP parser used by unit tests to verify local file headers,
 * central directory entries, EOCD record, CRC-32 checksums, and store-mode payloads.
 */
async function parseZipBlob(blob: Blob): Promise<ParsedZipEntry[]> {
  const buf = new Uint8Array(await blob.arrayBuffer());
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);

  // Locate End of Central Directory (EOCD) at end of buffer
  const eocdOffset = buf.byteLength - 22;
  assert.equal(view.getUint32(eocdOffset, true), 0x06054b50, 'Expected EOCD signature');
  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);
  assert.equal(cdOffset + cdSize, eocdOffset, 'Central directory must end at EOCD');

  const decoder = new TextDecoder('utf-8');
  const entries: ParsedZipEntry[] = [];
  let cursor = cdOffset;

  for (let i = 0; i < totalEntries; i += 1) {
    assert.equal(view.getUint32(cursor, true), 0x02014b50, 'Expected CD header signature');
    const method = view.getUint16(cursor + 10, true);
    const crc32 = view.getUint32(cursor + 16, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const localOffset = view.getUint32(cursor + 42, true);
    const filename = decoder.decode(buf.subarray(cursor + 46, cursor + 46 + nameLen));
    cursor += 46 + nameLen + extraLen + commentLen;

    // Verify matching Local File Header
    assert.equal(view.getUint32(localOffset, true), 0x04034b50, 'Expected LFH signature');
    assert.equal(view.getUint16(localOffset + 8, true), method);
    assert.equal(view.getUint32(localOffset + 14, true), crc32);
    assert.equal(view.getUint32(localOffset + 18, true), compressedSize);
    assert.equal(view.getUint32(localOffset + 22, true), uncompressedSize);
    const lfhNameLen = view.getUint16(localOffset + 26, true);
    const lfhExtraLen = view.getUint16(localOffset + 28, true);
    const lfhName = decoder.decode(buf.subarray(localOffset + 30, localOffset + 30 + lfhNameLen));
    assert.equal(lfhName, filename);

    const dataStart = localOffset + 30 + lfhNameLen + lfhExtraLen;
    const data = buf.subarray(dataStart, dataStart + compressedSize);
    assert.equal(crc32Update(0, data), crc32, `CRC-32 mismatch for ${filename}`);

    entries.push({ filename, method, crc32, compressedSize, uncompressedSize, data });
  }

  return entries;
}

describe('directDropZip store-mode ZIP builder & receiver collector', () => {
  it('builds a valid store-mode ZIP preserving nested folders and identical basenames in separate directories', async () => {
    const encoder = new TextEncoder();
    const { blob, entryPaths } = await buildStoredZipBlob([
      {
        relativePath: 'design-kit/light/logo.svg',
        name: 'logo.svg',
        blob: new Blob([encoder.encode('<svg>light</svg>')]),
      },
      {
        relativePath: 'design-kit/dark/logo.svg',
        name: 'logo.svg',
        blob: new Blob([encoder.encode('<svg>dark</svg>')]),
      },
      {
        relativePath: 'design-kit/README.md',
        name: 'README.md',
        blob: new Blob([encoder.encode('# Design Kit\n')]),
      },
    ]);

    assert.equal(blob.type, 'application/zip');
    assert.deepEqual(entryPaths, [
      'design-kit/light/logo.svg',
      'design-kit/dark/logo.svg',
      'design-kit/README.md',
    ]);

    const parsed = await parseZipBlob(blob);
    assert.equal(parsed.length, 3);
    for (const entry of parsed) {
      assert.equal(entry.method, 0, 'Entries must use store mode (method 0)');
    }
    const decoder = new TextDecoder();
    assert.equal(parsed[0].filename, 'design-kit/light/logo.svg');
    assert.equal(decoder.decode(parsed[0].data), '<svg>light</svg>');
    assert.equal(parsed[1].filename, 'design-kit/dark/logo.svg');
    assert.equal(decoder.decode(parsed[1].data), '<svg>dark</svg>');
    assert.equal(parsed[2].filename, 'design-kit/README.md');
    assert.equal(decoder.decode(parsed[2].data), '# Design Kit\n');
  });

  it('strips path traversal, Windows drive prefixes, and control characters and deduplicates colliding paths', async () => {
    const { blob, entryPaths } = await buildStoredZipBlob([
      {
        relativePath: '../../etc/passwd',
        name: 'passwd',
        blob: new Blob(['first']),
      },
      {
        relativePath: 'C:\\secret\\sub\\doc.txt',
        name: 'doc.txt',
        blob: new Blob(['one']),
      },
      {
        relativePath: '/secret/sub/doc.txt',
        name: 'doc.txt',
        blob: new Blob(['two']),
      },
      {
        relativePath: 'secret/sub\r\n/DOC.TXT',
        name: 'DOC.TXT',
        blob: new Blob(['three']),
      },
    ]);

    assert.deepEqual(entryPaths, [
      'etc/passwd',
      'secret/sub/doc.txt',
      'secret/sub/doc (2).txt',
      'secret/sub/DOC (3).TXT',
    ]);

    const parsed = await parseZipBlob(blob);
    for (const entry of parsed) {
      assert.ok(!entry.filename.includes('..'), `Traversal segment leaked: ${entry.filename}`);
      assert.ok(!entry.filename.startsWith('/'), `Absolute path leaked: ${entry.filename}`);
      assert.ok(!/^[a-zA-Z]:/.test(entry.filename), `Drive prefix leaked: ${entry.filename}`);
    }
    const decoder = new TextDecoder();
    assert.equal(decoder.decode(parsed[1].data), 'one');
    assert.equal(decoder.decode(parsed[2].data), 'two');
    assert.equal(decoder.decode(parsed[3].data), 'three');
  });

  it('decides ZIP bundling vs single flat direct download and names archives cleanly', () => {
    assert.equal(shouldBundleDirectBatch([{ name: 'photo.jpg', relativePath: 'photo.jpg' }]), false);
    assert.equal(shouldBundleDirectBatch([{ name: 'photo.jpg', relativePath: 'album/photo.jpg' }]), true);
    assert.equal(
      shouldBundleDirectBatch([
        { name: 'a.txt', relativePath: 'a.txt' },
        { name: 'b.txt', relativePath: 'b.txt' },
      ]),
      true
    );

    assert.equal(
      resolveBatchZipFilename(['design-kit/a.png', 'design-kit/sub/b.png']),
      'design-kit.zip'
    );
    assert.equal(
      resolveBatchZipFilename(['a.png', 'b.png']),
      DEFAULT_BATCH_ZIP_NAME
    );
    assert.equal(
      resolveBatchZipFilename(['a.png', 'b.png'], 'my-folder'),
      'my-folder.zip'
    );
  });

  it('enforces the memory guard upfront and mid-batch by falling back to individual downloads', async () => {
    const upfront = new DirectDropBatchCollector({
      batchId: 'b_large',
      expectedCount: 2,
      expectedBytes: 200,
      maxBytes: 100,
    });
    assert.equal(upfront.isFallbackIndividual(), true);
    const resUpfront = upfront.addFile({
      fileId: 'f1',
      name: 'big.bin',
      relativePath: 'kit/big.bin',
      blob: new Blob([new Uint8Array(60)]),
    });
    assert.equal(resUpfront.action, 'fallback_individual');
    assert.equal(resUpfront.flushFiles.length, 1);

    // Mid-batch overflow flushes previously collected files plus the overflowing file
    const mid = new DirectDropBatchCollector({
      batchId: 'b_mid',
      expectedCount: 2,
      expectedBytes: 80,
      maxBytes: 100,
    });
    assert.equal(mid.isFallbackIndividual(), false);
    const first = mid.addFile({
      fileId: 'f1',
      name: 'part1.bin',
      relativePath: 'kit/part1.bin',
      blob: new Blob([new Uint8Array(60)]),
    });
    assert.equal(first.action, 'collected');
    const second = mid.addFile({
      fileId: 'f2',
      name: 'part2.bin',
      relativePath: 'kit/part2.bin',
      blob: new Blob([new Uint8Array(60)]),
    });
    assert.equal(second.action, 'fallback_individual');
    assert.equal(second.flushFiles.length, 2);
    assert.equal(mid.isFallbackIndividual(), true);
    assert.equal(await mid.buildZipArchive(), null);
  });
});
