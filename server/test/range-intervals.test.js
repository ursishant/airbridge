const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');

const {
  DEFAULT_MAX_RANGE_INTERVALS,
  hasOverlappingRange,
  insertRangeInterval,
  subtractRangeInterval,
} = require('../lib/rangeIntervals');
const {
  consumeShareDownload,
  clearShareLinks,
} = require('../security/shareLinks');

describe('rangeIntervals', () => {
  it('detects overlaps with binary search across sorted disjoint intervals', () => {
    const intervals = [
      [10, 20],
      [30, 40],
      [60, 80],
    ];

    // Non-overlapping gaps and touching boundaries
    assert.equal(hasOverlappingRange(intervals, 0, 9), false);
    assert.equal(hasOverlappingRange(intervals, 21, 29), false);
    assert.equal(hasOverlappingRange(intervals, 41, 59), false);
    assert.equal(hasOverlappingRange(intervals, 81, 100), false);

    // Exact, boundary, partial, enclosed, and spanning overlaps
    assert.equal(hasOverlappingRange(intervals, 10, 20), true);
    assert.equal(hasOverlappingRange(intervals, 0, 10), true);
    assert.equal(hasOverlappingRange(intervals, 20, 25), true);
    assert.equal(hasOverlappingRange(intervals, 15, 18), true);
    assert.equal(hasOverlappingRange(intervals, 25, 35), true);
    assert.equal(hasOverlappingRange(intervals, 35, 65), true);
    assert.equal(hasOverlappingRange(intervals, 0, 100), true);
    assert.equal(hasOverlappingRange([], 0, 10), false);
  });

  it('inserts out-of-order ranges and coalesces left, right, and bridging neighbors', () => {
    const intervals = [];

    assert.equal(insertRangeInterval(intervals, 20, 29), true);
    assert.deepEqual(intervals, [[20, 29]]);

    // Left coalescing (extends existing interval to the right)
    assert.equal(insertRangeInterval(intervals, 30, 39), true);
    assert.deepEqual(intervals, [[20, 39]]);

    // Right coalescing (extends existing interval to the left)
    assert.equal(insertRangeInterval(intervals, 10, 19), true);
    assert.deepEqual(intervals, [[10, 39]]);

    // Disjoint interval to the right
    assert.equal(insertRangeInterval(intervals, 50, 59), true);
    assert.deepEqual(intervals, [
      [10, 39],
      [50, 59],
    ]);

    // Bridging interval merges both neighbors into one
    assert.equal(insertRangeInterval(intervals, 40, 49), true);
    assert.deepEqual(intervals, [[10, 59]]);

    // Disjoint interval at byte 0
    assert.equal(insertRangeInterval(intervals, 0, 0), true);
    assert.deepEqual(intervals, [
      [0, 0],
      [10, 59],
    ]);

    // Overlapping insertions are rejected without mutation
    assert.equal(insertRangeInterval(intervals, 0, 0), false);
    assert.equal(insertRangeInterval(intervals, 5, 10), false);
    assert.equal(insertRangeInterval(intervals, 59, 65), false);
    assert.equal(insertRangeInterval(intervals, 25, 35), false);
    assert.deepEqual(intervals, [
      [0, 0],
      [10, 59],
    ]);
  });

  it('subtracts exact sub-intervals by deleting, trimming prefix/suffix, or splitting middle', () => {
    const intervals = [[0, 99]];

    // Middle split
    assert.equal(subtractRangeInterval(intervals, 40, 59), true);
    assert.deepEqual(intervals, [
      [0, 39],
      [60, 99],
    ]);

    // Prefix trim
    assert.equal(subtractRangeInterval(intervals, 0, 9), true);
    assert.deepEqual(intervals, [
      [10, 39],
      [60, 99],
    ]);

    // Suffix trim
    assert.equal(subtractRangeInterval(intervals, 90, 99), true);
    assert.deepEqual(intervals, [
      [10, 39],
      [60, 89],
    ]);

    // Single-byte middle split
    assert.equal(subtractRangeInterval(intervals, 20, 20), true);
    assert.deepEqual(intervals, [
      [10, 19],
      [21, 39],
      [60, 89],
    ]);

    // Full match delete
    assert.equal(subtractRangeInterval(intervals, 10, 19), true);
    assert.deepEqual(intervals, [
      [21, 39],
      [60, 89],
    ]);

    // Non-contained or already-subtracted ranges return false without mutation
    assert.equal(subtractRangeInterval(intervals, 10, 19), false);
    assert.equal(subtractRangeInterval(intervals, 15, 25), false);
    assert.equal(subtractRangeInterval(intervals, 35, 65), false);
    assert.equal(subtractRangeInterval(intervals, 85, 95), false);
    assert.deepEqual(intervals, [
      [21, 39],
      [60, 89],
    ]);
  });

  it('enforces the disjoint interval cap while still allowing coalescing at the cap', () => {
    assert.equal(DEFAULT_MAX_RANGE_INTERVALS, 4096);
    const cap = 4;
    const intervals = [];

    // Fill to cap with disjoint intervals: [0,0], [2,2], [4,4], [6,6]
    for (let i = 0; i < cap; i++) {
      assert.equal(insertRangeInterval(intervals, i * 2, i * 2, cap), true);
    }
    assert.equal(intervals.length, cap);

    // Another disjoint interval above cap is rejected
    assert.equal(insertRangeInterval(intervals, 100, 100, cap), false);
    assert.equal(intervals.length, cap);

    // Extending an existing interval at cap still succeeds (count remains cap)
    assert.equal(insertRangeInterval(intervals, 7, 8, cap), true);
    assert.equal(intervals.length, cap);
    assert.deepEqual(intervals[3], [6, 8]);

    // Bridging two intervals at cap reduces count below cap
    assert.equal(insertRangeInterval(intervals, 1, 1, cap), true);
    assert.equal(intervals.length, cap - 1);

    // Now a new disjoint interval is accepted again
    assert.equal(insertRangeInterval(intervals, 100, 100, cap), true);
    assert.equal(intervals.length, cap);
  });

  it('coalesces 8,000 contiguous 256 KiB ranges into 1 interval within a bounded time budget', () => {
    const chunkSize = 256 * 1024;
    const count = 8000;
    const intervals = [];

    const t0 = performance.now();
    for (let i = 0; i < count; i++) {
      const start = i * chunkSize;
      const end = start + chunkSize - 1;
      assert.equal(insertRangeInterval(intervals, start, end), true);
    }
    const elapsedMs = performance.now() - t0;

    assert.equal(intervals.length, 1);
    assert.deepEqual(intervals[0], [0, count * chunkSize - 1]);
    assert.ok(
      elapsedMs < 50,
      `Expected 8,000 contiguous coalesced inserts to complete under 50ms, took ${elapsedMs.toFixed(2)}ms`,
    );
  });

  it('keeps consumeShareDownload fast for 8,000 contiguous ranges and rejects disjoint probes past cap', () => {
    clearShareLinks();
    const req = {
      method: 'GET',
      ip: '192.168.1.50',
      socket: { remoteAddress: '192.168.1.50' },
      headers: {},
    };
    const link = {
      id: 'perf-single-use-link',
      singleUse: true,
      downloadCount: 0,
    };
    const chunkSize = 256 * 1024;
    const count = 8000;

    const t0 = performance.now();
    for (let i = 0; i < count; i++) {
      const start = i * chunkSize;
      const end = start + chunkSize - 1;
      assert.equal(consumeShareDownload(req, link, { start, end }), true);
    }
    const elapsedMs = performance.now() - t0;

    assert.equal(link.downloadCount, 1);
    assert.equal(
      consumeShareDownload(req, link, { start: 0, end: chunkSize - 1 }),
      false,
    );
    assert.ok(
      elapsedMs < 100,
      `Expected 8,000 contiguous consumeShareDownload calls under 100ms, took ${elapsedMs.toFixed(2)}ms`,
    );

    // Adversarial non-contiguous probes hit DEFAULT_MAX_RANGE_INTERVALS cap
    const probeLink = {
      id: 'cap-single-use-link',
      singleUse: true,
      downloadCount: 0,
    };
    for (let i = 0; i < DEFAULT_MAX_RANGE_INTERVALS; i++) {
      assert.equal(
        consumeShareDownload(req, probeLink, { start: i * 2, end: i * 2 }),
        true,
      );
    }
    assert.equal(
      consumeShareDownload(req, probeLink, {
        start: DEFAULT_MAX_RANGE_INTERVALS * 2 + 10,
        end: DEFAULT_MAX_RANGE_INTERVALS * 2 + 10,
      }),
      false,
    );
    // Touching an existing interval still coalesces and succeeds
    assert.equal(
      consumeShareDownload(req, probeLink, { start: 1, end: 1 }),
      true,
    );
    clearShareLinks();
  });
});
