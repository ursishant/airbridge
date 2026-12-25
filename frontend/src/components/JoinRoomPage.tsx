import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Clock, Loader2, ShieldAlert } from 'lucide-react';
import { useApprovalStatusWatch } from '../hooks/useApprovalStatusWatch';
import { useFocusTransition } from '../hooks/useFocusTransition';
import { useTheme } from '../hooks/useTheme';
import {
  getFallbackLang,
  translateOfficeError,
  translateOfficeStatus,
  useTranslation,
} from '../i18n';
import {
  getDeviceName,
  setDeviceAuthToken,
  setDeviceId,
  setSessionAuthToken,
} from '../utils/device';
import { serverUrl } from '../utils/serverUrl';
import { AirBridgeEmblem } from './AirBridgeLogo';
import { LiveStatusRegion } from './LiveStatusRegion';

const DIGIT_COUNT = 6;
const FIRST_HALF_INDICES = [0, 1, 2] as const;
const SECOND_HALF_INDICES = [3, 4, 5] as const;

type StatusTone = 'neutral' | 'success' | 'error';
type JoinView = 'entry' | 'waiting' | 'denied' | 'expired';

interface RedeemCodeResponse {
  success?: boolean;
  deviceId?: string;
  token?: string;
  deviceToken?: string;
  pendingApproval?: boolean;
  statusCode?: string;
  message?: string;
  errorCode?: string;
  error?: string;
  waitSeconds?: number;
  currentCount?: number;
  maxParticipants?: number;
  maxLength?: number;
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
  const [view, setView] = useState<JoinView>('entry');
  const [deviceName, setDeviceName] = useState<string>(() => getDeviceName());
  const [statusMessage, setStatusMessage] = useState('');
  const [statusIsFallback, setStatusIsFallback] = useState(false);
  const [statusTone, setStatusTone] = useState<StatusTone>('neutral');

  const inputRefs = useRef<Array<HTMLInputElement | null>>([]);
  const retryButtonRef = useRef<HTMLButtonElement | null>(null);
  const { scheduleFocus } = useFocusTransition();

  const code = digits.join('');
  const inputsDisabled = submitting || view !== 'entry';
  const submitDisabled = inputsDisabled || code.length !== DIGIT_COUNT;

  useEffect(() => {
    const previousTitle = document.title;
    document.title = `AirBridge - ${t('joinRoom.submit')}`;
    return () => {
      document.title = previousTitle;
    };
  }, [t]);

  useEffect(() => {
    if (view === 'denied' || view === 'expired') {
      retryButtonRef.current?.focus();
    }
  }, [view]);

  const resetToCodeEntry = useCallback(() => {
    setSubmitting(false);
    setView('entry');
    setStatusMessage('');
    setStatusIsFallback(false);
    setStatusTone('neutral');
    setDigits(Array<string>(DIGIT_COUNT).fill(''));
    scheduleFocus(() => inputRefs.current[0]);
  }, [scheduleFocus]);

  useApprovalStatusWatch({
    enabled: view === 'waiting',
    onApproved: () => {
      setStatusMessage(t('joinRoom.connected'));
      setStatusIsFallback(false);
      setStatusTone('success');
      window.location.replace('/');
    },
    onDenied: () => {
      setSubmitting(false);
      setStatusMessage(t('joinRoom.deniedTitle'));
      setStatusIsFallback(false);
      setStatusTone('error');
      setView('denied');
    },
    onExpired: () => {
      setSubmitting(false);
      setStatusMessage(t('joinRoom.expiredTitle'));
      setStatusIsFallback(false);
      setStatusTone('error');
      setView('expired');
    },
  });

  const fillFromString = useCallback((raw: string, startIndex: number) => {
    const cleaned = String(raw || '').replace(/[^0-9]/g, '');
    if (!cleaned) return;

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
  }, []);

