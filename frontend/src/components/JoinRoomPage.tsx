import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, Clock } from 'lucide-react';
import { useApprovalWaitState } from '../hooks/useApprovalWaitState';
import { useFocusTransition } from '../hooks/useFocusTransition';
import { useTheme } from '../hooks/useTheme';
import {
  getFallbackLang,
  translateOfficeError,
  translateOfficeStatus,
  useTranslation,
} from '../i18n';
import { serverUrl } from '../utils/serverUrl';
import { AirBridgeEmblem } from './AirBridgeLogo';
import { LiveStatusRegion } from './LiveStatusRegion';

const DIGIT_COUNT = 6;
const FIRST_HALF_INDICES = [0, 1, 2] as const;
const SECOND_HALF_INDICES = [3, 4, 5] as const;

type StatusTone = 'neutral' | 'success' | 'error';

interface RedeemCodeResponse {
  success?: boolean;
  deviceId?: string;
  token?: string;
  deviceToken?: string;
  pendingApproval?: boolean;
  expiresAt?: number;
  expiresInMs?: number;
  statusCode?: string;
  message?: string;
  errorCode?: string;
  error?: string;
  waitSeconds?: number;
  currentCount?: number;
  maxParticipants?: number;
  maxLength?: number;
}

function inferDeviceName(): string {
  try {
    const saved = localStorage.getItem('airbridge_device_name');
    if (saved) return saved;
  } catch {}
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent || '' : '';
  if (/iPad|iPhone|iPod/.test(ua)) return 'iPhone';
  if (/Android/.test(ua)) return 'Android Device';
  if (/Macintosh/.test(ua)) return 'MacBook';
  if (/Windows/.test(ua)) return 'Windows PC';
  if (/Linux/.test(ua)) return 'Linux Device';
  return 'Colleague Device';
}

function getStoredDeviceId(): string {
  try {
    return localStorage.getItem('airbridge_device_id') || '';
  } catch {
    return '';
  }
}

