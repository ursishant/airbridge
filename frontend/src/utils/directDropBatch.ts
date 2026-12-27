export const MAX_DIRECT_DROP_BATCH_PREVIEW_ITEMS = 50;

export interface DirectBatchManifestItem {
  name: string;
  relativePath: string;
  size: number;
}

export interface DirectBatchManifest {
  batchTotalBytes: number;
  batchItems: DirectBatchManifestItem[];
  batchOverflowCount: number;
}

export interface DirectQueueItem {
  file: File;
  relativePath: string;
}

function normalizeRelativePath(rawPath: string | undefined, fallbackName: string): string {
  const cleaned = (rawPath || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .trim();
  return cleaned || fallbackName || 'transfer.bin';
}

export function resolveDirectQueueItems(
  files: ReadonlyArray<File>,
  relativePaths?: ReadonlyArray<string>
): DirectQueueItem[] {
  const items: DirectQueueItem[] = [];
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    if (!file) continue;
    const webkitRel = (file as File & { webkitRelativePath?: string }).webkitRelativePath;
    const relativePath = normalizeRelativePath(relativePaths?.[i] || webkitRel, file.name);
    items.push({ file, relativePath });
  }
  return items;
}

export function buildDirectBatchManifest(
  items: ReadonlyArray<DirectQueueItem>,
  maxItems = MAX_DIRECT_DROP_BATCH_PREVIEW_ITEMS
): DirectBatchManifest {
  const cap = Math.max(0, Math.floor(maxItems));
  let batchTotalBytes = 0;
  const batchItems: DirectBatchManifestItem[] = [];

  for (let i = 0; i < items.length; i++) {
    const { file, relativePath } = items[i];
    const size = Number.isFinite(file.size) && file.size > 0 ? file.size : 0;
    batchTotalBytes += size;
    if (batchItems.length < cap) {
      const name = file.name || 'transfer.bin';
      batchItems.push({
        name,
        relativePath: normalizeRelativePath(relativePath, name),
        size,
      });
    }
  }

  return {
    batchTotalBytes,
    batchItems,
    batchOverflowCount: Math.max(0, items.length - batchItems.length),
  };
}

export function parseDirectBatchManifest(
  signal: Record<string, unknown>,
  batchTotal: number
): DirectBatchManifest {
  const rawTotalBytes = Number(signal.batchTotalBytes);
  const batchTotalBytes =
    Number.isFinite(rawTotalBytes) && rawTotalBytes >= 0 ? rawTotalBytes : 0;

  const batchItems: DirectBatchManifestItem[] = [];
  if (Array.isArray(signal.batchItems)) {
    for (const raw of signal.batchItems) {
      if (batchItems.length >= MAX_DIRECT_DROP_BATCH_PREVIEW_ITEMS) break;
      if (!raw || typeof raw !== 'object') continue;
      const entry = raw as Record<string, unknown>;
      const name = typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : '';
      const rawRel = typeof entry.relativePath === 'string' ? entry.relativePath : '';
      const fallback = name || 'transfer.bin';
      const relativePath = normalizeRelativePath(rawRel, fallback);
      const rawSize = Number(entry.size);
      const size = Number.isFinite(rawSize) && rawSize >= 0 ? rawSize : 0;
      if (!name && !rawRel.trim()) continue;
      batchItems.push({
        name: name || relativePath.split('/').pop() || 'transfer.bin',
        relativePath,
        size,
      });
    }
  }

  const rawOverflow = Number(signal.batchOverflowCount);
  const explicitOverflow =
    Number.isFinite(rawOverflow) && rawOverflow > 0 ? Math.floor(rawOverflow) : 0;
  const derivedOverflow =
    batchItems.length > 0 && batchTotal > batchItems.length
      ? batchTotal - batchItems.length
      : 0;

  return {
    batchTotalBytes,
    batchItems,
    batchOverflowCount: Math.max(explicitOverflow, derivedOverflow),
  };
}