  const handleDigitChange = useCallback(
    (index: number, rawValue: string) => {
      const cleaned = rawValue.replace(/[^0-9]/g, '');
      if (cleaned.length > 1) {
        fillFromString(cleaned, index);
        return;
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
    [fillFromString]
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
      if (submitting || view !== 'entry' || pairingCode.length !== DIGIT_COUNT) return;
      setSubmitting(true);
      setStatusMessage(t('joinRoom.verifying'));
      setStatusIsFallback(false);
      setStatusTone('neutral');

      const currentDeviceName = getDeviceName();
      setDeviceName(currentDeviceName);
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
            deviceName: currentDeviceName,
          }),
        });

        let data: RedeemCodeResponse | null = null;
        try {
          data = (await res.json()) as RedeemCodeResponse;
        } catch {
          data = null;
        }

        if (res.ok && data && data.success) {
          if (data.deviceId) {
            setDeviceId(data.deviceId);
          }
          if (data.token) {
            setSessionAuthToken(data.token);
          }
          if (data.deviceToken) {
            setDeviceAuthToken(data.deviceToken);
          }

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
            setView('waiting');
            return;
          }

          setStatusMessage(t('joinRoom.connected'));
          setStatusIsFallback(false);
          setStatusTone('success');
          window.location.replace('/');
          return;
        }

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
        scheduleFocus(() => inputRefs.current[0]);
      } catch {
        setSubmitting(false);
        setStatusMessage(t('joinRoom.networkError'));
        setStatusIsFallback(false);
        setStatusTone('error');
        scheduleFocus(() => inputRefs.current[0]);
      }
    },
    [locale, scheduleFocus, submitting, t, view]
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
        <div className="inline-flex items-center gap-2 mb-5 font-bold text-[15px] tracking-tight">
          <span
            className="w-7 h-7 rounded-full inline-flex items-center justify-center shrink-0"
            style={{ background: 'var(--text-primary)', color: 'var(--surface)' }}
            aria-hidden="true"
          >
            <AirBridgeEmblem className="w-4 h-4" />
          </span>
          <span>AirBridge</span>
        </div>

        {view === 'entry' && (
          <div data-testid="join-entry-view">
            <h1 className="font-display text-xl font-bold tracking-tight mb-2">
              {t('joinRoom.title')}
            </h1>
            <p
              className="text-[13px] leading-relaxed mb-5"
              style={{ color: 'var(--text-secondary)' }}
            >
              {t('joinRoom.subtitle')}
            </p>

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
                  className="text-[13px] leading-snug font-medium"
                  style={{ color: statusColor }}
                >
                  {statusMessage}
                </LiveStatusRegion>
              </div>
            </form>
          </div>
        )}

        {view === 'waiting' && (
          <div className="w-full flex flex-col items-center" data-testid="join-waiting-view">
            <div
              aria-hidden="true"
              className="w-11 h-11 rounded-xl flex items-center justify-center mb-4 border"
              style={{
                background: 'var(--accent-soft)',
                borderColor: 'var(--border)',
                color: 'var(--accent)',
              }}
            >
              <Loader2 className="w-5 h-5 motion-safe:animate-spin" />
            </div>

            <h1 className="font-display text-xl font-bold tracking-tight mb-2">
              {t('joinRoom.waitingTitle')}
            </h1>
            <p
              className="text-[13.5px] leading-relaxed mb-5 max-w-[320px]"
              style={{ color: 'var(--text-secondary)' }}
            >
              {t('joinRoom.waitingSubtitle', { deviceName })}
            </p>

            <div
              className="w-full rounded-xl px-4 py-3 flex items-center justify-between gap-3 mb-4 border"
              style={{ background: 'var(--surface-alt)', borderColor: 'var(--border)' }}
              data-testid="join-device-row"
            >
              <span className="text-xs shrink-0" style={{ color: 'var(--text-secondary)' }}>
                {t('joinRoom.yourDevice')}
              </span>
              <span
                className="text-xs font-medium truncate"
                style={{ color: 'var(--text-primary)' }}
              >
                {deviceName}
              </span>
            </div>

            <div className="min-h-[20px] mb-5">
              <LiveStatusRegion
                id="join-status"
                data-testid="join-status"
                politeness="polite"
                active={Boolean(statusMessage)}
                lang={getFallbackLang(locale, statusIsFallback)}
                className="text-[13px] leading-snug font-medium"
                style={{ color: 'var(--status-success-text)' }}
              >
                {statusMessage}
              </LiveStatusRegion>
            </div>

            <button
              type="button"
              data-testid="join-cancel"
              onClick={resetToCodeEntry}
              className="ab-btn ab-btn-ghost w-full h-11 rounded-xl text-sm font-semibold"
            >
              {t('joinRoom.cancelWaiting')}
            </button>
          </div>
        )}

        {(view === 'denied' || view === 'expired') && (
          <div
            className="w-full flex flex-col items-center"
            data-testid="join-recovery-view"
            data-reason={view}
          >
            <div
              aria-hidden="true"
              className={
                view === 'denied'
                  ? 'w-11 h-11 rounded-xl bg-red-500/10 border border-red-500/20 flex items-center justify-center mb-4'
                  : 'w-11 h-11 rounded-xl bg-amber-500/10 border border-amber-500/20 flex items-center justify-center mb-4'
              }
              style={{
                color: view === 'denied' ? 'var(--danger)' : 'var(--status-warning-text)',
              }}
            >
              {view === 'denied' ? (
                <ShieldAlert className="w-5 h-5" />
              ) : (
                <Clock className="w-5 h-5" />
              )}
            </div>

            <h1 className="font-display text-xl font-bold tracking-tight mb-2">
              {view === 'denied' ? t('joinRoom.deniedTitle') : t('joinRoom.expiredTitle')}
            </h1>
            <p
              className="text-[13.5px] leading-relaxed mb-6 max-w-[320px]"
              style={{ color: 'var(--text-secondary)' }}
            >
              {view === 'denied'
                ? t('joinRoom.deniedSubtitle', { deviceName })
                : t('joinRoom.expiredSubtitle', { deviceName })}
            </p>

            <div
              className="w-full rounded-xl px-4 py-3 flex items-center justify-between gap-3 mb-6 border"
              style={{ background: 'var(--surface-alt)', borderColor: 'var(--border)' }}
              data-testid="join-device-row"
            >
              <span className="text-xs shrink-0" style={{ color: 'var(--text-secondary)' }}>
                {t('joinRoom.yourDevice')}
              </span>
              <span
                className="text-xs font-medium truncate"
                style={{ color: 'var(--text-primary)' }}
              >
                {deviceName}
              </span>
            </div>

            <button
              ref={retryButtonRef}
              type="button"
              data-testid="join-retry"
              onClick={resetToCodeEntry}
              className="ab-btn ab-btn-primary w-full h-11 rounded-xl text-sm font-semibold"
            >
              {t('joinRoom.enterNewCode')}
            </button>

            <LiveStatusRegion
              id="join-status"
              data-testid="join-status"
              politeness="assertive"
              active={Boolean(statusMessage)}
              lang={getFallbackLang(locale, statusIsFallback)}
              className="sr-only"
            >
              {statusMessage}
            </LiveStatusRegion>
          </div>
        )}

        <div className="mt-5">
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
