import React, { useCallback, useId, useMemo, useState } from 'react';
import { X, Copy, Check, Info, Link2, Inbox } from 'lucide-react';
import type { ServerInfo } from '../hooks/useWebSocket';
import {
  filterPendingShareRequests,
  formatShareCountdown,
  type PendingShareRequest,
  type ShareLinkRecord,
  type ShareLinkRevokeResult,
  type ShareRequestDecisionResult,
} from '../hooks/useShareLinks';
import {
  useAdaptiveCountdown,
  type CountdownTarget,
} from '../hooks/useAdaptiveCountdown';
import { useShareLinksContext } from '../hooks/useShareLinksContext';
import { AccessibleModal } from './AccessibleModal';
import { M3DocumentIcon, M3FolderIcon } from './M3Icons';
import { ShareRequestCard } from './ShareRequestCard';
import { copyToClipboard } from '../utils/clipboard';
import { serverOrigin } from '../utils/serverUrl';
import { useTranslation } from '../i18n';

interface ActiveLinksDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  links?: ShareLinkRecord[];
  serverInfo?: ServerInfo | null;
  onEditLink: (link: ShareLinkRecord) => void;
  onRevokeLink?: (id: string) => Promise<boolean | ShareLinkRevokeResult>;
  onDecideRequest?: (
    linkId: string,
    requestId: string,
    decision: 'accept' | 'decline'
  ) => Promise<boolean | ShareRequestDecisionResult>;
  decidingRequestId?: string | null;
  showToast?: (msg: string) => void;
}

export interface ActiveLinkCardProps {
  item: ShareLinkRecord;
  countdown: string;
  pendingRequests: readonly PendingShareRequest[];
  isCopied: boolean;
  isRevoking: boolean;
  decidingRequestId: string | null;
  onCopyUrl: (item: ShareLinkRecord) => void;
  onEditLink: (item: ShareLinkRecord) => void;
  onRevokeLink: (item: ShareLinkRecord) => void;
  onDecideRequest: (linkId: string, requestId: string, decision: 'accept' | 'decline') => void;
}

function areActiveLinkCardPropsEqual(
  prev: ActiveLinkCardProps,
  next: ActiveLinkCardProps
): boolean {
  if (
    prev.item !== next.item ||
    prev.countdown !== next.countdown ||
    prev.isCopied !== next.isCopied ||
    prev.isRevoking !== next.isRevoking ||
    prev.decidingRequestId !== next.decidingRequestId ||
    prev.onCopyUrl !== next.onCopyUrl ||
    prev.onEditLink !== next.onEditLink ||
    prev.onRevokeLink !== next.onRevokeLink ||
    prev.onDecideRequest !== next.onDecideRequest
  ) {
    return false;
  }
  if (prev.pendingRequests.length !== next.pendingRequests.length) {
    return false;
  }
  for (let i = 0; i < prev.pendingRequests.length; i += 1) {
    if (prev.pendingRequests[i] !== next.pendingRequests[i]) {
      return false;
    }
  }
  return true;
}

