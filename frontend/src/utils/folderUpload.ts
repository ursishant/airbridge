import type { FolderExcludeOptions } from './excludePatterns.ts';

export type { FolderExcludeOptions };

export type ExcludedReason = 'hidden' | 'filter' | 'gitignore';

export interface TraversedFile {
  file: File;
  relativePath: string;
  /** Set on zero-byte placeholders pruned during drag-and-drop traversal. */
  excludedReason?: ExcludedReason;
}

export interface PartitionedFiles {
  shareable: TraversedFile[];
  skippedHidden: TraversedFile[];
  skippedExcluded: TraversedFile[];
}

type FolderUploadExcludeModule = typeof import('./folderUploadExclude.ts');

let excludeHelperPromise: Promise<FolderUploadExcludeModule> | null = null;
function loadExcludeHelper(): Promise<FolderUploadExcludeModule> {
  excludeHelperPromise ??= import('./folderUploadExclude.ts');
  return excludeHelperPromise;
}

/**
 * Mirrors the server's vaultPaths.hasHiddenPathSegment rule so client folder
 * uploads can skip dot-prefixed entries (e.g. `.git/`, `.DS_Store`, `.env`)
 * instead of failing an entire multipart batch with HTTP 403.
 */
export function hasHiddenPathSegment(relPath: string | null | undefined): boolean {
  if (typeof relPath !== 'string' || !relPath) return false;
  return relPath
    .replace(/\\/g, '/')
    .split('/')
    .filter(Boolean)
    .some((segment) => segment.trim().startsWith('.'));
}

/**
 * Synchronously partitions traversed files into shareable items, hidden dot-prefixed
 * items that the server vault blocks, and items excluded by a pre-compiled matcher
 * or traversal-pruned placeholders.
 */
export function partitionHiddenFiles(
  items: TraversedFile[],
  options?: FolderExcludeOptions | null,
): PartitionedFiles {
  const excludeMatcher =
    options?.excludeMatcher && !options.excludeMatcher.isEmpty
      ? options.excludeMatcher
      : null;
  const shareable: TraversedFile[] = [];
  const skippedHidden: TraversedFile[] = [];
  const skippedExcluded: TraversedFile[] = [];

  for (const item of items) {
    if (item.excludedReason === 'hidden') {
      skippedHidden.push(item);
      continue;
    }
    if (item.excludedReason === 'filter' || item.excludedReason === 'gitignore') {
      skippedExcluded.push(item);
      continue;
    }

    const candidatePath = item.relativePath || item.file.name || '';
    if (excludeMatcher) {
      const clean = candidatePath.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
      const segments = clean ? clean.split('/').filter(Boolean) : [];
      const baseName = segments.length > 0 ? segments[segments.length - 1] : '';
      const within = segments.length > 1 ? segments.slice(1).join('/') : null;
      if (excludeMatcher.isExcluded(candidatePath, baseName, false, within)) {
        skippedExcluded.push(item);
        continue;
      }
    }

    if (hasHiddenPathSegment(candidatePath)) {
      skippedHidden.push(item);
    } else {
      shareable.push(item);
    }
  }

  return { shareable, skippedHidden, skippedExcluded };
}

/**
 * Asynchronously partitions traversed files (including `<input webkitdirectory>`
 * and fallback `FileList` drops), applying glob exclude patterns, nested `.gitignore`
 * rules (when enabled), and hidden dot-file protection.
 */
export async function partitionUploadFilesAsync(
  items: TraversedFile[],
  options?: FolderExcludeOptions | null,
): Promise<PartitionedFiles> {
  if (!options) {
    return partitionHiddenFiles(items);
  }
  const helper = await loadExcludeHelper();
  return helper.partitionUploadFilesWithExcludes(items, options);
}

/**
 * Splits an array of items into batches of at most batchSize.
 * Prevents exceeding server multipart limits while keeping high LAN throughput.
 */
export function chunkFileArray<T>(items: T[], batchSize = 200): T[][] {
  if (!items || items.length === 0) return [];
  const batches: T[][] = [];
  for (let i = 0; i < items.length; i += batchSize) {
    batches.push(items.slice(i, i + batchSize));
  }
  return batches;
}

/**
 * Recursively scans files and directories from DataTransfer items (drag and drop)
 * using the HTML5 FileSystem API (webkitGetAsEntry) with bounded concurrency.
 *
 * Dot-prefixed hidden entries (`hasHiddenPathSegment`), entries matching active
 * exclude globs, and entries matching nested `.gitignore` rules (when enabled)
 * are pruned in `enqueueEntry` without invoking `entry.file()` or
 * `entry.createReader()` and are returned as zero-byte placeholder `TraversedFile`
 * entries. Callers must filter results through `partitionHiddenFiles` or
 * `partitionUploadFilesAsync` before uploading.
 */
export async function scanDataTransferItems(
  items: DataTransferItemList | null,
  options?: FolderExcludeOptions | null,
): Promise<TraversedFile[]> {
  if (!items || items.length === 0) return [];
  const helper = await loadExcludeHelper();
  return helper.scanDataTransferItemsWithExcludes(items, options);
}

/**
 * Extracts TraversedFiles from a FileList (such as from `<input type="file" webkitdirectory />`)
 */
export function extractFilesFromList(fileList: FileList): TraversedFile[] {
  const results: TraversedFile[] = [];
  for (let i = 0; i < fileList.length; i++) {
    const f = fileList[i];
    results.push({
      file: f,
      relativePath: (f as any).webkitRelativePath || f.name,
    });
  }
  return results;
}
