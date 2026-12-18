import { useCallback, useEffect, useRef, useState } from 'react';
import { getAuthHeaders } from '../utils/device';
import { serverUrl } from '../utils/serverUrl';

export interface VaultInlineRenameStartTarget {
  key: string;
  initialName?: string;
  isDirectory?: boolean;
}

export interface VaultInlineRenameSubmitTarget {
  key: string;
  originalName?: string;
  apiPath?: string;
}

export interface VaultInlineRenameSuccess {
  key: string;
  originalName: string;
  apiPath: string;
  newName: string;
}

export interface UseVaultInlineRenameOptions {
  fallbackErrorMessage: string;
  onSuccess?: (result: VaultInlineRenameSuccess) => void;
  onError?: (message: string) => void;
}

export function useVaultInlineRename({
  fallbackErrorMessage,
  onSuccess,
  onError,
}: UseVaultInlineRenameOptions) {
  const [renamingKey, setRenamingKey] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [isRenaming, setIsRenaming] = useState(false);
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const focusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearFocusTimer = useCallback(() => {
    if (focusTimerRef.current !== null) {
      clearTimeout(focusTimerRef.current);
      focusTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      clearFocusTimer();
    };
  }, [clearFocusTimer]);

  const startRename = useCallback(
    ({ key, initialName, isDirectory }: VaultInlineRenameStartTarget) => {
      const displayName = initialName ?? key;
      setRenamingKey(key);
      setRenameValue(displayName);
      clearFocusTimer();
      focusTimerRef.current = setTimeout(() => {
        focusTimerRef.current = null;
        const input = renameInputRef.current;
        if (!input) return;
        input.focus();
        if (!isDirectory) {
          const dotIdx = displayName.lastIndexOf('.');
          if (dotIdx > 0) {
            input.setSelectionRange(0, dotIdx);
            return;
          }
        }
        input.select();
      }, 0);
    },
    [clearFocusTimer]
  );

  const cancelRename = useCallback(() => {
    clearFocusTimer();
    setRenamingKey(null);
    setRenameValue('');
  }, [clearFocusTimer]);

  const submitRename = useCallback(
    async ({ key, originalName, apiPath }: VaultInlineRenameSubmitTarget) => {
      const currentName = originalName ?? key;
      const trimmed = renameValue.trim();
      if (!trimmed || trimmed === currentName) {
        cancelRename();
        return;
      }

      const targetPath = apiPath ?? key;
      setIsRenaming(true);
      try {
        const res = await fetch(serverUrl('/api/files/rename'), {
          method: 'POST',
          headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ path: targetPath, newName: trimmed }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          newName?: unknown;
          error?: unknown;
        };
        if (res.ok) {
          const updatedName = typeof data.newName === 'string' ? data.newName : trimmed;
          cancelRename();
          onSuccess?.({
            key,
            originalName: currentName,
            apiPath: targetPath,
            newName: updatedName,
          });
        } else {
          const errorMessage =
            typeof data.error === 'string' && data.error
              ? data.error
              : fallbackErrorMessage;
          onError?.(errorMessage);
        }
      } catch {
        onError?.(fallbackErrorMessage);
      } finally {
        setIsRenaming(false);
      }
    },
    [renameValue, cancelRename, fallbackErrorMessage, onSuccess, onError]
  );

  return {
    renamingKey,
    renameValue,
    setRenameValue,
    isRenaming,
    renameInputRef,
    startRename,
    cancelRename,
    submitRename,
  };
}
