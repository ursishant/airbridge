import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createServer, type ViteDevServer } from 'vite';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Reference copy of the previous `.slice()`-based ABENC1 decryptor to confirm
 * byte-for-byte wire compatibility with files produced by the updated encryptor.
 */
async function legacyDecryptBufferAesGcm(
  encryptedInput: ArrayBuffer | Uint8Array,
  passphrase: string
): Promise<{ name: string; mimeType: string; bytes: Uint8Array }> {
  const ABENC_MAGIC = new Uint8Array([0x41, 0x42, 0x45, 0x4e, 0x43, 0x31]);
  const HEADER_BYTES = 34;
  const raw = encryptedInput instanceof Uint8Array ? encryptedInput : new Uint8Array(encryptedInput);
  for (let i = 0; i < ABENC_MAGIC.length; i++) {
    assert.equal(raw[i], ABENC_MAGIC[i], 'Legacy magic mismatch');
  }
  const header = raw.slice(0, HEADER_BYTES);
  const salt = raw.slice(6, 22);
  const iv = raw.slice(22, HEADER_BYTES);
  const ciphertext = raw.slice(HEADER_BYTES);

  const baseKey = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(passphrase),
    'PBKDF2',
    false,
    ['deriveKey']
  );
  const key = await crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: 310000, hash: 'SHA-256' },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt']
  );
  const decrypted = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv, additionalData: header, tagLength: 128 },
    key,
    ciphertext
  );
  const plainBytes = new Uint8Array(decrypted);
  const metaLen = new DataView(plainBytes.buffer, plainBytes.byteOffset, 4).getUint32(0, false);
  const meta = JSON.parse(new TextDecoder().decode(plainBytes.slice(4, 4 + metaLen)));
  return {
    name: meta.name,
    mimeType: meta.mimeType,
    bytes: plainBytes.slice(4 + metaLen),
  };
}

