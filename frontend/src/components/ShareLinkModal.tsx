import React, { useState, useEffect, useCallback, useId, useMemo } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { X, RefreshCw, Check, Copy, Lock, Loader2, ShieldCheck, Clock } from 'lucide-react';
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

export type ShareLinkModalConfig =
  | { mode: 'send'; items: ShareLinkTarget[] }
  | { mode: 'receive' };

type ExpiryOption = '15m' | '1h' | '24h';

interface PendingShareRequest {
  id: string;
  deviceLabel: string;
  action: 'download' | 'upload';
  itemIndex: number | null;
  summary: string;
  status: string;
  createdAt: number;
  expiresAt: number;
}

interface ShareLinkRecord {
  id: string;
  token: string;
  sharePath: string;
  mode: 'send' | 'receive';
  path: string;
  items: Array<{
    index: number;
    relPath: string;
    name: string;
    isDirectory: boolean;
    size: number;
    fileCount: number | null;
  }>;
  isBundle: boolean;
  dropFolder: string | null;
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
  autoAccept: boolean;
  downloadCount: number;
  uploadCount: number;
  pendingRequests: PendingShareRequest[];
  revoked: boolean;
}

interface ShareLinkModalProps {
  target?: ShareLinkTarget | null;
  config?: ShareLinkModalConfig | null;
  onClose: () => void;
  serverInfo?: ServerInfo | null;
  showToast?: (msg: string) => void;
}

const EXPIRY_OPTIONS: Array<{ key: ExpiryOption; label: string }> = [
  { key: '15m', label: '15m' },
  { key: '1h', label: '1h' },
  { key: '24h', label: '24h' },
];

function buildConfigKey(cfg: ShareLinkModalConfig | null): string | null {
  if (!cfg) return null;
  if (cfg.mode === 'receive') return 'receive';
  if (cfg.items.length === 0) return null;
  return `send:${cfg.items.map((item) => item.relPath).sort().join('|')}`;
}

