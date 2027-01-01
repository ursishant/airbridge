import { ensureDownloadToken, getAuthHeaders } from './device.ts';
import { serverUrl } from './serverUrl.ts';
import { encodeVaultPathSegments, joinVaultPath, normalizeVaultDir } from './vaultExplorer.ts';
import type { VaultFileItem } from '../hooks/useVaultFiles.ts';

export async function fetchVaultDirectoryListing(
  dir: string,
  signal?: AbortSignal
): Promise<
  | { ok: true; files: VaultFileItem[] }
  | { ok: false; notFound?: boolean; error?: string }
> {
  const normalized = normalizeVaultDir(dir);
  const res = await fetch(
    serverUrl(`/api/files?dir=${encodeURIComponent(normalized)}`),
    {
      headers: getAuthHeaders({ Accept: 'application/json' }),
      signal,
    }
  );
  if (res.status === 404) {
    return { ok: false, notFound: true };
  }
  if (!res.ok) {
    const errData = await res.json().catch(() => ({}));
    return {
      ok: false,
      error:
        typeof errData.error === 'string' && errData.error.trim()
          ? errData.error.trim()
          : undefined,
    };
  }
  const data = (await res.json()) as { files?: VaultFileItem[] };
  return { ok: true, files: Array.isArray(data.files) ? data.files : [] };
}

export async function deleteVaultItemRequest(
  deletePath: string
): Promise<{ ok: boolean; error?: string }> {
  const headers = getAuthHeaders({ 'Content-Type': 'application/json' });
  let res = await fetch(serverUrl('/api/files/delete'), {
    method: 'POST',
    headers,
    body: JSON.stringify({ filename: deletePath, path: deletePath }),
  });
  if (!res.ok) {
    res = await fetch(serverUrl(`/api/files/${encodeVaultPathSegments(deletePath)}`), {
      method: 'DELETE',
      headers,
    });
  }
  if (res.ok) {
    return { ok: true };
  }
  const data = await res.json().catch(() => ({}));
  return {
    ok: false,
    error: typeof data.error === 'string' && data.error.trim() ? data.error.trim() : undefined,
  };
}

export async function bulkDeleteVaultItemsRequest(
  paths: string[],
  chunkSize: number
): Promise<{
  deletedPaths: string[];
  totalDeleted: number;
  serverError?: string;
  failed: boolean;
}> {
  const headers = getAuthHeaders({ 'Content-Type': 'application/json' });
  const deletedPaths: string[] = [];
  let totalDeleted = 0;

  for (let i = 0; i < paths.length; i += chunkSize) {
    const chunk = paths.slice(i, i + chunkSize);
    const res = await fetch(serverUrl('/api/files/bulk-delete'), {
      method: 'POST',
      headers,
      body: JSON.stringify({ filenames: chunk, paths: chunk }),
    });
    if (res.ok) {
      const data = await res.json();
      const chunkDeleted = Array.isArray(data.deleted) ? data.deleted : chunk;
      deletedPaths.push(...chunkDeleted);
      totalDeleted += typeof data.deletedCount === 'number' ? data.deletedCount : chunkDeleted.length;
    } else {
      const data = await res.json().catch(() => ({}));
      const serverError = typeof data.error === 'string' && data.error.trim() ? data.error.trim() : undefined;
      return { deletedPaths, totalDeleted, serverError, failed: true };
    }
  }

  return { deletedPaths, totalDeleted, failed: false };
}

export async function createVaultFolderRequest(
  dir: string,
  name: string
): Promise<{ ok: boolean; path?: string; name?: string; error?: string }> {
  try {
    const res = await fetch(serverUrl('/api/files/mkdir'), {
      method: 'POST',
      headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ dir: normalizeVaultDir(dir), name: name.trim() }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return {
        ok: false,
        error: typeof data.error === 'string' && data.error.trim() ? data.error.trim() : undefined,
      };
    }
    return {
      ok: true,
      path: typeof data.path === 'string' ? data.path : joinVaultPath(dir, name.trim()),
      name: typeof data.name === 'string' ? data.name : name.trim(),
    };
  } catch {
    return { ok: false };
  }
}

