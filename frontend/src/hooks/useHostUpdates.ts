import { useState, useEffect, useCallback } from 'react';
import { serverUrl as buildServerUrl } from '../utils/serverUrl';
import { getAuthHeaders } from '../utils/device';
import {
  canRestartToApplyUpdate,
  getUpdateTargetVersion,
  shouldShowUpdateBanner,
  type UpdateStatus,
} from '../utils/updateHelpers';
import type { ToastInfo } from './useWebSocket';

interface UseHostUpdatesOptions {
  isHost: boolean;
  updateStatus: UpdateStatus | null;
  setUpdateStatus: (next: UpdateStatus | null) => void;
  showToast: (msg: string, type?: ToastInfo['type']) => void;
  t: (key: any, params?: Record<string, string | number>) => string;
}

export function useHostUpdates({
  isHost,
  updateStatus,
  setUpdateStatus,
  showToast,
  t,
}: UseHostUpdatesOptions) {
  const [dismissedUpdateVersion, setDismissedUpdateVersion] = useState<string | null>(null);
  const [isCheckingUpdates, setIsCheckingUpdates] = useState(false);
  const [isApplyingUpdate, setIsApplyingUpdate] = useState(false);
  const [updateError, setUpdateError] = useState<string | null>(null);

  useEffect(() => {
    if (!isHost) return;
    const controller = new AbortController();
    void (async () => {
      try {
        const res = await fetch(buildServerUrl('/api/update/status'), {
          headers: getAuthHeaders(),
          signal: controller.signal,
        });
        if (!res.ok) return;
        const data = (await res.json().catch(() => null)) as UpdateStatus | null;
        if (data && typeof data === 'object' && typeof data.status === 'string') {
          setUpdateStatus(data);
        }
      } catch {}
    })();
    return () => {
      controller.abort();
    };
  }, [isHost, setUpdateStatus]);

  const handleCheckForUpdates = useCallback(async () => {
    if (!isHost || isCheckingUpdates || isApplyingUpdate) return;
    setIsCheckingUpdates(true);
    setUpdateError(null);
    try {
      const res = await fetch(buildServerUrl('/api/update/check'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...getAuthHeaders(),
        },
        body: '{}',
      });
      const data = await res.json().catch(() => null);
      if (data && typeof data === 'object' && typeof data.status === 'string') {
        setUpdateStatus(data as UpdateStatus);
      }
      if (!res.ok) {
        const msg =
          (data && typeof data.error === 'string' && data.error) || t('updates.checkFailed');
        setUpdateError(msg);
        showToast(msg, 'warning');
        return;
      }
      if (data?.status === 'ready') {
        const ver = data.downloadedVersion || data.latestVersion || '';
        setDismissedUpdateVersion(null);
        showToast(t('updates.toastUpdateReady', { version: ver }), 'success');
      } else if (data?.status === 'available') {
        const ver = data.latestVersion || '';
        setDismissedUpdateVersion(null);
        showToast(t('updates.toastUpdateAvailable', { version: ver }));
      } else if (data?.status === 'up_to_date') {
        showToast(t('updates.toastCheckUpToDate'));
      } else if (data?.status === 'error') {
        const msg = data.error || t('updates.checkFailed');
        setUpdateError(msg);
      }
    } catch {
      setUpdateError(t('updates.checkFailed'));
      showToast(t('updates.checkFailed'), 'error');
    } finally {
      setIsCheckingUpdates(false);
    }
  }, [isHost, isCheckingUpdates, isApplyingUpdate, setUpdateStatus, showToast, t]);

  const handleApplyUpdate = useCallback(async () => {
    if (!isHost || isApplyingUpdate || !canRestartToApplyUpdate(updateStatus)) return;
    setIsApplyingUpdate(true);
    setUpdateError(null);
    const targetVersion = getUpdateTargetVersion(updateStatus) || '';
    try {
      const res = await fetch(buildServerUrl('/api/update/apply'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...getAuthHeaders(),
        },
        body: '{}',
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        const msg =
          (data && typeof data.error === 'string' && data.error) || t('updates.applyFailed');
        setUpdateError(msg);
        showToast(msg, 'error');
        setIsApplyingUpdate(false);
        return;
      }
      const nextVersion = data?.targetVersion || targetVersion;
      showToast(t('updates.toastRestarting', { version: nextVersion }), 'warning');

      if (typeof window !== 'undefined') {
        const deadline = Date.now() + 12000;
        await new Promise((resolve) => setTimeout(resolve, 400));
        while (Date.now() < deadline) {
          try {
            const probe = await fetch(buildServerUrl('/api/info'), { cache: 'no-store' });
            if (probe.ok) {
              break;
            }
          } catch {}
          await new Promise((resolve) => setTimeout(resolve, 300));
        }
        window.location.reload();
      }
    } catch {
      setUpdateError(t('updates.applyFailed'));
      showToast(t('updates.applyFailed'), 'error');
      setIsApplyingUpdate(false);
    }
  }, [isHost, isApplyingUpdate, updateStatus, showToast, t]);

  const showUpdateBanner =
    isHost &&
    (isApplyingUpdate || shouldShowUpdateBanner(updateStatus, isHost, dismissedUpdateVersion));
  const bannerTargetVersion = getUpdateTargetVersion(updateStatus) || '';
  const bannerCanRestart = canRestartToApplyUpdate(updateStatus);

  return {
    isCheckingUpdates,
    isApplyingUpdate,
    updateError,
    showUpdateBanner,
    bannerTargetVersion,
    bannerCanRestart,
    dismissUpdateBanner: () => {
      if (bannerTargetVersion) {
        setDismissedUpdateVersion(bannerTargetVersion);
      }
    },
    handleCheckForUpdates,
    handleApplyUpdate,
  };
}
