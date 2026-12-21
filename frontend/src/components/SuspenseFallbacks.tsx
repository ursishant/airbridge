import React, { useEffect, useState } from 'react';
import { useTranslation } from '../i18n/index.ts';
import {
  DEFAULT_SKELETON_DELAY_MS,
  getSkeletonStatusProps,
  scheduleDelayedReveal,
} from '../utils/delayedFallback.ts';

export interface DelayedFallbackProps {
  delayMs?: number;
  children: React.ReactNode;
}

/**
 * Delays rendering fallback UI until `delayMs` (default 150ms) elapses so fast
 * LAN chunk loads resolve without flashing a skeleton frame.
 */
export const DelayedFallback: React.FC<DelayedFallbackProps> = ({
  delayMs = DEFAULT_SKELETON_DELAY_MS,
  children,
}) => {
  const [visible, setVisible] = useState(() => delayMs <= 0);

  useEffect(() => {
    if (delayMs <= 0) {
      return;
    }
    return scheduleDelayedReveal(delayMs, () => {
      setVisible(true);
    });
  }, [delayMs]);

  if (!visible) {
    return null;
  }

  return <>{children}</>;
};

export interface SkeletonDelayProps {
  delayMs?: number;
}

/**
 * Full-page centered route shell skeleton for RoomDashboardApp,
 * ShareDownloadPage, and ExtensionHostGate.
 */
export const RouteSkeletonFallback: React.FC<SkeletonDelayProps> = ({
  delayMs = DEFAULT_SKELETON_DELAY_MS,
}) => {
  const { t } = useTranslation();
  const loadingLabel = t('common.loading');
  const statusProps = getSkeletonStatusProps(loadingLabel);

  return (
    <DelayedFallback delayMs={delayMs}>
      <div
        {...statusProps}
        data-testid="route-skeleton-fallback"
        className="min-h-screen w-full px-4 sm:px-6 py-6 sm:py-8"
        style={{ background: 'var(--surface)' }}
      >
        <span className="sr-only">{loadingLabel}</span>

        {/* Floating Dynamic Island header bar placeholder */}
        <div
          aria-hidden="true"
          className="max-w-3xl mx-auto h-12 rounded-full ab-skeleton-surface px-4 flex items-center justify-between gap-4 ab-skeleton-pulse"
        >
          <div className="flex items-center gap-2.5">
            <div className="w-7 h-7 rounded-full ab-skeleton-block-strong" />
            <div className="h-3.5 w-20 rounded-full ab-skeleton-block-strong" />
          </div>
          <div className="hidden sm:flex items-center gap-2">
            <div className="h-7 w-16 rounded-full ab-skeleton-block" />
            <div className="h-7 w-16 rounded-full ab-skeleton-block-strong" />
            <div className="h-7 w-14 rounded-full ab-skeleton-block" />
            <div className="h-7 w-14 rounded-full ab-skeleton-block" />
          </div>
          <div className="flex items-center gap-1.5">
            <div className="w-7 h-7 rounded-full ab-skeleton-block" />
            <div className="w-7 h-7 rounded-full ab-skeleton-block" />
          </div>
        </div>

        {/* Centered primary route content shell */}
        <div
          aria-hidden="true"
          className="max-w-[680px] mx-auto pt-10 sm:pt-14 pb-16 space-y-6"
        >
          <div className="ab-card p-5 sm:p-6 space-y-4 ab-skeleton-pulse">
            <div className="flex items-center justify-between gap-4">
              <div className="h-4 w-36 rounded-full ab-skeleton-block-strong" />
              <div className="h-3 w-20 rounded-full ab-skeleton-block" />
            </div>
            <div className="w-full h-32 rounded-xl ab-skeleton-block" />
            <div className="flex justify-end">
              <div className="h-9 w-28 rounded-full ab-skeleton-block-strong" />
            </div>
          </div>

          <div className="space-y-4">
            {[
              { primary: 'w-3/4', secondary: 'w-2/5', delay: '0ms' },
              { primary: 'w-4/5', secondary: 'w-1/3', delay: '150ms' },
              { primary: 'w-2/3', secondary: 'w-1/2', delay: '300ms' },
            ].map((row) => (
              <div
                key={row.delay}
                className="ab-card-flush p-4 flex items-center justify-between gap-4 ab-skeleton-pulse"
                style={{ animationDelay: row.delay }}
              >
                <div className="flex items-center gap-4 flex-1 min-w-0">
                  <div className="w-10 h-10 rounded-lg ab-skeleton-block shrink-0" />
                  <div className="flex flex-col gap-2.5 flex-1">
                    <div className={`h-3.5 ${row.primary} rounded-full ab-skeleton-block-strong`} />
                    <div className={`h-3 ${row.secondary} rounded-full ab-skeleton-block`} />
                  </div>
                </div>
                <div className="w-9 h-9 rounded-lg ab-skeleton-block shrink-0" />
              </div>
            ))}
          </div>
        </div>
      </div>
    </DelayedFallback>
  );
};

export interface TabPanelSkeletonFallbackProps extends SkeletonDelayProps {
  fullWidth?: boolean;
}

