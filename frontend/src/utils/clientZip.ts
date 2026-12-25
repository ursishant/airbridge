import {
  decryptBufferAesGcm,
  detectAbencFormat,
  isEncryptedPayloadFilename,
  isWebCryptoAvailable,
  openAbenc2DecryptStream,
  readResponseWithProgress,
  readStreamWithProgress,
  stripEncryptedExtension,
} from './e2ee';

export const BUNDLE_FETCH_ABORT = Symbol('BUNDLE_FETCH_ABORT');
export type BundleFetchResult = Response | typeof BUNDLE_FETCH_ABORT;

export interface BundleZipItemDescriptor {
  index: number;
  name: string;
  isDirectory: boolean;
  size: number;
}

export interface BundleDownloadProgress {
  itemIndex: number;
  completedItems: number;
  totalItems: number;
  currentName: string;
  stage: 'fetching' | 'decrypting' | 'archiving' | 'finalizing';
  itemPercent: number | null;
  overallPercent: number;
}

export interface PassphraseMismatchContext {
  item: BundleZipItemDescriptor;
  displayName: string;
  error: string;
}

export type PassphraseMismatchDecision =
  | { action: 'retry'; passphrase: string }
  | { action: 'skip' }
  | { action: 'cancel' };

export interface DownloadDecryptedBundleZipOptions {
  items: BundleZipItemDescriptor[];
  passphrase: string;
  zipFilename: string;
  fetchItem: (itemIndex: number, bundleSession: string) => Promise<BundleFetchResult>;
  onProgress?: (progress: BundleDownloadProgress) => void;
  onPassphraseMismatch?: (
    context: PassphraseMismatchContext
  ) => Promise<PassphraseMismatchDecision>;
  revokeAfterMs?: number;
  useSaveFilePicker?: boolean;
}

export type DownloadDecryptedBundleZipResult =
  | {
      status: 'success';
      filename: string;
      includedCount: number;
      skippedItems: BundleZipItemDescriptor[];
      totalBytes: number;
      deliveryMode: 'direct_disk' | 'blob';
      blobUrl: string;
    }
  | { status: 'aborted' }
  | { status: 'error'; error: string };

export interface ZipByteSink {
  write: (chunk: Uint8Array<ArrayBuffer>) => Promise<void> | void;
}

