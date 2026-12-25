import React, { useEffect, useRef, useState } from 'react';
import {
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  RefreshCw,
  ShieldCheck,
  AlertTriangle,
} from 'lucide-react';
import type { ServerInfo } from '../hooks/useWebSocket';
import { useDisclosure } from '../hooks/useDisclosure';
import { useTranslation } from '../i18n';
import type { TranslationKey } from '../i18n/types';
import { copyToClipboard } from '../utils/clipboard';
import { serverUrl } from '../utils/serverUrl';
import {
  detectDefaultTrustOs,
  getTrustArtifactForOs,
  type TrustTargetOs,
} from '../utils/pairing';

const TRUST_OS_OPTIONS: ReadonlyArray<{ id: TrustTargetOs; label: string }> = [
  { id: 'ios', label: 'iOS' },
  { id: 'android', label: 'Android' },
  { id: 'macos', label: 'macOS' },
  { id: 'windows', label: 'Windows' },
  { id: 'linux', label: 'Linux' },
];

const OS_STEP_KEYS: Record<
  TrustTargetOs,
  readonly [TranslationKey, TranslationKey, TranslationKey]
> = {
  ios: ['pairing.trustStepIos1', 'pairing.trustStepIos2', 'pairing.trustStepIos3'],
  android: [
    'pairing.trustStepAndroid1',
    'pairing.trustStepAndroid2',
    'pairing.trustStepAndroid3',
  ],
  macos: [
    'pairing.trustStepMacos1',
    'pairing.trustStepMacos2',
    'pairing.trustStepMacos3',
  ],
  windows: [
    'pairing.trustStepWindows1',
    'pairing.trustStepWindows2',
    'pairing.trustStepWindows3',
  ],
  linux: [
    'pairing.trustStepLinux1',
    'pairing.trustStepLinux2',
    'pairing.trustStepLinux3',
  ],
};

type ReachabilityState = 'idle' | 'checking' | 'reachable' | 'unreachable';

interface HttpsTrustGuideProps {
  serverInfo: ServerInfo | null;
  httpsBaseUrl: string;
  variant?: 'modal' | 'stage';
}

