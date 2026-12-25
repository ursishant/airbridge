import { serverUrl } from './serverUrl';
import { getAuthHeaders } from './device';
import { isAbortError } from './download';
import {
  getBrowserLanguages,
  getSavedLanguagePreference,
  resolveLocale,
  translatePreflightError,
} from '../i18n/locale';

export interface UploadPreflightManifestEntry {
  relativePath: string;
  name: string;
  size: number;
}

export interface UploadPreflightParams {
  sender: string;
  files: UploadPreflightManifestEntry[];
  signal?: AbortSignal;
  preflightUrl?: string;
  preflightStatusUrl?: (sessionId: string) => string;
  getAuthHeaders?: (extra?: Record<string, string>) => Record<string, string>;
  translateError?: (errorCode: string | undefined, fallback: string) => string;
  fetchImpl?: typeof fetch;
  onPending?: (sessionId: string) => void;
}

export type UploadPreflightOutcome =
  | {
      status: 'approved';
      transferToken?: string;
      skippedPaths: Set<string>;
    }
  | {
      status: 'declined';
      error: string;
    }
  | {
      status: 'expired';
      error: string;
    }
  | {
      status: 'failed';
      error: string;
    }
  | {
      status: 'cancelled';
    };

function getActiveLocale() {
  return resolveLocale(getSavedLanguagePreference(), getBrowserLanguages());
}

function defaultPreflightStatusUrl(sessionId: string): string {
  return serverUrl(`/api/upload-preflight/${encodeURIComponent(sessionId)}/status?waitMs=5000`);
}

function extractSkippedPaths(conflictActions: unknown): Set<string> {
  const skippedPaths = new Set<string>();
  if (conflictActions && typeof conflictActions === 'object') {
    for (const [relPath, action] of Object.entries(conflictActions)) {
      if (action === 'skip') {
        skippedPaths.add(relPath);
      }
    }
  }
  return skippedPaths;
}

/**
 * Submits an upload manifest to /api/upload-preflight and long-polls /status?waitMs=5000
 * while awaiting host approval.
 */
export async function runUploadPreflight(
  params: UploadPreflightParams
): Promise<UploadPreflightOutcome> {
  const fetchFn = params.fetchImpl ?? (typeof fetch === 'function' ? fetch : undefined);
  if (!fetchFn || params.files.length === 0) {
    return { status: 'approved', skippedPaths: new Set() };
  }

  const { signal } = params;
  if (signal?.aborted) {
    return { status: 'cancelled' };
  }

  const resolveHeaders = params.getAuthHeaders ?? getAuthHeaders;
  const formatError = (code: unknown, fallback: string): string => {
    const errorCode = typeof code === 'string' ? code : undefined;
    if (params.translateError) {
      return params.translateError(errorCode, fallback);
    }
    return translatePreflightError(getActiveLocale(), errorCode, fallback);
  };

  const preflightUrl = params.preflightUrl ?? serverUrl('/api/upload-preflight');
  const getStatusUrl = params.preflightStatusUrl ?? defaultPreflightStatusUrl;

  try {
    const res = await fetchFn(preflightUrl, {
      method: 'POST',
      headers: resolveHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ sender: params.sender, files: params.files }),
      signal,
    });
    if (res.status === 404 || res.status === 501) {
      return { status: 'approved', skippedPaths: new Set() };
    }

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return {
        status: 'failed',
        error: formatError(
          data?.errorCode,
          data?.error || `Upload preflight failed (HTTP ${res.status})`
        ),
      };
    }

    if (data?.status === 'approved') {
      return {
        status: 'approved',
        transferToken: typeof data.transferToken === 'string' ? data.transferToken : undefined,
        skippedPaths: new Set(),
      };
    }

    if (data?.status === 'pending' && typeof data.sessionId === 'string') {
      const sessionId = data.sessionId;
      params.onPending?.(sessionId);

      while (!signal?.aborted) {
        const statusRes = await fetchFn(getStatusUrl(sessionId), {
          method: 'GET',
          headers: resolveHeaders(),
          signal,
        });
        const statusData = await statusRes.json().catch(() => ({}));
        if (!statusRes.ok) {
          return {
            status: 'failed',
            error: formatError(
              statusData?.errorCode,
              statusData?.error || 'Failed to check host transfer approval'
            ),
          };
        }

        if (statusData?.status === 'approved') {
          return {
            status: 'approved',
            transferToken:
              typeof statusData.transferToken === 'string' ? statusData.transferToken : undefined,
            skippedPaths: extractSkippedPaths(statusData.conflictActions),
          };
        }

        if (statusData?.status === 'declined') {
          return {
            status: 'declined',
            error: formatError(
              typeof statusData.errorCode === 'string'
                ? statusData.errorCode
                : 'PREFLIGHT_TRANSFER_DECLINED',
              statusData.error || 'Transfer declined by host'
            ),
          };
        }

        if (statusData?.status === 'expired') {
          return {
            status: 'expired',
            error: formatError(
              typeof statusData.errorCode === 'string'
                ? statusData.errorCode
                : 'PREFLIGHT_TRANSFER_TIMED_OUT',
              statusData.error || 'Host did not respond before the transfer review timed out'
            ),
          };
        }
      }

      return { status: 'cancelled' };
    }

    return { status: 'approved', skippedPaths: new Set() };
  } catch (err) {
    if (isAbortError(err) || signal?.aborted) {
      return { status: 'cancelled' };
    }
    return {
      status: 'failed',
      error: err instanceof Error ? err.message : 'Upload preflight failed',
    };
  }
}
