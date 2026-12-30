import React, { useState } from 'react';
import type { PickVaultFolderResult } from './useWebSocket';

export interface UpdateVaultDestinationResult {
  ok: boolean;
  downloadsDir?: string;
  error?: string;
}

export type SaveFolderMode = 'immediate' | 'staged';

export interface UseSaveFolderActionOptions {
  initialFolder: string;
  mode: SaveFolderMode;
  syncInitialFolder?: boolean;
  emptyPathError: string;
  updateFailedError: string;
  onPickVaultFolder?: (initialPath?: string) => Promise<PickVaultFolderResult>;
  onUpdateVaultDestination?: (destination: string) => Promise<UpdateVaultDestinationResult>;
  onSaved?: (downloadsDir: string) => void;
}

export interface SaveFolderActionState {
  folderInput: string;
  folderError: string;
  folderErrorIsFallback: boolean;
  isSavingFolder: boolean;
  isPickingFolder: boolean;
  isBusy: boolean;
  clearError: () => void;
  handleInputChange: (value: string) => void;
  handleBrowseFolder: () => Promise<void>;
  handleSelectPreset: (presetPath: string) => Promise<void>;
  handleSubmit: (e: React.SubmitEvent<HTMLFormElement>) => Promise<void>;
  saveFolderPath: (rawPath: string) => Promise<boolean>;
}

export function useSaveFolderAction({
  initialFolder,
  mode,
  syncInitialFolder = false,
  emptyPathError,
  updateFailedError,
  onPickVaultFolder,
  onUpdateVaultDestination,
  onSaved,
}: UseSaveFolderActionOptions): SaveFolderActionState {
  const [folderInput, setFolderInput] = useState(initialFolder);
  const [folderError, setFolderError] = useState('');
  const [folderErrorIsFallback, setFolderErrorIsFallback] = useState(false);
  const [isSavingFolder, setIsSavingFolder] = useState(false);
  const [isPickingFolder, setIsPickingFolder] = useState(false);

  const [prevInitialFolder, setPrevInitialFolder] = useState(initialFolder);
  if (syncInitialFolder && initialFolder !== prevInitialFolder) {
    setPrevInitialFolder(initialFolder);
    setFolderInput(initialFolder);
    setFolderError('');
    setFolderErrorIsFallback(false);
  }

  const isBusy = isSavingFolder || isPickingFolder;

  const clearError = () => {
    setFolderError('');
    setFolderErrorIsFallback(false);
  };

  const handleInputChange = (value: string) => {
    setFolderInput(value);
    if (folderError || folderErrorIsFallback) {
      setFolderError('');
      setFolderErrorIsFallback(false);
    }
  };

  const saveFolderPath = async (rawPath: string): Promise<boolean> => {
    if (!onUpdateVaultDestination || isSavingFolder) return false;
    const trimmed = rawPath.trim();
    if (!trimmed) {
      setFolderError(emptyPathError);
      setFolderErrorIsFallback(false);
      return false;
    }
    setIsSavingFolder(true);
    setFolderError('');
    setFolderErrorIsFallback(false);
    try {
      const result = await onUpdateVaultDestination(trimmed);
      if (result.ok) {
        const savedDir = result.downloadsDir || trimmed;
        if (result.downloadsDir) {
          setFolderInput(result.downloadsDir);
        }
        onSaved?.(savedDir);
        return true;
      }
      if (result.error && result.error.trim()) {
        setFolderError(result.error);
        setFolderErrorIsFallback(true);
      } else {
        setFolderError(updateFailedError);
        setFolderErrorIsFallback(false);
      }
      return false;
    } finally {
      setIsSavingFolder(false);
    }
  };

  const handleSubmit = async (e: React.SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (isBusy) return;
    await saveFolderPath(folderInput);
  };

  const handleSelectPreset = async (presetPath: string) => {
    if (isBusy) return;
    setFolderInput(presetPath);
    if (mode === 'immediate') {
      await saveFolderPath(presetPath);
    } else if (folderError || folderErrorIsFallback) {
      setFolderError('');
      setFolderErrorIsFallback(false);
    }
  };

  const handleBrowseFolder = async () => {
    if (!onPickVaultFolder || isBusy) return;
    setIsPickingFolder(true);
    setFolderError('');
    setFolderErrorIsFallback(false);
    try {
      const initialPath = folderInput.trim() || initialFolder.trim();
      const result = await onPickVaultFolder(initialPath || undefined);
      if (result.ok && !result.cancelled && result.path) {
        setFolderInput(result.path);
        if (mode === 'immediate') {
          setIsPickingFolder(false);
          await saveFolderPath(result.path);
          return;
        }
      } else if (!result.ok && result.error && result.error.trim()) {
        setFolderError(result.error);
        setFolderErrorIsFallback(!result.unavailable);
      }
    } finally {
      setIsPickingFolder(false);
    }
  };

  return {
    folderInput,
    folderError,
    folderErrorIsFallback,
    isSavingFolder,
    isPickingFolder,
    isBusy,
    clearError,
    handleInputChange,
    handleBrowseFolder,
    handleSelectPreset,
    handleSubmit,
    saveFolderPath,
  };
}