interface CentralDirectoryRecord {
  nameBytes: Uint8Array<ArrayBuffer>;
  crc32: number;
  size: number;
  localHeaderOffset: number;
  dosTime: number;
  dosDate: number;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function updateCrc32(crc: number, bytes: Uint8Array): number {
  let c = crc >>> 0;
  for (let i = 0; i < bytes.byteLength; i++) {
    c = CRC32_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return c >>> 0;
}

function getDosDateTime(date: Date = new Date()): { dosTime: number; dosDate: number } {
  const year = Math.max(1980, Math.min(2107, date.getFullYear()));
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const seconds = Math.floor(date.getSeconds() / 2);
  const dosTime = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
  return { dosTime, dosDate };
}

export function buildClientBundleZipFilename(linkIdOrToken: string): string {
  const raw = String(linkIdOrToken || '').trim();
  const baseId = raw.includes('.') ? raw.split('.')[0] : raw;
  const safeId = baseId.replace(/[^a-zA-Z0-9_-]/g, '') || 'bundle';
  return `AirBridge_Share_${safeId}.zip`;
}

export function generateBundleSessionId(): string {
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

export function sanitizeZipEntryName(rawName: string, usedNames: Set<string>): string {
  const normalized = String(rawName || '')
    .replaceAll('\\', '/')
    .replace(/\0/g, '')
    .split('/')
    .map((seg) => seg.trim())
    .filter((seg) => seg.length > 0 && seg !== '.' && seg !== '..')
    .join('/');

  const base = normalized || 'file';
  if (!usedNames.has(base.toLowerCase())) {
    usedNames.add(base.toLowerCase());
    return base;
  }

  const slashIdx = base.lastIndexOf('/');
  const dirPart = slashIdx >= 0 ? base.slice(0, slashIdx + 1) : '';
  const filePart = slashIdx >= 0 ? base.slice(slashIdx + 1) : base;
  const dotIdx = filePart.lastIndexOf('.');
  const stem = dotIdx > 0 ? filePart.slice(0, dotIdx) : filePart;
  const ext = dotIdx > 0 ? filePart.slice(dotIdx) : '';

  let counter = 2;
  while (counter < 10_000) {
    const candidate = `${dirPart}${stem} (${counter})${ext}`;
    if (!usedNames.has(candidate.toLowerCase())) {
      usedNames.add(candidate.toLowerCase());
      return candidate;
    }
    counter++;
  }
  const fallback = `${dirPart}${stem}-${Date.now()}${ext}`;
  usedNames.add(fallback.toLowerCase());
  return fallback;
}

/**
 * Pure-TypeScript streaming PKZIP STORE (method 0) writer using UTF-8 + Data Descriptors (flags 0x0808).
 * Streams each entry chunk directly to the output sink and releases it immediately so large bundles
 * never require merging full plaintext files in JS memory.
 */
export function createStreamingZipWriter(sink: ZipByteSink) {
  const encoder = new TextEncoder();
  const records: CentralDirectoryRecord[] = [];
  const usedNames = new Set<string>();
  let offset = 0;
  let finalized = false;

  const writeChunk = async (chunk: Uint8Array<ArrayBuffer>) => {
    if (chunk.byteLength === 0) return;
    await sink.write(chunk);
    offset += chunk.byteLength;
  };

  const buildLocalHeader = (
    nameBytes: Uint8Array<ArrayBuffer>,
    dosTime: number,
    dosDate: number
  ): Uint8Array<ArrayBuffer> => {
    const header = new Uint8Array(30 + nameBytes.byteLength);
    const view = new DataView(header.buffer);
    view.setUint32(0, 0x04034b50, true); // Local file header signature
    view.setUint16(4, 20, true); // Version needed to extract (2.0)
    view.setUint16(6, 0x0808, true); // General purpose flags: UTF-8 (bit 11) + Data Descriptor (bit 3)
    view.setUint16(8, 0, true); // Compression method: 0 (STORE)
    view.setUint16(10, dosTime, true);
    view.setUint16(12, dosDate, true);
    view.setUint32(14, 0, true); // CRC-32 (deferred to data descriptor)
    view.setUint32(18, 0, true); // Compressed size (deferred)
    view.setUint32(22, 0, true); // Uncompressed size (deferred)
    view.setUint16(26, nameBytes.byteLength, true);
    view.setUint16(28, 0, true); // Extra field length
    header.set(nameBytes, 30);
    return header;
  };

  const buildDataDescriptor = (crc32: number, size: number): Uint8Array<ArrayBuffer> => {
    const desc = new Uint8Array(16);
    const view = new DataView(desc.buffer);
    view.setUint32(0, 0x08074b50, true); // Data descriptor signature
    view.setUint32(4, crc32 >>> 0, true);
    view.setUint32(8, size >>> 0, true);
    view.setUint32(12, size >>> 0, true);
    return desc;
  };

  const addStreamEntry = async (
    rawName: string,
    stream: ReadableStream<Uint8Array>,
    onBytesWritten?: (written: number) => void
  ): Promise<{ entryName: string; size: number; crc32: number }> => {
    if (finalized) {
      throw new Error('Cannot add entries to a finalized ZIP archive');
    }
    const entryName = sanitizeZipEntryName(rawName, usedNames);
    const nameBytes = encoder.encode(entryName) as Uint8Array<ArrayBuffer>;
    const { dosTime, dosDate } = getDosDateTime();
    const localHeaderOffset = offset;

    await writeChunk(buildLocalHeader(nameBytes, dosTime, dosDate));

    const reader = stream.getReader();
    let crc = 0xffffffff;
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          const chunk =
            value.buffer instanceof ArrayBuffer
              ? (value as Uint8Array<ArrayBuffer>)
              : new Uint8Array(value);
          crc = updateCrc32(crc, chunk);
          size += chunk.byteLength;
          await writeChunk(chunk);
          onBytesWritten?.(size);
        }
      }
    } catch (err) {
      await reader.cancel().catch(() => {});
      throw err;
    }

    const finalCrc = (crc ^ 0xffffffff) >>> 0;
    await writeChunk(buildDataDescriptor(finalCrc, size));

    records.push({
      nameBytes,
      crc32: finalCrc,
      size,
      localHeaderOffset,
      dosTime,
      dosDate,
    });

    return { entryName, size, crc32: finalCrc };
  };

