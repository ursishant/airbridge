import React, { useId, useMemo, useState } from 'react';
import { Download, ShieldCheck, X } from 'lucide-react';
import { AccessibleModal } from './AccessibleModal';
import { TlsFingerprintCard } from './TlsFingerprintCard';
import { useTabList } from '../hooks/useTabList';
import { useTranslation } from '../i18n';
import type { TranslationKey } from '../i18n/types';
import {
  TRUST_GUIDE_OS_TABS,
  buildTlsCertDownloadHref,
  detectTrustGuideOs,
  type TrustGuideOs,
} from '../utils/tlsTrustGuide';

export interface TlsTrustGuideDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  fingerprint?: string | null;
  certHref: string;
  initialOs?: TrustGuideOs;
  showToast?: (message: string, type?: 'info' | 'success' | 'error' | 'warning') => void;
}

const OS_TAB_LABEL_KEYS: Record<TrustGuideOs, TranslationKey> = {
  ios: 'tlsTrustGuide.os.ios',
  android: 'tlsTrustGuide.os.android',
  macos: 'tlsTrustGuide.os.macos',
  windows: 'tlsTrustGuide.os.windows',
};

const OS_STEP_KEYS: Record<TrustGuideOs, readonly [TranslationKey, TranslationKey, TranslationKey]> =
  {
    ios: [
      'tlsTrustGuide.ios.step1',
      'tlsTrustGuide.ios.step2',
      'tlsTrustGuide.ios.step3',
    ],
    android: [
      'tlsTrustGuide.android.step1',
      'tlsTrustGuide.android.step2',
      'tlsTrustGuide.android.step3',
    ],
    macos: [
      'tlsTrustGuide.macos.step1',
      'tlsTrustGuide.macos.step2',
      'tlsTrustGuide.macos.step3',
    ],
    windows: [
      'tlsTrustGuide.windows.step1',
      'tlsTrustGuide.windows.step2',
      'tlsTrustGuide.windows.step3',
    ],
  };

