import { createAbortError } from './download';
import { isWebCryptoAvailable } from './e2ee';

export const WEB_CRYPTO_HASH_THRESHOLD = 16 * 1024 * 1024; // 16 MB
export const DEFAULT_HASH_CHUNK_SIZE = 4 * 1024 * 1024; // 4 MB slices

export interface ComputeSha256Options {
  signal?: AbortSignal;
  chunkSize?: number;
  forceFallback?: boolean;
}

export interface IncrementalSha256Hasher {
  update(chunk: Uint8Array): void;
  digestHex(): string;
}

function collectFirstPrimes(count: number): number[] {
  const primes: number[] = [];
  let candidate = 2;
  while (primes.length < count) {
    let divisible = false;
    for (let i = 0; i < primes.length; i++) {
      const p = primes[i];
      if (p * p > candidate) break;
      if (candidate % p === 0) {
        divisible = true;
        break;
      }
    }
    if (!divisible) {
      primes.push(candidate);
    }
    candidate++;
  }
  return primes;
}

function fractionalWord(value: number): number {
  return Math.floor((value - Math.floor(value)) * 0x100000000) >>> 0;
}

const FIRST_64_PRIMES = collectFirstPrimes(64);
const INITIAL_HASH_WORDS = new Uint32Array(
  FIRST_64_PRIMES.slice(0, 8).map((p) => fractionalWord(Math.sqrt(p)))
);
const ROUND_CONSTANTS = new Uint32Array(
  FIRST_64_PRIMES.map((p) => fractionalWord(Math.cbrt(p)))
);