  const addBytesEntry = async (
    rawName: string,
    bytes: Uint8Array<ArrayBuffer>
  ): Promise<{ entryName: string; size: number; crc32: number }> => {
    if (finalized) {
      throw new Error('Cannot add entries to a finalized ZIP archive');
    }
    const entryName = sanitizeZipEntryName(rawName, usedNames);
    const nameBytes = encoder.encode(entryName) as Uint8Array<ArrayBuffer>;
    const { dosTime, dosDate } = getDosDateTime();
    const localHeaderOffset = offset;

    await writeChunk(buildLocalHeader(nameBytes, dosTime, dosDate));

    const crc = (updateCrc32(0xffffffff, bytes) ^ 0xffffffff) >>> 0;
    const size = bytes.byteLength;
    if (size > 0) {
      await writeChunk(bytes);
    }
    await writeChunk(buildDataDescriptor(crc, size));

    records.push({
      nameBytes,
      crc32: crc,
      size,
      localHeaderOffset,
      dosTime,
      dosDate,
    });

    return { entryName, size, crc32: crc };
  };

  const finalize = async (): Promise<{ totalBytes: number; entryCount: number }> => {
    if (finalized) {
      return { totalBytes: offset, entryCount: records.length };
    }
    finalized = true;

    const cdOffset = offset;
    for (const rec of records) {
      const cdHeader = new Uint8Array(46 + rec.nameBytes.byteLength);
      const view = new DataView(cdHeader.buffer);
      view.setUint32(0, 0x02014b50, true); // Central directory file header signature
      view.setUint16(4, 20, true); // Version made by
      view.setUint16(6, 20, true); // Version needed to extract
      view.setUint16(8, 0x0808, true); // General purpose flags
      view.setUint16(10, 0, true); // Compression method: STORE
      view.setUint16(12, rec.dosTime, true);
      view.setUint16(14, rec.dosDate, true);
      view.setUint32(16, rec.crc32 >>> 0, true);
      view.setUint32(20, rec.size >>> 0, true);
      view.setUint32(24, rec.size >>> 0, true);
      view.setUint16(28, rec.nameBytes.byteLength, true);
      view.setUint16(30, 0, true); // Extra field length
      view.setUint16(32, 0, true); // File comment length
      view.setUint16(34, 0, true); // Disk number start
      view.setUint16(36, 0, true); // Internal file attributes
      view.setUint32(38, 0, true); // External file attributes
      view.setUint32(42, rec.localHeaderOffset >>> 0, true);
      cdHeader.set(rec.nameBytes, 46);
      await writeChunk(cdHeader);
    }

    const cdSize = offset - cdOffset;
    const eocd = new Uint8Array(22);
    const eocdView = new DataView(eocd.buffer);
    eocdView.setUint32(0, 0x06054b50, true); // End of central directory signature
    eocdView.setUint16(4, 0, true); // Number of this disk
    eocdView.setUint16(6, 0, true); // Disk where central directory starts
    eocdView.setUint16(8, records.length, true); // Entries on this disk
    eocdView.setUint16(10, records.length, true); // Total entries
    eocdView.setUint32(12, cdSize >>> 0, true);
    eocdView.setUint32(16, cdOffset >>> 0, true);
    eocdView.setUint16(20, 0, true); // Comment length
    await writeChunk(eocd);

    return { totalBytes: offset, entryCount: records.length };
  };

