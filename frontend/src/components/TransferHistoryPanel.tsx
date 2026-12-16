import React, { useState, useMemo, useEffect } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import {
  ArrowUpRight,
  ArrowDownLeft,
  Download,
  FolderOpen,
  Info,
  Trash2,
  Clock,
  X,
  FolderArchive,
  FileText,
  Lock,
  Archive,
} from 'lucide-react';
import type { TransferHistoryEntry, ServerInfo } from '../hooks/useWebSocket';
import { ConfirmModal } from './ConfirmModal';
import { formatByteCount, formatDurationMs } from '../utils/formatDuration';

interface TransferHistoryPanelProps {
  entries: TransferHistoryEntry[];
  serverInfo?: ServerInfo | null;
  isMac: boolean;
  isWindows?: boolean;
  onDownload: (url: string, filename: string, fileSize?: number) => void;
  onReveal: (relativePath: string) => void;
  onRemoveEntry: (id: string) => Promise<boolean>;
  onClearHistory: () => Promise<boolean>;
  onClose?: () => void;
}

type HistoryFilter = 'all' | 'upload' | 'download';

function formatRelativeTimestamp(ts: number): string {
  const diffMs = Math.max(0, Date.now() - ts);
  const secs = Math.floor(diffMs / 1000);
  if (secs < 10) return 'Just now';
  if (secs < 60) return `${secs}s ago`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const d = new Date(ts);
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function formatFullTimestamp(ts: number): string {
  try {
    return new Date(ts).toLocaleString();
  } catch {
    return '';
  }
}

export const TransferHistoryPanel: React.FC<TransferHistoryPanelProps> = ({
  entries,
  serverInfo,
  isMac,
  isWindows = false,
  onDownload,
  onReveal,
  onRemoveEntry,
  onClearHistory,
  onClose,
}) => {
  const [filter, setFilter] = useState<HistoryFilter>('all');
  const [detailEntry, setDetailEntry] = useState<TransferHistoryEntry | null>(null);
  const [showClearConfirm, setShowClearConfirm] = useState(false);
  const [removingId, setRemovingId] = useState<string | null>(null);

  const canRevealOnHost = Boolean(serverInfo?.isHost || isMac || isWindows || serverInfo?.isWindows);
  const revealLabel = isWindows || serverInfo?.isWindows || serverInfo?.platform === 'win32'
    ? 'Reveal in Explorer'
    : isMac || serverInfo?.isMac || serverInfo?.platform === 'darwin'
    ? 'Reveal in Finder'
    : 'Reveal in Folder';

  const uploadCount = useMemo(() => entries.filter((e) => e.direction === 'upload').length, [entries]);
  const downloadCount = useMemo(() => entries.filter((e) => e.direction === 'download').length, [entries]);

  const filteredEntries = useMemo(() => {
    if (filter === 'all') return entries;
    return entries.filter((e) => e.direction === filter);
  }, [entries, filter]);

  useEffect(() => {
    if (!detailEntry) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setDetailEntry(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [detailEntry]);

  return (
    <div
      className="rounded-2xl overflow-hidden"
      style={{ background: 'var(--surface)', border: '1px solid var(--border)' }}
    >
      {/* Panel Header */}
      <div
        className="px-3.5 sm:px-4 py-3 flex flex-wrap items-center justify-between gap-2.5"
        style={{ background: 'var(--surface-alt)', borderBottom: '1px solid var(--border)' }}
      >
        <div className="flex items-center gap-2 min-w-0">
          <Clock className="w-4 h-4 shrink-0" style={{ color: 'var(--accent)' }} />
          <h4 className="font-display text-xs sm:text-sm font-bold tracking-tight" style={{ color: 'var(--text-primary)' }}>
            Transfer History
          </h4>
          <span
            className="text-[11px] font-mono tabular-nums px-1.5 py-0.5 rounded-full"
            style={{ background: 'var(--surface)', color: 'var(--text-tertiary)', border: '1px solid var(--border)' }}
          >
            {entries.length}
          </span>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          {/* Direction Filter Pills */}
          <div
            className="flex items-center p-0.5 rounded-lg"
            style={{ background: 'var(--surface)', border: '1px solid var(--border)' }}
          >
            {(
              [
                { id: 'all', label: `All (${entries.length})` },
                { id: 'upload', label: `Uploads (${uploadCount})` },
                { id: 'download', label: `Downloads (${downloadCount})` },
              ] as { id: HistoryFilter; label: string }[]
            ).map((tab) => {
              const active = filter === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setFilter(tab.id)}
                  className="px-2 py-1 rounded-md text-[11px] font-medium transition-colors"
                  style={{
                    background: active ? 'var(--accent-soft)' : 'transparent',
                    color: active ? 'var(--accent)' : 'var(--text-tertiary)',
                  }}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>

          {entries.length > 0 && (
            <button
              type="button"
              onClick={() => setShowClearConfirm(true)}
              className="apple-press inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-semibold text-rose-500 hover:bg-rose-500/10 transition-colors"
              title="Clear transfer history without deleting vault files"
            >
              <Trash2 className="w-3.5 h-3.5" />
              <span>Clear</span>
            </button>
          )}

          {onClose && (
            <button
              type="button"
              onClick={onClose}
              className="apple-press w-7 h-7 rounded-lg flex items-center justify-center transition-colors"
              style={{ color: 'var(--text-tertiary)' }}
              aria-label="Close transfer history"
              title="Close transfer history"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>
      </div>

      {/* History Rows */}
      {filteredEntries.length === 0 ? (
        <div className="py-8 px-4 text-center">
          <p className="text-xs sm:text-sm font-medium" style={{ color: 'var(--text-secondary)' }}>
            {entries.length === 0 ? 'No transfers recorded yet' : `No ${filter} entries`}
          </p>
          <p className="text-[11px] mt-1" style={{ color: 'var(--text-tertiary)' }}>
            Completed uploads and downloads appear here and stay saved across reloads
          </p>
        </div>
      ) : (
        <div className="max-h-80 overflow-y-auto divide-y" style={{ borderColor: 'var(--border)' }}>
          {filteredEntries.map((entry) => {
            const isUpload = entry.direction === 'upload';
            const inVault = Boolean(entry.existsInVault);
            const canDownload = inVault && Boolean(entry.downloadPath);
            const canReveal = canRevealOnHost && inVault && Boolean(entry.relativePath);
            const isPrivate = Array.isArray(entry.recipientIds) && entry.recipientIds.length > 0;
            const downloadFilename = entry.isDirectory && !entry.name.endsWith('.zip')
              ? `${entry.name}.zip`
              : entry.name;

            return (
              <div
                key={entry.id}
                className="px-3.5 sm:px-4 py-2.5 flex items-center justify-between gap-2.5 transition-colors"
                style={{ borderColor: 'var(--border)' }}
              >
                <div className="flex items-center gap-2.5 min-w-0 flex-1">
                  {/* Direction Icon */}
                  <div
                    className={`w-8 h-8 rounded-lg flex items-center justify-center shrink-0 ${
                      isUpload
                        ? 'bg-emerald-500/10 text-emerald-500'
                        : 'bg-indigo-500/10 text-indigo-500'
                    }`}
                    title={isUpload ? 'Uploaded to vault' : 'Downloaded from vault'}
                  >
                    {isUpload ? (
                      <ArrowUpRight className="w-4 h-4" />
                    ) : (
                      <ArrowDownLeft className="w-4 h-4" />
                    )}
                  </div>

                  {/* Primary & Metadata */}
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 min-w-0">
                      {entry.isDirectory ? (
                        <FolderArchive className="w-3.5 h-3.5 text-amber-500 shrink-0" />
                      ) : (
                        <FileText className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--text-tertiary)' }} />
                      )}
                      <p
                        className="font-display text-xs sm:text-sm font-semibold truncate"
                        style={{ color: inVault ? 'var(--text-primary)' : 'var(--text-secondary)' }}
                        title={entry.name}
                      >
                        {entry.name}
                      </p>
                      {isPrivate && (
                        <span
                          className="inline-flex items-center gap-0.5 text-[10px] font-mono px-1.5 py-0.5 rounded-full shrink-0"
                          style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
                          title="Private targeted transfer"
                        >
                          <Lock className="w-2.5 h-2.5" />
                          <span>Private</span>
                        </span>
                      )}
                      {!inVault && (
                        <span
                          className="inline-flex items-center gap-0.5 text-[10px] font-mono px-1.5 py-0.5 rounded-full shrink-0"
                          style={{ background: 'var(--surface-alt)', color: 'var(--text-tertiary)', border: '1px solid var(--border)' }}
                          title="Item is no longer in the shared vault"
                        >
                          <Archive className="w-2.5 h-2.5" />
                          <span>Archived</span>
                        </span>
                      )}
                    </div>

                    <div
                      className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] font-mono tabular-nums mt-0.5"
                      style={{ color: 'var(--text-tertiary)' }}
                    >
                      <span style={{ color: isUpload ? 'var(--success)' : 'var(--accent)' }}>
                        {isUpload ? 'Sent' : 'Received'}
                      </span>
                      <span>·</span>
                      <span className="truncate max-w-[140px]" title={entry.peerName}>
                        {entry.peerName}
                      </span>
                      <span>·</span>
                      <span>{formatByteCount(entry.size)}</span>
                      {entry.fileCount && entry.fileCount > 1 ? (
                        <>
                          <span>·</span>
                          <span>{entry.fileCount} items</span>
                        </>
                      ) : null}
                      <span>·</span>
                      <span title={formatFullTimestamp(entry.timestamp)}>
                        {formatRelativeTimestamp(entry.timestamp)}
                      </span>
                      {entry.speedMBs && entry.speedMBs > 0 ? (
                        <>
                          <span>·</span>
                          <span style={{ color: 'var(--text-secondary)' }}>{entry.speedMBs} MB/s</span>
                        </>
                      ) : null}
                    </div>
                  </div>
                </div>

                {/* Per-Entry Actions */}
                <div className="flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    disabled={!canDownload}
                    onClick={() => {
                      if (canDownload && entry.downloadPath) {
                        onDownload(entry.downloadPath, downloadFilename, entry.size);
                      }
                    }}
                    className="apple-press w-7 h-7 sm:w-8 sm:h-8 rounded-lg flex items-center justify-center transition-colors disabled:opacity-35 disabled:cursor-not-allowed"
                    style={{ color: canDownload ? 'var(--accent)' : 'var(--text-tertiary)' }}
                    title={canDownload ? `Download ${entry.name}` : 'No longer available in vault'}
                    aria-label={canDownload ? `Download ${entry.name}` : 'Download unavailable'}
                  >
                    <Download className="w-3.5 h-3.5 sm:w-4 sm:h-4" />
                  </button>

                  {canRevealOnHost && (
                    <button
                      type="button"
                      disabled={!canReveal}
                      onClick={() => {
                        if (canReveal && entry.relativePath) {
                          onReveal(entry.relativePath);
                        }
                      }}
                      className="apple-press hidden sm:flex w-8 h-8 rounded-lg items-center justify-center transition-colors disabled:opacity-35 disabled:cursor-not-allowed"
                      style={{ color: 'var(--text-secondary)' }}
                      title={canReveal ? revealLabel : 'File no longer in vault'}
                      aria-label={canReveal ? revealLabel : 'Reveal unavailable'}
                    >
                      <FolderOpen className="w-4 h-4" />
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => setDetailEntry(entry)}
                    className="apple-press w-7 h-7 sm:w-8 sm:h-8 rounded-lg flex items-center justify-center transition-colors"
                    style={{ color: 'var(--text-secondary)' }}
                    title="Transfer details"
                    aria-label={`Details for ${entry.name}`}
                  >
                    <Info className="w-3.5 h-3.5 sm:w-4 sm:h-4" />
                  </button>

                  <button
                    type="button"
                    disabled={removingId === entry.id}
                    onClick={async () => {
                      setRemovingId(entry.id);
                      try {
                        await onRemoveEntry(entry.id);
                      } finally {
                        setRemovingId(null);
                      }
                    }}
                    className="apple-press w-7 h-7 sm:w-8 sm:h-8 rounded-lg flex items-center justify-center text-[#9CA3AF] hover:text-rose-500 transition-colors disabled:opacity-40"
                    title="Remove from history"
                    aria-label={`Remove ${entry.name} from history`}
                  >
                    <Trash2 className="w-3.5 h-3.5 sm:w-4 sm:h-4" />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Details Modal */}
      <AnimatePresence>
        {detailEntry && (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setDetailEntry(null)}
              className="bento-modal-backdrop"
            />
            <motion.div
              initial={{ opacity: 0, scale: 0.95, y: 10 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.95, y: 10 }}
              transition={{ type: 'spring', stiffness: 420, damping: 32 }}
              className="bento-modal max-w-md w-full p-5 sm:p-6"
            >
              <div className="flex items-start justify-between gap-3 mb-4">
                <div className="min-w-0">
                  <span
                    className="text-[10px] font-mono font-bold uppercase tracking-wider px-2 py-0.5 rounded-full inline-block mb-1.5"
                    style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
                  >
                    {detailEntry.direction === 'upload' ? 'Upload Record' : 'Download Record'}
                  </span>
                  <h3
                    className="font-display text-sm sm:text-base font-bold break-all"
                    style={{ color: 'var(--text-primary)' }}
                  >
                    {detailEntry.name}
                  </h3>
                </div>
                <button
                  type="button"
                  onClick={() => setDetailEntry(null)}
                  className="apple-press p-1.5 rounded-full"
                  style={{ color: 'var(--text-tertiary)' }}
                  aria-label="Close details"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <dl className="space-y-2 text-xs">
                <div className="flex justify-between gap-3 py-1.5 border-b" style={{ borderColor: 'var(--border)' }}>
                  <dt style={{ color: 'var(--text-tertiary)' }}>Peer Device</dt>
                  <dd className="font-medium text-right" style={{ color: 'var(--text-primary)' }}>{detailEntry.peerName}</dd>
                </div>
                <div className="flex justify-between gap-3 py-1.5 border-b" style={{ borderColor: 'var(--border)' }}>
                  <dt style={{ color: 'var(--text-tertiary)' }}>Size</dt>
                  <dd className="font-mono text-right" style={{ color: 'var(--text-primary)' }}>
                    {formatByteCount(detailEntry.size)}
                    {detailEntry.fileCount && detailEntry.fileCount > 1 ? ` (${detailEntry.fileCount} items)` : ''}
                  </dd>
                </div>
                <div className="flex justify-between gap-3 py-1.5 border-b" style={{ borderColor: 'var(--border)' }}>
                  <dt style={{ color: 'var(--text-tertiary)' }}>Timestamp</dt>
                  <dd className="font-mono text-right" style={{ color: 'var(--text-primary)' }}>{formatFullTimestamp(detailEntry.timestamp)}</dd>
                </div>
                {detailEntry.durationMs ? (
                  <div className="flex justify-between gap-3 py-1.5 border-b" style={{ borderColor: 'var(--border)' }}>
                    <dt style={{ color: 'var(--text-tertiary)' }}>Duration</dt>
                    <dd className="font-mono text-right" style={{ color: 'var(--text-primary)' }}>{formatDurationMs(detailEntry.durationMs)}</dd>
                  </div>
                ) : null}
                {detailEntry.speedMBs ? (
                  <div className="flex justify-between gap-3 py-1.5 border-b" style={{ borderColor: 'var(--border)' }}>
                    <dt style={{ color: 'var(--text-tertiary)' }}>Average Speed</dt>
                    <dd className="font-mono text-right" style={{ color: 'var(--text-primary)' }}>{detailEntry.speedMBs} MB/s</dd>
                  </div>
                ) : null}
                {detailEntry.relativePath ? (
                  <div className="flex justify-between gap-3 py-1.5 border-b" style={{ borderColor: 'var(--border)' }}>
                    <dt style={{ color: 'var(--text-tertiary)' }}>Vault Path</dt>
                    <dd className="font-mono text-right break-all" style={{ color: 'var(--text-primary)' }}>{detailEntry.relativePath}</dd>
                  </div>
                ) : null}
                <div className="flex justify-between gap-3 py-1.5">
                  <dt style={{ color: 'var(--text-tertiary)' }}>Vault Status</dt>
                  <dd className="font-medium text-right" style={{ color: detailEntry.existsInVault ? 'var(--success)' : 'var(--text-tertiary)' }}>
                    {detailEntry.existsInVault ? 'Available in Shared Vault' : 'Archived (removed or bundle)'}
                  </dd>
                </div>
              </dl>

              <div className="mt-5 flex items-center justify-end gap-2">
                {canRevealOnHost && detailEntry.existsInVault && detailEntry.relativePath && (
                  <button
                    type="button"
                    onClick={() => onReveal(detailEntry.relativePath)}
                    className="ab-btn ab-btn-ghost h-8 px-3 text-xs"
                  >
                    <FolderOpen className="w-3.5 h-3.5" />
                    <span>{revealLabel}</span>
                  </button>
                )}
                {detailEntry.existsInVault && detailEntry.downloadPath && (
                  <button
                    type="button"
                    onClick={() => {
                      const dlName = detailEntry.isDirectory && !detailEntry.name.endsWith('.zip')
                        ? `${detailEntry.name}.zip`
                        : detailEntry.name;
                      onDownload(detailEntry.downloadPath!, dlName, detailEntry.size);
                    }}
                    className="ab-btn ab-btn-primary h-8 px-3 text-xs"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>Download</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setDetailEntry(null)}
                  className="ab-btn ab-btn-ghost h-8 px-3 text-xs"
                >
                  Close
                </button>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      {/* Clear History Confirmation Modal */}
      <ConfirmModal
        isOpen={showClearConfirm}
        title="Clear Transfer History?"
        message="This removes all visible entries from your transfer history log. Your files in the Shared Vault will NOT be deleted."
        itemName={`${entries.length} history ${entries.length === 1 ? 'entry' : 'entries'}`}
        itemType="history"
        confirmLabel="Clear History"
        onConfirm={() => {
          onClearHistory();
        }}
        onClose={() => setShowClearConfirm(false)}
      />
    </div>
  );
};
