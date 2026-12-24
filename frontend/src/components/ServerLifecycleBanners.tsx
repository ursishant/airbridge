import React, { useState } from 'react';
import { Activity, Check, Copy, ExternalLink, Power, RefreshCw, Users, UserX, WifiOff } from 'lucide-react';
import { copyToClipboard } from '../utils/clipboard';
import type { ConnectionState, ServerMigrationState } from '../hooks/useWebSocket';
import { useTranslation } from '../i18n';

type ConnectionStatusBannerIconTone = 'danger' | 'warning';

const CONNECTION_STATUS_BANNER_ICON_STYLES: Record<ConnectionStatusBannerIconTone, React.CSSProperties> = {
  danger: { background: 'rgba(225, 29, 72, 0.1)', color: 'var(--status-danger-text)' },
  warning: { background: 'rgba(245, 158, 11, 0.12)', color: 'var(--status-warning-text)' },
};

interface ConnectionStatusBannerProps {
  role: 'alert' | 'region' | 'status';
  ariaLabel: string;
  testId?: string;
  borderClassName: string;
  paddingClassName: string;
  iconTone: ConnectionStatusBannerIconTone;
  icon: React.ReactNode;
  title: string;
  description: React.ReactNode;
  primaryActionLabel?: string;
  diagnosticsLabel?: string;
  onPrimaryAction?: () => void;
  onOpenDiagnostics?: () => void;
  actions?: React.ReactNode;
}

const ConnectionStatusBanner: React.FC<ConnectionStatusBannerProps> = ({
  role,
  ariaLabel,
  testId,
  borderClassName,
  paddingClassName,
  iconTone,
  icon,
  title,
  description,
  primaryActionLabel,
  diagnosticsLabel,
  onPrimaryAction,
  onOpenDiagnostics,
  actions,
}) => (
  <div
    role={role}
    aria-label={ariaLabel}
    data-testid={testId}
    className={`ab-card ${paddingClassName} flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 ${borderClassName}`}
  >
    <div className="flex items-center gap-3 min-w-0">
      <div
        className="w-10 h-10 rounded-xl flex items-center justify-center shrink-0"
        style={CONNECTION_STATUS_BANNER_ICON_STYLES[iconTone]}
      >
        {icon}
      </div>
      <div className="min-w-0">
        <h2 className="font-display text-sm font-bold" style={{ color: 'var(--text-primary)' }}>
          {title}
        </h2>
        <p className="text-xs mt-0.5" style={{ color: 'var(--text-secondary)' }}>
          {description}
        </p>
      </div>
    </div>
    <div className="flex flex-wrap items-center gap-2 shrink-0 self-stretch sm:self-auto">
      {actions ?? (
        <>
          <button
            type="button"
            onClick={onPrimaryAction}
            className="ab-btn ab-btn-primary text-xs h-9 px-4 flex-1 sm:flex-none"
          >
            <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
            <span>{primaryActionLabel}</span>
          </button>
          <button
            type="button"
            onClick={onOpenDiagnostics}
            className="ab-btn ab-btn-ghost text-xs h-9 px-3.5 flex-1 sm:flex-none"
          >
            <Activity className="w-3.5 h-3.5" aria-hidden="true" />
            <span>{diagnosticsLabel}</span>
          </button>
        </>
      )}
    </div>
  </div>
);

interface ServerLifecycleBannersProps {
  isConnected: boolean;
  connectionState: ConnectionState;
  kickedInfo: { message?: string } | null;
  lastCloseEvent: { code?: number | null; reason?: string } | null;
  roomFullInfo: { currentCount: number; maxParticipants: number } | null;
  reconnectAttempt: number;
  serverMigration: ServerMigrationState | null;
  onRetryMigration: () => void;
  onRetryConnection: () => void;
  onOpenDiagnostics: () => void;
  showToast: (msg: string, type?: 'info' | 'success' | 'error') => void;
}

