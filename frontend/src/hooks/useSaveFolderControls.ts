import { useCallback, useId, useRef, useState } from 'react';
import type { SubmitEvent } from 'react';
import type { PickVaultFolderResult } from './useWebSocket.ts';
import { getFallbackLang } from '../i18n/locale.ts';
import type { SupportedLocale } from '../i18n/types.ts';
import { useTranslation } from '../i18n/useTranslation.ts';
import {
  DEFAULT_SAVE_FOLDER_PRESETS,
  matchesSaveFolderPreset,
} from '../utils/saveFolderPresets.ts';

export type SaveFolderMode = 'immediate' | 'staged';

export interface SaveVaultDestinationResult {
  ok: boolean;
  downloadsDir?: string;
  error?: string;
}

export interface UseSaveFolderControlsOptions {
  initialFolder: string;
  canPickFolder?: boolean;
  saveMode?: SaveFolderMode;
  emptyPathError: string;
  updateFailedError: string;
  errorId?: string;
  onPickVaultFolder?: (initialPath?: string) => Promise<PickVaultFolderResult>;
  onUpdateVaultDestination?: (destination: string) => Promise<SaveVaultDestinationResult>;
  onSaved?: (downloadsDir: string) => void;
}

export interface SaveFolderInputA11yProps {
  'aria-invalid': boolean;
  'aria-describedby': string | undefined;
}

export interface SaveFolderErrorRegionProps {
  id: string;
  politeness: 'assertive';
  active: boolean;
  lang: 'en' | undefined;
}

export interface ResolvedSaveFolderError {
  message: string;
  isFallback: boolean;
}

export interface UseSaveFolderControlsResult {
  folderInput: string;
  error: string;
  errorIsFallback: boolean;
  errorLang: 'en' | undefined;
  errorId: string;
  isSaving: boolean;
  isPicking: boolean;
  isBusy: boolean;
  canBrowse: boolean;
  presets: readonly string[];
  isPresetActive: (presetPath: string) => boolean;
  inputA11yProps: SaveFolderInputA11yProps;
  errorRegionProps: SaveFolderErrorRegionProps;
  handleInputChange: (nextValue: string) => void;
  handleBrowse: () => Promise<void>;
  handleSelectPreset: (presetPath: string) => Promise<void>;
  handleSubmit: (e: SubmitEvent<HTMLFormElement>) => Promise<void>;
  clearError: () => void;
}

export function resolveSaveFolderSaveError(
  result: Pick<SaveVaultDestinationResult, 'error'>,
  updateFailedError: string,
): ResolvedSaveFolderError {
  if (result.error && result.error.trim()) {
    return { message: result.error, isFallback: true };
  }
  return { message: updateFailedError, isFallback: false };
}

export function resolveSaveFolderBrowseError(
  result: Pick<PickVaultFolderResult, 'ok' | 'error' | 'unavailable'>,
): ResolvedSaveFolderError | null {
  if (!result.ok && result.error && result.error.trim()) {
    return {
      message: result.error,
      isFallback: !result.unavailable,
    };
  }
  return null;
}

export function getSaveFolderInputA11yProps(
  error: string,
  errorId: string,
): SaveFolderInputA11yProps {
  const hasError = Boolean(error);
  return {
    'aria-invalid': hasError,
    'aria-describedby': hasError ? errorId : undefined,
  };
}

export function getSaveFolderErrorRegionProps(
  error: string,
  errorId: string,
  locale: SupportedLocale,
  errorIsFallback: boolean,
): SaveFolderErrorRegionProps {
  return {
    id: errorId,
    politeness: 'assertive',
    active: Boolean(error),
    lang: getFallbackLang(locale, errorIsFallback),
  };
}

