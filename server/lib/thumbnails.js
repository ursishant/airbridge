const path = require('path');

const DEFAULT_THUMBNAIL_WIDTH = 300;
const DEFAULT_THUMBNAIL_HEIGHT = 224;
const MIN_THUMBNAIL_DIMENSION = 16;
const MAX_THUMBNAIL_DIMENSION = 640;
const DEFAULT_QUALITY = 80;
const DEFAULT_MAX_CACHE_BYTES = 50 * 1024 * 1024; // 50 MB
const DEFAULT_MAX_CACHE_ENTRIES = 500;
const DEFAULT_MAX_CONCURRENCY = 4;

// Raster image extensions eligible for sharp thumbnail generation.
// Intentionally excludes .svg (in UNSAFE_INLINE_EXTS) and non-image formats.
const SUPPORTED_THUMBNAIL_EXTS = new Set([
  '.jpg',
  '.jpeg',
  '.png',
  '.gif',
  '.webp',
  '.avif',
  '.tif',
  '.tiff',
  '.heic',
  '.heif',
  '.bmp',
]);

function defaultLoadSharp() {
  return require('sharp');
}

function parseThumbnailDimension(raw, fallback) {
  if (raw === undefined || raw === null || raw === '') {
    return fallback;
  }
  const parsed = Number.parseInt(String(raw), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }
  return Math.max(MIN_THUMBNAIL_DIMENSION, Math.min(MAX_THUMBNAIL_DIMENSION, parsed));
}

function negotiateThumbnailFormat(acceptHeader) {
  const accept = typeof acceptHeader === 'string' ? acceptHeader.toLowerCase() : '';
  return accept.includes('image/webp') ? 'webp' : 'jpeg';
}

function isSupportedThumbnailExt(filename) {
  const ext = path.extname(String(filename || '')).toLowerCase();
  return SUPPORTED_THUMBNAIL_EXTS.has(ext);
}

