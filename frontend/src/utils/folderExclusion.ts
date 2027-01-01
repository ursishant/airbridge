import {
  getPrimaryHeavyDirectorySegment,
  HEAVY_DIRECTORY_SEGMENTS,
  type HeavyDirectorySegment,
} from './folderUpload.ts';

const HEAVY_DIRECTORY_SET: ReadonlySet<string> = new Set<string>(HEAVY_DIRECTORY_SEGMENTS);

export interface ExclusionPlanItem {
  relativePath: string;
  size?: number;
  file?: { name?: string; size?: number };
}

export interface DetectedHeavyDirectory {
  segment: HeavyDirectorySegment;
  fileCount: number;
  totalBytes: number;
  isExcluded: boolean;
}

export interface SubfolderChecklistGroup {
  key: string;
  label: string;
  fileCount: number;
  totalBytes: number;
  heavyPreset: HeavyDirectorySegment | null;
  isExcluded: boolean;
}

export interface FolderExclusionPlan<T extends ExclusionPlanItem> {
  heavyPresets: DetectedHeavyDirectory[];
  subfolderGroups: SubfolderChecklistGroup[];
  includedItems: T[];
  excludedItems: T[];
  excludedItemSet: Set<T>;
  includedCount: number;
  includedBytes: number;
  excludedCount: number;
  excludedBytes: number;
}

function getNormalizedPathSegments(relPath: string | null | undefined): string[] {
  if (typeof relPath !== 'string' || !relPath) return [];
  return relPath
    .replace(/\\/g, '/')
    .split('/')
    .map((segment) => segment.trim())
    .filter(Boolean);
}

function getItemByteSize(item: ExclusionPlanItem): number {
  if (typeof item.size === 'number' && Number.isFinite(item.size) && item.size >= 0) {
    return item.size;
  }
  const fileSize = item.file?.size;
  if (typeof fileSize === 'number' && Number.isFinite(fileSize) && fileSize >= 0) {
    return fileSize;
  }
  return 0;
}

/**
 * Computes detected heavy directory presets, top-level subfolder checklist groups,
 * and the filtered included/excluded item sets for staging and Direct Drop previews.
 */
export function computeFolderExclusionPlan<T extends ExclusionPlanItem>(
  items: readonly T[],
  includedHeavyPresets: ReadonlySet<HeavyDirectorySegment> = new Set(),
  excludedSubfolders: ReadonlySet<string> = new Set(),
): FolderExclusionPlan<T> {
  if (!items || items.length === 0) {
    return {
      heavyPresets: [],
      subfolderGroups: [],
      includedItems: [],
      excludedItems: [],
      excludedItemSet: new Set<T>(),
      includedCount: 0,
      includedBytes: 0,
      excludedCount: 0,
      excludedBytes: 0,
    };
  }

  // Detect whether all items share a single common root folder (e.g. dropping `my-app/`)
  let commonRoot: string | null = null;
  let hasCommonRoot = true;
  const parsedSegments: string[][] = new Array(items.length);

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const segs = getNormalizedPathSegments(item.relativePath || item.file?.name || '');
    parsedSegments[i] = segs;
    if (segs.length < 2) {
      hasCommonRoot = false;
    } else if (hasCommonRoot) {
      if (commonRoot === null) {
        commonRoot = segs[0];
      } else if (commonRoot !== segs[0]) {
        hasCommonRoot = false;
      }
    }
  }
  if (!hasCommonRoot) {
    commonRoot = null;
  }

  const presetMap = new Map<HeavyDirectorySegment, { fileCount: number; totalBytes: number }>();
  const subfolderMap = new Map<
    string,
    { label: string; fileCount: number; totalBytes: number; heavyPreset: HeavyDirectorySegment | null }
  >();

  const includedItems: T[] = [];
  const excludedItems: T[] = [];
  const excludedItemSet = new Set<T>();
  let includedBytes = 0;
  let excludedBytes = 0;

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const segs = parsedSegments[i];
    const byteSize = getItemByteSize(item);

    // 1. Outermost heavy directory preset
    const primaryHeavy = getPrimaryHeavyDirectorySegment(item.relativePath || item.file?.name || '');

    if (primaryHeavy !== null) {
      const existingPreset = presetMap.get(primaryHeavy);
      if (existingPreset) {
        existingPreset.fileCount += 1;
        existingPreset.totalBytes += byteSize;
      } else {
        presetMap.set(primaryHeavy, { fileCount: 1, totalBytes: byteSize });
      }
    }

    // 2. Top-level subfolder group key (scoped to immediate child under commonRoot, or top folder)
    let subfolderKey: string | null = null;
    let subfolderLabel = '';
    let subfolderLeaf = '';

    if (commonRoot !== null) {
      if (segs.length >= 3) {
        subfolderLeaf = segs[1];
        subfolderKey = `${commonRoot}/${subfolderLeaf}`;
        subfolderLabel = `${subfolderLeaf}/`;
      }
    } else if (segs.length >= 2) {
      subfolderLeaf = segs[0];
      subfolderKey = subfolderLeaf;
      subfolderLabel = `${subfolderLeaf}/`;
    }

    if (subfolderKey !== null) {
      const existingSub = subfolderMap.get(subfolderKey);
      if (existingSub) {
        existingSub.fileCount += 1;
        existingSub.totalBytes += byteSize;
      } else {
        const subHeavy = HEAVY_DIRECTORY_SET.has(subfolderLeaf)
          ? (subfolderLeaf as HeavyDirectorySegment)
          : null;
        subfolderMap.set(subfolderKey, {
          label: subfolderLabel,
          fileCount: 1,
          totalBytes: byteSize,
          heavyPreset: subHeavy,
        });
      }
    }

    // 3. Determine inclusion
    const excludedByPreset = primaryHeavy !== null && !includedHeavyPresets.has(primaryHeavy);
    const excludedBySubfolder = subfolderKey !== null && excludedSubfolders.has(subfolderKey);

    if (excludedByPreset || excludedBySubfolder) {
      excludedItems.push(item);
      excludedItemSet.add(item);
      excludedBytes += byteSize;
    } else {
      includedItems.push(item);
      includedBytes += byteSize;
    }
  }

  const heavyPresets: DetectedHeavyDirectory[] = Array.from(presetMap.entries())
    .map(([segment, stats]) => ({
      segment,
      fileCount: stats.fileCount,
      totalBytes: stats.totalBytes,
      isExcluded: !includedHeavyPresets.has(segment),
    }))
    .sort((a, b) => b.totalBytes - a.totalBytes || b.fileCount - a.fileCount || a.segment.localeCompare(b.segment));

  const subfolderGroups: SubfolderChecklistGroup[] = Array.from(subfolderMap.entries())
    .map(([key, stats]) => ({
      key,
      label: stats.label,
      fileCount: stats.fileCount,
      totalBytes: stats.totalBytes,
      heavyPreset: stats.heavyPreset,
      isExcluded:
        excludedSubfolders.has(key) ||
        (stats.heavyPreset !== null && !includedHeavyPresets.has(stats.heavyPreset)),
    }))
    .sort((a, b) => b.totalBytes - a.totalBytes || b.fileCount - a.fileCount || a.label.localeCompare(b.label));

  return {
    heavyPresets,
    subfolderGroups,
    includedItems,
    excludedItems,
    excludedItemSet,
    includedCount: includedItems.length,
    includedBytes,
    excludedCount: excludedItems.length,
    excludedBytes,
  };
}
