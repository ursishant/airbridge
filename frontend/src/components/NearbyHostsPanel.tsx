import React, { useState, useId } from 'react';
import {
  Laptop,
  Monitor,
  RefreshCw,
  Server,
  Terminal,
  WifiOff,
} from 'lucide-react';
import {
  DEFAULT_NEARBY_HOSTS_STATE,
  formatNearbyHostAddress,
  normalizeManualHostAddress,
  resolveHostPlatformKind,
  resolveNearbyHostUrl,
  type NearbyHost,
  type NearbyHostsState,
} from '../utils/nearbyHosts';
import { useTranslation } from '../i18n';

export interface NearbyHostsPanelProps {
  nearbyHostsState?: NearbyHostsState;
  onRefresh?: () => Promise<{ triggered: boolean; rateLimited: boolean; retryAfterMs: number } | void> | void;
  onNavigateToHost?: (url: string) => void;
  showToast?: (message: string, type?: 'info' | 'success' | 'error' | 'warning') => void;
  variant?: 'stage' | 'compact';
  className?: string;
}

function HostOsIcon({ platform }: { platform: string | null | undefined }) {
  const kind = resolveHostPlatformKind(platform);
  if (kind === 'macos') {
    return <Laptop className="w-4 h-4" aria-hidden="true" />;
  }
  if (kind === 'windows') {
    return <Monitor className="w-4 h-4" aria-hidden="true" />;
  }
  if (kind === 'linux') {
    return <Terminal className="w-4 h-4" aria-hidden="true" />;
  }
  return <Server className="w-4 h-4" aria-hidden="true" />;
}

