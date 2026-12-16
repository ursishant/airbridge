import { serverUrl } from '../utils/serverUrl';
import React, { useState, useEffect } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import {
  Check,
  Command,
  ChevronDown,
  Pencil,
  Upload,
  AlertCircle,
  CheckCircle2,
  AlertTriangle,
  Info,
  Volume2,
  Zap,
  Users,
  X,
  UserMinus,
  Settings,
} from 'lucide-react';
import type { ConnectedDevice, ServerInfo, RoomSettings } from '../hooks/useWebSocket';
import type { ToastInfo } from './DynamicIsland';
import {
  M3AirDropIcon,
  M3QrCodeIcon,
  M3SunIcon,
  M3MoonIcon,
  M3ClipboardIcon,
  M3ChatIcon,
  M3ShieldLockIcon,
  M3BatteryPill,
} from './M3Icons';
import { AirBridgeEmblem } from './AirBridgeLogo';
import { DeviceOsIcon, getHostLabel } from './DeviceOsIcon';
import { formatSecondsCompact } from '../utils/formatDuration';
import { getAuthHeaders } from '../utils/device';

export type TabType = 'files' | 'clipboard' | 'chat';

interface HeaderProps {
  isConnected: boolean;
  devices: ConnectedDevice[];
  myDeviceId?: string;
  serverInfo: ServerInfo | null;
  deviceName: string;
  isAndroid: boolean;
  isMac: boolean;
  isWindows?: boolean;
  officeSecurityEnabled?: boolean;
  officePin?: string;
  roomSettings: RoomSettings;
  onKickDevice?: (deviceId: string) => Promise<boolean>;
  theme: 'dark' | 'light';
  activeTab?: TabType;
  onTabChange?: (tab: TabType) => void;
  chatCount?: number;
  clipboardCount?: number;
  isTransferring?: boolean;
  transferProgress?: number;
  transferFileName?: string;
  transferSpeedMBs?: number;
  transferElapsedSecs?: number;
  activeToast?: ToastInfo | string | null;
  onToggleTheme: () => void;
  onOpenQR: () => void;
  onOpenOnTheGo: () => void;
  onOpenSecuritySettings?: () => void;
  onOpenCommandPalette?: () => void;
  onUpdateName: (name: string) => void;
  onRingPhone: () => void;
  onPingMac: () => void;
  onShowToast?: (msg: string, type?: ToastInfo['type']) => void;
}

