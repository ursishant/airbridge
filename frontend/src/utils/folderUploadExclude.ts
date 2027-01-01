import {
  compileExcludeMatcher,
  compileFolderExcludeOptions,
  compileGitignoreLayer,
  isGitignored,
  type ExcludeMatcher,
  type FolderExcludeOptions,
  type GitignoreLayer,
} from './excludePatterns.ts';
import {
  hasHiddenPathSegment,
  type PartitionedFiles,
  type TraversedFile,
} from './folderUpload.ts';

function resolveMatcherAndGitignore(options?: FolderExcludeOptions | null): {
  excludeMatcher: ExcludeMatcher | null;
  useGitignore: boolean;
} {
  if (!options) {
    return { excludeMatcher: null, useGitignore: false };
  }
  let useGitignore = Boolean(options.useGitignore || options.prefs?.useGitignore);

  if (options.excludeMatcher) {
    return {
      excludeMatcher: options.excludeMatcher.isEmpty ? null : options.excludeMatcher,
      useGitignore,
    };
  }

  if (options.prefs) {
    const compiled = compileFolderExcludeOptions(options.prefs);
    useGitignore = Boolean(options.useGitignore ?? compiled.options.useGitignore);
    const matcher = compiled.options.excludeMatcher ?? null;
    return {
      excludeMatcher: matcher && !matcher.isEmpty ? matcher : null,
      useGitignore,
    };
  }

  if (Array.isArray(options.excludePatterns) && options.excludePatterns.length > 0) {
    const matcher = compileExcludeMatcher(options.excludePatterns);
    return {
      excludeMatcher: matcher.isEmpty ? null : matcher,
      useGitignore,
    };
  }

  return { excludeMatcher: null, useGitignore };
}

function splitRootAndWithin(relPath: string): { root: string; within: string; baseName: string } {
  const clean = relPath.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
  const segments = clean ? clean.split('/').filter(Boolean) : [];
  if (segments.length === 0) return { root: '', within: '', baseName: '' };
  if (segments.length === 1) return { root: '', within: segments[0], baseName: segments[0] };
  return {
    root: segments[0],
    within: segments.slice(1).join('/'),
    baseName: segments[segments.length - 1],
  };
}

function isPathGitignoredWithAncestors(
  layers: readonly GitignoreLayer[],
  relWithinRoot: string,
): boolean {
  if (layers.length === 0 || !relWithinRoot) return false;
  const segments = relWithinRoot.split('/').filter(Boolean);
  if (segments.length === 0) return false;
  for (let len = 1; len < segments.length; len += 1) {
    const ancestor = segments.slice(0, len).join('/');
    if (isGitignored(layers, ancestor, true)) {
      return true;
    }
  }
  return isGitignored(layers, relWithinRoot, false);
}

export function emitPartitionToasts(
  skippedExcludedCount: number,
  skippedHiddenCount: number,
  emptyShareable: boolean,
  showToast: (msg: string, type?: 'info' | 'success' | 'error' | 'warning') => void,
  t: (key: any, params?: Record<string, string | number>) => string,
): void {
  if (emptyShareable) {
    if (skippedExcludedCount > 0 && skippedHiddenCount === 0) {
      showToast(t('app.allFilesExcluded', { count: skippedExcludedCount.toLocaleString() }), 'info');
      return;
    }
    if (skippedExcludedCount > 0) {
      showToast(
        t(skippedExcludedCount === 1 ? 'app.skippedExcludedOne' : 'app.skippedExcludedMany', {
          count: skippedExcludedCount.toLocaleString(),
        }),
        'info',
      );
    }
    if (skippedHiddenCount > 0 || skippedExcludedCount === 0) {
      showToast(t('app.hiddenFilesBlocked'), 'error');
    }
    return;
  }
  if (skippedExcludedCount > 0) {
    showToast(
      t(skippedExcludedCount === 1 ? 'app.skippedExcludedOne' : 'app.skippedExcludedMany', {
        count: skippedExcludedCount.toLocaleString(),
      }),
      'info',
    );
  }
  if (skippedHiddenCount > 0) {
    showToast(
      t(skippedHiddenCount === 1 ? 'app.skippedHiddenOne' : 'app.skippedHiddenMany', {
        count: skippedHiddenCount.toLocaleString(),
      }),
      'info',
    );
  }
}

