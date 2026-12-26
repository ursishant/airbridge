import { serverUrl } from '../utils/serverUrl';
import React, { useState, useCallback, useEffect, useId, useRef } from 'react';
import { M3ShieldLockIcon, M3KeyIcon } from './M3Icons';
import { Loader2, Users, ArrowLeft, ShieldAlert, Clock } from 'lucide-react';
import { getDeviceId, getDeviceName, getAuthHeaders } from '../utils/device';
import { AccessibleModal } from './AccessibleModal';
import { useAnnouncer } from '../hooks/useAnnouncer';
import { useVisibilityAwarePoll } from '../hooks/useVisibilityAwarePoll';
import { useTranslation } from '../i18n';
import type { ApprovalResolution } from '../utils/approvalResolution';

interface ApprovalStatusResponse {
  status?: 'approved' | 'pending' | 'denied' | 'expired';
  approved?: boolean;
  pending?: boolean;
  denied?: boolean;
  expired?: boolean;
}

interface OfficeLockModalProps {
  isOpen: boolean;
  isConnected: boolean;
  onVerifyPin: (pin: string) => Promise<{ success: boolean; pendingApproval?: boolean; message?: string } | boolean>;
  showToast: (msg: string) => void;
  serverInfo?: any;
  approvalResolution?: ApprovalResolution;
  onClearApprovalResolution?: () => void;
}