export const TlsTrustGuideDrawer: React.FC<TlsTrustGuideDrawerProps> = ({
  isOpen,
  onClose,
  fingerprint,
  certHref,
  initialOs,
  showToast,
}) => {
  const { t, dir } = useTranslation();
  const titleId = useId();
  const [userSelectedOs, setUserSelectedOs] = useState<TrustGuideOs | null>(null);
  const selectedOs = userSelectedOs ?? initialOs ?? detectTrustGuideOs();

  const handleClose = () => {
    setUserSelectedOs(null);
    onClose();
  };

  const { getTabListProps, getTabProps, getTabPanelProps } = useTabList<TrustGuideOs>({
    tabs: TRUST_GUIDE_OS_TABS,
    activeTab: selectedOs,
    onChange: setUserSelectedOs,
    labelKey: 'tlsTrustGuide.osTabsAriaLabel',
  });

  const downloadHref = useMemo(() => buildTlsCertDownloadHref(certHref), [certHref]);
  const stepKeys = OS_STEP_KEYS[selectedOs];
  const slideOffset = dir === 'rtl' ? '-100%' : '100%';

  return (
    <AccessibleModal
      isOpen={isOpen}
      onClose={handleClose}
      role="dialog"
      ariaLabelledBy={titleId}
      barePanel
      wrapperClassName="fixed inset-0 z-[75] flex justify-end"
      backdropClassName="!bg-black/30 dark:!bg-black/55 !backdrop-blur-[2px]"
      className="w-full max-w-[440px] h-full"
      panelInitial={{ x: slideOffset }}
      panelAnimate={{ x: 0 }}
      panelExit={{ x: slideOffset }}
      panelTransition={{ type: 'spring', stiffness: 420, damping: 38 }}
      backdropTransition={{ duration: 0.18 }}
    >
      <div
        data-testid="tls-trust-guide-drawer"
        className="h-full w-full flex flex-col shadow-2xl overflow-hidden border-s"
        style={{
          background: 'var(--surface)',
          borderColor: 'var(--border)',
          color: 'var(--text-primary)',
        }}
      >
        {/* Header */}
        <div
          className="flex items-start justify-between gap-3 px-5 py-4 border-b shrink-0"
          style={{ borderColor: 'var(--border)' }}
        >
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <ShieldCheck
                className="w-4 h-4 shrink-0"
                style={{ color: 'var(--accent)' }}
                aria-hidden="true"
              />
              <h2
                id={titleId}
                className="font-display text-base font-semibold tracking-tight"
                style={{ color: 'var(--text-primary)' }}
              >
                {t('tlsTrustGuide.title')}
              </h2>
            </div>
            <p
              className="mt-1 text-xs leading-relaxed"
              style={{ color: 'var(--text-secondary)' }}
            >
              {t('tlsTrustGuide.subtitle')}
            </p>
          </div>
          <button
            type="button"
            onClick={handleClose}
            aria-label={t('tlsTrustGuide.closeDrawer')}
            className="apple-press w-8 h-8 rounded-lg flex items-center justify-center shrink-0 transition-colors hover:bg-black/5 dark:hover:bg-white/10"
            style={{ color: 'var(--text-secondary)' }}
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        {/* Scrollable Content */}
        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4">
          {/* OS Switcher Tabs */}
          <div
            {...getTabListProps()}
            data-testid="tls-trust-guide-os-tabs"
            className="grid grid-cols-4 gap-1 p-1 rounded-xl border"
            style={{
              background: 'var(--surface-alt)',
              borderColor: 'var(--border)',
            }}
          >
            {TRUST_GUIDE_OS_TABS.map((os) => {
              const isSelected = selectedOs === os;
              return (
                <button
                  key={os}
                  {...getTabProps(os)}
                  data-testid={`tls-trust-guide-tab-${os}`}
                  className={`px-2 py-1.5 rounded-lg text-xs font-semibold transition-colors ${
                    isSelected
                      ? 'shadow-sm'
                      : 'hover:bg-black/[0.04] dark:hover:bg-white/[0.06]'
                  }`}
                  style={
                    isSelected
                      ? {
                          background: 'var(--surface)',
                          color: 'var(--text-primary)',
                        }
                      : {
                          color: 'var(--text-secondary)',
                        }
                  }
                >
                  {t(OS_TAB_LABEL_KEYS[os])}
                </button>
              );
            })}
          </div>

          {/* Primary Inline Install CTA + Secondary Save File Link */}
          <div className="flex flex-wrap items-center gap-2">
            <a
              href={certHref}
              data-testid="tls-trust-guide-install-link"
              className="ab-btn ab-btn-primary px-3.5 py-2 rounded-xl text-xs font-semibold inline-flex items-center gap-1.5 flex-1 justify-center"
            >
              <ShieldCheck className="w-3.5 h-3.5" aria-hidden="true" />
              <span>{t('tlsTrustGuide.installCertButton')}</span>
            </a>
            <a
              href={downloadHref}
              data-testid="tls-trust-guide-download-link"
              className="ab-btn ab-btn-ghost px-3 py-2 rounded-xl text-xs font-medium inline-flex items-center gap-1.5 border"
              style={{ borderColor: 'var(--border)' }}
            >
              <Download className="w-3.5 h-3.5" aria-hidden="true" />
              <span>{t('tlsTrustGuide.saveCertFileLink')}</span>
            </a>
          </div>

          {/* OS-Specific Steps Panel */}
          <div
            {...getTabPanelProps(selectedOs)}
            data-testid={`tls-trust-guide-panel-${selectedOs}`}
            className="rounded-xl border p-4 space-y-3"
            style={{
              background: 'var(--surface-alt)',
              borderColor: 'var(--border)',
            }}
          >
            <h3
              className="text-xs font-semibold uppercase tracking-wider"
              style={{ color: 'var(--text-secondary)' }}
            >
              {t('tlsTrustGuide.stepsHeading')}
            </h3>
            <ol className="space-y-2.5">
              {stepKeys.map((stepKey, idx) => (
                <li key={stepKey} className="flex items-start gap-2.5 text-xs leading-relaxed">
                  <span
                    className="w-5 h-5 rounded-full flex items-center justify-center text-[11px] font-bold shrink-0 mt-0.5 border"
                    style={{
                      background: 'var(--surface)',
                      borderColor: 'var(--border)',
                      color: 'var(--text-primary)',
                    }}
                    aria-hidden="true"
                  >
                    {idx + 1}
                  </span>
                  <span style={{ color: 'var(--text-primary)' }}>{t(stepKey)}</span>
                </li>
              ))}
            </ol>
          </div>

          {/* Fingerprint Comparison Card */}
          {fingerprint && (
            <div className="space-y-2">
              <h3
                className="text-xs font-semibold uppercase tracking-wider"
                style={{ color: 'var(--text-secondary)' }}
              >
                {t('tlsTrustGuide.verifyHeading')}
              </h3>
              <TlsFingerprintCard
                fingerprint={fingerprint}
                label={t('pairing.tlsFingerprint')}
                onCopied={() =>
                  showToast?.(t('officeSecurity.tlsFingerprintCopied'), 'success')
                }
              />
            </div>
          )}
        </div>
      </div>
    </AccessibleModal>
  );
};