export const NearbyHostsPanel: React.FC<NearbyHostsPanelProps> = ({
  nearbyHostsState = DEFAULT_NEARBY_HOSTS_STATE,
  onRefresh,
  onNavigateToHost,
  showToast,
  variant = 'stage',
  className = '',
}) => {
  const { t } = useTranslation();
  const headingId = useId();
  const manualInputId = useId();
  const [manualToggleOpen, setManualToggleOpen] = useState(false);
  const [manualAddress, setManualAddress] = useState('');
  const [manualError, setManualError] = useState<string | null>(null);
  const [localScanning, setLocalScanning] = useState(false);

  const hosts = nearbyHostsState.hosts || [];
  const isMulticastUnavailable =
    nearbyHostsState.status === 'disabled' || nearbyHostsState.status === 'unavailable';
  const isScanning = Boolean(nearbyHostsState.isRefreshing || localScanning);
  const showManualForm = isMulticastUnavailable || manualToggleOpen;

  const handleRefresh = async () => {
    if (!onRefresh || isScanning) return;
    setLocalScanning(true);
    try {
      const result = await onRefresh();
      if (result && result.rateLimited) {
        showToast?.(t('nearbyHosts.rateLimited'), 'info');
      }
    } finally {
      setLocalScanning(false);
    }
  };

  const handleOpenUrl = (e: React.MouseEvent<HTMLAnchorElement>, url: string) => {
    if (onNavigateToHost) {
      e.preventDefault();
      onNavigateToHost(url);
    }
  };

  const handleManualSubmit = (e: React.SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    const normalized = normalizeManualHostAddress(manualAddress);
    if (!normalized.ok) {
      setManualError(t('nearbyHosts.manualInvalid'));
      return;
    }
    setManualError(null);
    if (onNavigateToHost) {
      onNavigateToHost(normalized.url);
    } else if (typeof window !== 'undefined') {
      window.location.assign(normalized.url);
    }
  };

  const renderHostTile = (host: NearbyHost, index: number) => {
    const targetUrl = resolveNearbyHostUrl(host);
    const displayAddress = formatNearbyHostAddress(host);
    const isPrimary = index === 0;

    return (
      <div
        key={host.id}
        data-testid="nearby-host-tile"
        className="rounded-xl border p-3 flex items-center justify-between gap-2.5 min-w-0 transition-colors"
        style={{
          background: variant === 'stage' ? 'var(--surface-alt)' : 'var(--surface)',
          borderColor: 'var(--border)',
        }}
      >
        <div className="flex items-center gap-2.5 min-w-0">
          <span
            className="w-8 h-8 rounded-lg border flex items-center justify-center shrink-0 text-ab-textSecondary"
            style={{
              background: variant === 'stage' ? 'var(--surface)' : 'var(--surface-alt)',
              borderColor: 'var(--border)',
            }}
          >
            <HostOsIcon platform={host.platform} />
          </span>
          <div className="min-w-0">
            <div
              className="text-xs font-semibold truncate"
              style={{ color: 'var(--text-primary)' }}
              title={host.roomName}
            >
              {host.roomName}
            </div>
            <div
              dir="ltr"
              className="text-[11px] font-mono text-ab-textSecondary truncate mt-0.5 text-start"
              title={displayAddress}
            >
              {displayAddress}
            </div>
          </div>
        </div>
        {targetUrl ? (
          <a
            href={targetUrl}
            onClick={(e) => handleOpenUrl(e, targetUrl)}
            aria-label={t('nearbyHosts.openHostAria', {
              name: host.roomName,
              address: displayAddress,
            })}
            data-testid="nearby-host-open-link"
            className={`apple-press ab-target-min inline-flex items-center justify-center px-3 h-8 rounded-lg text-xs font-semibold shrink-0 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] ${
              isPrimary
                ? 'bg-[var(--accent)] text-[var(--accent-on)] hover:opacity-90'
                : 'border text-[var(--text-primary)] hover:border-[var(--border-hover)]'
            }`}
            style={
              isPrimary
                ? undefined
                : {
                    background: variant === 'stage' ? 'var(--surface)' : 'var(--surface-alt)',
                    borderColor: 'var(--border)',
                  }
            }
          >
            {t('nearbyHosts.open')}
          </a>
        ) : null}
      </div>
    );
  };

  const containerClasses =
    variant === 'stage'
      ? `ab-card p-4 sm:p-5 transition-colors ${className}`
      : `rounded-xl border px-3.5 py-3 transition-colors ${className}`;

  const containerStyle =
    variant === 'stage'
      ? undefined
      : {
          background: 'var(--surface-alt)',
          borderColor: 'var(--border)',
        };

  return (
    <section
      aria-labelledby={headingId}
      data-testid="nearby-hosts-panel"
      className={containerClasses}
      style={containerStyle}
    >
      {/* Header */}
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2
            id={headingId}
            className={
              variant === 'stage'
                ? 'text-sm sm:text-base font-semibold tracking-tight'
                : 'text-xs font-semibold tracking-tight'
            }
            style={{ color: 'var(--text-primary)' }}
          >
            {t('nearbyHosts.title')}
          </h2>
          <p className="text-xs text-ab-textSecondary mt-0.5">
            {t('nearbyHosts.subtitle')}
          </p>
        </div>

        <button
          type="button"
          onClick={() => void handleRefresh()}
          disabled={!onRefresh || isScanning}
          data-testid="nearby-hosts-rescan-btn"
          className="ab-btn ab-btn-ghost ab-target-min h-8 px-3 text-xs shrink-0 inline-flex items-center gap-1.5 disabled:opacity-50"
        >
          <RefreshCw
            className={`w-3.5 h-3.5 ${isScanning ? 'animate-spin' : ''}`}
            aria-hidden="true"
          />
          <span>
            {isScanning
              ? t('nearbyHosts.scanning')
              : isMulticastUnavailable
                ? t('nearbyHosts.retryScan')
                : t('nearbyHosts.rescan')}
          </span>
        </button>
      </div>

      {/* Multicast Restricted / Disabled Notice */}
      {isMulticastUnavailable && hosts.length === 0 && (
        <div
          data-testid="nearby-hosts-multicast-fallback"
          className="mt-3 rounded-xl border p-3 flex items-start gap-2.5 text-xs"
          style={{
            background: variant === 'stage' ? 'var(--surface-alt)' : 'var(--surface)',
            borderColor: 'var(--border)',
          }}
        >
          <WifiOff
            className="w-4 h-4 shrink-0 mt-0.5 text-ab-textSecondary"
            aria-hidden="true"
          />
          <p className="text-ab-textSecondary leading-relaxed">
            {t('nearbyHosts.multicastRestricted')}
          </p>
        </div>
      )}

      {/* Discovered Host Tiles */}
      {hosts.length > 0 && (
        <div
          data-testid="nearby-hosts-grid"
          className="grid grid-cols-1 md:grid-cols-3 gap-2.5 mt-3.5"
        >
          {hosts.map((host, idx) => renderHostTile(host, idx))}
        </div>
      )}

      {/* Empty Active State */}
      {!isMulticastUnavailable && hosts.length === 0 && (
        <p
          data-testid="nearby-hosts-empty"
          className="mt-2.5 text-xs text-ab-textSecondary"
        >
          {t('nearbyHosts.empty')}
        </p>
      )}

      {/* Inline Manual Address Fallback */}
      <div className="mt-3">
        {!isMulticastUnavailable && (
          <button
            type="button"
            onClick={() => {
              setManualToggleOpen((prev) => !prev);
              setManualError(null);
            }}
            aria-expanded={showManualForm}
            data-testid="nearby-hosts-manual-toggle"
            className="ab-target-min inline-flex items-center text-xs font-medium text-ab-textSecondary hover:text-[var(--text-primary)] transition-colors py-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] rounded"
          >
            {showManualForm ? t('nearbyHosts.manualHide') : t('nearbyHosts.manualToggle')}
          </button>
        )}

        {showManualForm && (
          <form
            onSubmit={handleManualSubmit}
            data-testid="nearby-hosts-manual-form"
            className="mt-2 flex flex-col sm:flex-row items-stretch sm:items-center gap-2"
            noValidate
          >
            <label htmlFor={manualInputId} className="sr-only">
              {t('nearbyHosts.manualLabel')}
            </label>
            <input
              id={manualInputId}
              type="text"
              dir="ltr"
              value={manualAddress}
              onChange={(e) => {
                setManualAddress(e.target.value);
                if (manualError) setManualError(null);
              }}
              placeholder={t('nearbyHosts.manualPlaceholder')}
              data-testid="nearby-hosts-manual-input"
              className="flex-1 min-w-0 h-9 px-3 rounded-lg border text-xs font-mono focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
              style={{
                background: variant === 'stage' ? 'var(--surface-alt)' : 'var(--surface)',
                borderColor: manualError ? 'var(--status-danger-text)' : 'var(--border)',
                color: 'var(--text-primary)',
              }}
            />
            <button
              type="submit"
              data-testid="nearby-hosts-manual-submit"
              className="ab-btn ab-btn-primary ab-target-min h-9 px-3.5 text-xs shrink-0"
            >
              {t('nearbyHosts.manualConnect')}
            </button>
          </form>
        )}

        {manualError && (
          <p
            role="alert"
            data-testid="nearby-hosts-manual-error"
            className="mt-1.5 text-xs font-medium"
            style={{ color: 'var(--status-danger-text)' }}
          >
            {manualError}
          </p>
        )}
      </div>
    </section>
  );
};