function createThumbnailService(options = {}) {
  const maxCacheBytes = Number.isInteger(options.maxCacheBytes) && options.maxCacheBytes > 0
    ? options.maxCacheBytes
    : DEFAULT_MAX_CACHE_BYTES;
  const maxCacheEntries = Number.isInteger(options.maxCacheEntries) && options.maxCacheEntries > 0
    ? options.maxCacheEntries
    : DEFAULT_MAX_CACHE_ENTRIES;
  const maxConcurrency = Number.isInteger(options.maxConcurrency) && options.maxConcurrency > 0
    ? options.maxConcurrency
    : DEFAULT_MAX_CONCURRENCY;
  const quality = Number.isInteger(options.quality) && options.quality >= 1 && options.quality <= 100
    ? options.quality
    : DEFAULT_QUALITY;
  const loadSharpFn = typeof options.loadSharp === 'function' ? options.loadSharp : defaultLoadSharp;
  const warnFn = typeof options.warn === 'function' ? options.warn : console.warn;

  let sharpChecked = false;
  let sharpInstance = null;

  function getSharp() {
    if (!sharpChecked) {
      sharpChecked = true;
      try {
        const loaded = loadSharpFn();
        if (typeof loaded === 'function') {
          sharpInstance = loaded;
          if (typeof sharpInstance.cache === 'function') {
            sharpInstance.cache(false);
          }
        } else {
          sharpInstance = null;
          warnFn('[AirBridge] Thumbnails disabled: sharp module did not export a function');
        }
      } catch (err) {
        sharpInstance = null;
        warnFn(
          '[AirBridge] Thumbnails disabled: failed to load sharp:',
          err && err.message ? err.message : String(err)
        );
      }
    }
    return sharpInstance;
  }

  // LRU cache backed by Map insertion order (oldest at head, most recently used at tail)
  const cache = new Map();
  let currentCacheBytes = 0;

  // Single-flight map deduplicating concurrent renders for the same cache key
  const inFlight = new Map();

  // Bounded concurrency semaphore for sharp jobs
  let activeJobs = 0;
  const waitQueue = [];

  function acquireSlot() {
    if (activeJobs < maxConcurrency) {
      activeJobs += 1;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      waitQueue.push(resolve);
    });
  }

  function releaseSlot() {
    if (waitQueue.length > 0) {
      const next = waitQueue.shift();
      next();
    } else {
      activeJobs = Math.max(0, activeJobs - 1);
    }
  }

  function getFromCache(cacheKey) {
    const entry = cache.get(cacheKey);
    if (!entry) return null;
    // Refresh LRU recency
    cache.delete(cacheKey);
    cache.set(cacheKey, entry);
    return entry;
  }

  function evictStaleVersions(canonicalPath, mtimeMs, fileSize) {
    for (const [key, entry] of cache.entries()) {
      if (
        entry.canonicalPath === canonicalPath &&
        (entry.mtimeMs !== mtimeMs || entry.fileSize !== fileSize)
      ) {
        cache.delete(key);
        currentCacheBytes = Math.max(0, currentCacheBytes - entry.size);
      }
    }
  }

  function setInCache(cacheKey, entry) {
    evictStaleVersions(entry.canonicalPath, entry.mtimeMs, entry.fileSize);

    if (entry.size > maxCacheBytes) {
      return;
    }

    const existing = cache.get(cacheKey);
    if (existing) {
      cache.delete(cacheKey);
      currentCacheBytes = Math.max(0, currentCacheBytes - existing.size);
    }

    while (
      cache.size > 0 &&
      (currentCacheBytes + entry.size > maxCacheBytes || cache.size >= maxCacheEntries)
    ) {
      const oldestKey = cache.keys().next().value;
      const oldestEntry = cache.get(oldestKey);
      cache.delete(oldestKey);
      if (oldestEntry) {
        currentCacheBytes = Math.max(0, currentCacheBytes - oldestEntry.size);
      }
    }

    cache.set(cacheKey, entry);
    currentCacheBytes += entry.size;
  }

  function clear() {
    cache.clear();
    currentCacheBytes = 0;
  }

  function evictPaths(affectedPaths) {
    if (!affectedPaths) {
      clear();
      return;
    }
    const list = (Array.isArray(affectedPaths) || affectedPaths instanceof Set)
      ? Array.from(affectedPaths)
      : [affectedPaths];
    if (list.length === 0) {
      return;
    }
    const normalizedTargets = [];
    for (const raw of list) {
      if (typeof raw !== 'string') continue;
      let clean = raw.replace(/\\/g, '/');
      while (clean.startsWith('/')) clean = clean.slice(1);
      while (clean.endsWith('/')) clean = clean.slice(0, -1);
      if (clean && clean !== '.' && clean !== '..') {
        normalizedTargets.push(clean);
      }
    }
    if (normalizedTargets.length === 0) {
      return;
    }
    for (const [key, entry] of cache.entries()) {
      const p = entry.canonicalPath;
      for (let i = 0; i < normalizedTargets.length; i += 1) {
        const target = normalizedTargets[i];
        if (p === target || p.startsWith(target + '/')) {
          cache.delete(key);
          currentCacheBytes = Math.max(0, currentCacheBytes - entry.size);
          break;
        }
      }
    }
  }

  async function renderThumbnail({ filePath, canonicalPath, stat, width, height, format, cacheKey }) {
    const sharpLib = getSharp();
    if (!sharpLib) {
      const err = new Error('Thumbnail generation unavailable');
      err.code = 'SHARP_UNAVAILABLE';
      throw err;
    }

    const contentType = format === 'webp' ? 'image/webp' : 'image/jpeg';
    await acquireSlot();
    try {
      let pipeline = sharpLib(filePath, { failOn: 'none' })
        .rotate()
        .resize(width, height, {
          fit: 'cover',
          withoutEnlargement: true,
        });

      if (format === 'webp') {
        pipeline = pipeline.webp({ quality });
      } else {
        pipeline = pipeline.jpeg({ quality });
      }

      const buffer = await pipeline.toBuffer();
      const entry = {
        buffer,
        contentType,
        size: buffer.length,
        canonicalPath,
        mtimeMs: stat.mtimeMs,
        fileSize: stat.size,
      };
      setInCache(cacheKey, entry);
      return { buffer, contentType, cacheHit: false };
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'SHARP_UNAVAILABLE')) {
        throw err;
      }
      const wrapped = new Error(err && err.message ? err.message : 'Unsupported image format');
      wrapped.code = 'UNSUPPORTED_IMAGE';
      wrapped.cause = err;
      throw wrapped;
    } finally {
      releaseSlot();
    }
  }

  async function getThumbnail({ filePath, canonicalPath, stat, width, height, format }) {
    const cacheKey = `${canonicalPath}\0${stat.mtimeMs}\0${stat.size}\0${width}x${height}\0${format}`;
    const cached = getFromCache(cacheKey);
    if (cached) {
      return {
        buffer: cached.buffer,
        contentType: cached.contentType,
        cacheHit: true,
      };
    }

    const existingPromise = inFlight.get(cacheKey);
    if (existingPromise) {
      const result = await existingPromise;
      return {
        buffer: result.buffer,
        contentType: result.contentType,
        cacheHit: false,
        coalesced: true,
      };
    }

    const sharpLib = getSharp();
    if (!sharpLib) {
      const err = new Error('Thumbnail generation unavailable');
      err.code = 'SHARP_UNAVAILABLE';
      throw err;
    }

    const promise = renderThumbnail({
      filePath,
      canonicalPath,
      stat,
      width,
      height,
      format,
      cacheKey,
    }).finally(() => {
      if (inFlight.get(cacheKey) === promise) {
        inFlight.delete(cacheKey);
      }
    });

    inFlight.set(cacheKey, promise);
    return promise;
  }

  function getStats() {
    return {
      entries: cache.size,
      bytes: currentCacheBytes,
      inFlight: inFlight.size,
      activeJobs,
    };
  }

  return {
    getThumbnail,
    evictPaths,
    clear,
    getStats,
  };
}

module.exports = {
  DEFAULT_THUMBNAIL_WIDTH,
  DEFAULT_THUMBNAIL_HEIGHT,
  MIN_THUMBNAIL_DIMENSION,
  MAX_THUMBNAIL_DIMENSION,
  SUPPORTED_THUMBNAIL_EXTS,
  parseThumbnailDimension,
  negotiateThumbnailFormat,
  isSupportedThumbnailExt,
  createThumbnailService,
};