function rotr(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

/**
 * Zero-dependency incremental SHA-256 hasher (FIPS 180-4).
 * Works on plain-HTTP LAN origins and large files without buffering the full payload in memory.
 */
export function createSha256Hasher(): IncrementalSha256Hasher {
  const state = new Uint32Array(INITIAL_HASH_WORDS);
  const block = new Uint8Array(64);
  const schedule = new Uint32Array(64);
  let blockOffset = 0;
  let totalBytes = 0;
  let finalized = false;

  const compressBlock = (src: Uint8Array, offset: number): void => {
    for (let i = 0; i < 16; i++) {
      const base = offset + i * 4;
      schedule[i] =
        ((src[base] << 24) |
          (src[base + 1] << 16) |
          (src[base + 2] << 8) |
          src[base + 3]) >>>
        0;
    }

    for (let i = 16; i < 64; i++) {
      const w15 = schedule[i - 15];
      const w2 = schedule[i - 2];
      const s0 = (rotr(w15, 7) ^ rotr(w15, 18) ^ (w15 >>> 3)) >>> 0;
      const s1 = (rotr(w2, 17) ^ rotr(w2, 19) ^ (w2 >>> 10)) >>> 0;
      schedule[i] = (schedule[i - 16] + s0 + schedule[i - 7] + s1) >>> 0;
    }

    let a = state[0];
    let b = state[1];
    let c = state[2];
    let d = state[3];
    let e = state[4];
    let f = state[5];
    let g = state[6];
    let h = state[7];

    for (let i = 0; i < 64; i++) {
      const sigma1 = (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) >>> 0;
      const ch = ((e & f) ^ (~e & g)) >>> 0;
      const temp1 = (h + sigma1 + ch + ROUND_CONSTANTS[i] + schedule[i]) >>> 0;
      const sigma0 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) >>> 0;
      const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
      const temp2 = (sigma0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    state[0] = (state[0] + a) >>> 0;
    state[1] = (state[1] + b) >>> 0;
    state[2] = (state[2] + c) >>> 0;
    state[3] = (state[3] + d) >>> 0;
    state[4] = (state[4] + e) >>> 0;
    state[5] = (state[5] + f) >>> 0;
    state[6] = (state[6] + g) >>> 0;
    state[7] = (state[7] + h) >>> 0;
  };

  const update = (chunk: Uint8Array): void => {
    if (finalized) {
      throw new Error('Cannot update a finalized SHA-256 hasher');
    }
    if (!chunk || chunk.byteLength === 0) return;

    totalBytes += chunk.byteLength;
    let pos = 0;

    if (blockOffset > 0) {
      const take = Math.min(64 - blockOffset, chunk.byteLength);
      block.set(chunk.subarray(0, take), blockOffset);
      blockOffset += take;
      pos += take;
      if (blockOffset === 64) {
        compressBlock(block, 0);
        blockOffset = 0;
      }
    }

    while (pos + 64 <= chunk.byteLength) {
      compressBlock(chunk, pos);
      pos += 64;
    }

    if (pos < chunk.byteLength) {
      const remaining = chunk.byteLength - pos;
      block.set(chunk.subarray(pos), 0);
      blockOffset = remaining;
    }
  };

  const digestHex = (): string => {
    if (!finalized) {
      finalized = true;
      block[blockOffset++] = 0x80;

      if (blockOffset > 56) {
        block.fill(0, blockOffset, 64);
        compressBlock(block, 0);
        blockOffset = 0;
      }

      block.fill(0, blockOffset, 56);

      // Encode 64-bit big-endian message bit length safely for multi-GB files.
      const bitLengthHigh = Math.floor(totalBytes / 0x20000000) >>> 0;
      const bitLengthLow = (totalBytes << 3) >>> 0;
      const lenView = new DataView(block.buffer, block.byteOffset + 56, 8);
      lenView.setUint32(0, bitLengthHigh, false);
      lenView.setUint32(4, bitLengthLow, false);
      compressBlock(block, 0);
      blockOffset = 0;
    }

    let hex = '';
    for (let i = 0; i < 8; i++) {
      hex += state[i].toString(16).padStart(8, '0');
    }
    return hex;
  };

  return { update, digestHex };
}

/**
 * Computes the SHA-256 hex digest of a File/Blob.
 * - Uses Web Crypto (`crypto.subtle.digest`) when available and the file is under 16 MB.
 * - Falls back to the incremental pure-TS hasher in sequential 2-4 MB slices for files >= 16 MB
 *   and for plain-HTTP LAN origins where `crypto.subtle` is unavailable.
 * - Stops reading slices immediately when `signal` is aborted.
 */
export async function computeFileSha256(
  file: Blob,
  options?: ComputeSha256Options
): Promise<string> {
  const signal = options?.signal;
  if (signal?.aborted) {
    throw createAbortError();
  }

  const useWebCrypto =
    !options?.forceFallback &&
    isWebCryptoAvailable() &&
    typeof crypto.subtle?.digest === 'function' &&
    file.size < WEB_CRYPTO_HASH_THRESHOLD;

  if (useWebCrypto) {
    const buffer = await file.arrayBuffer();
    if (signal?.aborted) {
      throw createAbortError();
    }
    const digest = await crypto.subtle.digest('SHA-256', buffer);
    if (signal?.aborted) {
      throw createAbortError();
    }
    return bytesToHex(new Uint8Array(digest));
  }

  const rawChunkSize = options?.chunkSize;
  const chunkSize =
    typeof rawChunkSize === 'number' && Number.isFinite(rawChunkSize) && rawChunkSize > 0
      ? Math.floor(rawChunkSize)
      : DEFAULT_HASH_CHUNK_SIZE;

  const hasher = createSha256Hasher();
  for (let offset = 0; offset < file.size; offset += chunkSize) {
    if (signal?.aborted) {
      throw createAbortError();
    }
    const end = Math.min(file.size, offset + chunkSize);
    const sliceBuffer = await file.slice(offset, end).arrayBuffer();
    if (signal?.aborted) {
      throw createAbortError();
    }
    hasher.update(new Uint8Array(sliceBuffer));
  }

  if (signal?.aborted) {
    throw createAbortError();
  }
  return hasher.digestHex();
}
