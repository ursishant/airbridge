import { serverOrigin } from '../utils/serverUrl';
import React, { useState, useEffect } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import {
  X,
  Copy,
  Check,
  RefreshCw,
  ShieldAlert,
  UserCheck,
  UserX,
  Users,
  Settings,
  Sliders,
  ShieldCheck,
  Sparkles,
  Minus,
  Plus,
  Lock,
} from 'lucide-react';
import { copyToClipboard } from '../utils/clipboard';
import type { RoomSettings } from '../hooks/useWebSocket';

export type AccentPreset = 'blue' | 'emerald' | 'violet' | 'amber' | 'rose';

export interface UiPreferences {
  accentColor: AccentPreset;
  confettiEnabled: boolean;
  soundEnabled: boolean;
  compactStage: boolean;
}

export const ACCENT_PRESETS: Record<AccentPreset, { label: string; hex: string; darkHex: string; soft: string }> = {
  blue: { label: 'Sky Blue', hex: '#3B82F6', darkHex: '#60A5FA', soft: 'rgba(59, 130, 246, 0.10)' },
  emerald: { label: 'Emerald', hex: '#10B981', darkHex: '#34D399', soft: 'rgba(16, 185, 129, 0.10)' },
  violet: { label: 'Violet', hex: '#8B5CF6', darkHex: '#A78BFA', soft: 'rgba(139, 92, 246, 0.10)' },
  amber: { label: 'Amber', hex: '#F59E0B', darkHex: '#FBBF24', soft: 'rgba(245, 158, 11, 0.10)' },
  rose: { label: 'Rose', hex: '#F43F5E', darkHex: '#FB7185', soft: 'rgba(244, 63, 94, 0.10)' },
};

interface OfficeSecuritySettingsModalProps {
  isOpen: boolean;
  onClose: () => void;
  officeSecurityEnabled: boolean;
  officePin: string;
  serverUrl?: string;
  serverInfo?: any;
  totalOnline?: number;
  roomSettings?: RoomSettings;
  onUpdateRoomSettings?: (patch: Partial<RoomSettings>) => Promise<boolean>;
  onConfigureSecurity: (enabled: boolean, pin?: string, requireApproval?: boolean) => Promise<boolean>;
  onApproveDevice?: (deviceId: string, approved: boolean) => Promise<boolean>;
  theme?: 'dark' | 'light';
  onToggleTheme?: () => void;
  uiPrefs?: UiPreferences;
  onUpdateUiPrefs?: (patch: Partial<UiPreferences>) => void;
  showToast: (msg: string) => void;
}

interface LuxuryToggleProps {
  checked: boolean;
  onChange: () => void;
  disabled?: boolean;
  activeColor?: string;
  ariaLabel?: string;
}

const LuxuryToggle: React.FC<LuxuryToggleProps> = ({
  checked,
  onChange,
  disabled = false,
  activeColor = 'bg-[#10B981]',
  ariaLabel,
}) => {
  const [isPressed, setIsPressed] = useState(false);

  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      onPointerDown={() => !disabled && setIsPressed(true)}
      onPointerUp={() => setIsPressed(false)}
      onPointerCancel={() => setIsPressed(false)}
      onPointerLeave={() => setIsPressed(false)}
      onClick={(e) => {
        e.stopPropagation();
        if (!disabled) onChange();
      }}
      className={`relative inline-flex h-[30px] w-[50px] shrink-0 items-center rounded-full p-[3px] transition-colors duration-250 ease-out focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-[#0071E3] ${
        checked ? activeColor : 'bg-[#E5E7EB] dark:bg-[#2C303E]'
      } ${disabled ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer'}`}
    >
      <motion.span
        animate={{
          x: checked ? (isPressed ? 17 : 20) : 0,
          width: isPressed ? 27 : 24,
        }}
        transition={{
          type: 'spring',
          stiffness: 700,
          damping: 35,
          mass: 0.8,
        }}
        className="pointer-events-none block h-[24px] rounded-full bg-white shadow-[0_2px_5px_rgba(0,0,0,0.18),0_1px_1px_rgba(0,0,0,0.1)] ring-0.5 ring-black/[0.04]"
      />
    </button>
  );
};

