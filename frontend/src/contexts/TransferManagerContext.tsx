import React, { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type {
  TransferJob,
  TransferManagerCallbacks,
} from '../utils/transferManager';
import {
  createLazyTransferManager,
  type LazyTransferManager,
} from '../utils/lazyTransferManager';
import {
  getActiveDownloadFromSnapshot,
  TransferManagerContext,
  TransferManagerStoreContext,
  type TransferManagerContextValue,
  type TransferManagerStore,
} from '../hooks/useTransferManager';

interface TransferManagerProviderProps {
  callbacks?: TransferManagerCallbacks;
  children: React.ReactNode;
}

export const TransferManagerProvider: React.FC<TransferManagerProviderProps> = ({
  callbacks,
  children,
}) => {
  const [manager] = useState<LazyTransferManager>(() =>
    createLazyTransferManager({ callbacks })
  );

  useEffect(() => {
    if (callbacks) {
      manager.setCallbacks(callbacks);
    }
  }, [manager, callbacks]);

  useEffect(() => manager.attach(), [manager]);

  const snapshot = useSyncExternalStore(manager.subscribe, manager.getSnapshot, manager.getSnapshot);

  const store = useMemo<TransferManagerStore>(
    () => ({
      subscribe: manager.subscribe,
      getSnapshot: manager.getSnapshot,
      enqueueUpload: manager.enqueueUpload,
      enqueueDownload: manager.enqueueDownload,
      enqueueBatchZipDownload: manager.enqueueBatchZipDownload,
      recordCompletedDownload: manager.recordCompletedDownload,
      pauseTransfer: manager.pauseTransfer,
      resumeTransfer: manager.resumeTransfer,
      cancelTransfer: manager.cancelTransfer,
      retryTransfer: manager.retryTransfer,
      retryTransferFile: manager.retryTransferFile,
      skipTransferFile: manager.skipTransferFile,
      redownloadTransfer: manager.redownloadTransfer,
      dismissTransfer: manager.dismissTransfer,
      clearCompleted: manager.clearCompleted,
      setCallbacks: manager.setCallbacks,
      getActiveDownloadForKey: (trackingKey: string): TransferJob | undefined =>
        getActiveDownloadFromSnapshot(manager.getSnapshot(), trackingKey),
    }),
    [manager]
  );

  const getActiveDownloadForKey = useCallback(
    (trackingKey: string): TransferJob | undefined =>
      getActiveDownloadFromSnapshot(snapshot, trackingKey),
    [snapshot]
  );

  const value = useMemo<TransferManagerContextValue>(
    () => ({
      ...store,
      ...snapshot,
      getActiveDownloadForKey,
    }),
    [store, snapshot, getActiveDownloadForKey]
  );

  return (
    <TransferManagerStoreContext value={store}>
      <TransferManagerContext value={value}>
        {children}
      </TransferManagerContext>
    </TransferManagerStoreContext>
  );
};
