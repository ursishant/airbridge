import React, { useState, useEffect, useCallback, useId, useRef } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { X, RefreshCw, Check, Copy, Lock, Loader2, AlertTriangle, Link2 } from 'lucide-react';
import type { ServerInfo } from '../hooks/useWebSocket';
import { AccessibleModal } from './AccessibleModal';
import { copyToClipboard } from '../utils/clipboard';
import { getAuthHeaders } from '../utils/device';
import { serverOrigin, serverUrl } from '../utils/serverUrl';
import { formatByteCount } from '../utils/formatDuration';

export interface ShareLinkTarget {
  relPath: string;
  name: string;
  size: number;
  isDirectory?: boolean;
  fileCount?: number;
}

type ExpiryOption = '15m' | '1h' | '24h';

interface ShareLinkDraft {
  expiresIn: ExpiryOption;
  requirePin: boolean;
  singleUse: boolean;
}

type FailedAction =
  | { type: 'load' }
  | { type: 'create'; opts: ShareLinkDraft }
  | { type: 'update'; opts: ShareLinkDraft }
  | { type: 'revoke' };

interface ShareLinkRecord {
  id: string;
  token: string;
  sharePath: string;
  path: string;
  name: string;
  isDirectory: boolean;
  size: number;
  fileCount: number | null;
  createdAt: number;
  expiresAt: number;
  expiresIn: string;
  requirePin: boolean;
  pin: string | null;
  singleUse: boolean;
  downloadCount: number;
  revoked: boolean;
}

interface ShareLinkModalProps {
  target: ShareLinkTarget | null;
  onClose: () => void;
  serverInfo?: ServerInfo | null;
  showToast?: (msg: string) => void;
}

const EXPIRY_OPTIONS: Array<{ key: ExpiryOption; label: string }> = [
  { key: '15m', label: '15m' },
  { key: '1h', label: '1h' },
  { key: '24h', label: '24h' },
];

function normalizeExpiry(value: string): ExpiryOption {
  return value === '15m' || value === '24h' ? value : '1h';
}

