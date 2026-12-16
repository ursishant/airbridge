import { useSyncExternalStore } from 'react';
import type { UploadProgressInfo } from '../utils/chunkedUpload';

export interface UploadProgressSnapshot {
  readonly isUploading: boolean;
  readonly uploadProgress: number;
  readonly uploadProgressInfo: UploadProgressInfo | null;
}

const IDLE_SNAPSHOT: UploadProgressSnapshot = Object.freeze({
  isUploading: false,
  uploadProgress: 0,
  uploadProgressInfo: null,
});

type Listener = () => void;

const listeners = new Set<Listener>();
let snapshot: UploadProgressSnapshot = IDLE_SNAPSHOT;

function sameProgressInfo(
  a: UploadProgressInfo | null,
  b: UploadProgressInfo | null
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.percent === b.percent &&
    a.currentFileName === b.currentFileName &&
    a.fileIndex === b.fileIndex &&
    a.totalFiles === b.totalFiles &&
    a.speedMBs === b.speedMBs &&
    a.elapsedSecs === b.elapsedSecs &&
    a.etaSecs === b.etaSecs
  );
}

function emitChange(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function subscribe(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getSnapshot(): UploadProgressSnapshot {
  return snapshot;
}

export function getIsUploadingSnapshot(): boolean {
  return snapshot.isUploading;
}

export function startUpload(initialInfo: UploadProgressInfo): void {
  if (
    snapshot.isUploading &&
    snapshot.uploadProgress === initialInfo.percent &&
    sameProgressInfo(snapshot.uploadProgressInfo, initialInfo)
  ) {
    return;
  }
  snapshot = {
    isUploading: true,
    uploadProgress: initialInfo.percent,
    uploadProgressInfo: initialInfo,
  };
  emitChange();
}

export function updateUploadProgress(info: UploadProgressInfo): void {
  if (
    snapshot.isUploading &&
    snapshot.uploadProgress === info.percent &&
    sameProgressInfo(snapshot.uploadProgressInfo, info)
  ) {
    return;
  }
  snapshot = {
    isUploading: true,
    uploadProgress: info.percent,
    uploadProgressInfo: info,
  };
  emitChange();
}

export function finishUpload(): void {
  if (snapshot === IDLE_SNAPSHOT) {
    return;
  }
  snapshot = IDLE_SNAPSHOT;
  emitChange();
}

export const uploadProgressStore = {
  subscribe,
  getSnapshot,
  getIsUploadingSnapshot,
  startUpload,
  updateUploadProgress,
  finishUpload,
};

export function useUploadProgress(): UploadProgressSnapshot {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useIsUploading(): boolean {
  return useSyncExternalStore(
    subscribe,
    getIsUploadingSnapshot,
    getIsUploadingSnapshot
  );
}
