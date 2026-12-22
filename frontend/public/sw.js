// AirBridge Service Worker for PWA, Offline Support & Zero-RAM Parallel Download Streaming
const CACHE_NAME = 'airbridge-cache-v6';
const SHARE_DB_NAME = 'airbridge-share-target';
const SHARE_DB_VERSION = 1;
const SHARE_STORE_NAME = 'pending-shares';
const SHARE_TTL_MS = 15 * 60 * 1000; // 15 minutes
const DOWNLOAD_STREAM_PREFIX = '/sw-download/';
const DOWNLOAD_STREAM_TTL_MS = 2 * 60 * 1000; // 2 minutes to initiate navigation
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const SW_WASM_URL = '/sha256.wasm';
const SW_WASM_DATA_OFFSET = 64;
const SW_WASM_MAX_CHUNK_BYTES = 65472; // 1023 * 64 bytes (fits in 1-page 64 KiB linear memory)
const activeDownloadStreams = new Map();

const SW_SHA256_INIT = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

const SW_SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

let swWasmRuntimePromise = null;

function normalizeSha256Hex(value) {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  return SHA256_HEX_RE.test(normalized) ? normalized : null;
}

class SwJsSha256Hasher {
  constructor() {
    this.state = new Uint32Array(SW_SHA256_INIT);
    this.block = new Uint8Array(64);
    this.w = new Uint32Array(64);
    this.blockLength = 0;
    this.totalBytes = 0;
    this.finalized = false;
  }

  update(data) {
    const len = data.length;
    if (len === 0) return this;
    this.totalBytes += len;
    let offset = 0;

    if (this.blockLength > 0) {
      const needed = 64 - this.blockLength;
      if (len < needed) {
        this.block.set(data, this.blockLength);
        this.blockLength += len;
        return this;
      }
      this.block.set(data.subarray(0, needed), this.blockLength);
      this.compress(this.block, 0);
      this.blockLength = 0;
      offset = needed;
    }

    while (offset + 64 <= len) {
      this.compress(data, offset);
      offset += 64;
    }

    if (offset < len) {
      this.block.set(data.subarray(offset), 0);
      this.blockLength = len - offset;
    }
    return this;
  }

  digestHex() {
    if (!this.finalized) {
      this.finalized = true;
      const block = this.block;
      let pos = this.blockLength;
      block[pos++] = 0x80;
      if (pos > 56) {
        block.fill(0, pos, 64);
        this.compress(block, 0);
        pos = 0;
      }
      block.fill(0, pos, 56);
      const highBits = Math.floor(this.totalBytes / 0x20000000) >>> 0;
      const lowBits = (this.totalBytes << 3) >>> 0;
      block[56] = (highBits >>> 24) & 0xff;
      block[57] = (highBits >>> 16) & 0xff;
      block[58] = (highBits >>> 8) & 0xff;
      block[59] = highBits & 0xff;
      block[60] = (lowBits >>> 24) & 0xff;
      block[61] = (lowBits >>> 16) & 0xff;
      block[62] = (lowBits >>> 8) & 0xff;
      block[63] = lowBits & 0xff;
      this.compress(block, 0);
    }
    let hex = '';
    for (let i = 0; i < 8; i++) {
      hex += this.state[i].toString(16).padStart(8, '0');
    }
    return hex;
  }

  compress(buf, offset) {
    const w = this.w;
    for (let i = 0; i < 16; i++) {
      const j = offset + i * 4;
      w[i] = ((buf[j] << 24) | (buf[j + 1] << 16) | (buf[j + 2] << 8) | buf[j + 3]) >>> 0;
    }
    for (let i = 16; i < 64; i++) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = this.state[0];
    let b = this.state[1];
    let c = this.state[2];
    let d = this.state[3];
    let e = this.state[4];
    let f = this.state[5];
    let g = this.state[6];
    let h = this.state[7];
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SW_SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    this.state[0] = (this.state[0] + a) >>> 0;
    this.state[1] = (this.state[1] + b) >>> 0;
    this.state[2] = (this.state[2] + c) >>> 0;
    this.state[3] = (this.state[3] + d) >>> 0;
    this.state[4] = (this.state[4] + e) >>> 0;
    this.state[5] = (this.state[5] + f) >>> 0;
    this.state[6] = (this.state[6] + g) >>> 0;
    this.state[7] = (this.state[7] + h) >>> 0;
  }
}

