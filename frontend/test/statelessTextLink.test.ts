import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  STATELESS_TEXT_MAX_BYTES,
  buildStatelessTextUrl,
  createGuestNoteFile,
  decodeStatelessTextPayload,
  encodeStatelessTextPayload,
  extractSafeOpenableUrl,
  extractStatelessTextFromHash,
  formatGuestNoteFilename,
  getUtf8ByteLength,
} from '../src/utils/statelessTextLink.ts';

describe('statelessTextLink utility', () => {
  it('round-trips ASCII, UTF-8 emoji, CJK, and multiline text via Base64URL', () => {
    const sample = 'https://docs.airbridge.local/v2/setup\n\nHello 🚀 世界 — line 3!\t(ok)';
    const encoded = encodeStatelessTextPayload(sample);
    assert.equal(encoded.ok, true);
    if (!encoded.ok) return;

    assert.ok(!encoded.encoded.includes('+'));
    assert.ok(!encoded.encoded.includes('/'));
    assert.ok(!encoded.encoded.includes('='));
    assert.equal(encoded.byteLength, getUtf8ByteLength(sample));

    const decoded = decodeStatelessTextPayload(encoded.encoded);
    assert.equal(decoded.ok, true);
    if (!decoded.ok) return;

    assert.equal(decoded.text, sample);
    assert.equal(decoded.byteLength, encoded.byteLength);
  });

  it('places payload exclusively in the /s/text#t= URL fragment', () => {
    const urlResult = buildStatelessTextUrl('http://192.168.1.42:5050/', 'https://example.com/demo');
    assert.equal(urlResult.ok, true);
    if (!urlResult.ok) return;

    const parsed = new URL(urlResult.url);
    assert.equal(parsed.pathname, '/s/text');
    assert.equal(parsed.search, '');
    assert.ok(parsed.hash.startsWith('#t='));

    const extracted = extractStatelessTextFromHash(parsed.hash);
    assert.equal(extracted.ok, true);
    if (!extracted.ok) return;
    assert.equal(extracted.text, 'https://example.com/demo');
  });

  it('rejects empty or whitespace-only input', () => {
    const empty = encodeStatelessTextPayload('');
    assert.equal(empty.ok, false);
    if (!empty.ok) {
      assert.equal(empty.reason, 'empty');
    }

    const spaces = encodeStatelessTextPayload('   \n\t  ');
    assert.equal(spaces.ok, false);
    if (!spaces.ok) {
      assert.equal(spaces.reason, 'empty');
    }
  });

  it('accepts exactly 4 KiB UTF-8 payload and rejects payloads over 4 KiB', () => {
    const exact = 'a'.repeat(STATELESS_TEXT_MAX_BYTES);
    const exactResult = encodeStatelessTextPayload(exact);
    assert.equal(exactResult.ok, true);
    if (exactResult.ok) {
      assert.equal(exactResult.byteLength, STATELESS_TEXT_MAX_BYTES);
      const decoded = decodeStatelessTextPayload(exactResult.encoded);
      assert.equal(decoded.ok, true);
      if (decoded.ok) {
        assert.equal(decoded.text, exact);
      }
    }

    const overAscii = 'a'.repeat(STATELESS_TEXT_MAX_BYTES + 1);
    const overResult = encodeStatelessTextPayload(overAscii);
    assert.equal(overResult.ok, false);
    if (!overResult.ok) {
      assert.equal(overResult.reason, 'too_long');
      assert.equal(overResult.byteLength, STATELESS_TEXT_MAX_BYTES + 1);
      assert.equal(overResult.maxBytes, STATELESS_TEXT_MAX_BYTES);
    }

    // Multi-byte UTF-8: 1025 4-byte emoji = 4100 bytes > 4096 bytes
    const overEmoji = '🚀'.repeat(1025);
    const overEmojiResult = encodeStatelessTextPayload(overEmoji);
    assert.equal(overEmojiResult.ok, false);
    if (!overEmojiResult.ok) {
      assert.equal(overEmojiResult.reason, 'too_long');
      assert.equal(overEmojiResult.byteLength, 4100);
    }
  });

  it('handles missing, invalid, and oversized hash payloads safely', () => {
    assert.deepEqual(extractStatelessTextFromHash(''), { ok: false, reason: 'missing' });
    assert.deepEqual(extractStatelessTextFromHash('#foo=bar'), { ok: false, reason: 'missing' });
    assert.deepEqual(extractStatelessTextFromHash('#t='), { ok: false, reason: 'missing' });
    assert.deepEqual(extractStatelessTextFromHash('#t=***invalid***'), { ok: false, reason: 'invalid' });
    // Invalid UTF-8 byte sequence (0xff 0xfe) in Base64URL: __4
    assert.deepEqual(decodeStatelessTextPayload('__4'), { ok: false, reason: 'invalid' });

    const oversizedBytes = new Uint8Array(STATELESS_TEXT_MAX_BYTES + 2).fill(65);
    let binary = '';
    for (let i = 0; i < oversizedBytes.length; i += 1) {
      binary += String.fromCharCode(oversizedBytes[i]);
    }
    const oversizedEncoded = btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    assert.deepEqual(decodeStatelessTextPayload(oversizedEncoded), { ok: false, reason: 'too_long' });
  });

  it('extracts only safe http:// and https:// URLs', () => {
    assert.equal(
      extractSafeOpenableUrl('https://docs.airbridge.local/v2/setup'),
      'https://docs.airbridge.local/v2/setup'
    );
    assert.equal(
      extractSafeOpenableUrl('Check this out: (http://192.168.1.5:5050/test).'),
      'http://192.168.1.5:5050/test'
    );
    assert.equal(extractSafeOpenableUrl('javascript:alert(1)'), null);
    assert.equal(extractSafeOpenableUrl('data:text/html,<script>alert(1)</script>'), null);
    assert.equal(extractSafeOpenableUrl('file:///etc/passwd'), null);
    assert.equal(extractSafeOpenableUrl('ftp://example.com/file.txt'), null);
    assert.equal(extractSafeOpenableUrl('Just a plain text note without links'), null);
  });

  it('packages guest text notes into timestamped UTF-8 .txt File objects', async () => {
    const fixedDate = new Date(2026, 11, 26, 9, 5, 3);
    assert.equal(formatGuestNoteFilename(fixedDate), 'note-20261226-090503.txt');

    const noteText = 'Meet at Gate B4 ✈️\nBring charger.';
    const { file, filename, byteLength } = createGuestNoteFile(noteText, fixedDate);
    assert.equal(filename, 'note-20261226-090503.txt');
    assert.equal(file.name, 'note-20261226-090503.txt');
    assert.equal(file.type, 'text/plain;charset=utf-8');
    assert.equal(byteLength, getUtf8ByteLength(noteText));
    assert.equal(file.size, byteLength);
    assert.equal(await file.text(), noteText);
  });
});