export const ActiveLinkCard = React.memo<ActiveLinkCardProps>(function ActiveLinkCard({
  item,
  countdown,
  pendingRequests,
  isCopied,
  isRevoking,
  decidingRequestId,
  onCopyUrl,
  onEditLink,
  onRevokeLink,
  onDecideRequest,
}) {
  const { t } = useTranslation();
  const isReceive = item.mode === 'receive';
  const countValue = isReceive ? item.uploadCount : item.downloadCount;
  const countLabel = isReceive
    ? countValue === 1
      ? 'upload'
      : 'uploads'
    : countValue === 1
      ? 'download'
      : 'downloads';

  return (
    <article
      className="rounded-xl p-4 transition-colors space-y-3"
      style={{
        background: 'var(--surface)',
        border: '1px solid var(--border)',
      }}
    >
      <div className="flex items-start gap-3 min-w-0">
        <div
          className="w-9 h-9 rounded-xl flex items-center justify-center shrink-0"
          style={
            isReceive
              ? {
                  background: 'rgba(16, 185, 129, 0.12)',
                  border: '1px solid rgba(16, 185, 129, 0.25)',
                  color: 'var(--status-success-text)',
                }
              : {
                  background: 'var(--accent-soft)',
                  border: '1px solid var(--border)',
                }
          }
        >
          {isReceive ? (
            <Inbox className="w-4 h-4" aria-hidden="true" />
          ) : item.isDirectory ? (
            <M3FolderIcon className="w-4 h-4 text-amber-500 shrink-0" />
          ) : (
            <M3DocumentIcon
              className="w-4 h-4 shrink-0"
              style={{ color: 'var(--accent)' }}
            />
          )}
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 min-w-0">
            <h3
              className="text-sm font-semibold truncate"
              style={{ color: 'var(--text-primary)' }}
              title={isReceive ? item.name : item.path}
            >
              {item.name}
            </h3>
            {isReceive && (
              <span
                className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold shrink-0"
                style={{
                  background: 'rgba(16, 185, 129, 0.12)',
                  border: '1px solid rgba(16, 185, 129, 0.25)',
                  color: 'var(--status-success-text)',
                }}
              >
                Receive
              </span>
            )}
          </div>

          <p
            className="text-xs leading-relaxed mt-0.5"
            style={{ color: 'var(--text-secondary)' }}
          >
            Expires in{' '}
            <span
              className="font-mono tabular-nums font-medium"
              style={{ color: 'var(--text-primary)' }}
            >
              {countdown}
            </span>
            {item.requirePin ? ' · 4-digit PIN' : ''}
            {item.singleUse ? ' · Single-use' : ''}
            {' · '}
            <span
              className="font-mono tabular-nums font-medium"
              style={{ color: 'var(--text-primary)' }}
            >
              {typeof item.maxDownloads === 'number' && item.maxDownloads > 1
                ? `${countValue}/${item.maxDownloads}`
                : countValue}
            </span>{' '}
            {countLabel}
          </p>
        </div>
      </div>

      {pendingRequests.length > 0 && (
        <div
          role="group"
          className="space-y-2"
          aria-label={t('shareLink.pendingRequestsFor', { name: item.name })}
        >
          {pendingRequests.map((reqItem) => {
            const isDeciding = decidingRequestId === reqItem.id;
            return (
              <ShareRequestCard
                key={reqItem.id}
                request={reqItem}
                variant="drawer"
                isDeciding={isDeciding}
                onDecide={(decision) => onDecideRequest(item.id, reqItem.id, decision)}
              />
            );
          })}
        </div>
      )}

      <div
        className="flex items-center gap-2 pt-2.5"
        style={{ borderTop: '1px solid var(--border)' }}
      >
        <button
          type="button"
          onClick={() => onCopyUrl(item)}
          className="apple-press flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition-colors"
          style={{
            background: 'var(--surface-alt)',
            border: '1px solid var(--border)',
            color: 'var(--text-primary)',
          }}
        >
          {isCopied ? (
            <>
              <Check className="w-3.5 h-3.5" />
              <span>{t('common.copied')}</span>
            </>
          ) : (
            <>
              <Copy className="w-3.5 h-3.5" />
              <span>{t('shareLink.copyUrl')}</span>
            </>
          )}
        </button>
        <button
          type="button"
          onClick={() => onEditLink(item)}
          className="apple-press px-3 py-1.5 rounded-lg text-xs font-medium transition-colors"
          style={{
            background: 'var(--surface-alt)',
            border: '1px solid var(--border)',
            color: 'var(--text-primary)',
          }}
        >
          {t('common.edit')}
        </button>
        <button
          type="button"
          disabled={isRevoking}
          onClick={() => onRevokeLink(item)}
          className="apple-press px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors hover:bg-rose-500/10 disabled:opacity-50"
          style={{ color: 'var(--status-danger-text)' }}
        >
          {isRevoking ? t('common.loading') : t('shareLink.revokeLink')}
        </button>
      </div>
    </article>
  );
}, areActiveLinkCardPropsEqual);