class SwWasmSha256Hasher {
  constructor(runtime) {
    this.runtime = runtime;
    this.state = new Uint32Array(SW_SHA256_INIT);
    this.block = new Uint8Array(64);
    this.blockLength = 0;
    this.totalBytes = 0;
    this.finalized = false;
  }

  update(data) {
    const len = data.length;
    if (len === 0) return this;
    this.totalBytes += len;
    let offset = 0;

    if (this.blockLength > 0) {
      const needed = 64 - this.blockLength;
      if (len < needed) {
        this.block.set(data, this.blockLength);
        this.blockLength += len;
        return this;
      }
      this.block.set(data.subarray(0, needed), this.blockLength);
      this.compressSingleBlock(this.block);
      this.blockLength = 0;
      offset = needed;
    }

    const remainingFullBytes = ((len - offset) >>> 6) << 6;
    if (remainingFullBytes > 0) {
      const { stateView, dataView, compress } = this.runtime;
      stateView.set(this.state);
      let remaining = remainingFullBytes;
      while (remaining > 0) {
        const chunkLen = remaining > SW_WASM_MAX_CHUNK_BYTES ? SW_WASM_MAX_CHUNK_BYTES : remaining;
        dataView.set(data.subarray(offset, offset + chunkLen), 0);
        compress(chunkLen >>> 6);
        offset += chunkLen;
        remaining -= chunkLen;
      }
      this.state.set(stateView);
    }

    if (offset < len) {
      this.block.set(data.subarray(offset), 0);
      this.blockLength = len - offset;
    }
    return this;
  }

  digestHex() {
    if (!this.finalized) {
      this.finalized = true;
      const block = this.block;
      let pos = this.blockLength;
      block[pos++] = 0x80;
      if (pos > 56) {
        block.fill(0, pos, 64);
        this.compressSingleBlock(block);
        pos = 0;
      }
      block.fill(0, pos, 56);
      const highBits = Math.floor(this.totalBytes / 0x20000000) >>> 0;
      const lowBits = (this.totalBytes << 3) >>> 0;
      block[56] = (highBits >>> 24) & 0xff;
      block[57] = (highBits >>> 16) & 0xff;
      block[58] = (highBits >>> 8) & 0xff;
      block[59] = highBits & 0xff;
      block[60] = (lowBits >>> 24) & 0xff;
      block[61] = (lowBits >>> 16) & 0xff;
      block[62] = (lowBits >>> 8) & 0xff;
      block[63] = lowBits & 0xff;
      this.compressSingleBlock(block);
    }
    let hex = '';
    for (let i = 0; i < 8; i++) {
      hex += this.state[i].toString(16).padStart(8, '0');
    }
    return hex;
  }

  compressSingleBlock(block) {
    const { stateView, dataView, compress } = this.runtime;
    stateView.set(this.state);
    dataView.set(block, 0);
    compress(1);
    this.state.set(stateView);
  }
}

