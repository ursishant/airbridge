import type { PreviewKind } from './filePreview';

export type VaultDisplayState = 'loading' | 'error' | 'empty' | 'list';

export interface VaultDisplayInput {
  totalFilesCount: number;
  filteredFilesCount: number;
  isLoading: boolean;
  loadError: string | null;
}

export function resolveVaultDisplayState({
  totalFilesCount,
  filteredFilesCount,
  isLoading,
  loadError,
}: VaultDisplayInput): VaultDisplayState {
  if (totalFilesCount === 0) {
    if (isLoading) return 'loading';
    if (loadError) return 'error';
    return 'empty';
  }
  return filteredFilesCount === 0 ? 'empty' : 'list';
}

export function shouldShowStaleVaultBanner(
  totalFilesCount: number,
  loadError: string | null
): boolean {
  return totalFilesCount > 0 && Boolean(loadError);
}

export function extractApiErrorMessage(
  payload: unknown,
  fallbackMessage: string
): string {
  if (payload && typeof payload === 'object' && 'error' in payload) {
    const raw = (payload as { error?: unknown }).error;
    if (typeof raw === 'string' && raw.trim().length > 0) {
      return raw.trim();
    }
  }
  return fallbackMessage;
}

export function formatVaultFetchError(
  status: number | null,
  payload?: unknown
): string {
  const fallback =
    typeof status === 'number'
      ? `Couldn't load shared files (HTTP ${status}).`
      : "Couldn't reach the server. Check your connection and try again.";
  return extractApiErrorMessage(payload, fallback);
}

export function formatOpenInFinderError(
  status: number | null,
  managerLabel: 'Finder' | 'Explorer',
  payload?: unknown
): string {
  const fallback =
    status === 403
      ? `Only the host machine can reveal files in ${managerLabel}.`
      : typeof status === 'number'
        ? `Failed to reveal in ${managerLabel} (HTTP ${status}).`
        : `Failed to open ${managerLabel}.`;
  return extractApiErrorMessage(payload, fallback);
}

export function canRevealInHostFileManager(options: {
  isHost?: boolean;
  isMac: boolean;
  isWindows?: boolean;
  serverIsWindows?: boolean;
}): boolean {
  return Boolean(options.isHost) && Boolean(options.isMac || options.isWindows || options.serverIsWindows);
}

export function isMediaPreviewKind(kind: PreviewKind): boolean {
  return kind === 'image' || kind === 'video' || kind === 'audio' || kind === 'pdf';
}

export function buildRetryableMediaUrl(baseUrl: string, retryNonce: number): string {
  if (!baseUrl || retryNonce <= 0) return baseUrl;
  const separator = baseUrl.includes('?') ? '&' : '?';
  return `${baseUrl}${separator}_retry=${retryNonce}`;
}
