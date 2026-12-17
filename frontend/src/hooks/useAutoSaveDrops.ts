import { useState, useEffect, useRef, useCallback } from 'react';
import { useAnnouncer } from '../components/LiveAnnouncer';
import type { TransferTimingRecord } from '../components/FileTransfer';
import { getDeviceId } from '../utils/device';
import {
  downloadFileSafely,
  getMobileSaveHint,
  isMobileDevice,
  type DownloadStats,
} from '../utils/download';
import { formatDurationMs } from '../utils/formatDuration';
import {
  createAutoSaveQueueController,
  type AutoSaveQueueController,
  type AutoSaveQueueStatus,
  type FilesArrivedDetail,
} from '../utils/autoSaveQueue';

const INITIAL_STATUS: AutoSaveQueueStatus = {
  isDownloading: false,
  activeFileName: null,
  pendingCount: 0,
  completedInBatch: 0,
  totalInBatch: 0,
};

export interface UseAutoSaveDropsOptions {
  myDeviceId: string;
  deviceName: string;
  showToast: (msg: string) => void;
  onRecordTiming?: (name: string, timing: TransferTimingRecord) => void;
}

export interface UseAutoSaveDropsResult {
  autoReceiveDrops: boolean;
  toggleAutoReceiveDrops: () => void;
  mobileTurboParallel: boolean;
  toggleMobileTurboParallel: () => void;
  autoSaveStatus: AutoSaveQueueStatus;
}

