import { serverUrl } from './serverUrl.ts';
import { getAuthHeaders } from './device.ts';

export interface VaultRenameResult {
  ok: boolean;
  newName?: string;
  url?: string;
  error?: string;
}

export function buildVaultFileUrl(relativePath: string): string {
  const encodedPath = relativePath
    .replace(/\\/g, '/')
    .split('/')
    .filter(Boolean)
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  return `/api/files/${encodedPath}`;
}

export async function renameVaultItem(path: string, newName: string): Promise<VaultRenameResult> {
  try {
    const res = await fetch(serverUrl('/api/files/rename'), {
      method: 'POST',
      headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ path, newName }),
    });
    const data = (await res.json().catch(() => ({}))) as {
      name?: unknown;
      newName?: unknown;
      url?: unknown;
      error?: unknown;
    };
    if (res.ok) {
      const resolvedName =
        typeof data.name === 'string' && data.name
          ? data.name
          : typeof data.newName === 'string' && data.newName
            ? data.newName
            : newName;
      const resolvedUrl = typeof data.url === 'string' && data.url ? data.url : undefined;
      return {
        ok: true,
        newName: resolvedName,
        ...(resolvedUrl ? { url: resolvedUrl } : {}),
      };
    }
    return {
      ok: false,
      error: typeof data.error === 'string' && data.error ? data.error : undefined,
    };
  } catch {
    return { ok: false };
  }
}

export function selectRenameInput(
  input: HTMLInputElement | null,
  name: string,
  isDirectory = false
): void {
  if (!input) return;
  input.focus();
  if (!isDirectory) {
    const dotIdx = name.lastIndexOf('.');
    if (dotIdx > 0) {
      input.setSelectionRange(0, dotIdx);
      return;
    }
  }
  input.select();
}
