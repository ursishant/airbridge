'use strict';

const { Readable } = require('node:stream');

const UNIT_MULTIPLIERS = {
  '': 1,
  b: 1,
  k: 1024,
  kb: 1024,
  m: 1024 * 1024,
  mb: 1024 * 1024,
  g: 1024 * 1024 * 1024,
  gb: 1024 * 1024 * 1024,
};

const MIN_PACING_CHUNK_BYTES = 1024;
const MAX_PACING_CHUNK_BYTES = 64 * 1024;

function createAbortError(message = 'Transfer cancelled.') {
  const err = new Error(message);
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

function parseThrottleRate(value, flagName = '--throttle') {
  const raw = value === undefined || value === null ? '' : String(value);
  const trimmed = raw.trim();
  const match = /^(\d+(?:\.\d+)?)([a-zA-Z]*)$/.exec(trimmed);
  if (!match) {
    throw new Error(
      `Invalid throttle rate for ${flagName}: "${raw}" (expected a positive rate such as 500k, 5m, 1g, or bytes/sec)`,
    );
  }

  const numeric = Number(match[1]);
  const unit = match[2].toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(UNIT_MULTIPLIERS, unit)) {
    throw new Error(
      `Invalid throttle rate for ${flagName}: "${raw}" (expected a positive rate such as 500k, 5m, 1g, or bytes/sec)`,
    );
  }

  const multiplier = UNIT_MULTIPLIERS[unit];
  const bytesPerSec = Math.floor(numeric * multiplier);
  if (
    !Number.isFinite(numeric) ||
    numeric <= 0 ||
    !Number.isFinite(bytesPerSec) ||
    bytesPerSec < 1 ||
    bytesPerSec > Number.MAX_SAFE_INTEGER
  ) {
    throw new Error(
      `Invalid throttle rate for ${flagName}: "${raw}" (expected a positive rate such as 500k, 5m, 1g, or bytes/sec)`,
    );
  }

  return bytesPerSec;
}

function computePacingChunkBytes(rateBytesPerSec) {
  if (rateBytesPerSec < MIN_PACING_CHUNK_BYTES) {
    return Math.max(1, Math.floor(rateBytesPerSec));
  }
  const target = Math.floor(rateBytesPerSec / 20);
  return Math.max(
    MIN_PACING_CHUNK_BYTES,
    Math.min(MAX_PACING_CHUNK_BYTES, target),
  );
}

function createTokenBucketLimiter(rateBytesPerSec, options = {}) {
  const rate = Number(rateBytesPerSec);
  if (!Number.isFinite(rate) || rate < 1) {
    throw new Error(
      `Invalid throttle rate: ${rateBytesPerSec} (expected a positive number of bytes per second)`,
    );
  }

  const now =
    typeof options.now === 'function' ? options.now : () => performance.now();
  const chunkBytes = computePacingChunkBytes(rate);
  const defaultBurst = Math.max(
    chunkBytes,
    Math.min(MAX_PACING_CHUNK_BYTES, Math.floor(rate / 10)),
  );
  const burstBytes =
    Number.isFinite(options.burstBytes) && options.burstBytes > 0
      ? options.burstBytes
      : defaultBurst;

  let tokens =
    Number.isFinite(options.initialTokens) && options.initialTokens >= 0
      ? Math.min(burstBytes, options.initialTokens)
      : 0;
  let lastRefillMs = now();
  let destroyed = false;
  const activeWaiters = new Set();

  function refill() {
    const currentMs = now();
    const elapsedSec = Math.max(0, (currentMs - lastRefillMs) / 1000);
    if (elapsedSec > 0) {
      tokens = Math.min(burstBytes, tokens + elapsedSec * rate);
      lastRefillMs = currentMs;
    }
  }

  function consume(bytes, signal = null) {
    if (destroyed || (signal && signal.aborted)) {
      return Promise.reject(createAbortError('Transfer cancelled.'));
    }

    const amount = Number(bytes);
    if (!Number.isFinite(amount) || amount <= 0) {
      return Promise.resolve();
    }

    refill();
    tokens -= amount;

    if (tokens >= 0) {
      return Promise.resolve();
    }

    const waitMs = Math.max(1, Math.ceil((-tokens / rate) * 1000));

    return new Promise((resolve, reject) => {
      if (destroyed || (signal && signal.aborted)) {
        tokens = Math.min(burstBytes, tokens + amount);
        reject(createAbortError('Transfer cancelled.'));
        return;
      }

      let settled = false;
      let timer = null;

      const cleanup = () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (signal) {
          signal.removeEventListener('abort', onAbort);
        }
        activeWaiters.delete(cancelWaiter);
      };

      const cancelWaiter = () => {
        if (settled) return;
        settled = true;
        cleanup();
        tokens = Math.min(burstBytes, tokens + amount);
        reject(createAbortError('Transfer cancelled.'));
      };

      const onAbort = () => {
        cancelWaiter();
      };

      activeWaiters.add(cancelWaiter);
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      }, waitMs);
    });
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    for (const cancelWaiter of Array.from(activeWaiters)) {
      cancelWaiter();
    }
    activeWaiters.clear();
  }

  return {
    rateBytesPerSec: rate,
    chunkBytes,
    burstBytes,
    consume,
    destroy,
    get pendingCount() {
      return activeWaiters.size;
    },
  };
}

