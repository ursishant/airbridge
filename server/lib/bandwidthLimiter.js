'use strict';

const { Transform } = require('node:stream');
const { performance } = require('node:perf_hooks');

const MAX_TRANSFER_RATE_LIMIT_BYTES_PER_SEC = 10 * 1024 * 1024 * 1024; // 10 GiB/s
const MIN_SLICE_BYTES = 4 * 1024; // 4 KiB
const MAX_SLICE_BYTES = 1024 * 1024; // 1 MiB
const MAX_BURST_BYTES = 32 * 1024 * 1024; // 32 MiB
const BURST_WINDOW_SEC = 0.25; // 250ms burst window for smooth pacing
const QUEUE_COMPACT_THRESHOLD = 64;

const UNIT_MULTIPLIERS = Object.freeze({
  '': 1,
  b: 1,
  k: 1024,
  kb: 1024,
  kib: 1024,
  m: 1024 * 1024,
  mb: 1024 * 1024,
  mib: 1024 * 1024,
  g: 1024 * 1024 * 1024,
  gb: 1024 * 1024 * 1024,
  gib: 1024 * 1024 * 1024,
});

function createAbortError(message = 'Transfer aborted') {
  const err = new Error(message);
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

/**
 * Parse a human-readable bandwidth rate string or number into integer bytes/sec.
 * Supports plain bytes (e.g. "524288"), "0" (unlimited), and k/m/g suffixes
 * (e.g. "500k", "2m", "1.5M", "1g", "10MB/s").
 */
function parseBandwidthRate(input, label = '--throttle') {
  if (typeof input === 'number') {
    if (
      !Number.isFinite(input) ||
      input < 0 ||
      input > MAX_TRANSFER_RATE_LIMIT_BYTES_PER_SEC
    ) {
      throw new Error(
        `Invalid bandwidth rate for ${label}: ${input} (expected 0 or a positive rate such as 500k, 2m, or 1g)`,
      );
    }
    return Math.round(input);
  }

  if (typeof input !== 'string') {
    throw new Error(
      `Invalid bandwidth rate for ${label}: ${String(input)} (expected e.g. 500k, 2m, or 1g)`,
    );
  }

  const trimmed = input.trim();
  if (!trimmed) {
    throw new Error(
      `Missing bandwidth rate for ${label} (expected e.g. 500k, 2m, or 1g)`,
    );
  }

  const normalized = trimmed.toLowerCase().replace(/\/s$/, '');
  const match = /^(\d+(?:\.\d+)?)\s*([a-z]*)$/.exec(normalized);
  if (!match) {
    throw new Error(
      `Invalid bandwidth rate for ${label}: "${input}" (expected e.g. 500k, 2m, or 1g)`,
    );
  }

  const value = Number(match[1]);
  const unit = match[2];
  const multiplier = Object.prototype.hasOwnProperty.call(
    UNIT_MULTIPLIERS,
    unit,
  )
    ? UNIT_MULTIPLIERS[unit]
    : null;

  if (!Number.isFinite(value) || multiplier === null) {
    throw new Error(
      `Invalid bandwidth rate for ${label}: "${input}" (supported units: b, k, m, g)`,
    );
  }

  if (value === 0) {
    return 0;
  }

  const bytesPerSec = Math.round(value * multiplier);
  if (
    !Number.isFinite(bytesPerSec) ||
    bytesPerSec < 1 ||
    bytesPerSec > MAX_TRANSFER_RATE_LIMIT_BYTES_PER_SEC
  ) {
    throw new Error(
      `Bandwidth rate out of range for ${label}: "${input}" (max 10g)`,
    );
  }

  return bytesPerSec;
}

function normalizeRateBytesPerSec(bytesPerSec) {
  if (bytesPerSec === undefined || bytesPerSec === null || bytesPerSec === 0) {
    return 0;
  }
  const num = Number(bytesPerSec);
  if (!Number.isFinite(num) || num <= 0) {
    return 0;
  }
  return Math.min(MAX_TRANSFER_RATE_LIMIT_BYTES_PER_SEC, Math.floor(num));
}

function computeBurstCapacity(rateBytesPerSec) {
  if (rateBytesPerSec <= 0) return 0;
  // Allow up to 250ms burst, at least 16 KiB (or the 1-second rate if smaller),
  // capped at 32 MiB so high-rate pacing avoids timer quantization loss.
  const quarterSecond = Math.ceil(rateBytesPerSec * BURST_WINDOW_SEC);
  const floor = Math.min(rateBytesPerSec, 16 * 1024);
  return Math.max(floor, Math.min(MAX_BURST_BYTES, quarterSecond));
}

class TokenBucketBandwidthLimiter {
  constructor(bytesPerSec = 0) {
    this._rate = normalizeRateBytesPerSec(bytesPerSec);
    this._burst = computeBurstCapacity(this._rate);
    this._tokens = this._burst;
    this._lastRefillMs = performance.now();
    this._queue = [];
    this._queueHead = 0;
    this._pendingCount = 0;
    this._signalSubs = new WeakMap();
    this._timer = null;
  }

  getRate() {
    return this._rate;
  }

  getSliceSize() {
    if (this._rate <= 0) return MAX_SLICE_BYTES;
    const target = Math.floor(this._rate / 16);
    return Math.max(MIN_SLICE_BYTES, Math.min(MAX_SLICE_BYTES, target));
  }

  setRate(bytesPerSec) {
    const now = performance.now();
    this._refill(now);
    const nextRate = normalizeRateBytesPerSec(bytesPerSec);
    this._rate = nextRate;
    this._burst = computeBurstCapacity(nextRate);

    if (nextRate <= 0) {
      this._tokens = 0;
      this._clearTimer();
      this._resolveAllWaiters();
      return this._rate;
    }

    // Clamp tokens to the new burst capacity and flush/reschedule any queued waiters.
    this._tokens = Math.min(this._tokens, this._burst);
    this._lastRefillMs = now;
    this._drainQueue();
    return this._rate;
  }

  _refill(now) {
    if (this._rate <= 0) {
      this._lastRefillMs = now;
      return;
    }
    const elapsedMs = now - this._lastRefillMs;
    if (elapsedMs > 0) {
      const added = (elapsedMs / 1000) * this._rate;
      this._tokens = Math.min(this._burst, this._tokens + added);
      this._lastRefillMs = now;
    }
  }

  _clearTimer() {
    if (this._timer !== null) {
      clearTimeout(this._timer);
      this._timer = null;
    }
  }

  _compactQueue() {
    if (this._queueHead >= this._queue.length) {
      this._queue.length = 0;
      this._queueHead = 0;
    } else if (
      this._queueHead >= QUEUE_COMPACT_THRESHOLD &&
      this._queueHead * 2 >= this._queue.length
    ) {
      this._queue = this._queue.slice(this._queueHead);
      this._queueHead = 0;
    }
  }

  _peekHead() {
    while (this._queueHead < this._queue.length) {
      const waiter = this._queue[this._queueHead];
      if (!waiter || waiter.cancelled || waiter.settled) {
        this._queue[this._queueHead] = undefined;
        this._queueHead++;
      } else {
        this._compactQueue();
        return waiter;
      }
    }
    this._queue.length = 0;
    this._queueHead = 0;
    return null;
  }

  _dequeueHead() {
    const waiter = this._peekHead();
    if (!waiter) return null;
    this._queue[this._queueHead] = undefined;
    this._queueHead++;
    this._pendingCount--;
    this._compactQueue();
    return waiter;
  }

  _cancelWaiter(waiter) {
    if (!waiter || waiter.cancelled || waiter.settled) return;
    const wasHead = this._peekHead() === waiter;
    waiter.cancelled = true;
    waiter.settled = true;
    this._pendingCount--;
    if (waiter.cleanup) {
      waiter.cleanup();
      waiter.cleanup = null;
    }
    if (this._pendingCount <= 0) {
      this._pendingCount = 0;
      this._queue.length = 0;
      this._queueHead = 0;
      this._clearTimer();
    } else if (wasHead) {
      this._drainQueue();
    }
    waiter.reject(createAbortError());
  }

  _attachAbortSignal(signal, waiter) {
    let sub = this._signalSubs.get(signal);
    if (!sub) {
      sub = {
        waiters: new Set(),
        onAbort: () => {
          this._signalSubs.delete(signal);
          const pending = Array.from(sub.waiters);
          sub.waiters.clear();
          for (let i = 0; i < pending.length; i++) {
            this._cancelWaiter(pending[i]);
          }
        },
      };
      this._signalSubs.set(signal, sub);
      signal.addEventListener('abort', sub.onAbort, { once: true });
    }
    sub.waiters.add(waiter);
    waiter.cleanup = () => {
      sub.waiters.delete(waiter);
    };
  }

  _resolveAllWaiters() {
    while (this._queueHead < this._queue.length) {
      const waiter = this._queue[this._queueHead];
      this._queue[this._queueHead] = undefined;
      this._queueHead++;
      if (!waiter || waiter.cancelled || waiter.settled) continue;
      waiter.settled = true;
      this._pendingCount--;
      if (waiter.cleanup) {
        waiter.cleanup();
        waiter.cleanup = null;
      }
      waiter.resolve();
    }
    this._queue.length = 0;
    this._queueHead = 0;
    this._pendingCount = 0;
  }

  _drainQueue() {
    this._clearTimer();

    if (this._rate <= 0) {
      this._resolveAllWaiters();
      return;
    }

    const now = performance.now();
    this._refill(now);

    while (this._pendingCount > 0) {
      const head = this._peekHead();
      if (!head) break;
      const needed = Math.min(head.bytes, this._burst);
      if (this._tokens >= needed) {
        this._tokens -= needed;
        this._dequeueHead();
        head.settled = true;
        if (head.cleanup) {
          head.cleanup();
          head.cleanup = null;
        }
        head.resolve();
      } else {
        const deficit = needed - this._tokens;
        const waitMs = Math.max(1, Math.ceil((deficit / this._rate) * 1000));
        this._timer = setTimeout(() => {
          this._timer = null;
          this._drainQueue();
        }, waitMs);
        break;
      }
    }
  }

  _consumeSingle(bytes, signal) {
    if (this._rate <= 0 || bytes <= 0) {
      return Promise.resolve();
    }
    if (signal && signal.aborted) {
      return Promise.reject(createAbortError());
    }

    const now = performance.now();
    this._refill(now);
    const needed = Math.min(bytes, this._burst);

    if (this._pendingCount === 0 && this._tokens >= needed) {
      this._tokens -= needed;
      return Promise.resolve();
    }

    return new Promise((resolve, reject) => {
      const waiter = {
        bytes: needed,
        resolve,
        reject,
        cancelled: false,
        settled: false,
        cleanup: null,
      };

      if (signal) {
        this._attachAbortSignal(signal, waiter);
      }

      this._queue.push(waiter);
      this._pendingCount++;
      if (this._pendingCount === 1) {
        this._drainQueue();
      }
    });
  }

  async consume(bytes, signal = null) {
    if (this._rate <= 0 || !bytes || bytes <= 0) {
      return;
    }
    if (signal && signal.aborted) {
      throw createAbortError();
    }

    let remaining = Math.floor(bytes);
    while (remaining > 0 && this._rate > 0) {
      const step = Math.min(remaining, Math.max(1, this._burst));
      await this._consumeSingle(step, signal);
      remaining -= step;
    }
  }

  createThrottleTransform(options = {}) {
    const externalSignal = options && options.signal ? options.signal : null;
    const limiter = this;
    const internalAbort = new AbortController();
    let resumeBackpressure = null;

    const releaseBackpressure = (err) => {
      if (!resumeBackpressure) return;
      const pending = resumeBackpressure;
      resumeBackpressure = null;
      if (err) {
        pending.reject(err);
      } else {
        pending.resolve();
      }
    };

    const waitForRead = () => {
      if (internalAbort.signal.aborted) {
        return Promise.reject(createAbortError());
      }
      return new Promise((resolve, reject) => {
        resumeBackpressure = { resolve, reject };
      });
    };

    const abortInternal = () => {
      if (!internalAbort.signal.aborted) {
        internalAbort.abort();
      }
      releaseBackpressure(createAbortError());
    };

    const onExternalAbort = () => {
      abortInternal();
    };
    if (externalSignal) {
      if (externalSignal.aborted) {
        abortInternal();
      } else {
        externalSignal.addEventListener('abort', onExternalAbort, {
          once: true,
        });
      }
    }

    const cleanupExternal = () => {
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    };

    const transformOptions = {
      read(size) {
        releaseBackpressure();
        Transform.prototype._read.call(this, size);
      },
      transform(chunk, _encoding, callback) {
        if (internalAbort.signal.aborted) {
          callback(createAbortError());
          return;
        }
        if (limiter.getRate() <= 0 || !chunk || chunk.length === 0) {
          callback(null, chunk);
          return;
        }

        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        (async () => {
          let offset = 0;
          while (offset < buf.length) {
            if (internalAbort.signal.aborted) {
              throw createAbortError();
            }
            if (limiter.getRate() <= 0) {
              this.push(offset === 0 ? buf : buf.subarray(offset));
              return;
            }
            const sliceSize = limiter.getSliceSize();
            const end = Math.min(buf.length, offset + sliceSize);
            const slice =
              offset === 0 && end === buf.length
                ? buf
                : buf.subarray(offset, end);
            await limiter.consume(slice.length, internalAbort.signal);
            if (internalAbort.signal.aborted) {
              throw createAbortError();
            }
            const canPush = this.push(slice);
            offset = end;
            if (!canPush && offset < buf.length) {
              await waitForRead();
            }
          }
        })()
          .then(() => callback())
          .catch((err) => {
            if (internalAbort.signal.aborted && this.destroyed) {
              callback();
              return;
            }
            callback(err);
          });
      },
      destroy(err, callback) {
        abortInternal();
        cleanupExternal();
        callback(err);
      },
    };

    if (options && typeof options.highWaterMark === 'number') {
      transformOptions.highWaterMark = options.highWaterMark;
    }
    if (options && typeof options.readableHighWaterMark === 'number') {
      transformOptions.readableHighWaterMark = options.readableHighWaterMark;
    }
    if (options && typeof options.writableHighWaterMark === 'number') {
      transformOptions.writableHighWaterMark = options.writableHighWaterMark;
    }

    const transform = new Transform(transformOptions);

    transform.once('close', () => {
      abortInternal();
      cleanupExternal();
    });

    return transform;
  }

  getPendingCount() {
    return this._pendingCount;
  }

  hasActiveTimer() {
    return this._timer !== null;
  }
}

function createBandwidthLimiter(bytesPerSec = 0) {
  return new TokenBucketBandwidthLimiter(bytesPerSec);
}

module.exports = {
  MAX_TRANSFER_RATE_LIMIT_BYTES_PER_SEC,
  TokenBucketBandwidthLimiter,
  createBandwidthLimiter,
  parseBandwidthRate,
};
