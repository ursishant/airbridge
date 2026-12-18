import React, { useState, useEffect } from 'react';
import {
  Download,
  Lock,
  Clock,
  ShieldAlert,
  Loader2,
  CheckCircle2,
  FolderArchive,
  FileText,
  Sparkles,
  RefreshCw,
} from 'lucide-react';
import { useTheme } from '../hooks/useTheme';
import { AirBridgeEmblem } from './AirBridgeLogo';
import { serverUrl } from '../utils/serverUrl';
import { formatByteCount } from '../utils/formatDuration';

interface ShareMeta {
  name: string;
  isDirectory: boolean;
  size: number;
  fileCount: number | null;
  expiresAt: number;
  requirePin: boolean;
  singleUse: boolean;
  downloadCount: number;
  verified: boolean;
}

type ShareErrorStatus = 'not_found' | 'revoked' | 'expired' | 'exhausted' | 'unavailable' | 'error';

interface ShareDownloadPageProps {
  token: string;
}

function formatExpiryRemaining(expiresAt: number, now: number): string {
  const diffMs = expiresAt - now;
  if (diffMs <= 0) return 'Expired';
  const totalMinutes = Math.ceil(diffMs / 60000);
  if (totalMinutes < 60) {
    return `Expires in ${totalMinutes}m`;
  }
  const hours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  return mins > 0 ? `Expires in ${hours}h ${mins}m` : `Expires in ${hours}h`;
}

function getFileExtensionLabel(name: string, isDirectory: boolean): string {
  if (isDirectory) return 'FOLDER ZIP';
  const dot = name.lastIndexOf('.');
  if (dot > 0 && dot < name.length - 1) {
    return name.slice(dot + 1).toUpperCase().slice(0, 8);
  }
  return 'FILE';
}

function stripTrailingPeriods(message: string): string {
  return message.trim().replace(/\.+$/, '');
}

