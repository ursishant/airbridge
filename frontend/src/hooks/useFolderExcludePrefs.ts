import { useCallback, useMemo, useState } from 'react';
import {
  loadFolderExcludePrefs,
  saveFolderExcludePrefs,
  type ExcludePresetPattern,
  type FolderExcludePrefs,
} from '../utils/folderExcludePrefs.ts';
import type { FolderExcludeOptions } from '../utils/excludePatterns.ts';

export interface FolderExcludeControl {
  prefs: FolderExcludePrefs;
  options: FolderExcludeOptions;
  onTogglePreset: (preset: ExcludePresetPattern) => void;
  onChangeCustomInput: (value: string) => void;
  onToggleUseGitignore: () => void;
}

export function useFolderExcludePrefs(): FolderExcludeControl {
  const [prefs, setPrefs] = useState<FolderExcludePrefs>(() => loadFolderExcludePrefs());

  const updatePrefs = useCallback(
    (updater: (prev: FolderExcludePrefs) => FolderExcludePrefs) => {
      setPrefs((prev) => {
        const next = updater(prev);
        saveFolderExcludePrefs(next);
        return next;
      });
    },
    [],
  );

  const onTogglePreset = useCallback(
    (preset: ExcludePresetPattern) => {
      updatePrefs((prev) => {
        const exists = prev.presets.includes(preset);
        const presets = exists
          ? prev.presets.filter((p) => p !== preset)
          : [...prev.presets, preset];
        return { ...prev, presets };
      });
    },
    [updatePrefs],
  );

  const onChangeCustomInput = useCallback(
    (value: string) => {
      updatePrefs((prev) => ({ ...prev, customInput: value }));
    },
    [updatePrefs],
  );

  const onToggleUseGitignore = useCallback(() => {
    updatePrefs((prev) => ({ ...prev, useGitignore: !prev.useGitignore }));
  }, [updatePrefs]);

  const options = useMemo<FolderExcludeOptions>(
    () => ({
      prefs,
      useGitignore: prefs.useGitignore,
    }),
    [prefs],
  );

  return {
    prefs,
    options,
    onTogglePreset,
    onChangeCustomInput,
    onToggleUseGitignore,
  };
}