export function useAutoSaveDrops({
  myDeviceId,
  deviceName,
  showToast,
  onRecordTiming,
}: UseAutoSaveDropsOptions): UseAutoSaveDropsResult {
  const { createProgressTracker } = useAnnouncer();

  const [autoReceiveDrops, setAutoReceiveDrops] = useState<boolean>(() => {
    try {
      return localStorage.getItem('airbridge_auto_receive') === 'true';
    } catch {
      return false;
    }
  });

  const [mobileTurboParallel, setMobileTurboParallel] = useState<boolean>(() => {
    try {
      return localStorage.getItem('airbridge_mobile_turbo') === 'true';
    } catch {
      return false;
    }
  });

  const [autoSaveStatus, setAutoSaveStatus] = useState<AutoSaveQueueStatus>(INITIAL_STATUS);

  const myDeviceIdRef = useRef(myDeviceId);
  const deviceNameRef = useRef(deviceName);
  const mobileTurboParallelRef = useRef(mobileTurboParallel);
  const showToastRef = useRef(showToast);
  const onRecordTimingRef = useRef(onRecordTiming);
  const createProgressTrackerRef = useRef(createProgressTracker);
  const controllerRef = useRef<AutoSaveQueueController | null>(null);

  useEffect(() => {
    myDeviceIdRef.current = myDeviceId;
    deviceNameRef.current = deviceName;
    mobileTurboParallelRef.current = mobileTurboParallel;
    showToastRef.current = showToast;
    onRecordTimingRef.current = onRecordTiming;
    createProgressTrackerRef.current = createProgressTracker;
  }, [myDeviceId, deviceName, mobileTurboParallel, showToast, onRecordTiming, createProgressTracker]);

  useEffect(() => {
    if (!controllerRef.current) {
      controllerRef.current = createAutoSaveQueueController({
        getMyDeviceId: () => myDeviceIdRef.current || getDeviceId(),
        getDeviceName: () => deviceNameRef.current,
        getMobileTurboParallel: () => mobileTurboParallelRef.current,
        onStatusChange: (status) => {
          setAutoSaveStatus(status);
        },
        onBatchComplete: ({ completedCount, failedCount, totalCount }) => {
          if (totalCount > 1) {
            if (failedCount === 0) {
              showToastRef.current(`Auto-saved all ${completedCount} files`);
            } else if (completedCount > 0) {
              showToastRef.current(`Auto-saved ${completedCount}/${totalCount} files`);
            }
          }
        },
        downloadItem: async ({ item, indexInBatch, totalInBatch, mobileTurboParallel: turbo, skipFilePicker }) => {
          const isMobile = isMobileDevice();
          const mobileSaveHint = getMobileSaveHint();
          const progressTracker = createProgressTrackerRef.current('download', item.name);
          progressTracker.start();

          const batchPrefix = totalInBatch > 1 ? `(${indexInBatch}/${totalInBatch}) ` : '';
          showToastRef.current(`Auto-saving ${batchPrefix}${item.name}...`);

          let statsSummary: DownloadStats | null = null;
          try {
            const success = await downloadFileSafely(
              item.path,
              item.name,
              item.size,
              (info) => {
                progressTracker.update(info.percent);
              },
              (stats) => {
                statsSummary = stats;
              },
              {
                mobileTurboParallel: turbo,
                skipFilePicker,
              }
            );

            const captured = statsSummary as DownloadStats | null;
            if (success && captured && captured.mode !== 'native') {
              const rec: TransferTimingRecord = {
                kind: 'download',
                durationMs: captured.durationMs,
                speedMBs: captured.avgSpeedMBs,
              };
              onRecordTimingRef.current?.(item.name, rec);
              const timeStr = formatDurationMs(captured.durationMs);
              const speedStr = captured.avgSpeedMBs ? ` (${captured.avgSpeedMBs} MB/s)` : '';
              const locationNote = isMobile ? ` -> ${captured.saveHint || mobileSaveHint}` : '';
              const completeMessage = `Auto-saved ${batchPrefix}${item.name} in ${timeStr}${speedStr}${locationNote}`;
              progressTracker.complete(completeMessage);
              if (totalInBatch <= 1) {
                showToastRef.current(completeMessage);
              }
              return { success: true, mode: captured.mode };
            }

            if (success) {
              const hint = captured?.saveHint || (isMobile ? mobileSaveHint : 'Browser Downloads folder');
              const startedMsg = isMobile
                ? `Auto-saving ${batchPrefix}${item.name} -> ${hint}`
                : `Auto-saved ${batchPrefix}${item.name} -> check ${hint}`;
              progressTracker.complete(startedMsg);
              if (totalInBatch <= 1) {
                showToastRef.current(startedMsg);
              }
              return { success: true, mode: 'native' };
            }

            progressTracker.fail(`Failed to auto-save ${item.name}`);
            showToastRef.current(`Could not auto-save ${item.name}`);
            return { success: false };
          } catch {
            progressTracker.fail(`Failed to auto-save ${item.name}`);
            showToastRef.current(`Could not auto-save ${item.name}`);
            return { success: false };
          }
        },
      });
    }

    const controller = controllerRef.current;

    if (!autoReceiveDrops) {
      controller.clear();
      return;
    }

    const onFilesArrived = (ev: Event) => {
      const detail = (ev as CustomEvent<FilesArrivedDetail>).detail;
      controller.enqueue(detail);
    };

    window.addEventListener('airbridge_files_arrived', onFilesArrived);
    return () => {
      window.removeEventListener('airbridge_files_arrived', onFilesArrived);
    };
  }, [autoReceiveDrops]);

  const toggleAutoReceiveDrops = useCallback(() => {
    setAutoReceiveDrops((prev) => {
      const next = !prev;
      try {
        localStorage.setItem('airbridge_auto_receive', next ? 'true' : 'false');
      } catch {}
      showToastRef.current(next ? 'Auto-Save ON: incoming drops download automatically' : 'Auto-Save OFF');
      return next;
    });
  }, []);

  const toggleMobileTurboParallel = useCallback(() => {
    setMobileTurboParallel((prev) => {
      const next = !prev;
      try {
        localStorage.setItem('airbridge_mobile_turbo', next ? 'true' : 'false');
      } catch {}
      showToastRef.current(
        next
          ? 'Turbo 4x ON: parallel chunks for 2-128 MB files'
          : 'Turbo OFF: OS Download Manager (recommended on HTTP)'
      );
      return next;
    });
  }, []);

  return {
    autoReceiveDrops,
    toggleAutoReceiveDrops,
    mobileTurboParallel,
    toggleMobileTurboParallel,
    autoSaveStatus,
  };
}