/**
 * Tab panel skeleton matching the approved AirBridge design: a rounded primary
 * card above three staggered list/history item cards. Used for UniversalClipboard,
 * PeerChat, DeviceRemoteTools, FirstRunPairingStage, and FolderBrowser.
 */
export const TabPanelSkeletonFallback: React.FC<TabPanelSkeletonFallbackProps> = ({
  delayMs = DEFAULT_SKELETON_DELAY_MS,
  fullWidth = false,
}) => {
  const { t } = useTranslation();
  const loadingLabel = t('common.loading');
  const statusProps = getSkeletonStatusProps(loadingLabel);

  return (
    <DelayedFallback delayMs={delayMs}>
      <div
        {...statusProps}
        data-testid="tab-panel-skeleton-fallback"
        className={fullWidth ? 'w-full space-y-5' : 'max-w-[680px] mx-auto space-y-6'}
      >
        <span className="sr-only">{loadingLabel}</span>

        {/* Primary composer / stage card skeleton */}
        <section
          aria-hidden="true"
          className="ab-card p-5 sm:p-6 ab-skeleton-pulse"
        >
          <div className="flex items-center justify-between gap-4 mb-4">
            <div className="h-4 w-36 rounded-full ab-skeleton-block-strong" />
            <div className="h-3 w-20 rounded-full ab-skeleton-block" />
          </div>
          <div className="w-full h-32 rounded-xl ab-skeleton-block mb-4" />
          <div className="flex justify-end">
            <div className="h-9 w-28 rounded-full ab-skeleton-block-strong" />
          </div>
        </section>

        {/* Three staggered history / item skeleton cards */}
        <section aria-hidden="true" className="flex flex-col gap-4">
          {[
            { primary: 'w-3/4', secondary: 'w-2/5', delay: '0ms' },
            { primary: 'w-4/5', secondary: 'w-1/3', delay: '150ms' },
            { primary: 'w-2/3', secondary: 'w-1/2', delay: '300ms' },
          ].map((row) => (
            <div
              key={row.delay}
              className="ab-card-flush p-4 flex items-center justify-between gap-4 ab-skeleton-pulse"
              style={{ animationDelay: row.delay }}
            >
              <div className="flex items-center gap-4 flex-1 min-w-0">
                <div className="w-10 h-10 rounded-lg ab-skeleton-block shrink-0" />
                <div className="flex flex-col gap-2.5 flex-1">
                  <div className={`h-3.5 ${row.primary} rounded-full ab-skeleton-block-strong`} />
                  <div className={`h-3 ${row.secondary} rounded-full ab-skeleton-block`} />
                </div>
              </div>
              <div className="w-9 h-9 rounded-lg ab-skeleton-block shrink-0" />
            </div>
          ))}
        </section>
      </div>
    </DelayedFallback>
  );
};

/**
 * Inline card skeleton rendered inside AirDropRadar's dashed dropzone container
 * while StagingQueueCard loads.
 */
export const InlineCardSkeletonFallback: React.FC<SkeletonDelayProps> = ({
  delayMs = DEFAULT_SKELETON_DELAY_MS,
}) => {
  const { t } = useTranslation();
  const loadingLabel = t('common.loading');
  const statusProps = getSkeletonStatusProps(loadingLabel);

  return (
    <DelayedFallback delayMs={delayMs}>
      <div
        {...statusProps}
        data-testid="inline-card-skeleton-fallback"
        className="p-4 sm:p-5 space-y-4"
      >
        <span className="sr-only">{loadingLabel}</span>

        <div aria-hidden="true" className="flex items-center justify-between gap-3 ab-skeleton-pulse">
          <div className="flex items-center gap-2.5">
            <div className="h-4 w-32 rounded-full ab-skeleton-block-strong" />
            <div className="h-5 w-14 rounded-full ab-skeleton-block" />
          </div>
          <div className="h-7 w-20 rounded-lg ab-skeleton-block" />
        </div>

        <div aria-hidden="true" className="space-y-2.5">
          {[
            { primary: 'w-2/3', secondary: 'w-1/4', delay: '0ms' },
            { primary: 'w-1/2', secondary: 'w-1/5', delay: '150ms' },
          ].map((row) => (
            <div
              key={row.delay}
              className="rounded-xl p-3 flex items-center justify-between gap-3 ab-skeleton-surface ab-skeleton-pulse"
              style={{ animationDelay: row.delay }}
            >
              <div className="flex items-center gap-3 flex-1 min-w-0">
                <div className="w-9 h-9 rounded-lg ab-skeleton-block shrink-0" />
                <div className="flex flex-col gap-2 flex-1">
                  <div className={`h-3.5 ${row.primary} rounded-full ab-skeleton-block-strong`} />
                  <div className={`h-2.5 ${row.secondary} rounded-full ab-skeleton-block`} />
                </div>
              </div>
              <div className="w-7 h-7 rounded-lg ab-skeleton-block shrink-0" />
            </div>
          ))}
        </div>

        <div aria-hidden="true" className="flex items-center justify-between gap-3 pt-1 ab-skeleton-pulse">
          <div className="h-8 w-28 rounded-lg ab-skeleton-block" />
          <div className="h-9 w-32 rounded-xl ab-skeleton-block-strong" />
        </div>
      </div>
    </DelayedFallback>
  );
};