  return {
    addStreamEntry,
    addBytesEntry,
    finalize,
    getEntryCount: () => records.length,
    getByteOffset: () => offset,
  };
}

function isPassphraseMismatchError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return /incorrect passphrase|tampered encrypted file/i.test(err.message);
}

function isAbortError(err: unknown): boolean {
  return Boolean(
    err &&
      typeof err === 'object' &&
      'name' in err &&
      (err as { name?: string }).name === 'AbortError'
  );
}

async function peekStreamMagicPrefix(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  minBytes = 6
): Promise<{ prefix: Uint8Array<ArrayBuffer>; eof: boolean }> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  let eof = false;

  while (total < minBytes) {
    const { done, value } = await reader.read();
    if (done) {
      eof = true;
      break;
    }
    if (value && value.byteLength > 0) {
      chunks.push(value);
      total += value.byteLength;
    }
  }

  const prefix = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    prefix.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { prefix, eof };
}

function getShowSaveFilePicker():
  | ((options?: { suggestedName?: string }) => Promise<FileSystemFileHandle>)
  | null {
  if (
    typeof window !== 'undefined' &&
    typeof (window as unknown as { showSaveFilePicker?: unknown }).showSaveFilePicker === 'function'
  ) {
    return (
      window as unknown as {
        showSaveFilePicker: (options?: { suggestedName?: string }) => Promise<FileSystemFileHandle>;
      }
    ).showSaveFilePicker.bind(window);
  }
  return null;
}

function triggerZipBlobDownload(
  parts: Uint8Array<ArrayBuffer>[],
  filename: string,
  revokeAfterMs?: number
): string {
  const blob = new Blob(parts, { type: 'application/zip' });
  const blobUrl = URL.createObjectURL(blob);

  const anchor = document.createElement('a');
  anchor.href = blobUrl;
  anchor.download = filename;
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);

  if (typeof revokeAfterMs === 'number') {
    setTimeout(() => URL.revokeObjectURL(blobUrl), revokeAfterMs);
  }
  return blobUrl;
}

/**
 * Fetches every item in an encrypted share bundle under one bundleSession lease,
 * decrypts `.abenc` items locally via Web Crypto (ABENC1 or ABENC2), leaves plaintext
 * items untouched, handles per-item passphrase mismatches via `onPassphraseMismatch`,
 * and streams the assembled plaintext ZIP to disk (or Blob fallback).
 */
