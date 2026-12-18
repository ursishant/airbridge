import { useState, useEffect, useCallback, useMemo } from 'react';
import { getAuthHeaders } from '../utils/device';
import { serverUrl } from '../utils/serverUrl';

export interface ShareLinkRecord {
  id: string;
  token: string;
  sharePath: string;
  path: string;
  name: string;
  isDirectory: boolean;
  size: number;
  fileCount: number | null;
  createdAt: number;
  expiresAt: number;
  expiresIn: string;
  requirePin: boolean;
  pin: string | null;
  singleUse: boolean;
  downloadCount: number;
  revoked: boolean;
}

export function normalizeShareRelPath(relPath: string): string {
  return relPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
}

export function formatShareExpiryRemaining(expiresAt: number, nowMs: number): string {
  const diffMs = expiresAt - nowMs;
  if (diffMs <= 0) return 'Expired';
  const totalMinutes = Math.ceil(diffMs / 60000);
  if (totalMinutes < 60) {
    return `${totalMinutes}m left`;
  }
  const hours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  return mins > 0 ? `${hours}h ${mins}m left` : `${hours}h left`;
}

export function useActiveShareLinks(refreshKey?: number | string) {
  const [links, setLinks] = useState<ShareLinkRecord[]>([]);
  const [refreshTick, setRefreshTick] = useState(0);

  const refresh = useCallback(() => {
    setRefreshTick((n) => n + 1);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    fetch(serverUrl('/api/share-links'), {
      headers: getAuthHeaders({ Accept: 'application/json' }),
      signal: controller.signal,
    })
      .then(async (res) => {
        if (!res.ok) return;
        const contentType = res.headers.get('content-type') || '';
        if (!contentType.includes('application/json')) return;
        const data = (await res.json()) as { links?: ShareLinkRecord[] };
        if (!cancelled && Array.isArray(data.links)) {
          setLinks(data.links);
        }
      })
      .catch(() => {
        // Non-fatal: vault remains usable even if active links fetch fails
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [refreshKey, refreshTick]);

  useEffect(() => {
    const handleVaultMutation = () => {
      void refresh();
    };
    window.addEventListener('airbridge_file_deleted', handleVaultMutation);
    window.addEventListener('airbridge_vault_changed', handleVaultMutation);
    return () => {
      window.removeEventListener('airbridge_file_deleted', handleVaultMutation);
      window.removeEventListener('airbridge_vault_changed', handleVaultMutation);
    };
  }, [refresh]);

  const revokeLink = useCallback(async (id: string) => {
    const res = await fetch(serverUrl(`/api/share-links/${encodeURIComponent(id)}`), {
      method: 'DELETE',
      headers: getAuthHeaders(),
    });
    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(errData.error || 'Could not revoke share link');
    }
    setLinks((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const linksByPath = useMemo(() => {
    const map = new Map<string, ShareLinkRecord[]>();
    for (const link of links) {
      const key = normalizeShareRelPath(link.path);
      const list = map.get(key);
      if (list) {
        list.push(link);
      } else {
        map.set(key, [link]);
      }
    }
    return map;
  }, [links]);

  return {
    links,
    linksByPath,
    refresh,
    revokeLink,
  };
}