export const OfficeLockModal: React.FC<OfficeLockModalProps> = ({
  isOpen,
  isConnected,
  onVerifyPin,
  showToast,
  serverInfo,
  approvalResolution = null,
  onClearApprovalResolution,
}) => {
  const { t } = useTranslation();
  const titleId = useId();
  const pinInputRef = useRef<HTMLInputElement | null>(null);
  const [pinInput, setPinInput] = useState('');
  const [lastVerifiedPin, setLastVerifiedPin] = useState('');
  const [isVerifying, setIsVerifying] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const serverSecurityEnabled = serverInfo?.officeSecurity ? Boolean(serverInfo.officeSecurity.enabled) : true;
  const serverPendingApproval = Boolean(serverInfo?.officeSecurity?.isPendingApproval);
  const [isWaitingApproval, setIsWaitingApproval] = useState(
    () => Boolean(isOpen && serverSecurityEnabled && serverPendingApproval && !approvalResolution)
  );
  const [recoveryState, setRecoveryState] = useState<ApprovalResolution>(
    () => (isOpen && serverSecurityEnabled ? approvalResolution : null)
  );
  const [pinFocusRequest, setPinFocusRequest] = useState(0);
  const { announceAssertive } = useAnnouncer();
  const pinErrorId = 'office-pin-error';

  const reportError = useCallback(
    (msg: string) => {
      setErrorMsg(msg);
      announceAssertive(msg);
    },
    [announceAssertive]
  );

  const [prevModalSync, setPrevModalSync] = useState({
    isOpen,
    serverSecurityEnabled,
    serverPendingApproval,
    approvalResolution,
  });

  if (
    prevModalSync.isOpen !== isOpen ||
    prevModalSync.serverSecurityEnabled !== serverSecurityEnabled ||
    prevModalSync.serverPendingApproval !== serverPendingApproval ||
    prevModalSync.approvalResolution !== approvalResolution
  ) {
    setPrevModalSync({ isOpen, serverSecurityEnabled, serverPendingApproval, approvalResolution });
    if (!isOpen || !serverSecurityEnabled) {
      setIsWaitingApproval(false);
      setRecoveryState(null);
      setErrorMsg('');
    } else if (approvalResolution && approvalResolution !== prevModalSync.approvalResolution) {
      setIsWaitingApproval(false);
      setRecoveryState(approvalResolution);
      setErrorMsg('');
    } else if (serverPendingApproval && !approvalResolution) {
      setIsWaitingApproval(true);
      setRecoveryState(null);
    }
  }

  useEffect(() => {
    if (!isOpen || !recoveryState) return;
    announceAssertive(
      recoveryState === 'denied'
        ? t('officeLock.deniedAnnouncement')
        : t('officeLock.expiredAnnouncement')
    );
  }, [isOpen, recoveryState, announceAssertive, t]);

  useEffect(() => {
    if (!isOpen || isWaitingApproval || recoveryState || pinFocusRequest === 0) return;
    pinInputRef.current?.focus();
  }, [isOpen, isWaitingApproval, recoveryState, pinFocusRequest]);

  // Fallback polling for approval resolution only when WebSocket is disconnected
  const pollApprovalStatus = useCallback(
    async (signal: AbortSignal) => {
      const headers = getAuthHeaders();
      const res = await fetch(serverUrl('/api/office/approval-status'), {
        headers,
        signal,
      });
      if (res.ok) {
        const data = (await res.json()) as ApprovalStatusResponse;
        if (signal.aborted) return false;
        if (data.approved || data.status === 'approved') {
          setIsWaitingApproval(false);
          setRecoveryState(null);
          showToast(t('officeLock.hostApproved'));
          window.location.reload();
          return true;
        }
        if (data.denied || data.status === 'denied') {
          setIsWaitingApproval(false);
          setRecoveryState(null);
          reportError(t('officeLock.requestDenied'));
          return true;
        }
        if (data.expired || data.status === 'expired') {
          setIsWaitingApproval(false);
          setRecoveryState(null);
          reportError(t('officeLock.requestExpired'));
          return true;
        }
      }
      return false;
    },
    [reportError, showToast, t]
  );

  useVisibilityAwarePoll({
    enabled: isOpen && isWaitingApproval && !isConnected,
    intervalMs: 2000,
    poll: pollApprovalStatus,
  });

  const submitPin = useCallback(
    async (cleanPin: string) => {
      setIsVerifying(true);
      setErrorMsg('');

      try {
        const result = await onVerifyPin(cleanPin);
        if (typeof result === 'object' && result.pendingApproval) {
          setLastVerifiedPin(cleanPin);
          setRecoveryState(null);
          setIsWaitingApproval(true);
          setErrorMsg('');
        } else if (result === true || (typeof result === 'object' && result.success)) {
          setIsWaitingApproval(false);
          setRecoveryState(null);
          setLastVerifiedPin('');
          showToast(t('officeLock.accessGranted'));
          setPinInput('');
        } else {
          const msg = typeof result === 'object' && result.message ? result.message : t('officeLock.invalidPinError');
          reportError(msg);
        }
      } catch {
        reportError(t('officeLock.verifyFailedError'));
      } finally {
        setIsVerifying(false);
      }
    },
    [onVerifyPin, reportError, showToast, t]
  );

  const handleSubmit = async (e: React.SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    const clean = pinInput.trim();
    if (!clean) {
      reportError(t('officeLock.enterPinError'));
      return;
    }

    onClearApprovalResolution?.();
    await submitPin(clean);
  };

  const handleRequestAgain = async () => {
    if (isVerifying) return;
    const currentResolution = recoveryState;
    onClearApprovalResolution?.();
    if (lastVerifiedPin) {
      await submitPin(lastVerifiedPin);
      return;
    }

    setRecoveryState(null);
    setIsWaitingApproval(false);
    reportError(
      currentResolution === 'denied'
        ? t('officeLock.requestDenied')
        : t('officeLock.requestExpired')
    );
    setPinFocusRequest((prev) => prev + 1);
  };

  const handleEnterPin = () => {
    onClearApprovalResolution?.();
    setRecoveryState(null);
    setIsWaitingApproval(false);
    setErrorMsg('');
    setPinFocusRequest((prev) => prev + 1);
  };

  return (
    <AccessibleModal
      isOpen={isOpen}
      role="dialog"
      ariaLabelledBy={titleId}
      dismissible={false}
      initialFocusRef={pinInputRef}
      wrapperClassName="fixed inset-0 z-50 flex items-center justify-center p-4 overflow-x-hidden overflow-y-auto"
      backdropClassName="!bg-[#090C12]/75 !backdrop-blur-xl"
      className="max-w-sm p-6 sm:p-7"
      panelInitial={{ opacity: 0, scale: 0.95, y: 10 }}
      panelAnimate={{ opacity: 1, scale: 1, y: 0 }}
      panelExit={{ opacity: 0, scale: 0.96, y: 8 }}
      backdropTransition={{ duration: 0.2 }}
    >
            {isWaitingApproval ? (
              /* State 2: Waiting for Host Approval */
              <div className="flex flex-col items-center text-center space-y-4">
                <div className="relative">
                  <div className="w-14 h-14 rounded-2xl bg-[#2563EB]/10 text-[#2563EB] dark:text-[#60A5FA] flex items-center justify-center">
                    <Users className="w-7 h-7" aria-hidden="true" />
                  </div>
                  <div className="absolute -bottom-1 -end-1 bg-white dark:bg-[#12151C] p-1 rounded-full">
                    <Loader2 className="w-4 h-4 text-[#2563EB] dark:text-[#60A5FA] animate-spin" aria-hidden="true" />
                  </div>
                </div>

                <div>
                  <h3 id={titleId} className="font-display text-lg font-bold text-[#0F172A] dark:text-white">
                    {t('officeLock.waitingTitle')}
                  </h3>
                  <p className="text-xs text-[#64748B] dark:text-[#94A3B8] mt-1.5 leading-relaxed">
                    {t('officeLock.waitingDesc')}
                  </p>
                </div>

                <div className="w-full p-3 rounded-xl bg-[#F8FAFC] dark:bg-[#0E1117] border border-[#E2E8F0] dark:border-white/[0.08] text-start">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="text-ab-textSecondary">{t('officeLock.yourDevice')}</span>
                    <span className="font-semibold text-[#0F172A] dark:text-white">{getDeviceName()}</span>
                  </div>
                  <div className="flex items-center justify-between text-[10px] text-ab-textSecondary mt-1">
                    <span>{t('officeLock.deviceId')}</span>
                    <span className="font-mono">{getDeviceId()}</span>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={handleEnterPin}
                  className="apple-press flex items-center justify-center gap-1.5 text-xs font-medium text-[#64748B] hover:text-[#0F172A] dark:text-[#94A3B8] dark:hover:text-white transition-colors pt-2"
                >
                  <ArrowLeft className="w-3.5 h-3.5 rtl:rotate-180" aria-hidden="true" />
                  <span>{t('officeLock.backToPin')}</span>
                </button>
              </div>
            ) : recoveryState ? (
              /* State 3: Inline Denied / Expired Recovery */
              <div className="flex flex-col items-center text-center space-y-4" data-testid={`office-lock-recovery-${recoveryState}`}>
                <div
                  className={
                    recoveryState === 'denied'
                      ? 'w-14 h-14 rounded-2xl bg-red-500/10 text-red-600 dark:text-red-400 border border-red-500/20 flex items-center justify-center'
                      : 'w-14 h-14 rounded-2xl bg-amber-500/10 text-amber-600 dark:text-amber-400 border border-amber-500/20 flex items-center justify-center'
                  }
                >
                  {recoveryState === 'denied' ? (
                    <ShieldAlert className="w-7 h-7" aria-hidden="true" />
                  ) : (
                    <Clock className="w-7 h-7" aria-hidden="true" />
                  )}
                </div>

                <div>
                  <h3 id={titleId} className="font-display text-lg font-bold text-[#0F172A] dark:text-white">
                    {recoveryState === 'denied'
                      ? t('officeLock.deniedTitle')
                      : t('officeLock.expiredTitle')}
                  </h3>
                  <p className="text-xs text-[#64748B] dark:text-[#94A3B8] mt-1.5 leading-relaxed">
                    {recoveryState === 'denied'
                      ? t('officeLock.deniedDesc')
                      : t('officeLock.expiredDesc')}
                  </p>
                </div>

                <div className="w-full p-3 rounded-xl bg-[#F8FAFC] dark:bg-[#0E1117] border border-[#E2E8F0] dark:border-white/[0.08] text-start">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="text-ab-textSecondary">{t('officeLock.yourDevice')}</span>
                    <span className="font-semibold text-[#0F172A] dark:text-white">{getDeviceName()}</span>
                  </div>
                  <div className="flex items-center justify-between text-[10px] text-ab-textSecondary mt-1">
                    <span>{t('officeLock.deviceId')}</span>
                    <span className="font-mono">{getDeviceId()}</span>
                  </div>
                </div>

                {errorMsg && (
                  <p
                    id={pinErrorId}
                    role="alert"
                    className="text-[11px] font-semibold text-ab-danger text-center"
                  >
                    {errorMsg}
                  </p>
                )}

                <div className="w-full space-y-2.5 pt-1">
                  <button
                    type="button"
                    disabled={isVerifying}
                    onClick={() => void handleRequestAgain()}
                    className="ab-btn ab-btn-primary w-full py-3 text-xs shadow-md"
                  >
                    {isVerifying ? t('officeLock.requestingAgain') : t('officeLock.requestAgain')}
                  </button>
                  <button
                    type="button"
                    disabled={isVerifying}
                    onClick={handleEnterPin}
                    className="ab-btn w-full py-2.5 text-xs bg-[#F1F5F9] hover:bg-[#E2E8F0] dark:bg-white/[0.06] dark:hover:bg-white/[0.1] text-[#0F172A] dark:text-white border border-[#E2E8F0] dark:border-white/[0.1]"
                  >
                    {t('officeLock.enterPin')}
                  </button>
                </div>
              </div>
            ) : (
              /* State 1: PIN Input Form */
              <>
                <div className="flex flex-col items-center text-center space-y-3">
                  <div className="w-12 h-12 rounded-xl bg-[#2563EB]/10 text-[#2563EB] dark:text-[#60A5FA] border border-[#2563EB]/20 flex items-center justify-center">
                    <M3ShieldLockIcon className="w-6 h-6" filled />
                  </div>

                  <div>
                    <h3 id={titleId} className="font-display text-lg font-bold text-[#0F172A] dark:text-white">
                      {t('officeLock.title')}
                    </h3>
                    <p className="text-xs text-[#64748B] dark:text-[#94A3B8] mt-1 leading-relaxed">
                      {t('officeLock.subtitle')}
                    </p>
                  </div>
                </div>

                {/* PIN Entry Form */}
                <form onSubmit={handleSubmit} className="mt-5 space-y-4">
                  <div>
                    <div className="relative flex items-center">
                      <div className="absolute start-3.5 text-[#64748B] dark:text-[#94A3B8] pointer-events-none">
                        <M3KeyIcon className="w-4 h-4" aria-hidden="true" />
                      </div>
                      <input
                        ref={pinInputRef}
                        type="password"
                        inputMode="numeric"
                        pattern="[0-9]*"
                        maxLength={8}
                        value={pinInput}
                        onChange={(e) => {
                          setPinInput(e.target.value.replace(/[^0-9]/g, ''));
                          if (errorMsg) setErrorMsg('');
                        }}
                        placeholder={t('officeLock.pinPlaceholder')}
                        aria-label={t('officeLock.pinLabel')}
                        aria-invalid={Boolean(errorMsg)}
                        aria-describedby={errorMsg ? pinErrorId : undefined}
                        autoFocus
                        className="ab-input ps-10 pe-4 py-3 text-center text-xl font-mono tracking-widest font-black placeholder:text-xs placeholder:font-sans placeholder:tracking-normal placeholder:font-normal"
                      />
                    </div>

                    {errorMsg && (
                      <p
                        id={pinErrorId}
                        role="alert"
                        className="text-[11px] font-semibold text-ab-danger text-center mt-2"
                      >
                        {errorMsg}
                      </p>
                    )}
                  </div>

                  <button
                    type="submit"
                    disabled={isVerifying || !pinInput}
                    className="ab-btn ab-btn-primary w-full py-3 text-xs shadow-md"
                  >
                    {isVerifying ? t('officeLock.verifying') : t('officeLock.unlockButton')}
                  </button>
                </form>
              </>
            )}

            <div className="mt-4 pt-3 border-t border-black/[0.06] dark:border-white/[0.06] text-center">
              <p className="text-[10px] text-[#64748B] dark:text-[#94A3B8]">
                {t('officeLock.approvalHint')}
              </p>
            </div>
    </AccessibleModal>
  );
};