export const ActiveLinksDrawer: React.FC<ActiveLinksDrawerProps> = ({
  isOpen,
  onClose,
  links,
  serverInfo,
  onEditLink,
  onRevokeLink,
  onDecideRequest,
  decidingRequestId,
  showToast,
}) => {
  const { t } = useTranslation();
  const titleId = useId();
  const {
    links: contextLinks,
    decidingShareRequestId: contextDecidingRequestId,
    revokeShareLink,
    decideShareRequest,
  } = useShareLinksContext();
  const resolvedLinks = links ?? contextLinks;
  const effectiveDecidingRequestId =
    decidingRequestId !== undefined ? decidingRequestId : contextDecidingRequestId;
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [localDecidingRequestId, setLocalDecidingRequestId] = useState<string | null>(null);

  const countdownTargets = useMemo<CountdownTarget[]>(() => {
    const targets: CountdownTarget[] = [];
    for (const link of resolvedLinks) {
      if (link.revoked) continue;
      targets.push({ expiresAt: link.expiresAt, format: 'compact' });
      if (Array.isArray(link.pendingRequests)) {
        for (const req of link.pendingRequests) {
          if (req.status && req.status !== 'pending') continue;
          targets.push({ expiresAt: req.expiresAt, format: 'expiry' });
        }
      }
    }
    return targets;
  }, [resolvedLinks]);

  const { nowMs } = useAdaptiveCountdown({
    targets: countdownTargets,
    enabled: isOpen,
  });

  const baseOrigin = serverInfo
    ? `http://${serverInfo.primaryIp}:${serverInfo.port}`
    : typeof window !== 'undefined'
      ? serverOrigin()
      : '';

  const activeLinks = useMemo(
    () => resolvedLinks.filter((item) => !item.revoked && item.expiresAt > nowMs),
    [resolvedLinks, nowMs]
  );

  const handleCopyUrl = useCallback(
    async (item: ShareLinkRecord) => {
      const fullUrl = `${baseOrigin}${item.sharePath}`;
      const ok = await copyToClipboard(fullUrl);
      if (ok) {
        setCopiedId(item.id);
        showToast?.(t('common.copied'));
        setTimeout(() => {
          setCopiedId((curr) => (curr === item.id ? null : curr));
        }, 1600);
      }
    },
    [baseOrigin, showToast, t]
  );

  const handleRevoke = useCallback(
    async (item: ShareLinkRecord) => {
      setRevokingId(item.id);
      try {
        if (onRevokeLink) {
          const result = await onRevokeLink(item.id);
          const ok = typeof result === 'boolean' ? result : result.ok;
          if (ok) {
            showToast?.(t('shareLink.revoked'));
          } else {
            const errorMsg =
              typeof result === 'object' && result?.error
                ? result.error
                : 'Could not revoke share link';
            showToast?.(errorMsg);
          }
        } else {
          await revokeShareLink(item.id, { showToast });
        }
      } finally {
        setRevokingId((curr) => (curr === item.id ? null : curr));
      }
    },
    [onRevokeLink, revokeShareLink, showToast, t]
  );

  const handleRequestDecision = useCallback(
    async (linkId: string, requestId: string, decision: 'accept' | 'decline') => {
      if (onDecideRequest) {
        setLocalDecidingRequestId(requestId);
        try {
          await onDecideRequest(linkId, requestId, decision);
        } finally {
          setLocalDecidingRequestId((curr) => (curr === requestId ? null : curr));
        }
        return;
      }
      await decideShareRequest(linkId, requestId, decision, { showToast });
    },
    [decideShareRequest, onDecideRequest, showToast]
  );

  const handleCopyCardUrl = useCallback(
    (item: ShareLinkRecord) => {
      void handleCopyUrl(item);
    },
    [handleCopyUrl]
  );

  const handleRevokeCard = useCallback(
    (item: ShareLinkRecord) => {
      void handleRevoke(item);
    },
    [handleRevoke]
  );

  const handleDecideCardRequest = useCallback(
    (linkId: string, requestId: string, decision: 'accept' | 'decline') => {
      void handleRequestDecision(linkId, requestId, decision);
    },
    [handleRequestDecision]
  );

  return (
    <AccessibleModal
      isOpen={isOpen}
      onClose={onClose}
      role="dialog"
      ariaLabelledBy={titleId}
      barePanel
      wrapperClassName="fixed inset-0 z-[70] flex justify-end"
      backdropClassName="!bg-black/25 dark:!bg-black/50 !backdrop-blur-[2px]"
      className="w-full max-w-[380px] sm:w-[400px] h-full"
      panelInitial={{ x: '100%' }}
      panelAnimate={{ x: 0 }}
      panelExit={{ x: '100%' }}
      panelTransition={{ type: 'spring', stiffness: 420, damping: 38 }}
      backdropTransition={{ duration: 0.18 }}
    >
      {/* Slide-over Drawer Panel */}
      <div
        className="h-full w-full flex flex-col justify-between shadow-2xl overflow-hidden border-s"
        style={{
          background: 'var(--surface)',
          borderColor: 'var(--border)',
          color: 'var(--text-primary)',
        }}
      >
        {/* Header + Scrollable Link Cards */}
        <div className="flex-1 overflow-y-auto p-5 sm:p-6">
          <div className="flex items-start justify-between gap-3 mb-5">
            <div>
              <h2
                id={titleId}
                className="font-display text-base font-semibold tracking-tight"
                style={{ color: 'var(--text-primary)' }}
              >
                {t('fileTransfer.activeLinks')} ({activeLinks.length})
              </h2>
                  <div className="flex items-center gap-1.5 mt-1">
                    <span className="w-2 h-2 rounded-full bg-emerald-500" aria-hidden="true" />
                    <span
                      className="text-xs font-medium"
                      style={{ color: 'var(--status-success-text)' }}
                    >
                      {t('common.active')}
                    </span>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={onClose}
                  aria-label={t('shareLink.closeDrawer')}
                  className="apple-press w-8 h-8 rounded-lg flex items-center justify-center transition-colors hover:bg-black/5 dark:hover:bg-white/10"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              {activeLinks.length === 0 ? (
                <div
                  className="rounded-xl p-6 text-center flex flex-col items-center gap-2.5"
                  style={{
                    background: 'var(--surface-alt)',
                    border: '1px solid var(--border)',
                  }}
                >
                  <div
                    className="w-10 h-10 rounded-xl flex items-center justify-center"
                    style={{ background: 'var(--surface)', border: '1px solid var(--border)' }}
                  >
                    <Link2 className="w-5 h-5" style={{ color: 'var(--text-tertiary)' }} />
                  </div>
                  <p className="text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>
                    {t('shareLink.noActiveLinks')}
                  </p>
                  <p className="text-xs leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                    Click the link icon on any file or folder in the vault to configure and create a share link.
                  </p>
                </div>
              ) : (
                <div className="space-y-3.5">
                  {activeLinks.map((item) => {
                    const countdown = formatShareCountdown(item.expiresAt, nowMs);
                    const pendingRequests = filterPendingShareRequests(item.pendingRequests, nowMs);
                    const cardDecidingRequestId =
                      pendingRequests.find(
                        (req) =>
                          req.id === effectiveDecidingRequestId || req.id === localDecidingRequestId
                      )?.id ?? null;

                    return (
                      <ActiveLinkCard
                        key={item.id}
                        item={item}
                        countdown={countdown}
                        pendingRequests={pendingRequests}
                        isCopied={copiedId === item.id}
                        isRevoking={revokingId === item.id}
                        decidingRequestId={cardDecidingRequestId}
                        onCopyUrl={handleCopyCardUrl}
                        onEditLink={onEditLink}
                        onRevokeLink={handleRevokeCard}
                        onDecideRequest={handleDecideCardRequest}
                      />
                    );
                  })}
                </div>
              )}
            </div>

            {/* Bottom Helper Note */}
            <div className="p-5 sm:p-6 pt-0">
              <div
                className="rounded-lg p-3 flex items-start gap-2.5"
                style={{
                  background: 'var(--surface-alt)',
                  border: '1px solid var(--border)',
                }}
              >
                <Info
                  className="w-4 h-4 shrink-0 mt-0.5"
                  style={{ color: 'var(--text-secondary)' }}
                />
                <p className="text-xs leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                  Changes sync immediately to open guest share pages.
                </p>
              </div>
            </div>
      </div>
    </AccessibleModal>
  );
};