export const Header: React.FC<HeaderProps> = ({
  isConnected,
  devices,
  myDeviceId = '',
  serverInfo,
  deviceName,
  theme,
  officeSecurityEnabled = false,
  officePin = '',
  roomSettings,
  onKickDevice,
  activeTab = 'files',
  onTabChange,
  chatCount = 0,
  clipboardCount = 0,
  isTransferring = false,
  transferProgress = 0,
  transferFileName,
  transferSpeedMBs,
  transferElapsedSecs,
  activeToast = null,
  onToggleTheme,
  onOpenQR,
  onOpenSecuritySettings,
  onOpenCommandPalette,
  onUpdateName,
  onRingPhone,
  onPingMac,
  onShowToast,
}) => {
  const [isExpanded, setIsExpanded] = useState(false);
  const [isEditingName, setIsEditingName] = useState(false);
  const [tempName, setTempName] = useState(deviceName);
  const [remoteUrl, setRemoteUrl] = useState('');
  const [openingUrl, setOpeningUrl] = useState(false);

  const isDark = theme === 'dark';
  const isHost = Boolean(serverInfo?.isHost);
  const hostLabel = getHostLabel(serverInfo);
  const otherDevices = devices.filter((d) => d.id !== myDeviceId);
  const totalOnline = Math.max(devices.length, isConnected ? 1 : 0);
  const maxLimit = Number(roomSettings?.maxParticipants) || 0;

  useEffect(() => {
    if (!isExpanded) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setIsExpanded(false);
        setIsEditingName(false);
      }
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [isExpanded]);

  const handleSaveName = (e: React.FormEvent) => {
    e.preventDefault();
    if (tempName.trim()) {
      onUpdateName(tempName.trim());
      setIsEditingName(false);
    }
  };

  const handleOpenRemoteUrl = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!remoteUrl.trim() || openingUrl) return;

    let formattedUrl = remoteUrl.trim();
    if (!/^https?:\/\//i.test(formattedUrl)) {
      formattedUrl = 'https://' + formattedUrl;
    }

    setOpeningUrl(true);
    try {
      const res = await fetch(serverUrl('/api/open-url'), {
        method: 'POST',
        headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ url: formattedUrl }),
      });

      if (res.ok) {
        onShowToast?.(`Opened on ${hostLabel}`, 'success');
        setRemoteUrl('');
      } else if (res.status === 403) {
        const data = await res.json().catch(() => null);
        onShowToast?.(data?.error || `Only ${hostLabel} can open URLs in the host browser`, 'error');
      } else {
        onShowToast?.('Failed to open URL', 'error');
      }
    } catch {
      onShowToast?.('Error sending URL', 'error');
    } finally {
      setOpeningUrl(false);
    }
  };

  const toast: ToastInfo | null =
    typeof activeToast === 'string'
      ? {
          message: activeToast,
          type: /fail|error|denied|reject|timed out|abort|full/i.test(activeToast)
            ? 'error'
            : /success|beamed|synced|uploaded|unlocked|installed|received|copied|saved|opened/i.test(activeToast)
            ? 'success'
            : /warning|incorrect|disconnected|caution|removed/i.test(activeToast)
            ? 'warning'
            : 'info',
        }
      : activeToast;

  const toastIcon = {
    error: <AlertCircle className="w-3.5 h-3.5 text-rose-500 shrink-0" />,
    success: <CheckCircle2 className="w-3.5 h-3.5 text-emerald-500 shrink-0" />,
    warning: <AlertTriangle className="w-3.5 h-3.5 text-amber-500 shrink-0" />,
    info: <Info className="w-3.5 h-3.5 text-sky-500 shrink-0" />,
  };

  const tabs: { id: TabType; label: string; icon: React.ReactNode; badge?: number }[] = [
    { id: 'files', label: 'Transfer', icon: <M3AirDropIcon className="w-3.5 h-3.5" filled={activeTab === 'files'} /> },
    {
      id: 'clipboard',
      label: 'Clipboard',
      icon: <M3ClipboardIcon className="w-3.5 h-3.5" filled={activeTab === 'clipboard'} />,
      badge: clipboardCount,
    },
    { id: 'chat', label: 'Chat', icon: <M3ChatIcon className="w-3.5 h-3.5" filled={activeTab === 'chat'} />, badge: chatCount },
  ];

  const hasLiveActivity = isTransferring || !!toast;
  const brandTitle =
    roomSettings?.roomName && roomSettings.roomName !== 'AirBridge Room' ? roomSettings.roomName : 'AirBridge';

  const statusText = !isConnected
    ? (window.location.protocol === 'chrome-extension:' ? 'Offline' : '...')
    : maxLimit > 0
    ? `${totalOnline}/${maxLimit}`
    : otherDevices.length > 0
    ? `${totalOnline}`
    : 'Ready';

  // Theme-adaptive Dynamic Island tokens (Light surface in Light Mode, Obsidian in Dark Mode)
  const islandText = isDark ? 'text-white' : 'text-[#111827]';
  const islandMuted = isDark ? 'text-zinc-400' : 'text-gray-500';
  const islandDivider = isDark ? 'bg-white/10' : 'bg-black/10';
  const islandPillActive = isDark ? 'bg-white text-[#0B0B0E]' : 'bg-[#111827] text-white';
  const islandSoftBg = isDark ? 'bg-white/[0.06]' : 'bg-black/[0.04]';
  const islandHoverBg = isDark ? 'hover:bg-white/[0.12]' : 'hover:bg-black/[0.08]';
  const islandBorder = isDark ? 'border-white/[0.08]' : 'border-black/[0.08]';
  const islandCard = isDark ? 'bg-white/[0.03] border-white/[0.07]' : 'bg-black/[0.025] border-black/[0.07]';
  const islandInput = isDark
    ? 'bg-black/30 border-white/10 text-zinc-100 placeholder-zinc-500 focus:border-sky-500/50'
    : 'bg-white border-black/10 text-[#111827] placeholder-gray-400 focus:border-sky-500/50';

  return (
    <>
      <AnimatePresence>
        {isExpanded && (
          <motion.div
            key="island-backdrop"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.16 }}
            onClick={() => {
              setIsExpanded(false);
              setIsEditingName(false);
            }}
            className="fixed inset-0 z-30 bg-black/20 backdrop-blur-[3px]"
          />
        )}
      </AnimatePresence>

      {/* Floating Dynamic Island (Theme-Adaptive: Light in Light Mode, Obsidian in Dark Mode) */}
      <div className="fixed top-3 inset-x-0 z-40 flex justify-center pointer-events-none px-3 sm:px-4">
        <motion.div
          initial={false}
          animate={{
            borderRadius: isExpanded ? 24 : 21,
            boxShadow: isExpanded
              ? isDark
                ? '0 24px 60px -12px rgba(0, 0, 0, 0.55)'
                : '0 24px 55px -12px rgba(15, 23, 42, 0.18)'
              : isDark
              ? '0 10px 28px -8px rgba(0, 0, 0, 0.4)'
              : '0 10px 28px -8px rgba(15, 23, 42, 0.12)',
          }}
          transition={{ type: 'spring', stiffness: 460, damping: 34, mass: 0.8 }}
          className={`pointer-events-auto overflow-hidden select-none border ${islandText} ${
            isExpanded
              ? 'w-full max-w-[680px]'
              : 'w-auto md:w-[680px] max-w-[calc(100vw-24px)]'
          }`}
          style={{
            background: isDark ? 'rgba(22, 22, 27, 0.97)' : 'rgba(255, 255, 255, 0.97)',
            borderColor: isDark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(15, 23, 42, 0.1)',
            willChange: 'transform, border-radius',
          }}
        >
          {/* ─── Compact Dynamic Island Capsule Row ─── */}
          <div className="flex items-center justify-between gap-1.5 sm:gap-2 px-2 py-1.5 sm:px-2.5">
            {/* Left: Brand / Room Identity + Live Occupancy Pill */}
            <button
              type="button"
              onClick={() => setIsExpanded((p) => !p)}
              className={`apple-press flex items-center gap-1.5 sm:gap-2 pr-1.5 py-0.5 rounded-full transition-colors shrink-0 min-w-0 ${islandHoverBg}`}
              title={isExpanded ? 'Close Room controls' : 'Open Room controls'}
            >
              <span className={`w-6 h-6 sm:w-7 sm:h-7 rounded-full flex items-center justify-center shrink-0 ${islandPillActive}`}>
                <AirBridgeEmblem className="w-3.5 h-3.5" />
              </span>
              <span className="font-display font-bold text-xs tracking-tight truncate max-w-[74px] sm:max-w-[120px]">
                {brandTitle}
              </span>
              <span
                className={`flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-mono shrink-0 border ${
                  isConnected
                    ? 'bg-emerald-500/15 border-emerald-500/20'
                    : `${islandSoftBg} ${islandBorder}`
                }`}
              >
                <span
                  className={`w-1.5 h-1.5 rounded-full ${
                    !isConnected
                      ? 'bg-amber-400'
                      : maxLimit > 0 && totalOnline >= maxLimit
                      ? 'bg-amber-400'
                      : 'bg-emerald-500'
                  }`}
                />
                <span className={isConnected ? 'text-emerald-500 font-semibold' : 'text-amber-500'}>
                  {statusText}
                </span>
              </span>
            </button>

            {/* Center: Desktop Navigation Pills (3 Primary Tabs) */}
            {onTabChange && (
              <>
                <span className={`hidden md:block w-px h-4 shrink-0 ${islandDivider}`} />
                <nav aria-label="Primary Navigation" className="hidden md:flex items-center gap-0.5 shrink-0">
                  {tabs.map((tab) => {
                    const active = activeTab === tab.id;
                    return (
                      <button
                        key={tab.id}
                        type="button"
                        onClick={() => onTabChange(tab.id)}
                        className={`relative flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] transition-colors shrink-0 ${
                          active
                            ? isDark
                              ? 'text-[#0B0B0E] font-semibold'
                              : 'text-white font-semibold'
                            : `${islandMuted} font-medium ${islandHoverBg}`
                        }`}
                      >
                        {active && (
                          <motion.div
                            layoutId="islandTabPill"
                            className={`absolute inset-0 rounded-full ${isDark ? 'bg-white' : 'bg-[#111827]'}`}
                            transition={{ type: 'spring', stiffness: 500, damping: 36 }}
                          />
                        )}
                        <span className="relative z-10 flex items-center gap-1.5">
                          {tab.icon}
                          <span>{tab.label}</span>
                          {tab.badge && tab.badge > 0 ? (
                            <span
                              className={`inline-flex items-center justify-center text-[9px] px-1.5 py-0.5 leading-none rounded-full font-mono tabular-nums ${
                                active
                                  ? isDark
                                    ? 'bg-black/10 text-[#0B0B0E]'
                                    : 'bg-white/20 text-white'
                                  : isDark
                                  ? 'bg-white/10 text-zinc-300'
                                  : 'bg-black/[0.06] text-gray-600'
                              }`}
                            >
                              {tab.badge}
                            </span>
                          ) : null}
                        </span>
                      </button>
                    );
                  })}
                </nav>
                <span className={`hidden md:block w-px h-4 shrink-0 ${islandDivider}`} />
              </>
            )}

            {/* Right: Security + Theme + Pair + Room */}
            <div className="flex items-center gap-1 sm:gap-1.5 shrink-0">
              {onOpenSecuritySettings && (
                <button
                  type="button"
                  onClick={() => {
                    setIsExpanded(false);
                    onOpenSecuritySettings();
                  }}
                  className={`apple-press w-7 h-7 rounded-full flex items-center justify-center border transition-colors shrink-0 ${
                    officeSecurityEnabled
                      ? 'bg-emerald-500/15 text-emerald-500 border-emerald-500/25'
                      : `${islandSoftBg} ${islandHoverBg} ${islandBorder} ${islandMuted}`
                  }`}
                  aria-label={officeSecurityEnabled ? `Room PIN Active: ${officePin}` : 'Room & Security Settings'}
                  title={officeSecurityEnabled ? `Room PIN Active: ${officePin}` : 'Room & Security Settings'}
                >
                  <M3ShieldLockIcon className="w-3.5 h-3.5" filled={officeSecurityEnabled} />
                </button>
              )}

              <button
                type="button"
                onClick={onToggleTheme}
                className={`apple-press w-7 h-7 rounded-full flex items-center justify-center border transition-colors shrink-0 ${islandSoftBg} ${islandHoverBg} ${islandBorder}`}
                aria-label="Toggle color theme"
                title={`Switch to ${isDark ? 'Light' : 'Dark'} mode`}
              >
                {isDark ? (
                  <M3SunIcon className="w-3.5 h-3.5 text-amber-400" />
                ) : (
                  <M3MoonIcon className="w-3.5 h-3.5 text-[#111827]" />
                )}
              </button>

              <button
                type="button"
                onClick={onOpenQR}
                className={`apple-press inline-flex items-center gap-1 sm:gap-1.5 h-7 px-2 sm:px-2.5 rounded-full text-[11px] font-semibold shrink-0 ${islandPillActive}`}
                title="Pair Device via QR"
              >
                <M3QrCodeIcon className="w-3 h-3" />
                <span>Pair</span>
              </button>

              <button
                type="button"
                onClick={() => setIsExpanded((p) => !p)}
                aria-expanded={isExpanded}
                aria-label={isExpanded ? 'Close Room controls' : 'Open Room controls'}
                title={isExpanded ? 'Close Room controls' : 'Open Room controls'}
                className={`apple-press inline-flex items-center gap-1 h-7 px-2 sm:px-2.5 rounded-full text-[11px] font-semibold border transition-colors shrink-0 ${
                  isExpanded
                    ? isDark
                      ? 'bg-white/15 text-white border-white/25'
                      : 'bg-black/10 text-[#111827] border-black/20'
                    : `${islandSoftBg} ${islandHoverBg} ${islandBorder} ${islandText}`
                }`}
              >
                <span>Room</span>
                <motion.div animate={{ rotate: isExpanded ? 180 : 0 }} transition={{ duration: 0.18 }}>
                  <ChevronDown className="w-3 h-3 opacity-75" />
                </motion.div>
              </button>
            </div>
          </div>

          {/* ─── Live Activity Strip ─── */}
          <AnimatePresence initial={false}>
            {hasLiveActivity && (
              <motion.div
                key="island-live-activity"
                initial={{ opacity: 0, height: 0 }}
                animate={{ opacity: 1, height: 'auto' }}
                exit={{ opacity: 0, height: 0 }}
                transition={{ duration: 0.18 }}
                className={`overflow-hidden border-t ${islandBorder}`}
              >
                {isTransferring ? (
                  <div className="px-4 py-2 space-y-1">
                    <div className="flex items-center justify-between gap-2.5 text-xs">
                      <div className="flex items-center gap-2 min-w-0">
                        <div className="relative w-4 h-4 flex items-center justify-center shrink-0">
                          <svg className="w-4 h-4 -rotate-90">
                            <circle
                              cx="8"
                              cy="8"
                              r="6"
                              stroke={isDark ? 'rgba(255,255,255,0.16)' : 'rgba(0,0,0,0.12)'}
                              strokeWidth="2"
                              fill="none"
                            />
                            <circle
                              cx="8"
                              cy="8"
                              r="6"
                              stroke="var(--accent)"
                              strokeWidth="2"
                              fill="none"
                              strokeDasharray={37.7}
                              strokeDashoffset={37.7 - (37.7 * transferProgress) / 100}
                              strokeLinecap="round"
                            />
                          </svg>
                          <Upload className="w-2 h-2 absolute" />
                        </div>
                        <span className="font-medium truncate max-w-[180px] sm:max-w-[300px]">
                          {transferFileName || 'Sending files...'}
                        </span>
                      </div>

                      <div className="flex items-center gap-2 font-mono text-[11px] shrink-0 tabular-nums">
                        {transferElapsedSecs !== undefined && transferElapsedSecs > 0 && (
                          <span className={islandMuted}>{formatSecondsCompact(transferElapsedSecs)}</span>
                        )}
                        {transferSpeedMBs !== undefined && transferSpeedMBs > 0 && (
                          <span className="text-emerald-500">{transferSpeedMBs} MB/s</span>
                        )}
                        <span className="font-semibold" style={{ color: 'var(--accent)' }}>
                          {transferProgress}%
                        </span>
                      </div>
                    </div>
                  </div>
                ) : toast ? (
                  <div className="px-4 py-2 flex items-center justify-center gap-2 text-xs">
                    {toastIcon[toast.type]}
                    <span className="font-medium truncate">{toast.message}</span>
                  </div>
                ) : null}
              </motion.div>
            )}
          </AnimatePresence>

          {/* ─── Flat, Single-Purpose Room Popover ─── */}
          <AnimatePresence initial={false}>
            {isExpanded && (
              <motion.section
                key="island-expanded-panel"
                aria-label="Room Controls Popover"
                initial={{ opacity: 0, height: 0 }}
                animate={{ opacity: 1, height: 'auto' }}
                exit={{ opacity: 0, height: 0 }}
                transition={{
                  height: { duration: 0.22, ease: [0.16, 1, 0.3, 1] },
                  opacity: { duration: 0.16, ease: 'easeOut' },
                }}
                className={`overflow-hidden border-t ${islandBorder}`}
              >
                <div className="p-4 space-y-3.5">
                  {/* Row 1: Device Identity + Command Palette & Room Settings */}
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      {isEditingName ? (
                        <form onSubmit={handleSaveName} className="flex items-center gap-1.5">
                          <input
                            type="text"
                            value={tempName}
                            onChange={(e) => setTempName(e.target.value)}
                            className={`border rounded-lg px-2.5 py-1 text-xs focus:outline-none w-36 ${islandInput}`}
                            autoFocus
                          />
                          <button type="submit" className={`p-1.5 rounded-lg ${islandPillActive}`} title="Save">
                            <Check className="w-3 h-3" />
                          </button>
                          <button
                            type="button"
                            onClick={() => setIsEditingName(false)}
                            className={`p-1.5 rounded-lg ${islandSoftBg} ${islandMuted}`}
                            aria-label="Cancel rename"
                          >
                            <X className="w-3 h-3" />
                          </button>
                        </form>
                      ) : (
                        <div className="flex items-center gap-2 min-w-0">
                          <span className="font-display text-sm font-bold truncate">{deviceName}</span>
                          <button
                            type="button"
                            onClick={() => {
                              setTempName(deviceName);
                              setIsEditingName(true);
                            }}
                            className={`p-1 rounded-md transition-colors ${islandMuted} ${islandHoverBg}`}
                            title="Rename device"
                            aria-label="Rename device"
                          >
                            <Pencil className="w-3 h-3" />
                          </button>
                          {isHost && (
                            <span
                              className={`text-[10px] font-mono font-semibold uppercase tracking-wider px-1.5 py-0.5 rounded border ${islandSoftBg} ${islandBorder} ${islandMuted}`}
                            >
                              HOST
                            </span>
                          )}
                        </div>
                      )}
                      <p className={`text-[11px] font-mono truncate mt-1 ${islandMuted}`}>
                        {serverInfo?.primaryIp ? `${serverInfo.primaryIp}:${serverInfo.port}` : 'Local LAN Ready'}
                        {maxLimit > 0 ? ` · ${totalOnline}/${maxLimit} in room` : ` · ${totalOnline} online`}
                      </p>
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0">
                      {onOpenCommandPalette && (
                        <button
                          type="button"
                          onClick={() => {
                            setIsExpanded(false);
                            onOpenCommandPalette();
                          }}
                          className={`apple-press inline-flex h-7 px-2.5 rounded-full text-[11px] font-mono items-center gap-1 border transition-colors ${islandSoftBg} ${islandHoverBg} ${islandBorder} ${islandMuted}`}
                          title="Command Palette (⌘K)"
                          aria-label="Open Command Palette"
                        >
                          <Command className="w-3 h-3" />
                          <span>K</span>
                        </button>
                      )}

                      {onOpenSecuritySettings && (
                        <button
                          type="button"
                          onClick={() => {
                            setIsExpanded(false);
                            onOpenSecuritySettings();
                          }}
                          className={`apple-press inline-flex h-7 px-3 rounded-full text-[11px] font-medium items-center gap-1.5 border transition-colors ${islandSoftBg} ${islandHoverBg} ${islandBorder}`}
                        >
                          <Settings className={`w-3.5 h-3.5 ${islandMuted}`} />
                          <span>Room Settings</span>
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Row 2: Devices & Remote Actions Card */}
                  <div className={`rounded-xl border p-3.5 space-y-3 ${islandCard}`}>
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <span className={`text-[10px] font-mono font-semibold uppercase tracking-wider flex items-center gap-1.5 ${islandMuted}`}>
                        <Users className="w-3.5 h-3.5 text-sky-400 shrink-0" />
                        <span>
                          {otherDevices.length > 0
                            ? `Devices & Remote (${otherDevices.length})`
                            : 'Devices & Remote'}
                        </span>
                      </span>

                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => {
                            onRingPhone();
                            onShowToast?.('Ringing paired phones...', 'info');
                          }}
                          className="apple-press h-7 px-2.5 rounded-full text-[11px] font-medium bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-500 border border-emerald-500/25 inline-flex items-center gap-1.5 transition-colors"
                        >
                          <Volume2 className="w-3 h-3 shrink-0" />
                          <span>Ring</span>
                        </button>

                        <button
                          type="button"
                          onClick={() => {
                            onPingMac();
                            onShowToast?.(`Pinged ${hostLabel}`, 'info');
                          }}
                          className="apple-press h-7 px-2.5 rounded-full text-[11px] font-medium bg-sky-500/10 hover:bg-sky-500/20 text-sky-500 border border-sky-500/25 inline-flex items-center gap-1.5 transition-colors"
                        >
                          <Zap className="w-3 h-3 shrink-0" />
                          <span>Ping {hostLabel}</span>
                        </button>
                      </div>
                    </div>

                    {/* Connected Peers List */}
                    {otherDevices.length > 0 && (
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 max-h-36 overflow-y-auto pr-0.5">
                        {otherDevices.map((dev) => (
                          <div
                            key={dev.id}
                            className={`flex items-center justify-between gap-2 px-2.5 py-2 rounded-xl border ${islandCard}`}
                          >
                            <div className="flex items-center gap-2 min-w-0">
                              <DeviceOsIcon os={dev.os} className="w-4 h-4 shrink-0" active />
                              <div className="min-w-0">
                                <p className="text-xs font-semibold truncate">{dev.name}</p>
                                <p className={`text-[10px] font-mono ${islandMuted}`}>{dev.os}</p>
                              </div>
                            </div>
                            <div className="flex items-center gap-1.5 shrink-0">
                              {dev.battery && <M3BatteryPill level={dev.battery.level} charging={dev.battery.charging} />}
                              {isHost && onKickDevice && (
                                <button
                                  type="button"
                                  onClick={() => onKickDevice(dev.id)}
                                  className={`p-1 rounded-md hover:text-rose-500 hover:bg-rose-500/10 transition-colors ${islandMuted}`}
                                  title={`Remove ${dev.name} from room`}
                                  aria-label={`Remove ${dev.name} from room`}
                                >
                                  <UserMinus className="w-3.5 h-3.5" />
                                </button>
                              )}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}

                    {/* Compact Open URL on Host Form */}
                    {isHost && (
                      <form onSubmit={handleOpenRemoteUrl} className="flex items-center gap-2">
                        <label htmlFor="room-popover-remote-url" className="sr-only">
                          Open URL on {hostLabel}
                        </label>
                        <input
                          id="room-popover-remote-url"
                          type="text"
                          value={remoteUrl}
                          onChange={(e) => setRemoteUrl(e.target.value)}
                          placeholder={`Open URL on ${hostLabel} (https://example.com)`}
                          aria-label={`Open URL on ${hostLabel}`}
                          className={`flex-1 min-w-0 border rounded-lg px-3 py-1.5 text-xs focus:outline-none focus:ring-1 focus:ring-sky-500/30 ${islandInput}`}
                        />
                        <button
                          type="submit"
                          disabled={openingUrl || !remoteUrl.trim()}
                          className={`apple-press px-3.5 py-1.5 rounded-lg text-xs font-medium border transition-colors shrink-0 disabled:opacity-40 ${islandSoftBg} ${islandHoverBg} ${islandBorder}`}
                        >
                          {openingUrl ? '...' : 'Open'}
                        </button>
                      </form>
                    )}
                  </div>
                </div>
              </motion.section>
            )}
          </AnimatePresence>
        </motion.div>
      </div>
    </>
  );
};
