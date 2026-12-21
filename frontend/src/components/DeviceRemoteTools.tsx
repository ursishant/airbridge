import { serverUrl } from '../utils/serverUrl';
import React, { useState } from 'react';
import { ExternalLink, Globe, QrCode, WifiOff, Star, Pencil } from 'lucide-react';
import type { ConnectedDevice, ServerInfo } from '../hooks/useWebSocket';
import { deduplicateDevices } from '../hooks/useWebSocket';
import type { PeerTargetMeta } from '../hooks/usePeerPreferences';
import {
  resolvePeerDisplayLabel,
  sortPeersByFavorite,
  type PeerPreferenceRecord,
} from '../utils/peerPreferences';
import { PeerRenamePopover } from './PeerRenamePopover';
import { INTERACTIVE_FOCUS_RING_CLASS } from './InteractiveSurface';
import { getAuthHeaders } from '../utils/device';
import { M3BatteryPill, M3VolumeIcon, M3VibrateIcon } from './M3Icons';
import { DeviceOsIcon } from './DeviceOsIcon';
import { getHostLabel } from '../utils/deviceOs';
import { useTranslation } from '../i18n';

interface DeviceRemoteToolsProps {
  isConnected: boolean;
  devices: ConnectedDevice[];
  myDeviceId?: string;
  serverInfo?: ServerInfo | null;
  onRingPhone: () => void;
  onPingMac: () => void;
  showToast: (msg: string) => void;
  onOpenPairing?: () => void;
  onOpenDiagnostics?: () => void;
  peerPreferences?: Record<string, PeerPreferenceRecord>;
  onToggleFavorite?: (peer: PeerTargetMeta) => void;
  onSetNickname?: (peer: PeerTargetMeta, nickname: string) => void;
}