export async function partitionUploadFilesWithExcludes(
  items: TraversedFile[],
  options?: FolderExcludeOptions | null,
): Promise<PartitionedFiles> {
  const { excludeMatcher, useGitignore } = resolveMatcherAndGitignore(options);
  const layersByRoot = new Map<string, GitignoreLayer[]>();

  if (useGitignore) {
    const gitignoreItems: Array<{
      item: TraversedFile;
      root: string;
      baseRelPosix: string;
    }> = [];

    for (const item of items) {
      if (item.excludedReason) continue;
      const candidatePath = item.relativePath || item.file.name || '';
      const { root, within, baseName } = splitRootAndWithin(candidatePath);
      if (baseName !== '.gitignore') continue;

      const parentPath = within.includes('/')
        ? within.slice(0, within.lastIndexOf('/'))
        : '';
      if (hasHiddenPathSegment(root) || hasHiddenPathSegment(parentPath)) {
        continue;
      }

      gitignoreItems.push({ item, root, baseRelPosix: parentPath });
    }

    for (const entry of gitignoreItems) {
      try {
        const text = await entry.item.file.text();
        const layer = compileGitignoreLayer(text, entry.baseRelPosix);
        if (layer.rules.length > 0) {
          const list = layersByRoot.get(entry.root) ?? [];
          list.push(layer);
          layersByRoot.set(entry.root, list);
        }
      } catch {
        // Ignore unreadable .gitignore files rather than failing the whole drop
      }
    }

    for (const list of layersByRoot.values()) {
      list.sort((a, b) => a.baseSegments.length - b.baseSegments.length);
    }
  }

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
    const { root, within, baseName } = splitRootAndWithin(candidatePath);

    if (
      excludeMatcher &&
      excludeMatcher.isExcluded(candidatePath, baseName, false, within || null)
    ) {
      skippedExcluded.push(item);
      continue;
    }

    if (hasHiddenPathSegment(candidatePath)) {
      skippedHidden.push(item);
      continue;
    }

    if (useGitignore && within) {
      const layers = layersByRoot.get(root);
      if (layers && layers.length > 0 && isPathGitignoredWithAncestors(layers, within)) {
        skippedExcluded.push(item);
        continue;
      }
    }

    shareable.push(item);
  }

  return { shareable, skippedHidden, skippedExcluded };
}

const SCAN_CONCURRENCY = 16;

function readFileEntry(entry: any, rel: string): Promise<File> {
  return new Promise<File>((resolveFile, rejectFile) => {
    entry.file(
      resolveFile,
      () =>
        rejectFile(
          new Error(`Could not read ${rel}. Select the folder again using the Folder button.`),
        ),
    );
  });
}

