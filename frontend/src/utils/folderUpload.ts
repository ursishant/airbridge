export interface TraversedFile {
  file: File;
  relativePath: string;
}

export interface PartitionedFiles {
  shareable: TraversedFile[];
  skippedHidden: TraversedFile[];
}

/**
 * Well-known heavy dependency, build, and virtual-environment directory segments
 * offered as one-click preset exclusions in the pre-upload staging preview and
 * Direct Drop composer.
 */
export const HEAVY_DIRECTORY_SEGMENTS = [
  'node_modules',
  'dist',
  'build',
  '.venv',
  '__pycache__',
  'target',
  'vendor',
] as const;

export type HeavyDirectorySegment = (typeof HEAVY_DIRECTORY_SEGMENTS)[number];

const HEAVY_DIRECTORY_SET: ReadonlySet<string> = new Set<string>(HEAVY_DIRECTORY_SEGMENTS);

function splitNormalizedSegments(relPath: string | null | undefined): string[] {
  if (typeof relPath !== 'string' || !relPath) return [];
  return relPath.replace(/\\/g, '/').split('/').filter(Boolean);
}

/**
 * Returns the outermost well-known heavy directory segment in a file's directory
 * path (ignoring the final filename segment), or null if none is present.
 */
export function getPrimaryHeavyDirectorySegment(
  relPath: string | null | undefined,
): HeavyDirectorySegment | null {
  const segments = splitNormalizedSegments(relPath);
  for (let i = 0; i < segments.length - 1; i += 1) {
    const segment = segments[i].trim();
    if (HEAVY_DIRECTORY_SET.has(segment)) {
      return segment as HeavyDirectorySegment;
    }
  }
  return null;
}

/**
 * Returns true if the relative path resides inside any well-known heavy directory.
 */
export function hasHeavyDirectorySegment(relPath: string | null | undefined): boolean {
  return getPrimaryHeavyDirectorySegment(relPath) !== null;
}

/**
 * Returns true if any item in the list resides inside a well-known heavy directory.
 */
export function hasHeavyDirectoryPaths(
  items: readonly { relativePath?: string; file?: { name?: string } }[],
): boolean {
  return items.some((item) => hasHeavyDirectorySegment(item.relativePath || item.file?.name));
}

/**
 * Mirrors the server's vaultPaths.hasHiddenPathSegment rule so client folder
 * uploads can skip dot-prefixed entries (e.g. `.git/`, `.DS_Store`, `.env`)
 * instead of failing an entire multipart batch with HTTP 403.
 */
export function hasHiddenPathSegment(relPath: string | null | undefined): boolean {
  return splitNormalizedSegments(relPath).some((segment) => segment.trim().startsWith('.'));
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

const SCAN_CONCURRENCY = 16;

/**
 * Recursively scans files and directories from DataTransfer items (drag and drop)
 * using the HTML5 FileSystem API (webkitGetAsEntry) with bounded concurrency.
 *
 * Dot-prefixed hidden files and directories (matching `hasHiddenPathSegment`) are
 * pruned without invoking `entry.file()` or `entry.createReader()` and are returned
 * as zero-byte placeholder `TraversedFile` entries (one placeholder per skipped
 * hidden file or directory). Callers must filter results through
 * `partitionHiddenFiles` before uploading so placeholders are excluded and
 * hidden-item notices are preserved.
 */
export async function scanDataTransferItems(items: DataTransferItemList | null): Promise<TraversedFile[]> {
  if (!items || items.length === 0) return [];

  const results: TraversedFile[] = [];
  const rootEntries: any[] = [];

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item.kind === 'file') {
      if (typeof item.webkitGetAsEntry === 'function') {
        const entry = item.webkitGetAsEntry();
        if (entry) {
          rootEntries.push(entry);
          continue;
        }
      }
      const f = item.getAsFile();
      if (!f) throw new Error('Could not read a dropped file. Select it again using Files or Folder.');
      results.push({
        file: f,
        relativePath: (f as any).webkitRelativePath || f.name,
      });
    }
  }

  if (rootEntries.length === 0) return results;

  interface ScanTask {
    entry: any;
    currentPath: string;
  }

  const queue: ScanTask[] = [];
  let queueHead = 0;
  let activeWorkers = 0;

  await new Promise<void>((resolve, reject) => {
    let settled = false;

    const fail = (err: unknown) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    };

    const enqueueEntry = (entry: any, currentPath = '') => {
      if (!entry || settled) return;
      const entryName = typeof entry.name === 'string' ? entry.name : '';
      const rel = currentPath ? `${currentPath}/${entryName}` : entryName;
      if (hasHiddenPathSegment(entryName)) {
        results.push({
          file: new File([], entryName),
          relativePath: rel,
        });
        return;
      }
      if (entry.isFile || entry.isDirectory) {
        queue.push({ entry, currentPath });
      }
    };

    const processTask = async (task: ScanTask): Promise<void> => {
      const { entry, currentPath } = task;
      const entryName = typeof entry.name === 'string' ? entry.name : '';
      const rel = currentPath ? `${currentPath}/${entryName}` : entryName;

      if (entry.isFile) {
        const file = await new Promise<File>((resolveFile, rejectFile) => {
          entry.file(
            resolveFile,
            () => rejectFile(new Error(`Could not read ${rel}. Select the folder again using the Folder button.`))
          );
        });
        if (!settled) {
          results.push({ file, relativePath: rel });
        }
      } else if (entry.isDirectory) {
        const dirReader = entry.createReader();
        while (!settled) {
          const entries = await new Promise<any[]>((resolveEntries, rejectEntries) => {
            dirReader.readEntries(
              resolveEntries,
              () => rejectEntries(new Error(`Could not read ${rel}. Select the folder again using the Folder button.`))
            );
          });
          if (entries.length === 0) return;
          for (const child of entries) {
            enqueueEntry(child, rel);
          }
          schedule();
        }
      }
    };

    const schedule = () => {
      if (settled) return;
      while (activeWorkers < SCAN_CONCURRENCY && queueHead < queue.length) {
        const task = queue[queueHead++];
        if (queueHead === queue.length) {
          queue.length = 0;
          queueHead = 0;
        }
        activeWorkers++;
        void processTask(task).then(
          () => {
            activeWorkers--;
            if (settled) return;
            schedule();
            if (activeWorkers === 0 && queueHead >= queue.length) {
              settled = true;
              resolve();
            }
          },
          (err) => {
            activeWorkers--;
            fail(err);
          }
        );
      }
      if (activeWorkers === 0 && queueHead >= queue.length && !settled) {
        settled = true;
        resolve();
      }
    };

    for (const rootEntry of rootEntries) {
      enqueueEntry(rootEntry, '');
    }
    schedule();
  });

  return results;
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
