import React, { useId, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ChevronDown,
  ChevronUp,
  Download,
  Lock,
  Shield,
} from 'lucide-react';
import { AccessibleModal } from './AccessibleModal';
import { useTranslation } from '../i18n';
import { serverUrl } from '../utils/serverUrl';
import {
  buildTlsCertInstallTarget,
  detectTlsTrustPlatform,
  type TlsTrustPlatform,
} from '../utils/tlsTrust';

export interface HttpsSwitchModalProps {
  isOpen: boolean;
  hasActiveTransfers?: boolean;
  certDownloadHref?: string;
  profileDownloadHref?: string;
  onConfirm: () => boolean | void;
  onClose: () => void;
}

const BUTTON_FOCUS_RING =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-1 focus-visible:ring-offset-white dark:focus-visible:ring-offset-[#14171F]';

export const HttpsSwitchModal: React.FC<HttpsSwitchModalProps> = ({
  isOpen,
  hasActiveTransfers = false,
  certDownloadHref,
  profileDownloadHref,
  onConfirm,
  onClose,
}) => {
  const { t } = useTranslation();
  const titleId = useId();
  const descriptionId = useId();
  const trustPanelId = useId();
  const cancelButtonRef = useRef<HTMLButtonElement | null>(null);

  const detectedPlatform = useMemo(() => detectTlsTrustPlatform(), []);
  const [selectedPlatform, setSelectedPlatform] = useState<TlsTrustPlatform>(detectedPlatform);
  const [showTrustSteps, setShowTrustSteps] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [prevIsOpen, setPrevIsOpen] = useState(isOpen);

  if (isOpen !== prevIsOpen) {
    setPrevIsOpen(isOpen);
    if (!isOpen) {
      setErrorMessage(null);
      setShowTrustSteps(false);
      setSelectedPlatform(detectedPlatform);
    }
  }

  const resolvedCertHref = certDownloadHref ?? serverUrl('/api/office/tls-cert');
  const resolvedProfileHref =
    profileDownloadHref ?? serverUrl('/api/office/tls-cert?format=mobileconfig');

  const installTarget = useMemo(
    () => buildTlsCertInstallTarget(selectedPlatform, resolvedCertHref, resolvedProfileHref),
    [selectedPlatform, resolvedCertHref, resolvedProfileHref],
  );

  const installButtonLabel =
    selectedPlatform === 'ios'
      ? t('tlsTrust.installIosProfileBtn')
      : selectedPlatform === 'android'
        ? t('tlsTrust.installAndroidCaBtn')
        : t('tlsTrust.installDesktopCaBtn');

  const activeErrorMessage =
    errorMessage || (hasActiveTransfers ? t('fileTransfer.finishTransfersBeforeHttps') : null);

  const handleConfirm = () => {
    if (hasActiveTransfers) {
      setErrorMessage(t('fileTransfer.finishTransfersBeforeHttps'));
      return;
    }
    setErrorMessage(null);
    const result = onConfirm();
    if (result === false) {
      setErrorMessage(t('fileTransfer.finishTransfersBeforeHttps'));
      return;
    }
    onClose();
  };

  return (
    <AccessibleModal
      isOpen={isOpen}
      onClose={onClose}
      role="dialog"
      ariaLabelledBy={titleId}
      ariaDescribedBy={descriptionId}
      initialFocusRef={cancelButtonRef}
      className="max-w-[420px] rounded-2xl p-4 sm:p-5 overflow-hidden"
      panelInitial={{ opacity: 0, scale: 0.96, y: 8 }}
      panelAnimate={{ opacity: 1, scale: 1, y: 0 }}
      panelExit={{ opacity: 0, scale: 0.96, y: 8 }}
      panelTransition={{ type: 'spring', stiffness: 460, damping: 34 }}
      backdropTransition={{ duration: 0.18 }}
    >
      {/* Header */}
      <div className="flex items-center gap-3">
        <div className="w-9 h-9 rounded-xl flex items-center justify-center shrink-0 bg-blue-500/12 dark:bg-blue-400/15 text-blue-700 dark:text-blue-300">
          <Lock className="w-4 h-4 stroke-[2]" aria-hidden="true" />
        </div>
        <h3
          id={titleId}
          className="font-display font-semibold text-base text-[#0F1115] dark:text-[#F3F4F6] tracking-tight"
        >
          {t('fileTransfer.switchToHttpsConfirmTitle')}
        </h3>
      </div>

      {/* Description */}
      <p
        id={descriptionId}
        className="text-xs sm:text-sm text-[#64748B] dark:text-[#94A3B8] mt-2 leading-relaxed"
      >
        {t('fileTransfer.switchToHttpsConfirmMessage')}
      </p>

      {/* Compact Trust Setup Card */}
      <div
        data-testid="https-switch-trust-card"
        className="mt-3 p-3 rounded-xl border text-[11px] space-y-2.5 text-start"
        style={{
          background: 'var(--surface-alt)',
          borderColor: 'var(--border)',
        }}
      >
        <p className="text-[11px] leading-snug" style={{ color: 'var(--text-secondary)' }}>
          {t('tlsTrust.persistsAcrossIpChanges')}
        </p>

        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <a
            href={installTarget.href}
            data-testid="https-switch-cert-download-link"
            className="ab-btn ab-btn-ghost ab-target-min px-2.5 py-1 min-h-[28px] rounded-lg text-[11px] font-semibold inline-flex items-center gap-1.5"
          >
            <Download className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            <span>{installButtonLabel}</span>
          </a>

          <button
            type="button"
            data-testid="https-switch-trust-toggle"
            aria-expanded={showTrustSteps}
            aria-controls={showTrustSteps ? trustPanelId : undefined}
            onClick={() => setShowTrustSteps((prev) => !prev)}
            className="ab-btn ab-btn-ghost ab-target-min px-2 py-1 min-h-[28px] rounded-lg text-[11px] inline-flex items-center gap-1"
          >
            <Shield className="w-3 h-3 shrink-0" aria-hidden="true" />
            <span>{showTrustSteps ? t('tlsTrust.hideGuide') : t('tlsTrust.setupGuide')}</span>
            {showTrustSteps ? (
              <ChevronUp className="w-3 h-3 shrink-0" aria-hidden="true" />
            ) : (
              <ChevronDown className="w-3 h-3 shrink-0" aria-hidden="true" />
            )}
          </button>
        </div>

        {/* Expandable OS-specific Trust Setup Drawer */}
        {showTrustSteps && (
          <div
            id={trustPanelId}
            data-testid="https-switch-trust-drawer"
            className="pt-2.5 border-t space-y-2.5 text-start"
            style={{ borderColor: 'var(--border)' }}
          >
            <div className="inline-flex flex-wrap items-center gap-1">
              {(['ios', 'android', 'desktop'] as const).map((osKey) => {
                const isSelected = selectedPlatform === osKey;
                const osLabel =
                  osKey === 'ios'
                    ? t('tlsTrust.osIos')
                    : osKey === 'android'
                      ? t('tlsTrust.osAndroid')
                      : t('tlsTrust.osDesktop');
                return (
                  <button
                    key={osKey}
                    type="button"
                    data-testid={`https-switch-trust-os-${osKey}`}
                    aria-pressed={isSelected}
                    onClick={() => setSelectedPlatform(osKey)}
                    className={`px-2.5 py-1 min-h-[24px] rounded-lg text-[11px] font-medium border transition-colors ${
                      isSelected
                        ? 'bg-blue-500/15 dark:bg-blue-400/20 text-blue-700 dark:text-blue-300 border-blue-500/35 dark:border-blue-400/35'
                        : 'border-transparent hover:border-black/10 dark:hover:border-white/10'
                    }`}
                    style={
                      isSelected
                        ? undefined
                        : { color: 'var(--text-secondary)', background: 'var(--surface)' }
                    }
                  >
                    {osLabel}
                  </button>
                );
              })}
            </div>

            <ol
              data-testid="https-switch-trust-steps"
              className="list-decimal list-inside space-y-1 text-[11px] leading-relaxed"
              style={{ color: 'var(--text-secondary)' }}
            >
              {selectedPlatform === 'ios' && (
                <>
                  <li>{t('tlsTrust.iosStep1')}</li>
                  <li>{t('tlsTrust.iosStep2')}</li>
                  <li>{t('tlsTrust.iosStep3')}</li>
                </>
              )}
              {selectedPlatform === 'android' && (
                <>
                  <li>{t('tlsTrust.androidStep1')}</li>
                  <li>{t('tlsTrust.androidStep2')}</li>
                  <li>{t('tlsTrust.androidStep3')}</li>
                </>
              )}
              {selectedPlatform === 'desktop' && (
                <>
                  <li>{t('tlsTrust.desktopStep1')}</li>
                  <li>{t('tlsTrust.desktopStep2')}</li>
                </>
              )}
            </ol>
          </div>
        )}
      </div>

      {/* Active Transfer Guard Banner */}
      {activeErrorMessage && (
        <div
          role="alert"
          data-testid="https-switch-error"
          className="mt-3 px-3 py-2 rounded-xl bg-amber-500/12 dark:bg-amber-400/15 border border-amber-500/25 flex items-start gap-2 text-xs text-amber-800 dark:text-amber-300"
        >
          <AlertCircle
            className="w-4 h-4 shrink-0 mt-0.5 text-amber-700 dark:text-amber-300"
            aria-hidden="true"
          />
          <span className="leading-snug break-words">{activeErrorMessage}</span>
        </div>
      )}

      {/* Actions Bar */}
      <div className="mt-4 flex items-center justify-end gap-2">
        <button
          ref={cancelButtonRef}
          type="button"
          data-testid="https-switch-cancel-btn"
          onClick={onClose}
          className={`apple-press min-h-9 px-4 py-2 rounded-xl text-xs font-medium bg-black/[0.05] hover:bg-black/[0.09] dark:bg-white/[0.08] dark:hover:bg-white/[0.14] text-[#0F1115] dark:text-[#F3F4F6] transition-colors ${BUTTON_FOCUS_RING} focus-visible:ring-[#0071E3]/60`}
        >
          {t('common.cancel')}
        </button>

        <button
          type="button"
          data-testid="https-switch-confirm-btn"
          disabled={hasActiveTransfers}
          onClick={handleConfirm}
          className={`apple-press min-h-9 px-4 py-2 rounded-xl text-xs font-semibold inline-flex items-center justify-center gap-1.5 transition-colors disabled:opacity-60 disabled:pointer-events-none ab-btn ab-btn-primary ${BUTTON_FOCUS_RING} focus-visible:ring-[#0071E3]/60`}
        >
          <Lock className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          <span>{t('shareDownload.switchToHttps')}</span>
        </button>
      </div>
    </AccessibleModal>
  );
};
