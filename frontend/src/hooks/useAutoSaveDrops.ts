import { useCallback, useEffect, useRef, useState } from 'react';
import type { TransferTimingRecord } from '../components/FileTransfer';
import type { ProgressAnnouncer, TransferDirection } from '../components/LiveAnnouncer';
import type { VaultFileItem } from './useVaultFiles';
import {
  downloadFileSafely,
  getMobileSaveHint,
  isMobileDevice,
  type DownloadStats,
} from '../utils/download';
import { formatDurationMs } from '../utils/formatDuration';
import {
  AUTO_SAVE_STAGGER_MS,
  createSequentialDownloadQueue,
  extractValidAutoSaveFiles,
  isSelfSender,
  type AutoSaveFileItem,
  type SequentialDownloadQueue,
} from '../utils/autoSaveQueue';

export interface UseAutoSaveDropsOptions {
  deviceName: string;
  showToast: (msg: string) => void;
  onRecordTiming?: (name: string, timing: TransferTimingRecord) => void;
  createProgressTracker: (direction: TransferDirection, label: string) => ProgressAnnouncer;
}

export interface UseAutoSaveDropsResult {
  autoReceiveDrops: boolean;
  toggleAutoReceiveDrops: () => void;
  mobileTurboParallel: boolean;
  toggleMobileTurboParallel: () => void;
}

function readBooleanStorage(key: string): boolean {
  try {
    return localStorage.getItem(key) === 'true';
  } catch {
    return false;
  }
}

/**
 * App-level Auto-Save Drops state, Mobile Turbo toggle, and `airbridge_files_arrived`
 * listener with a sequential FIFO download queue.
 *
 * Lives in `App.tsx` so switching away from the Transfer tab (e.g. to Clipboard,
 * Chat, or Tools) does not unmount the listener or cancel queued auto-saves.
 *
 * Known limitation: Because the server broadcasts only a string `sender` name
 * without a sender device ID, two distinct LAN clients sharing the same default
 * name (such as two `MacBook` or two `iPhone` devices) will still suppress each
 * other's auto-save drops until unique names or device IDs are used.
 */