export const ShareLinkModal: React.FC<ShareLinkModalProps> = ({
  target,
  onClose,
  serverInfo,
  showToast,
}) => {
  const titleId = useId();
  const [link, setLink] = useState<ShareLinkRecord | null>(null);
  const [expiresIn, setExpiresIn] = useState<ExpiryOption>('1h');
  const [requirePin, setRequirePin] = useState(false);
  const [singleUse, setSingleUse] = useState(false);
  const [regeneratePinRequested, setRegeneratePinRequested] = useState(false);
  const [protocol, setProtocol] = useState<'http' | 'https'>('http');
  const [isLoading, setIsLoading] = useState(false);
  const [isUpdating, setIsUpdating] = useState(false);
  const [isRevoking, setIsRevoking] = useState(false);
  const [error, setError] = useState('');
  const [lastFailedAction, setLastFailedAction] = useState<FailedAction | null>(null);
  const [loadNonce, setLoadNonce] = useState(0);
  const [copied, setCopied] = useState(false);
  const activeLinkIdRef = useRef<string | null>(null);

  const hasHttps = Boolean(serverInfo?.httpsPort);
  const useHttps = hasHttps && protocol === 'https';

  const baseOrigin = serverInfo
    ? useHttps
      ? `https://${serverInfo.primaryIp}:${serverInfo.httpsPort}`
      : `http://${serverInfo.primaryIp}:${serverInfo.port}`
    : typeof window !== 'undefined'
      ? serverOrigin()
      : '';

  const shareUrl = link ? `${baseOrigin}${link.sharePath}` : '';

  const committedExpiresIn: ExpiryOption = link ? normalizeExpiry(link.expiresIn) : '1h';
  const committedRequirePin = link ? Boolean(link.requirePin) : false;
  const committedSingleUse = link ? Boolean(link.singleUse) : false;

  const hasPendingChanges = Boolean(
    link &&
      (expiresIn !== committedExpiresIn ||
        requirePin !== committedRequirePin ||
        singleUse !== committedSingleUse ||
        regeneratePinRequested)
  );

  const syncDraftToLink = useCallback((record: ShareLinkRecord | null) => {
    if (record) {
      setExpiresIn(normalizeExpiry(record.expiresIn));
      setRequirePin(Boolean(record.requirePin));
      setSingleUse(Boolean(record.singleUse));
    } else {
      setExpiresIn('1h');
      setRequirePin(false);
      setSingleUse(false);
    }
    setRegeneratePinRequested(false);
  }, []);

  const createLink = useCallback(
    async (
      relPath: string,
      opts: ShareLinkDraft,
      previousLinkId?: string | null
    ) => {
      setError('');
      setLastFailedAction(null);
      const res = await fetch(serverUrl('/api/share-links'), {
        method: 'POST',
        headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          path: relPath,
          expiresIn: opts.expiresIn,
          requirePin: opts.requirePin,
          singleUse: opts.singleUse,
        }),
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || 'Could not create share link');
      }
      const created = (await res.json()) as ShareLinkRecord;
      if (previousLinkId && previousLinkId !== created.id) {
        void fetch(serverUrl(`/api/share-links/${encodeURIComponent(previousLinkId)}`), {
          method: 'DELETE',
          headers: getAuthHeaders(),
        }).catch(() => {});
      }
      return created;
    },
    []
  );

  const targetRelPath = target?.relPath ?? null;
  const [prevTargetRelPath, setPrevTargetRelPath] = useState<string | null>(targetRelPath);
  if (targetRelPath !== prevTargetRelPath) {
    setPrevTargetRelPath(targetRelPath);
    setLink(null);
    setExpiresIn('1h');
    setRequirePin(false);
    setSingleUse(false);
    setRegeneratePinRequested(false);
    setError('');
    setLastFailedAction(null);
    setCopied(false);
    setIsUpdating(false);
    setIsRevoking(false);
    setIsLoading(Boolean(targetRelPath));
  }

  useEffect(() => {
    if (!target) {
      activeLinkIdRef.current = null;
      return;
    }

    let cancelled = false;

    (async () => {
      try {
        const listRes = await fetch(
          serverUrl(`/api/share-links?path=${encodeURIComponent(target.relPath)}`),
          { headers: getAuthHeaders({ Accept: 'application/json' }) }
        );
        if (!listRes.ok) {
          const errData = await listRes.json().catch(() => ({}));
          throw new Error(errData.error || 'Could not load existing share links');
        }
        const data = (await listRes.json()) as { links?: ShareLinkRecord[] };
        const existing = Array.isArray(data.links) && data.links.length > 0 ? data.links[0] : null;
        if (!cancelled) {
          setLink(existing);
          activeLinkIdRef.current = existing ? existing.id : null;
          syncDraftToLink(existing);
          setError('');
          setLastFailedAction(null);
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Failed to load share link');
          setLastFailedAction({ type: 'load' });
        }
      } finally {
        if (!cancelled) {
          setIsLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [target, loadNonce, syncDraftToLink]);

  const handleCreateLink = async (optsOverride?: ShareLinkDraft) => {
    if (!target) return;
    const opts = optsOverride ?? { expiresIn, requirePin, singleUse };
    setIsUpdating(true);
    setError('');
    setLastFailedAction(null);
    try {
      const created = await createLink(target.relPath, opts);
      setLink(created);
      activeLinkIdRef.current = created.id;
      syncDraftToLink(created);
      showToast?.('Share link created');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create share link');
      setLastFailedAction({ type: 'create', opts });
    } finally {
      setIsUpdating(false);
    }
  };

  const handleApplyChanges = async (optsOverride?: ShareLinkDraft) => {
    if (!target || !link) return;
    const opts = optsOverride ?? { expiresIn, requirePin, singleUse };
    setIsUpdating(true);
    setError('');
    setLastFailedAction(null);
    try {
      const created = await createLink(target.relPath, opts, activeLinkIdRef.current);
      setLink(created);
      activeLinkIdRef.current = created.id;
      syncDraftToLink(created);
      setCopied(false);
      showToast?.('Share link replaced');
    } catch (err) {
      // Revert draft controls to stay aligned with the active server record
      syncDraftToLink(link);
      setError(err instanceof Error ? err.message : 'Failed to update share link');
      setLastFailedAction({ type: 'update', opts });
    } finally {
      setIsUpdating(false);
    }
  };

  const handleCancelChanges = () => {
    syncDraftToLink(link);
    setError('');
    setLastFailedAction(null);
  };

  const handleRetry = () => {
    if (!lastFailedAction) {
      if (link) {
        void handleApplyChanges();
      } else {
        void handleCreateLink();
      }
      return;
    }

    switch (lastFailedAction.type) {
      case 'load':
        setIsLoading(true);
        setError('');
        setLastFailedAction(null);
        setLoadNonce((n) => n + 1);
        break;
      case 'create':
        void handleCreateLink(lastFailedAction.opts);
        break;
      case 'update':
        void handleApplyChanges(lastFailedAction.opts);
        break;
      case 'revoke':
        void handleRevoke();
        break;
    }
  };

  const handleExpirySelect = (nextExpiry: ExpiryOption) => {
    setExpiresIn(nextExpiry);
    if (error) {
      setError('');
      setLastFailedAction(null);
    }
  };

  const handleTogglePin = () => {
    const nextPin = !requirePin;
    setRequirePin(nextPin);
    if (!nextPin) {
      setRegeneratePinRequested(false);
    }
    if (error) {
      setError('');
      setLastFailedAction(null);
    }
  };

  const handleRequestPinRegenerate = () => {
    setRequirePin(true);
    setRegeneratePinRequested(true);
    if (error) {
      setError('');
      setLastFailedAction(null);
    }
  };

  const handleToggleSingleUse = () => {
    setSingleUse((prev) => !prev);
    if (error) {
      setError('');
      setLastFailedAction(null);
    }
  };

  const handleCopy = async () => {
    if (!shareUrl) return;
    const ok = await copyToClipboard(shareUrl);
    if (ok) {
      setCopied(true);
      showToast?.('Share link copied');
      setTimeout(() => setCopied(false), 2000);
    }
  };

  const handleRevoke = async () => {
    if (!link) {
      onClose();
      return;
    }
    setIsRevoking(true);
    setError('');
    setLastFailedAction(null);
    try {
      const res = await fetch(serverUrl(`/api/share-links/${encodeURIComponent(link.id)}`), {
        method: 'DELETE',
        headers: getAuthHeaders(),
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || 'Could not revoke share link');
      }
      activeLinkIdRef.current = null;
      setLink(null);
      syncDraftToLink(null);
      showToast?.('Share link revoked');
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not revoke share link');
      setLastFailedAction({ type: 'revoke' });
    } finally {
      setIsRevoking(false);
    }
  };

  const qrLabel = shareUrl
    ? `QR code to download ${target?.name || 'shared item'} at ${shareUrl}`
    : 'Share link QR code';

  const showLoadErrorOnly = Boolean(!link && lastFailedAction?.type === 'load');

  return (
    <AccessibleModal
      isOpen={Boolean(target)}
      onClose={onClose}
      role="dialog"
      ariaLabelledBy={titleId}
      wrapperClassName="fixed inset-0 z-50 flex items-center justify-center p-4 overflow-x-hidden overflow-y-auto"
      className="max-w-[440px] overflow-hidden p-0"
      panelInitial={{ opacity: 0, scale: 0.96, y: 8 }}
      panelAnimate={{ opacity: 1, scale: 1, y: 0 }}
      panelExit={{ opacity: 0, scale: 0.97, y: 6 }}
    >
      {/* Modal Header */}
      <div
        className="px-6 pt-5 pb-4 flex items-start justify-between gap-4"
        style={{ borderBottom: '1px solid var(--border)' }}
      >
        <div className="min-w-0">
          <h3
            id={titleId}
            className="font-display text-base font-semibold tracking-tight"
            style={{ color: 'var(--text-primary)' }}
          >
            Share via Link
          </h3>
          {target && (
            <p className="text-xs mt-0.5 truncate" style={{ color: 'var(--text-secondary)' }}>
              {target.name} · {formatByteCount(target.size)} · Guest sees only this{' '}
              {target.isDirectory ? 'folder' : 'file'}
            </p>
          )}
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close modal"
          className="apple-press w-7 h-7 rounded-lg bg-black/[0.05] dark:bg-white/[0.05] hover:bg-black/[0.1] dark:hover:bg-white/[0.1] flex items-center justify-center shrink-0 transition-colors"
          style={{ color: 'var(--text-secondary)' }}
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* Modal Body */}
      <div className="px-6 py-5 flex flex-col items-center gap-5">
        {isLoading ? (
          <div className="w-full py-10 flex flex-col items-center justify-center gap-3 text-center">
            <Loader2 className="w-7 h-7 animate-spin" style={{ color: 'var(--text-tertiary)' }} />
            <p className="text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>
              Checking share link status…
            </p>
          </div>
        ) : (
          <>
            {link && (
              <>
                {hasHttps && (
                  <div
                    className="inline-flex items-center p-0.5 rounded-lg"
                    style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
                    role="group"
                    aria-label="Share link protocol"
                  >
                    <button
                      type="button"
                      onClick={() => setProtocol('http')}
                      aria-pressed={!useHttps}
                      className={`px-3 py-1 rounded-md text-[11px] font-semibold transition-colors ${
                        !useHttps
                          ? 'bg-[#111827] dark:bg-white text-white dark:text-black shadow-sm'
                          : 'text-ab-textSecondary hover:text-[#0F172A] dark:hover:text-zinc-200'
                      }`}
                    >
                      HTTP
                    </button>
                    <button
                      type="button"
                      onClick={() => setProtocol('https')}
                      aria-pressed={useHttps}
                      className={`inline-flex items-center gap-1 px-3 py-1 rounded-md text-[11px] font-semibold transition-colors ${
                        useHttps
                          ? 'bg-[#111827] dark:bg-white text-white dark:text-black shadow-sm'
                          : 'text-ab-textSecondary hover:text-[#0F172A] dark:hover:text-zinc-200'
                      }`}
                    >
                      <Lock className="w-3 h-3" />
                      <span>HTTPS</span>
                    </button>
                  </div>
                )}

                {/* Center QR Code Container */}
                <div className="p-3.5 bg-white rounded-2xl shadow-md border border-black/[0.06] flex items-center justify-center min-w-[176px] min-h-[176px]">
                  <QRCodeSVG
                    value={shareUrl}
                    size={148}
                    level="M"
                    includeMargin={false}
                    title={qrLabel}
                    aria-label={qrLabel}
                  />
                </div>

                {/* Recessed Link Box */}
                <div
                  className="w-full flex items-center gap-2 p-1.5 rounded-xl"
                  style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
                >
                  <input
                    type="text"
                    readOnly
                    value={shareUrl}
                    aria-label="Share URL"
                    onFocus={(e) => e.currentTarget.select()}
                    className="w-full bg-transparent border-0 px-2.5 py-1 text-xs font-mono focus:ring-0 focus:outline-none truncate"
                    style={{ color: 'var(--text-primary)' }}
                  />
                  <button
                    type="button"
                    onClick={() => void handleCopy()}
                    disabled={!shareUrl}
                    className="ab-btn ab-btn-primary h-8 px-3.5 rounded-lg text-xs shrink-0"
                  >
                    {copied ? (
                      <>
                        <Check className="w-3.5 h-3.5" />
                        <span>Copied</span>
                      </>
                    ) : (
                      <>
                        <Copy className="w-3.5 h-3.5" />
                        <span>Copy</span>
                      </>
                    )}
                  </button>
                </div>
              </>
            )}

            {!link && !showLoadErrorOnly && (
              <div
                className="w-full px-4 py-3.5 rounded-xl flex items-start gap-3"
                style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
              >
                <div
                  className="w-9 h-9 rounded-lg flex items-center justify-center shrink-0"
                  style={{ background: 'var(--surface)', border: '1px solid var(--border)' }}
                >
                  <Link2 className="w-4 h-4" style={{ color: 'var(--accent)' }} />
                </div>
                <div className="min-w-0">
                  <p className="text-xs font-semibold" style={{ color: 'var(--text-primary)' }}>
                    Configure link before sharing
                  </p>
                  <p className="text-xs mt-0.5 leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                    Choose expiry, PIN protection, and download limits below. No live link is created until you click Create Share Link.
                  </p>
                </div>
              </div>
            )}

            {error && (
              <div
                role="alert"
                className="w-full px-3 py-2.5 rounded-lg text-xs bg-rose-500/10 border border-rose-500/25 flex items-center justify-between gap-3"
              >
                <span className="font-medium" style={{ color: 'var(--status-danger-text)' }}>
                  {error}
                </span>
                <button
                  type="button"
                  disabled={isLoading || isUpdating || isRevoking}
                  onClick={handleRetry}
                  className="apple-press shrink-0 px-2.5 py-1 rounded-md text-xs font-semibold transition-colors disabled:opacity-50"
                  style={{
                    background: 'var(--surface)',
                    border: '1px solid var(--border)',
                    color: 'var(--text-primary)',
                  }}
                >
                  Retry
                </button>
              </div>
            )}

            {!showLoadErrorOnly && (
              <>
                {/* Settings Stack */}
                <div
                  className="w-full divide-y"
                  style={{
                    borderTop: '1px solid var(--border)',
                    borderBottom: '1px solid var(--border)',
                    borderColor: 'var(--border)',
                  }}
                >
                  {/* Setting 1: Expires in */}
                  <div className="py-3 flex items-center justify-between gap-3">
                    <span className="text-xs font-medium" style={{ color: 'var(--text-primary)' }}>
                      Expires in
                    </span>
                    <div
                      className="inline-flex items-center p-0.5 rounded-lg"
                      style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
                      role="group"
                      aria-label="Link expiration duration"
                    >
                      {EXPIRY_OPTIONS.map((opt) => {
                        const active = expiresIn === opt.key;
                        return (
                          <button
                            key={opt.key}
                            type="button"
                            disabled={isUpdating || isRevoking}
                            aria-pressed={active}
                            onClick={() => handleExpirySelect(opt.key)}
                            className={`px-2.5 py-1 rounded-md text-[11px] transition-colors ${
                              active
                                ? 'font-semibold bg-[#111827] dark:bg-white text-white dark:text-black shadow-sm'
                                : 'font-medium text-ab-textSecondary hover:text-[#0F172A] dark:hover:text-zinc-200'
                            }`}
                          >
                            {opt.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {/* Setting 2: Require 4-digit PIN */}
                  <div
                    className="py-3 flex items-center justify-between gap-3"
                    style={{ borderColor: 'var(--border)' }}
                  >
                    <div className="flex flex-wrap items-center gap-2 min-w-0">
                      <span className="text-xs font-medium" style={{ color: 'var(--text-primary)' }}>
                        Require 4-digit PIN
                      </span>
                      {requirePin && link?.pin && (
                        <div
                          className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full"
                          style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
                        >
                          <span
                            className="text-[11px] font-mono tabular-nums tracking-wider font-semibold"
                            style={{ color: 'var(--text-primary)' }}
                          >
                            {regeneratePinRequested ? 'New PIN on apply' : `PIN: ${link.pin}`}
                          </span>
                          <button
                            type="button"
                            disabled={isUpdating || isRevoking}
                            onClick={handleRequestPinRegenerate}
                            className="text-ab-textSecondary hover:text-ab-textPrimary transition-colors disabled:opacity-50"
                            title="Regenerate PIN"
                            aria-label="Regenerate PIN"
                          >
                            <RefreshCw className={`w-3 h-3 ${isUpdating ? 'animate-spin' : ''}`} />
                          </button>
                        </div>
                      )}
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={requirePin}
                      aria-label="Require 4-digit PIN"
                      disabled={isUpdating || isRevoking}
                      onClick={handleTogglePin}
                      className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out disabled:opacity-50 ${
                        requirePin ? 'bg-emerald-500' : 'bg-zinc-300 dark:bg-zinc-700'
                      }`}
                    >
                      <span
                        className={`pointer-events-none inline-block h-4 w-4 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out ${
                          requirePin ? 'translate-x-4' : 'translate-x-0'
                        }`}
                      />
                    </button>
                  </div>

                  {/* Setting 3: Single-use download */}
                  <div
                    className="py-3 flex items-center justify-between gap-3"
                    style={{ borderColor: 'var(--border)' }}
                  >
                    <span className="text-xs font-medium" style={{ color: 'var(--text-primary)' }}>
                      Single-use download
                    </span>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={singleUse}
                      aria-label="Single-use download"
                      disabled={isUpdating || isRevoking}
                      onClick={handleToggleSingleUse}
                      className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out disabled:opacity-50 ${
                        singleUse ? 'bg-emerald-500' : 'bg-zinc-300 dark:bg-zinc-700'
                      }`}
                    >
                      <span
                        className={`pointer-events-none inline-block h-4 w-4 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out ${
                          singleUse ? 'translate-x-4' : 'translate-x-0'
                        }`}
                      />
                    </button>
                  </div>
                </div>

                {/* Inline Warning Banner for Pending Changes on Active Link */}
                {hasPendingChanges && (
                  <div
                    role="status"
                    className="w-full p-3.5 rounded-xl bg-rose-500/10 border border-rose-500/25 flex flex-col gap-3"
                  >
                    <div className="flex items-start gap-2.5">
                      <AlertTriangle
                        className="w-4 h-4 mt-0.5 shrink-0"
                        style={{ color: 'var(--status-danger-text)' }}
                        aria-hidden="true"
                      />
                      <p className="text-xs leading-relaxed" style={{ color: 'var(--text-primary)' }}>
                        Changing settings will create a new URL and revoke the current link.
                      </p>
                    </div>
                    <div className="flex items-center justify-end gap-2">
                      <button
                        type="button"
                        disabled={isUpdating}
                        onClick={handleCancelChanges}
                        className="apple-press px-3 py-1.5 rounded-lg text-xs font-medium transition-colors disabled:opacity-50"
                        style={{
                          background: 'var(--surface)',
                          border: '1px solid var(--border)',
                          color: 'var(--text-primary)',
                        }}
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        disabled={isUpdating}
                        onClick={() => void handleApplyChanges()}
                        className="ab-btn ab-btn-accent h-8 px-3.5 rounded-lg text-xs"
                      >
                        {isUpdating ? (
                          <>
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            <span>Replacing…</span>
                          </>
                        ) : (
                          <span>Apply and Replace Link</span>
                        )}
                      </button>
                    </div>
                  </div>
                )}

                {/* Setup CTA when no active link exists */}
                {!link && (
                  <button
                    type="button"
                    disabled={isUpdating}
                    onClick={() => void handleCreateLink()}
                    className="ab-btn ab-btn-primary w-full h-10 text-sm"
                  >
                    {isUpdating ? (
                      <>
                        <Loader2 className="w-4 h-4 animate-spin" />
                        <span>Creating Share Link…</span>
                      </>
                    ) : (
                      <>
                        <Link2 className="w-4 h-4" />
                        <span>Create Share Link</span>
                      </>
                    )}
                  </button>
                )}
              </>
            )}
          </>
        )}
      </div>

      {/* Modal Footer */}
      <div
        className="px-6 py-4 flex items-center justify-between gap-3"
        style={{ background: 'var(--surface-alt)', borderTop: '1px solid var(--border)' }}
      >
        {link ? (
          <button
            type="button"
            disabled={isLoading || isUpdating || isRevoking}
            onClick={() => void handleRevoke()}
            className="apple-press px-3.5 py-1.5 rounded-lg border border-rose-500/30 bg-rose-500/10 text-ab-statusDanger hover:bg-rose-500/20 text-xs font-medium transition-colors disabled:opacity-40"
          >
            {isRevoking ? 'Revoking…' : 'Revoke Link'}
          </button>
        ) : (
          <span />
        )}
        <button
          type="button"
          onClick={onClose}
          className="apple-press px-4 py-1.5 rounded-lg bg-black/[0.06] dark:bg-[#232328] hover:bg-black/[0.1] dark:hover:bg-[#2c2c32] text-xs font-medium transition-colors"
          style={{ color: 'var(--text-primary)' }}
        >
          Done
        </button>
      </div>
    </AccessibleModal>
  );
};
