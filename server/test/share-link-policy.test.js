'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  EXPIRY_PRESETS_MS,
  EXPIRY_PRESET_KEYS,
  DEFAULT_EXPIRY_KEY,
  MIN_EXPIRY_MS,
  MAX_EXPIRY_MS,
  MIN_DOWNLOAD_LIMIT,
  MAX_DOWNLOAD_LIMIT,
  normalizeMaxDownloads,
} = require('../lib/shareLinkPolicy');
const { CLI_SPEC } = require('../../bin/lib/args');
const { VALID_QR_EXPIRE_PRESETS } = require('../../bin/lib/qr');

describe('shared shareLinkPolicy module', () => {
  it('exports expected expiry presets, default, and download limit bounds', () => {
    assert.deepEqual(EXPIRY_PRESET_KEYS, ['15m', '1h', '24h', '3d', '7d']);
    assert.equal(DEFAULT_EXPIRY_KEY, '1h');
    assert.equal(MIN_EXPIRY_MS, 60 * 1000);
    assert.equal(MAX_EXPIRY_MS, 7 * 24 * 60 * 60 * 1000);
    assert.equal(EXPIRY_PRESETS_MS['3d'], 3 * 24 * 60 * 60 * 1000);
    assert.equal(EXPIRY_PRESETS_MS['7d'], 7 * 24 * 60 * 60 * 1000);
    assert.equal(MIN_DOWNLOAD_LIMIT, 1);
    assert.equal(MAX_DOWNLOAD_LIMIT, 1000);
  });

  it('keeps CLI args and QR helper in sync with shared expiry presets', () => {
    const expireOption = CLI_SPEC.options.find((opt) =>
      opt.flags.includes('--qr-expire'),
    );
    assert.ok(expireOption);
    assert.deepEqual(expireOption.values, EXPIRY_PRESET_KEYS);
    assert.deepEqual(Array.from(VALID_QR_EXPIRE_PRESETS), EXPIRY_PRESET_KEYS);
  });

  it('validates download limits and singleUse fallback', () => {
    assert.deepEqual(normalizeMaxDownloads(undefined, undefined), {
      ok: true,
      value: null,
    });
    assert.deepEqual(normalizeMaxDownloads(undefined, true), {
      ok: true,
      value: 1,
    });
    assert.deepEqual(normalizeMaxDownloads(undefined, false), {
      ok: true,
      value: null,
    });
    assert.deepEqual(normalizeMaxDownloads(null, true), {
      ok: true,
      value: null,
    });
    assert.deepEqual(normalizeMaxDownloads('', true), {
      ok: true,
      value: null,
    });
    assert.deepEqual(normalizeMaxDownloads(1), { ok: true, value: 1 });
    assert.deepEqual(normalizeMaxDownloads('5'), { ok: true, value: 5 });
    assert.deepEqual(normalizeMaxDownloads(1000), { ok: true, value: 1000 });

    for (const invalid of [0, -1, 1001, 1.5, '0', '1001', '1.5', 'abc', NaN]) {
      const result = normalizeMaxDownloads(invalid);
      assert.equal(result.ok, false, `Expected ${String(invalid)} to fail`);
      assert.match(result.error, /1 and 1000/);
    }
  });
});