export const OfficeSecuritySettingsModal: React.FC<OfficeSecuritySettingsModalProps> = ({
  isOpen,
  onClose,
  officeSecurityEnabled,
  officePin,
  serverUrl = '',
  serverInfo,
  totalOnline = 1,
  roomSettings,
  onUpdateRoomSettings,
  onConfigureSecurity,
  onApproveDevice,
  theme = 'dark',
  onToggleTheme,
  uiPrefs,
  onUpdateUiPrefs,
  showToast,
}) => {
  const [copiedPin, setCopiedPin] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [approvingId, setApprovingId] = useState<string | null>(null);
  const [isGeneratingPin, setIsGeneratingPin] = useState(false);
  const [customPin, setCustomPin] = useState(officePin || '');
  const [tempRoomName, setTempRoomName] = useState(roomSettings?.roomName || 'AirBridge Room');
  const [customLimit, setCustomLimit] = useState<string>(String(roomSettings?.maxParticipants || 0));
  const [savingRoom, setSavingRoom] = useState(false);

  const isHost = Boolean(serverInfo?.isHost);
  const isDark = theme === 'dark';
  const maxLimit = Number(roomSettings?.maxParticipants) || 0;

  useEffect(() => {
    setTempRoomName(roomSettings?.roomName || 'AirBridge Room');
    setCustomLimit(String(roomSettings?.maxParticipants || 0));
  }, [roomSettings?.roomName, roomSettings?.maxParticipants]);

  const requireApproval = Boolean(serverInfo?.officeSecurity?.requireApproval);
  const pendingRequests = serverInfo?.pendingApprovalRequests || [];
  const approvedDevices = serverInfo?.approvedDevices || [];

  // Instant optimistic state for zero-latency toggle animations
  const [localEnabled, setLocalEnabled] = useState(officeSecurityEnabled);
  const [localRequireApproval, setLocalRequireApproval] = useState(requireApproval);

  useEffect(() => {
    setLocalEnabled(officeSecurityEnabled);
  }, [officeSecurityEnabled]);

  useEffect(() => {
    setLocalRequireApproval(requireApproval);
  }, [requireApproval]);

  useEffect(() => {
    if (officePin) {
      setCustomPin(officePin);
    }
  }, [officePin]);

  useEffect(() => {
    if (!isOpen) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [isOpen, onClose]);

  const quickJoinUrl = serverUrl
    ? `${serverUrl}/?pin=${encodeURIComponent(officePin || customPin)}`
    : typeof window !== 'undefined'
    ? `${serverOrigin()}/?pin=${encodeURIComponent(officePin || customPin)}`
    : '';

  const handleSaveRoomName = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!onUpdateRoomSettings || !isHost) return;
    const clean = tempRoomName.trim();
    if (!clean) return;
    setSavingRoom(true);
    try {
      await onUpdateRoomSettings({ roomName: clean });
    } finally {
      setSavingRoom(false);
    }
  };

  const handleApplyRoomLimit = async (nextLimit: number) => {
    if (!onUpdateRoomSettings || !isHost) return;
    const clamped = Math.max(0, Math.min(100, Math.round(nextLimit)));
    setCustomLimit(String(clamped));
    setSavingRoom(true);
    try {
      await onUpdateRoomSettings({ maxParticipants: clamped });
    } finally {
      setSavingRoom(false);
    }
  };

  const handleTogglePermission = async (key: 'allowUploads' | 'allowClipboard' | 'allowChat', nextVal: boolean) => {
    if (!onUpdateRoomSettings || !isHost) return;
    setSavingRoom(true);
    try {
      await onUpdateRoomSettings({ [key]: nextVal });
    } finally {
      setSavingRoom(false);
    }
  };

  const handleToggle = async () => {
    const next = !localEnabled;
    setLocalEnabled(next); // Instant 0ms visual flip
    try {
      const pinToSet = officePin || customPin;
      const ok = await onConfigureSecurity(next, pinToSet, localRequireApproval);
      if (!ok) {
        setLocalEnabled(!next);
      }
    } catch (err) {
      setLocalEnabled(!next);
      showToast('Failed to toggle office security');
    }
  };

  const handleToggleRequireApproval = async () => {
    const next = !localRequireApproval;
    setLocalRequireApproval(next); // Instant 0ms visual flip
    try {
      const pinToSet = officePin || customPin;
      const ok = await onConfigureSecurity(localEnabled, pinToSet, next);
      if (!ok) {
        setLocalRequireApproval(!next);
      }
    } catch (_) {
      setLocalRequireApproval(!next);
      showToast('Failed to update approval mode');
    }
  };

  const handleGenerateNewPin = async () => {
    if (isGeneratingPin) return;
    setIsGeneratingPin(true);
    try {
      const randomPin = Math.floor(1000 + Math.random() * 9000).toString();
      setCustomPin(randomPin);
      await onConfigureSecurity(true, randomPin, localRequireApproval);
    } finally {
      setIsGeneratingPin(false);
    }
  };

  const handleCopyPin = async () => {
    const pin = officePin || customPin;
    if (!pin) return;
    const ok = await copyToClipboard(pin);
    if (ok) {
      setCopiedPin(true);
      showToast(`Copied PIN: ${pin}`);
      setTimeout(() => setCopiedPin(false), 2000);
    }
  };

  const handleCopyLink = async () => {
    if (!quickJoinUrl) return;
    const ok = await copyToClipboard(quickJoinUrl);
    if (ok) {
      setCopiedLink(true);
      showToast('Copied Quick Join Link (includes PIN)');
      setTimeout(() => setCopiedLink(false), 2000);
    }
  };

  return (
    <AnimatePresence>
      {isOpen && (
        <motion.div
          key="office-security-backdrop"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.18 }}
          className="bento-modal-backdrop z-50 flex items-center justify-center p-4"
          onClick={onClose}
        >
          <motion.div
            key="office-security-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="room-settings-modal-title"
            initial={{ opacity: 0, scale: 0.96, y: 8 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.96, y: 6 }}
            transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
            className="bento-modal max-w-lg w-full max-h-[88vh] overflow-y-auto p-6 sm:p-7 space-y-6"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Close Button */}
            <button
              type="button"
              onClick={onClose}
              className="apple-press absolute top-4 right-4 w-8 h-8 rounded-full bg-black/[0.05] dark:bg-white/[0.08] hover:bg-black/[0.1] dark:hover:bg-white/[0.14] text-[#64748B] dark:text-[#94A3B8] flex items-center justify-center transition-colors"
              aria-label="Close"
            >
              <X className="w-4 h-4" />
            </button>

            {/* Header */}
            <div className="flex items-center gap-3 pr-8">
              <div className="w-11 h-11 rounded-2xl bg-[#10B981]/15 text-[#10B981] flex items-center justify-center shrink-0">
                <Settings className="w-5 h-5" />
              </div>
              <div>
                <h3
                  id="room-settings-modal-title"
                  className="font-display text-lg font-black tracking-tight text-[#0F1115] dark:text-[#F3F4F6]"
                >
                  Room Settings
                </h3>
                <p className="text-xs text-[#64748B] dark:text-[#94A3B8] mt-0.5">
                  Configure room capacity, permissions, security, and appearance.
                </p>
              </div>
            </div>

            {/* ─── SECTION 1: ROOM ─── */}
            {roomSettings && onUpdateRoomSettings && (
              <section className="space-y-3" aria-label="Room Controls">
                <div className="flex items-center justify-between gap-2 px-0.5">
                  <div className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-[#64748B] dark:text-[#94A3B8]">
                    <Sliders className="w-3.5 h-3.5 text-[#2563EB] dark:text-[#60A5FA]" />
                    <span>Room</span>
                  </div>
                  <span className="text-[11px] font-mono text-emerald-500 font-semibold tabular-nums">
                    {maxLimit > 0 ? `${totalOnline} / ${maxLimit} People` : `${totalOnline} Joined · Unlimited`}
                  </span>
                </div>

                {/* Room Name & People Limit */}
                <div className="bento-card rounded-2xl p-4 border border-black/[0.06] dark:border-white/[0.08] space-y-3.5">
                  {maxLimit > 0 && (
                    <div className="w-full h-1.5 rounded-full overflow-hidden bg-black/[0.06] dark:bg-white/[0.08]">
                      <motion.div
                        className="h-full rounded-full"
                        animate={{
                          width: `${Math.min(100, Math.round((totalOnline / maxLimit) * 100))}%`,
                          backgroundColor: totalOnline >= maxLimit ? '#F59E0B' : 'var(--accent)',
                        }}
                        transition={{ type: 'spring', stiffness: 320, damping: 30 }}
                      />
                    </div>
                  )}

                  {isHost ? (
                    <>
                      {/* Room Name */}
                      <form onSubmit={handleSaveRoomName} className="space-y-1.5">
                        <label
                          htmlFor="room-settings-name"
                          className="text-xs font-semibold text-[#0F1115] dark:text-white block"
                        >
                          Room Name
                        </label>
                        <div className="flex items-center gap-2">
                          <input
                            id="room-settings-name"
                            type="text"
                            value={tempRoomName}
                            onChange={(e) => setTempRoomName(e.target.value)}
                            maxLength={40}
                            placeholder="Room name..."
                            className="bento-input flex-1 px-3 py-1.5 text-xs"
                          />
                          <button
                            type="submit"
                            disabled={savingRoom || !tempRoomName.trim()}
                            className="bento-btn-primary px-3.5 py-1.5 rounded-xl text-xs disabled:opacity-40 shrink-0"
                          >
                            Save Name
                          </button>
                        </div>
                      </form>

                      {/* Room People Limit */}
                      <div className="pt-1 border-t border-black/[0.06] dark:border-white/[0.06] space-y-2.5">
                        <div className="flex items-center justify-between gap-3">
                          <div>
                            <h4 className="font-display text-sm font-bold text-[#0F1115] dark:text-white">
                              Room People Limit
                            </h4>
                            <p className="text-xs text-[#64748B] dark:text-[#94A3B8]">
                              Maximum devices allowed (0 = unlimited)
                            </p>
                          </div>

                          <div className="inline-flex items-center p-0.5 rounded-xl border border-black/10 dark:border-white/10 bg-black/[0.03] dark:bg-white/[0.05] shrink-0">
                            <motion.button
                              type="button"
                              whileTap={{ scale: 0.86 }}
                              disabled={savingRoom || maxLimit <= 0}
                              onClick={() => handleApplyRoomLimit(Math.max(0, maxLimit - 1))}
                              className="w-7 h-7 rounded-lg flex items-center justify-center disabled:opacity-30 hover:bg-black/[0.06] dark:hover:bg-white/[0.08] text-[#0F1115] dark:text-white transition-colors"
                              aria-label="Decrease limit"
                            >
                              <Minus className="w-3.5 h-3.5" />
                            </motion.button>

                            <input
                              type="number"
                              min={0}
                              max={100}
                              value={customLimit}
                              onChange={(e) => setCustomLimit(e.target.value)}
                              onBlur={() => {
                                const n = parseInt(customLimit, 10);
                                if (!isNaN(n) && n !== maxLimit) handleApplyRoomLimit(n);
                              }}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                  e.preventDefault();
                                  const n = parseInt(customLimit, 10);
                                  if (!isNaN(n)) handleApplyRoomLimit(n);
                                }
                              }}
                              className="w-12 h-7 text-center bg-transparent text-xs font-mono font-semibold tabular-nums text-[#0F1115] dark:text-white focus:outline-none p-0"
                              aria-label="Room people limit"
                            />

                            <motion.button
                              type="button"
                              whileTap={{ scale: 0.86 }}
                              disabled={savingRoom || maxLimit >= 100}
                              onClick={() => handleApplyRoomLimit(maxLimit + 1)}
                              className="w-7 h-7 rounded-lg flex items-center justify-center disabled:opacity-30 hover:bg-black/[0.06] dark:hover:bg-white/[0.08] text-[#0F1115] dark:text-white transition-colors"
                              aria-label="Increase limit"
                            >
                              <Plus className="w-3.5 h-3.5" />
                            </motion.button>
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5">
                          {[
                            { label: 'Unlimited', val: 0 },
                            { label: '2', val: 2 },
                            { label: '5', val: 5 },
                            { label: '10', val: 10 },
                            { label: '20', val: 20 },
                          ].map((p) => {
                            const active = maxLimit === p.val;
                            return (
                              <button
                                key={p.val}
                                type="button"
                                disabled={savingRoom}
                                onClick={() => handleApplyRoomLimit(p.val)}
                                className={`apple-press px-2.5 py-1 rounded-full text-[11px] font-mono border transition-colors ${
                                  active
                                    ? 'bg-[#111827] text-white dark:bg-[#FAFAFA] dark:text-[#111113] border-transparent font-semibold'
                                    : 'border-black/10 dark:border-white/10 text-[#64748B] dark:text-[#94A3B8] hover:border-black/20 dark:hover:border-white/20'
                                }`}
                              >
                                {p.label}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    </>
                  ) : (
                    <div className="flex items-center gap-2 text-xs text-[#64748B] dark:text-[#94A3B8]">
                      <Lock className="w-3.5 h-3.5 shrink-0" />
                      <span>Only the room host can change room name, capacity &amp; permissions.</span>
                    </div>
                  )}
                </div>

                {/* Room Permissions */}
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  {(
                    [
                      { key: 'allowUploads', label: 'File Uploads', val: roomSettings.allowUploads },
                      { key: 'allowClipboard', label: 'Clipboard Sync', val: roomSettings.allowClipboard },
                      { key: 'allowChat', label: 'Peer Chat', val: roomSettings.allowChat },
                    ] as const
                  ).map((perm) => (
                    <button
                      key={perm.key}
                      type="button"
                      disabled={!isHost || savingRoom}
                      onClick={() => handleTogglePermission(perm.key, !perm.val)}
                      className={`apple-press p-3 rounded-xl border text-left transition-colors disabled:opacity-60 flex items-center justify-between gap-2 ${
                        perm.val
                          ? 'bg-emerald-500/10 border-emerald-500/30 text-[#0F1115] dark:text-white'
                          : 'bg-black/[0.02] dark:bg-white/[0.03] border-black/[0.07] dark:border-white/[0.08] text-[#64748B] dark:text-[#94A3B8]'
                      }`}
                    >
                      <div className="min-w-0">
                        <span className="text-[11px] font-semibold block truncate">{perm.label}</span>
                        <span className="text-[10px] font-mono opacity-75 block">
                          {perm.val ? 'Allowed' : 'Paused'}
                        </span>
                      </div>
                      <span
                        className={`w-7 h-4 rounded-full p-0.5 flex items-center transition-colors duration-150 shrink-0 ${
                          perm.val ? 'bg-emerald-500' : isDark ? 'bg-white/15' : 'bg-black/15'
                        }`}
                      >
                        <motion.span
                          initial={false}
                          animate={{ x: perm.val ? 12 : 0 }}
                          transition={{ type: 'spring', stiffness: 550, damping: 32 }}
                          className="w-3 h-3 rounded-full bg-white shadow-sm block"
                        />
                      </span>
                    </button>
                  ))}
                </div>
              </section>
            )}

            {/* ─── SECTION 2: SECURITY ─── */}
            <section className="space-y-3" aria-label="Security Settings">
              <div className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-[#64748B] dark:text-[#94A3B8] px-0.5">
                <ShieldCheck className="w-3.5 h-3.5 text-[#10B981]" />
                <span>Security</span>
              </div>

              {/* Office Room Protection Toggle Card */}
              <div
                onClick={handleToggle}
                className="bento-card rounded-2xl p-4 flex items-center justify-between gap-3 border border-black/[0.06] dark:border-white/[0.08] cursor-pointer hover:border-black/20 dark:hover:border-white/20 select-none active:scale-[0.99] transition-all duration-150"
              >
                <div>
                  <h4 className="font-display text-sm font-bold text-[#0F1115] dark:text-white">
                    Office Room Protection
                  </h4>
                  <p className="text-xs text-[#64748B] dark:text-[#94A3B8] mt-0.5">
                    Require 4-digit PIN for unauthorized devices on this Wi-Fi
                  </p>
                </div>

                <LuxuryToggle
                  checked={localEnabled}
                  onChange={handleToggle}
                  activeColor="bg-[#10B981]"
                  ariaLabel="Toggle Office Room Protection"
                />
              </div>

              {/* Host Approval Whitelist */}
              <AnimatePresence initial={false}>
                {localEnabled && (
                  <motion.div
                    key="whitelist-gate-card"
                    initial={{ opacity: 0, height: 0 }}
                    animate={{ opacity: 1, height: 'auto' }}
                    exit={{ opacity: 0, height: 0 }}
                    transition={{ duration: 0.24, ease: [0.16, 1, 0.3, 1] }}
                    className="overflow-hidden"
                  >
                    <div
                      onClick={handleToggleRequireApproval}
                      className="bento-card rounded-2xl p-4 flex items-center justify-between gap-3 border border-black/[0.06] dark:border-white/[0.08] cursor-pointer hover:border-black/20 dark:hover:border-white/20 select-none active:scale-[0.99] transition-all duration-150"
                    >
                      <div>
                        <h4 className="font-display text-sm font-bold text-[#0F1115] dark:text-white flex items-center gap-1.5">
                          <Users className="w-4 h-4 text-[#0071E3] dark:text-[#38BDF8]" />
                          <span>Host Approval Whitelist</span>
                        </h4>
                        <p className="text-xs text-[#64748B] dark:text-[#94A3B8] mt-0.5">
                          Colleagues must be manually approved by you before they can view or download files.
                        </p>
                      </div>

                      <LuxuryToggle
                        checked={localRequireApproval}
                        onChange={handleToggleRequireApproval}
                        activeColor="bg-[#0071E3]"
                        ariaLabel="Toggle Host Approval Whitelist"
                      />
                    </div>
                  </motion.div>
                )}
              </AnimatePresence>

              {/* Pending Requests Section (Live Host Gate) */}
              <AnimatePresence>
                {pendingRequests.length > 0 && onApproveDevice && (
                  <motion.div
                    key="pending-requests-container"
                    initial={{ opacity: 0, height: 0 }}
                    animate={{ opacity: 1, height: 'auto' }}
                    exit={{ opacity: 0, height: 0 }}
                    transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
                    className="overflow-hidden"
                  >
                    <div className="p-4 rounded-2xl bg-[#0071E3]/10 dark:bg-[#0071E3]/15 border border-[#0071E3]/30 space-y-3">
                      <div className="flex items-center justify-between">
                        <span className="text-[11px] font-bold uppercase tracking-wider text-[#0071E3] dark:text-[#38BDF8]">
                          Pending Connection Requests ({pendingRequests.length})
                        </span>
                        <span className="text-[10px] text-[#64748B] dark:text-[#94A3B8]">
                          Awaiting Host Approval
                        </span>
                      </div>
                      <div className="space-y-2">
                        <AnimatePresence mode="popLayout">
                          {pendingRequests.map((req: any) => (
                            <motion.div
                              key={req.id}
                              layout
                              initial={{ opacity: 0, scale: 0.96, y: -4 }}
                              animate={{ opacity: 1, scale: 1, y: 0 }}
                              exit={{ opacity: 0, scale: 0.92, height: 0, marginBottom: 0, padding: 0 }}
                              transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
                              className="flex items-center justify-between p-3 rounded-xl bg-white dark:bg-[#1A1D26] border border-black/[0.08] dark:border-white/[0.08] shadow-sm gap-2"
                            >
                              <div className="min-w-0 flex-1">
                                <p className="text-xs font-bold text-[#0F1115] dark:text-white truncate">
                                  {req.name}
                                </p>
                                <p className="text-[10px] text-[#64748B] dark:text-[#94A3B8] font-mono mt-0.5">
                                  {req.ip}
                                </p>
                              </div>
                              <div className="flex items-center gap-2 shrink-0">
                                <button
                                  type="button"
                                  onClick={async () => {
                                    if (approvingId) return;
                                    setApprovingId(req.id);
                                    try {
                                      await onApproveDevice(req.id, true);
                                    } finally {
                                      setApprovingId(null);
                                    }
                                  }}
                                  disabled={approvingId === req.id}
                                  className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold bg-[#10B981] hover:bg-[#059669] active:scale-95 text-white shadow-sm transition-all duration-150 disabled:opacity-60 cursor-pointer"
                                  title="Approve access"
                                >
                                  {approvingId === req.id ? (
                                    <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                                  ) : (
                                    <UserCheck className="w-3.5 h-3.5" />
                                  )}
                                  <span>Accept</span>
                                </button>
                                <button
                                  type="button"
                                  onClick={async () => {
                                    if (approvingId) return;
                                    setApprovingId(req.id);
                                    try {
                                      await onApproveDevice(req.id, false);
                                    } finally {
                                      setApprovingId(null);
                                    }
                                  }}
                                  disabled={approvingId === req.id}
                                  className="flex items-center gap-1 px-2.5 py-1.5 rounded-xl text-xs font-bold bg-red-500/10 hover:bg-red-500/20 active:scale-95 text-red-600 dark:text-red-400 border border-red-500/20 transition-all duration-150 disabled:opacity-60 cursor-pointer"
                                  title="Deny access"
                                >
                                  <UserX className="w-3.5 h-3.5" />
                                  <span>Deny</span>
                                </button>
                              </div>
                            </motion.div>
                          ))}
                        </AnimatePresence>
                      </div>
                    </div>
                  </motion.div>
                )}
              </AnimatePresence>

              {/* Approved Devices Count */}
              <AnimatePresence>
                {localEnabled && localRequireApproval && (
                  <motion.div
                    key="approved-devices-count"
                    initial={{ opacity: 0, height: 0 }}
                    animate={{ opacity: 1, height: 'auto' }}
                    exit={{ opacity: 0, height: 0 }}
                    transition={{ duration: 0.2 }}
                    className="overflow-hidden"
                  >
                    <div className="px-3 py-2 rounded-xl bg-[#F8FAFC] dark:bg-white/[0.04] text-[11px] text-[#64748B] dark:text-[#94A3B8] flex items-center justify-between">
                      <span>Approved Colleagues:</span>
                      <span className="font-bold text-[#0F1115] dark:text-white">{approvedDevices.length} devices</span>
                    </div>
                  </motion.div>
                )}
              </AnimatePresence>

              {/* PIN Card / Public Mode */}
              <AnimatePresence mode="wait">
                {localEnabled ? (
                  <motion.div
                    key="pin-card-section"
                    initial={{ opacity: 0, y: 6 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, y: -6 }}
                    transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
                    className="space-y-3"
                  >
                    <div className="p-4 rounded-2xl bg-[#F8FAFC] dark:bg-white/[0.04] border border-black/[0.06] dark:border-white/[0.06] space-y-3">
                      <div className="flex items-center justify-between">
                        <span className="text-[11px] font-bold uppercase tracking-wider text-[#64748B] dark:text-[#94A3B8]">
                          Active Room PIN
                        </span>
                        <button
                          type="button"
                          onClick={handleGenerateNewPin}
                          disabled={isGeneratingPin}
                          className="apple-press text-[11px] font-semibold text-[#0071E3] dark:text-[#38BDF8] flex items-center gap-1 hover:underline cursor-pointer"
                        >
                          <RefreshCw className={`w-3 h-3 ${isGeneratingPin ? 'animate-spin' : ''}`} />
                          <span>Generate New</span>
                        </button>
                      </div>

                      <div className="flex items-center justify-between gap-3 bg-white dark:bg-[#0B0F19] px-4 py-2.5 rounded-xl border border-black/[0.08] dark:border-white/[0.08]">
                        <span className="font-mono text-2xl font-black tracking-widest text-[#0F1115] dark:text-white">
                          {officePin || customPin}
                        </span>
                        <button
                          type="button"
                          onClick={handleCopyPin}
                          className="bento-btn-primary px-3.5 py-1.5 rounded-xl text-xs"
                        >
                          {copiedPin ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                          <span>{copiedPin ? 'Copied' : 'Copy'}</span>
                        </button>
                      </div>

                      <p className="text-[11px] text-[#64748B] dark:text-[#94A3B8]">
                        Colleagues typing the host IP in their browser must enter this PIN to access the shared folder.
                      </p>
                    </div>

                    <button
                      type="button"
                      onClick={handleCopyLink}
                      className="bento-btn-secondary w-full py-2.5 px-4 text-xs font-semibold cursor-pointer"
                    >
                      {copiedLink ? <Check className="w-4 h-4 text-[#10B981]" /> : <Copy className="w-4 h-4 text-[#2563EB] dark:text-[#60A5FA]" />}
                      <span>{copiedLink ? 'Link Copied to Clipboard' : 'Copy Quick Join Link (Auto-PIN)'}</span>
                    </button>
                  </motion.div>
                ) : (
                  <motion.div
                    key="public-mode-section"
                    initial={{ opacity: 0, y: 6 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, y: -6 }}
                    transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
                    className="p-4 rounded-2xl bg-[#FFFBEB] dark:bg-[#78350F]/20 border border-[#F59E0B]/30 text-[#92400E] dark:text-[#FCD34D] text-xs space-y-1"
                  >
                    <p className="font-bold flex items-center gap-1.5">
                      <ShieldAlert className="w-4 h-4 shrink-0" />
                      <span>Public Local Network Mode</span>
                    </p>
                    <p className="text-[11px] leading-relaxed">
                      Anyone on this Wi-Fi network who visits your IP can browse and download shared files. Enable Office Protection to restrict access with a Room PIN.
                    </p>
                  </motion.div>
                )}
              </AnimatePresence>
            </section>

            {/* ─── SECTION 3: APPEARANCE ─── */}
            {uiPrefs && onUpdateUiPrefs && (
              <section className="space-y-3" aria-label="Appearance Preferences">
                <div className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-[#64748B] dark:text-[#94A3B8] px-0.5">
                  <Sparkles className="w-3.5 h-3.5 text-amber-500" />
                  <span>Appearance</span>
                </div>

                {/* Accent Color */}
                <div className="bento-card rounded-2xl p-4 border border-black/[0.06] dark:border-white/[0.08] space-y-2.5">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-[#0F1115] dark:text-white">Accent Color</span>
                    <span className="text-[11px] font-mono text-[#64748B] dark:text-[#94A3B8]">
                      {ACCENT_PRESETS[uiPrefs.accentColor].label}
                    </span>
                  </div>
                  <div className="flex items-center gap-3">
                    {(Object.keys(ACCENT_PRESETS) as AccentPreset[]).map((key) => {
                      const preset = ACCENT_PRESETS[key];
                      const active = uiPrefs.accentColor === key;
                      return (
                        <motion.button
                          key={key}
                          type="button"
                          whileTap={{ scale: 0.9 }}
                          onClick={() => onUpdateUiPrefs({ accentColor: key })}
                          className="relative w-8 h-8 rounded-full flex items-center justify-center"
                          style={{ background: preset.hex }}
                          title={preset.label}
                          aria-label={`Set accent color to ${preset.label}`}
                        >
                          {active && (
                            <motion.span
                              layoutId="accentColorRing"
                              className={`absolute -inset-1 rounded-full border-2 pointer-events-none ${
                                isDark ? 'border-white' : 'border-[#111827]'
                              }`}
                              transition={{ type: 'spring', stiffness: 520, damping: 34 }}
                            />
                          )}
                          {active && <Check className="w-3.5 h-3.5 text-white relative z-10" />}
                        </motion.button>
                      );
                    })}
                  </div>
                </div>

                {/* UI Toggles Grid */}
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                  {onToggleTheme && (
                    <motion.button
                      type="button"
                      whileTap={{ scale: 0.97 }}
                      onClick={onToggleTheme}
                      className="p-2.5 rounded-xl border border-black/[0.07] dark:border-white/[0.08] bg-black/[0.02] dark:bg-white/[0.03] hover:bg-black/[0.05] dark:hover:bg-white/[0.06] text-left transition-colors"
                    >
                      <span className="text-[11px] font-semibold text-[#0F1115] dark:text-white block">Theme</span>
                      <span className="text-[10px] font-mono text-[#64748B] dark:text-[#94A3B8]">
                        {isDark ? 'Dark' : 'Light'}
                      </span>
                    </motion.button>
                  )}

                  {(
                    [
                      { key: 'confettiEnabled', label: 'Confetti', onLabel: 'On', offLabel: 'Off', val: uiPrefs.confettiEnabled },
                      { key: 'soundEnabled', label: 'Alert Sounds', onLabel: 'On', offLabel: 'Muted', val: uiPrefs.soundEnabled },
                      { key: 'compactStage', label: 'Drop Zone', onLabel: 'Compact', offLabel: 'Spacious', val: uiPrefs.compactStage },
                    ] as const
                  ).map((pref) => (
                    <motion.button
                      key={pref.key}
                      type="button"
                      whileTap={{ scale: 0.97 }}
                      onClick={() => onUpdateUiPrefs({ [pref.key]: !pref.val })}
                      className={`p-2.5 rounded-xl border text-left transition-colors ${
                        pref.val
                          ? isDark
                            ? 'bg-white/[0.08] border-white/20 text-white'
                            : 'bg-black/[0.06] border-black/15 text-[#0F1115]'
                          : 'bg-black/[0.02] dark:bg-white/[0.03] border-black/[0.07] dark:border-white/[0.08] text-[#64748B] dark:text-[#94A3B8]'
                      }`}
                    >
                      <span className="text-[11px] font-semibold block">{pref.label}</span>
                      <span className="text-[10px] font-mono opacity-75">{pref.val ? pref.onLabel : pref.offLabel}</span>
                    </motion.button>
                  ))}
                </div>
              </section>
            )}

            {/* Explanatory footer */}
            <div className="pt-3 border-t border-black/[0.06] dark:border-white/[0.06] text-center">
              <p className="text-[10px] text-[#64748B] dark:text-[#94A3B8]">
                With Host Approval active, unexpected devices on the corporate Wi-Fi cannot see or download files even with the PIN.
              </p>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
};
