export const EXCLUDE_PRESET_PATTERNS = [
  'node_modules',
  'dist',
  'build',
  '.venv',
  '__pycache__',
  'target',
] as const;

export type ExcludePresetPattern = (typeof EXCLUDE_PRESET_PATTERNS)[number];

export const DEFAULT_ACTIVE_EXCLUDE_PRESETS: readonly ExcludePresetPattern[] = [
  'node_modules',
  'dist',
  'build',
  '.venv',
  '__pycache__',
  'target',
];

export const FOLDER_EXCLUDE_PREFS_STORAGE_KEY = 'airbridge_folder_exclude_prefs';

export interface FolderExcludePrefs {
  presets: ExcludePresetPattern[];
  customInput: string;
  useGitignore: boolean;
}

const PRESET_SET = new Set<string>(EXCLUDE_PRESET_PATTERNS);

export function createDefaultFolderExcludePrefs(): FolderExcludePrefs {
  return {
    presets: [...DEFAULT_ACTIVE_EXCLUDE_PRESETS],
    customInput: '',
    useGitignore: false,
  };
}

export function normalizeFolderExcludePrefs(raw: unknown): FolderExcludePrefs {
  if (!raw || typeof raw !== 'object') {
    return createDefaultFolderExcludePrefs();
  }
  const obj = raw as Record<string, unknown>;
  const presets: ExcludePresetPattern[] = Array.isArray(obj.presets)
    ? Array.from(
        new Set(
          obj.presets.filter(
            (item): item is ExcludePresetPattern =>
              typeof item === 'string' && PRESET_SET.has(item),
          ),
        ),
      )
    : [...DEFAULT_ACTIVE_EXCLUDE_PRESETS];
  const customInput = typeof obj.customInput === 'string' ? obj.customInput : '';
  const useGitignore = typeof obj.useGitignore === 'boolean' ? obj.useGitignore : false;
  return {
    presets,
    customInput,
    useGitignore,
  };
}

export function loadFolderExcludePrefs(
  storage?: Pick<Storage, 'getItem'> | null,
): FolderExcludePrefs {
  try {
    const store = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null);
    if (!store) return createDefaultFolderExcludePrefs();
    const raw = store.getItem(FOLDER_EXCLUDE_PREFS_STORAGE_KEY);
    if (!raw) return createDefaultFolderExcludePrefs();
    return normalizeFolderExcludePrefs(JSON.parse(raw));
  } catch {
    return createDefaultFolderExcludePrefs();
  }
}

export function saveFolderExcludePrefs(
  prefs: FolderExcludePrefs,
  storage?: Pick<Storage, 'setItem'> | null,
): void {
  try {
    const store = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null);
    if (!store) return;
    store.setItem(
      FOLDER_EXCLUDE_PREFS_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        presets: prefs.presets,
        customInput: prefs.customInput,
        useGitignore: prefs.useGitignore,
      }),
    );
  } catch {
    // Ignore storage quota or private-browsing errors
  }
}