export function useSaveFolderControls({
  initialFolder,
  canPickFolder = false,
  saveMode = 'staged',
  emptyPathError,
  updateFailedError,
  errorId: providedErrorId,
  onPickVaultFolder,
  onUpdateVaultDestination,
  onSaved,
}: UseSaveFolderControlsOptions): UseSaveFolderControlsResult {
  const { locale } = useTranslation();
  const generatedErrorId = useId();
  const errorId = providedErrorId ?? generatedErrorId;

  const [folderInput, setFolderInput] = useState(initialFolder);
  const [prevInitialFolder, setPrevInitialFolder] = useState(initialFolder);
  const [error, setError] = useState('');
  const [errorIsFallback, setErrorIsFallback] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [isPicking, setIsPicking] = useState(false);

  const isSavingRef = useRef(false);
  const isPickingRef = useRef(false);

  if (initialFolder !== prevInitialFolder) {
    setPrevInitialFolder(initialFolder);
    setFolderInput(initialFolder);
    setError('');
    setErrorIsFallback(false);
  }

  const isBusy = isSaving || isPicking;
  const canBrowse = Boolean(canPickFolder && onPickVaultFolder);
  const errorLang = getFallbackLang(locale, errorIsFallback);

  const clearError = useCallback(() => {
    setError('');
    setErrorIsFallback(false);
  }, []);

  const handleInputChange = useCallback(
    (nextValue: string) => {
      setFolderInput(nextValue);
      if (error) {
        setError('');
        setErrorIsFallback(false);
      }
    },
    [error],
  );

  const saveFolderPath = useCallback(
    async (rawPath: string) => {
      if (!onUpdateVaultDestination || isSavingRef.current || isPickingRef.current) return;
      const trimmed = rawPath.trim();
      if (!trimmed) {
        setError(emptyPathError);
        setErrorIsFallback(false);
        return;
      }
      isSavingRef.current = true;
      setIsSaving(true);
      setError('');
      setErrorIsFallback(false);
      try {
        const result = await onUpdateVaultDestination(trimmed);
        if (result.ok) {
          if (result.downloadsDir) {
            setFolderInput(result.downloadsDir);
          }
          onSaved?.(result.downloadsDir || trimmed);
        } else {
          const resolved = resolveSaveFolderSaveError(result, updateFailedError);
          setError(resolved.message);
          setErrorIsFallback(resolved.isFallback);
        }
      } finally {
        isSavingRef.current = false;
        setIsSaving(false);
      }
    },
    [emptyPathError, onSaved, onUpdateVaultDestination, updateFailedError],
  );

  const handleBrowse = useCallback(async () => {
    if (!onPickVaultFolder || isPickingRef.current || isSavingRef.current) return;
    isPickingRef.current = true;
    setIsPicking(true);
    setError('');
    setErrorIsFallback(false);
    try {
      const initialPath = folderInput.trim() || initialFolder.trim();
      const result = await onPickVaultFolder(initialPath || undefined);
      if (result.ok && !result.cancelled && result.path) {
        setFolderInput(result.path);
        isPickingRef.current = false;
        setIsPicking(false);
        if (saveMode === 'immediate') {
          await saveFolderPath(result.path);
        }
        return;
      }
      const browseError = resolveSaveFolderBrowseError(result);
      if (browseError) {
        setError(browseError.message);
        setErrorIsFallback(browseError.isFallback);
      }
    } finally {
      isPickingRef.current = false;
      setIsPicking(false);
    }
  }, [folderInput, initialFolder, onPickVaultFolder, saveFolderPath, saveMode]);

  const handleSelectPreset = useCallback(
    async (presetPath: string) => {
      if (isPickingRef.current || isSavingRef.current) return;
      setFolderInput(presetPath);
      setError('');
      setErrorIsFallback(false);
      if (saveMode === 'immediate') {
        await saveFolderPath(presetPath);
      }
    },
    [saveFolderPath, saveMode],
  );

  const handleSubmit = useCallback(
    async (e: SubmitEvent<HTMLFormElement>) => {
      e.preventDefault();
      await saveFolderPath(folderInput);
    },
    [folderInput, saveFolderPath],
  );

  const isPresetActive = useCallback(
    (presetPath: string) => matchesSaveFolderPreset(folderInput, presetPath),
    [folderInput],
  );

  const inputA11yProps = getSaveFolderInputA11yProps(error, errorId);
  const errorRegionProps = getSaveFolderErrorRegionProps(error, errorId, locale, errorIsFallback);

  return {
    folderInput,
    error,
    errorIsFallback,
    errorLang,
    errorId,
    isSaving,
    isPicking,
    isBusy,
    canBrowse,
    presets: DEFAULT_SAVE_FOLDER_PRESETS,
    isPresetActive,
    inputA11yProps,
    errorRegionProps,
    handleInputChange,
    handleBrowse,
    handleSelectPreset,
    handleSubmit,
    clearError,
  };
}
