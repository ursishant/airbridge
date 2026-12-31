import type { VaultFileItem } from '../hooks/useVaultFiles';
import type { ShowToastOptions, ToastInfo } from '../hooks/useWebSocket';
import type { OpenedFolderState } from '../components/FolderBrowser';
import {
  getFallbackLang,
  type SupportedLocale,
  type TranslationKey,
  type TranslationParams,
} from '../i18n';
import { getAuthHeaders } from './device';
import { mapFolderManifestEntries, type FolderManifestPayload } from './folderBrowserPaths';
import { serverUrl } from './serverUrl';

export async function loadOpenedFolderState(
  folder: VaultFileItem,
  options: {
    locale: SupportedLocale;
    t: (key: TranslationKey, params?: TranslationParams) => string;
    showToast: (
      message: string,
      type?: ToastInfo['type'],
      opts?: ShowToastOptions
    ) => void;
    isCancelled?: () => boolean;
  }
): Promise<OpenedFolderState | null> {
  const { locale, t, showToast, isCancelled } = options;
  try {
    const res = await fetch(serverUrl(`/api/folder-manifest/${encodeURIComponent(folder.name)}`), {
      headers: getAuthHeaders({ Accept: 'application/json' }),
    });
    if (isCancelled?.()) return null;
    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      const serverError =
        typeof errData.error === 'string' && errData.error.trim() ? errData.error.trim() : '';
      showToast(
        serverError || t('fileTransfer.openFolderFailed'),
        'error',
        serverError ? { lang: getFallbackLang(locale, true) } : undefined
      );
      return null;
    }
    const data = (await res.json()) as FolderManifestPayload;
    if (isCancelled?.()) return null;
    return {
      name: data.folderName || folder.name,
      archivePath: folder.path,
      totalBytes: Number.isFinite(Number(data.totalBytes))
        ? Number(data.totalBytes)
        : folder.size || 0,
      files: mapFolderManifestEntries(data),
    };
  } catch {
    if (!isCancelled?.()) {
      showToast(t('fileTransfer.loadFolderFailed'), 'error');
    }
    return null;
  }
}