describe('E2EE bounded concurrency and zero-copy buffers', () => {
  let vite: ViteDevServer;
  let e2ee: typeof import('../src/utils/e2ee.ts');

  before(async () => {
    vite = await createServer({
      root: new URL('..', import.meta.url).pathname,
      server: { middlewareMode: true, hmr: false },
      appType: 'custom',
      logLevel: 'silent',
    });
    e2ee = (await vite.ssrLoadModule('/src/utils/e2ee.ts')) as typeof import('../src/utils/e2ee.ts');
  });

  after(async () => {
    await vite?.close();
  });

  describe('mapWithConcurrencyLimit', () => {
    it('caps concurrent execution to E2EE_UPLOAD_CONCURRENCY (2) and preserves input order', async () => {
      assert.equal(e2ee.E2EE_UPLOAD_CONCURRENCY, 2);

      const inputs = Array.from({ length: 10 }, (_, idx) => ({
        id: idx,
        // Reverse delays so later items complete faster than earlier items
        delayMs: (10 - idx) * 4,
      }));

      let active = 0;
      let peakActive = 0;

      const results = await e2ee.mapWithConcurrencyLimit(
        inputs,
        e2ee.E2EE_UPLOAD_CONCURRENCY,
        async (item, index) => {
          active++;
          peakActive = Math.max(peakActive, active);
          try {
            await delay(item.delayMs);
            return `item-${item.id}@${index}`;
          } finally {
            active--;
          }
        }
      );

      assert.equal(active, 0);
      assert.equal(peakActive, 2, `Expected peak concurrency of 2, got ${peakActive}`);
      assert.deepEqual(
        results,
        inputs.map((item, idx) => `item-${item.id}@${idx}`)
      );
    });

    it('fails fast on first error and does not start remaining queued items', async () => {
      const started: number[] = [];
      const inputs = [0, 1, 2, 3, 4, 5];

      await assert.rejects(
        () =>
          e2ee.mapWithConcurrencyLimit(inputs, e2ee.E2EE_UPLOAD_CONCURRENCY, async (item) => {
            started.push(item);
            if (item === 0) {
              await delay(5);
              throw new Error('encryption boom on item 0');
            }
            if (item === 1) {
              await delay(20);
              return `ok-${item}`;
            }
            await delay(5);
            return `ok-${item}`;
          }),
        /encryption boom on item 0/
      );

      // Wait for in-flight worker 1 to finish and verify no queued items (2..5) ever started
      await delay(40);
      assert.deepEqual(started, [0, 1]);
    });

    it('handles empty and single-item batches', async () => {
      const empty = await e2ee.mapWithConcurrencyLimit([], 2, async () => 'never');
      assert.deepEqual(empty, []);

      const single = await e2ee.mapWithConcurrencyLimit(['only'], 2, async (x) => x.toUpperCase());
      assert.deepEqual(single, ['ONLY']);
    });
  });

  describe('encryptFileAesGcm & decryptBufferAesGcm', () => {
    it('maintains byte-for-byte ABENC1 compatibility with both new and legacy decryptors', async () => {
      const payload = new Uint8Array(64 * 1024 + 137);
      for (let i = 0; i < payload.length; i++) {
        payload[i] = (i * 31 + 7) & 0xff;
      }
      const sourceFile = new File([payload], 'photo.png', { type: 'image/png' });
      const passphrase = 'correct-horse-battery-staple';

      const encryptedFile = await e2ee.encryptFileAesGcm(sourceFile, passphrase);
      assert.equal(encryptedFile.name, 'photo.png.abenc');
      assert.equal(encryptedFile.type, 'application/octet-stream');

      const encryptedBuf = await encryptedFile.arrayBuffer();
      const encryptedBytes = new Uint8Array(encryptedBuf);
      // Verify 6-byte "ABENC1" magic prefix
      assert.equal(new TextDecoder().decode(encryptedBytes.subarray(0, 6)), 'ABENC1');

      // Decrypt with new zero-copy implementation
      const decrypted = await e2ee.decryptBufferAesGcm(encryptedBuf, passphrase, encryptedFile.name);
      assert.equal(decrypted.name, 'photo.png');
      assert.equal(decrypted.mimeType, 'image/png');
      assert.deepEqual(decrypted.bytes, payload);

      // Verify zero-copy subarray view (offset > 0 inside the decrypted ArrayBuffer)
      assert.ok(decrypted.bytes.byteOffset > 4, 'Expected decrypted.bytes to be a subarray view');
      assert.equal(
        decrypted.bytes.buffer.byteLength,
        decrypted.bytes.byteOffset + decrypted.bytes.byteLength
      );

      // Verify Blob constructed directly from decrypted.bytes contains exact plaintext bytes
      const blob = new Blob([decrypted.bytes], { type: decrypted.mimeType });
      assert.equal(blob.size, payload.byteLength);
      assert.equal(blob.type, 'image/png');
      assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), payload);

      // Verify legacy `.slice()`-based decryptor reads the exact same output
      const legacyDecrypted = await legacyDecryptBufferAesGcm(encryptedBuf, passphrase);
      assert.equal(legacyDecrypted.name, 'photo.png');
      assert.equal(legacyDecrypted.mimeType, 'image/png');
      assert.deepEqual(legacyDecrypted.bytes, payload);
    });

    it('decrypts a Uint8Array subarray with non-zero byteOffset', async () => {
      const payload = new TextEncoder().encode('hello offset subarray');
      const sourceFile = new File([payload], 'note.txt', { type: 'text/plain' });
      const encryptedFile = await e2ee.encryptFileAesGcm(sourceFile, 'secret');
      const encryptedBytes = new Uint8Array(await encryptedFile.arrayBuffer());

      const padded = new Uint8Array(encryptedBytes.byteLength + 24);
      padded.fill(0xaa);
      padded.set(encryptedBytes, 11);
      const view = padded.subarray(11, 11 + encryptedBytes.byteLength);

      const decrypted = await e2ee.decryptBufferAesGcm(view, 'secret');
      assert.equal(decrypted.name, 'note.txt');
      assert.equal(decrypted.mimeType, 'text/plain');
      assert.deepEqual(decrypted.bytes, payload);
    });

    it('preserves .abenc extension without doubling it', async () => {
      const sourceFile = new File([new Uint8Array([1, 2, 3])], 'archive.abenc', {
        type: 'application/octet-stream',
      });
      assert.equal(e2ee.isEncryptedPayloadFilename('archive.ABENC'), true);
      const encryptedFile = await e2ee.encryptFileAesGcm(sourceFile, 'pw');
      assert.equal(encryptedFile.name, 'archive.abenc');
    });

    it('rejects wrong passphrase, tampered bytes, and invalid headers', async () => {
      const sourceFile = new File([new TextEncoder().encode('sensitive')], 'secret.txt', {
        type: 'text/plain',
      });
      const encryptedFile = await e2ee.encryptFileAesGcm(sourceFile, 'right-pass');
      const encryptedBytes = new Uint8Array(await encryptedFile.arrayBuffer());

      await assert.rejects(
        () => e2ee.decryptBufferAesGcm(encryptedBytes, 'wrong-pass'),
        /Incorrect passphrase or tampered encrypted file/
      );

      const tampered = encryptedBytes.slice();
      tampered[tampered.length - 1] ^= 0xff;
      await assert.rejects(
        () => e2ee.decryptBufferAesGcm(tampered, 'right-pass'),
        /Incorrect passphrase or tampered encrypted file/
      );

      const badMagic = encryptedBytes.slice();
      badMagic[0] = 0x00;
      await assert.rejects(
        () => e2ee.decryptBufferAesGcm(badMagic, 'right-pass'),
        /Unsupported encrypted file format/
      );

      await assert.rejects(
        () => e2ee.decryptBufferAesGcm(new Uint8Array(10), 'right-pass'),
        /Invalid or truncated encrypted payload/
      );
    });
  });
});
