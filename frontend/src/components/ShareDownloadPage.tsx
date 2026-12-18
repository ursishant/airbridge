import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
  Download,
  Upload,
  Lock,
  Clock,
  ShieldAlert,
  Loader2,
  CheckCircle2,
  FolderArchive,
  FileText,
  Sparkles,
  X,
  Files,
  ShieldCheck,
} from 'lucide-react';
import { useTheme } from '../hooks/useTheme';
import { AirBridgeEmblem } from './AirBridgeLogo';
import { serverUrl } from '../utils/serverUrl';
import { formatByteCount } from '../utils/formatDuration';

interface ShareMetaItem {
  index: number;
  name: string;
  isDirectory: boolean;
  size: number;
  fileCount: number | null;
}

interface ShareMeta {
  mode: 'send' | 'receive';
  name: string;
  isDirectory: boolean;
  isBundle: boolean;
  size: number;
  fileCount: number | null;
  items: ShareMetaItem[];
  expiresAt: number;
  requirePin: boolean;
  singleUse: boolean;
  autoAccept: boolean;
  downloadCount: number;
  uploadCount: number;
  verified: boolean;
}

type ShareErrorStatus = 'not_found' | 'revoked' | 'expired' | 'exhausted' | 'unavailable' | 'error';

interface PendingApprovalState {
  requestId: string;
  action: 'download' | 'upload';
  itemIndex: number | null;
  label: string;
}

interface ShareDownloadPageProps {
  token: string;
}

