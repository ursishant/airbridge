import type { VaultFileItem } from '../hooks/useVaultFiles';
import type { TransferJob } from './transferManager';
import { isEncryptedPayloadFilename } from './e2ee';
import {
  classifyVaultFile,
  type IndexedVaultFile,
  type VaultFileCategory,
  type VaultFileClassification,
  type VaultFilterCategory,
} from './fileClassification';
import { isPreviewableFile } from './filePreview';
import { canRequestGridThumbnail, getGridImageKey } from './thumbnailGuard';
import { normalizeVaultShareRelPath } from './vaultItemActions';

export interface VaultRowMetadata {
  file: VaultFileItem;
  classification: VaultFileClassification;
  nameLower: string;
  isDirectory: boolean;
  leafName: string;
  parentPrefix: string;
  isEncrypted: boolean;
  canPreview: boolean;
  typeLabel: string;
  trackingKey: string;
  shareRelPath: string;
  gridImageKey: string;
  canRequestThumbnail: boolean;
}

export interface FolderRowMetadata {
  entry: VaultFileItem;
  nameLower: string;
  leafName: string;
  parentPrefix: string;
  isEncrypted: boolean;
  canPreview: boolean;
  typeLabel: string;
  trackingKey: string;
  shareRelPath: string;
  renameTargetPath: string;
}

function splitPathParts(name: string): { leafName: string; parentPrefix: string } {
  const slashIndex = name.lastIndexOf('/');
  if (slashIndex === -1) {
    return { leafName: name, parentPrefix: '' };
  }
  const leafName = name.slice(slashIndex + 1) || name;
  const parentPrefix = name.slice(0, slashIndex + 1);
  return { leafName, parentPrefix };
}

/**
 * Precomputes per-row metadata once per vault file list change so table/grid
 * rendering and filtering never recompute encryption/preview/path checks.
 */
export function buildVaultEntryMetadata(
  entries: readonly IndexedVaultFile<VaultFileItem>[]
): VaultRowMetadata[] {
  const result: VaultRowMetadata[] = new Array(entries.length);
  for (let i = 0; i < entries.length; i += 1) {
    const { file, classification, nameLower } = entries[i];
    const isDirectory = Boolean(file.isDirectory);
    const { leafName, parentPrefix } = splitPathParts(file.name);
    const isEncrypted = !isDirectory && isEncryptedPayloadFilename(file.name);
    const canPreview = isPreviewableFile(file.name, isDirectory);
    const trackingKey = isDirectory ? `${file.name}.zip` : file.name;
    const shareRelPath = normalizeVaultShareRelPath(file.name);
    const gridImageKey = getGridImageKey(file.name, file.modifiedAt, file.size);
    const canRequestThumbnail = canRequestGridThumbnail(file.name, isDirectory);

    result[i] = {
      file,
      classification,
      nameLower,
      isDirectory,
      leafName,
      parentPrefix,
      isEncrypted,
      canPreview,
      typeLabel: classification.label,
      trackingKey,
      shareRelPath,
      gridImageKey,
      canRequestThumbnail,
    };
  }
  return result;
}

/**
 * Filters precomputed vault row metadata by category and search query.
 */
export function filterVaultEntryMetadata(
  entries: readonly VaultRowMetadata[],
  activeCategory: VaultFilterCategory,
  searchQuery: string
): readonly VaultRowMetadata[] {
  const expectedType: VaultFileCategory | null =
    activeCategory === 'folders'
      ? 'folder'
      : activeCategory === 'media'
        ? 'media'
        : activeCategory === 'docs'
          ? 'docs'
          : null;
  const hasSearch = searchQuery.trim().length > 0;
  const normalizedQuery = hasSearch ? searchQuery.toLowerCase() : '';

  if (expectedType === null && !hasSearch) {
    return entries;
  }

  const filtered: VaultRowMetadata[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (expectedType !== null && entry.classification.type !== expectedType) {
      continue;
    }
    if (hasSearch && !entry.nameLower.includes(normalizedQuery)) {
      continue;
    }
    filtered.push(entry);
  }
  return filtered;
}

/**
 * Precomputes per-row metadata once per opened folder file list change.
 */
export function buildFolderEntryMetadata(
  folderName: string,
  files: readonly VaultFileItem[]
): FolderRowMetadata[] {
  const result: FolderRowMetadata[] = new Array(files.length);
  for (let i = 0; i < files.length; i += 1) {
    const entry = files[i];
    const { leafName, parentPrefix } = splitPathParts(entry.name);
    const isEncrypted = isEncryptedPayloadFilename(leafName);
    const canPreview = isPreviewableFile(leafName, false);
    const typeLabel = classifyVaultFile(leafName).label;
    const trackingKey = `${folderName}/${entry.name}`;
    const shareRelPath = normalizeVaultShareRelPath(trackingKey);
    const renameTargetPath = trackingKey.replace(/\/+/g, '/');

    result[i] = {
      entry,
      nameLower: entry.name.toLowerCase(),
      leafName,
      parentPrefix,
      isEncrypted,
      canPreview,
      typeLabel,
      trackingKey,
      shareRelPath,
      renameTargetPath,
    };
  }
  return result;
}

export interface VaultShareTarget {
  relPath: string;
  name: string;
  size: number;
  isDirectory?: boolean;
  fileCount?: number;
}

export interface VaultRowActions {
  getActiveDownloadForKey: (trackingKey: string) => TransferJob | undefined;
  onImageError: (meta: VaultRowMetadata, useRawFallback: boolean) => void;
  onToggleSelect: (filename: string) => void;
  onStartRename: (filename: string) => void;
  onCancelRename: () => void;
  onItemRenamed: (originalName: string, updatedName: string) => void;
  onRenameError: (msg: string) => void;
  onOpenFolder: (file: VaultFileItem) => void;
  onPreview: (file: VaultFileItem) => void;
  onDecrypt: (target: { path: string; name: string; size?: number }) => void;
  onDownload: (url: string, filename: string, fileSize?: number, trackingKey?: string) => void;
  onShare: (target: VaultShareTarget) => void;
  onReveal: (filename: string) => void;
  onRequestDelete: (target: { name: string; isDirectory?: boolean }) => void;
}

export function createVaultItemHandlers(actions: VaultRowActions, meta: VaultRowMetadata) {
  const { file, trackingKey, shareRelPath, isDirectory } = meta;
  return {
    select: () => actions.onToggleSelect(file.name),
    rename: () => actions.onStartRename(file.name),
    renamed: (updatedName: string) => actions.onItemRenamed(file.name, updatedName),
    open: () => actions.onOpenFolder(file),
    preview: () => actions.onPreview(file),
    decrypt: () => actions.onDecrypt({ path: file.path, name: file.name, size: file.size }),
    download: () => actions.onDownload(file.path, trackingKey, file.size),
    downloadEncrypted: () => actions.onDownload(file.path, file.name, file.size),
    share: () =>
      actions.onShare({
        relPath: shareRelPath,
        name: file.name,
        size: file.size,
        isDirectory,
        fileCount: file.fileCount,
      }),
    reveal: () => actions.onReveal(file.name),
    del: () => actions.onRequestDelete({ name: file.name, isDirectory: file.isDirectory }),
  };
}
