import { isEncryptedPayloadFilename } from './e2ee.ts';

export interface VaultCommandFile {
  name: string;
  path: string;
  size: number;
  isDirectory?: boolean;
  fileCount?: number;
}

export type VaultCommandAction = 'folder' | 'decrypt' | 'download';

export interface VaultDownloadTarget {
  path: string;
  filename: string;
  fileSize: number;
  trackingKey: string;
}

export interface CommandPaletteVaultHandlers<TFile extends VaultCommandFile = VaultCommandFile> {
  onOpenFolder: (file: TFile) => void;
  onDecryptFile: (target: { path: string; name: string; size: number }) => void;
  onDownloadFile: (target: VaultDownloadTarget) => void;
}

export function getVaultCommandAction(
  file: Pick<VaultCommandFile, 'name' | 'isDirectory'>
): VaultCommandAction {
  if (file.isDirectory) {
    return 'folder';
  }
  if (isEncryptedPayloadFilename(file.name)) {
    return 'decrypt';
  }
  return 'download';
}

export function getVaultDownloadTarget(
  file: Pick<VaultCommandFile, 'name' | 'path' | 'size' | 'isDirectory'>
): VaultDownloadTarget {
  const filename = file.isDirectory ? `${file.name}.zip` : file.name;
  return {
    path: file.path,
    filename,
    fileSize: file.size,
    trackingKey: filename,
  };
}

export function dispatchCommandPaletteVaultSelection<TFile extends VaultCommandFile>(
  file: TFile,
  handlers: CommandPaletteVaultHandlers<TFile>
): VaultCommandAction {
  const action = getVaultCommandAction(file);
  if (action === 'folder') {
    handlers.onOpenFolder(file);
    return action;
  }
  if (action === 'decrypt') {
    handlers.onDecryptFile({
      path: file.path,
      name: file.name,
      size: file.size,
    });
    return action;
  }
  handlers.onDownloadFile(getVaultDownloadTarget(file));
  return action;
}

export function shouldIncludeSecurityCommand(isHost?: boolean): boolean {
  return Boolean(isHost);
}

export function extractOfficeSecurityErrorMessage(
  status: number,
  payload?: unknown
): string {
  if (payload && typeof payload === 'object') {
    const record = payload as Record<string, unknown>;
    if (typeof record.error === 'string' && record.error.trim().length > 0) {
      return record.error.trim();
    }
    if (typeof record.message === 'string' && record.message.trim().length > 0) {
      return record.message.trim();
    }
  }
  if (status === 403) {
    return 'Only the host machine can configure office security';
  }
  return 'Failed to update office security';
}
