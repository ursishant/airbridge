export interface TraversedFile {
  file: File;
  relativePath: string;
}

export interface PartitionedFiles {
  shareable: TraversedFile[];
  skippedHidden: TraversedFile[];
}

export interface ScanDataTransferResult {
  files: TraversedFile[];
  skippedHiddenCount: number;
}

export interface ScanDataTransferOptions {
  concurrency?: number;
}

export const DEFAULT_SCAN_CONCURRENCY = 16;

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
 * Partitions traversed files into shareable non-hidden items and hidden
 * dot-prefixed items that the server vault blocks.
 */
export function partitionHiddenFiles(items: TraversedFile[]): PartitionedFiles {
  const shareable: TraversedFile[] = [];
  const skippedHidden: TraversedFile[] = [];
  for (const item of items) {
    const candidatePath = item.relativePath || item.file.name || '';
    if (hasHiddenPathSegment(candidatePath)) {
      skippedHidden.push(item);
    } else {
      shareable.push(item);
    }
  }
  return { shareable, skippedHidden };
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
 * using the HTML5 FileSystem API (webkitGetAsEntry).
 * Prunes dot-prefixed hidden entries before reading and bounds concurrent
 * FileSystemEntry IPC operations via a shared work queue.
 */
export async function scanDataTransferItems(
  items: DataTransferItemList | null,
  options?: ScanDataTransferOptions
): Promise<ScanDataTransferResult> {
  if (!items || items.length === 0) {
    return { files: [], skippedHiddenCount: 0 };
  }

  const requestedConcurrency = options?.concurrency;
  const maxConcurrency =
    typeof requestedConcurrency === 'number' && Number.isFinite(requestedConcurrency) && requestedConcurrency >= 1
      ? Math.floor(requestedConcurrency)
      : DEFAULT_SCAN_CONCURRENCY;

  const files: TraversedFile[] = [];
  let skippedHiddenCount = 0;

  // Read DataTransferItem entries synchronously before any await because
  // browsers clear DataTransferItemList once the drop event finishes.
  const topLevelEntries: any[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item.kind === 'file') {
      if (typeof item.webkitGetAsEntry === 'function') {
        const entry = item.webkitGetAsEntry();
        if (entry) {
          topLevelEntries.push(entry);
          continue;
        }
      }
      const f = item.getAsFile();
      if (!f) throw new Error('Could not read a dropped file. Select it again using Files or Folder.');
      const relativePath = (f as any).webkitRelativePath || f.name;
      if (hasHiddenPathSegment(relativePath)) {
        skippedHiddenCount += 1;
        continue;
      }
      files.push({
        file: f,
        relativePath,
      });
    }
  }

  if (topLevelEntries.length === 0) {
    return { files, skippedHiddenCount };
  }

  await new Promise<void>((resolve, reject) => {
    const queue: Array<() => Promise<void>> = [];
    let queueHead = 0;
    let inFlight = 0;
    let pendingCount = 0;
    let settled = false;

    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    const drain = () => {
      while (!settled && inFlight < maxConcurrency && queueHead < queue.length) {
        const task = queue[queueHead];
        queue[queueHead] = undefined as unknown as () => Promise<void>;
        queueHead += 1;
        inFlight += 1;

        task().then(
          () => {
            inFlight -= 1;
            pendingCount -= 1;
            if (settled) return;
            if (pendingCount === 0) {
              settled = true;
              resolve();
            } else {
              drain();
            }
          },
          (err) => {
            inFlight -= 1;
            pendingCount -= 1;
            fail(err);
          }
        );
      }
    };

    const enqueue = (task: () => Promise<void>) => {
      if (settled) return;
      queue.push(task);
      pendingCount += 1;
      drain();
    };

    const scheduleDirectoryBatch = (dirEntry: any, dirPath: string, existingReader?: any) => {
      enqueue(() => {
        const dirReader = existingReader ?? dirEntry.createReader();
        return new Promise<void>((resolveBatch, rejectBatch) => {
          dirReader.readEntries(
            (entries: any[]) => {
              if (settled || !entries || entries.length === 0) {
                resolveBatch();
                return;
              }
              for (const child of entries) {
                scheduleEntry(child, dirPath);
              }
              scheduleDirectoryBatch(dirEntry, dirPath, dirReader);
              resolveBatch();
            },
            () =>
              rejectBatch(
                new Error(`Could not read ${dirPath}. Select the folder again using the Folder button.`)
              )
          );
        });
      });
    };

    const scheduleEntry = (entry: any, currentPath = '') => {
      if (!entry || settled) return;
      if (hasHiddenPathSegment(entry.name)) {
        skippedHiddenCount += 1;
        return;
      }

      if (entry.isFile) {
        const rel = currentPath ? `${currentPath}/${entry.name}` : entry.name;
        enqueue(
          () =>
            new Promise<void>((resolveFile, rejectFile) => {
              entry.file(
                (file: File) => {
                  if (!settled) {
                    files.push({ file, relativePath: rel });
                  }
                  resolveFile();
                },
                () =>
                  rejectFile(
                    new Error(`Could not read ${rel}. Select the folder again using the Folder button.`)
                  )
              );
            })
        );
      } else if (entry.isDirectory) {
        const nextPath = currentPath ? `${currentPath}/${entry.name}` : entry.name;
        scheduleDirectoryBatch(entry, nextPath);
      }
    };

    for (const entry of topLevelEntries) {
      scheduleEntry(entry);
    }

    if (!settled && pendingCount === 0) {
      settled = true;
      resolve();
    }
  });

  return { files, skippedHiddenCount };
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
