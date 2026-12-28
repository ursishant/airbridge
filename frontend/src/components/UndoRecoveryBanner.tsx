import React, { useEffect, useRef } from 'react';
import { AlertTriangle } from 'lucide-react';
import type { ToastInfo } from '../hooks/useWebSocket';
import type { UndoTimerPreset } from '../utils/uiPreferences';
import { getFocusableElements } from '../utils/focusManagement';
import { useFocusTransition } from '../hooks/useFocusTransition';
import { useTranslation } from '../i18n';
import { LiveStatusRegion } from './LiveStatusRegion';
import { CompactButton } from './CompactButton';

export interface UndoRecoveryBannerProps {
  undoToasts: ToastInfo[];
  undoTimer?: UndoTimerPreset;
  onUndoAll?: () => void;
  onDismissToast?: (toast: ToastInfo) => void;
  className?: string;
}

function escapeAttributeValue(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value);
  }
  return value.replace(/["\\]/g, '\\$&');
}

function findMainContentFocusTarget(excludeContainer: HTMLElement | null): HTMLElement | null {
  if (typeof document === 'undefined') return null;

  const directoryCard = document.querySelector<HTMLElement>('[data-testid="room-directory-card"]');
  if (directoryCard && (!excludeContainer || !excludeContainer.contains(directoryCard))) {
    const dirFocusable = getFocusableElements(directoryCard);
    if (dirFocusable.length > 0) {
      return dirFocusable[0];
    }
  }

  const mainEl =
    document.getElementById('main-content') ||
    document.querySelector<HTMLElement>('main, [role="main"]');
  if (mainEl) {
    const mainFocusable = getFocusableElements(mainEl).find(
      (el) => !excludeContainer || !excludeContainer.contains(el)
    );
    if (mainFocusable) {
      return mainFocusable;
    }
    return mainEl;
  }

  return null;
}

function findRestoredRowFocusTarget(
  deviceIds: string[],
  excludeContainer: HTMLElement | null
): HTMLElement | null {
  if (typeof document !== 'undefined') {
    for (const deviceId of deviceIds) {
      if (!deviceId) continue;
      const escaped = escapeAttributeValue(deviceId);
      const trigger = document.querySelector<HTMLElement>(
        `[data-directory-trigger-for="${escaped}"]`
      );
      if (trigger) {
        return trigger;
      }
      const row = document.querySelector<HTMLElement>(
        `[data-directory-device-id="${escaped}"]`
      );
      if (row) {
        const rowFocusable = getFocusableElements(row);
        if (rowFocusable.length > 0) {
          return rowFocusable[0];
        }
      }
    }
  }

  return findMainContentFocusTarget(excludeContainer);
}

/**
 * In-flow undo recovery banner mounted inside `<main id="main-content">`.
 *
 * - Participates in normal document flow (never fixed or sticky) so it never
 *   obscures focused controls below the Dynamic Island (WCAG 2.2 SC 2.4.11).
 * - Persists a visually-hidden `LiveStatusRegion` sibling so screen readers
 *   announce new and resurfaced removals without nesting buttons inside a live region.
 * - Restores focus inside `<main>` after Undo, Undo all, Dismiss, or timer expiry
 *   so `document.activeElement` never drops to `document.body` (WCAG 2.2 SC 2.4.3).
 */
export const UndoRecoveryBanner: React.FC<UndoRecoveryBannerProps> = ({
  undoToasts,
  undoTimer = 'off',
  onUndoAll,
  onDismissToast,
  className = '',
}) => {
  const { t } = useTranslation();
  const { scheduleFocus } = useFocusTransition();

  const bannerRef = useRef<HTMLElement | null>(null);
  const focusInsideBannerRef = useRef(false);
  const handledUnmountFocusRef = useRef(false);
  const prevHasActiveUndoRef = useRef(undoToasts.length > 0);

  const activeUndoToast =
    undoToasts.length > 0 ? undoToasts[undoToasts.length - 1] : null;
  const pendingUndoCount = undoToasts.length;
  const hasActiveUndo = activeUndoToast !== null;

  useEffect(() => {
    if (prevHasActiveUndoRef.current && !hasActiveUndo) {
      const shouldRecoverFocus =
        !handledUnmountFocusRef.current &&
        (focusInsideBannerRef.current ||
          (typeof document !== 'undefined' && document.activeElement === document.body));
      if (shouldRecoverFocus) {
        scheduleFocus(() => findMainContentFocusTarget(null), {
          fallback: () =>
            typeof document !== 'undefined'
              ? document.getElementById('main-content') ||
                document.querySelector<HTMLElement>('main, [role="main"]')
              : null,
          allowProgrammaticTabIndex: true,
        });
      }
      handledUnmountFocusRef.current = false;
      focusInsideBannerRef.current = false;
    }
    prevHasActiveUndoRef.current = hasActiveUndo;
  }, [hasActiveUndo, scheduleFocus]);

  const subtitleText =
    undoTimer === '30s'
      ? t('undoBanner.timedHint', { seconds: 30 })
      : undoTimer === '60s'
        ? t('undoBanner.timedHint', { seconds: 60 })
        : t('undoBanner.manualHint');

  const announcementText = activeUndoToast
    ? pendingUndoCount > 1
      ? `${activeUndoToast.message} (${t('undoBanner.moreCount', { count: pendingUndoCount - 1 })})`
      : activeUndoToast.message
    : '';

  const handleUndo = () => {
    if (!activeUndoToast) return;
    const isLastItem = pendingUndoCount <= 1;
    const targetDeviceId = activeUndoToast.restoreFocusDeviceId;
    if (isLastItem) {
      handledUnmountFocusRef.current = true;
    }
    activeUndoToast.onAction?.();
    if (isLastItem) {
      scheduleFocus(
        () => findRestoredRowFocusTarget(targetDeviceId ? [targetDeviceId] : [], bannerRef.current),
        {
          fallback: () =>
            typeof document !== 'undefined'
              ? document.getElementById('main-content') ||
                document.querySelector<HTMLElement>('main, [role="main"]')
              : null,
          allowProgrammaticTabIndex: true,
        }
      );
    }
  };

  const handleUndoAll = () => {
    if (!onUndoAll || pendingUndoCount === 0) return;
    handledUnmountFocusRef.current = true;
    const deviceIds = [
      activeUndoToast?.restoreFocusDeviceId,
      ...undoToasts.map((entry) => entry.restoreFocusDeviceId),
    ].filter((id): id is string => Boolean(id));
    onUndoAll();
    scheduleFocus(() => findRestoredRowFocusTarget(deviceIds, bannerRef.current), {
      fallback: () =>
        typeof document !== 'undefined'
          ? document.getElementById('main-content') ||
            document.querySelector<HTMLElement>('main, [role="main"]')
          : null,
      allowProgrammaticTabIndex: true,
    });
  };

  const handleDismiss = () => {
    if (!activeUndoToast) return;
    const isLastItem = pendingUndoCount <= 1;
    if (isLastItem) {
      handledUnmountFocusRef.current = true;
    }
    if (activeUndoToast.onDismiss) {
      activeUndoToast.onDismiss();
    } else {
      onDismissToast?.(activeUndoToast);
    }
    if (isLastItem) {
      scheduleFocus(() => findMainContentFocusTarget(bannerRef.current), {
        fallback: () =>
          typeof document !== 'undefined'
            ? document.getElementById('main-content') ||
              document.querySelector<HTMLElement>('main, [role="main"]')
            : null,
        allowProgrammaticTabIndex: true,
      });
    }
  };

  return (
    <>
      <LiveStatusRegion
        politeness="polite"
        visuallyHidden
        active={Boolean(announcementText)}
        lang={activeUndoToast?.lang}
        data-testid="undo-recovery-live-region"
      >
        {announcementText}
      </LiveStatusRegion>

      {activeUndoToast && (
        <section
          ref={bannerRef}
          aria-label={t('undoBanner.ariaLabel')}
          data-testid="undo-recovery-banner"
          onFocusCapture={() => {
            focusInsideBannerRef.current = true;
          }}
          onBlurCapture={(e) => {
            const relatedTarget = e.relatedTarget as Node | null;
            if (!relatedTarget || !e.currentTarget.contains(relatedTarget)) {
              focusInsideBannerRef.current = false;
            }
          }}
          className={`ab-card ab-undo-banner w-full rounded-2xl px-4 py-3.5 sm:px-5 sm:py-4 ${className}`.trim()}
        >
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-3.5">
            <div className="flex items-start sm:items-center gap-3.5 min-w-0">
              <div
                className="ab-undo-banner-icon flex-shrink-0 flex items-center justify-center w-10 h-10 rounded-xl border"
                aria-hidden="true"
              >
                <AlertTriangle className="w-5 h-5" aria-hidden="true" />
              </div>

              <div className="min-w-0 space-y-0.5">
                <div className="flex flex-wrap items-center gap-2">
                  <h2
                    className="font-display text-sm font-semibold break-words"
                    style={{ color: 'var(--text-primary)' }}
                    lang={activeUndoToast.lang}
                  >
                    {activeUndoToast.message}
                  </h2>
                  {pendingUndoCount > 1 && (
                    <span
                      data-testid="undo-recovery-count"
                      className="ab-undo-banner-count inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium border"
                    >
                      {t('undoBanner.moreCount', { count: pendingUndoCount - 1 })}
                    </span>
                  )}
                </div>
                <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                  {subtitleText}
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2 self-end md:self-center shrink-0">
              {activeUndoToast.onAction && (
                <CompactButton
                  variant="pill"
                  data-testid="undo-recovery-undo-btn"
                  onClick={handleUndo}
                  className="apple-press px-4 py-1.5 min-h-[32px] rounded-full text-xs font-semibold bg-[var(--accent)] text-[var(--accent-on)] hover:bg-[var(--accent-hover)] transition-colors"
                >
                  {activeUndoToast.actionLabel || t('common.undo')}
                </CompactButton>
              )}

              {pendingUndoCount > 1 && onUndoAll && (
                <CompactButton
                  variant="pill"
                  data-testid="undo-recovery-undo-all-btn"
                  onClick={handleUndoAll}
                  className="apple-press px-3.5 py-1.5 min-h-[32px] rounded-xl text-xs font-medium border transition-colors hover:opacity-90"
                  style={{
                    background: 'var(--surface-alt)',
                    borderColor: 'var(--border)',
                    color: 'var(--text-primary)',
                  }}
                >
                  {t('common.undoAll')}
                </CompactButton>
              )}

              <CompactButton
                variant="text"
                data-testid="undo-recovery-dismiss-btn"
                onClick={handleDismiss}
                className="apple-press px-2.5 py-1.5 min-h-[32px] rounded-lg text-xs font-medium transition-colors hover:bg-black/5 dark:hover:bg-white/5"
                style={{ color: 'var(--text-secondary)' }}
              >
                {t('common.dismiss')}
              </CompactButton>
            </div>
          </div>
        </section>
      )}
    </>
  );
};