export interface ModalSkeletonFallbackProps extends SkeletonDelayProps {
  variant?: 'modal' | 'drawer';
  onClose?: () => void;
}

/**
 * Blurred backdrop and centered modal (or right-aligned drawer) shell skeleton.
 * Supports immediate Escape and backdrop click cancellation when `onClose` is provided.
 */
export const ModalSkeletonFallback: React.FC<ModalSkeletonFallbackProps> = ({
  delayMs = DEFAULT_SKELETON_DELAY_MS,
  variant = 'modal',
  onClose,
}) => {
  const { t } = useTranslation();
  const loadingLabel = t('common.loading');
  const statusProps = getSkeletonStatusProps(loadingLabel);

  useEffect(() => {
    if (!onClose) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [onClose]);

  return (
    <DelayedFallback delayMs={delayMs}>
      {variant === 'drawer' ? (
        <div
          {...statusProps}
          data-testid="drawer-skeleton-fallback"
          className="fixed inset-0 z-[70] flex justify-end"
        >
          <span className="sr-only">{loadingLabel}</span>
          <div
            aria-hidden="true"
            onClick={onClose}
            className="ab-modal-backdrop !bg-black/25 dark:!bg-black/50 !backdrop-blur-[2px]"
          />
          <div
            aria-hidden="true"
            onClick={(event) => event.stopPropagation()}
            className="relative z-10 h-full w-full max-w-[380px] sm:w-[400px] border-s shadow-2xl p-5 sm:p-6 flex flex-col gap-5"
            style={{
              background: 'var(--surface)',
              borderColor: 'var(--border)',
            }}
          >
            <div className="flex items-start justify-between gap-3 ab-skeleton-pulse">
              <div className="space-y-2 flex-1">
                <div className="h-4 w-36 rounded-full ab-skeleton-block-strong" />
                <div className="h-3 w-20 rounded-full ab-skeleton-block" />
              </div>
              <div className="w-8 h-8 rounded-lg ab-skeleton-block shrink-0" />
            </div>

            <div className="space-y-3.5 flex-1">
              {[0, 150, 300].map((delay) => (
                <div
                  key={delay}
                  className="ab-card-flush p-4 space-y-3 ab-skeleton-pulse"
                  style={{ animationDelay: `${delay}ms` }}
                >
                  <div className="flex items-center gap-3">
                    <div className="w-9 h-9 rounded-lg ab-skeleton-block shrink-0" />
                    <div className="space-y-2 flex-1">
                      <div className="h-3.5 w-3/4 rounded-full ab-skeleton-block-strong" />
                      <div className="h-2.5 w-1/2 rounded-full ab-skeleton-block" />
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <div className="h-8 flex-1 rounded-lg ab-skeleton-block" />
                    <div className="h-8 w-20 rounded-lg ab-skeleton-block" />
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      ) : (
        <div
          {...statusProps}
          data-testid="modal-skeleton-fallback"
          className="fixed inset-0 z-50 flex items-center justify-center p-4 sm:p-6 overflow-x-hidden overflow-y-auto"
        >
          <span className="sr-only">{loadingLabel}</span>
          <div
            aria-hidden="true"
            onClick={onClose}
            className="ab-modal-backdrop"
          />
          <div
            aria-hidden="true"
            onClick={(event) => event.stopPropagation()}
            className="ab-modal max-w-md sm:max-w-lg p-5 sm:p-6 space-y-5 ab-skeleton-pulse"
          >
            <div className="flex items-center justify-between gap-4">
              <div className="space-y-2 flex-1">
                <div className="h-4 w-40 rounded-full ab-skeleton-block-strong" />
                <div className="h-3 w-56 rounded-full ab-skeleton-block" />
              </div>
              <div className="w-8 h-8 rounded-lg ab-skeleton-block shrink-0" />
            </div>

            <div className="w-full h-36 rounded-xl ab-skeleton-block" />

            <div className="flex items-center justify-end gap-2.5 pt-1">
              <div className="h-9 w-20 rounded-xl ab-skeleton-block" />
              <div className="h-9 w-28 rounded-xl ab-skeleton-block-strong" />
            </div>
          </div>
        </div>
      )}
    </DelayedFallback>
  );
};

/**
 * Sized 110x110 skeleton aligned with the shared skeleton styling for
 * HeaderQuickQr inside the header QR popover.
 */
export const HeaderQrSkeleton: React.FC = () => {
  const { t } = useTranslation();
  const loadingLabel = t('common.loading');
  const statusProps = getSkeletonStatusProps(loadingLabel);

  return (
    <div
      {...statusProps}
      data-testid="header-qr-skeleton-fallback"
      className="w-[110px] h-[110px] rounded-xl border shrink-0 ab-skeleton-block ab-skeleton-pulse"
      style={{ borderColor: 'var(--border)' }}
    >
      <span className="sr-only">{loadingLabel}</span>
    </div>
  );
};
