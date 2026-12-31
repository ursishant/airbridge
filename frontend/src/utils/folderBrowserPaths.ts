import type { VaultFileItem } from '../hooks/useVaultFiles.ts';
import type { TraversedFile } from './folderUpload.ts';

export interface FolderManifestFileEntry {
  relativePath: string;
  size: number;
  url: string;
}

export interface FolderManifestDirectoryEntry {
  relativePath: string;
}

export interface FolderManifestPayload {
  folderName?: string;
  totalBytes?: number;
  files?: FolderManifestFileEntry[];
  directories?: FolderManifestDirectoryEntry[];
}

export type SubfolderNameValidationError =
  | 'required'
  | 'tooLong'
  | 'noSlashes'
  | 'noLeadingDot'
  | 'invalid';

export type SubfolderNameValidationResult =
  | { ok: true; name: string }
  | { ok: false; error: SubfolderNameValidationError };

const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

function hasAsciiControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/**
 * Encodes each path segment separately so forward slashes remain valid route
 * separators for nested DELETE /api/files/{encoded_path} requests.
 */
export function encodeVaultPathSegments(relPath: string): string {
  return String(relPath || '')
    .replace(/\\/g, '/')
    .split('/')
    .filter(Boolean)
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

/**
 * Prepends the active folder (or selected subfolder) path to each file's
 * relativePath so uploads land directly inside the targeted Vault folder.
 */
export function prefixUploadRelativePaths(
  items: readonly TraversedFile[],
  targetFolderPrefix: string
): TraversedFile[] {
  const cleanPrefix = String(targetFolderPrefix || '')
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '');

  return items.map((item) => {
    const rawRel = (item.relativePath || item.file.name || '').replace(/\\/g, '/').replace(/^\/+/, '');
    const relativePath = cleanPrefix ? `${cleanPrefix}/${rawRel}` : rawRel;
    return {
      file: item.file,
      relativePath,
    };
  });
}

export function validateSubfolderName(rawName: string): SubfolderNameValidationResult {
  const value = typeof rawName === 'string' ? rawName.trim() : '';
  if (!value) {
    return { ok: false, error: 'required' };
  }
  if (value.length > 255) {
    return { ok: false, error: 'tooLong' };
  }
  if (value.includes('/') || value.includes('\\') || value.includes('\0')) {
    return { ok: false, error: 'noSlashes' };
  }
  if (value === '.' || value === '..' || value.startsWith('.')) {
    return { ok: false, error: 'noLeadingDot' };
  }
  if (value.endsWith('.') || hasAsciiControlChar(value) || WINDOWS_RESERVED_NAME_RE.test(value)) {
    return { ok: false, error: 'invalid' };
  }
  return { ok: true, name: value };
}

export function mapFolderManifestEntries(data: FolderManifestPayload): VaultFileItem[] {
  const seenDirs = new Set<string>();
  const mappedDirs: VaultFileItem[] = [];
  if (Array.isArray(data.directories)) {
    for (const entry of data.directories) {
      const rel = typeof entry?.relativePath === 'string' ? entry.relativePath.replace(/^\/+|\/+$/g, '') : '';
      if (!rel || seenDirs.has(rel)) continue;
      seenDirs.add(rel);
      mappedDirs.push({
        name: rel,
        size: 0,
        path: '',
        isDirectory: true,
      });
    }
  }

  const mappedFiles: VaultFileItem[] = (Array.isArray(data.files) ? data.files : []).map((entry) => ({
    name: entry.relativePath,
    size: entry.size,
    path: entry.url,
    isDirectory: false,
  }));

  return [...mappedDirs, ...mappedFiles];
}

export function removeFolderBrowserEntry(
  files: readonly VaultFileItem[],
  entryName: string,
  isDirectory: boolean
): { files: VaultFileItem[]; totalBytes: number } {
  const prefix = `${entryName}/`;
  const nextFiles = files.filter((item) => {
    if (item.name === entryName) return false;
    if (isDirectory && item.name.startsWith(prefix)) return false;
    return true;
  });

  let totalBytes = 0;
  for (const item of nextFiles) {
    if (!item.isDirectory && Number.isFinite(Number(item.size))) {
      totalBytes += Number(item.size);
    }
  }

  return { files: nextFiles, totalBytes };
}