export const ServerLifecycleBanners: React.FC<ServerLifecycleBannersProps> = ({
  isConnected,
  connectionState,
  kickedInfo,
  lastCloseEvent,
  roomFullInfo,
  reconnectAttempt,
  serverMigration,
  onRetryMigration,
  onRetryConnection,
  onOpenDiagnostics,
  showToast,
}) => {
  const { t } = useTranslation();
  const [copiedMigrationAddress, setCopiedMigrationAddress] = useState(false);

  return (
    <>
      {/* Persistent Removed by Host (4004) Banner */}
      {!isConnected && connectionState === 'kicked' && (
        <ConnectionStatusBanner
          role="alert"
          ariaLabel={t('app.removedByHostAria')}
          borderClassName="border-rose-500/40"
          paddingClassName="p-5"
          iconTone="danger"
          icon={<UserX className="w-5 h-5" aria-hidden="true" />}
          title={t('app.kickedTitle')}
          description={
            <>
              {kickedInfo?.message || lastCloseEvent?.reason || t('app.kickedDesc')}{' '}
              <span className="font-mono" style={{ color: 'var(--text-tertiary)' }}>(Code 4004)</span>
            </>
          }
          primaryActionLabel={t('app.rejoin')}
          diagnosticsLabel={t('header.diagnostics')}
          onPrimaryAction={onRetryConnection}
          onOpenDiagnostics={onOpenDiagnostics}
        />
      )}

      {/* Room Full Capacity Notice (4003) */}
      {(roomFullInfo || (!isConnected && connectionState === 'room_full')) && (
        <ConnectionStatusBanner
          role="region"
          ariaLabel={t('app.roomFullTitle')}
          borderClassName="border-amber-500/40"
          paddingClassName="p-5"
          iconTone="warning"
          icon={<Users className="w-5 h-5" aria-hidden="true" />}
          title={
            roomFullInfo
              ? `${t('app.roomFullTitle')} (${roomFullInfo.currentCount}/${roomFullInfo.maxParticipants})`
              : t('app.roomFullTitle')
          }
          description={
            roomFullInfo
              ? t('app.roomFullDesc', { limit: roomFullInfo.maxParticipants })
              : lastCloseEvent?.reason || t('app.roomFullDesc', { limit: '' })
          }
          primaryActionLabel={t('common.retry')}
          diagnosticsLabel={t('header.diagnostics')}
          onPrimaryAction={onRetryConnection}
          onOpenDiagnostics={onOpenDiagnostics}
        />
      )}

      {/* Persistent Server Restart / Address Migration Banner */}
      {serverMigration && (
        <ConnectionStatusBanner
          role={serverMigration.status === 'manual_required' ? 'alert' : 'status'}
          ariaLabel={t('app.serverMigrationAria')}
          testId="server-migration-banner"
          borderClassName="border-amber-500/40"
          paddingClassName="p-5"
          iconTone="warning"
          icon={
            <RefreshCw
              className={`w-5 h-5 ${serverMigration.status === 'probing' ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
          }
          title={
            serverMigration.status === 'manual_required'
              ? t('app.serverMovedTitle')
              : t('app.serverRestartingTitle')
          }
          description={
            <>
              <span>
                {serverMigration.status === 'manual_required'
                  ? t('app.serverMovedDesc', { origin: serverMigration.targetOrigin })
                  : t('app.serverRestartingDesc', { origin: serverMigration.targetOrigin })}
              </span>
              <span
                dir="ltr"
                className="block text-[11px] font-mono mt-1 truncate"
                style={{ color: 'var(--text-tertiary)' }}
              >
                {serverMigration.targetUrl}
              </span>
            </>
          }
          actions={
            <>
              <a
                href={serverMigration.targetUrl}
                className="ab-btn ab-btn-primary text-xs h-9 px-4 flex-1 sm:flex-none"
              >
                <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
                <span>{t('app.openNewAddress')}</span>
              </a>
              <button
                type="button"
                onClick={async () => {
                  const ok = await copyToClipboard(serverMigration.targetUrl);
                  if (ok) {
                    setCopiedMigrationAddress(true);
                    showToast(t('app.addressCopied'), 'success');
                    setTimeout(() => setCopiedMigrationAddress(false), 2000);
                  }
                }}
                className="ab-btn ab-btn-ghost text-xs h-9 px-3.5 flex-1 sm:flex-none"
              >
                {copiedMigrationAddress ? (
                  <Check className="w-3.5 h-3.5" aria-hidden="true" />
                ) : (
                  <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                )}
                <span>{copiedMigrationAddress ? t('common.copied') : t('app.copyAddress')}</span>
              </button>
              <button
                type="button"
                onClick={onRetryMigration}
                className="ab-btn ab-btn-ghost text-xs h-9 px-3.5 flex-1 sm:flex-none"
              >
                <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
                <span>{t('common.retry')}</span>
              </button>
            </>
          }
        />
      )}

      {/* Persistent Server Stopped Banner */}
      {!isConnected && connectionState === 'server_stopped' && (
        <ConnectionStatusBanner
          role="alert"
          ariaLabel={t('app.serverStoppedAria')}
          testId="server-stopped-banner"
          borderClassName="border-rose-500/40"
          paddingClassName="p-5"
          iconTone="danger"
          icon={<Power className="w-5 h-5" aria-hidden="true" />}
          title={t('app.serverStoppedTitle')}
          description={t('app.serverStoppedDesc')}
          primaryActionLabel={t('troubleshooter.reconnect')}
          diagnosticsLabel={t('header.diagnostics')}
          onPrimaryAction={onRetryConnection}
          onOpenDiagnostics={onOpenDiagnostics}
        />
      )}

      {/* Persistent Offline / Reconnecting Recovery Banner */}
      {!isConnected &&
        !serverMigration &&
        connectionState !== 'kicked' &&
        connectionState !== 'room_full' &&
        connectionState !== 'server_stopped' &&
        !roomFullInfo && (
          <ConnectionStatusBanner
            role="status"
            ariaLabel={t('common.disconnected')}
            borderClassName="border-amber-500/40"
            paddingClassName="p-4 sm:p-5"
            iconTone={connectionState === 'offline' ? 'danger' : 'warning'}
            icon={<WifiOff className="w-5 h-5" aria-hidden="true" />}
            title={connectionState === 'offline' ? t('common.offline') : t('common.reconnecting')}
            description={
              <>
                {lastCloseEvent?.reason || t('app.offlineBanner')}
                {lastCloseEvent?.code ? ` (Code ${lastCloseEvent.code})` : ''}
                {connectionState === 'reconnecting' && reconnectAttempt > 0 ? ` · #${reconnectAttempt}` : ''}
              </>
            }
            primaryActionLabel={t('troubleshooter.reconnect')}
            diagnosticsLabel={t('header.diagnostics')}
            onPrimaryAction={onRetryConnection}
            onOpenDiagnostics={onOpenDiagnostics}
          />
        )}
    </>
  );
};

export default ServerLifecycleBanners;
