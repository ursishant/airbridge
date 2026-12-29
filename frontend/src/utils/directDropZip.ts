import { detectCommonRootFolder, sanitizeRelativeDisplayPath } from './directBatch.ts';

export const MAX_ZIP_BUNDLE_BYTES = 512 * 1024 * 1024; // 512 MiB browser Blob memory guard
export const DEFAULT_BATCH_ZIP_NAME = 'AirBridge_Drop.zip';

const CRC_SLICE_BYTES = 1024 * 1024;
const FLAG_UTF8 = 0x0800;

let crcTable: Uint32Array | null = null;

function getCrcTable(): Uint32Array {
  if (crcTable) return crcTable;
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  crcTable = table;
  return table;
}

export function crc32Update(crc: number, bytes: Uint8Array): number {
  const table = getCrcTable();
  let c = (crc ^ 0xffffffff) >>> 0;
  for (let i = 0; i < bytes.length; i += 1) {
    c = table[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

async function computeBlobCrc32(blob: Blob): Promise<number> {
  if (blob.size === 0) return 0;
  let crc = 0;
  for (let offset = 0; offset < blob.size; offset += CRC_SLICE_BYTES) {
    const end = Math.min(blob.size, offset + CRC_SLICE_BYTES);
    const buf = await blob.slice(offset, end).arrayBuffer();
    crc = crc32Update(crc, new Uint8Array(buf));
  }
  return crc >>> 0;
}

function toDosTimeDate(mtimeMs: number): { time: number; date: number } {
  const d = new Date(mtimeMs || Date.now());
  const time =
    ((d.getHours() & 0x1f) << 11) |
    ((d.getMinutes() & 0x3f) << 5) |
    ((d.getSeconds() >> 1) & 0x1f);
  const year = Math.min(127, Math.max(0, d.getFullYear() - 1980));
  const date =
    ((year & 0x7f) << 9) |
    (((d.getMonth() + 1) & 0x0f) << 5) |
    (d.getDate() & 0x1f);
  return { time, date };
}

function deduplicateEntryPath(rawPath: string, usedLower: Set<string>): string {
  const clean = sanitizeRelativeDisplayPath(rawPath, 'file');
  if (!usedLower.has(clean.toLowerCase())) {
    usedLower.add(clean.toLowerCase());
    return clean;
  }
  const slashIdx = clean.lastIndexOf('/');
  const dir = slashIdx >= 0 ? clean.slice(0, slashIdx + 1) : '';
  const filename = slashIdx >= 0 ? clean.slice(slashIdx + 1) : clean;
  const dotIdx = filename.lastIndexOf('.');
  const hasExt = dotIdx > 0;
  const stem = hasExt ? filename.slice(0, dotIdx) : filename;
  const ext = hasExt ? filename.slice(dotIdx) : '';

  let counter = 2;
  while (true) {
    const candidate = `${dir}${stem} (${counter})${ext}`;
    const key = candidate.toLowerCase();
    if (!usedLower.has(key)) {
      usedLower.add(key);
      return candidate;
    }
    counter += 1;
  }
}

export interface StoredZipEntryInput {
  relativePath: string;
  name?: string;
  blob: Blob;
  mtimeMs?: number;
}

export interface StoredZipBuildResult {
  blob: Blob;
  entryPaths: string[];
}

/**
 * Builds a store-mode (compression method 0) ZIP archive Blob preserving each
 * entry's sanitized relative path and deduplicating colliding entry paths.
 */
export async function buildStoredZipBlob(
  entries: readonly StoredZipEntryInput[]
): Promise<StoredZipBuildResult> {
  const encoder = new TextEncoder();
  const usedLower = new Set<string>();
  const zipParts: BlobPart[] = [];
  const cdParts: Uint8Array<ArrayBuffer>[] = [];
  const entryPaths: string[] = [];

  let offset = 0;
  let cdSize = 0;
  const nowMs = Date.now();

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    const fallbackName = entry.name || `file-${i + 1}`;
    const sanitized = sanitizeRelativeDisplayPath(entry.relativePath || fallbackName, fallbackName);
    const uniquePath = deduplicateEntryPath(sanitized, usedLower);
    entryPaths.push(uniquePath);

    const nameBytes = encoder.encode(uniquePath);
    const size = entry.blob.size >>> 0;
    const crc = await computeBlobCrc32(entry.blob);
    const dos = toDosTimeDate(entry.mtimeMs ?? nowMs);

    // Local File Header (30 bytes + filename)
    const lfh = new Uint8Array(30 + nameBytes.length);
    const lfhView = new DataView(lfh.buffer);
    lfhView.setUint32(0, 0x04034b50, true);
    lfhView.setUint16(4, 20, true);
    lfhView.setUint16(6, FLAG_UTF8, true);
    lfhView.setUint16(8, 0, true); // method 0 = STORE
    lfhView.setUint16(10, dos.time, true);
    lfhView.setUint16(12, dos.date, true);
    lfhView.setUint32(14, crc, true);
    lfhView.setUint32(18, size, true);
    lfhView.setUint32(22, size, true);
    lfhView.setUint16(26, nameBytes.length, true);
    lfhView.setUint16(28, 0, true);
    lfh.set(nameBytes, 30);

    // Central Directory File Header (46 bytes + filename)
    const cd = new Uint8Array(46 + nameBytes.length);
    const cdView = new DataView(cd.buffer);
    cdView.setUint32(0, 0x02014b50, true);
    cdView.setUint16(4, (3 << 8) | 20, true);
    cdView.setUint16(6, 20, true);
    cdView.setUint16(8, FLAG_UTF8, true);
    cdView.setUint16(10, 0, true); // method 0 = STORE
    cdView.setUint16(12, dos.time, true);
    cdView.setUint16(14, dos.date, true);
    cdView.setUint32(16, crc, true);
    cdView.setUint32(20, size, true);
    cdView.setUint32(24, size, true);
    cdView.setUint16(28, nameBytes.length, true);
    cdView.setUint16(30, 0, true);
    cdView.setUint16(32, 0, true);
    cdView.setUint16(34, 0, true);
    cdView.setUint16(36, 0, true);
    cdView.setUint32(38, (0o100644 << 16) >>> 0, true);
    cdView.setUint32(42, offset >>> 0, true);
    cd.set(nameBytes, 46);

    zipParts.push(lfh, entry.blob);
    cdParts.push(cd);
    offset += lfh.length + size;
    cdSize += cd.length;
  }

  // End of Central Directory Record (22 bytes)
  const eocd = new Uint8Array(22);
  const eocdView = new DataView(eocd.buffer);
  eocdView.setUint32(0, 0x06054b50, true);
  eocdView.setUint16(4, 0, true);
  eocdView.setUint16(6, 0, true);
  eocdView.setUint16(8, entries.length & 0xffff, true);
  eocdView.setUint16(10, entries.length & 0xffff, true);
  eocdView.setUint32(12, cdSize >>> 0, true);
  eocdView.setUint32(16, offset >>> 0, true);
  eocdView.setUint16(20, 0, true);

  for (const cd of cdParts) {
    zipParts.push(cd);
  }
  zipParts.push(eocd);

  return {
    blob: new Blob(zipParts, { type: 'application/zip' }),
    entryPaths,
  };
}

/**
 * Returns true when an incoming batch should be bundled into a single ZIP archive
 * (multi-file transfer or any item inside a nested directory), and false for a
 * single flat file that should download directly without ZIP wrapping.
 */
export function shouldBundleDirectBatch(
  items: ReadonlyArray<{ name?: string; relativePath?: string }>
): boolean {
  if (items.length === 0) return false;
  if (items.length > 1) return true;
  const only = items[0];
  const clean = sanitizeRelativeDisplayPath(only?.relativePath || only?.name || '', only?.name || 'file');
  return clean.includes('/');
}

function sanitizeZipBaseName(raw: string | null | undefined): string {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  const cleaned = sanitizeRelativeDisplayPath(trimmed, '')
    .replace(/[/:*?"<>|]/g, '_')
    .trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') return '';
  return cleaned.replace(/\.zip$/i, '').trim();
}

/**
 * Derives the ZIP archive filename from the common root folder when present,
 * otherwise falls back to a clean default archive name (AirBridge_Drop.zip).
 */
export function resolveBatchZipFilename(
  relativePaths: readonly string[],
  fallbackFolderName?: string | null
): string {
  const detected = detectCommonRootFolder([...relativePaths]);
  const base = sanitizeZipBaseName(detected || fallbackFolderName);
  return base ? `${base}.zip` : DEFAULT_BATCH_ZIP_NAME;
}

export interface CollectedBatchFile {
  fileId: string;
  name: string;
  relativePath: string;
  blob: Blob;
}

export type CollectorAddResult =
  | { action: 'collected'; count: number; totalBytes: number }
  | { action: 'fallback_individual'; flushFiles: CollectedBatchFile[] };

/**
 * Collects received Direct Drop batch files (across WebRTC and/or HTTP Direct Pipe)
 * until the batch completes, enforcing a browser Blob memory guard.
 */
export class DirectDropBatchCollector {
  readonly batchId: string;
  readonly folderName: string | null;
  readonly maxBytes: number;
  readonly expectedCount: number;
  private readonly items: CollectedBatchFile[] = [];
  private readonly seenFileIds = new Set<string>();
  private totalBytes = 0;
  private fallbackIndividual = false;
  private finalized = false;

  constructor(options: {
    batchId: string;
    expectedCount: number;
    expectedBytes?: number;
    folderName?: string | null;
    maxBytes?: number;
  }) {
    this.batchId = options.batchId;
    this.expectedCount = Math.max(0, options.expectedCount);
    this.folderName = options.folderName ?? null;
    this.maxBytes =
      options.maxBytes !== undefined && options.maxBytes > 0
        ? options.maxBytes
        : MAX_ZIP_BUNDLE_BYTES;
    if ((options.expectedBytes ?? 0) > this.maxBytes) {
      this.fallbackIndividual = true;
    }
  }

  isFallbackIndividual(): boolean {
    return this.fallbackIndividual;
  }

  isFinalized(): boolean {
    return this.finalized;
  }

  getCollectedCount(): number {
    return this.items.length;
  }

  getTotalBytes(): number {
    return this.totalBytes;
  }

  addFile(entry: CollectedBatchFile): CollectorAddResult {
    if (this.finalized) {
      return { action: 'fallback_individual', flushFiles: [entry] };
    }
    if (this.fallbackIndividual) {
      return { action: 'fallback_individual', flushFiles: [entry] };
    }

    const sanitizedPath = sanitizeRelativeDisplayPath(
      entry.relativePath || entry.name,
      entry.name || 'file'
    );
    const normalized: CollectedBatchFile = {
      ...entry,
      relativePath: sanitizedPath,
    };

    if (this.totalBytes + normalized.blob.size > this.maxBytes) {
      this.fallbackIndividual = true;
      const flushFiles = [...this.items, normalized];
      this.items.length = 0;
      this.seenFileIds.clear();
      this.totalBytes = 0;
      return { action: 'fallback_individual', flushFiles };
    }

    if (normalized.fileId && this.seenFileIds.has(normalized.fileId)) {
      const idx = this.items.findIndex((it) => it.fileId === normalized.fileId);
      if (idx >= 0) {
        this.totalBytes -= this.items[idx].blob.size;
        this.items[idx] = normalized;
        this.totalBytes += normalized.blob.size;
        return { action: 'collected', count: this.items.length, totalBytes: this.totalBytes };
      }
    }

    if (normalized.fileId) {
      this.seenFileIds.add(normalized.fileId);
    }
    this.items.push(normalized);
    this.totalBytes += normalized.blob.size;
    return { action: 'collected', count: this.items.length, totalBytes: this.totalBytes };
  }

  async buildZipArchive(): Promise<{ blob: Blob; filename: string; fileCount: number } | null> {
    if (this.finalized || this.fallbackIndividual || this.items.length === 0) {
      return null;
    }
    this.finalized = true;
    const snapshot = this.items.splice(0, this.items.length);
    this.seenFileIds.clear();
    this.totalBytes = 0;

    const { blob } = await buildStoredZipBlob(
      snapshot.map((item) => ({
        relativePath: item.relativePath,
        name: item.name,
        blob: item.blob,
      }))
    );
    const filename = resolveBatchZipFilename(
      snapshot.map((item) => item.relativePath),
      this.folderName
    );
    return { blob, filename, fileCount: snapshot.length };
  }

  clear(): void {
    this.items.length = 0;
    this.seenFileIds.clear();
    this.totalBytes = 0;
    this.finalized = true;
  }
}
