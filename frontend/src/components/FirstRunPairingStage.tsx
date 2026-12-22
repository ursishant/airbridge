import React, { useState } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { ArrowRight, Check, Copy } from 'lucide-react';
import type { ServerInfo } from '../hooks/useWebSocket';
import { usePairingState } from '../hooks/usePairingState';
import { copyToClipboard } from '../utils/clipboard';
import {
  PairingAddressModeToggle,
  PairingIpSelector,
  PairingProtocolToggle,
  PairingQrFrame,
  PairingRecoveryStrip,
  PairingShorthandBadge,
  PairingTicketRefreshButton,
  PairingTlsFingerprintBar,
} from './PairingControls';
import { ManualConnectPanel } from './ManualConnectPanel';
import type { OnTheGoTab } from './OnTheGoModal';
import { useTranslation } from '../i18n';

interface FirstRunPairingStageProps {
  serverInfo: ServerInfo | null;
  officeSecurityEnabled?: boolean;
  officePin?: string;
  onSkipToDropzone: () => void;
  onOpenDiagnostics?: () => void;
  onOpenOnTheGo?: (tab: OnTheGoTab) => void;
  showToast?: (message: string, type?: 'info' | 'success' | 'error' | 'warning') => void;
}

export const FirstRunPairingStage: React.FC<FirstRunPairingStageProps> = ({
  serverInfo,
  officeSecurityEnabled = false,
  officePin = '',
  onSkipToDropzone,
  onOpenDiagnostics,
  onOpenOnTheGo,
  showToast,
}) => {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);

  const isHost = Boolean(serverInfo?.isHost);
  const shouldFetchTicket = officeSecurityEnabled && isHost;
  const {
    loadingTicket,
    ticketStatus,
    ticketError,
    autoRefreshCount,
    refreshJoinTicket,
    selectIp,
    setProtocol,
    setAddressMode,
    hasHttps,
    useHttps,
    hasMdns,
    useMdns,
    activeIp,
    hostShorthand,
    fallbackIpPort,
    baseUrl,
    hasValidTicket,
    currentUrl,
    qrLabel,
    ticketButtonLabel,
  } = usePairingState({
    serverInfo,
    enabled: shouldFetchTicket,
    resetKey: officePin,
  });

  const handleCopy = async () => {
    if (!currentUrl) return;
    const success = await copyToClipboard(currentUrl);
    if (success) {
      setCopied(true);
      showToast?.(t('pairing.linkCopied'), 'success');
      setTimeout(() => setCopied(false), 1800);
    } else {
      showToast?.(t('pairing.linkCopyFailed'), 'error');
    }
  };

  return (
    <section
      aria-label={t('pairing.sectionLabel')}
      className="ab-card p-5 sm:p-7 transition-colors"
    >
      <div className="grid grid-cols-1 md:grid-cols-12 gap-6 sm:gap-8 items-start">
        {/* Left Column: Protocol/Mode Toggles, QR Code, URL + Shorthand, TLS Bar & IP Selector */}
        <div className="md:col-span-5 flex flex-col items-center justify-center gap-3">
          {(hasHttps || hasMdns) && (
            <div className="w-full max-w-xs flex flex-wrap items-center justify-center gap-2">
              {hasHttps && (
                <PairingProtocolToggle
                  useHttps={useHttps}
                  onSelectProtocol={setProtocol}
                />
              )}
              {hasMdns && (
                <PairingAddressModeToggle
                  useMdns={useMdns}
                  onSelectAddressMode={setAddressMode}
                />
              )}
            </div>
          )}

          <PairingQrFrame
            variant="stage"
            isPending={shouldFetchTicket && !hasValidTicket}
            error={ticketError}
            onRetry={refreshJoinTicket}
            errorTestId="first-run-qr-error"
            loadingTestId="first-run-qr-loading"
            autoRefreshCount={autoRefreshCount}
            autoRefreshTestId="first-run-qr-autorefresh-status"
          >
            <QRCodeSVG
              value={currentUrl || 'http://localhost:5050'}
              size={160}
              level="H"
              marginSize={2}
              title={qrLabel}
              aria-label={qrLabel}
            />
          </PairingQrFrame>

          {officeSecurityEnabled && (officePin || isHost) && (
            <div className="flex flex-wrap items-center justify-center gap-1.5">
              {officePin && (
                <span className="inline-flex items-center px-2.5 py-1 rounded-full ab-badge-success text-xs font-mono font-semibold tabular-nums">
                  {t('pairing.roomPin', { pin: officePin })}
                </span>
              )}
              {isHost && (
                <PairingTicketRefreshButton
                  loading={loadingTicket}
                  status={ticketStatus}
                  label={ticketButtonLabel}
                  onRefresh={refreshJoinTicket}
                  testId="first-run-ticket-refresh"
                  variant="stage"
                />
              )}
            </div>
          )}

          <div className="flex flex-col items-center gap-2 w-full max-w-xs">
            <div className="w-full flex items-center justify-center gap-1.5">
              <div
                dir="ltr"
                className="flex-1 min-w-0 text-center px-3 py-1.5 rounded-full font-mono text-xs tabular-nums truncate select-all"
                style={{
                  background: 'var(--surface-alt)',
                  border: '1px solid var(--border)',
                  color: shouldFetchTicket && !hasValidTicket && ticketError
                    ? 'var(--status-danger-text)'
                    : shouldFetchTicket && !hasValidTicket
                      ? 'var(--text-secondary)'
                      : 'var(--text-primary)',
                }}
                title={currentUrl || undefined}
              >
                {shouldFetchTicket && !hasValidTicket
                  ? ticketError
                    ? t('pairing.ticketError')
                    : t('pairing.ticketLoading')
                  : baseUrl || t('pairing.detectingAddress')}
              </div>
              {hostShorthand && (!shouldFetchTicket || hasValidTicket) && (
                <PairingShorthandBadge shorthand={hostShorthand} />
              )}
            </div>

            {useMdns && fallbackIpPort && (
              <p className="text-[11px] text-ab-textSecondary tabular-nums text-center">
                {t('pairing.fallbackIp')}{' '}
                <span dir="ltr" className="font-mono inline-block">
                  {fallbackIpPort}
                </span>
              </p>
            )}

            <button
              type="button"
              onClick={handleCopy}
              disabled={!currentUrl}
              className="ab-btn ab-btn-ghost h-8 px-3.5 text-xs rounded-full"
            >
              {copied ? (
                <>
                  <Check className="w-3.5 h-3.5" style={{ color: 'var(--status-success-text)' }} aria-hidden="true" />
                  <span style={{ color: 'var(--status-success-text)' }}>{t('common.copied')}</span>
                </>
              ) : (
                <>
                  <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>{t('common.copyLink')}</span>
                </>
              )}
            </button>
          </div>

          {useHttps && serverInfo?.tlsFingerprint && (
            <PairingTlsFingerprintBar
              fingerprint={serverInfo.tlsFingerprint}
              variant="stage"
            />
          )}

          {serverInfo && (
            <PairingIpSelector
              allIps={serverInfo.allIps}
              activeIp={activeIp}
              onSelectIp={selectIp}
              variant="stage"
              selectId="first-run-ip-select"
            />
          )}
        </div>

        {/* Right Column: Heading, 3-Step Checklist, Manual Connect & Inline Recovery */}
        <div className="md:col-span-7 flex flex-col justify-between gap-5">
          <div className="space-y-1.5">
            <h1 className="font-display text-xl sm:text-2xl font-bold tracking-tight" style={{ color: 'var(--text-primary)' }}>
              {t('pairing.heading')}
            </h1>
            <p className="text-sm" style={{ color: 'var(--text-secondary)' }}>
              {t('pairing.subheading')}
            </p>
          </div>

          <ol className="space-y-3">
            <li className="flex items-start gap-3">
              <span
                className="w-6 h-6 rounded-full font-mono text-xs font-semibold flex items-center justify-center shrink-0 mt-0.5"
                style={{
                  background: 'var(--surface-alt)',
                  border: '1px solid var(--border)',
                  color: 'var(--text-primary)',
                }}
              >
                1
              </span>
              <span className="text-sm pt-0.5" style={{ color: 'var(--text-primary)' }}>
                {t('pairing.step1Desc')}
              </span>
            </li>
            <li className="flex items-start gap-3">
              <span
                className="w-6 h-6 rounded-full font-mono text-xs font-semibold flex items-center justify-center shrink-0 mt-0.5"
                style={{
                  background: 'var(--surface-alt)',
                  border: '1px solid var(--border)',
                  color: 'var(--text-primary)',
                }}
              >
                2
              </span>
              <span className="text-sm pt-0.5" style={{ color: 'var(--text-primary)' }}>
                {t('pairing.step2Desc')}
              </span>
            </li>
            <li className="flex items-start gap-3">
              <span
                className="w-6 h-6 rounded-full font-mono text-xs font-semibold flex items-center justify-center shrink-0 mt-0.5"
                style={{
                  background: 'var(--surface-alt)',
                  border: '1px solid var(--border)',
                  color: 'var(--text-primary)',
                }}
              >
                3
              </span>
              <span className="text-sm pt-0.5" style={{ color: 'var(--text-secondary)' }}>
                {t('pairing.step3Desc')}
              </span>
            </li>
          </ol>

          <ManualConnectPanel
            serverInfo={serverInfo}
            activeIp={activeIp}
            useHttps={useHttps}
            variant="stage"
            showToast={showToast}
          />

          <div
            className="pt-4 border-t flex flex-wrap items-center justify-between gap-3"
            style={{ borderColor: 'var(--border)' }}
          >
            <PairingRecoveryStrip
              onOpenDiagnostics={onOpenDiagnostics}
              onOpenOnTheGo={onOpenOnTheGo}
              variant="stage"
            />

            <button
              type="button"
              onClick={onSkipToDropzone}
              className="apple-press ab-target-min py-1 gap-1.5 text-xs font-medium underline underline-offset-4 transition-colors shrink-0"
              style={{ color: 'var(--text-secondary)' }}
            >
              <span>{t('pairing.skipToDropzone')}</span>
              <ArrowRight className="w-3.5 h-3.5 rtl:rotate-180" aria-hidden="true" />
            </button>
          </div>
        </div>
      </div>
    </section>
  );
};
