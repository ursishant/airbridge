import React, { useId, useState } from 'react';
import { ArrowRight, Loader2 } from 'lucide-react';
import type { ServerInfo } from '../hooks/useWebSocket';
import {
  formatRecentHostLabel,
  loadRecentManualHosts,
  parseManualConnectInput,
  probeManualConnectCandidates,
  saveRecentManualHost,
  type ManualConnectErrorCode,
  type RecentManualHost,
} from '../utils/pairing';
import { useTranslation } from '../i18n';

export interface ManualConnectPanelProps {
  serverInfo: ServerInfo | null;
  activeIp?: string;
  useHttps?: boolean;
  variant?: 'stage' | 'modal' | 'radar';
  onNavigate?: (origin: string) => void;
  showToast?: (message: string, type?: 'info' | 'success' | 'error' | 'warning') => void;
}

function getManualConnectErrorKey(code: ManualConnectErrorCode) {
  switch (code) {
    case 'empty':
      return 'pairing.manualConnectEmpty' as const;
    case 'invalidOctet':
      return 'pairing.manualConnectInvalidOctet' as const;
    case 'noSubnet':
      return 'pairing.manualConnectNoSubnet' as const;
    case 'invalidAddress':
    default:
      return 'pairing.manualConnectInvalidAddress' as const;
  }
}

export const ManualConnectPanel: React.FC<ManualConnectPanelProps> = ({
  serverInfo,
  activeIp,
  useHttps = false,
  variant = 'stage',
  onNavigate,
  showToast,
}) => {
  const { t } = useTranslation();
  const inputId = useId();
  const errorId = useId();
  const [value, setValue] = useState('');
  const [errorCode, setErrorCode] = useState<ManualConnectErrorCode | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [recentHosts, setRecentHosts] = useState<RecentManualHost[]>(() =>
    loadRecentManualHosts()
  );

  const navigateToOrigin = (origin: string) => {
    const updated = saveRecentManualHost(origin);
    setRecentHosts(updated);
    if (onNavigate) {
      onNavigate(origin);
    } else if (typeof window !== 'undefined') {
      window.location.assign(origin);
    }
  };

  const handleSubmit = async (e: React.SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (connecting) return;

    const parsed = parseManualConnectInput(value, {
      serverInfo,
      activeIp,
      useHttps,
    });

    if (!parsed.ok) {
      setErrorCode(parsed.errorCode);
      return;
    }

    setErrorCode(null);

    if (parsed.candidates.length === 1) {
      navigateToOrigin(parsed.candidates[0]);
      return;
    }

    setConnecting(true);
    try {
      const target = await probeManualConnectCandidates(parsed.candidates);
      if (target) {
        navigateToOrigin(target);
      } else {
        setErrorCode('invalidAddress');
        showToast?.(t('pairing.manualConnectInvalidAddress'), 'error');
      }
    } finally {
      setConnecting(false);
    }
  };

  const handleRecentClick = (origin: string) => {
    if (connecting) return;
    setErrorCode(null);
    navigateToOrigin(origin);
  };

  const isCompact = variant === 'modal' || variant === 'radar';

  return (
    <div className={isCompact ? 'space-y-2' : 'space-y-2.5'}>
      <form onSubmit={(e) => void handleSubmit(e)} noValidate>
        <label
          htmlFor={inputId}
          className="block text-xs font-medium mb-1.5"
          style={{ color: 'var(--text-secondary)' }}
        >
          {t('pairing.manualConnectLabel')}
        </label>
        <div className="flex items-center gap-2">
          <input
            id={inputId}
            type="text"
            dir="ltr"
            value={value}
            onChange={(e) => {
              setValue(e.target.value);
              if (errorCode) setErrorCode(null);
            }}
            placeholder={t('pairing.manualConnectPlaceholder')}
            aria-invalid={errorCode ? true : undefined}
            aria-describedby={errorCode ? errorId : undefined}
            disabled={connecting}
            autoComplete="off"
            spellCheck={false}
            className="ab-input h-9 px-3 py-1.5 font-mono text-xs flex-1 min-w-0"
          />
          <button
            type="submit"
            disabled={connecting}
            className="ab-btn ab-btn-primary h-9 px-3.5 text-xs shrink-0"
          >
            {connecting ? (
              <>
                <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                <span>{t('pairing.manualConnectConnecting')}</span>
              </>
            ) : (
              <>
                <span>{t('pairing.manualConnectButton')}</span>
                <ArrowRight className="w-3.5 h-3.5 rtl:rotate-180" aria-hidden="true" />
              </>
            )}
          </button>
        </div>
        {errorCode && (
          <p
            id={errorId}
            role="alert"
            className="mt-1.5 text-xs font-medium"
            style={{ color: 'var(--status-danger-text)' }}
          >
            {t(getManualConnectErrorKey(errorCode))}
          </p>
        )}
      </form>

      {recentHosts.length > 0 && (
        <div
          className="flex flex-wrap items-center gap-1.5"
          role="group"
          aria-label={t('pairing.recentHostsLabel')}
        >
          {recentHosts.map((host) => (
            <button
              key={host.origin}
              type="button"
              onClick={() => handleRecentClick(host.origin)}
              disabled={connecting}
              title={host.origin}
              className="apple-press ab-target-pill gap-1.5 text-[11px] font-mono tabular-nums transition-colors"
              style={{
                background: 'var(--surface-alt)',
                border: '1px solid var(--border)',
                color: 'var(--text-primary)',
              }}
            >
              <span
                className="w-1.5 h-1.5 rounded-full shrink-0"
                style={{ background: 'var(--success)' }}
                aria-hidden="true"
              />
              <span dir="ltr" className="truncate max-w-[180px]">
                {formatRecentHostLabel(host.origin)}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
};
