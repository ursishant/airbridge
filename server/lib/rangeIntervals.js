const DEFAULT_MAX_RANGE_INTERVALS = 4096;

function isValidClosedRange(start, end) {
  return (
    Number.isSafeInteger(start) &&
    Number.isSafeInteger(end) &&
    start >= 0 &&
    end >= start
  );
}

/**
 * Returns the smallest index `i` in `intervals` where `intervals[i][0] >= start`,
 * or `intervals.length` if all intervals start strictly before `start`.
 *
 * @param {Array<[number, number]>} intervals Sorted, disjoint closed intervals
 * @param {number} start
 * @returns {number}
 */
function lowerBoundByStart(intervals, start) {
  let lo = 0;
  let hi = intervals.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (intervals[mid][0] < start) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

/**
 * Checks whether closed interval `[start, end]` overlaps any interval in a
 * sorted, disjoint interval array in O(log K) time.
 *
 * @param {Array<[number, number]>} intervals
 * @param {number} start
 * @param {number} end
 * @returns {boolean}
 */
function hasOverlappingRange(intervals, start, end) {
  if (!Array.isArray(intervals) || intervals.length === 0) return false;
  if (!isValidClosedRange(start, end)) return false;

  const idx = lowerBoundByStart(intervals, start);
  if (idx > 0 && intervals[idx - 1][1] >= start) {
    return true;
  }
  if (idx < intervals.length && intervals[idx][0] <= end) {
    return true;
  }
  return false;
}

/**
 * Inserts closed interval `[start, end]` into a sorted, disjoint interval array
 * if and only if it does not overlap any existing interval and does not exceed
 * `maxIntervals` disjoint intervals. Immediately coalesces touching neighbors
 * where `prevEnd + 1 === start` or `end + 1 === nextStart`.
 *
 * @param {Array<[number, number]>} intervals
 * @param {number} start
 * @param {number} end
 * @param {number} [maxIntervals=DEFAULT_MAX_RANGE_INTERVALS]
 * @returns {boolean} true if inserted/coalesced, false if invalid, overlapping, or over cap
 */
function insertRangeInterval(
  intervals,
  start,
  end,
  maxIntervals = DEFAULT_MAX_RANGE_INTERVALS,
) {
  if (!Array.isArray(intervals) || !isValidClosedRange(start, end)) {
    return false;
  }

  const limit =
    Number.isInteger(maxIntervals) && maxIntervals >= 0
      ? maxIntervals
      : DEFAULT_MAX_RANGE_INTERVALS;

  const idx = lowerBoundByStart(intervals, start);

  if (idx > 0 && intervals[idx - 1][1] >= start) {
    return false;
  }
  if (idx < intervals.length && intervals[idx][0] <= end) {
    return false;
  }

  const touchesLeft = idx > 0 && intervals[idx - 1][1] + 1 === start;
  const touchesRight =
    idx < intervals.length &&
    end < Number.MAX_SAFE_INTEGER &&
    end + 1 === intervals[idx][0];

  if (touchesLeft && touchesRight) {
    intervals[idx - 1][1] = intervals[idx][1];
    intervals.splice(idx, 1);
    return true;
  }

  if (touchesLeft) {
    intervals[idx - 1][1] = end;
    return true;
  }

  if (touchesRight) {
    intervals[idx][0] = start;
    return true;
  }

  if (intervals.length >= limit) {
    return false;
  }

  intervals.splice(idx, 0, [start, end]);
  return true;
}

/**
 * Removes an exact closed sub-interval `[start, end]` from a sorted, disjoint
 * interval array by deleting, trimming, or splitting the containing interval.
 * Returns `false` without mutating `intervals` if `[start, end]` is not fully
 * contained within a single stored interval.
 *
 * @param {Array<[number, number]>} intervals
 * @param {number} start
 * @param {number} end
 * @returns {boolean}
 */
function subtractRangeInterval(intervals, start, end) {
  if (
    !Array.isArray(intervals) ||
    intervals.length === 0 ||
    !isValidClosedRange(start, end)
  ) {
    return false;
  }

  const idx = lowerBoundByStart(intervals, start);
  let candidate = -1;
  if (idx < intervals.length && intervals[idx][0] === start) {
    candidate = idx;
  } else if (idx > 0) {
    candidate = idx - 1;
  }

  if (candidate === -1) {
    return false;
  }

  const target = intervals[candidate];
  const iStart = target[0];
  const iEnd = target[1];
  if (iStart > start || iEnd < end) {
    return false;
  }

  if (iStart === start && iEnd === end) {
    intervals.splice(candidate, 1);
  } else if (iStart === start) {
    target[0] = end + 1;
  } else if (iEnd === end) {
    target[1] = start - 1;
  } else {
    target[1] = start - 1;
    intervals.splice(candidate + 1, 0, [end + 1, iEnd]);
  }
  return true;
}

module.exports = {
  DEFAULT_MAX_RANGE_INTERVALS,
  hasOverlappingRange,
  insertRangeInterval,
  subtractRangeInterval,
};
