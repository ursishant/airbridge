import React, { useState, useEffect, useRef, useId, useCallback } from 'react';
import { m } from 'framer-motion';
import { RefreshCw, AlertTriangle, Loader2 } from 'lucide-react';
import type { ServerInfo } from '../hooks/useWebSocket';
import { DeviceOsIcon } from './DeviceOsIcon';
import { LiveStatusRegion } from './LiveStatusRegion';
import { INTERACTIVE_FOCUS_RING_CLASS } from './InteractiveSurface';
import { getHostLabel } from '../utils/deviceOs';
import {
  scanNearbyHosts,
  probeNearbyHost,
  getHostDisplayAddress,
  resolveHostNavigationUrl,
  type NearbyHost,
} from '../utils/nearbyHosts';
import { useTranslation } from '../i18n';

export interface HostSwitcherPopoverProps {
  serverInfo: ServerInfo | null;
  theme: 'dark' | 'light';
  onClose: () => void;
  onNavigateHost?: (url: string) => void;
}

export const HostSwitcherPopover: React.FC<HostSwitcherPopoverProps> = ({
  serverInfo,
  theme,
  onClose,
  onNavigateHost,
}) => {
  const { t } = useTranslation();
  const titleId = useId();
  const manualInputId = useId();
  const scanButtonRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const [hosts, setHosts] = useState<NearbyHost[]>([]);
  const [isScanning, setIsScanning] = useState(true);
  const [hasScanned, setHasScanned] = useState(false);
  const [scanWarning, setScanWarning] = useState<string | null>(null);
  const [scanError, setScanError] = useState<string | null>(null);

  const [manualAddress, setManualAddress] = useState('');
  const [isProbing, setIsProbing] = useState(false);
  const [probeError, setProbeError] = useState<string | null>(null);

  const isDark = theme === 'dark';

  const applyScanSuccess = useCallback((result: Awaited<ReturnType<typeof scanNearbyHosts>>) => {
    setHosts(result.hosts);
    setScanWarning(result.warning);
    setHasScanned(true);
    setIsScanning(false);
  }, []);

  const applyScanFailure = useCallback(
    (err: unknown) => {
      const message =
        err instanceof Error && err.message ? err.message : t('hostSwitcher.scanFailed');
      setScanError(message);
      setHasScanned(true);
      setIsScanning(false);
    },
    [t]
  );

  const handleRescan = useCallback(() => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setIsScanning(true);
    setScanError(null);
    scanNearbyHosts(controller.signal)
      .then((result) => {
        if (!controller.signal.aborted) applyScanSuccess(result);
      })
      .catch((err) => {
        if (!controller.signal.aborted) applyScanFailure(err);
      });
  }, [applyScanFailure, applyScanSuccess]);

  useEffect(() => {
    const controller = new AbortController();
    abortRef.current = controller;
    scanNearbyHosts(controller.signal)
      .then((result) => {
        if (!controller.signal.aborted) applyScanSuccess(result);
      })
      .catch((err) => {
        if (!controller.signal.aborted) applyScanFailure(err);
      });
    return () => {
      controller.abort();
    };
  }, [applyScanFailure, applyScanSuccess]);

  useEffect(() => {
    scanButtonRef.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (e.defaultPrevented) return;
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onClose]);

  const navigateToUrl = (url: string) => {
    if (onNavigateHost) {
      onNavigateHost(url);
      return;
    }
    window.location.assign(url);
  };

  const handleOpenHost = (host: NearbyHost) => {
    const targetUrl = resolveHostNavigationUrl(host);
    navigateToUrl(targetUrl);
  };

  const handleManualConnect = async (e: React.SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    const trimmed = manualAddress.trim();
    if (!trimmed || isProbing) return;

    setIsProbing(true);
    setProbeError(null);
    try {
      const result = await probeNearbyHost(trimmed);
      if (result.ok && result.host) {
        navigateToUrl(resolveHostNavigationUrl(result.host));
        return;
      }
      setProbeError(result.error || t('hostSwitcher.probeFailed'));
    } catch {
      setProbeError(t('hostSwitcher.probeFailed'));
    } finally {
      setIsProbing(false);
    }
  };

  const currentHostLabel = getHostLabel(serverInfo);
  const currentHostTitle = t('hostSwitcher.thisComputer', { label: currentHostLabel });
  const currentHostAddress =
    serverInfo?.localHostname && serverInfo?.port
      ? `${serverInfo.localHostname}:${serverInfo.port}`
      : serverInfo?.primaryIp && serverInfo?.port
        ? `${serverInfo.primaryIp}:${serverInfo.port}`
        : typeof window !== 'undefined'
          ? window.location.host
          : 'localhost:5050';

  const surfaceClass = isDark
    ? 'bg-[#131317] border-white/10 text-zinc-100 shadow-[0_24px_60px_rgba(0,0,0,0.85)]'
    : 'bg-white border-black/10 text-[#0F172A] shadow-[0_24px_55px_rgba(15,23,42,0.18)]';
  const dividerClass = isDark ? 'border-white/[0.08]' : 'border-black/[0.08]';
  const mutedTextClass = isDark ? 'text-zinc-400' : 'text-slate-600';
  const subtleBgClass = isDark ? 'bg-white/[0.04]' : 'bg-slate-50';
  const subtleBorderClass = isDark ? 'border-white/[0.08]' : 'border-slate-200';
  const hoverRowClass = isDark
    ? 'hover:bg-white/[0.04] hover:border-white/[0.08]'
    : 'hover:bg-slate-50 hover:border-slate-200';
  const secondaryBtnClass = isDark
    ? 'text-zinc-200 bg-white/[0.06] hover:bg-white/[0.12] border-white/[0.1]'
    : 'text-slate-800 bg-slate-100 hover:bg-slate-200/80 border-slate-200';
  const inputClass = isDark
    ? 'bg-[#0c0c0f] border-white/15 text-zinc-100 placeholder-zinc-400 focus-visible:border-[var(--focus-ring)]'
    : 'bg-white border-slate-300 text-slate-900 placeholder-slate-500 focus-visible:border-[var(--focus-ring)]';

  return (
    <>
      <div
        onClick={onClose}
        aria-hidden="true"
        className="fixed inset-0 z-40 bg-black/20 backdrop-blur-[3px] pointer-events-auto"
      />
      <div className="absolute top-full left-1/2 -translate-x-1/2 sm:left-auto sm:translate-x-0 sm:start-20 mt-2.5 z-50">
      <m.div
        ref={popoverRef}
        role="dialog"
        aria-labelledby={titleId}
        data-testid="host-switcher-popover"
        initial={{ opacity: 0, y: -6, scale: 0.98 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        exit={{ opacity: 0, y: -6, scale: 0.98 }}
        transition={{ duration: 0.16, ease: 'easeOut' }}
        className={`w-[380px] max-w-[calc(100vw-1.5rem)] rounded-2xl border backdrop-blur-xl overflow-hidden pointer-events-auto select-text ${surfaceClass}`}
      >
      {/* Popover Header */}
      <div className={`flex items-center justify-between gap-2 px-4 py-3 border-b ${dividerClass}`}>
        <h2
          id={titleId}
          className={`text-xs font-semibold uppercase tracking-wider ${
            isDark ? 'text-zinc-300' : 'text-slate-700'
          }`}
        >
          {t('hostSwitcher.title')}
        </h2>
        <button
          ref={scanButtonRef}
          type="button"
          onClick={handleRescan}
          disabled={isScanning}
          data-testid="host-switcher-scan-btn"
          className={`apple-press inline-flex items-center gap-1.5 min-h-[28px] h-7 px-2.5 rounded-lg text-xs font-medium border transition-colors disabled:opacity-60 ${secondaryBtnClass} ${INTERACTIVE_FOCUS_RING_CLASS}`}
        >
          <RefreshCw
            className={`w-3.5 h-3.5 shrink-0 ${isScanning ? 'animate-spin' : ''}`}
            aria-hidden="true"
          />
          <span>{isScanning ? t('hostSwitcher.scanning') : t('hostSwitcher.scanNetwork')}</span>
        </button>
      </div>

      {/* Multicast / Scan Warning Banner */}
      {(scanWarning || scanError) && (
        <div
          role="alert"
          data-testid="host-switcher-warning"
          className={`mx-3 mt-2.5 px-3 py-2 rounded-xl border text-xs flex items-start gap-2 ${
            isDark
              ? 'bg-amber-500/10 border-amber-500/25 text-amber-200'
              : 'bg-amber-50 border-amber-300 text-amber-900'
          }`}
        >
          <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden="true" />
          <p className="leading-snug">{scanError || t('hostSwitcher.multicastRestrictedHint')}</p>
        </div>
      )}

      {/* Discovered LAN Hosts List */}
      <div
        className="p-2 space-y-1.5 max-h-[280px] overflow-y-auto"
        data-testid="host-switcher-list"
      >
        {/* Current Host */}
        <div
          className={`flex items-center justify-between gap-3 px-3 py-2.5 rounded-xl border ${subtleBgClass} ${subtleBorderClass}`}
        >
          <div className="flex items-center gap-3 min-w-0">
            <div
              className={`w-8 h-8 rounded-lg flex items-center justify-center shrink-0 border ${
                isDark
                  ? 'bg-emerald-500/10 border-emerald-500/25 text-emerald-400'
                  : 'bg-emerald-50 border-emerald-200 text-emerald-700'
              }`}
            >
              <DeviceOsIcon os={serverInfo?.os || serverInfo?.platform} className="w-4 h-4" active />
            </div>
            <div className="min-w-0">
              <p className="text-sm font-medium truncate">{currentHostTitle}</p>
              <p dir="ltr" className={`text-xs font-mono truncate text-start ${mutedTextClass}`}>
                {currentHostAddress}
              </p>
            </div>
          </div>
          <span
            className={`shrink-0 px-2 py-0.5 rounded-full text-[11px] font-medium border ${
              isDark
                ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/25'
                : 'bg-emerald-50 text-emerald-800 border-emerald-200'
            }`}
          >
            {t('hostSwitcher.current')}
          </span>
        </div>

        {/* Discovered Sibling Hosts */}
        {hosts.map((host, idx) => {
          const isPrimary = idx === 0;
          const displayAddress = getHostDisplayAddress(host);
          const hostTitle = host.roomName || host.displayName;
          return (
            <div
              key={`${host.url}-${host.hostname || host.ip || idx}`}
              data-testid="host-switcher-item"
              className={`flex items-center justify-between gap-3 px-3 py-2.5 rounded-xl border border-transparent transition-colors ${hoverRowClass}`}
            >
              <div className="flex items-center gap-3 min-w-0">
                <div
                  className={`w-8 h-8 rounded-lg flex items-center justify-center shrink-0 border ${
                    isDark
                      ? 'bg-zinc-800/80 border-white/[0.08] text-zinc-200'
                      : 'bg-slate-100 border-slate-200 text-slate-700'
                  }`}
                >
                  <DeviceOsIcon
                    os={host.os || host.platform || host.displayName}
                    className="w-4 h-4"
                    active
                  />
                </div>
                <div className="min-w-0">
                  <p className="text-sm font-medium truncate">{hostTitle}</p>
                  <p dir="ltr" className={`text-xs font-mono truncate text-start ${mutedTextClass}`}>
                    {displayAddress}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => handleOpenHost(host)}
                aria-label={t('hostSwitcher.openHostAria', { name: hostTitle })}
                className={`apple-press shrink-0 min-h-[28px] h-7 px-3 rounded-lg text-xs transition-colors ${
                  isPrimary
                    ? 'font-semibold bg-[var(--accent)] text-[var(--accent-on)] hover:bg-[var(--accent-hover)] shadow-sm'
                    : `font-medium border ${secondaryBtnClass}`
                } ${INTERACTIVE_FOCUS_RING_CLASS}`}
              >
                {t('hostSwitcher.open')}
              </button>
            </div>
          );
        })}

        {/* Scanning / Empty State */}
        {isScanning && hosts.length === 0 && (
          <div className={`px-3 py-3 text-xs flex items-center gap-2 ${mutedTextClass}`}>
            <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" aria-hidden="true" />
            <span>{t('hostSwitcher.scanningHint')}</span>
          </div>
        )}

        {!isScanning && hasScanned && hosts.length === 0 && (
          <p className={`px-3 py-2.5 text-xs leading-relaxed ${mutedTextClass}`}>
            {t('hostSwitcher.emptyState')}
          </p>
        )}

        <LiveStatusRegion
          politeness="polite"
          active={hasScanned && !isScanning}
          className="sr-only"
        >
          {hosts.length > 0
            ? t('hostSwitcher.foundCountAria', { count: hosts.length })
            : t('hostSwitcher.emptyState')}
        </LiveStatusRegion>
      </div>

      {/* Popover Footer: Manual Address */}
      <div
        className={`px-3 py-3 border-t ${dividerClass} ${
          isDark ? 'bg-black/25' : 'bg-slate-50/80'
        }`}
      >
        <form onSubmit={(e) => void handleManualConnect(e)} className="space-y-1.5">
          <div className="flex items-center gap-2">
            <label className="sr-only" htmlFor={manualInputId}>
              {t('hostSwitcher.manualAddressLabel')}
            </label>
            <input
              id={manualInputId}
              type="text"
              dir="ltr"
              value={manualAddress}
              onChange={(e) => {
                setManualAddress(e.target.value);
                if (probeError) setProbeError(null);
              }}
              placeholder={t('hostSwitcher.manualPlaceholder')}
              data-testid="host-switcher-manual-input"
              className={`flex-1 min-w-0 h-8 px-3 rounded-lg border text-xs font-mono focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] ${inputClass}`}
            />
            <button
              type="submit"
              disabled={isProbing || !manualAddress.trim()}
              data-testid="host-switcher-connect-btn"
              className={`apple-press shrink-0 min-h-[32px] h-8 px-3 rounded-lg text-xs font-medium border transition-colors disabled:opacity-50 inline-flex items-center gap-1.5 ${secondaryBtnClass} ${INTERACTIVE_FOCUS_RING_CLASS}`}
            >
              {isProbing && <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />}
              <span>{isProbing ? t('hostSwitcher.connecting') : t('hostSwitcher.connect')}</span>
            </button>
          </div>
          <LiveStatusRegion
            politeness="assertive"
            active={Boolean(probeError)}
            data-testid="host-switcher-probe-error"
            className={`text-[11px] font-medium leading-snug ${
              isDark ? 'text-rose-400' : 'text-rose-700'
            }`}
          >
            {probeError}
          </LiveStatusRegion>
        </form>
      </div>
      </m.div>
    </div>
    </>
  );
};