export async function downloadDecryptedBundleZip(
  options: DownloadDecryptedBundleZipOptions
): Promise<DownloadDecryptedBundleZipResult> {
  const {
    items,
    passphrase,
    zipFilename,
    fetchItem,
    onProgress,
    onPassphraseMismatch,
    revokeAfterMs = 60_000,
    useSaveFilePicker = true,
  } = options;

  if (!isWebCryptoAvailable()) {
    return {
      status: 'error',
      error: 'Private decryption requires a secure HTTPS connection.',
    };
  }
  if (!passphrase) {
    return {
      status: 'error',
      error: 'Enter the passphrase to unlock encrypted files.',
    };
  }
  if (items.length === 0) {
    return {
      status: 'error',
      error: 'No files available in this bundle.',
    };
  }

  let writable: FileSystemWritableFileStream | null = null;
  const blobParts: Uint8Array<ArrayBuffer>[] = [];

  if (useSaveFilePicker) {
    const picker = getShowSaveFilePicker();
    if (picker) {
      try {
        const handle = await picker({ suggestedName: zipFilename });
        writable = await handle.createWritable();
      } catch (pickerErr) {
        if (isAbortError(pickerErr)) {
          return { status: 'aborted' };
        }
        // Fall back to Blob delivery if file picker is unavailable or denied
        writable = null;
      }
    }
  }

  const abortSink = async () => {
    blobParts.length = 0;
    if (writable) {
      try {
        await writable.abort?.();
      } catch {}
      writable = null;
    }
  };

  const zipWriter = createStreamingZipWriter({
    write: async (chunk) => {
      if (writable) {
        await writable.write(chunk);
      } else {
        blobParts.push(chunk);
      }
    },
  });

  const bundleSession = generateBundleSessionId();
  const totalItems = items.length;
  const skippedItems: BundleZipItemDescriptor[] = [];

  const emitProgress = (
    completedItems: number,
    itemIndex: number,
    currentName: string,
    stage: BundleDownloadProgress['stage'],
    itemPercent: number | null
  ) => {
    if (!onProgress) return;
    const itemFraction = itemPercent !== null ? Math.max(0, Math.min(100, itemPercent)) / 100 : 0;
    const overallPercent = Math.min(
      99,
      Math.round(((completedItems + itemFraction) / totalItems) * 100)
    );
    onProgress({
      itemIndex,
      completedItems,
      totalItems,
      currentName,
      stage,
      itemPercent,
      overallPercent,
    });
  };

  try {
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const isItemEncrypted = !item.isDirectory && isEncryptedPayloadFilename(item.name);
      const displayName = isItemEncrypted ? stripEncryptedExtension(item.name) : item.name;

      if (!isItemEncrypted) {
        emitProgress(i, item.index, displayName, 'fetching', 0);
        const response = await fetchItem(item.index, bundleSession);
        if (response === BUNDLE_FETCH_ABORT) {
          await abortSink();
          return { status: 'aborted' };
        }
        const entryName = item.isDirectory ? `${item.name}.zip` : item.name;
        const headerLen = Number(response.headers.get('content-length'));
        const expectedBytes =
          Number.isFinite(headerLen) && headerLen > 0 ? headerLen : item.size;

        if (response.body && typeof response.body.getReader === 'function') {
          await zipWriter.addStreamEntry(entryName, response.body, (written) => {
            const pct =
              expectedBytes > 0 ? Math.min(100, Math.round((written / expectedBytes) * 100)) : null;
            emitProgress(i, item.index, displayName, 'archiving', pct);
          });
        } else {
          const bytes = new Uint8Array(await response.arrayBuffer());
          await zipWriter.addBytesEntry(entryName, bytes);
          emitProgress(i, item.index, displayName, 'archiving', 100);
        }
        continue;
      }

      // Encrypted bundle item: supports ABENC2 streaming decrypt + ABENC1 buffer decrypt + passphrase mismatch retry/skip
      let activePassphrase = passphrase;
      let cachedAbenc1Bytes: Uint8Array<ArrayBuffer> | null = null;
      let itemResolved = false;

      while (!itemResolved) {
        try {
          if (cachedAbenc1Bytes) {
            emitProgress(i, item.index, displayName, 'decrypting', 50);
            const decrypted = await decryptBufferAesGcm(
              cachedAbenc1Bytes,
              activePassphrase,
              item.name
            );
            await zipWriter.addBytesEntry(decrypted.name, decrypted.bytes);
            cachedAbenc1Bytes = null;
            itemResolved = true;
            emitProgress(i, item.index, decrypted.name, 'archiving', 100);
            continue;
          }

          emitProgress(i, item.index, displayName, 'fetching', 0);
          const response = await fetchItem(item.index, bundleSession);
          if (response === BUNDLE_FETCH_ABORT) {
            await abortSink();
            return { status: 'aborted' };
          }

          const headerLen = Number(response.headers.get('content-length'));
          const resolvedTotal =
            Number.isFinite(headerLen) && headerLen > 0 ? headerLen : item.size;

          if (response.body && typeof response.body.getReader === 'function') {
            const reader = response.body.getReader();
            const { prefix, eof } = await peekStreamMagicPrefix(reader, 6);
            const format = detectAbencFormat(prefix);

            if (format === 'ABENC2') {
              emitProgress(i, item.index, displayName, 'decrypting', 0);
              const opened = await openAbenc2DecryptStream(
                reader,
                prefix,
                activePassphrase,
                item.name,
                resolvedTotal,
                (progress) => {
                  emitProgress(i, item.index, displayName, 'decrypting', progress.percent);
                }
              );
              try {
                await zipWriter.addStreamEntry(opened.name, opened.plaintextStream);
              } catch (streamErr) {
                await opened.cancel().catch(() => {});
                throw streamErr;
              }
              itemResolved = true;
              emitProgress(i, item.index, opened.name, 'archiving', 100);
              continue;
            }

            // Legacy ABENC1 (or small buffer)
            const cipherBytes = eof
              ? prefix
              : await readStreamWithProgress(reader, resolvedTotal, [prefix], (progress) => {
                  emitProgress(i, item.index, displayName, 'fetching', progress.percent);
                });
            cachedAbenc1Bytes = cipherBytes;
            emitProgress(i, item.index, displayName, 'decrypting', 50);
            const decrypted = await decryptBufferAesGcm(cipherBytes, activePassphrase, item.name);
            await zipWriter.addBytesEntry(decrypted.name, decrypted.bytes);
            cachedAbenc1Bytes = null;
            itemResolved = true;
            emitProgress(i, item.index, decrypted.name, 'archiving', 100);
          } else {
            const cipherBytes = await readResponseWithProgress(
              response,
              resolvedTotal,
              (progress) => {
                emitProgress(i, item.index, displayName, 'fetching', progress.percent);
              }
            );
            cachedAbenc1Bytes = cipherBytes;
            emitProgress(i, item.index, displayName, 'decrypting', 50);
            const decrypted = await decryptBufferAesGcm(cipherBytes, activePassphrase, item.name);
            await zipWriter.addBytesEntry(decrypted.name, decrypted.bytes);
            cachedAbenc1Bytes = null;
            itemResolved = true;
            emitProgress(i, item.index, decrypted.name, 'archiving', 100);
          }
        } catch (err) {
          if (isPassphraseMismatchError(err) && onPassphraseMismatch) {
            const decision = await onPassphraseMismatch({
              item,
              displayName,
              error: err instanceof Error ? err.message : 'Incorrect passphrase',
            });
            if (decision.action === 'retry') {
              activePassphrase = decision.passphrase;
              continue;
            }
            if (decision.action === 'skip') {
              cachedAbenc1Bytes = null;
              skippedItems.push(item);
              itemResolved = true;
              continue;
            }
            cachedAbenc1Bytes = null;
            await abortSink();
            return { status: 'aborted' };
          }
          throw err;
        }
      }
    }

    if (zipWriter.getEntryCount() === 0) {
      await abortSink();
      return {
        status: 'error',
        error: 'No files were unlocked for the ZIP archive.',
      };
    }

    onProgress?.({
      itemIndex: -1,
      completedItems: totalItems,
      totalItems,
      currentName: zipFilename,
      stage: 'finalizing',
      itemPercent: 100,
      overallPercent: 100,
    });

    const { totalBytes, entryCount } = await zipWriter.finalize();

    if (writable) {
      await writable.close();
      writable = null;
      return {
        status: 'success',
        filename: zipFilename,
        includedCount: entryCount,
        skippedItems,
        totalBytes,
        deliveryMode: 'direct_disk',
        blobUrl: '',
      };
    }

    const blobUrl = triggerZipBlobDownload(blobParts, zipFilename, revokeAfterMs);
    blobParts.length = 0;

    return {
      status: 'success',
      filename: zipFilename,
      includedCount: entryCount,
      skippedItems,
      totalBytes,
      deliveryMode: 'blob',
      blobUrl,
    };
  } catch (err) {
    await abortSink();
    const message =
      err instanceof Error && err.message ? err.message : 'Could not decrypt and assemble bundle ZIP.';
    return { status: 'error', error: message };
  }
}
