import React, { useState, useEffect, useCallback, useId, useRef } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { X, RefreshCw, Check, Copy, Lock, Loader2, Link2, AlertTriangle, RotateCcw } from 'lucide-react';
import type { ServerInfo } from '../hooks/useWebSocket';
import type { ShareLinkRecord } from '../hooks/useActiveShareLinks';
import { AccessibleModal } from './AccessibleModal';
import { copyToClipboard } from '../utils/clipboard';
import { getAuthHeaders } from '../utils/device';
import { serverOrigin, serverUrl } from '../utils/serverUrl';
import { formatByteCount } from '../utils/formatDuration';

export type { ShareLinkRecord };

export interface ShareLinkTarget {
  relPath: string;
  name: string;
  size: number;
  isDirectory?: boolean;
  fileCount?: number;
}

type ExpiryOption = '15m' | '1h' | '24h';

interface ShareLinkSettings {
  expiresIn: ExpiryOption;
  requirePin: boolean;
  singleUse: boolean;
  regeneratePin?: boolean;
}

interface ShareLinkModalProps {
  target: ShareLinkTarget | null;
  onClose: () => void;
  serverInfo?: ServerInfo | null;
  showToast?: (msg: string) => void;
  onLinksChanged?: () => void;
}

const EXPIRY_OPTIONS: Array<{ key: ExpiryOption; label: string }> = [
  { key: '15m', label: '15m' },
  { key: '1h', label: '1h' },
  { key: '24h', label: '24h' },
];

function toExpiryOption(val?: string | null): ExpiryOption {
  if (val === '15m' || val === '24h') return val;
  return '1h';
}