export const ShareDownloadPage: React.FC<ShareDownloadPageProps> = ({ token }) => {
  // Initialize theme class on documentElement without mounting any room hooks or WebSockets
  useTheme();

  const [meta, setMeta] = useState<ShareMeta | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorState, setErrorState] = useState<{ status: ShareErrorStatus; message: string } | null>(null);
  const [retryCount, setRetryCount] = useState(0);
  const [now, setNow] = useState(() => Date.now());

  const [pinInput, setPinInput] = useState('');
  const [verifyingPin, setVerifyingPin] = useState(false);
  const [pinError, setPinError] = useState('');
  const [accessToken, setAccessToken] = useState('');
  const [verified, setVerified] = useState(false);
  const [checkingDownload, setCheckingDownload] = useState(false);
  const [downloadStarted, setDownloadStarted] = useState(false);

  const [prevToken, setPrevToken] = useState(token);
  if (token !== prevToken) {
    setPrevToken(token);
    setMeta(null);
    setLoading(true);
    setErrorState(null);
    setPinInput('');
    setPinError('');
    setAccessToken('');
    setVerified(false);
    setCheckingDownload(false);
    setDownloadStarted(false);
  }

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    fetch(serverUrl(`/api/share/${encodeURIComponent(token)}/meta`), {
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    })
      .then(async (res) => {
        if (!res.ok) {
          const errBody = await res.json().catch(() => ({}));
          const status = (errBody.status as ShareErrorStatus) || (res.status === 404 ? 'not_found' : 'expired');
          if (!cancelled) {
            setMeta(null);
            setErrorState({
              status,
              message: errBody.error || (res.status === 404 ? 'Share link not found' : 'This share link is no longer active'),
            });
          }
          return;
        }
        const data = (await res.json()) as ShareMeta;
        if (!cancelled) {
          setMeta(data);
          setNow(Date.now());
          setVerified(Boolean(data.verified || !data.requirePin));
          setErrorState(null);
        }
      })
      .catch((err) => {
        if (cancelled || err?.name === 'AbortError') return;
        setErrorState({
          status: 'error',
          message: 'Could not reach the AirBridge host on this network',
        });
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [token, retryCount]);

  useEffect(() => {
    if (!meta) return;
    const intervalId = window.setInterval(() => {
      setNow(Date.now());
    }, 30_000);
    return () => {
      window.clearInterval(intervalId);
    };
  }, [meta]);

  const handleRetryLoad = () => {
    setLoading(true);
    setErrorState(null);
    setRetryCount((c) => c + 1);
  };

  const handleVerifyPin = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = pinInput.trim();
    if (!cleaned) {
      setPinError('Enter the 4-digit PIN');
      return;
    }

    setVerifyingPin(true);
    setPinError('');
    try {
      const res = await fetch(serverUrl(`/api/share/${encodeURIComponent(token)}/verify`), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: cleaned }),
      });
      const data = await res.json().catch(() => ({}));

      if (res.status === 410 || res.status === 404) {
        setMeta(null);
        setErrorState({
          status: (data.status as ShareErrorStatus) || 'expired',
          message: data.error || 'This share link is no longer active',
        });
        return;
      }

      if (!res.ok || !data.verified) {
        if (res.status === 429) {
          setPinError(data.error || 'Too many failed PIN attempts. Please try again later.');
        } else if (typeof data.remainingAttempts === 'number') {
          setPinError(
            `${data.error || 'Incorrect PIN'} (${data.remainingAttempts} ${
              data.remainingAttempts === 1 ? 'attempt' : 'attempts'
            } remaining)`
          );
        } else {
          setPinError(data.error || 'Incorrect PIN');
        }
        return;
      }

      if (typeof data.accessToken === 'string') {
        setAccessToken(data.accessToken);
      }
      setVerified(true);
    } catch {
      setPinError('Could not verify PIN. Check your connection.');
    } finally {
      setVerifyingPin(false);
    }
  };

  const buildDownloadUrl = () => {
    const base = serverUrl(`/api/share/${encodeURIComponent(token)}/download`);
    if (accessToken) {
      return `${base}?access=${encodeURIComponent(accessToken)}`;
    }
    return base;
  };

  const handleDownload = async () => {
    if (!meta || checkingDownload || (meta.singleUse && downloadStarted)) return;

    setCheckingDownload(true);
    try {
      const metaBase = serverUrl(`/api/share/${encodeURIComponent(token)}/meta`);
      const metaUrl = accessToken
        ? `${metaBase}?access=${encodeURIComponent(accessToken)}`
        : metaBase;
      const headers: Record<string, string> = { Accept: 'application/json' };
      if (accessToken) {
        headers['x-airbridge-share-access'] = accessToken;
      }

      const res = await fetch(metaUrl, { headers });
      if (!res.ok) {
        const errBody = await res.json().catch(() => ({}));
        if (res.status === 401) {
          setVerified(false);
          setAccessToken('');
          setPinError(errBody.error || 'Please enter the 4-digit PIN to unlock this download.');
          return;
        }
        const status =
          (errBody.status as ShareErrorStatus) || (res.status === 404 ? 'not_found' : 'expired');
        setMeta(null);
        setErrorState({
          status,
          message:
            errBody.error ||
            (res.status === 404 ? 'Share link not found' : 'This share link is no longer active'),
        });
        return;
      }

      const freshMeta = (await res.json()) as ShareMeta;
      setMeta(freshMeta);
      setNow(Date.now());

      if (freshMeta.requirePin && !freshMeta.verified) {
        setVerified(false);
        setAccessToken('');
        setPinError('PIN session expired. Enter the 4-digit PIN to unlock this download.');
        return;
      }

      setDownloadStarted(true);
      const linkEl = document.createElement('a');
      linkEl.href = buildDownloadUrl();
      linkEl.download = freshMeta.isDirectory ? `${freshMeta.name}.zip` : freshMeta.name;
      document.body.appendChild(linkEl);
      linkEl.click();
      linkEl.remove();
    } catch {
      setErrorState({
        status: 'error',
        message: 'Could not reach the AirBridge host on this network',
      });
    } finally {
      setCheckingDownload(false);
    }
  };

  const getErrorHeading = (status: ShareErrorStatus) => {
    switch (status) {
      case 'revoked':
        return 'Share link revoked';
      case 'expired':
        return 'Share link expired';
      case 'exhausted':
        return 'Download limit reached';
      case 'unavailable':
        return 'Item no longer available';
      case 'not_found':
        return 'Share link not found';
      default:
        return 'Unable to load share link';
    }
  };

  const isSingleUseConsumed = Boolean(meta?.singleUse && downloadStarted);

  return (
    <div
      className="min-h-screen flex flex-col items-center justify-center p-4 sm:p-6"
      style={{ background: 'var(--surface)', color: 'var(--text-primary)' }}
    >
      {/* Minimal non-interactive brand header (intentionally never links to room dashboard) */}
      <div className="mb-6 flex items-center gap-2.5 select-none">
        <div className="w-8 h-8 rounded-full bg-[#111827] dark:bg-white text-white dark:text-[#111113] flex items-center justify-center shadow-sm">
          <AirBridgeEmblem className="w-4 h-4" />
        </div>
        <span className="font-display text-sm font-semibold tracking-tight">AirBridge</span>
        <span
          className="px-2 py-0.5 rounded-full text-[11px] font-medium"
          style={{
            background: 'var(--surface-alt)',
            border: '1px solid var(--border)',
            color: 'var(--text-secondary)',
          }}
        >
          Shared Link
        </span>
      </div>

      {/* Main Centered Card */}
      <main
        className="w-full max-w-[440px] rounded-2xl overflow-hidden shadow-xl"
        style={{
          background: 'var(--surface)',
          border: '1px solid var(--border)',
        }}
      >
        {loading ? (
          <div className="px-6 py-14 flex flex-col items-center justify-center text-center gap-3">
            <Loader2 className="w-7 h-7 animate-spin" style={{ color: 'var(--text-tertiary)' }} />
            <p className="text-sm font-medium" style={{ color: 'var(--text-secondary)' }}>
              Loading shared item…
            </p>
          </div>
        ) : errorState ? (
          <div className="px-6 py-10 flex flex-col items-center text-center gap-3">
            <div
              className="w-12 h-12 rounded-2xl bg-rose-500/10 border border-rose-500/20 flex items-center justify-center"
              style={{ color: 'var(--status-danger-text)' }}
            >
              <ShieldAlert className="w-6 h-6" />
            </div>
            <h1 className="font-display text-lg font-semibold tracking-tight">
              {getErrorHeading(errorState.status)}
            </h1>
            <p className="text-xs leading-relaxed max-w-xs" style={{ color: 'var(--text-secondary)' }}>
              {errorState.status === 'error'
                ? `${stripTrailingPeriods(errorState.message)}.`
                : `${stripTrailingPeriods(errorState.message)}. Ask the sender to generate a new share link if you still need this item.`}
            </p>
            {errorState.status === 'error' && (
              <button
                type="button"
                onClick={handleRetryLoad}
                className="ab-btn ab-btn-primary mt-2 h-9 px-4 text-xs"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>Retry</span>
              </button>
            )}
          </div>
        ) : meta ? (
          <>
            <div className="px-6 pt-6 pb-5 flex flex-col items-center text-center">
              <div
                className="w-14 h-14 rounded-2xl flex items-center justify-center mb-4"
                style={{
                  background: 'var(--surface-alt)',
                  border: '1px solid var(--border)',
                }}
              >
                {meta.isDirectory ? (
                  <FolderArchive className="w-7 h-7 text-amber-500" />
                ) : (
                  <FileText className="w-7 h-7" style={{ color: 'var(--accent)' }} />
                )}
              </div>

              <h1 className="font-display text-lg font-semibold tracking-tight break-all">
                {meta.name}
              </h1>

              <p
                className="text-xs font-mono tabular-nums mt-1.5"
                style={{ color: 'var(--text-secondary)' }}
              >
                {getFileExtensionLabel(meta.name, meta.isDirectory)} ·{' '}
                {meta.isDirectory && meta.fileCount !== null ? `${meta.fileCount} items · ` : ''}
                {formatByteCount(meta.size)}
              </p>

              {/* Status Pills */}
              <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
                <span
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-medium"
                  style={{
                    background: 'var(--surface-alt)',
                    border: '1px solid var(--border)',
                    color: 'var(--text-secondary)',
                  }}
                >
                  <Clock className="w-3 h-3" />
                  <span>{formatExpiryRemaining(meta.expiresAt, now)}</span>
                </span>

                {meta.singleUse && (
                  <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-medium ab-badge-warning">
                    <Sparkles className="w-3 h-3" />
                    <span>Single-use</span>
                  </span>
                )}
              </div>
            </div>

            <div
              className="px-6 py-5"
              style={{
                background: 'var(--surface-alt)',
                borderTop: '1px solid var(--border)',
              }}
            >
              {meta.requirePin && !verified ? (
                <form onSubmit={(e) => void handleVerifyPin(e)} className="flex flex-col gap-3">
                  <div className="flex items-center gap-2 text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>
                    <Lock className="w-3.5 h-3.5" />
                    <span>Enter the 4-digit PIN to unlock this download</span>
                  </div>

                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      inputMode="numeric"
                      pattern="[0-9]*"
                      maxLength={4}
                      autoComplete="one-time-code"
                      autoFocus
                      value={pinInput}
                      onChange={(e) => {
                        setPinInput(e.target.value.replace(/[^0-9]/g, '').slice(0, 4));
                        if (pinError) setPinError('');
                      }}
                      placeholder="••••"
                      aria-label="4-digit share PIN"
                      className="ab-input text-center font-mono text-base tracking-[0.35em] font-semibold"
                    />
                    <button
                      type="submit"
                      disabled={verifyingPin || pinInput.length < 4}
                      className="ab-btn ab-btn-primary h-10 px-5 shrink-0"
                    >
                      {verifyingPin ? <Loader2 className="w-4 h-4 animate-spin" /> : 'Unlock'}
                    </button>
                  </div>

                  {pinError && (
                    <p
                      role="alert"
                      className="text-xs font-medium"
                      style={{ color: 'var(--status-danger-text)' }}
                    >
                      {pinError}
                    </p>
                  )}
                </form>
              ) : (
                <div className="flex flex-col gap-3">
                  <button
                    type="button"
                    disabled={checkingDownload || isSingleUseConsumed}
                    onClick={() => void handleDownload()}
                    className="ab-btn ab-btn-primary w-full h-11 text-sm"
                  >
                    {checkingDownload ? (
                      <>
                        <Loader2 className="w-4 h-4 animate-spin" />
                        <span>Checking link…</span>
                      </>
                    ) : isSingleUseConsumed ? (
                      <>
                        <CheckCircle2 className="w-4 h-4" />
                        <span>Download started</span>
                      </>
                    ) : (
                      <>
                        <Download className="w-4 h-4" />
                        <span>{meta.isDirectory ? 'Download ZIP' : 'Download'}</span>
                      </>
                    )}
                  </button>

                  {downloadStarted && (
                    <div
                      className="flex items-center justify-center gap-1.5 text-xs font-medium"
                      style={{ color: 'var(--status-success-text)' }}
                    >
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      <span>
                        {meta.singleUse
                          ? 'Download started · This single-use link is now used'
                          : 'Download started'}
                      </span>
                    </div>
                  )}
                </div>
              )}
            </div>
          </>
        ) : null}
      </main>

      <p className="mt-5 text-[11px] text-center" style={{ color: 'var(--text-tertiary)' }}>
        Direct local transfer · Only this shared item is accessible
      </p>
    </div>
  );
};