export const DeviceRemoteTools: React.FC<DeviceRemoteToolsProps> = ({
  isConnected,
  devices,
  myDeviceId,
  serverInfo,
  onRingPhone,
  onPingMac,
  showToast,
  onOpenPairing,
  onOpenDiagnostics,
  peerPreferences = {},
  onToggleFavorite,
  onSetNickname,
}) => {
  const { t } = useTranslation();
  const [remoteUrl, setRemoteUrl] = useState('');
  const [isRingingLocal, setIsRingingLocal] = useState(false);
  const [renamingPeerId, setRenamingPeerId] = useState<string | null>(null);
  const [fallbackConnectedAt] = useState(() => Date.now());

  const hostLabel = getHostLabel(serverInfo);
  const isHost = Boolean(serverInfo?.isHost);

  const handleOpenRemoteUrl = async (e: React.SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!isConnected || !remoteUrl.trim()) return;

    let formattedUrl = remoteUrl.trim();
    if (!/^https?:\/\//i.test(formattedUrl)) {
      formattedUrl = 'https://' + formattedUrl;
    }

    try {
      const res = await fetch(serverUrl('/api/open-url'), {
        method: 'POST',
        headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ url: formattedUrl }),
      });

      if (res.ok) {
        showToast(`Opened on ${hostLabel}`);
        setRemoteUrl('');
      } else if (res.status === 403) {
        const data = await res.json().catch(() => null);
        showToast(data?.error || `Only ${hostLabel} can open URLs in the host browser`);
      } else {
        showToast('Failed to open URL');
      }
    } catch {
      showToast('Error sending URL');
    }
  };

  const triggerRingPhone = () => {
    if (!isConnected) return;
    setIsRingingLocal(true);
    onRingPhone();
    showToast('Ringing paired phones...');
    setTimeout(() => setIsRingingLocal(false), 5000);
  };

  const triggerPingMac = () => {
    if (!isConnected) return;
    onPingMac();
    showToast(`Chime played on ${hostLabel}`);
  };

  const cleanDevices = deduplicateDevices(devices);
  const otherDevices = myDeviceId
    ? cleanDevices.filter((d) => d.id !== myDeviceId)
    : cleanDevices;
  const mobilePeers = otherDevices.filter((d) => d.os === 'Android' || d.os === 'iOS');
  const hasRemotePeers = otherDevices.length > 0;
  const hasMobilePeers = mobilePeers.length > 0;
  const rawDisplayDevices =
    cleanDevices.length > 0
      ? cleanDevices
      : isConnected
      ? [
          {
            id: 'local_host',
            name: `${hostLabel} Host`,
            os: hostLabel as any,
            ip: serverInfo?.primaryIp || '127.0.0.1',
            connectedAt: fallbackConnectedAt,
            battery: null,
          },
        ]
      : [];
  const displayDevices = sortPeersByFavorite(rawDisplayDevices, peerPreferences);

  return (
    <div className="max-w-3xl mx-auto w-full space-y-6">
      {!hasRemotePeers && onOpenPairing && (
        <div
          className="ab-card-flush px-4 py-3 flex flex-wrap items-center justify-between gap-3"
          role="region"
          aria-label="Pair a device for remote tools"
        >
          <p className="text-xs sm:text-sm" style={{ color: 'var(--text-secondary)' }}>
            {t('header.noPeers')}
          </p>
          <button
            type="button"
            onClick={onOpenPairing}
            className="ab-btn ab-btn-primary h-8 px-3 text-xs shrink-0"
          >
            <QrCode className="w-3.5 h-3.5" aria-hidden="true" />
            <span>{t('header.pair')}</span>
          </button>
        </div>
      )}

      {/* Connected Devices */}
      <div className="space-y-2.5">
        <div className="flex items-baseline justify-between px-1">
          <h1 className="font-display text-sm font-bold" style={{ color: 'var(--text-primary)' }}>
            {t('header.connectedDevices')}
          </h1>
          <span
            className="text-xs font-mono"
            style={{ color: isConnected ? 'var(--text-tertiary)' : 'var(--status-danger-text)' }}
          >
            {isConnected
              ? t('header.peersOnline', { count: displayDevices.length })
              : t('common.offline')}
          </span>
        </div>

        {displayDevices.length > 0 ? (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 items-start">
            {displayDevices.map((device) => {
              const isRemotePeer = device.id !== myDeviceId && device.id !== 'local_host';
              const pref = isRemotePeer ? peerPreferences[device.id] : undefined;
              const resolved = resolvePeerDisplayLabel(device, pref);
              const isRenaming = renamingPeerId === device.id;
              return (
                <div
                  key={device.id}
                  className={`ab-card-flush px-3.5 py-3 ${!isConnected ? 'opacity-75' : ''}`}
                  style={
                    resolved.isFavorite
                      ? { borderColor: 'rgba(245, 158, 11, 0.45)' }
                      : undefined
                  }
                >
                  <div className="flex items-center justify-between gap-2.5">
                    <div className="flex items-center gap-2.5 min-w-0">
                      {isRemotePeer && onToggleFavorite && (
                        <button
                          type="button"
                          onClick={() =>
                            onToggleFavorite({
                              id: device.id,
                              name: device.name,
                              os: device.os,
                              isOnline: isConnected,
                            })
                          }
                          aria-pressed={resolved.isFavorite}
                          aria-label={
                            resolved.isFavorite
                              ? `Remove ${resolved.primaryName} from favorites`
                              : `Add ${resolved.primaryName} to favorites`
                          }
                          title={resolved.isFavorite ? 'Unpin favorite' : 'Pin as favorite'}
                          className={`apple-press min-w-[28px] min-h-[28px] rounded-lg inline-flex items-center justify-center shrink-0 transition-colors ${INTERACTIVE_FOCUS_RING_CLASS}`}
                          style={{
                            color: resolved.isFavorite ? 'var(--status-warning-bar)' : 'var(--icon-muted)',
                          }}
                        >
                          <Star
                            className="w-3.5 h-3.5"
                            fill={resolved.isFavorite ? 'currentColor' : 'none'}
                            aria-hidden="true"
                          />
                        </button>
                      )}
                      <div
                        className="w-9 h-9 rounded-lg flex items-center justify-center shrink-0"
                        style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
                      >
                        <DeviceOsIcon os={device.os || device.name} className="w-5 h-5" active={isConnected} />
                      </div>
                      <div className="min-w-0">
                        <p className="font-display text-xs font-bold truncate" style={{ color: 'var(--text-primary)' }}>
                          {resolved.primaryName}
                        </p>
                        <p className="text-[11px] font-mono truncate" style={{ color: 'var(--text-tertiary)' }}>
                          {resolved.secondaryLabel}
                        </p>
                      </div>
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0">
                      {!isConnected ? (
                        <span className="text-[11px] font-mono font-semibold shrink-0" style={{ color: 'var(--status-danger-text)' }}>
                          {t('common.offline')}
                        </span>
                      ) : device.battery ? (
                        <M3BatteryPill level={device.battery.level} charging={device.battery.charging} />
                      ) : (
                        <span className="text-[11px] font-mono" style={{ color: 'var(--status-success-text)' }}>
                          {t('common.online')}
                        </span>
                      )}

                      {isRemotePeer && onSetNickname && (
                        <button
                          type="button"
                          data-peer-rename-trigger={device.id}
                          onClick={() => setRenamingPeerId((cur) => (cur === device.id ? null : device.id))}
                          aria-expanded={isRenaming}
                          aria-label={`Rename ${resolved.primaryName}`}
                          title={`Rename ${resolved.primaryName}`}
                          className={`apple-press min-w-[28px] min-h-[28px] rounded-lg inline-flex items-center justify-center shrink-0 transition-colors ${INTERACTIVE_FOCUS_RING_CLASS}`}
                          style={{
                            color: isRenaming ? 'var(--text-primary)' : 'var(--icon-muted)',
                            background: isRenaming ? 'var(--surface-alt)' : 'transparent',
                          }}
                        >
                          <Pencil className="w-3.5 h-3.5" aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  </div>

                  {isRemotePeer && isRenaming && onSetNickname && (
                    <PeerRenamePopover
                      peerId={device.id}
                      rawName={device.name}
                      initialNickname={pref?.nickname ?? null}
                      onSave={(nickname) =>
                        onSetNickname(
                          { id: device.id, name: device.name, os: device.os, isOnline: isConnected },
                          nickname,
                        )
                      }
                      onClose={() => setRenamingPeerId(null)}
                      compact
                    />
                  )}
                </div>
              );
            })}
          </div>
        ) : (
          <div className="ab-card-flush p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-center gap-3 min-w-0">
              <div
                className="w-9 h-9 rounded-lg flex items-center justify-center shrink-0"
                style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)', color: 'var(--text-tertiary)' }}
              >
                <WifiOff className="w-4 h-4" aria-hidden="true" />
              </div>
              <div className="min-w-0">
                <p className="font-display text-xs font-bold" style={{ color: 'var(--text-primary)' }}>
                  No devices reachable while offline
                </p>
                <p className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                  Reconnect to the AirBridge host to view online peers.
                </p>
              </div>
            </div>
            {onOpenDiagnostics && (
              <button type="button" onClick={onOpenDiagnostics} className="ab-btn ab-btn-ghost h-8 px-3 text-xs shrink-0">
                {t('header.diagnostics')}
              </button>
            )}
          </div>
        )}
      </div>

      {/* Remote Actions */}
      <div className="space-y-2.5">
        <div className="flex items-baseline justify-between px-1">
          <h2 className="font-display text-sm font-bold" style={{ color: 'var(--text-primary)' }}>
            {t('tools.title')}
          </h2>
          {!isConnected && (
            <span className="text-[11px] font-mono" style={{ color: 'var(--text-tertiary)' }}>
              {t('common.offline')}
            </span>
          )}
        </div>

        <div className="ab-card divide-y" style={{ borderColor: 'var(--border)' }}>
          <div className="p-4 flex items-center justify-between gap-3" style={{ borderColor: 'var(--border)' }}>
            <div className="flex items-center gap-3 min-w-0">
              <M3VibrateIcon className="w-5 h-5 shrink-0" style={{ color: isConnected ? 'var(--success)' : 'var(--text-tertiary)' }} />
              <div className="min-w-0">
                <p className="font-display text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>
                  {t('tools.findPhone')}
                </p>
                <p className="text-xs truncate" style={{ color: 'var(--text-tertiary)' }}>
                  {t('tools.findPhoneDesc')}
                </p>
              </div>
            </div>

            <button
              type="button"
              onClick={triggerRingPhone}
              disabled={!isConnected || !hasMobilePeers || isRingingLocal}
              title={t('tools.findPhone')}
              className={`shrink-0 ${
                isRingingLocal
                  ? 'ab-btn bg-rose-600 text-white h-9 px-4 text-xs'
                  : 'ab-btn ab-btn-primary h-9 px-4 text-xs'
              }`}
            >
              {t('tools.ringDevice')}
            </button>
          </div>

          <div className="p-4 flex items-center justify-between gap-3" style={{ borderColor: 'var(--border)' }}>
            <div className="flex items-center gap-3 min-w-0">
              <M3VolumeIcon className="w-5 h-5 shrink-0" style={{ color: isConnected ? 'var(--accent)' : 'var(--text-tertiary)' }} />
              <div className="min-w-0">
                <p className="font-display text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>
                  {t('tools.pingHost')}
                </p>
                <p className="text-xs truncate" style={{ color: 'var(--text-tertiary)' }}>
                  {t('tools.pingHostDesc')}
                </p>
              </div>
            </div>

            <button
              type="button"
              onClick={triggerPingMac}
              disabled={!isConnected}
              className="ab-btn ab-btn-ghost h-9 px-4 text-xs shrink-0"
            >
              {t('tools.pingHost')}
            </button>
          </div>

          {isHost && (
            <div className="p-4 space-y-3" style={{ borderColor: 'var(--border)' }}>
              <div className="flex items-center gap-3 min-w-0">
                <Globe className="w-5 h-5 shrink-0" style={{ color: isConnected ? 'var(--accent)' : 'var(--text-tertiary)' }} />
                <div className="min-w-0">
                  <p className="font-display text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>
                    {t('common.open')} ({hostLabel})
                  </p>
                  <p className="text-xs truncate" style={{ color: 'var(--text-tertiary)' }}>
                    {t('tools.subtitle')}
                  </p>
                </div>
              </div>

              <form onSubmit={handleOpenRemoteUrl} className="flex flex-col sm:flex-row gap-2">
                <input
                  type="text"
                  value={remoteUrl}
                  onChange={(e) => setRemoteUrl(e.target.value)}
                  disabled={!isConnected}
                  placeholder="https://example.com"
                  className="ab-input flex-1 text-xs h-9 px-3.5 disabled:opacity-50"
                />
                <button
                  type="submit"
                  disabled={!isConnected || !remoteUrl.trim()}
                  className="ab-btn ab-btn-primary h-9 px-4 text-xs w-full sm:w-auto shrink-0"
                >
                  <span>{t('common.open')}</span>
                  <ExternalLink className="w-3.5 h-3.5" />
                </button>
              </form>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