export const ShareLinkModal: React.FC<ShareLinkModalProps> = ({
  target,
  onClose,
  serverInfo,
  showToast,
  onLinksChanged,
}) => {
  const titleId = useId();
  const [link, setLink] = useState<ShareLinkRecord | null>(null);
  const [expiresIn, setExpiresIn] = useState<ExpiryOption>('1h');
  const [requirePin, setRequirePin] = useState(false);
  const [singleUse, setSingleUse] = useState(false);
  const [protocol, setProtocol] = useState<'http' | 'https'>('http');
  const [isLoading, setIsLoading] = useState(false);
  const [isCreating, setIsCreating] = useState(false);
  const [isUpdating, setIsUpdating] = useState(false);
  const [isRegenerating, setIsRegenerating] = useState(false);
  const [confirmingRegenerate, setConfirmingRegenerate] = useState(false);
  const [isRevoking, setIsRevoking] = useState(false);
  const [error, setError] = useState('');
  const [retryKind, setRetryKind] = useState<'load' | 'create' | 'update' | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [copied, setCopied] = useState(false);

  const lastFailedUpdateRef = useRef<ShareLinkSettings | null>(null);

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

  const createLink = useCallback(
    async (
      relPath: string,
      opts: { expiresIn: ExpiryOption; requirePin: boolean; singleUse: boolean },
      previousLinkId?: string | null
    ) => {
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
    if (!targetRelPath) {
      setLink(null);
      setExpiresIn('1h');
      setRequirePin(false);
      setSingleUse(false);
      setError('');
      setRetryKind(null);
      setCopied(false);
      setIsLoading(false);
      setConfirmingRegenerate(false);
    } else {
      setLink(null);
      setExpiresIn('1h');
      setRequirePin(false);
      setSingleUse(false);
      setIsLoading(true);
      setError('');
      setRetryKind(null);
      setCopied(false);
      setConfirmingRegenerate(false);
    }
  }

  // On mount / target change: query existing active links ONLY. Never auto-create a live link.
  useEffect(() => {
    if (!target) {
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
          throw new Error(errData.error || 'Could not check active share links');
        }
        const data = (await listRes.json()) as { links?: ShareLinkRecord[] };
        const existing = Array.isArray(data.links) && data.links.length > 0 ? data.links[0] : null;
        if (!cancelled) {
          if (existing) {
            setLink(existing);
            setExpiresIn(toExpiryOption(existing.expiresIn));
            setRequirePin(Boolean(existing.requirePin));
            setSingleUse(Boolean(existing.singleUse));
          } else {
            setLink(null);
          }
          setError('');
          setRetryKind(null);
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Failed to load share link');
          setRetryKind('load');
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
  }, [target, loadAttempt]);

  const handleCreateLink = async () => {
    if (!target) return;
    setIsCreating(true);
    setError('');
    setRetryKind(null);
    try {
      const created = await createLink(target.relPath, {
        expiresIn,
        requirePin,
        singleUse,
      });
      setLink(created);
      setExpiresIn(toExpiryOption(created.expiresIn));
      setRequirePin(Boolean(created.requirePin));
      setSingleUse(Boolean(created.singleUse));
      onLinksChanged?.();
      showToast?.('Share link created');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create share link');
      setRetryKind('create');
    } finally {
      setIsCreating(false);
    }
  };

  const applySettings = async (next: ShareLinkSettings) => {
    if (!target) return;

    // In Configure-Before-Create state, just update local preferences without minting a link.
    if (!link) {
      setExpiresIn(next.expiresIn);
      setRequirePin(next.requirePin);
      setSingleUse(next.singleUse);
      setError('');
      setRetryKind(null);
      return;
    }

    const previous = { expiresIn, requirePin, singleUse };
    setExpiresIn(next.expiresIn);
    setRequirePin(next.requirePin);
    setSingleUse(next.singleUse);
    setIsUpdating(true);
    setError('');
    setRetryKind(null);

    try {
      const res = await fetch(serverUrl(`/api/share-links/${encodeURIComponent(link.id)}`), {
        method: 'PATCH',
        headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          expiresIn: next.expiresIn,
          requirePin: next.requirePin,
          singleUse: next.singleUse,
          ...(next.regeneratePin ? { regeneratePin: true } : {}),
        }),
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || 'Failed to update share link');
      }
      const updated = (await res.json()) as ShareLinkRecord;
      setLink(updated);
      setExpiresIn(toExpiryOption(updated.expiresIn));
      setRequirePin(Boolean(updated.requirePin));
      setSingleUse(Boolean(updated.singleUse));
      lastFailedUpdateRef.current = null;
      onLinksChanged?.();
      if (next.regeneratePin) {
        showToast?.('Share PIN updated');
      }
    } catch (err) {
      // Revert optimistic toggle state on failure
      setExpiresIn(previous.expiresIn);
      setRequirePin(previous.requirePin);
      setSingleUse(previous.singleUse);
      lastFailedUpdateRef.current = next;
      setError(err instanceof Error ? err.message : 'Failed to update share link');
      setRetryKind('update');
    } finally {
      setIsUpdating(false);
    }
  };

  const handleRetry = () => {
    if (retryKind === 'load') {
      setIsLoading(true);
      setError('');
      setRetryKind(null);
      setLoadAttempt((n) => n + 1);
      return;
    }
    if (retryKind === 'create') {
      void handleCreateLink();
      return;
    }
    if (retryKind === 'update' && lastFailedUpdateRef.current) {
      void applySettings(lastFailedUpdateRef.current);
    }
  };

  const handleRegenerateLink = async () => {
    if (!target || !link) return;
    setIsRegenerating(true);
    setError('');
    setRetryKind(null);
    try {
      const created = await createLink(
        target.relPath,
        { expiresIn, requirePin, singleUse },
        link.id
      );
      setLink(created);
      setExpiresIn(toExpiryOption(created.expiresIn));
      setRequirePin(Boolean(created.requirePin));
      setSingleUse(Boolean(created.singleUse));
      setConfirmingRegenerate(false);
      setCopied(false);
      onLinksChanged?.();
      showToast?.('New share link generated');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not regenerate share link');
    } finally {
      setIsRegenerating(false);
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
    try {
      const res = await fetch(serverUrl(`/api/share-links/${encodeURIComponent(link.id)}`), {
        method: 'DELETE',
        headers: getAuthHeaders(),
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || 'Could not revoke share link');
      }
      setLink(null);
      setConfirmingRegenerate(false);
      onLinksChanged?.();
      showToast?.('Share link revoked');
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not revoke share link');
    } finally {
      setIsRevoking(false);
    }
  };

  const controlsDisabled = isLoading || isCreating || isUpdating || isRegenerating || isRevoking;
  const qrLabel = shareUrl
    ? `QR code to download ${target?.name || 'shared item'} at ${shareUrl}`
    : 'Share link QR code';

  return (
    <AccessibleModal
      isOpen={Boolean(target)}
      onClose={onClose}
      role="dialog"
      ariaLabelledBy={titleId}
      wrapperClassName="fixed inset-0 z-50 flex items-center justify-center p-4 overflow-x-hidden overflow-y-auto"
      className="max-w-[460px] overflow-hidden p-0"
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
              <span className="font-medium" style={{ color: 'var(--text-primary)' }}>
                {target.name}
              </span>{' '}
              · {formatByteCount(target.size)} · Guest sees only this{' '}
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
      <div className="px-6 py-5 flex flex-col gap-5">
        {isLoading ? (
          <div className="py-10 flex flex-col items-center justify-center gap-3 text-center">
            <Loader2 className="w-7 h-7 animate-spin" style={{ color: 'var(--text-tertiary)' }} />
            <p className="text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>
              Checking active share links…
            </p>
          </div>
        ) : link ? (
          <>
            {hasHttps && (
              <div className="flex justify-center">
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
              </div>
            )}

            {/* Center QR Code Container */}
            <div className="flex justify-center">
              <div className="p-3 bg-white rounded-xl shadow-sm border border-black/[0.08] flex items-center justify-center">
                <QRCodeSVG
                  value={shareUrl}
                  size={136}
                  level="M"
                  includeMargin={false}
                  title={qrLabel}
                  aria-label={qrLabel}
                />
              </div>
            </div>

            {/* Recessed Monospace URL Bar + Copy Button + Stable URL Notice */}
            <div>
              <div
                className="w-full flex items-center gap-2 p-1.5 pl-3 rounded-lg"
                style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
              >
                <input
                  type="text"
                  readOnly
                  value={shareUrl}
                  aria-label="Share URL"
                  onFocus={(e) => e.currentTarget.select()}
                  className="w-full bg-transparent border-0 py-1 text-xs font-mono focus:ring-0 focus:outline-none truncate"
                  style={{ color: 'var(--text-primary)' }}
                />
                <button
                  type="button"
                  onClick={() => void handleCopy()}
                  disabled={!shareUrl || controlsDisabled}
                  className="ab-btn ab-btn-accent h-8 px-3.5 rounded-lg text-xs shrink-0"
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
              <p className="text-xs mt-2" style={{ color: 'var(--text-secondary)' }}>
                Settings update this link in place without changing the URL.
              </p>
            </div>
          </>
        ) : (
          <div
            className="rounded-xl p-4 flex items-start gap-3"
            style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
          >
            <div
              className="w-9 h-9 rounded-lg flex items-center justify-center shrink-0"
              style={{ background: 'var(--surface)', border: '1px solid var(--border)', color: 'var(--accent)' }}
            >
              <Link2 className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <p className="text-xs font-semibold" style={{ color: 'var(--text-primary)' }}>
                No active link yet
              </p>
              <p className="text-xs mt-0.5 leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                Choose your expiry, PIN, and single-use preferences below, then create a share link when you are ready.
              </p>
            </div>
          </div>
        )}

        {/* Error Alert Banner with Retry Button */}
        {error && (
          <div
            role="alert"
            className="w-full px-3 py-2.5 rounded-lg text-xs bg-rose-500/10 border border-rose-500/25 flex items-center justify-between gap-3"
            style={{ color: 'var(--status-danger-text)' }}
          >
            <span className="min-w-0 break-words">{error}</span>
            {retryKind && (
              <button
                type="button"
                onClick={handleRetry}
                disabled={controlsDisabled}
                className="apple-press inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[11px] font-semibold shrink-0 border border-rose-500/30 bg-rose-500/10 hover:bg-rose-500/20 transition-colors"
                style={{ color: 'var(--status-danger-text)' }}
              >
                <RotateCcw className="w-3 h-3" />
                <span>Retry</span>
              </button>
            )}
          </div>
        )}

        {/* Regenerate Link Confirmation Warning */}
        {confirmingRegenerate && link && (
          <div
            role="alert"
            className="w-full p-3.5 rounded-xl space-y-3"
            style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
          >
            <div className="flex items-start gap-2.5">
              <AlertTriangle className="w-4 h-4 text-amber-500 shrink-0 mt-0.5" />
              <div className="text-xs space-y-1">
                <p className="font-semibold" style={{ color: 'var(--text-primary)' }}>
                  Replace this share URL?
                </p>
                <p className="leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                  Regenerating creates a new link and immediately revokes the current URL. Anyone using the previous link will lose access.
                </p>
              </div>
            </div>
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                disabled={isRegenerating}
                onClick={() => setConfirmingRegenerate(false)}
                className="ab-btn ab-btn-ghost h-8 px-3 text-xs"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={isRegenerating}
                onClick={() => void handleRegenerateLink()}
                className="ab-btn ab-btn-danger h-8 px-3 text-xs"
              >
                {isRegenerating ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : null}
                <span>{isRegenerating ? 'Regenerating…' : 'Confirm Regenerate'}</span>
              </button>
            </div>
          </div>
        )}

        {/* Settings Stack with Hairline Dividers */}
        {!isLoading && (
          <div
            className="w-full border-t divide-y"
            style={{ borderColor: 'var(--border)' }}
          >
            {/* Row 1: Expires in */}
            <div
              className="py-3.5 flex items-center justify-between gap-3"
              style={{ borderColor: 'var(--border)' }}
            >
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
                      disabled={controlsDisabled}
                      aria-pressed={active}
                      onClick={() => void applySettings({ expiresIn: opt.key, requirePin, singleUse })}
                      className={`px-3 py-1 rounded-md text-xs transition-colors ${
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

            {/* Row 2: Require 4-digit PIN */}
            <div
              className="py-3.5 flex items-center justify-between gap-3"
              style={{ borderColor: 'var(--border)' }}
            >
              <div className="flex items-center gap-2.5 flex-wrap min-w-0">
                <span className="text-xs font-medium" style={{ color: 'var(--text-primary)' }}>
                  Require 4-digit PIN
                </span>
                {requirePin && link?.pin && (
                  <div
                    className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full"
                    style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
                  >
                    <span
                      className="text-xs font-mono tracking-wider font-semibold"
                      style={{ color: 'var(--text-primary)' }}
                    >
                      PIN: {link.pin}
                    </span>
                    <button
                      type="button"
                      disabled={controlsDisabled}
                      onClick={() =>
                        void applySettings({
                          expiresIn,
                          requirePin: true,
                          singleUse,
                          regeneratePin: true,
                        })
                      }
                      className="text-ab-textSecondary hover:text-ab-textPrimary transition-colors disabled:opacity-50"
                      title="Regenerate PIN"
                      aria-label="Regenerate PIN"
                    >
                      <RefreshCw className={`w-3 h-3 ${isUpdating ? 'animate-spin' : ''}`} />
                    </button>
                  </div>
                )}
                {requirePin && !link && (
                  <span className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                    Generated on create
                  </span>
                )}
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={requirePin}
                aria-label="Require 4-digit PIN"
                disabled={controlsDisabled}
                onClick={() => void applySettings({ expiresIn, requirePin: !requirePin, singleUse })}
                className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out disabled:opacity-50 ${
                  requirePin ? 'bg-emerald-600' : 'bg-zinc-300 dark:bg-zinc-700'
                }`}
              >
                <span
                  className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out ${
                    requirePin ? 'translate-x-5' : 'translate-x-0'
                  }`}
                />
              </button>
            </div>

            {/* Row 3: Single-use download */}
            <div
              className="py-3.5 flex items-center justify-between gap-3"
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
                disabled={controlsDisabled}
                onClick={() => void applySettings({ expiresIn, requirePin, singleUse: !singleUse })}
                className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out disabled:opacity-50 ${
                  singleUse ? 'bg-emerald-600' : 'bg-zinc-300 dark:bg-zinc-700'
                }`}
              >
                <span
                  className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out ${
                    singleUse ? 'translate-x-5' : 'translate-x-0'
                  }`}
                />
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Modal Footer */}
      <div
        className="px-6 py-3.5 flex items-center justify-between gap-3"
        style={{ background: 'var(--surface-alt)', borderTop: '1px solid var(--border)' }}
      >
        {link ? (
          <>
            <div className="flex items-center gap-4">
              <button
                type="button"
                disabled={controlsDisabled}
                onClick={() => void handleRevoke()}
                className="apple-press text-xs font-medium hover:opacity-80 transition-opacity disabled:opacity-40"
                style={{ color: 'var(--status-danger-text)' }}
              >
                {isRevoking ? 'Revoking…' : 'Revoke Link'}
              </button>
              <button
                type="button"
                disabled={controlsDisabled}
                onClick={() => setConfirmingRegenerate((prev) => !prev)}
                className="apple-press text-xs font-medium transition-colors disabled:opacity-40"
                style={{ color: 'var(--text-secondary)' }}
              >
                Regenerate Link
              </button>
            </div>
            <button
              key="done-btn"
              type="button"
              onClick={onClose}
              className="apple-press px-4 py-1.5 rounded-lg text-xs font-medium transition-colors"
              style={{
                background: 'var(--surface)',
                border: '1px solid var(--border)',
                color: 'var(--text-primary)',
              }}
            >
              Done
            </button>
          </>
        ) : (
          <>
            <button
              key="cancel-btn"
              type="button"
              onClick={onClose}
              className="ab-btn ab-btn-ghost h-8 px-3.5 text-xs"
            >
              Cancel
            </button>
            <button
              key="create-btn"
              type="button"
              disabled={controlsDisabled}
              onClick={() => void handleCreateLink()}
              className="ab-btn ab-btn-accent h-8 px-4 text-xs"
            >
              {isCreating ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  <span>Creating…</span>
                </>
              ) : (
                <>
                  <Link2 className="w-3.5 h-3.5" />
                  <span>Create Share Link</span>
                </>
              )}
            </button>
          </>
        )}
      </div>
    </AccessibleModal>
  );
};