class ThrottledFile extends File {
  constructor(sourceBlob, filename, limiter, options = {}) {
    super([sourceBlob], filename, {
      type: sourceBlob.type || 'application/octet-stream',
    });
    this._source = sourceBlob;
    this._limiter = limiter;
    this._signal = options.signal || null;
    this._onBytes =
      typeof options.onBytes === 'function' ? options.onBytes : null;
  }

  stream() {
    const reader = this._source.stream().getReader();
    const limiter = this._limiter;
    const signal = this._signal;
    const onBytes = this._onBytes;
    const sliceSize = limiter.chunkBytes;
    let pending = null;
    let pendingOffset = 0;

    return new ReadableStream({
      async pull(controller) {
        if (signal && signal.aborted) {
          pending = null;
          await reader.cancel().catch(() => {});
          controller.error(createAbortError('Upload cancelled.'));
          return;
        }

        while (!pending || pendingOffset >= pending.byteLength) {
          const { done, value } = await reader.read();
          if (done) {
            pending = null;
            controller.close();
            return;
          }
          pending = value;
          pendingOffset = 0;
        }

        const end = Math.min(pending.byteLength, pendingOffset + sliceSize);
        const slice = pending.subarray(pendingOffset, end);
        pendingOffset = end;

        await limiter.consume(slice.byteLength, signal);
        if (onBytes) {
          onBytes(slice.byteLength);
        }
        controller.enqueue(slice);
      },
      cancel(reason) {
        pending = null;
        return reader.cancel(reason);
      },
    });
  }
}

function createThrottledFile(sourceBlob, filename, limiter, options = {}) {
  return new ThrottledFile(sourceBlob, filename, limiter, options);
}

async function* createThrottledAsyncIterable(source, limiter, signal = null) {
  const iterable =
    source && typeof source.getReader === 'function'
      ? Readable.fromWeb(source)
      : source;
  const sliceSize = limiter.chunkBytes;

  for await (const rawChunk of iterable) {
    if (signal && signal.aborted) {
      throw createAbortError('Download cancelled.');
    }
    const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
    if (buf.length === 0) continue;

    if (buf.length <= sliceSize) {
      await limiter.consume(buf.length, signal);
      yield buf;
    } else {
      for (let offset = 0; offset < buf.length; offset += sliceSize) {
        const slice = buf.subarray(
          offset,
          Math.min(buf.length, offset + sliceSize),
        );
        await limiter.consume(slice.length, signal);
        yield slice;
      }
    }
  }
}

module.exports = {
  MIN_PACING_CHUNK_BYTES,
  MAX_PACING_CHUNK_BYTES,
  parseThrottleRate,
  computePacingChunkBytes,
  createTokenBucketLimiter,
  createThrottledFile,
  createThrottledAsyncIterable,
};