export const HttpsTrustGuide: React.FC<HttpsTrustGuideProps> = ({
  serverInfo,
  httpsBaseUrl,
  variant = 'stage',
}) => {
  const { t } = useTranslation();
  const [selectedOs, setSelectedOs] = useState<TrustTargetOs>(() =>
    detectDefaultTrustOs()
  );
  const [copiedFp, setCopiedFp] = useState(false);
  const [reachability, setReachability] = useState<ReachabilityState>('idle');
  const checkAbortRef = useRef<AbortController | null>(null);
  const { isOpen, getTriggerProps, getPanelProps } = useDisclosure({
    defaultOpen: false,
  });

  useEffect(() => {
    return () => {
      checkAbortRef.current?.abort();
    };
  }, []);

  const fingerprint =
    serverInfo?.tlsCaFingerprint || serverInfo?.tlsFingerprint || '';
  if (!fingerprint) return null;

  const isRootCa = Boolean(serverInfo?.tlsCaAvailable || serverInfo?.tlsCaFingerprint);
  const artifact = getTrustArtifactForOs(selectedOs, serverInfo?.tlsTrustFormats);
  const downloadHref = serverUrl(artifact.queryPath);
  const steps = OS_STEP_KEYS[selectedOs];
  const httpsPortLabel = String(serverInfo?.httpsPort || 5443);

  const handleCopyFingerprint = async () => {
    const ok = await copyToClipboard(fingerprint);
    if (ok) {
      setCopiedFp(true);
      globalThis.setTimeout(() => setCopiedFp(false), 1800);
    }
  };

  const handleVerifyHttps = async () => {
    const cleanBase = httpsBaseUrl.replace(/\/+$/, '');
    if (!cleanBase || !cleanBase.startsWith('https://')) {
      setReachability('unreachable');
      return;
    }

    checkAbortRef.current?.abort();
    const controller = new AbortController();
    checkAbortRef.current = controller;
    setReachability('checking');

    const timeoutId = globalThis.setTimeout(() => {
      controller.abort();
    }, 4000);

    try {
      await fetch(`${cleanBase}/api/health`, {
        mode: 'no-cors',
        cache: 'no-store',
        signal: controller.signal,
      });
      if (!controller.signal.aborted) {
        setReachability('reachable');
      }
    } catch {
      if (checkAbortRef.current === controller) {
        setReachability('unreachable');
      }
    } finally {
      globalThis.clearTimeout(timeoutId);
    }
  };

  const containerClass =
    variant === 'modal'
      ? 'mt-2.5 p-2.5 rounded-xl bg-[#F8FAFC] dark:bg-[#0E1117] border border-[#E2E8F0] dark:border-white/[0.08] text-[11px]'
      : 'p-2.5 rounded-xl border text-[11px]';

  return (
    <div
      data-testid="https-trust-guide"
      className={containerClass}
      style={
        variant === 'stage'
          ? {
              background: 'var(--surface-alt)',
              borderColor: 'var(--border)',
            }
          : undefined
      }
    >
      {/* Compact Header Row: Fingerprint + Quick Download + Expand Guide */}
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0 flex-1">
          <span
            className="font-semibold flex items-center gap-1"
            style={{ color: 'var(--text-primary)' }}
          >
            <ShieldCheck className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            <span className="truncate">
              {isRootCa
                ? t('pairing.rootCaFingerprint')
                : t('pairing.tlsFingerprint')}
            </span>
          </span>
          <div className="flex items-center gap-1 mt-0.5 min-w-0">
            <span
              dir="ltr"
              data-testid="https-trust-fingerprint"
              className="font-mono text-[10px] text-ab-textSecondary truncate block text-start"
            >
              {fingerprint}
            </span>
            <button
              type="button"
              onClick={() => void handleCopyFingerprint()}
              aria-label={t('officeSecurity.copyTlsFingerprint')}
              className="ab-target-min inline-flex items-center justify-center rounded-md px-1 text-ab-textSecondary hover:text-[#0F172A] dark:hover:text-white transition-colors shrink-0"
            >
              {copiedFp ? (
                <Check
                  className="w-3 h-3 text-ab-statusSuccess"
                  aria-hidden="true"
                />
              ) : (
                <Copy className="w-3 h-3" aria-hidden="true" />
              )}
            </button>
          </div>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <a
            href={downloadHref}
            download={artifact.filename}
            data-testid="https-trust-quick-download"
            className="ab-btn ab-btn-ghost ab-target-min px-2.5 py-1 rounded-lg text-[11px] inline-flex items-center gap-1"
          >
            <Download className="w-3 h-3" aria-hidden="true" />
            <span>{t('pairing.certDownload')}</span>
          </a>
          <button
            {...getTriggerProps()}
            data-testid="https-trust-guide-toggle"
            className="ab-btn ab-btn-ghost ab-target-min px-2 py-1 rounded-lg text-[11px] inline-flex items-center gap-1"
          >
            <span>{t('pairing.trustSetupToggle')}</span>
            {isOpen ? (
              <ChevronUp className="w-3 h-3" aria-hidden="true" />
            ) : (
              <ChevronDown className="w-3 h-3" aria-hidden="true" />
            )}
          </button>
        </div>
      </div>

      {/* Expandable OS-Aware Guided Trust Walkthrough + Reachability Check */}
      {isOpen && (
        <div
          {...getPanelProps()}
          data-testid="https-trust-guide-panel"
          className="mt-2.5 pt-2.5 border-t space-y-2.5"
          style={{ borderColor: 'var(--border)' }}
        >
          {/* OS Selector Pills */}
          <div
            role="group"
            aria-label={t('pairing.trustOsAriaLabel')}
            className="flex flex-wrap items-center gap-1"
          >
            {TRUST_OS_OPTIONS.map((opt) => {
              const active = selectedOs === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setSelectedOs(opt.id)}
                  aria-pressed={active}
                  data-testid={`https-trust-os-${opt.id}`}
                  className={`ab-target-min px-2.5 py-1 rounded-full text-[11px] font-semibold transition-colors ${
                    active
                      ? 'bg-[#111827] dark:bg-[#F8FAFC] text-white dark:text-[#0B0D11]'
                      : 'text-ab-textSecondary hover:text-[#0F172A] dark:hover:text-white border'
                  }`}
                  style={
                    !active
                      ? {
                          background: 'var(--surface)',
                          borderColor: 'var(--border)',
                        }
                      : undefined
                  }
                >
                  {opt.label}
                </button>
              );
            })}
          </div>

          {/* 3 Concise OS Steps */}
          <ol className="list-decimal list-inside space-y-1 text-[11px] leading-snug text-ab-textSecondary">
            {steps.map((stepKey) => (
              <li key={stepKey}>{t(stepKey)}</li>
            ))}
          </ol>

          {/* OS Download + HTTPS Reachability Check */}
          <div className="flex flex-wrap items-center gap-2 pt-0.5">
            <a
              href={downloadHref}
              download={artifact.filename}
              data-testid="https-trust-os-download"
              className="ab-btn ab-btn-primary ab-target-min px-3 py-1.5 rounded-lg text-[11px] inline-flex items-center gap-1.5"
            >
              <Download className="w-3.5 h-3.5" aria-hidden="true" />
              <span>
                {t('pairing.trustDownloadProfile', {
                  filename: artifact.filename,
                })}
              </span>
            </a>

            <button
              type="button"
              onClick={() => void handleVerifyHttps()}
              disabled={reachability === 'checking'}
              data-testid="https-reachability-check"
              className="ab-btn ab-btn-ghost ab-target-min px-3 py-1.5 rounded-lg text-[11px] inline-flex items-center gap-1.5 disabled:opacity-60"
            >
              <RefreshCw
                className={`w-3.5 h-3.5 ${
                  reachability === 'checking' ? 'animate-spin' : ''
                }`}
                aria-hidden="true"
              />
              <span>
                {reachability === 'checking'
                  ? t('pairing.trustCheckingHttps')
                  : t('pairing.trustVerifyHttps')}
              </span>
            </button>
          </div>

          {/* Reachability Result Live Region */}
          {reachability !== 'idle' && (
            <p
              role="status"
              aria-live="polite"
              data-testid="https-reachability-status"
              className={`flex items-start gap-1.5 text-[11px] leading-snug font-medium ${
                reachability === 'reachable'
                  ? 'text-ab-statusSuccess'
                  : reachability === 'unreachable'
                    ? 'text-ab-statusDanger'
                    : 'text-ab-textSecondary'
              }`}
            >
              {reachability === 'reachable' ? (
                <CheckCircle2
                  className="w-3.5 h-3.5 shrink-0 mt-0.5"
                  aria-hidden="true"
                />
              ) : reachability === 'unreachable' ? (
                <AlertTriangle
                  className="w-3.5 h-3.5 shrink-0 mt-0.5"
                  aria-hidden="true"
                />
              ) : null}
              <span>
                {reachability === 'checking'
                  ? t('pairing.trustCheckingHttps')
                  : reachability === 'reachable'
                    ? t('pairing.trustHttpsReachable')
                    : t('pairing.trustHttpsUnreachable', {
                        port: httpsPortLabel,
                      })}
              </span>
            </p>
          )}
        </div>
      )}
    </div>
  );
};