function loadSwSha256WasmRuntime() {
  if (swWasmRuntimePromise) return swWasmRuntimePromise;
  swWasmRuntimePromise = (async () => {
    try {
      if (typeof WebAssembly === 'undefined' || typeof WebAssembly.instantiate !== 'function') {
        return null;
      }
      const wasmUrl = new URL(SW_WASM_URL, self.location.origin).toString();
      const response = await fetch(wasmUrl);
      if (!response || !response.ok) return null;
      let instantiated;
      if (typeof WebAssembly.instantiateStreaming === 'function') {
        try {
          instantiated = await WebAssembly.instantiateStreaming(response.clone());
        } catch {
          const bytes = await response.arrayBuffer();
          instantiated = await WebAssembly.instantiate(bytes);
        }
      } else {
        const bytes = await response.arrayBuffer();
        instantiated = await WebAssembly.instantiate(bytes);
      }
      const exports = instantiated.instance.exports;
      if (!exports || !exports.memory || typeof exports.compress !== 'function') {
        return null;
      }
      return {
        compress: exports.compress,
        stateView: new Uint32Array(exports.memory.buffer, 0, 8),
        dataView: new Uint8Array(exports.memory.buffer, SW_WASM_DATA_OFFSET, SW_WASM_MAX_CHUNK_BYTES),
      };
    } catch {
      return null;
    }
  })();
  return swWasmRuntimePromise;
}

async function createSwSha256Hasher() {
  const runtime = await loadSwSha256WasmRuntime();
  return runtime ? new SwWasmSha256Hasher(runtime) : new SwJsSha256Hasher();
}