export async function scanDataTransferItemsWithExcludes(
  items: DataTransferItemList,
  options?: FolderExcludeOptions | null,
): Promise<TraversedFile[]> {
  const { excludeMatcher, useGitignore } = resolveMatcherAndGitignore(options);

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
    rootName: string;
    layers: readonly GitignoreLayer[];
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

    const enqueueEntry = (
      entry: any,
      currentPath = '',
      rootName = '',
      layers: readonly GitignoreLayer[] = [],
    ) => {
      if (!entry || settled) return;
      const entryName = typeof entry.name === 'string' ? entry.name : '';
      const rel = currentPath ? `${currentPath}/${entryName}` : entryName;
      const isDir = Boolean(entry.isDirectory);
      const effectiveRoot = rootName || (isDir ? entryName : '');
      const relWithinRoot =
        rootName && rel.startsWith(`${rootName}/`) ? rel.slice(rootName.length + 1) : '';

      if (entry.isFile && entryName === '.gitignore' && useGitignore) {
        results.push({
          file: new File([], entryName),
          relativePath: rel,
          excludedReason: 'hidden',
        });
        return;
      }

      if (
        excludeMatcher &&
        excludeMatcher.isExcluded(rel, entryName, isDir, relWithinRoot || null)
      ) {
        results.push({
          file: new File([], entryName),
          relativePath: rel,
          excludedReason: 'filter',
        });
        return;
      }

      if (hasHiddenPathSegment(entryName)) {
        results.push({
          file: new File([], entryName),
          relativePath: rel,
          excludedReason: 'hidden',
        });
        return;
      }

      if (useGitignore && layers.length > 0 && relWithinRoot) {
        if (isGitignored(layers, relWithinRoot, isDir)) {
          results.push({
            file: new File([], entryName),
            relativePath: rel,
            excludedReason: 'gitignore',
          });
          return;
        }
      }

      if (entry.isFile || entry.isDirectory) {
        queue.push({ entry, currentPath, rootName: effectiveRoot, layers });
      }
    };

    const processTask = async (task: ScanTask): Promise<void> => {
      const { entry, currentPath, rootName, layers } = task;
      const entryName = typeof entry.name === 'string' ? entry.name : '';
      const rel = currentPath ? `${currentPath}/${entryName}` : entryName;

      if (entry.isFile) {
        const file = await readFileEntry(entry, rel);
        if (!settled) {
          results.push({ file, relativePath: rel });
        }
      } else if (entry.isDirectory) {
        const dirReader = entry.createReader();
        const effectiveRoot = rootName || entryName;
        if (!useGitignore) {
          while (!settled) {
            const entries = await new Promise<any[]>((resolveEntries, rejectEntries) => {
              dirReader.readEntries(
                resolveEntries,
                () =>
                  rejectEntries(
                    new Error(
                      `Could not read ${rel}. Select the folder again using the Folder button.`,
                    ),
                  ),
              );
            });
            if (entries.length === 0) return;
            for (const child of entries) {
              enqueueEntry(child, rel, effectiveRoot, layers);
            }
            schedule();
          }
          return;
        }

        const allChildren: any[] = [];
        while (!settled) {
          const entries = await new Promise<any[]>((resolveEntries, rejectEntries) => {
            dirReader.readEntries(
              resolveEntries,
              () =>
                rejectEntries(
                  new Error(
                    `Could not read ${rel}. Select the folder again using the Folder button.`,
                  ),
                ),
            );
          });
          if (entries.length === 0) break;
          for (const child of entries) {
            allChildren.push(child);
          }
        }
        if (settled) return;

        let childLayers: readonly GitignoreLayer[] = layers;
        const gitignoreEntry = allChildren.find(
          (child) => child && child.isFile && child.name === '.gitignore',
        );
        if (gitignoreEntry) {
          try {
            const gitignoreRel = `${rel}/.gitignore`;
            const gitignoreFile = await readFileEntry(gitignoreEntry, gitignoreRel);
            const content = await gitignoreFile.text();
            const dirWithinRoot =
              effectiveRoot && rel.startsWith(`${effectiveRoot}/`)
                ? rel.slice(effectiveRoot.length + 1)
                : '';
            const layer = compileGitignoreLayer(content, dirWithinRoot);
            if (layer.rules.length > 0) {
              childLayers = [...layers, layer];
            }
          } catch {
            // Ignore unreadable .gitignore files rather than failing the folder drop
          }
        }

        if (settled) return;
        for (const child of allChildren) {
          enqueueEntry(child, rel, effectiveRoot, childLayers);
        }
        schedule();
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
          },
        );
      }
      if (activeWorkers === 0 && queueHead >= queue.length && !settled) {
        settled = true;
        resolve();
      }
    };

    for (const rootEntry of rootEntries) {
      enqueueEntry(rootEntry, '', '', []);
    }
    schedule();
  });

  return results;
}
