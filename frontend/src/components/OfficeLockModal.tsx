import React, { useState, useCallback, useId, useRef } from 'react';
import { M3ShieldLockIcon, M3KeyIcon } from './M3Icons';
import { Loader2, Users, ArrowLeft, AlertTriangle, Clock } from 'lucide-react';
import { getDeviceId, getDeviceName, getAuthHeaders } from '../utils/device';
import { AccessibleModal } from './AccessibleModal';
import { useAnnouncer } from '../hooks/useAnnouncer';
import {
  useApprovalWaitState,
  type ApprovalWsEvent,
} from '../hooks/useApprovalWaitState';
import { useTranslation } from '../i18n';

interface VerifyPinResult {
  success: boolean;
  pendingApproval?: boolean;
  message?: string;
  expiresAt?: number;
  expiresInMs?: number;
}

interface OfficeLockModalProps {
  isOpen: boolean;
  isConnected: boolean;
  onVerifyPin: (pin: string) => Promise<VerifyPinResult | boolean>;
  showToast: (msg: string) => void;
  serverInfo?: any;
  lastApprovalResolution?: ApprovalWsEvent | null;
}

export const OfficeLockModal: React.FC<OfficeLockModalProps> = ({
  isOpen,
  isConnected,
  onVerifyPin,
  showToast,
  serverInfo,
  lastApprovalResolution = null,
}) => {
  const { t } = useTranslation();
  const titleId = useId();
  const pinInputRef = useRef<HTMLInputElement | null>(null);
  const lastSubmittedPinRef = useRef('');
  const [pinInput, setPinInput] = useState('');
  const [isVerifying, setIsVerifying] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const serverSecurityEnabled = serverInfo?.officeSecurity ? Boolean(serverInfo.officeSecurity.enabled) : true;
  const serverPendingApproval = Boolean(serverInfo?.officeSecurity?.isPendingApproval);
  const serverApprovalTiming = serverPendingApproval
    ? {
        expiresAt:
          typeof serverInfo?.officeSecurity?.approvalExpiresAt === 'number'
            ? serverInfo.officeSecurity.approvalExpiresAt
            : undefined,
        expiresInMs:
          typeof serverInfo?.officeSecurity?.approvalExpiresInMs === 'number'
            ? serverInfo.officeSecurity.approvalExpiresInMs
            : undefined,
      }
    : null;
  const { announceAssertive } = useAnnouncer();
  const pinErrorId = 'office-pin-error';

  const reportError = useCallback(
    (msg: string) => {
      setErrorMsg(msg);
      announceAssertive(msg);
    },
    [announceAssertive]
  );

  const waitState = useApprovalWaitState({
    transport: 'websocket',
    isConnected,
    wsEvent: lastApprovalResolution,
    externalPending: Boolean(isOpen && serverSecurityEnabled && serverPendingApproval),
    externalDisabled: !isOpen || !serverSecurityEnabled,
    externalTiming: serverApprovalTiming,
    getHeaders: getAuthHeaders,
    onApproved: () => {
      showToast(t('officeLock.hostApproved'));
      window.location.reload();
    },
    onDenied: () => {
      setErrorMsg('');
      announceAssertive(t('officeLock.requestDenied'));
    },
    onExpired: () => {
      setErrorMsg('');
      announceAssertive(t('officeLock.requestExpired'));
    },
  });

  const submitPin = useCallback(
    async (rawPin: string) => {
      const clean = rawPin.trim();
      if (!clean) {
        reportError(t('officeLock.enterPinError'));
        return;
      }

      setIsVerifying(true);
      setErrorMsg('');
      lastSubmittedPinRef.current = clean;

      try {
        const result = await onVerifyPin(clean);
        if (typeof result === 'object' && result.pendingApproval) {
          waitState.startWaiting({
            expiresAt: result.expiresAt,
            expiresInMs: result.expiresInMs,
          });
          setErrorMsg('');
        } else if (result === true || (typeof result === 'object' && result.success)) {
          waitState.reset();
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
    [onVerifyPin, reportError, showToast, t, waitState]
  );

  const handleSubmit = async (e: React.SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    await submitPin(pinInput);
  };

  const handleRequestAgain = () => {
    const candidatePin = pinInput.trim() || lastSubmittedPinRef.current;
    if (candidatePin) {
      void submitPin(candidatePin);
    } else {
      waitState.reset();
      pinInputRef.current?.focus();
    }
  };

  const handleEnterPin = () => {
    waitState.reset();
    setErrorMsg('');
    setPinInput('');
    pinInputRef.current?.focus();
  };

  const isRecoveryState = waitState.status === 'denied' || waitState.status === 'expired';
  const recoveryMessage =
    waitState.status === 'denied'
      ? t('officeLock.requestDenied')
      : waitState.status === 'expired'
        ? t('officeLock.requestExpired')
        : '';
  const hasInlineError = Boolean(errorMsg || isRecoveryState);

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
            {waitState.isWaiting ? (
              /* State 2: Waiting for Host Approval */
              <div className="flex flex-col items-center text-center space-y-4">
                <div className="relative">
                  <div className="w-14 h-14 rounded-2xl bg-[#2563EB]/10 text-[#2563EB] dark:text-[#60A5FA] flex items-center justify-center">
                    <Users className="w-7 h-7" />
                  </div>
                  <div className="absolute -bottom-1 -end-1 bg-white dark:bg-[#12151C] p-1 rounded-full">
                    <Loader2 className="w-4 h-4 text-[#2563EB] dark:text-[#60A5FA] animate-spin" />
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

                {waitState.formattedCountdown && (
                  <div
                    data-testid="office-lock-countdown"
                    className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-[#2563EB]/10 text-[#1D4ED8] dark:text-[#93C5FD] border border-[#2563EB]/20 text-xs font-mono font-semibold tabular-nums"
                  >
                    <Clock className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                    <span>
                      {waitState.isReconciling
                        ? t('approvalWait.reconciling')
                        : t('approvalWait.remaining', { time: waitState.formattedCountdown })}
                    </span>
                  </div>
                )}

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
                  onClick={() => waitState.reset()}
                  className="apple-press flex items-center justify-center gap-1.5 text-xs font-medium text-[#64748B] hover:text-[#0F172A] dark:text-[#94A3B8] dark:hover:text-white transition-colors pt-2"
                >
                  <ArrowLeft className="w-3.5 h-3.5 rtl:rotate-180" />
                  <span>{t('officeLock.backToPin')}</span>
                </button>
              </div>
            ) : (
              /* State 1: PIN Input Form (with optional inline Denied/Expired recovery panel) */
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

                {isRecoveryState && (
                  <div
                    data-testid="office-lock-recovery"
                    className="mt-4 rounded-xl border border-red-300 bg-red-50 dark:border-red-500/35 dark:bg-red-950/50 p-3 text-start space-y-2.5"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex items-center gap-2 text-xs font-semibold text-red-800 dark:text-red-200">
                        <AlertTriangle className="w-4 h-4 shrink-0" aria-hidden="true" />
                        <span>
                          {waitState.status === 'denied'
                            ? t('approvalWait.deniedTitle')
                            : t('approvalWait.expiredTitle')}
                        </span>
                      </div>
                      {waitState.status === 'expired' && (
                        <span className="shrink-0 font-mono tabular-nums text-[11px] font-semibold px-1.5 py-0.5 rounded bg-red-100 text-red-900 dark:bg-red-900/60 dark:text-red-100">
                          {t('approvalWait.expiredBadge', { time: '00:00' })}
                        </span>
                      )}
                    </div>
                    <p
                      id={pinErrorId}
                      role="alert"
                      className="text-[11px] leading-relaxed font-medium text-red-800 dark:text-red-200"
                    >
                      {recoveryMessage}
                    </p>
                    <div className="flex items-center gap-2 pt-0.5">
                      <button
                        type="button"
                        data-testid="office-lock-request-again"
                        disabled={isVerifying}
                        onClick={handleRequestAgain}
                        className="ab-btn ab-btn-primary flex-1 px-3 py-2 text-[11px] font-semibold"
                      >
                        {t('approvalWait.requestAgain')}
                      </button>
                      <button
                        type="button"
                        data-testid="office-lock-enter-pin"
                        onClick={handleEnterPin}
                        className="ab-btn ab-btn-ghost shrink-0 px-3 py-2 text-[11px] font-semibold"
                      >
                        {t('approvalWait.enterPin')}
                      </button>
                    </div>
                  </div>
                )}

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
                          if (isRecoveryState) waitState.reset();
                        }}
                        placeholder={t('officeLock.pinPlaceholder')}
                        aria-label={t('officeLock.pinLabel')}
                        aria-invalid={hasInlineError}
                        aria-describedby={hasInlineError ? pinErrorId : undefined}
                        autoFocus
                        className="ab-input ps-10 pe-4 py-3 text-center text-xl font-mono tracking-widest font-black placeholder:text-xs placeholder:font-sans placeholder:tracking-normal placeholder:font-normal"
                      />
                    </div>

                    {errorMsg && !isRecoveryState && (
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
