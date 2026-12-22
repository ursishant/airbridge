#!/usr/bin/env node
/**
 * Deterministic generator for AirBridge's FIPS 180-4 SHA-256 WebAssembly module.
 *
 * Outputs:
 *   1. frontend/public/sha256.wasm       (raw binary loaded lazily by Service Worker)
 *   2. frontend/src/utils/sha256Wasm.ts  (worker-only module with embedded binary + streaming wrapper)
 *
 * Memory layout (1 page = 64 KiB):
 *   0..31     : SHA-256 state h0..h7 (8 x little-endian u32)
 *   64..65535 : Input block buffer (up to 1023 x 64-byte blocks = 65,472 bytes per call)
 *
 * Exported function:
 *   compress(numBlocks: i32) -> void
 *     Compresses `numBlocks` contiguous 64-byte big-endian blocks starting at offset 64
 *     into the state at offset 0..31.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND_DIR = path.resolve(__dirname, '..');
const PUBLIC_WASM_PATH = path.join(FRONTEND_DIR, 'public', 'sha256.wasm');
const TS_MODULE_PATH = path.join(FRONTEND_DIR, 'src', 'utils', 'sha256Wasm.ts');

const K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

function uleb128(value) {
  const out = [];
  let v = value >>> 0;
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v !== 0) byte |= 0x80;
    out.push(byte);
  } while (v !== 0);
  return out;
}

function sleb128(value) {
  const out = [];
  let v = value | 0;
  let more = true;
  while (more) {
    let byte = v & 0x7f;
    v >>= 7;
    if ((v === 0 && (byte & 0x40) === 0) || (v === -1 && (byte & 0x40) !== 0)) {
      more = false;
    } else {
      byte |= 0x80;
    }
    out.push(byte);
  }
  return out;
}

function section(id, payload) {
  return [id, ...uleb128(payload.length), ...payload];
}

function encodeString(str) {
  const bytes = Array.from(Buffer.from(str, 'utf8'));
  return [...uleb128(bytes.length), ...bytes];
}

// WebAssembly opcodes
const OP = {
  block: 0x02,
  loop: 0x03,
  br: 0x0c,
  br_if: 0x0d,
  end: 0x0b,
  local_get: 0x20,
  local_set: 0x21,
  local_tee: 0x22,
  i32_load: 0x28,
  i32_store: 0x36,
  i32_const: 0x41,
  i32_le_s: 0x4c,
  i32_lt_u: 0x49,
  i32_add: 0x6a,
  i32_and: 0x71,
  i32_or: 0x72,
  i32_xor: 0x73,
  i32_shl: 0x74,
  i32_shr_u: 0x76,
  i32_rotl: 0x77,
  i32_rotr: 0x78,
};

function buildSha256Wasm() {
  // Locals layout for compress(numBlocks: i32):
  //   0: numBlocks (param)
  //   1: ptr (current 64-byte block pointer)
  //   2: endPtr (end pointer = 64 + numBlocks * 64)
  //   3..10: h0..h7 (running hash state across all blocks)
  //   11..18: a..h (working registers)
  //   19..34: w0..w15 (cyclic 16-word message schedule in locals — zero memory accesses in rounds)
  //   35: t1 (temp)
  const L_NUM = 0;
  const L_PTR = 1;
  const L_END = 2;
  const H = [3, 4, 5, 6, 7, 8, 9, 10];
  const regs = [11, 12, 13, 14, 15, 16, 17, 18];
  const W = Array.from({ length: 16 }, (_, i) => 19 + i);
  const L_T1 = 35;
  const DATA_OFFSET = 64;

  const body = [];
  const emit = (...bytes) => body.push(...bytes);
  const i32Const = (n) => emit(OP.i32_const, ...sleb128(n | 0));
  const localGet = (idx) => emit(OP.local_get, ...uleb128(idx));
  const localSet = (idx) => emit(OP.local_set, ...uleb128(idx));
  const localTee = (idx) => emit(OP.local_tee, ...uleb128(idx));
  const i32Load = (offset, align = 2) => emit(OP.i32_load, align, ...uleb128(offset));
  const i32Store = (offset, align = 2) => emit(OP.i32_store, align, ...uleb128(offset));

  // If numBlocks <= 0, return immediately
  emit(OP.block, 0x40); // outer block
  localGet(L_NUM);
  i32Const(0);
  emit(OP.i32_le_s);
  emit(OP.br_if, 0);

  // ptr = 64; endPtr = 64 + (numBlocks << 6)
  i32Const(DATA_OFFSET);
  localSet(L_PTR);
  i32Const(DATA_OFFSET);
  localGet(L_NUM);
  i32Const(6);
  emit(OP.i32_shl);
  emit(OP.i32_add);
  localSet(L_END);

  // Load h0..h7 from memory[0..28] once before block loop
  for (let i = 0; i < 8; i++) {
    i32Const(0);
    i32Load(i * 4);
    localSet(H[i]);
  }

  // Loop over 64-byte blocks
  emit(OP.loop, 0x40);

  // Load w0..w15 as big-endian u32 before rounds so loads execute in parallel
  // bswap(x) = (rotr(x, 8) & 0xff00ff00) | (rotl(x, 8) & 0x00ff00ff)
  for (let i = 0; i < 16; i++) {
    localGet(L_PTR);
    i32Load(i * 4, 2);
    localTee(L_T1);
    i32Const(8);
    emit(OP.i32_rotr);
    i32Const(0xff00ff00 | 0);
    emit(OP.i32_and);

    localGet(L_T1);
    i32Const(8);
    emit(OP.i32_rotl);
    i32Const(0x00ff00ff);
    emit(OP.i32_and);

    emit(OP.i32_or);
    localSet(W[i]);
  }

  // Initialize working variables a..h from h0..h7
  for (let i = 0; i < 8; i++) {
    localGet(H[i]);
    localSet(regs[i]);
  }

  // Unrolled 64 rounds with symbolic register rotation (zero register copies!)
  for (let r = 0; r < 64; r++) {
    const wi = r & 15;

    if (r >= 16) {
      // w[wi] = w[wi] + s0(w[(wi+1)&15]) + w[(wi+9)&15] + s1(w[(wi+14)&15])
      const w1 = W[(wi + 1) & 15];
      const w9 = W[(wi + 9) & 15];
      const w14 = W[(wi + 14) & 15];

      localGet(W[wi]);
      localGet(w9);
      emit(OP.i32_add);

      // s0(w1) = rotr(w1, 7) ^ rotr(w1, 18) ^ (w1 >>> 3)
      localGet(w1);
      i32Const(7);
      emit(OP.i32_rotr);
      localGet(w1);
      i32Const(18);
      emit(OP.i32_rotr);
      emit(OP.i32_xor);
      localGet(w1);
      i32Const(3);
      emit(OP.i32_shr_u);
      emit(OP.i32_xor);
      emit(OP.i32_add);

      // s1(w14) = rotr(w14, 17) ^ rotr(w14, 19) ^ (w14 >>> 10)
      localGet(w14);
      i32Const(17);
      emit(OP.i32_rotr);
      localGet(w14);
      i32Const(19);
      emit(OP.i32_rotr);
      emit(OP.i32_xor);
      localGet(w14);
      i32Const(10);
      emit(OP.i32_shr_u);
      emit(OP.i32_xor);
      emit(OP.i32_add);
      localSet(W[wi]);
    }

    const a = regs[(64 - r) & 7];
    const b = regs[(65 - r) & 7];
    const c = regs[(66 - r) & 7];
    const d = regs[(67 - r) & 7];
    const e = regs[(68 - r) & 7];
    const f = regs[(69 - r) & 7];
    const g = regs[(70 - r) & 7];
    const h = regs[(71 - r) & 7];

    // t1 = h + w[wi] + K[r] + S1(e) + Ch(e, f, g)
    localGet(h);
    localGet(W[wi]);
    emit(OP.i32_add);
    i32Const(K[r]);
    emit(OP.i32_add);

    // S1(e) = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)
    localGet(e);
    i32Const(6);
    emit(OP.i32_rotr);
    localGet(e);
    i32Const(11);
    emit(OP.i32_rotr);
    emit(OP.i32_xor);
    localGet(e);
    i32Const(25);
    emit(OP.i32_rotr);
    emit(OP.i32_xor);
    emit(OP.i32_add);

    // Ch(e, f, g) = g ^ (e & (f ^ g))
    localGet(g);
    localGet(e);
    localGet(f);
    localGet(g);
    emit(OP.i32_xor);
    emit(OP.i32_and);
    emit(OP.i32_xor);
    emit(OP.i32_add);
    localTee(L_T1);

    // d = d + t1 (becomes new e after rotation)
    localGet(d);
    emit(OP.i32_add);
    localSet(d);

    // h = t1 + S0(a) + Maj(a, b, c) (becomes new a after rotation)
    localGet(L_T1);
    localGet(a);
    i32Const(2);
    emit(OP.i32_rotr);
    localGet(a);
    i32Const(13);
    emit(OP.i32_rotr);
    emit(OP.i32_xor);
    localGet(a);
    i32Const(22);
    emit(OP.i32_rotr);
    emit(OP.i32_xor);
    emit(OP.i32_add);

    localGet(a);
    localGet(b);
    emit(OP.i32_and);
    localGet(c);
    localGet(a);
    localGet(b);
    emit(OP.i32_or);
    emit(OP.i32_and);
    emit(OP.i32_or);
    emit(OP.i32_add);
    localSet(h);
  }

  // Add working variables back to h0..h7
  for (let i = 0; i < 8; i++) {
    localGet(H[i]);
    localGet(regs[i]);
    emit(OP.i32_add);
    localSet(H[i]);
  }

  // ptr += 64; if (ptr < endPtr) continue loop
  localGet(L_PTR);
  i32Const(64);
  emit(OP.i32_add);
  localTee(L_PTR);
  localGet(L_END);
  emit(OP.i32_lt_u);
  emit(OP.br_if, 0);

  emit(OP.end); // end loop

  // Store h0..h7 back to memory[0..28] once after block loop
  for (let i = 0; i < 8; i++) {
    i32Const(0);
    localGet(H[i]);
    i32Store(i * 4);
  }

  emit(OP.end); // end outer block
  emit(OP.end); // end function

  // Local declarations: 35 additional i32 locals (indices 1..35)
  const localDecls = [
    1, // 1 local group
    ...uleb128(35),
    0x7f, // i32
  ];
  const funcBody = [...localDecls, ...body];

  // Type section: (func (param i32))
  const typeSec = section(1, [1, 0x60, 1, 0x7f, 0]);
  // Function section: 1 function of type 0
  const funcSec = section(3, [1, 0]);
  // Memory section: 1 memory, min=1 page (64 KiB), max=1 page
  const memSec = section(5, [1, 0x01, 1, 1]);
  // Export section: "memory" (mem 0), "compress" (func 0)
  const expSec = section(7, [
    2,
    ...encodeString('memory'), 0x02, 0,
    ...encodeString('compress'), 0x00, 0,
  ]);
  // Code section: 1 function body
  const codeSec = section(10, [1, ...uleb128(funcBody.length), ...funcBody]);

  return new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, // magic
    0x01, 0x00, 0x00, 0x00, // version 1
    ...typeSec,
    ...funcSec,
    ...memSec,
    ...expSec,
    ...codeSec,
  ]);
}

const wasmBytes = buildSha256Wasm();
fs.writeFileSync(PUBLIC_WASM_PATH, wasmBytes);

const base64 = Buffer.from(wasmBytes).toString('base64');
const wrappedBase64 = base64.match(/.{1,100}/g).map((line) => `  '${line}',`).join('\n');

const tsSource = `// Auto-generated by frontend/scripts/generate-sha256-wasm.mjs — do not edit manually.
// Worker-only lazy-loaded WebAssembly FIPS 180-4 SHA-256 streaming engine.

export interface IncrementalSha256Hasher {
  update(data: Uint8Array): this;
  digestHex(): string;
}

const INITIAL_HASH = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

const WASM_DATA_OFFSET = 64;
const WASM_MAX_CHUNK_BYTES = 65472; // 1023 * 64 bytes (fits inside 1-page 64 KiB L1/L2-resident linear memory)

const WASM_SHA256_BASE64 = [
${wrappedBase64}
].join('');

function decodeBase64(b64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(b64);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export const WASM_SHA256_BYTES: Uint8Array<ArrayBuffer> = decodeBase64(WASM_SHA256_BASE64);

interface Sha256WasmRuntime {
  compress: (numBlocks: number) => void;
  stateView: Uint32Array;
  dataView: Uint8Array;
}

let runtimePromise: Promise<Sha256WasmRuntime | null> | null = null;

async function getSha256WasmRuntime(): Promise<Sha256WasmRuntime | null> {
  if (runtimePromise) return runtimePromise;
  runtimePromise = (async () => {
    try {
      if (typeof WebAssembly === 'undefined' || typeof WebAssembly.instantiate !== 'function') {
        return null;
      }
      const result = await WebAssembly.instantiate(WASM_SHA256_BYTES);
      const exports = result.instance.exports as {
        memory?: WebAssembly.Memory;
        compress?: (numBlocks: number) => void;
      };
      if (!exports.memory || typeof exports.compress !== 'function') {
        return null;
      }
      return {
        compress: exports.compress,
        stateView: new Uint32Array(exports.memory.buffer, 0, 8),
        dataView: new Uint8Array(exports.memory.buffer, WASM_DATA_OFFSET, WASM_MAX_CHUNK_BYTES),
      };
    } catch {
      return null;
    }
  })();
  return runtimePromise;
}

/**
 * Resets cached WASM runtime state. Intended for unit tests exercising fallback behavior.
 */