export const ShareLinkModal: React.FC<ShareLinkModalProps> = ({
  target = null,
  config = null,
  onClose,
  serverInfo,
  showToast,
}) => {
  const titleId = useId();

  const resolvedConfig = useMemo<ShareLinkModalConfig | null>(() => {
    if (config) return config;
    if (target) return { mode: 'send', items: [target] };
    return null;
  }, [config, target]);

  const configKey = buildConfigKey(resolvedConfig);

  const [link, setLink] = useState<ShareLinkRecord | null>(null);
  const [expiresIn, setExpiresIn] = useState<ExpiryOption>('1h');
  const [requirePin, setRequirePin] = useState(false);
  const [singleUse, setSingleUse] = useState(false);
  const [autoAccept, setAutoAccept] = useState(false);
  const [protocol, setProtocol] = useState<'http' | 'https'>('http');
  const [isLoading, setIsLoading] = useState(false);
  const [isUpdating, setIsUpdating] = useState(false);
  const [isRevoking, setIsRevoking] = useState(false);
  const [decidingRequestId, setDecidingRequestId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);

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

  const [prevConfigKey, setPrevConfigKey] = useState<string | null>(configKey);
  if (configKey !== prevConfigKey) {
    setPrevConfigKey(configKey);
    if (!configKey) {
      setLink(null);
      setError('');
      setCopied(false);
      setIsLoading(false);
    } else {
      setIsLoading(true);
      setError('');
      setCopied(false);
    }
  }

  const syncFromLink = useCallback((record: ShareLinkRecord) => {
    setLink(record);
    setExpiresIn(
      record.expiresIn === '15m' || record.expiresIn === '24h' ? record.expiresIn : '1h'
    );
    setRequirePin(Boolean(record.requirePin));
    setSingleUse(Boolean(record.singleUse));
    setAutoAccept(Boolean(record.autoAccept));
  }, []);

  useEffect(() => {
    if (!resolvedConfig || !configKey) {
      return;
    }

    let cancelled = false;

    (async () => {
      try {
        // Attempt to reuse an existing active link for the exact same mode/target(s)
        let existing: ShareLinkRecord | null = null;
        if (resolvedConfig.mode === 'receive') {
          const listRes = await fetch(serverUrl('/api/share-links?mode=receive'), {
            headers: getAuthHeaders({ Accept: 'application/json' }),
          });
          if (listRes.ok) {
            const data = (await listRes.json()) as { links?: ShareLinkRecord[] };
            existing = Array.isArray(data.links) && data.links.length > 0 ? data.links[0] : null;
          }
        } else if (resolvedConfig.items.length === 1) {
          const listRes = await fetch(
            serverUrl(`/api/share-links?path=${encodeURIComponent(resolvedConfig.items[0].relPath)}`),
            { headers: getAuthHeaders({ Accept: 'application/json' }) }
          );
          if (listRes.ok) {
            const data = (await listRes.json()) as { links?: ShareLinkRecord[] };
            existing = Array.isArray(data.links) && data.links.length > 0 ? data.links[0] : null;
          }
        } else {
          const listRes = await fetch(serverUrl('/api/share-links?mode=send'), {
            headers: getAuthHeaders({ Accept: 'application/json' }),
          });
          if (listRes.ok) {
            const data = (await listRes.json()) as { links?: ShareLinkRecord[] };
            const targetKey = resolvedConfig.items.map((item) => item.relPath).sort().join('|');
            existing = (data.links || []).find((candidate) => {
              if (!candidate.isBundle || !Array.isArray(candidate.items)) return false;
              const candidateKey = candidate.items.map((i) => i.relPath).sort().join('|');
              return candidateKey === targetKey;
            }) || null;
          }
        }

        if (existing && !cancelled) {
          syncFromLink(existing);
          return;
        }

        const payload = resolvedConfig.mode === 'receive'
          ? {
              mode: 'receive',
              expiresIn: '1h',
              requirePin: false,
              singleUse: false,
              autoAccept: false,
            }
          : resolvedConfig.items.length > 1
            ? {
                mode: 'send',
                paths: resolvedConfig.items.map((item) => item.relPath),
                expiresIn: '1h',
                requirePin: false,
                singleUse: false,
                autoAccept: false,
              }
            : {
                mode: 'send',
                path: resolvedConfig.items[0].relPath,
                expiresIn: '1h',
                requirePin: false,
                singleUse: false,
                autoAccept: false,
              };

        const res = await fetch(serverUrl('/api/share-links'), {
          method: 'POST',
          headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify(payload),
        });
        if (!res.ok) {
          const errData = await res.json().catch(() => ({}));
          throw new Error(errData.error || 'Could not create share link');
        }
        const created = (await res.json()) as ShareLinkRecord;
        if (!cancelled) {
          syncFromLink(created);
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Failed to create share link');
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
  }, [configKey, resolvedConfig, syncFromLink]);

  // Poll live incoming guest requests while the modal is open
  const activeLinkId = link?.id ?? null;
  useEffect(() => {
    if (!activeLinkId) return;
    let cancelled = false;

    const pollLink = async () => {
      try {
        const res = await fetch(serverUrl(`/api/share-links/${encodeURIComponent(activeLinkId)}`), {
          headers: getAuthHeaders({ Accept: 'application/json' }),
        });
        if (!res.ok) return;
        const fresh = (await res.json()) as ShareLinkRecord;
        if (!cancelled) {
          setLink(fresh);
        }
      } catch {
        // Ignore transient polling failures
      }
    };

    const timer = setInterval(() => {
      void pollLink();
    }, 1500);

    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [activeLinkId]);

  const patchLinkInPlace = async (updates: {
    expiresIn?: ExpiryOption;
    requirePin?: boolean;
    regeneratePin?: boolean;
    singleUse?: boolean;
    autoAccept?: boolean;
  }) => {
    if (!link) return;
    if (updates.expiresIn !== undefined) setExpiresIn(updates.expiresIn);
    if (updates.requirePin !== undefined) setRequirePin(updates.requirePin);
    if (updates.singleUse !== undefined) setSingleUse(updates.singleUse);
    if (updates.autoAccept !== undefined) setAutoAccept(updates.autoAccept);

    setIsUpdating(true);
    setError('');
    try {
      const res = await fetch(serverUrl(`/api/share-links/${encodeURIComponent(link.id)}`), {
        method: 'PATCH',
        headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(updates),
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || 'Failed to update share link');
      }
      const updated = (await res.json()) as ShareLinkRecord;
      syncFromLink(updated);
      if (updates.autoAccept === true) {
        showToast?.('Auto Accept enabled — pending requests approved');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update share link');
    } finally {
      setIsUpdating(false);
    }
  };

  const handleRequestDecision = async (requestId: string, decision: 'accept' | 'decline') => {
    if (!link) return;
    setDecidingRequestId(requestId);
    setError('');
    try {
      const res = await fetch(
        serverUrl(`/api/share-links/${encodeURIComponent(link.id)}/requests/${encodeURIComponent(requestId)}/decision`),
        {
          method: 'POST',
          headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ decision }),
        }
      );
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || 'Could not process guest request');
      }
      const data = (await res.json()) as { link?: ShareLinkRecord };
      if (data.link) {
        syncFromLink(data.link);
      }
      showToast?.(decision === 'accept' ? 'Guest request accepted' : 'Guest request declined');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not process guest request');
    } finally {
      setDecidingRequestId(null);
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
      showToast?.('Share link revoked');
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not revoke share link');
    } finally {
      setIsRevoking(false);
    }
  };

  const isReceiveMode = resolvedConfig?.mode === 'receive';
  const sendItems = resolvedConfig?.mode === 'send' ? resolvedConfig.items : [];
  const totalBundleSize = sendItems.reduce((sum, item) => sum + (item.size || 0), 0);
  const pendingRequests = link?.pendingRequests || [];

  const modalTitle = isReceiveMode ? 'Receive via Link' : 'Share via Link';
  const modalSubtitle = isReceiveMode
    ? 'Isolated guest dropbox · Uploads save into vault · Guest cannot see vault files'
    : sendItems.length > 1
      ? `${sendItems.length} selected files · ${formatByteCount(totalBundleSize)} · Guest sees only these files`
      : sendItems.length === 1
        ? `${sendItems[0].name} · ${formatByteCount(sendItems[0].size)} · Guest sees only this ${sendItems[0].isDirectory ? 'folder' : 'file'}`
        : '';

  const qrLabel = shareUrl
    ? isReceiveMode
      ? `QR code to upload files via ${shareUrl}`
      : `QR code to download ${sendItems.length > 1 ? `${sendItems.length} shared files` : (sendItems[0]?.name || 'shared item')} at ${shareUrl}`
    : 'Share link QR code';

  return (
    <AccessibleModal
      isOpen={Boolean(resolvedConfig)}
      onClose={onClose}
      role="dialog"
      ariaLabelledBy={titleId}
      wrapperClassName="fixed inset-0 z-50 flex items-center justify-center p-4 overflow-x-hidden overflow-y-auto"
      className="max-w-[760px] overflow-hidden p-0"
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
            {modalTitle}
          </h3>
          {modalSubtitle && (
            <p className="text-xs mt-0.5 truncate" style={{ color: 'var(--text-secondary)' }}>
              {modalSubtitle}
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

      {/* Modal Body: Two-Column Layout */}
      <div className="grid grid-cols-1 md:grid-cols-12">
        {/* Left Column: QR Code, URL Copy Bar & Settings */}
        <div className="md:col-span-6 p-6 flex flex-col items-center gap-5">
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
          <div className="p-3.5 bg-white rounded-2xl shadow-md border border-black/[0.06] flex items-center justify-center min-w-[172px] min-h-[172px]">
            {isLoading ? (
              <Loader2 className="w-7 h-7 animate-spin text-zinc-400" />
            ) : shareUrl ? (
              <QRCodeSVG
                value={shareUrl}
                size={144}
                level="M"
                includeMargin={false}
                title={qrLabel}
                aria-label={qrLabel}
              />
            ) : (
              <span className="text-xs text-zinc-500 px-3 text-center">Link unavailable</span>
            )}
          </div>

          {/* Recessed Link Box */}
          <div
            className="w-full flex items-center gap-2 p-1.5 rounded-xl"
            style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
          >
            <input
              type="text"
              readOnly
              value={isLoading ? 'Generating scoped link…' : shareUrl}
              aria-label="Scoped share URL"
              onFocus={(e) => e.currentTarget.select()}
              className="w-full bg-transparent border-0 px-2.5 py-1 text-xs font-mono focus:ring-0 focus:outline-none truncate"
              style={{ color: 'var(--text-primary)' }}
            />
            <button
              type="button"
              onClick={() => void handleCopy()}
              disabled={!shareUrl || isLoading}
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

          {error && (
            <div
              role="alert"
              className="w-full px-3 py-2 rounded-lg text-xs bg-rose-500/10 border border-rose-500/25 text-ab-statusDanger"
            >
              {error}
            </div>
          )}

          {/* Settings Stack */}
          <div className="w-full flex flex-col gap-3.5 pt-1">
            {/* Setting 1: Expires in */}
            <div className="flex items-center justify-between gap-3">
              <span className="text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>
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
                      disabled={isLoading || isUpdating}
                      aria-pressed={active}
                      onClick={() => void patchLinkInPlace({ expiresIn: opt.key })}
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
            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-3">
                <span className="text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>
                  Require 4-digit PIN
                </span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={requirePin}
                  aria-label="Require 4-digit PIN"
                  disabled={isLoading || isUpdating}
                  onClick={() => void patchLinkInPlace({ requirePin: !requirePin })}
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

              {requirePin && link?.pin && (
                <div className="flex items-center justify-end">
                  <div
                    className="inline-flex items-center gap-2 px-2.5 py-1 rounded-md"
                    style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
                  >
                    <span
                      className="text-[11px] font-mono tracking-wider font-semibold"
                      style={{ color: 'var(--text-primary)' }}
                    >
                      PIN: {link.pin}
                    </span>
                    <button
                      type="button"
                      disabled={isUpdating}
                      onClick={() => void patchLinkInPlace({ requirePin: true, regeneratePin: true })}
                      className="text-ab-textSecondary hover:text-ab-textPrimary transition-colors disabled:opacity-50"
                      title="Regenerate PIN"
                      aria-label="Regenerate PIN"
                    >
                      <RefreshCw className={`w-3 h-3 ${isUpdating ? 'animate-spin' : ''}`} />
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* Setting 3: Single-use */}
            <div className="flex items-center justify-between gap-3">
              <span className="text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>
                {isReceiveMode ? 'Single-use upload' : 'Single-use download'}
              </span>
              <button
                type="button"
                role="switch"
                aria-checked={singleUse}
                aria-label={isReceiveMode ? 'Single-use upload' : 'Single-use download'}
                disabled={isLoading || isUpdating}
                onClick={() => void patchLinkInPlace({ singleUse: !singleUse })}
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

            {/* Setting 4: Auto Accept */}
            <div className="flex items-center justify-between gap-3">
              <span className="text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>
                Auto Accept
              </span>
              <button
                type="button"
                role="switch"
                aria-checked={autoAccept}
                aria-label="Auto Accept"
                disabled={isLoading || isUpdating}
                onClick={() => void patchLinkInPlace({ autoAccept: !autoAccept })}
                className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out disabled:opacity-50 ${
                  autoAccept ? 'bg-emerald-500' : 'bg-zinc-300 dark:bg-zinc-700'
                }`}
              >
                <span
                  className={`pointer-events-none inline-block h-4 w-4 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out ${
                    autoAccept ? 'translate-x-4' : 'translate-x-0'
                  }`}
                />
              </button>
            </div>
          </div>
        </div>

        {/* Right Column: Live Incoming Requests Queue */}
        <div
          className="md:col-span-6 p-6 flex flex-col justify-between gap-4 border-t md:border-t-0 md:border-l"
          style={{ borderColor: 'var(--border)' }}
        >
          <div className="space-y-3.5">
            <div className="flex items-center gap-2">
              <h4
                className="text-xs font-semibold uppercase tracking-wider"
                style={{ color: 'var(--text-secondary)' }}
              >
                Incoming Requests
              </h4>
              <span
                className="inline-flex h-5 min-w-[20px] items-center justify-center rounded-full px-1.5 text-[11px] font-semibold"
                style={{
                  background: 'var(--surface-alt)',
                  border: '1px solid var(--border)',
                  color: 'var(--text-primary)',
                }}
              >
                {pendingRequests.length}
              </span>
            </div>

            {pendingRequests.length > 0 ? (
              <div className="space-y-3 max-h-[280px] overflow-y-auto pr-0.5">
                {pendingRequests.map((reqItem) => {
                  const busy = decidingRequestId === reqItem.id;
                  return (
                    <div
                      key={reqItem.id}
                      className="rounded-xl p-3.5 space-y-3"
                      style={{
                        background: 'var(--surface-alt)',
                        border: '1px solid var(--border)',
                      }}
                    >
                      <div>
                        <div className="text-xs font-semibold" style={{ color: 'var(--text-primary)' }}>
                          {reqItem.deviceLabel}
                        </div>
                        <div className="mt-0.5 text-xs" style={{ color: 'var(--text-secondary)' }}>
                          {reqItem.summary || (reqItem.action === 'upload' ? 'Upload request' : 'Download request')}
                        </div>
                      </div>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleRequestDecision(reqItem.id, 'accept')}
                          className="apple-press flex-1 rounded-lg bg-emerald-600 hover:bg-emerald-500 px-3 py-1.5 text-xs font-semibold text-white transition-colors disabled:opacity-50"
                        >
                          Accept
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleRequestDecision(reqItem.id, 'decline')}
                          className="apple-press flex-1 rounded-lg border border-rose-500/30 bg-rose-500/15 hover:bg-rose-500/25 px-3 py-1.5 text-xs font-medium text-ab-statusDanger transition-colors disabled:opacity-50"
                        >
                          Decline
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div
                className="rounded-xl p-5 text-center flex flex-col items-center justify-center gap-2 min-h-[160px]"
                style={{
                  background: 'var(--surface-alt)',
                  border: '1px dashed var(--border)',
                }}
              >
                {autoAccept ? (
                  <>
                    <ShieldCheck className="w-5 h-5 text-emerald-500" />
                    <p className="text-xs font-medium" style={{ color: 'var(--text-primary)' }}>
                      Auto Accept is ON
                    </p>
                    <p className="text-[11px] leading-relaxed max-w-[230px]" style={{ color: 'var(--text-secondary)' }}>
                      Incoming guest {isReceiveMode ? 'uploads' : 'downloads'} are approved automatically.
                    </p>
                  </>
                ) : (
                  <>
                    <Clock className="w-5 h-5" style={{ color: 'var(--text-tertiary)' }} />
                    <p className="text-xs font-medium" style={{ color: 'var(--text-primary)' }}>
                      Waiting for guest requests…
                    </p>
                    <p className="text-[11px] leading-relaxed max-w-[230px]" style={{ color: 'var(--text-secondary)' }}>
                      Guests who open this link will appear here for you to accept or decline before bytes transfer.
                    </p>
                  </>
                )}
              </div>
            )}
          </div>

          <p className="text-[11px] leading-relaxed" style={{ color: 'var(--text-tertiary)' }}>
            Turn on Auto Accept to approve new requests automatically without changing the link.
          </p>
        </div>
      </div>

      {/* Modal Footer */}
      <div
        className="px-6 py-4 flex items-center justify-between gap-3"
        style={{ background: 'var(--surface-alt)', borderTop: '1px solid var(--border)' }}
      >
        <button
          type="button"
          disabled={!link || isLoading || isRevoking}
          onClick={() => void handleRevoke()}
          className="apple-press px-3.5 py-1.5 rounded-lg border border-rose-500/30 bg-rose-500/10 text-ab-statusDanger hover:bg-rose-500/20 text-xs font-medium transition-colors disabled:opacity-40"
        >
          {isRevoking ? 'Revoking…' : 'Revoke Link'}
        </button>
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