export const JoinRoomPage: React.FC = () => {
  useTheme();
  const { t, locale } = useTranslation();

  const [digits, setDigits] = useState<string[]>(() => Array<string>(DIGIT_COUNT).fill(''));
  const [submitting, setSubmitting] = useState(false);
  const [statusMessage, setStatusMessage] = useState('');
  const [statusIsFallback, setStatusIsFallback] = useState(false);
  const [statusTone, setStatusTone] = useState<StatusTone>('neutral');

  const inputRefs = useRef<Array<HTMLInputElement | null>>([]);
  const activeDeviceIdRef = useRef('');
  const pendingFirstDigitFocusRef = useRef(false);

  const getApprovalHeaders = useCallback(() => {
    const deviceId = getStoredDeviceId() || activeDeviceIdRef.current;
    const headers: Record<string, string> = {};
    if (deviceId) {
      headers['x-airbridge-device-id'] = deviceId;
    }
    return headers;
  }, []);

  const waitState = useApprovalWaitState({
    transport: 'sse',
    getHeaders: getApprovalHeaders,
    onApproved: () => {
      setStatusMessage(t('joinRoom.connected'));
      setStatusIsFallback(false);
      setStatusTone('success');
      window.location.replace('/');
    },
    onDenied: () => {
      pendingFirstDigitFocusRef.current = true;
      setSubmitting(false);
      setDigits(Array<string>(DIGIT_COUNT).fill(''));
      setStatusMessage(t('joinRoom.accessDenied'));
      setStatusIsFallback(false);
      setStatusTone('error');
    },
    onExpired: () => {
      pendingFirstDigitFocusRef.current = true;
      setSubmitting(false);
      setDigits(Array<string>(DIGIT_COUNT).fill(''));
      setStatusMessage(t('joinRoom.requestExpired'));
      setStatusIsFallback(false);
      setStatusTone('error');
    },
  });

  const pendingApproval = waitState.isWaiting;
  const isRecoveryState = waitState.status === 'denied' || waitState.status === 'expired';
  const code = digits.join('');
  const inputsDisabled = submitting || pendingApproval;
  const submitDisabled = inputsDisabled || code.length !== DIGIT_COUNT;

  useFocusTransition({
    transitionKey: inputsDisabled,
    resolveTarget: (disabled, wasDisabled) => {
      if (wasDisabled && !disabled && pendingFirstDigitFocusRef.current) {
        pendingFirstDigitFocusRef.current = false;
        return inputRefs.current[0];
      }
      return null;
    },
  });

  useEffect(() => {
    const previousTitle = document.title;
    document.title = `AirBridge - ${t('joinRoom.submit')}`;
    return () => {
      document.title = previousTitle;
    };
  }, [t]);

  const handleCancelWaiting = useCallback(() => {
    waitState.reset();
    pendingFirstDigitFocusRef.current = true;
    setSubmitting(false);
    setDigits(Array<string>(DIGIT_COUNT).fill(''));
    setStatusMessage('');
    setStatusIsFallback(false);
    setStatusTone('neutral');
  }, [waitState]);

  const handleEnterNewCode = useCallback(() => {
    waitState.reset();
    setSubmitting(false);
    setDigits(Array<string>(DIGIT_COUNT).fill(''));
    setStatusMessage('');
    setStatusIsFallback(false);
    setStatusTone('neutral');
    inputRefs.current[0]?.focus();
  }, [waitState]);

  const fillFromString = useCallback(
    (raw: string, startIndex: number) => {
      const cleaned = String(raw || '').replace(/[^0-9]/g, '');
      if (!cleaned) return;

      if (waitState.status === 'denied' || waitState.status === 'expired') {
        waitState.reset();
      }

      setDigits((prev) => {
        const next = [...prev];
        let cursor = startIndex;
        for (let i = 0; i < cleaned.length && cursor < DIGIT_COUNT; i += 1) {
          next[cursor] = cleaned.charAt(i);
          cursor += 1;
        }
        return next;
      });

      const nextFocus = Math.min(startIndex + cleaned.length, DIGIT_COUNT - 1);
      inputRefs.current[nextFocus]?.focus();
    },
    [waitState]
  );

  const handleDigitChange = useCallback(
    (index: number, rawValue: string) => {
      const cleaned = rawValue.replace(/[^0-9]/g, '');
      if (cleaned.length > 1) {
        fillFromString(cleaned, index);
        return;
      }

      if (cleaned && (waitState.status === 'denied' || waitState.status === 'expired')) {
        waitState.reset();
      }

      setDigits((prev) => {
        const next = [...prev];
        next[index] = cleaned;
        return next;
      });

      if (cleaned && index < DIGIT_COUNT - 1) {
        inputRefs.current[index + 1]?.focus();
      }
    },
    [fillFromString, waitState]
  );

  const handleDigitKeyDown = useCallback(
    (index: number, e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.key === 'Backspace' && !digits[index] && index > 0) {
        e.preventDefault();
        setDigits((prev) => {
          const next = [...prev];
          next[index - 1] = '';
          return next;
        });
        inputRefs.current[index - 1]?.focus();
      } else if (e.key === 'ArrowLeft' && index > 0) {
        e.preventDefault();
        inputRefs.current[index - 1]?.focus();
      } else if (e.key === 'ArrowRight' && index < DIGIT_COUNT - 1) {
        e.preventDefault();
        inputRefs.current[index + 1]?.focus();
      }
    },
    [digits]
  );

  const handleDigitPaste = useCallback(
    (index: number, e: React.ClipboardEvent<HTMLInputElement>) => {
      const text = e.clipboardData?.getData('text');
      if (text) {
        e.preventDefault();
        fillFromString(text, index);
      }
    },
    [fillFromString]
  );

  const redeemCode = useCallback(
    async (pairingCode: string) => {
      if (submitting || pendingApproval || pairingCode.length !== DIGIT_COUNT) return;
      waitState.reset();
      setSubmitting(true);
      setStatusMessage(t('joinRoom.verifying'));
      setStatusIsFallback(false);
      setStatusTone('neutral');

      const deviceId = getStoredDeviceId();
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (deviceId) {
        headers['x-airbridge-device-id'] = deviceId;
      }

      try {
        const res = await fetch(serverUrl('/api/office/redeem-code'), {
          method: 'POST',
          credentials: 'same-origin',
          headers,
          body: JSON.stringify({
            code: pairingCode,
            deviceId: deviceId || undefined,
            deviceName: inferDeviceName(),
          }),
        });

        let data: RedeemCodeResponse | null = null;
        try {
          data = (await res.json()) as RedeemCodeResponse;
        } catch {
          data = null;
        }

        if (res.ok && data && data.success) {
          activeDeviceIdRef.current = data.deviceId || deviceId;
          try {
            if (data.deviceId) {
              localStorage.setItem('airbridge_device_id', data.deviceId);
            }
            if (data.token) {
              sessionStorage.setItem('airbridge_session_token', data.token);
            }
            if (data.deviceToken) {
              sessionStorage.setItem('airbridge_device_token', data.deviceToken);
            }
          } catch {}

          if (data.pendingApproval) {
            setSubmitting(false);
            const resolved = translateOfficeStatus(
              locale,
              data.statusCode,
              data.message,
              'joinRoom.pendingApproval'
            );
            setStatusMessage(resolved.text);
            setStatusIsFallback(resolved.isFallback);
            setStatusTone('success');
            waitState.startWaiting({
              expiresAt: data.expiresAt,
              expiresInMs: data.expiresInMs,
            });
            return;
          }

          setStatusMessage(t('joinRoom.connected'));
          setStatusIsFallback(false);
          setStatusTone('success');
          window.location.replace('/');
          return;
        }

        pendingFirstDigitFocusRef.current = true;
        setSubmitting(false);
        const resolvedError = translateOfficeError(
          locale,
          data?.errorCode,
          {
            waitSeconds: data?.waitSeconds ?? '',
            currentCount: data?.currentCount ?? '',
            maxParticipants: data?.maxParticipants ?? '',
            maxLength: data?.maxLength ?? '',
          },
          data?.error,
          'joinRoom.invalidCode'
        );
        setStatusMessage(resolvedError.text);
        setStatusIsFallback(resolvedError.isFallback);
        setStatusTone('error');
        setDigits(Array<string>(DIGIT_COUNT).fill(''));
      } catch {
        pendingFirstDigitFocusRef.current = true;
        setSubmitting(false);
        setStatusMessage(t('joinRoom.networkError'));
        setStatusIsFallback(false);
        setStatusTone('error');
      }
    },
    [locale, pendingApproval, submitting, t, waitState]
  );

  const handleSubmit = useCallback(
    (e: React.SubmitEvent<HTMLFormElement>) => {
      e.preventDefault();
      if (code.length === DIGIT_COUNT) {
        void redeemCode(code);
      }
    },
    [code, redeemCode]
  );

  const statusColor =
    statusTone === 'error'
      ? 'var(--danger)'
      : statusTone === 'success'
        ? 'var(--status-success-text)'
        : 'var(--text-secondary)';

  const renderDigitInput = (index: number) => (
    <input
      key={index}
      ref={(el) => {
        inputRefs.current[index] = el;
      }}
      className="digit-input w-full min-w-0 h-12 sm:h-[54px] rounded-xl font-mono text-xl sm:text-2xl font-bold text-center tabular-nums"
      type="text"
      inputMode="numeric"
      pattern="[0-9]*"
      maxLength={1}
      autoComplete={index === 0 ? 'one-time-code' : 'off'}
      aria-label={t('joinRoom.digitLabel', { index: index + 1 })}
      data-index={index}
      value={digits[index]}
      disabled={inputsDisabled}
      autoFocus={index === 0}
      onChange={(e) => handleDigitChange(index, e.target.value)}
      onKeyDown={(e) => handleDigitKeyDown(index, e)}
      onPaste={(e) => handleDigitPaste(index, e)}
    />
  );

  return (
    <div
      className="min-h-screen w-full flex items-center justify-center px-3 sm:px-5 py-6"
      style={{ background: 'var(--surface-alt)', color: 'var(--text-primary)' }}
    >
      <main
        className="w-full max-w-[420px] ab-card p-4 sm:p-7 text-center shadow-xl"
        style={{ background: 'var(--surface)', color: 'var(--text-primary)' }}
      >
        <div className="inline-flex items-center gap-2 mb-4 font-bold text-[15px] tracking-tight">
          <span
            className="w-7 h-7 rounded-full inline-flex items-center justify-center shrink-0"
            style={{ background: 'var(--text-primary)', color: 'var(--surface)' }}
            aria-hidden="true"
          >
            <AirBridgeEmblem className="w-4 h-4" />
          </span>
          <span>AirBridge</span>
        </div>

        <h1 className="font-display text-xl font-bold tracking-tight mb-2">
          {t('joinRoom.title')}
        </h1>
        <p
          className="text-[13px] leading-relaxed mb-5"
          style={{ color: 'var(--text-secondary)' }}
        >
          {t('joinRoom.subtitle')}
        </p>

        {isRecoveryState && (
          <div
            data-testid="join-recovery-banner"
            className="rounded-xl border border-red-300 bg-red-50 dark:border-red-500/35 dark:bg-red-950/50 px-3.5 py-3 mb-4 text-start space-y-2.5"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-semibold text-red-800 dark:text-red-200">
                <AlertTriangle className="w-4 h-4 shrink-0" aria-hidden="true" />
                <span>
                  {waitState.status === 'denied'
                    ? t('approvalWait.deniedTitle')
                    : t('approvalWait.expiredTitle')}
                </span>
              </div>
              {waitState.status === 'expired' && (
                <span
                  data-testid="join-expired-countdown"
                  className="shrink-0 font-mono tabular-nums text-[11px] font-semibold px-1.5 py-0.5 rounded bg-red-100 text-red-900 dark:bg-red-900/60 dark:text-red-100"
                >
                  {t('approvalWait.expiredBadge', { time: '00:00' })}
                </span>
              )}
            </div>
            <button
              type="button"
              data-testid="join-enter-new-code"
              onClick={handleEnterNewCode}
              className="ab-btn ab-btn-ghost ab-target-min w-full h-9 rounded-lg text-xs font-semibold border border-red-300 dark:border-red-500/40 text-red-900 dark:text-red-100"
            >
              {t('approvalWait.enterNewCode')}
            </button>
          </div>
        )}

        <form id="join-form" onSubmit={handleSubmit} noValidate>
          <div
            className="grid grid-cols-[repeat(3,minmax(0,1fr))_auto_repeat(3,minmax(0,1fr))] items-center gap-1.5 sm:gap-2 mb-5"
            role="group"
            dir="ltr"
            aria-label={t('joinRoom.codeGroupLabel')}
          >
            {FIRST_HALF_INDICES.map(renderDigitInput)}
            <span
              className="font-bold text-lg select-none px-0.5"
              style={{ color: 'var(--text-secondary)' }}
              aria-hidden="true"
            >
              -
            </span>
            {SECOND_HALF_INDICES.map(renderDigitInput)}
          </div>

          <button
            id="join-submit"
            type="submit"
            disabled={submitDisabled}
            className="ab-btn ab-btn-primary w-full h-11 rounded-xl text-sm font-semibold"
          >
            {t('joinRoom.submit')}
          </button>

          <div className="min-h-[20px] mt-3.5">
            <LiveStatusRegion
              id="join-status"
              data-testid="join-status"
              politeness={statusTone === 'error' ? 'assertive' : 'polite'}
              active={Boolean(statusMessage)}
              lang={getFallbackLang(locale, statusIsFallback)}
              className="text-[13px] leading-snug font-medium inline-flex items-center justify-center gap-1.5"
              style={{ color: statusColor }}
            >
              {statusTone === 'error' && statusMessage && (
                <AlertTriangle className="w-4 h-4 shrink-0" aria-hidden="true" />
              )}
              <span>{statusMessage}</span>
            </LiveStatusRegion>
          </div>

          {pendingApproval && waitState.formattedCountdown && (
            <div className="mt-2 flex justify-center">
              <span
                data-testid="join-countdown"
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-mono font-semibold tabular-nums border"
                style={{
                  color: 'var(--text-secondary)',
                  borderColor: 'var(--border)',
                  background: 'var(--surface-alt)',
                }}
              >
                <Clock className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                <span>
                  {waitState.isReconciling
                    ? t('approvalWait.reconciling')
                    : t('approvalWait.remaining', { time: waitState.formattedCountdown })}
                </span>
              </span>
            </div>
          )}

          {pendingApproval && (
            <button
              id="join-cancel"
              data-testid="join-cancel"
              type="button"
              onClick={handleCancelWaiting}
              className="ab-btn ab-btn-ghost ab-target-min w-full h-10 mt-3 rounded-xl text-[13px] font-semibold"
            >
              {t('joinRoom.cancelWaiting')}
            </button>
          )}
        </form>

        <div className="mt-2.5">
          <a
            href="/"
            className="ab-target-min px-3 py-1.5 rounded-lg text-[13px] font-medium underline underline-offset-4 transition-colors"
            style={{ color: 'var(--text-secondary)' }}
          >
            {t('joinRoom.openDirectly')}
          </a>
        </div>
      </main>
    </div>
  );
};

export default JoinRoomPage;