export function resetWasmSha256Cache(): void {
  runtimePromise = null;
}

class WasmSha256Hasher implements IncrementalSha256Hasher {
  private readonly runtime: Sha256WasmRuntime;
  private readonly state = new Uint32Array(INITIAL_HASH);
  private readonly block = new Uint8Array(64);
  private blockLength = 0;
  private totalBytes = 0;
  private finalized = false;

  constructor(runtime: Sha256WasmRuntime) {
    this.runtime = runtime;
  }

  update(data: Uint8Array): this {
    if (this.finalized) {
      throw new Error('Cannot update finalized WasmSha256Hasher');
    }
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
        const chunkLen = remaining > WASM_MAX_CHUNK_BYTES ? WASM_MAX_CHUNK_BYTES : remaining;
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

  digestHex(): string {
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

      // Total bit length as unsigned 64-bit big-endian integer (handles files > 512 MiB)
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

  private compressSingleBlock(block: Uint8Array): void {
    const { stateView, dataView, compress } = this.runtime;
    stateView.set(this.state);
    dataView.set(block, 0);
    compress(1);
    this.state.set(stateView);
  }
}

/**
 * Lazily initializes the WebAssembly SHA-256 engine and returns a new streaming hasher,
 * or null if WebAssembly is unavailable or blocked by CSP.
 */
export async function createWasmSha256Hasher(): Promise<IncrementalSha256Hasher | null> {
  const runtime = await getSha256WasmRuntime();
  if (!runtime) return null;
  return new WasmSha256Hasher(runtime);
}
`;

fs.writeFileSync(TS_MODULE_PATH, tsSource, 'utf8');
console.log(`Generated ${PUBLIC_WASM_PATH} (${wasmBytes.byteLength} bytes) and ${TS_MODULE_PATH}`);