function formatExpiryRemaining(expiresAt: number): string {
  const diffMs = expiresAt - Date.now();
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

export const ShareDownloadPage: React.FC<ShareDownloadPageProps> = ({ token }) => {
  // Initialize theme class on documentElement without mounting any room hooks or WebSockets
  useTheme();

  const [meta, setMeta] = useState<ShareMeta | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorState, setErrorState] = useState<{ status: ShareErrorStatus; message: string } | null>(null);

  const [pinInput, setPinInput] = useState('');
  const [verifyingPin, setVerifyingPin] = useState(false);
  const [pinError, setPinError] = useState('');
  const [accessToken, setAccessToken] = useState('');
  const [verified, setVerified] = useState(false);

  const [downloadStarted, setDownloadStarted] = useState<string | null>(null);
  const [pendingApproval, setPendingApproval] = useState<PendingApprovalState | null>(null);
  const [approvalFeedback, setApprovalFeedback] = useState('');
  const [isRequestingAccess, setIsRequestingAccess] = useState(false);

  // Receive-via-Link upload state
  const [selectedFiles, setSelectedFiles] = useState<File[]>([]);
  const [isDragging, setIsDragging] = useState(false);
  const [isUploading, setIsUploading] = useState(false);
  const [uploadError, setUploadError] = useState('');
  const [uploadDoneCount, setUploadDoneCount] = useState<number | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const selectedFilesRef = useRef<File[]>([]);

  useEffect(() => {
    selectedFilesRef.current = selectedFiles;
  }, [selectedFiles]);

  const [prevToken, setPrevToken] = useState(token);
  if (token !== prevToken) {
    setPrevToken(token);
    setLoading(true);
    setErrorState(null);
    setPendingApproval(null);
    setApprovalFeedback('');
    setDownloadStarted(null);
    setUploadDoneCount(null);
    setSelectedFiles([]);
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
          setVerified(Boolean(data.verified || !data.requirePin));
        }
      })
      .catch((err) => {
        if (cancelled || err?.name === 'AbortError') return;
        setErrorState({
          status: 'error',
          message: 'Could not reach the AirBridge host on this network.',
        });
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [token]);

  const triggerBrowserDownload = useCallback(
    (itemIndex: number | null, approvalToken?: string) => {
      if (!meta) return;
      const params = new URLSearchParams();
      if (accessToken) params.set('access', accessToken);
      if (approvalToken) params.set('approval', approvalToken);
      if (itemIndex !== null) params.set('item', String(itemIndex));

      const query = params.toString();
      const base = serverUrl(`/api/share/${encodeURIComponent(token)}/download`);
      const url = query ? `${base}?${query}` : base;

      let downloadName = meta.isDirectory || meta.isBundle ? `${meta.name}.zip` : meta.name;
      if (itemIndex !== null && meta.items[itemIndex]) {
        const chosen = meta.items[itemIndex];
        downloadName = chosen.isDirectory ? `${chosen.name}.zip` : chosen.name;
      }

      setDownloadStarted(downloadName);
      const linkEl = document.createElement('a');
      linkEl.href = url;
      linkEl.download = downloadName;
      document.body.appendChild(linkEl);
      linkEl.click();
      linkEl.remove();
    },
    [accessToken, meta, token]
  );

  const executeGuestUpload = useCallback(
    async (filesToSend: File[], approvalToken?: string) => {
      if (filesToSend.length === 0) return;
      setIsUploading(true);
      setUploadError('');
      try {
        const formData = new FormData();
        for (const file of filesToSend) {
          formData.append('files', file, file.name);
        }
        const headers: Record<string, string> = {};
        if (accessToken) headers['x-airbridge-share-access'] = accessToken;
        if (approvalToken) headers['x-airbridge-share-approval'] = approvalToken;

        const res = await fetch(serverUrl(`/api/share/${encodeURIComponent(token)}/upload`), {
          method: 'POST',
          headers,
          body: formData,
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
        if (!res.ok) {
          throw new Error(data.error || 'Upload failed');
        }
        setUploadDoneCount(Number(data.uploadedCount) || filesToSend.length);
        setSelectedFiles([]);
      } catch (err) {
        setUploadError(err instanceof Error ? err.message : 'Upload failed');
      } finally {
        setIsUploading(false);
      }
    },
    [accessToken, token]
  );

  // Poll host approval status when a guest request is pending
  useEffect(() => {
    if (!pendingApproval) return;
    let cancelled = false;

    const checkStatus = async () => {
      try {
        const headers: Record<string, string> = { Accept: 'application/json' };
        if (accessToken) headers['x-airbridge-share-access'] = accessToken;

        const res = await fetch(
          serverUrl(`/api/share/${encodeURIComponent(token)}/request-status/${encodeURIComponent(pendingApproval.requestId)}`),
          { headers }
        );
        const data = await res.json().catch(() => ({}));

        if (cancelled) return;

        if (res.status === 410 || res.status === 404) {
          setPendingApproval(null);
          if (data.status === 'revoked' || data.status === 'expired' || data.status === 'exhausted' || data.status === 'unavailable') {
            setMeta(null);
            setErrorState({
              status: data.status as ShareErrorStatus,
              message: data.error || 'This share link is no longer active',
            });
          } else {
            setApprovalFeedback(data.error || 'Approval request expired. Please try again.');
          }
          return;
        }

        if (data.status === 'approved' && typeof data.approvalToken === 'string') {
          const action = pendingApproval.action;
          const itemIdx = pendingApproval.itemIndex;
          setPendingApproval(null);
          setApprovalFeedback('');
          if (action === 'upload') {
            void executeGuestUpload(selectedFilesRef.current, data.approvalToken);
          } else {
            triggerBrowserDownload(itemIdx, data.approvalToken);
          }
        } else if (data.status === 'declined') {
          setPendingApproval(null);
          setApprovalFeedback('The host declined your request.');
        } else if (data.status === 'expired') {
          setPendingApproval(null);
          setApprovalFeedback('Approval request timed out after 2 minutes. Please try again.');
        }
      } catch {
        // Ignore transient network poll hiccups
      }
    };

    const timer = setInterval(() => {
      void checkStatus();
    }, 1200);

    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [pendingApproval, accessToken, token, executeGuestUpload, triggerBrowserDownload]);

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

  const requestHostApproval = async (opts: {
    action: 'download' | 'upload';
    itemIndex: number | null;
    label: string;
    fileNames?: string[];
    totalSize?: number;
  }) => {
    setIsRequestingAccess(true);
    setApprovalFeedback('');
    setUploadError('');
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (accessToken) headers['x-airbridge-share-access'] = accessToken;

      const res = await fetch(serverUrl(`/api/share/${encodeURIComponent(token)}/request-access`), {
        method: 'POST',
        headers,
        body: JSON.stringify({
          action: opts.action,
          itemIndex: opts.itemIndex,
          fileNames: opts.fileNames,
          totalSize: opts.totalSize,
        }),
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

      if (!res.ok) {
        setApprovalFeedback(data.error || 'Could not request host approval');
        return;
      }

      if (data.status === 'approved' && typeof data.approvalToken === 'string') {
        if (opts.action === 'upload') {
          await executeGuestUpload(selectedFiles, data.approvalToken);
        } else {
          triggerBrowserDownload(opts.itemIndex, data.approvalToken);
        }
      } else if (data.requestId) {
        setPendingApproval({
          requestId: data.requestId,
          action: opts.action,
          itemIndex: opts.itemIndex,
          label: opts.label,
        });
      }
    } catch {
      setApprovalFeedback('Could not reach host for approval. Check your connection.');
    } finally {
      setIsRequestingAccess(false);
    }
  };

  const handleDownloadAction = (itemIndex: number | null = null) => {
    if (!meta) return;
    setApprovalFeedback('');
    if (meta.autoAccept) {
      triggerBrowserDownload(itemIndex);
      return;
    }
    const label =
      itemIndex !== null && meta.items[itemIndex]
        ? meta.items[itemIndex].name
        : meta.isBundle
          ? `Download All (${meta.items.length} files)`
          : meta.name;
    void requestHostApproval({ action: 'download', itemIndex, label });
  };

  const handleUploadAction = () => {
    if (!meta || selectedFiles.length === 0) return;
    setApprovalFeedback('');
    setUploadError('');
    if (meta.autoAccept) {
      void executeGuestUpload(selectedFiles);
      return;
    }
    const totalSize = selectedFiles.reduce((sum, f) => sum + f.size, 0);
    const label =
      selectedFiles.length === 1
        ? selectedFiles[0].name
        : `${selectedFiles.length} files (${formatByteCount(totalSize)})`;
    void requestHostApproval({
      action: 'upload',
      itemIndex: null,
      label,
      fileNames: selectedFiles.map((f) => f.name),
      totalSize,
    });
  };

  const appendSelectedFiles = (incoming: FileList | File[]) => {
    const arr = Array.from(incoming);
    if (arr.length === 0) return;
    setUploadDoneCount(null);
    setUploadError('');
    setSelectedFiles((prev) => [...prev, ...arr]);
  };

  const removeSelectedFile = (index: number) => {
    setSelectedFiles((prev) => prev.filter((_, i) => i !== index));
  };

  const getErrorHeading = (status: ShareErrorStatus) => {
    switch (status) {
      case 'revoked':
        return 'Share link revoked';
      case 'expired':
        return 'Share link expired';
      case 'exhausted':
        return 'Link limit reached';
      case 'unavailable':
        return 'Item no longer available';
      case 'not_found':
        return 'Share link not found';
      default:
        return 'Unable to load share link';
    }
  };

  const isReceiveMode = meta?.mode === 'receive';
  const isBundle = Boolean(meta?.isBundle && meta.items && meta.items.length > 1);
  const totalSelectedUploadSize = selectedFiles.reduce((sum, f) => sum + f.size, 0);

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
          {isReceiveMode ? 'Receive Dropbox' : 'Scoped Share'}
        </span>
      </div>

      {/* Main Centered Card */}
      <main
        className={`w-full ${isBundle || isReceiveMode ? 'max-w-[500px]' : 'max-w-[440px]'} rounded-2xl overflow-hidden shadow-xl`}
        style={{
          background: 'var(--surface)',
          border: '1px solid var(--border)',
        }}
      >
        {loading ? (
          <div className="px-6 py-14 flex flex-col items-center justify-center text-center gap-3">
            <Loader2 className="w-7 h-7 animate-spin" style={{ color: 'var(--text-tertiary)' }} />
            <p className="text-sm font-medium" style={{ color: 'var(--text-secondary)' }}>
              Loading shared link…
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
              {errorState.message}. Ask the host to generate a new share link if you still need access.
            </p>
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
                {isReceiveMode ? (
                  <Upload className="w-7 h-7 text-emerald-500" />
                ) : isBundle ? (
                  <Files className="w-7 h-7" style={{ color: 'var(--accent)' }} />
                ) : meta.isDirectory ? (
                  <FolderArchive className="w-7 h-7 text-amber-500" />
                ) : (
                  <FileText className="w-7 h-7" style={{ color: 'var(--accent)' }} />
                )}
              </div>

              <h1 className="font-display text-lg font-semibold tracking-tight break-all">
                {isReceiveMode ? 'Send files to host' : isBundle ? `${meta.items.length} shared items` : meta.name}
              </h1>

              <p
                className="text-xs font-mono tabular-nums mt-1.5"
                style={{ color: 'var(--text-secondary)' }}
              >
                {isReceiveMode ? (
                  'Isolated upload dropbox · Vault contents remain private'
                ) : isBundle ? (
                  `BUNDLE · ${meta.items.length} items · ${formatByteCount(meta.size)}`
                ) : (
                  <>
                    {getFileExtensionLabel(meta.name, meta.isDirectory)} ·{' '}
                    {meta.isDirectory && meta.fileCount !== null ? `${meta.fileCount} items · ` : ''}
                    {formatByteCount(meta.size)}
                  </>
                )}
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
                  <span>{formatExpiryRemaining(meta.expiresAt)}</span>
                </span>

                {meta.singleUse && (
                  <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-medium ab-badge-warning">
                    <Sparkles className="w-3 h-3" />
                    <span>Single-use</span>
                  </span>
                )}

                {!meta.autoAccept && (
                  <span
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-medium"
                    style={{
                      background: 'var(--surface-alt)',
                      border: '1px solid var(--border)',
                      color: 'var(--text-secondary)',
                    }}
                  >
                    <ShieldCheck className="w-3 h-3" />
                    <span>Host approval</span>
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
                    <span>
                      Enter the 4-digit PIN to unlock this {isReceiveMode ? 'upload dropbox' : 'download'}
                    </span>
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
              ) : pendingApproval ? (
                <div className="py-4 flex flex-col items-center text-center gap-3">
                  <Loader2 className="w-7 h-7 animate-spin text-blue-500" />
                  <div className="space-y-1">
                    <p className="text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>
                      Waiting for host approval…
                    </p>
                    <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                      {pendingApproval.action === 'upload' ? 'Uploading' : 'Downloading'}: {pendingApproval.label}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setPendingApproval(null)}
                    className="ab-btn ab-btn-ghost h-8 px-3.5 text-xs mt-1"
                  >
                    Cancel request
                  </button>
                </div>
              ) : isReceiveMode ? (
                <div className="flex flex-col gap-3.5">
                  <input
                    ref={fileInputRef}
                    type="file"
                    multiple
                    className="hidden"
                    onChange={(e) => {
                      if (e.target.files) {
                        appendSelectedFiles(e.target.files);
                      }
                      e.target.value = '';
                    }}
                  />

                  <div
                    role="button"
                    tabIndex={0}
                    onClick={() => fileInputRef.current?.click()}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        fileInputRef.current?.click();
                      }
                    }}
                    onDragOver={(e) => {
                      e.preventDefault();
                      setIsDragging(true);
                    }}
                    onDragLeave={() => setIsDragging(false)}
                    onDrop={(e) => {
                      e.preventDefault();
                      setIsDragging(false);
                      if (e.dataTransfer.files) {
                        appendSelectedFiles(e.dataTransfer.files);
                      }
                    }}
                    className={`rounded-xl p-6 text-center cursor-pointer transition-colors ${
                      isDragging ? 'border-blue-500 bg-blue-500/10' : ''
                    }`}
                    style={{
                      background: isDragging ? undefined : 'var(--surface)',
                      border: `1.5px dashed ${isDragging ? '#3b82f6' : 'var(--border)'}`,
                    }}
                  >
                    <Upload className="w-6 h-6 mx-auto mb-2" style={{ color: 'var(--text-secondary)' }} />
                    <p className="text-xs font-semibold" style={{ color: 'var(--text-primary)' }}>
                      Drop files here or click to choose
                    </p>
                    <p className="text-[11px] mt-1" style={{ color: 'var(--text-tertiary)' }}>
                      Files are saved directly to an isolated drop folder on the host
                    </p>
                  </div>

                  {selectedFiles.length > 0 && (
                    <div
                      className="rounded-xl overflow-hidden divide-y max-h-48 overflow-y-auto"
                      style={{
                        background: 'var(--surface)',
                        border: '1px solid var(--border)',
                        borderColor: 'var(--border)',
                      }}
                    >
                      {selectedFiles.map((file, idx) => (
                        <div
                          key={`${file.name}-${file.size}-${idx}`}
                          className="px-3 py-2 flex items-center justify-between gap-2 text-xs"
                          style={{ borderColor: 'var(--border)' }}
                        >
                          <div className="min-w-0 flex items-center gap-2">
                            <FileText className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--text-tertiary)' }} />
                            <span className="truncate font-medium" style={{ color: 'var(--text-primary)' }}>
                              {file.name}
                            </span>
                            <span className="font-mono text-[11px] shrink-0" style={{ color: 'var(--text-tertiary)' }}>
                              {formatByteCount(file.size)}
                            </span>
                          </div>
                          <button
                            type="button"
                            onClick={() => removeSelectedFile(idx)}
                            aria-label={`Remove ${file.name}`}
                            className="p-1 rounded-md hover:bg-black/5 dark:hover:bg-white/10"
                            style={{ color: 'var(--text-tertiary)' }}
                          >
                            <X className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}

                  <button
                    type="button"
                    disabled={selectedFiles.length === 0 || isUploading || isRequestingAccess}
                    onClick={handleUploadAction}
                    className="ab-btn ab-btn-primary w-full h-11 text-sm disabled:opacity-50"
                  >
                    {isUploading || isRequestingAccess ? (
                      <Loader2 className="w-4 h-4 animate-spin" />
                    ) : (
                      <Upload className="w-4 h-4" />
                    )}
                    <span>
                      {isUploading
                        ? 'Uploading…'
                        : selectedFiles.length > 0
                          ? `Send ${selectedFiles.length} ${selectedFiles.length === 1 ? 'file' : 'files'} (${formatByteCount(totalSelectedUploadSize)})`
                          : 'Select files to send'}
                    </span>
                  </button>

                  {approvalFeedback && (
                    <p role="alert" className="text-xs font-medium text-center" style={{ color: 'var(--status-danger-text)' }}>
                      {approvalFeedback}
                    </p>
                  )}

                  {uploadError && (
                    <p role="alert" className="text-xs font-medium text-center" style={{ color: 'var(--status-danger-text)' }}>
                      {uploadError}
                    </p>
                  )}

                  {uploadDoneCount !== null && (
                    <div
                      className="flex items-center justify-center gap-1.5 text-xs font-medium"
                      style={{ color: 'var(--status-success-text)' }}
                    >
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      <span>
                        Uploaded {uploadDoneCount} {uploadDoneCount === 1 ? 'file' : 'files'} to host vault
                        {meta.singleUse ? ' · Single-use link completed' : ''}
                      </span>
                    </div>
                  )}
                </div>
              ) : (
                <div className="flex flex-col gap-3">
                  {isBundle && (
                    <div
                      className="rounded-xl overflow-hidden divide-y max-h-60 overflow-y-auto"
                      style={{
                        background: 'var(--surface)',
                        border: '1px solid var(--border)',
                      }}
                    >
                      {meta.items.map((item) => (
                        <div
                          key={item.index}
                          className="px-3.5 py-2.5 flex items-center justify-between gap-3"
                          style={{ borderColor: 'var(--border)' }}
                        >
                          <div className="min-w-0 flex items-center gap-2.5">
                            {item.isDirectory ? (
                              <FolderArchive className="w-4 h-4 text-amber-500 shrink-0" />
                            ) : (
                              <FileText className="w-4 h-4 shrink-0" style={{ color: 'var(--accent)' }} />
                            )}
                            <div className="min-w-0">
                              <div className="text-xs font-medium truncate" style={{ color: 'var(--text-primary)' }}>
                                {item.name}
                              </div>
                              <div className="text-[11px] font-mono tabular-nums" style={{ color: 'var(--text-tertiary)' }}>
                                {item.isDirectory && item.fileCount !== null ? `${item.fileCount} items · ` : ''}
                                {formatByteCount(item.size)}
                              </div>
                            </div>
                          </div>
                          <button
                            type="button"
                            disabled={isRequestingAccess}
                            onClick={() => handleDownloadAction(item.index)}
                            className="ab-btn ab-btn-ghost h-7 px-2.5 text-[11px] shrink-0"
                            aria-label={`Download ${item.name}`}
                          >
                            <Download className="w-3 h-3" />
                            <span>Download</span>
                          </button>
                        </div>
                      ))}
                    </div>
                  )}

                  <button
                    type="button"
                    disabled={isRequestingAccess}
                    onClick={() => handleDownloadAction(null)}
                    className="ab-btn ab-btn-primary w-full h-11 text-sm"
                  >
                    {isRequestingAccess ? (
                      <Loader2 className="w-4 h-4 animate-spin" />
                    ) : (
                      <Download className="w-4 h-4" />
                    )}
                    <span>
                      {isBundle
                        ? `Download All (${meta.items.length} items ZIP)`
                        : meta.isDirectory
                          ? 'Download ZIP'
                          : 'Download'}
                    </span>
                  </button>

                  {approvalFeedback && (
                    <p role="alert" className="text-xs font-medium text-center" style={{ color: 'var(--status-danger-text)' }}>
                      {approvalFeedback}
                    </p>
                  )}

                  {downloadStarted && (
                    <div
                      className="flex items-center justify-center gap-1.5 text-xs font-medium"
                      style={{ color: 'var(--status-success-text)' }}
                    >
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      <span>
                        {meta.singleUse
                          ? 'Download started · This single-use link is now used'
                          : `Download started (${downloadStarted})`}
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
        Direct LAN transfer · {isReceiveMode ? 'Uploads only · Vault contents stay private' : 'Access scoped strictly to shared items'}
      </p>
    </div>
  );
};