function sanitizeDownloadFilename(rawName) {
  const cleaned = String(rawName || 'download')
    .replace(/[\r\n"/\\]/g, '_')
    .trim();
  return cleaned || 'download';
}

function registerDownloadStream(id, data, port) {
  const existing = activeDownloadStreams.get(id);
  if (existing) {
    clearTimeout(existing.timer);
    try { existing.port.close(); } catch {}
    activeDownloadStreams.delete(id);
  }

  const timer = setTimeout(() => {
    const entry = activeDownloadStreams.get(id);
    if (entry && entry.port === port) {
      activeDownloadStreams.delete(id);
      try { port.postMessage({ type: 'cancel', reason: 'timeout' }); } catch {}
      try { port.close(); } catch {}
    }
  }, DOWNLOAD_STREAM_TTL_MS);

  activeDownloadStreams.set(id, {
    id,
    filename: sanitizeDownloadFilename(data.filename),
    size: typeof data.size === 'number' && Number.isFinite(data.size) && data.size > 0 ? data.size : null,
    mimeType: typeof data.mimeType === 'string' && data.mimeType ? data.mimeType : 'application/octet-stream',
    expectedSha256: normalizeSha256Hex(data.expectedSha256),
    port,
    timer,
  });

  port.postMessage({ type: 'ready', id, supportsSha256: true });
}

function handleDownloadStreamRequest(streamId) {
  const entry = activeDownloadStreams.get(streamId);
  if (!entry) {
    return new Response('Download stream expired or unavailable', { status: 404 });
  }
  activeDownloadStreams.delete(streamId);
  clearTimeout(entry.timer);

  const { port } = entry;
  let streamClosed = false;
  let expectedSha256 = entry.expectedSha256 || null;
  let hasherPromise = expectedSha256 ? createSwSha256Hasher() : null;
  let receivedAnyChunk = false;
  let messageChain = Promise.resolve();

  const closePort = () => {
    try { port.onmessage = null; } catch {}
    try { port.close(); } catch {}
  };

  const stream = new ReadableStream(
    {
      start(controller) {
        port.onmessage = (msgEvent) => {
          if (streamClosed) return;
          const msg = msgEvent.data;
          if (!msg || typeof msg !== 'object') return;

          if (msg.type === 'expected-sha256') {
            if (!receivedAnyChunk) {
              const normalized = normalizeSha256Hex(msg.expectedSha256);
              if (normalized) {
                expectedSha256 = normalized;
                if (!hasherPromise) {
                  hasherPromise = createSwSha256Hasher();
                }
              }
            }
            return;
          }

          if (msg.type === 'chunk') {
            const bytes = msg.data instanceof Uint8Array
              ? msg.data
              : (msg.data instanceof ArrayBuffer ? new Uint8Array(msg.data) : null);
            if (!bytes || bytes.byteLength === 0) return;
            receivedAnyChunk = true;
            const activeHasherPromise = hasherPromise;
            messageChain = messageChain.then(async () => {
              if (streamClosed) return;
              if (activeHasherPromise) {
                const hasher = await activeHasherPromise;
                if (streamClosed) return;
                hasher.update(bytes);
              }
              controller.enqueue(bytes);
            });
            return;
          }

          if (msg.type === 'end') {
            messageChain = messageChain.then(async () => {
              if (streamClosed) return;
              streamClosed = true;
              if (expectedSha256) {
                const hasher = await (hasherPromise || createSwSha256Hasher());
                const actualSha256 = hasher.digestHex();
                if (actualSha256 !== expectedSha256) {
                  const mismatchMessage = 'Download integrity check failed: checksum mismatch';
                  controller.error(new Error(mismatchMessage));
                  try {
                    port.postMessage({
                      type: 'error',
                      code: 'CHECKSUM_MISMATCH',
                      expectedSha256,
                      actualSha256,
                      message: mismatchMessage,
                    });
                  } catch {}
                  closePort();
                  return;
                }
                controller.close();
                try {
                  port.postMessage({ type: 'done', sha256: actualSha256 });
                } catch {}
                closePort();
                return;
              }
              controller.close();
              try {
                port.postMessage({ type: 'done' });
              } catch {}
              closePort();
            });
            return;
          }

          if (msg.type === 'error') {
            messageChain = messageChain.then(() => {
              if (streamClosed) return;
              streamClosed = true;
              controller.error(new Error(typeof msg.message === 'string' ? msg.message : 'Download stream failed'));
              closePort();
            });
          }
        };
        port.postMessage({ type: 'start', id: entry.id });
      },
      pull() {
        if (streamClosed) return;
        try {
          port.postMessage({ type: 'pull' });
        } catch {}
      },
      cancel() {
        if (streamClosed) return;
        streamClosed = true;
        try {
          port.postMessage({ type: 'cancel' });
        } catch {}
        closePort();
      },
    },
    { highWaterMark: 1 }
  );

  const headers = new Headers({
    'Content-Type': entry.mimeType,
    'Content-Disposition': `attachment; filename="${encodeURIComponent(entry.filename)}"; filename*=UTF-8''${encodeURIComponent(entry.filename)}`,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  if (entry.size !== null) {
    headers.set('Content-Length', String(entry.size));
  }

  return new Response(stream, { status: 200, headers });
}

function openShareDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const request = indexedDB.open(SHARE_DB_NAME, SHARE_DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(SHARE_STORE_NAME)) {
        db.createObjectStore(SHARE_STORE_NAME, { keyPath: 'id' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Failed to open IndexedDB'));
  });
}

function pruneExpiredShares(db) {
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(SHARE_STORE_NAME, 'readwrite');
      const store = tx.objectStore(SHARE_STORE_NAME);
      const now = Date.now();
      const cursorReq = store.openCursor();
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (!cursor) return;
        const val = cursor.value;
        if (!val || typeof val.expiresAt !== 'number' || val.expiresAt <= now) {
          cursor.delete();
        }
        cursor.continue();
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

function stageShareRecord(record) {
  return openShareDb().then(async (db) => {
    try {
      await pruneExpiredShares(db);
      await new Promise((resolve, reject) => {
        const tx = db.transaction(SHARE_STORE_NAME, 'readwrite');
        const store = tx.objectStore(SHARE_STORE_NAME);
        store.put(record);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || new Error('IndexedDB write failed'));
        tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
      });
    } finally {
      db.close();
    }
  });
}

async function handleShareTarget(request) {
  try {
    const formData = await request.formData();
    const rawFiles = formData.getAll('files');
    const files = rawFiles.filter((entry) => entry instanceof File && (entry.size > 0 || entry.name));

    const title = typeof formData.get('title') === 'string' ? formData.get('title').trim() : '';
    const text = typeof formData.get('text') === 'string' ? formData.get('text').trim() : '';
    const sharedUrl = typeof formData.get('url') === 'string' ? formData.get('url').trim() : '';

    const hasFiles = files.length > 0;
    const hasText = Boolean(title || text || sharedUrl);

    if (!hasFiles && !hasText) {
      return Response.redirect(new URL('/', self.location.origin).toString(), 303);
    }

    const kind = hasFiles ? 'files' : 'text';
    const now = Date.now();
    const record = {
      id: `share_${now}_${Math.random().toString(36).slice(2, 8)}`,
      kind,
      createdAt: now,
      expiresAt: now + SHARE_TTL_MS,
      title: title || undefined,
      text: text || undefined,
      url: sharedUrl || undefined,
      files: hasFiles ? files : undefined,
    };

    await stageShareRecord(record);

    const redirectUrl = new URL(`/?share_target=${kind}`, self.location.origin).toString();
    return Response.redirect(redirectUrl, 303);
  } catch {
    const errorUrl = new URL('/?share_error=storage_failed', self.location.origin).toString();
    return Response.redirect(errorUrl, 303);
  }
}

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('message', (event) => {
  if (event.origin !== self.location.origin) return;
  const data = event.data;
  if (!data || typeof data !== 'object') return;
  if (data.type !== 'AIRBRIDGE_SW_DOWNLOAD_REGISTER') return;
  const port = event.ports && event.ports[0];
  if (!port || typeof data.id !== 'string' || !/^[a-zA-Z0-9_-]{8,128}$/.test(data.id)) {
    return;
  }
  registerDownloadStream(data.id, data, port);
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    Promise.all([
      caches.keys().then((keys) =>
        Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
      ),
      openShareDb()
        .then((db) => pruneExpiredShares(db).finally(() => db.close()))
        .catch(() => {}),
    ]).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const url = event.request.url;
  const parsedUrl = new URL(url);

  // Serve streamed parallel downloads directly into browser/OS Downloads manager
  if (
    event.request.method === 'GET' &&
    parsedUrl.origin === self.location.origin &&
    parsedUrl.pathname.startsWith(DOWNLOAD_STREAM_PREFIX)
  ) {
    const rawId = parsedUrl.pathname.slice(DOWNLOAD_STREAM_PREFIX.length).split('/')[0] || '';
    event.respondWith(handleDownloadStreamRequest(rawId));
    return;
  }

  // Intercept Web Share Target POST requests before generic /api/ and POST bypasses
  if (
    event.request.method === 'POST' &&
    parsedUrl.origin === self.location.origin &&
    parsedUrl.pathname === '/share-target'
  ) {
    event.respondWith(handleShareTarget(event.request));
    return;
  }

  // Let WebSocket, API, and downloads go straight to network without interception
  if (url.includes('/api/') || url.includes('/ws')) {
    return;
  }

  // Skip other POST requests
  if (event.request.method === 'POST') {
    return;
  }

  // Network-first for HTML navigations so UI updates apply immediately on reload, falling back to cache offline
  if (event.request.mode === 'navigate') {
    event.respondWith(
      fetch(event.request)
        .then((networkResponse) => {
          if (networkResponse && networkResponse.status === 200) {
            const copy = networkResponse.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
          }
          return networkResponse;
        })
        .catch(() => caches.match(event.request))
    );
    return;
  }

  // Stale-while-revalidate for fingerprinted JS/CSS assets
  event.respondWith(
    caches.match(event.request).then((cachedResponse) => {
      const fetchPromise = fetch(event.request).then((networkResponse) => {
        if (networkResponse && networkResponse.status === 200 && networkResponse.type === 'basic') {
          const responseToCache = networkResponse.clone();
          caches.open(CACHE_NAME).then((cache) => {
            cache.put(event.request, responseToCache);
          });
        }
        return networkResponse;
      }).catch(() => cachedResponse);

      return cachedResponse || fetchPromise;
    })
  );
});