export async function moveVaultItemRequest(
  sourcePath: string,
  targetDir: string
): Promise<{
  ok: boolean;
  oldPath?: string;
  newPath?: string;
  unchanged?: boolean;
  error?: string;
}> {
  try {
    const res = await fetch(serverUrl('/api/files/move'), {
      method: 'POST',
      headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        sourcePath: normalizeVaultDir(sourcePath),
        targetDir: normalizeVaultDir(targetDir),
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return {
        ok: false,
        error: typeof data.error === 'string' && data.error.trim() ? data.error.trim() : undefined,
      };
    }
    return {
      ok: true,
      oldPath: typeof data.oldPath === 'string' ? data.oldPath : sourcePath,
      newPath: typeof data.newPath === 'string' ? data.newPath : undefined,
      unchanged: Boolean(data.unchanged),
    };
  } catch {
    return { ok: false };
  }
}

export async function runBulkDeleteVaultItems(params: {
  names: string[];
  files: VaultFileItem[];
  currentDir: string;
  chunkSize: number;
  getRelPath: (file: VaultFileItem, currentDir: string) => string;
}): Promise<{
  deletedLeafNames: string[];
  totalDeleted: number;
  serverError?: string;
  failed: boolean;
}> {
  const fileByName = new Map(params.files.map((f) => [f.name, f]));
  const toDeleteRelPaths = params.names.map((name) => {
    const file = fileByName.get(name);
    return file
      ? params.getRelPath(file, params.currentDir)
      : params.currentDir
        ? `${params.currentDir}/${name}`
        : name;
  });
  const result = await bulkDeleteVaultItemsRequest(toDeleteRelPaths, params.chunkSize);
  return {
    deletedLeafNames: result.deletedPaths.map((p) => p.split('/').pop() || p),
    totalDeleted: result.totalDeleted,
    serverError: result.serverError,
    failed: result.failed,
  };
}

export async function fetchEncryptedVaultCiphertext(
  targetPath: string,
  signal?: AbortSignal
): Promise<Response> {
  const dlToken = await ensureDownloadToken().catch(() => '');
  const separator = targetPath.includes('?') ? '&' : '?';
  const fetchPath = dlToken
    ? `${targetPath}${separator}dlToken=${encodeURIComponent(dlToken)}`
    : targetPath;
  const res = await fetch(serverUrl(fetchPath), { headers: getAuthHeaders(), signal });
  if (!res.ok) {
    throw new Error(`Failed to fetch encrypted file (${res.status})`);
  }
  return res;
}

export function buildEncryptedDownloadRecord(params: {
  decrypted: { name: string; bytes: Uint8Array; mimeType: string };
  blobUrl?: string | null;
  durationMs: number;
  totalBytes?: number;
  deliveryMode: string;
  isMobile: boolean;
  mobileSaveHint: string;
  target: { path: string; name: string; size?: number };
}) {
  return {
    filename: params.decrypted.name,
    totalBytes: params.totalBytes ?? params.decrypted.bytes.byteLength,
    durationMs: params.durationMs,
    mode: (params.deliveryMode === 'direct_disk' ? 'disk' : 'parallel') as 'disk' | 'parallel',
    blobUrl: params.blobUrl || undefined,
    mimeType: params.decrypted.mimeType,
    saveHint:
      params.deliveryMode === 'direct_disk'
        ? 'Saved to chosen location'
        : params.isMobile
          ? params.mobileSaveHint
          : 'Browser Downloads folder',
    isEncryptedSource: true,
    encryptedSource: {
      path: params.target.path,
      name: params.target.name,
      size: params.target.size,
    },
  };
}

export async function downloadVaultBatchZipRequest(
  paths: string[],
  archiveName: string
): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await fetch(serverUrl('/api/download-batch-zip'), {
      method: 'POST',
      headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ paths }),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      return {
        ok: false,
        error: typeof data.error === 'string' && data.error.trim() ? data.error.trim() : undefined,
      };
    }
    const blob = await res.blob();
    const blobUrl = URL.createObjectURL(blob);
    try {
      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = archiveName;
      a.rel = 'noopener';
      document.body.appendChild(a);
      a.click();
      a.remove();
    } finally {
      window.setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000);
    }
    return { ok: true };
  } catch {
    return { ok: false };
  }
}
