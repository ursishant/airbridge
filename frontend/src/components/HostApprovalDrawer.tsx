import React, { useId, useMemo, useRef, useState } from 'react';
import { RefreshCw, UserCheck, UserX, X } from 'lucide-react';
import { AccessibleModal } from './AccessibleModal';
import { DeviceIdentityBadge } from './DeviceIdentityBadge';
import {
  formatShortDeviceTag,
  getPairingApprovalCode,
  resolveDeviceCollisionTags,
} from '../utils/verificationCode';
import type { FocusTargetResolver } from '../utils/focusManagement';
import { useTranslation } from '../i18n';

export interface PendingApprovalRequest {
  id: string;
  name: string;
  ip: string;
  requestedAt: number;
}

export interface HostApprovalDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  pendingRequests: PendingApprovalRequest[];
  tlsFingerprint?: string | null;
  isApproving: boolean;
  onResolveRequest: (reqId: string, approved: boolean) => Promise<void> | void;
  fallbackReturnFocusTarget?: FocusTargetResolver;
}

/**
 * Accessible slide-over verification drawer for host connection approvals.
 * Displays the symmetric 6-digit pairing match code alongside device identity,
 * IP address, duplicate-name #XXXX collision badges, and a multi-request queue switcher.
 */
export const HostApprovalDrawer: React.FC<HostApprovalDrawerProps> = ({
  isOpen,
  onClose,
  pendingRequests,
  tlsFingerprint,
  isApproving,
  onResolveRequest,
  fallbackReturnFocusTarget,
}) => {
  const { t } = useTranslation();
  const titleId = useId();
  const approveButtonRef = useRef<HTMLButtonElement | null>(null);
  const [selectedRequestId, setSelectedRequestId] = useState<string | null>(null);

  const collisionTags = useMemo(
    () =>
      resolveDeviceCollisionTags(
        pendingRequests.map((req) => ({ id: req.id, displayName: req.name }))
      ),
    [pendingRequests]
  );

  const activeRequest = useMemo(() => {
    if (pendingRequests.length === 0) return null;
    if (selectedRequestId) {
      const matched = pendingRequests.find((req) => req.id === selectedRequestId);
      if (matched) return matched;
    }
    return pendingRequests[0];
  }, [pendingRequests, selectedRequestId]);

  const activeMatchCode = activeRequest
    ? getPairingApprovalCode(activeRequest.id, tlsFingerprint)
    : '';
  const activeCollisionTag = activeRequest
    ? collisionTags.get(activeRequest.id) ?? ''
    : '';

  return (
    <AccessibleModal
      isOpen={isOpen && Boolean(activeRequest)}
      onClose={onClose}
      role="dialog"
      ariaLabelledBy={titleId}
      initialFocusRef={approveButtonRef}
      fallbackReturnFocusTarget={fallbackReturnFocusTarget}
      focusTransitionKey={activeRequest?.id ?? 'none'}
      barePanel
      wrapperClassName="fixed inset-0 z-[75] flex justify-end"
      backdropClassName="!bg-black/45 dark:!bg-black/65 !backdrop-blur-[2px]"
      className="w-full max-w-[420px] h-full"
      panelInitial={{ x: '100%' }}
      panelAnimate={{ x: 0 }}
      panelExit={{ x: '100%' }}
      panelTransition={{ type: 'spring', stiffness: 420, damping: 38 }}
      backdropTransition={{ duration: 0.18 }}
    >
      {activeRequest && (
        <div
          data-testid="host-approval-drawer"
          className="h-full w-full flex flex-col justify-between shadow-2xl overflow-hidden border-s"
          style={{
            background: 'var(--surface)',
            borderColor: 'var(--border)',
            color: 'var(--text-primary)',
          }}
        >
          {/* Drawer Header */}
          <div
            className="flex items-center justify-between gap-3 px-6 py-4 border-b shrink-0"
            style={{ borderColor: 'var(--border)' }}
          >
            <h2
              id={titleId}
              className="font-display text-base font-semibold tracking-tight"
              style={{ color: 'var(--text-primary)' }}
            >
              {t('app.verifyConnectionRequestTitle')}
            </h2>
            <button
              type="button"
              onClick={onClose}
              aria-label={t('app.closeVerificationDrawer')}
              className="apple-press ab-target-min w-8 h-8 rounded-lg flex items-center justify-center transition-colors hover:bg-black/5 dark:hover:bg-white/10"
              style={{ color: 'var(--text-secondary)' }}
            >
              <X className="w-4 h-4" aria-hidden="true" />
            </button>
          </div>

          {/* Drawer Body */}
          <div className="flex-1 overflow-y-auto px-6 py-5 space-y-5">
            {/* Queue Selector Pills when multiple requests are waiting */}
            {pendingRequests.length > 1 && (
              <div
                role="group"
                aria-label={t('app.pendingRequestQueueAria')}
                data-testid="host-approval-queue"
                className="flex items-center gap-2 flex-wrap"
              >
                {pendingRequests.map((req) => {
                  const isSelected = req.id === activeRequest.id;
                  const tag = collisionTags.get(req.id) || formatShortDeviceTag(req.id);
                  return (
                    <button
                      key={req.id}
                      type="button"
                      aria-pressed={isSelected}
                      data-testid={`approval-queue-pill-${req.id}`}
                      onClick={() => setSelectedRequestId(req.id)}
                      className="inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium transition-colors border"
                      style={
                        isSelected
                          ? {
                              background: 'var(--accent-soft)',
                              borderColor: 'var(--accent)',
                              color: 'var(--accent)',
                            }
                          : {
                              background: 'var(--surface-alt)',
                              borderColor: 'var(--border)',
                              color: 'var(--text-secondary)',
                            }
                      }
                    >
                      <span className="truncate max-w-[140px]">{req.name}</span>
                      {tag && (
                        <span className="font-mono text-[11px] opacity-90 shrink-0">
                          #{tag}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            )}

            {/* Unified Device Identity Card */}
            <div
              data-testid="host-approval-device-card"
              className="rounded-xl p-4 border"
              style={{
                background: 'var(--surface-alt)',
                borderColor: 'var(--border)',
              }}
            >
              <DeviceIdentityBadge
                name={activeRequest.name}
                os={activeRequest.name}
                collisionTag={activeCollisionTag}
                collisionTagTestId="host-approval-collision-tag"
                iconVariant="box"
                nameClassName="text-sm font-bold truncate"
                subtitle={activeRequest.ip}
                subtitleMono
              />
            </div>

            {/* Prominent Centered Match Code Verification Block */}
            <div
              className="flex flex-col items-center justify-center rounded-2xl border px-6 py-8 text-center"
              style={{
                background: 'var(--surface-alt)',
                borderColor: 'var(--border)',
              }}
            >
              <span
                className="text-xs font-semibold uppercase tracking-wider"
                style={{ color: 'var(--text-secondary)' }}
              >
                {t('pairing.verifyCodeLabel')}
              </span>
              <div
                data-testid="host-approval-drawer-sas"
                className="mt-3 font-mono tabular-nums text-4xl font-bold tracking-[0.2em]"
                style={{ color: 'var(--accent)' }}
              >
                {activeMatchCode}
              </div>
              <p
                className="mt-4 max-w-[270px] text-xs leading-relaxed"
                style={{ color: 'var(--text-secondary)' }}
              >
                {t('pairing.verifyCodeHint')}
              </p>
            </div>
          </div>

          {/* Drawer Footer Actions */}
          <div
            className="px-6 py-4 border-t space-y-2.5 shrink-0"
            style={{
              background: 'var(--surface)',
              borderColor: 'var(--border)',
            }}
          >
            <button
              ref={approveButtonRef}
              type="button"
              disabled={isApproving}
              data-testid="host-approval-confirm-btn"
              onClick={() => void onResolveRequest(activeRequest.id, true)}
              className="ab-btn ab-btn-success w-full py-2.5 px-4 text-sm font-semibold justify-center"
            >
              {isApproving ? (
                <RefreshCw className="w-4 h-4 animate-spin" aria-hidden="true" />
              ) : (
                <UserCheck className="w-4 h-4" aria-hidden="true" />
              )}
              <span>{t('app.codeMatchesApprove')}</span>
            </button>
            <button
              type="button"
              disabled={isApproving}
              data-testid="host-approval-deny-btn"
              onClick={() => void onResolveRequest(activeRequest.id, false)}
              className="ab-btn ab-btn-danger w-full py-2.5 px-4 text-sm font-medium justify-center"
            >
              <UserX className="w-4 h-4" aria-hidden="true" />
              <span>{t('app.denyRequest')}</span>
            </button>
          </div>
        </div>
      )}
    </AccessibleModal>
  );
};