export function useAutoSaveDrops({
  deviceName,
  showToast,
  onRecordTiming,
  createProgressTracker,
}: UseAutoSaveDropsOptions): UseAutoSaveDropsResult {
  const [autoReceiveDrops, setAutoReceiveDrops] = useState<boolean>(() =>
    readBooleanStorage('airbridge_auto_receive')
  );
  const [mobileTurboParallel, setMobileTurboParallel] = useState<boolean>(() =>
    readBooleanStorage('airbridge_mobile_turbo')
  );

  const autoReceiveDropsRef = useRef(autoReceiveDrops);
  const mobileTurboParallelRef = useRef(mobileTurboParallel);
  const deviceNameRef = useRef(deviceName);
  const showToastRef = useRef(showToast);
  const onRecordTimingRef = useRef(onRecordTiming);
  const createProgressTrackerRef = useRef(createProgressTracker);
  const queueRef = useRef<SequentialDownloadQueue | null>(null);

  useEffect(() => {
    autoReceiveDropsRef.current = autoReceiveDrops;
  }, [autoReceiveDrops]);

  useEffect(() => {
    mobileTurboParallelRef.current = mobileTurboParallel;
  }, [mobileTurboParallel]);

  useEffect(() => {
    deviceNameRef.current = deviceName;
  }, [deviceName]);

  useEffect(() => {
    showToastRef.current = showToast;
  }, [showToast]);

  useEffect(() => {
    onRecordTimingRef.current = onRecordTiming;
  }, [onRecordTiming]);

  useEffect(() => {
    createProgressTrackerRef.current = createProgressTracker;
  }, [createProgressTracker]);

  const executeAutoSaveDownload = useCallback(async (file: AutoSaveFileItem) => {
    const isMobile = isMobileDevice();
    const mobileSaveHint = getMobileSaveHint();
    const progressTracker = createProgressTrackerRef.current('download', file.name);
    progressTracker.start();
    showToastRef.current(`Downloading ${file.name}...`);

    try {
      let statsSummary: DownloadStats | null = null;
      const success = await downloadFileSafely(
        file.path,
        file.name,
        file.size,
        (info) => {
          progressTracker.update(info.percent);
        },
        (stats) => {
          statsSummary = stats;
        },
        { mobileTurboParallel: mobileTurboParallelRef.current }
      );

      const captured = statsSummary as DownloadStats | null;
      if (success && captured && captured.mode !== 'native') {
        const rec: TransferTimingRecord = {
          kind: 'download',
          durationMs: captured.durationMs,
          speedMBs: captured.avgSpeedMBs,
        };
        onRecordTimingRef.current?.(file.name, rec);
        const timeStr = formatDurationMs(captured.durationMs);
        const speedStr = captured.avgSpeedMBs ? ` (${captured.avgSpeedMBs} MB/s)` : '';
        const locationNote = isMobile ? ` -> ${captured.saveHint || mobileSaveHint}` : '';
        const completeMessage = `Saved ${file.name} in ${timeStr}${speedStr}${locationNote}`;
        progressTracker.complete(completeMessage);
        showToastRef.current(completeMessage);
      } else if (success) {
        const hint = captured?.saveHint || (isMobile ? mobileSaveHint : 'Browser Downloads folder');
        const startedMsg = isMobile
          ? `Downloading ${file.name} -> ${hint}`
          : `Download started -> check ${hint}`;
        progressTracker.complete(startedMsg);
        showToastRef.current(startedMsg);
      } else {
        progressTracker.complete('Download started');
        showToastRef.current('Download started');
      }
    } catch {
      progressTracker.fail('Download error');
      showToastRef.current('Download error');
    }
  }, []);

  const executeAutoSaveDownloadRef = useRef(executeAutoSaveDownload);
  useEffect(() => {
    executeAutoSaveDownloadRef.current = executeAutoSaveDownload;
  }, [executeAutoSaveDownload]);

  useEffect(() => {
    const queue = createSequentialDownloadQueue({
      download: (file) => executeAutoSaveDownloadRef.current(file),
      isEnabled: () => autoReceiveDropsRef.current,
      staggerMs: AUTO_SAVE_STAGGER_MS,
    });
    queueRef.current = queue;

    const onFilesArrived = (ev: Event) => {
      if (!autoReceiveDropsRef.current) return;
      const detail = (ev as CustomEvent<{ files?: VaultFileItem[]; sender?: string }>).detail;
      if (isSelfSender(detail?.sender, deviceNameRef.current)) return;
      const validFiles = extractValidAutoSaveFiles(detail?.files);
      if (validFiles.length === 0) return;
      queue.enqueue(validFiles);
    };

    window.addEventListener('airbridge_files_arrived', onFilesArrived);
    return () => {
      window.removeEventListener('airbridge_files_arrived', onFilesArrived);
      queue.dispose();
      queueRef.current = null;
    };
  }, []);

  const toggleAutoReceiveDrops = useCallback(() => {
    const next = !autoReceiveDropsRef.current;
    autoReceiveDropsRef.current = next;
    setAutoReceiveDrops(next);
    if (!next) {
      queueRef.current?.clear();
    }
    try {
      localStorage.setItem('airbridge_auto_receive', next ? 'true' : 'false');
    } catch {}
    showToastRef.current(
      next ? 'Auto-Save ON: incoming drops download automatically' : 'Auto-Save OFF'
    );
  }, []);

  const toggleMobileTurboParallel = useCallback(() => {
    const next = !mobileTurboParallelRef.current;
    mobileTurboParallelRef.current = next;
    setMobileTurboParallel(next);
    try {
      localStorage.setItem('airbridge_mobile_turbo', next ? 'true' : 'false');
    } catch {}
    showToastRef.current(
      next
        ? 'Turbo 4x ON: parallel chunks for 2-128 MB files'
        : 'Turbo OFF: OS Download Manager (recommended on HTTP)'
    );
  }, []);

  return {
    autoReceiveDrops,
    toggleAutoReceiveDrops,
    mobileTurboParallel,
    toggleMobileTurboParallel,
  };
}
